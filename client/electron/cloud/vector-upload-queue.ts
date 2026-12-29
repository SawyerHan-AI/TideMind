import type Database from 'better-sqlite3'
import type { VectorRuntimeState } from '@server/db/vector-cache-store.js'
import { PARENT_CONFIRMED_READY, vectorParentWaitUntil } from '@server/db/vector-parent-sync.js'
import { VECTOR_CACHE_LIMITS } from '@server/embedding/bundle-contract.js'
import type { PendingVectorUpload, VectorCacheClient, VectorCacheReceipt } from './vector-cache-client.js'

export const UPLOAD_BATCH_SIZE = 10
type DueUpload = PendingVectorUpload & { attempts: number; retryAfter: number; lastRowId: number }
type ParentCandidate = VectorCacheReceipt & { seq: number; retry: number }
type ParentReader = Partial<Pick<VectorCacheClient, 'parents'>>

const payload = `account_id AS accountId, endpoint_id AS endpointId, node_id AS nodeId,
  profile_id AS profileId, input_hash AS inputHash, checksum, payload_json AS payloadJson`
const eligible = `FROM vector_upload_queue q
  WHERE account_id=? AND endpoint_id=? AND profile_id=?
    AND NOT EXISTS (SELECT 1 FROM cloud_sync_excluded e WHERE e.tbl='nodes' AND e.id=q.node_id)`

function scope(state: VectorRuntimeState) {
  return [state.accountId, state.endpointId ?? '', state.selection.id]
}

/**
 * The queue owns scheduling only. Upload and acknowledgement always recheck
 * the full snapshot identity. Rowids merely delimit a burst of pending work.
 */
export class VectorUploadQueue {
  private cooldown = 0
  private rejectedBatches = 0
  private pausePriority = false
  private backlogThrough = 0
  private checkedThrough = 0
  private legacy = false
  private replacementsOnly = false

  constructor(private readonly db: Database.Database) {}

  find(nodeId: string, state: VectorRuntimeState): PendingVectorUpload | undefined {
    return this.db.prepare(`SELECT ${payload} FROM vector_upload_queue
      WHERE account_id=? AND endpoint_id=? AND profile_id=? AND node_id=?`)
      .get(...scope(state), nodeId) as PendingVectorUpload | undefined
  }

  due(state: VectorRuntimeState): DueUpload[] {
    const now = Date.now()
    const paused = now < this.cooldown
    if (paused && this.pausePriority) return []
    // idx_vector_upload_due already orders ties by rowid. Sorting by node ID
    // would load and sort every equally due payload to select just one batch.
    const sql = `SELECT ${payload}, attempts, retry_after AS retryAfter,
      (SELECT MAX(rowid) FROM vector_upload_queue) AS lastRowId ${eligible}`
    const due = this.db.prepare(sql + ' AND retry_after<=? ORDER BY retry_after,q.rowid LIMIT ?')
      .all(...scope(state), paused ? PARENT_CONFIRMED_READY : now, UPLOAD_BATCH_SIZE) as DueUpload[]
    if (paused && due.length < UPLOAD_BATCH_SIZE) {
      // A bad backlog must not strand work that arrived after the pause.
      const fresh = this.db.prepare(sql + ' AND retry_after=0 AND q.rowid>? ORDER BY q.rowid LIMIT ?')
        .all(...scope(state), this.backlogThrough, UPLOAD_BATCH_SIZE - due.length) as DueUpload[]
      due.push(...fresh)
    }
    return due
  }

  defer(item: DueUpload, until: number, attempted: boolean): boolean {
    const result = this.db.prepare(`UPDATE vector_upload_queue SET retry_after=?, attempts=attempts+?
      WHERE account_id=? AND endpoint_id=? AND node_id=? AND profile_id=? AND input_hash=? AND checksum=?`)
      .run(until, Number(attempted), item.accountId, item.endpointId ?? '', item.nodeId,
        item.profileId, item.inputHash, item.checksum)
    return result.changes > 0
  }

