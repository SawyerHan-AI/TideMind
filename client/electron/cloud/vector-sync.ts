import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { createLogger } from '@server/utils/logger.js'
import { createVectorCacheClient, VectorCacheTransportError, type VectorCacheClient, type VectorCacheKey, type VectorCacheReceipt } from './vector-cache-client.js'
import { UPLOAD_BATCH_SIZE, VectorUploadQueue } from './vector-upload-queue.js'
import { refreshDesktopVectorRuntime, desktopVectorBindings, type DesktopVectorBindings } from './vector-runtime.js'
import { deferVectorParent, PARENT_CONFIRMED_READY, vectorParentWaitUntil } from '@server/db/vector-parent-sync.js'
import { isExcludedFromCloudSync } from '@server/db/cloud-sync-exclusions.js'
import { acknowledgeVectorUpload, commitVectorBundle, isVectorProjectionCurrent, invalidateVectorRuntime, readCompatibleVectorBundle, readVectorRuntime, type VectorRuntimeState } from '@server/db/vector-cache-store.js'
import { generateNodeVectorBundle, installDesktopVectorCacheFetcher } from '@server/embedding/generate-node.js'
import { VECTOR_CACHE_LIMITS, type VectorBundle } from '@server/embedding/bundle-contract.js'
import { nodeEmbeddingInput, nodeEmbeddingInputHash, segmentForEmbedding } from '@server/embedding/input-contract.js'
import { isSyncBootstrapCheck } from '../sync-bootstrap.js'

const log = createLogger('vector-sync')
const MINUTE = 60_000
const RETRY_MINUTES = [1, 15, 60, 360]
const LOOKUP_MINUTES = [1, 2, 10, 30, 60]
function retryAt(attempts: number, minutes = RETRY_MINUTES): number {
  return Date.now() + MINUTE * minutes[Math.max(0, Math.min(attempts, minutes.length - 1))]
}
type Retry = { attempts: number; retryAfter: number }
type TransportRetry = Retry & { uncertain?: VectorCacheReceipt }
type CacheMiss = Retry & { inputHash: string; proofGeneration: string }
type CacheTransport = Pick<VectorCacheClient, 'lookup' | 'download' | 'uploadPending' | 'dispose'> & Partial<Pick<VectorCacheClient, 'parents'>>
type ScanNode = { id: string; content: string; title: string | null; proofGeneration: string; pendingChecksum: string | null; pendingInput: string | null; excluded: number }
type ScanItem = { node: ScanNode; key: VectorCacheKey; remote: VectorCacheReceipt | null; remoteFresh: boolean; deferred: boolean }
export interface VectorSyncDependencies extends DesktopVectorBindings {
  client(db: Database.Database): CacheTransport
  allowGeneration(): boolean
}
const defaults: VectorSyncDependencies = { ...desktopVectorBindings, client: createVectorCacheClient, allowGeneration: () => !isSyncBootstrapCheck() }
/** One owner, bounded slices, persistent cursor/backoff. Main sync versions are untouched. */
export class DesktopVectorSync {
  private readonly ownerId = randomUUID()
  private claimed = false
  private stopped = false
  private running = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private abort = new AbortController()
  private runtime: VectorRuntimeState | null = null
  private client: CacheTransport | null = null
  private uninstall: (() => void) | null = null
  private page: ScanItem[] = []
  private nextScanAt = 0
  private uploads: VectorUploadQueue
  private transportRetry: TransportRetry | null = null
  private projectionCursor: string | null = ''
  private watching = false
  private waitingForCache = false
  private availabilityTimer: ReturnType<typeof setTimeout> | null = null
  private nextNoticeAt = 0
  private refreshMisses = false
  private lookupRevision = 0
  private pageRevision = 0
  private generationCooldown = 0
  private retryScanAt = Infinity
  private rescanRequested = false
  constructor(private readonly db: Database.Database, private readonly deps: VectorSyncDependencies = defaults) {
    this.uploads = new VectorUploadQueue(db)
  }

  private owns(): boolean {
    return !this.stopped && this.db.open && (!this.claimed || (this.db.prepare("SELECT value FROM metadata WHERE key='vector.desktop_owner'").get() as { value: string } | undefined)?.value === this.ownerId)
  }

