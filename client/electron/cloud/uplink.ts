import type Database from 'better-sqlite3'
import { getCloudBaseUrl, refreshTokenIfNeeded } from './auth-client.js'
import { createLogger } from '../../../src/utils/logger.js'
import { captureVectorParentSync } from '@server/db/vector-parent-sync.js'
import { INSTALLATION_ID_HEADER, getInstallationId } from './device.js'
import { handleUploadRejections } from './upload-rejections.js'
import { isDerivedNode } from '@server/metabolism/derived-sources.js'
import { shouldSendInitialFlagForUplink } from './initial-sync-state.js'
import { clearUploadRelease, isUploadDeferred, readUploadRelease } from './upload-deferral.js'
import { noteUnauthorized } from './unauthorized.js'
import { normalizeUploadRow, parseBulkAcknowledgement } from './reconciler-utils.js'

const log = createLogger('cloud-uplink')

const UPLINK_BATCH = 50
// 和 /api/v1/sync/* 的请求上限一致。字符数不能反映 UTF-8 编码、JSON 转义后的体积。
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024

interface UplinkRun {
  cancelled: boolean
  claim?: { table: 'nodes' | 'links'; ids: string[] }
}
const active = new WeakMap<Database.Database, { run: UplinkRun; promise: Promise<number> }>()

/** 查看队列时不认领记录。只有能立即发送的写入和待结算的放行标记需要令牌。 */
export function hasPendingUplink(db: Database.Database): boolean {
  return active.has(db) || hasReadyUpload(db, false)
}

function hasReadyUpload(db: Database.Database, linksOnly: boolean): boolean {
  if (!linksOnly && readUploadRelease(db) !== null) return true
  const rows = db.prepare(`
    SELECT d.tbl, d.id FROM cloud_dirty d
    WHERE d.tbl IN ('nodes','links') AND (? = 0 OR d.tbl = 'links') AND d.id > ''
      AND NOT EXISTS (SELECT 1 FROM cloud_sync_excluded e WHERE e.tbl = d.tbl AND e.id = d.id)
  `).iterate(Number(linksOnly)) as Iterable<{ tbl: 'nodes' | 'links'; id: string }>
  const now = Date.now()
  for (const row of rows) if (!isUploadDeferred(row.tbl, row.id, now)) return true
  return false
}

// 硬限在逐条仲裁前拒绝整张节点表，按 ID 退避只会让下一批 50 条接着撞限。
// 网络与限流则影响同一端点的两张表。两类等待都不占用定时器或数据库事务。
type Retry = { delay: number; until: number }
type UplinkBackoff = { endpoint: string; quota?: Retry; transport?: Retry }
const backoffs = new WeakMap<Database.Database, UplinkBackoff>()

/** 手动重试、账号或计划变化时放行。已在途的旧请求只能修改被移除的旧对象。 */
export function clearUplinkBackoff(db: Database.Database): void {
  backoffs.delete(db)
}

function nextRetry(previous: Retry | undefined, base: number, cap: number, retryAfter = 0): Retry {
  const delay = Math.min(cap, Math.max(base, (previous?.delay ?? 0) * 2))
  return { delay, until: Date.now() + Math.max(delay, retryAfter) }
}

function retryAfterMs(raw?: string | null): number {
  const value = raw?.trim()
  if (!value) return 0
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 3_600_000) : 0
}

class UploadFailure extends Error {
  constructor(message: string, readonly status = 0, readonly retryAfter = 0, readonly memoryCap = false) {
    super(message)
  }
}

function transportFailure(error: unknown): never {
  throw new UploadFailure(error instanceof Error ? error.message : String(error))
}

/** stop/退出在关闭 DB 前同步归还已 claim 的批次；迟到网络回调不得再访问 DB。 */
export function cancelActiveUplink(db: Database.Database): void {
  clearUplinkBackoff(db)
  const run = active.get(db)?.run
  if (!run) return
  if (run.claim) requeueDirty(db, run.claim.table, run.claim.ids)
  run.cancelled = true
  active.delete(db)
}

type BulkUpsertResponse = ReturnType<typeof parseBulkAcknowledgement>