  succeeded(): void { this.rejectedBatches = 0 }

  pause(item: DueUpload, client: ParentReader, quota: boolean): void {
    const now = Date.now()
    // Eligibility and replaceability answer different questions. Neither
    // result covers a page inspected under the other mode.
    if (quota !== this.replacementsOnly) this.checkedThrough = 0
    this.replacementsOnly = quota
    // A successful priority upload may have removed the last row. SQLite
    // can reuse that rowid. Never use it to acknowledge an upload.
    const last = this.db.prepare('SELECT MAX(rowid) FROM vector_upload_queue').pluck().get() as number | null
    this.backlogThrough = Math.min(item.lastRowId, last ?? 0)
    this.checkedThrough = Math.min(this.checkedThrough, this.backlogThrough)
    this.rejectedBatches = Math.min(3, this.rejectedBatches + 1)
    // A failing priority lane must also pause, even during 25ms scan slices.
    this.pausePriority = now < this.cooldown || item.retryAfter === PARENT_CONFIRMED_READY
    // A parent hint does not guarantee quota. In particular a full account
    // can still replace an existing bundle. Preserve at least the old rate
    // for untried candidates, even if every earlier priority row failed.
    const checkedMissing = !this.replacementsOnly && !this.legacy && !!client.parents && item.retryAfter === 0
      && this.checkedThrough >= item.lastRowId
    const firstPass = !item.attempts && !checkedMissing
    this.cooldown = now + (firstPass ? 2 : 2 ** this.rejectedBatches) * 60_000
  }

  get needsProbe(): boolean { return !this.legacy && this.checkedThrough < this.backlogThrough }

  /**
   * After repeated rejections look ahead without loading vector bytes. The
   * result can only change ordering, never clear a pending upload. Unknown
   * (over-budget) parents are still eligible for an ordinary single upload.
   */
  async probe(client: ParentReader, state: VectorRuntimeState, signal: AbortSignal, current: () => boolean): Promise<boolean> {
    if (!client.parents) { this.legacy = true; return false }
    const untried = this.replacementsOnly ? 'retry_after BETWEEN -1 AND 0' : 'retry_after=0'
    const keys = this.db.prepare(`SELECT q.rowid AS seq, node_id AS nodeId, input_hash AS inputHash,
      profile_id AS profileId, checksum, retry_after AS retry ${eligible}
      AND ${untried} AND attempts=0 AND q.rowid>? AND q.rowid<=?
      ORDER BY q.rowid LIMIT ?`).all(...scope(state), this.checkedThrough, this.backlogThrough,
      VECTOR_CACHE_LIMITS.lookupKeys) as ParentCandidate[]
    const next = keys.length === VECTOR_CACHE_LIMITS.lookupKeys ? keys.at(-1)!.seq : this.backlogThrough
    const candidates = keys.filter(key => vectorParentWaitUntil(this.db, state, key.nodeId, key.inputHash, key.checksum) <= Date.now())
    const ready = candidates.length ? await client.parents(candidates, state, signal, this.replacementsOnly) : []
    if (!current()) return false
    if (ready === null) { this.legacy = true; return false }

    const changes = candidates.flatMap((item, i) => {
      const priority = ready[i] === false ? 0 : PARENT_CONFIRMED_READY
      return item.retry === priority ? [] : [{ item, priority }]
    })
    if (changes.length) {
      this.db.transaction(() => {
        const update = this.db.prepare(`UPDATE vector_upload_queue SET retry_after=?
          WHERE account_id=? AND endpoint_id=? AND profile_id=? AND node_id=?
            AND input_hash=? AND checksum=? AND retry_after=? AND attempts=0`)
        for (const { item, priority } of changes) {
          update.run(priority, ...scope(state), item.nodeId, item.inputHash, item.checksum, item.retry)
        }
      })()
    }
    this.checkedThrough = next
    const identified = ready.includes(true) && ready.includes(false)
    if (this.replacementsOnly && identified) this.pausePriority = false
    return changes.length > 0 || this.needsProbe
  }
}