  private current(state: VectorRuntimeState): boolean {
    return this.owns() && !this.abort.signal.aborted
      && this.deps.config().cloud?.sync_enabled === true && this.deps.accountId() === state.accountId
      && readVectorRuntime(this.db)?.epoch === state.epoch
  }

  private cursorKey(state: VectorRuntimeState): string { return `vector.scan:${JSON.stringify([state.endpointId ?? null, state.accountId, state.selection.id])}` }
  private saveCursor(state: VectorRuntimeState, id: string): void {
    if (this.current(state)) this.db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run(this.cursorKey(state), id)
  }

  async prepare(): Promise<VectorRuntimeState | null> {
    let state = await refreshDesktopVectorRuntime(this.db, this.deps, () => this.owns())
    if (!state || !this.owns()) return null
    if (!this.claimed) {
      state = this.db.transaction(() => {
        this.db.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES ('vector.desktop_owner',?)").run(this.ownerId)
        invalidateVectorRuntime(this.db, state!.epoch)
        return readVectorRuntime(this.db)!
      }).immediate()
      this.claimed = true
    }
    if (this.runtime?.epoch !== state.epoch) {
      this.client?.dispose(); this.uninstall?.(); this.page = []; this.nextScanAt = 0
      // A saved cursor can outlive the projection it was scanning. Finish the
      // interrupted pass, then cover its prefix again in the new model space.
      this.rescanRequested = true
      if (this.runtime && this.cursorKey(this.runtime) !== this.cursorKey(state)) {
        if (this.runtime.accountId !== state.accountId || this.runtime.endpointId !== state.endpointId) this.watching = false
        this.cancelNotice(); this.refreshMisses = false; this.waitingForCache = false
        this.uploads = new VectorUploadQueue(this.db)
        this.generationCooldown = 0
      }
      this.transportRetry = this.readRetry(this.transportKey(state))
      this.projectionCursor = ''
      this.runtime = state; this.client = state.syncEnabled && state.selection.shareable ? this.deps.client(this.db) : null
      const client = this.client
      this.uninstall = client ? installDesktopVectorCacheFetcher((nodeId, inputHash, expected, signal) => client.download({ nodeId, inputHash, profileId: expected.selection.id }, expected, signal)) : null
    }
    return state
  }

  private transportKey(state: VectorRuntimeState): string {
    // A model change cannot bypass an account rate limit.
    return `vector.transport_retry:${JSON.stringify([state.endpointId ?? null, state.accountId])}`
  }

  private missKey(state: VectorRuntimeState, id?: string): string {
    const scope = `vector.lookup_retry:${JSON.stringify([state.endpointId ?? null, state.accountId, state.selection.id])}`
    return id == null ? scope : `${scope}:${id}`
  }

  private readRetry<T extends Retry>(key: string): T | null {
    const raw = this.db.prepare('SELECT value FROM metadata WHERE key=?').pluck().get(key)
    if (typeof raw !== 'string') return null
    try {
      const retry = JSON.parse(raw) as T
      if (Number.isSafeInteger(retry.attempts) && retry.attempts >= 0 && Number.isSafeInteger(retry.retryAfter)) return retry
    } catch { /* Ignore an unreadable advisory entry. */ }
    return null
  }

  private deferTransport(state: VectorRuntimeState, error: unknown, uncertain?: VectorCacheReceipt): void {
    const attempts = this.transportRetry?.attempts ?? 0
    const retryAfter = Math.max(retryAt(Math.min(attempts, 2)), error instanceof VectorCacheTransportError ? error.retryAfter ?? 0 : 0)
    this.transportRetry = { attempts: attempts + 1, retryAfter, uncertain }
    this.db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run(this.transportKey(state), JSON.stringify(this.transportRetry))
  }

  private transportSucceeded(state: VectorRuntimeState): void {
    if (!this.transportRetry) return
    this.db.prepare('DELETE FROM metadata WHERE key=?').run(this.transportKey(state))
    this.transportRetry = null
    this.projectionCursor = ''
  }