// 实时上行和对账共用。缺少安装标识会被云端当作旧客户端，读取失败时保留批次重试。
export async function postBulkUpsert(
  db: Database.Database,
  token: string,
  table: 'nodes' | 'links',
  items: Record<string, unknown>[],
  isInitial: boolean,
  cancelled: () => boolean,
): Promise<BulkUpsertResponse> {
  if (cancelled()) throw new Error('aborted')
  const body = JSON.stringify({ table, is_initial_reconcile: isInitial, items })
  // 保持顺序，逐个校验子批回执。中途失败时仍由调用方保留整个未确认批。
  if (items.length > 1 && Buffer.byteLength(body) > MAX_UPLOAD_BYTES) {
    const mid = Math.floor(items.length / 2)
    const first = await postBulkUpsert(db, token, table, items.slice(0, mid), isInitial, cancelled)
    const second = await postBulkUpsert(db, token, table, items.slice(mid), isInitial, cancelled)
    return { processed: first.processed + second.processed, skipped: [...first.skipped, ...second.skipped] }
  }
  const finishParents = table === 'nodes' ? captureVectorParentSync(db) : undefined
  const res = await fetch(`${getCloudBaseUrl()}/api/v1/sync/bulk-upsert`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      [INSTALLATION_ID_HEADER]: getInstallationId(db),
    },
    body,
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  }).catch(transportFailure)
  if (cancelled()) throw new Error('aborted')
  if (!res.ok) {
    noteUnauthorized(res.status)
    // 读取错误体时断线也要保留已收到的状态码和 Retry-After。
    const text = await res.text().catch(() => '')
    if (cancelled()) throw new Error('aborted')
    let memoryCap = false
    if (res.status === 403 && table === 'nodes') {
      try {
        const data = JSON.parse(text)
        memoryCap = data?.error === 'quota_exceeded' && data.resource === 'cloud_memory'
      } catch { /* 其他 403 保留原错误路径 */ }
    }
    throw new UploadFailure(`bulk-upsert ${res.status}: ${text.slice(0, 200)}`,
      res.status, retryAfterMs(res.headers?.get('Retry-After')), memoryCap)
  }
  const data = await res.json().catch(transportFailure)
  if (cancelled()) throw new Error('aborted')
  const result = parseBulkAcknowledgement(data, items)
  finishParents?.(items, result.skipped)
  return result
}

/**
 * 原子"取 + 删"一批脏集 id。
 *
 * 取删必须原子:上行期间用户若再改同一 id,nodes/links 触发器会**重新**把它 INSERT 进脏集
 * (脏集此刻已被删空该 id),于是下次 pump 会再上行最新版本 —— 不丢更新。若取了不删,
 * 上行后再删会把"期间的新改动"一起删掉(TOCTOU 丢更新)。
 */
export function claimDirty(
  db: Database.Database,
  table: 'nodes' | 'links',
  limit: number,
  skip?: (id: string) => boolean,
  after = '',
): string[] {
  const claim = db.transaction(() => {
    // 不上传名单内的记录(被云端拒收的非主设备整理结果)永不取出。
    // 先取全部 id 再过滤、最后限量:若先 LIMIT 再过滤,被跳过的记录达到一页时会一直
    // 占满这一页,排在后面的正常记录永远取不到。
    // 按 id 顺序分页扫描,凑够 limit 条即停:脏集很大时不必每次把全部 id 读出来。
    const page = db.prepare(`
      SELECT d.id FROM cloud_dirty d WHERE d.tbl = ? AND d.id > ?
        AND NOT EXISTS (SELECT 1 FROM cloud_sync_excluded e WHERE e.tbl = d.tbl AND e.id = d.id)
      ORDER BY d.id LIMIT ?
    `)
    const pageSize = Math.max(1, limit)
    const ids: string[] = []
    let cursor = after
    for (;;) {
      const rows = page.all(table, cursor, pageSize) as Array<{ id: string }>
      for (const { id } of rows) {
        if (ids.length >= limit) break
        if (!skip?.(id)) ids.push(id)
      }
      if (ids.length >= limit || rows.length < pageSize) break
      cursor = rows[rows.length - 1].id
    }
    if (ids.length > 0) {
      const del = db.prepare(`DELETE FROM cloud_dirty WHERE tbl = ? AND id = ?`)
      for (const id of ids) del.run(table, id)
    }
    return ids
  })
  return claim()
}

/** 上行失败 → 重新入脏集(下次 pump 重试)。 */
function requeueDirty(db: Database.Database, table: 'nodes' | 'links', ids: string[]): void {
  const requeue = db.transaction(() => {
    const ins = db.prepare(`INSERT OR IGNORE INTO cloud_dirty (tbl, id) VALUES (?, ?)`)
    for (const id of ids) ins.run(table, id)
  })
  requeue()
}

/**
 * M7:记录"有净增节点被云端配额拒绝(quota_exhausted)"的时间戳,供 UI 提示用户升级。
 * 这些项不 requeue(避免 3s pump 死循环空打被拒请求),靠 ≤7 天 reconcile 兜底重推,不丢数据。
 */
function markQuotaExhausted(db: Database.Database): void {
  try {
    db.prepare(`INSERT OR REPLACE INTO metadata (key, value) VALUES ('cloud.quota_exhausted_at', ?)`)
      .run(new Date().toISOString())
  } catch { /* metadata 写失败不阻塞上行主流程 */ }
}

/**
 * 实时上行 pump(M6,把本地写从 ≤7 天 reconcile 慢通道升级到秒级)。
 *
 * 本地任何 nodes/links 写(用户编辑 / digest)→ 触发器记入 cloud_dirty。pump 取脏集 → 整行
 * bulk-upsert 上行 → 删脏集。复用服务端 /bulk-upsert(通用 upsert + (edit_seq,updated) 因果裁决 +
 * non-initial 不回写派生字段),**server 零改动**。冲突由服务端裁决,本地不重试坏行。
 *
 * 不丢更新:claimDirty 取删原子 + 失败重新入脏集。inflight 去重。reconcile(≤7天)仍是兜底。
 */
export function pumpUplink(db: Database.Database, shouldStop: () => boolean = () => false): Promise<number> {
  if (shouldStop()) return Promise.resolve(0)
  // 定时上行与拉取前的上行共享结果，后者不能在前者未确认时提前开始下拉。
  const pending = active.get(db)
  if (pending) return pending.promise
  const run: UplinkRun = { cancelled: false }
  const promise = runUplink(db, run, () => run.cancelled || shouldStop()).finally(() => {
    // 停止后同一个连接可立即开始新一轮，旧请求晚到不能清掉新任务。
    if (active.get(db)?.run === run) active.delete(db)
  })
  active.set(db, { run, promise })
  return promise
}