  /** A model switch clears the search projection even while the account is
   * throttled. Visit local bundles once, independently of the cloud cursor. */
  private restoreLocalProjection(state: VectorRuntimeState): boolean {
    if (this.projectionCursor === null || !this.current(state)) return false
    const limit = 10
    const ids = this.db.prepare(`SELECT node_id FROM vector_bundles
      WHERE profile_id=? AND node_id>? ORDER BY node_id LIMIT ?`)
      .pluck().all(state.selection.id, this.projectionCursor, limit) as string[]
    for (const id of ids) {
      if (!this.current(state)) return false
      const bundle = readCompatibleVectorBundle(this.db, id, state)
      if (!bundle || isVectorProjectionCurrent(this.db, bundle, state)) continue
      if (commitVectorBundle(this.db, bundle, state, false, undefined, () => this.current(state))) {
        this.nextScanAt = 0; this.rescanRequested = true
      }
    }
    this.projectionCursor = ids.length === limit ? ids.at(-1)! : null
    return this.projectionCursor !== null
  }

  private deferMiss(state: VectorRuntimeState, item: ScanItem): void {
    this.waitingForCache = true
    if (!this.watching || this.pageRevision !== this.lookupRevision) {
      this.retryScanAt = Math.min(this.retryScanAt, Date.now() + MINUTE)
      return
    }
    const key = this.missKey(state, item.node.id)
    const prior = this.readRetry<CacheMiss>(key)
    const { inputHash } = item.key
    const { proofGeneration } = item.node
    const attempts = prior?.inputHash === inputHash && prior.proofGeneration === proofGeneration ? prior.attempts : 0
    const retryAfter = retryAt(attempts, LOOKUP_MINUTES)
    this.db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)')
      .run(key, JSON.stringify({ attempts: attempts + 1, retryAfter, inputHash, proofGeneration }))
    this.retryScanAt = Math.min(this.retryScanAt, retryAfter)
  }

  private cancelNotice(): void {
    if (this.availabilityTimer) clearTimeout(this.availabilityTimer)
    this.availabilityTimer = null; this.nextNoticeAt = 0
  }

  /** The authenticated socket owner revokes this on disconnect or heartbeat expiry. */
  setAvailabilityWatch(active: boolean): void {
    if (this.stopped || active === this.watching) return
    this.watching = active
    if (active) return
    this.cancelNotice()
    if (this.waitingForCache) {
      // Keep an earlier timer. Normal slices already wake at least once per minute.
      this.refreshMisses = true; this.lookupRevision++
      this.nextScanAt = 0; this.rescanRequested = true
      if (!this.timer && !this.running) this.kick()
    }
  }

  /** A hint invalidates only negative lookup state. It proves no upload or cache miss. */
  notifyAvailable(): void {
    if (this.stopped || this.availabilityTimer) return
    const state = this.runtime
    if (state && this.nextScanAt > 0 && !this.running && !this.waitingForCache && !this.page.length) return
    const refresh = () => {
      this.availabilityTimer = null
      if (this.stopped || !this.db.open || (state && state.epoch !== this.runtime?.epoch)) return
      this.nextNoticeAt = Date.now() + 15_000
      this.refreshMisses = true; this.lookupRevision++
      this.kick(true)
    }
    const delay = this.nextNoticeAt - Date.now()
    if (delay <= 0) refresh()
    else { this.availabilityTimer = setTimeout(refresh, delay); this.availabilityTimer.unref?.() }
  }

  kick(rescan = false): void {
    if (this.stopped) return
    if (rescan) {
      this.nextScanAt = 0; this.rescanRequested = true
      if (this.timer) { clearTimeout(this.timer); this.timer = null }
    }
    if (this.running || this.timer) return
    const schedule = (more: boolean) => {
      if (this.stopped) return
      const remaining = (this.transportRetry?.retryAfter ?? 0) - Date.now()
      const delay = more ? 25 : remaining > 0 ? Math.min(remaining, MINUTE) : MINUTE
      this.timer = setTimeout(() => { this.timer = null; this.kick() }, delay); this.timer.unref?.()
    }
    const previousRetry = this.transportRetry
    void this.runBatch().then(schedule, error => {
      if (!this.stopped) log.warn(`vector pass failed: ${(error as Error).message}`)
      // A failed lookup can begin a new wait. Give local recovery a slice
      // before the deadline, without spinning on unrelated SQLite errors.
      schedule(this.projectionCursor !== null && !!this.transportRetry && this.transportRetry !== previousRetry)
    })
  }

  private receiptKey(state: VectorRuntimeState, nodeId: string): string {
    return `vector.remote_receipt:${JSON.stringify([nodeId, state.endpointId ?? null, state.accountId, state.selection.id])}`
  }

  private checkedReceipt(state: VectorRuntimeState, node: ScanNode): VectorCacheReceipt | null {
    try {
      const raw = this.db.prepare('SELECT value FROM metadata WHERE key=?').get(this.receiptKey(state, node.id)) as { value: string } | undefined
      if (!raw) return null
      const saved = JSON.parse(raw.value) as VectorCacheReceipt & { checkedAt: number; proofGeneration: string }
      if (saved.proofGeneration !== node.proofGeneration || !Number.isFinite(saved.checkedAt) || saved.checkedAt > Date.now() || Date.now() - saved.checkedAt > 6 * 60 * 60_000) return null
      const local = this.db.prepare('SELECT input_hash,checksum FROM vector_bundles WHERE node_id=? AND profile_id=?').get(node.id, state.selection.id) as { input_hash: string; checksum: string } | undefined
      return saved.nodeId === node.id && saved.profileId === state.selection.id && saved.inputHash === nodeEmbeddingInputHash(node.content, node.title)
        && local?.input_hash === saved.inputHash && local.checksum === saved.checksum ? saved : null
    } catch { return null }
  }

  private proofGeneration(nodeId: string): string | null {
    return (this.db.prepare("SELECT value FROM metadata WHERE key=?").get(`vector.proof_generation:${nodeId}`) as { value: string } | undefined)?.value ?? null
  }

  private markChecked(state: VectorRuntimeState, bundle: VectorBundle, generation: string | null, observed?: Pick<ScanNode, 'pendingInput' | 'pendingChecksum'>): void {
    if (!generation || !this.current(state)) return
    this.db.transaction(() => {
      if (!this.current(state) || this.proofGeneration(bundle.nodeId) !== generation) return
      // Only a fresh remote receipt can acknowledge a snapshot present when
      // lookup began. A cached receipt is not evidence of another upload.
      if (state.accountId && observed?.pendingChecksum === bundle.checksum && observed.pendingInput === bundle.inputHash) {
        acknowledgeVectorUpload(this.db, state, {
          accountId: state.accountId, endpointId: state.endpointId, nodeId: bundle.nodeId,
          profileId: bundle.profileId, inputHash: bundle.inputHash, checksum: bundle.checksum,
        }, () => this.current(state))
      }
      this.db.prepare('DELETE FROM metadata WHERE key=?').run(this.missKey(state, bundle.nodeId))
      this.db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run(this.receiptKey(state, bundle.nodeId), JSON.stringify({
        nodeId: bundle.nodeId, inputHash: bundle.inputHash, profileId: bundle.profileId, checksum: bundle.checksum, checkedAt: Date.now(), proofGeneration: generation,
      }))
    }).immediate()
  }

  /** A timeout or 5xx can arrive after commit. Check this exact snapshot once before retransmission. */
  private async confirmUncertain(client: CacheTransport, state: VectorRuntimeState, sent: VectorCacheReceipt): Promise<void> {
    const { nodeId, inputHash, profileId, checksum } = sent
    if (profileId !== state.selection.id || typeof nodeId !== 'string') return
    const pending = this.uploads.find(nodeId, state)
    if (!pending || pending.checksum !== checksum || pending.inputHash !== inputHash || isExcludedFromCloudSync(this.db, 'nodes', nodeId)
      || vectorParentWaitUntil(this.db, state, nodeId, inputHash, checksum) > Date.now()) return
    const generation = this.proofGeneration(nodeId)
    const local = readCompatibleVectorBundle(this.db, nodeId, state)
    if (!local || local.checksum !== checksum || local.inputHash !== inputHash) return
    const [receipt] = await client.lookup([{ nodeId, inputHash, profileId }], state, this.abort.signal)
    if (!this.current(state) || receipt?.checksum !== checksum) return
    this.markChecked(state, local, generation, { pendingInput: inputHash, pendingChecksum: checksum })
    this.transportSucceeded(state)
  }

  async runBatch(): Promise<boolean> {
    if (this.stopped || this.running || !this.db.open) return false
    this.running = true
    try {
      const state = await this.prepare()
      if (!state || !this.current(state)) return false
      const client = this.client
      if (client && this.transportRetry && this.transportRetry.retryAfter > Date.now()) return this.restoreLocalProjection(state)
      if (this.refreshMisses) {
        const scope = this.missKey(state)
        // ':' immediately precedes ';' under SQLite's binary collation.
        this.db.prepare('DELETE FROM metadata WHERE key>=? AND key<?').run(scope + ':', scope + ';')
        this.refreshMisses = false
      }
      const moreUploads = client ? await this.flushUploads(client, state) : false
      if (!this.current(state)) return false
      if (client && this.transportRetry && this.transportRetry.retryAfter > Date.now()) return this.restoreLocalProjection(state)
      if (Date.now() < this.nextScanAt) return moreUploads
      if (!this.page.length) {
        const morePages = await this.readPage(client, state)
        if (!this.current(state)) return false
        if (!this.page.length) return morePages || moreUploads
      }
      return await this.applyPage(client, state)
    } finally { this.running = false }
  }

  private async flushUploads(client: CacheTransport, state: VectorRuntimeState): Promise<boolean> {
    if (this.transportRetry?.uncertain) {
      const sent = this.transportRetry.uncertain
      try { await this.confirmUncertain(client, state, sent) }
      catch (error) { if (this.current(state)) this.deferTransport(state, error, sent); throw error }
      if (!this.current(state)) return false
    }
    let completedUploads = 0, rejectedUploads = 0
    let quotaPressure = false
    for (const pending of this.uploads.due(state)) {
      if (!this.current(state)) return false
      const held = vectorParentWaitUntil(this.db, state, pending.nodeId, pending.inputHash, pending.checksum)
      if (held > Date.now()) {
        this.uploads.defer(pending, held, false)
        completedUploads++; continue
      }
      const proofGeneration = this.proofGeneration(pending.nodeId)
      try {
        const uploaded = await client.uploadPending(pending, state, this.abort.signal)
        if (!this.current(state)) return false
        if (uploaded) {
          completedUploads++
          this.uploads.succeeded()
          this.transportSucceeded(state)
        }
        const local = uploaded ? readCompatibleVectorBundle(this.db, pending.nodeId, state) : null
        if (local && local.inputHash === pending.inputHash && local.checksum === pending.checksum) this.markChecked(state, local, proofGeneration)
      }
      catch (error) {
        if (!this.current(state)) return false
        const stale = error instanceof VectorCacheTransportError && error.kind === 'stale'
        if (stale) {
          if (isExcludedFromCloudSync(this.db, 'nodes', pending.nodeId)
            || vectorParentWaitUntil(this.db, state, pending.nodeId, pending.inputHash, pending.checksum) > Date.now()) continue
          const node = this.db.prepare('SELECT content,title,archived,is_superseded FROM nodes WHERE id=?').get(pending.nodeId) as (ScanNode & { archived: number; is_superseded: number }) | undefined
          if (!node || node.archived || node.is_superseded || nodeEmbeddingInputHash(node.content, node.title) !== pending.inputHash) {
            if (acknowledgeVectorUpload(this.db, state, pending, () => this.current(state))) completedUploads++
            continue
          }
        }
        const status = error instanceof VectorCacheTransportError && error.kind === 'http' ? error.status : undefined
        const rejected = status === 400 || status === 404 || status === 409
          || (error instanceof VectorCacheTransportError && error.kind === 'protocol')
        const retryAfter = Math.max(retryAt(rejected ? pending.attempts : 0),
          error instanceof VectorCacheTransportError ? error.retryAfter ?? 0 : 0)
        const deferred = this.uploads.defer(pending, retryAfter, true)
        if (stale && !deferred) continue
        log.warn(`upload deferred: ${(error as Error).message}`)
        if (!rejected) {
          const { nodeId, inputHash, profileId, checksum } = pending
          const uncertain = (!status && !stale) || status === 408 || (status != null && status >= 500)
          this.deferTransport(state, error, uncertain ? { nodeId, inputHash, profileId, checksum } : undefined)
          return false
        }
        this.transportSucceeded(state)
        if (deferred && (status === 400 || status === 404)) {
          deferVectorParent(this.db, state, pending.nodeId, {
            inputHash: pending.inputHash, profileId: pending.profileId, checksum: pending.checksum, retryAfter,
            confirmedGeneration: pending.retryAfter === PARENT_CONFIRMED_READY ? proofGeneration ?? undefined : undefined,
          })
        }
        // Give the next node a chance, but bound bursts on large rejected queues.
        completedUploads++
        quotaPressure ||= status === 409
        if (++rejectedUploads >= 2) {
          this.uploads.pause(pending, client, quotaPressure)
          break
        }
      }
    }
    if (!this.current(state)) return false
    let moreUploads = completedUploads === UPLOAD_BATCH_SIZE
    if (this.uploads.needsProbe) {
      try { moreUploads = await this.uploads.probe(client, state, this.abort.signal, () => this.current(state)) || moreUploads }
      catch (error) {
        if (this.current(state)) this.deferTransport(state, error)
        throw error
      }
      if (!this.current(state)) return false
    }
    return moreUploads
  }

  private async readPage(client: CacheTransport | null, state: VectorRuntimeState): Promise<boolean> {
    const cursor = (this.db.prepare('SELECT value FROM metadata WHERE key=?').get(this.cursorKey(state)) as { value: string } | undefined)?.value ?? ''
    // Starting from the beginning already honors any previous request.
    // Changes arriving during lookup or processing still request another pass.
    if (!cursor) { this.retryScanAt = Infinity; this.rescanRequested = false; this.waitingForCache = false }
    const nodes = this.db.prepare(`SELECT n.id,n.content,n.title,m.value AS proofGeneration,
      q.input_hash AS pendingInput,q.checksum AS pendingChecksum,e.id IS NOT NULL AS excluded
      FROM nodes n LEFT JOIN metadata m ON m.key='vector.proof_generation:' || n.id
      LEFT JOIN vector_upload_queue q ON q.node_id=n.id AND q.account_id=? AND q.endpoint_id=? AND q.profile_id=?
      LEFT JOIN cloud_sync_excluded e ON e.tbl='nodes' AND e.id=n.id
      WHERE n.id>? AND n.archived=0 AND n.is_superseded=0 ORDER BY n.id LIMIT 200`)
      .all(state.accountId, state.endpointId ?? '', state.selection.id, cursor) as ScanNode[]
    if (!nodes.length) {
      this.saveCursor(state, '')
      const again = this.rescanRequested; this.rescanRequested = false
      this.nextScanAt = again ? 0 : Math.max(Date.now(), Math.min(Date.now() + 6 * 60 * 60_000, this.retryScanAt))
      return again
    }
    const eligible = nodes.filter(n => nodeEmbeddingInput(n.content, n.title).trim())
    if (!eligible.length) { this.saveCursor(state, nodes.at(-1)!.id); return true }
    const keys = eligible.map(node => ({ nodeId: node.id, inputHash: nodeEmbeddingInputHash(node.content, node.title), profileId: state.selection.id }))
    const checked = new Map<string, VectorCacheReceipt>()
    const deferred = new Set<string>()
    if (client) for (const [index, node] of eligible.entries()) {
      const receipt = this.checkedReceipt(state, node)
      if (receipt) { checked.set(node.id, receipt); continue }
      const { inputHash } = keys[index]
      let until = node.excluded ? Infinity : vectorParentWaitUntil(this.db, state, node.id, inputHash, node.pendingChecksum ?? undefined)
      if (this.watching && (!state.backgroundBuilder || !this.deps.allowGeneration())) {
        const miss = this.readRetry<CacheMiss>(this.missKey(state, node.id))
        if (miss?.inputHash === inputHash && miss.proofGeneration === node.proofGeneration) {
          this.waitingForCache = true
          until = Math.max(until, miss.retryAfter)
        }
      }
      if (until > Date.now()) { deferred.add(node.id); this.retryScanAt = Math.min(this.retryScanAt, until) }
    }
    const unchecked = keys.filter(key => !checked.has(key.nodeId) && !deferred.has(key.nodeId))
    this.pageRevision = this.lookupRevision
    let receipts: VectorCacheReceipt[] = []
    if (client && unchecked.length) {
      try { receipts = await client.lookup(unchecked, state, this.abort.signal) }
      catch (error) { if (this.current(state)) this.deferTransport(state, error); throw error }
      if (!this.current(state)) return false
      this.transportSucceeded(state)
    }
    const byId = new Map([...checked, ...receipts.map(r => [r.nodeId, r] as const)])
    this.page = eligible.map((node, index) => ({ node, key: keys[index], remote: byId.get(node.id) ?? null, remoteFresh: !checked.has(node.id), deferred: deferred.has(node.id) }))
    return true
  }

  private async applyPage(client: CacheTransport | null, state: VectorRuntimeState): Promise<boolean> {
    let processed = 0
    while (this.page.length && processed++ < 10) {
      const item = this.page[0]
      if (!this.current(state)) return false
      const now = this.db.prepare('SELECT content,title,archived,is_superseded FROM nodes WHERE id=?').get(item.node.id) as (ScanNode & { archived: number; is_superseded: number }) | undefined
      if (!now || now.archived || now.is_superseded || nodeEmbeddingInputHash(now.content, now.title) !== item.key.inputHash || this.proofGeneration(item.node.id) !== item.node.proofGeneration) {
        this.rescanRequested = true;
        this.saveCursor(state, item.node.id); this.page.shift(); continue
      }
      const local = readCompatibleVectorBundle(this.db, item.node.id, state)
      if (item.deferred) {
        // A delayed lookup is not a cache miss. Only restore verified local bytes.
        if (local && !isVectorProjectionCurrent(this.db, local, state)) commitVectorBundle(this.db, local, state, false, undefined, () => this.current(state))
      } else if (item.remote && client) {
        if (local?.checksum === item.remote.checksum) {
          if (isVectorProjectionCurrent(this.db, local, state) || commitVectorBundle(this.db, local, state, false, undefined, () => this.current(state))) { if (item.remoteFresh) this.markChecked(state, local, item.node.proofGeneration, item.node) }
        }
        else {
          const priorPending = this.uploads.find(item.node.id, state)
          let downloaded
          try { downloaded = await client.download(item.key, state, this.abort.signal) }
          catch (error) {
            if (!this.current(state)) return false
            // Keep transport backoff, but retry this node on the next pass
            // instead of permanently pinning the cursor to one bad download.
            this.saveCursor(state, item.node.id); this.page.shift()
            if (error instanceof VectorCacheTransportError && error.kind === 'stale' && this.proofGeneration(item.node.id) !== item.node.proofGeneration) {
              this.rescanRequested = true; continue
            }
            this.retryScanAt = Math.min(this.retryScanAt, Date.now() + 60_000)
            this.deferTransport(state, error)
            throw error
          }
          if (!this.current(state)) return false
          this.transportSucceeded(state)
          if (this.proofGeneration(item.node.id) !== item.node.proofGeneration) { this.rescanRequested = true; this.saveCursor(state, item.node.id); this.page.shift(); continue }
          if (downloaded && commitVectorBundle(this.db, downloaded, state, false, priorPending, () => this.current(state))) this.markChecked(state, downloaded, item.node.proofGeneration)
          else this.retryScanAt = Math.min(this.retryScanAt, Date.now() + 60_000)
        }
      } else if (local) {
        const pending = client ? this.uploads.find(item.node.id, state) : undefined
        // A later slice may have delivered this snapshot after the lookup
        // returned a miss. Never requeue acknowledged bytes from a stale page.
        const snapshotRetired = client && !pending && item.node.pendingChecksum !== null
        if (snapshotRetired && !this.checkedReceipt(state, item.node)) {
          // The server may have returned different authoritative bytes.
          // Require a new lookup rather than inferring a receipt from deletion.
          this.rescanRequested = true
        }
        const needsQueueUpdate = !!client && !snapshotRetired && (!pending || pending.inputHash !== local.inputHash
          || pending.checksum !== local.checksum || pending.payloadJson !== JSON.stringify(local))
        if (needsQueueUpdate || !isVectorProjectionCurrent(this.db, local, state)) {
          commitVectorBundle(this.db, local, state, needsQueueUpdate, undefined, () => this.current(state))
        }
      } else if (client && (!state.backgroundBuilder || !this.deps.allowGeneration())) {
        this.deferMiss(state, item)
      } else if (this.deps.allowGeneration() && Date.now() >= this.generationCooldown) {
        const retryKey = `vector.generate_retry:${JSON.stringify([state.endpointId ?? null, state.accountId, state.selection.id, item.node.id])}`
        let retry: { inputHash: string; retryAfter: number } | null = null
        try { const row = this.db.prepare('SELECT value FROM metadata WHERE key=?').get(retryKey) as { value: string } | undefined; retry = row ? JSON.parse(row.value) : null } catch { /* Replace invalid advisory state after a real attempt. */ }
        if (retry?.inputHash === item.key.inputHash && retry.retryAfter > Date.now()) { this.retryScanAt = Math.min(this.retryScanAt, retry.retryAfter); this.saveCursor(state, item.node.id); this.page.shift(); continue }
        const segments = segmentForEmbedding(nodeEmbeddingInput(item.node.content, item.node.title))
        if (segments.length > VECTOR_CACHE_LIMITS.segments || segments.length * state.selection.profile.dimensions * 4 > VECTOR_CACHE_LIMITS.vectorBytes) {
          this.db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run(retryKey, JSON.stringify({ inputHash: item.key.inputHash, retryAfter: Number.MAX_SAFE_INTEGER, reason: 'node_limit' }))
          this.saveCursor(state, item.node.id); this.page.shift(); continue
        }

        let made = 0, generationFailed = false
        try {
          made = await generateNodeVectorBundle(this.db, item.node.id, this.deps.config(), {
            signal: this.abort.signal, expectedEpoch: state.epoch,
            onGenerationFailure: () => { generationFailed = true },
            fetchCached: async (nodeId, inputHash, expected, signal) => {
              if (nodeId === item.key.nodeId && inputHash === item.key.inputHash && expected.epoch === state.epoch) return null
              return client ? client.download({ nodeId, inputHash, profileId: expected.selection.id }, expected, signal) : null
            },
          })
        } catch (error) {
          if (!this.current(state)) return false
          log.warn(`node generation deferred: ${(error as Error).message}`)
        }
        if (!this.current(state)) return false
        if (generationFailed) {
          this.db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run(retryKey, JSON.stringify({ inputHash: item.key.inputHash, retryAfter: Date.now() + 5 * 60_000, reason: 'generation_failed' }))
          this.generationCooldown = Date.now() + 60_000
          this.retryScanAt = Math.min(this.retryScanAt, this.generationCooldown)
        } else if (!made) this.retryScanAt = Math.min(this.retryScanAt, Date.now() + 60_000)
      } else if (this.deps.allowGeneration() && Date.now() < this.generationCooldown) {
        this.retryScanAt = Math.min(this.retryScanAt, this.generationCooldown)
      } else if (!local) {
        this.retryScanAt = Math.min(this.retryScanAt, Date.now() + 60_000)
      }
      this.saveCursor(state, item.node.id); this.page.shift()
    }
    return true
  }

  dispose(): void {
    if (this.stopped) return
    this.stopped = true; this.abort.abort(); this.client?.dispose(); this.uninstall?.(); this.page = []
    this.cancelNotice()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.runtime && this.db.open) this.db.transaction(() => {
      const owner = this.db.prepare("SELECT value FROM metadata WHERE key='vector.desktop_owner'").get() as { value: string } | undefined
      if (owner?.value === this.ownerId) {
        const current = readVectorRuntime(this.db)
        if (current) invalidateVectorRuntime(this.db, current.epoch)
        this.db.prepare("DELETE FROM metadata WHERE key='vector.desktop_owner' AND value=?").run(this.ownerId)
      }
    }).immediate()
  }
}