async function runUplink(db: Database.Database, run: UplinkRun, cancelled: () => boolean): Promise<number> {
  let uploaded = 0
  let quotaExhausted = 0
  let retry = backoffs.get(db)
  try {
    const endpoint = getCloudBaseUrl()
    if (retry?.endpoint !== endpoint) {
      retry = { endpoint }
      backoffs.set(db, retry)
    }
    if ((retry.transport?.until ?? 0) > Date.now()) return 0
    let nodesBlocked = (retry.quota?.until ?? 0) > Date.now()
    if (!hasReadyUpload(db, nodesBlocked)) return 0
    let token: string | null
    try { token = await refreshTokenIfNeeded() } catch (error) { transportFailure(error) }
    if (cancelled() || !token) return 0
    // 本轮开始时已存在的放行标记:只有它对应的记录保证能赶上本轮的节点阶段。
    const releaseAtStart = readUploadRelease(db)

    for (const table of ['nodes', 'links'] as const) {
      if (table === 'nodes' && nodesBlocked) continue
      // 一次运行内同一条记录只取一次:拒收处理可能把记录放回待上传集合,不加这一条
      // 循环就没有出口。未到期的推迟记录同样不取。
      const seen = new Set<string>()
      const skip = (id: string) => seen.has(id) || isUploadDeferred(table, id)
      let cursor = ''
      for (;;) {
        if (cancelled()) return uploaded
        // 推迟记录可能占据许多页。沿用上一批的游标，扫完再回头收取期间新建的较小 ID。
        let ids = claimDirty(db, table, UPLINK_BATCH, skip, cursor)
        if (!ids.length && cursor) ids = claimDirty(db, table, UPLINK_BATCH, skip)
        if (!ids.length) break
        cursor = ids[ids.length - 1]
        for (const id of ids) seen.add(id)
        run.claim = { table, ids }
        try {
          const placeholders = ids.map(() => '?').join(',')
          const rows = (db.prepare(`SELECT * FROM ${table} WHERE id IN (${placeholders})`).all(...ids) as Record<string, unknown>[])
            .map(normalizeUploadRow)
          // rows 缺的 id = 本地已 hard-delete:脏集已在 claim 时删除,无需上行(删除传播靠 reconcile)。
          if (rows.length === 0) continue
          // 整理结果单独成批:只有它们需要首次同步标志(见 initial-sync-state),
          // 普通记忆的上传语义保持不变。
          const derived = table === 'nodes' && shouldSendInitialFlagForUplink(db)
            ? rows.filter((row) => isDerivedNode(row as Parameters<typeof isDerivedNode>[0]))
            : []
          const skipped: BulkUpsertResponse['skipped'] = []
          if (derived.length) {
            const first = await postBulkUpsert(db, token, table, derived, true, cancelled)
            skipped.push(...first.skipped)
          }
          const plain = derived.length > 0 ? rows.filter((row) => !derived.includes(row)) : rows
          if (plain.length) {
            const second = await postBulkUpsert(db, token, table, plain, false, cancelled)
            skipped.push(...second.skipped)
          }
          if (cancelled()) throw new Error('aborted')
          // M7:服务端 net-growth 配额耗尽时把净增项标 quota_exhausted skip(返回 200,非整批失败)。
          // 这些项已在 claimDirty 时移出脏集,**不 requeue**(否则 3s pump 死循环空打被拒请求);
          // 靠 ≤7 天 reconcile 兜底重新上行(reconciler 不删本地、server manifest 始终显示缺失,
          // 升级 Pro 后下次 reconcile 自动补齐)。仅记时间戳供 UI 提示,不丢数据。
          const qe = skipped.filter((s) => s.reason === 'quota_exhausted')
          quotaExhausted += qe.length
          // 主设备把关的拒收在取下一批(尤其是链接批次)之前处理完:被拒节点的链接
          // 会被软删除并排除,不再上传。
          const { handled } = await handleUploadRejections(db, table, skipped, {
            items: rows, cancelled, isInitial: derived.length > 0,
          })
          if (cancelled()) throw new Error('aborted')
          // 调用方用此计数决定是否刷新图谱。配额、旧版本和等待重试的跳过不算变更。
          uploaded += rows.length - skipped.length + handled.length
          if (table === 'nodes') retry.quota = undefined
        } catch (err) {
          if (run.cancelled) return uploaded
          requeueDirty(db, table, ids)
          if (cancelled()) return uploaded
          if (err instanceof UploadFailure && err.memoryCap) {
            retry.quota = nextRetry(retry.quota, 30_000, 3_600_000, err.retryAfter)
            nodesBlocked = true
            markQuotaExhausted(db)
            log.warn('云端记忆数量已达硬上限，本批节点已保留，继续上传链接')
            break
          }
          throw err
        } finally {
          run.claim = undefined
        }
      }
    }
    // 暂存记录放行后的这一轮已经把待上传的节点取完,之后恢复普通语义。
    // 本轮中途才发生的放行不清:它的记录可能已错过节点阶段,留给下一轮带标志上传。
    retry.transport = undefined
    if (!nodesBlocked && releaseAtStart !== null) clearUploadRelease(db, releaseAtStart)
    if (uploaded > 0) log.info(`实时上行处理 ${uploaded} 行`)
    if (quotaExhausted > 0) {
      markQuotaExhausted(db)
      log.warn(`实时上行有 ${quotaExhausted} 个净增节点被云端配额拒绝,靠 reconcile 兜底待升级重推`)
    }
  } catch (err) {
    if (cancelled()) return uploaded
    if (retry && err instanceof UploadFailure && (err.status === 0 || err.status === 429 || err.status >= 500)) {
      // 短暂掉线允许在下一轮 3 秒时重试。持续失败逐步延长，429 无有效提示时先等 30 秒。
      const base = err.status === 429 && !err.retryAfter ? 30_000 : 3_000
      retry.transport = nextRetry(retry.transport, base, 300_000, err.retryAfter)
    }
    log.warn(`uplink pump 中止(脏集保留下次重试): ${(err as Error).message}`)
  }
  return uploaded
}
