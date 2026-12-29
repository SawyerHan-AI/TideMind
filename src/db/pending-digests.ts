import type Database from 'better-sqlite3';
import { generateId } from '../utils/id.js';
import { now } from '../utils/time.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('pending-digests');

const MAX_RETRIES = 3;
// Exponential backoff: 1min, 5min, 15min
const BACKOFF_MINUTES = [1, 5, 15];

function computeNextRetry(retryCount: number): string {
  const minutes = BACKOFF_MINUTES[Math.min(retryCount, BACKOFF_MINUTES.length - 1)];
  const next = new Date(Date.now() + minutes * 60_000);
  return next.toISOString();
}

export function enqueuePendingDigest(
  db: Database.Database,
  traceId: string,
  inputJson: string,
  errorMessage: string,
): void {
  const id = generateId();
  db.prepare(`
    INSERT INTO pending_digests (id, trace_id, input_json, status, error_message, retry_count, created, next_retry_at)
    VALUES (?, ?, ?, 'pending', ?, 0, ?, ?)
  `).run(id, traceId, inputJson, errorMessage, now(), computeNextRetry(0));
  log.info(`Digest enqueued for retry: trace=${traceId}`);
}

/**
 * 异步 digest 的 in-flight 占位：进程内已经在处理这条 digest，所以直接以
 * status='processing' + processing_started_at=now() 写入，让 claimNextPendingDigest
 * 的 `WHERE status='pending'` 不会在 1 分钟 backoff 后把它抢走。
 *
 * 原因：enqueuePendingDigest 写的是 status='pending' + next_retry_at=now()+1min，
 * 而异步分支在同进程里 detached 处理同一条内容。若处理耗时 >1min（大内容/慢
 * embedding），digest-retry worker 会在 next_retry_at 到期后认领这条仍是 'pending'
 * 的行并 createNode 出第二个节点 → 静默重复。改成出生即 'processing'，只有真正
 * >10min 卡死或进程崩溃才会被 stale recovery（processing_started_at < cutoff）回收，
 * 正是 stale recovery 该兜的场景。
 */
export function enqueueInFlightDigest(
  db: Database.Database,
  traceId: string,
  inputJson: string,
): string {
  const id = generateId();
  const ts = now();
  db.prepare(`
    INSERT INTO pending_digests (id, trace_id, input_json, status, error_message, retry_count, created, next_retry_at, processing_started_at)
    VALUES (?, ?, ?, 'processing', 'in-flight', 0, ?, ?, ?)
  `).run(id, traceId, inputJson, ts, computeNextRetry(0), ts);
  log.info(`Digest enqueued in-flight (processing): trace=${traceId}`);
  return id;
}

export function claimNextPendingDigest(
  db: Database.Database,
): { id: string; trace_id: string; input_json: string; retry_count: number } | null {
  // 回收卡在 processing 状态超过 10 分钟的条目（进程崩溃等场景）。
  // 用 processing_started_at 判定：进入 processing 时写入，stale recovery 比对它；
  // 兼容 v19 之前的老数据（processing_started_at IS NULL）——把它们一并回收，
  // 免得被无限卡住。
  //
  // 修复 F5(2026-05-21): processing_started_at 列是 JS ISO
  // 'YYYY-MM-DDTHH:MM:SS.sssZ',原先用 `datetime('now', '-10 minutes')` 返回
  // 'YYYY-MM-DD HH:MM:SS'(空格分隔无 Z)。二者按字典序比较时 position 10 是
  // 'T' (0x54) vs ' ' (0x20),'T' > ' ',导致所有 ISO 字符串永远 ">" SQLite datetime
  // → stale 条件永远不触发,进程崩溃留下的 processing 行被无限卡住。
  // 改为 JS 侧算 cutoff 的 ISO 字符串再丢给 SQL,ISO 之间字典序 = 时间序。
  const staleCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
  // stale recovery 必须自带 MAX_RETRIES 上限:进程崩溃/OOM/被杀走不到
  // failPendingDigest 的 catch 路径,这里不封顶时毒丸 digest 会跨重启被无限
  // 重认领(且每轮可能在 createNode 与 complete 之间崩溃,重复建节点)。
  // 达到上限直接转 'failed',与 failPendingDigest 的状态机语义对齐。
  const staleRows = db.prepare(`
    UPDATE pending_digests
    SET retry_count = retry_count + 1,
        processing_started_at = NULL,
        status = CASE WHEN retry_count + 1 >= @maxRetries THEN 'failed' ELSE 'pending' END,
        completed_at = CASE WHEN retry_count + 1 >= @maxRetries THEN @nowStr ELSE completed_at END,
        error_message = CASE WHEN retry_count + 1 >= @maxRetries
          THEN 'stale recovery exhausted (process likely crashed while processing)'
          ELSE error_message END
    WHERE status = 'processing'
      AND (processing_started_at IS NULL OR processing_started_at < @staleCutoff)
    RETURNING status
  `).all({ maxRetries: MAX_RETRIES, nowStr: now(), staleCutoff }) as Array<{ status: string }>;
  if (staleRows.length > 0) {
    const staleFailed = staleRows.filter(r => r.status === 'failed').length;
    log.warn(`Recovered ${staleRows.length} stale processing digest(s)`
      + (staleFailed > 0 ? `, ${staleFailed} permanently failed (retry limit)` : ''));
  }

  // SELECT + UPDATE 放到同一事务 + 乐观锁 + RETURNING，避免多 worker 并发
  // 同时 claim 同一行。better-sqlite3 的 transaction() 会自动处理
  // BEGIN/COMMIT/ROLLBACK，并发安全依赖 sqlite 自身的写锁串行化。
  const currentTime = now();
  const claim = db.transaction(() => {
    const candidate = db.prepare(`
      SELECT id FROM pending_digests
      WHERE status = 'pending' AND next_retry_at <= ?
      ORDER BY next_retry_at ASC
      LIMIT 1
    `).get(currentTime) as { id: string } | undefined;

    if (!candidate) return null;

    // 乐观锁：WHERE 带 status = 'pending'；用 RETURNING 一步拿回 claim 后的行。
    const row = db.prepare(`
      UPDATE pending_digests
      SET status = 'processing', processing_started_at = ?
      WHERE id = ? AND status = 'pending'
      RETURNING id, trace_id, input_json, retry_count
    `).get(currentTime, candidate.id) as
      | { id: string; trace_id: string; input_json: string; retry_count: number }
      | undefined;

    // 理论上同事务 + 写锁不会走到这里，但兼顾 sqlite 的 BUSY retry 语义。
    return row ?? null;
  }).immediate();

  return claim;
}

// Every stale recovery or failed attempt increments retry_count. An older
// callback must not settle a newer claim, even when both share a trace ID.
export function completePendingDigest(db: Database.Database, id: string, attempt = 0): void {
  db.prepare("DELETE FROM pending_digests WHERE id=? AND status='processing' AND retry_count=?").run(id, attempt);
}

export function failPendingDigest(
  db: Database.Database,
  id: string,
  errorMessage: string,
  attempt?: number,
): void {
  // 历史 bug(2026-05-09):SELECT retry_count → 计算 newRetryCount → UPDATE WHERE id=?
  // 三步之间无事务,两个 worker 误并发处理同一行时 retry_count 会少加 1,
  // 极端情况下永远到不了 MAX_RETRIES 永远不 fail。
  // 修复:改为单条原子 UPDATE,SET 子句里 retry_count = retry_count + 1 配合
  // CASE 判断状态切换,DB 内部行锁兜住并发。next_retry_at 用预先计算的所有
  // 可能值数组(MAX_RETRIES 个),不再依赖业务侧 newRetryCount 实参。
  // 如果未来 MAX_RETRIES 改大,这里只需要扩展 CASE,不动调用方。
  const nowStr = now();
  // 预先计算所有可能的 next_retry_at:retry_count=0 → 第 1 次重试间隔,...
  // SQL CASE 按 retry_count + 1 选取
  const retrySchedule: string[] = [];
  for (let i = 1; i <= MAX_RETRIES; i++) retrySchedule.push(computeNextRetry(i));

  const result = db.prepare(`
    UPDATE pending_digests
    SET
      retry_count = retry_count + 1,
      error_message = @errorMessage,
      processing_started_at = NULL,
      status = CASE
        WHEN retry_count + 1 >= @maxRetries THEN 'failed'
        ELSE 'pending'
      END,
      completed_at = CASE
        WHEN retry_count + 1 >= @maxRetries THEN @nowStr
        ELSE completed_at
      END,
      next_retry_at = CASE retry_count + 1
        ${retrySchedule.map((_v, i) => `WHEN ${i + 1} THEN @r${i + 1}`).join('\n        ')}
        ELSE next_retry_at
      END
    WHERE id = @id AND status = 'processing' AND (@attempt IS NULL OR retry_count = @attempt)
    RETURNING retry_count, status
  `).get({
    id,
    errorMessage,
    attempt: attempt ?? null,
    maxRetries: MAX_RETRIES,
    nowStr,
    ...Object.fromEntries(retrySchedule.map((v, i) => [`r${i + 1}`, v])),
  }) as { retry_count: number; status: string } | undefined;

  if (!result) return;
  if (result.status === 'failed') {
    log.warn(`Digest permanently failed after ${MAX_RETRIES} retries: ${id}`);
  } else {
    log.info(`Digest retry scheduled (attempt ${result.retry_count + 1}/${MAX_RETRIES}): ${id}`);
  }
}

/**
 * A CLI invocation may have been completed and charged even though its final
 * frame was lost. Such work must not re-enter the ordinary retry queue.
 */
export function markPendingDigestAmbiguous(
  db: Database.Database,
  id: string,
  invocationId: string,
  errorMessage: string,
  attempt?: number,
): void {
  db.prepare(`
    UPDATE pending_digests
    SET status = 'ambiguous',
        ambiguous_invocation_id = ?,
        error_message = ?,
        processing_started_at = NULL
    WHERE id = ? AND status IN ('pending', 'processing')
      AND (? IS NULL OR (status = 'processing' AND retry_count = ?))
  `).run(invocationId, errorMessage.slice(0, 500), id, attempt ?? null, attempt ?? null);
  log.warn(`Digest paused after ambiguous CLI invocation: ${id}`);
}

export function getFailedDigests(db: Database.Database): Array<{ id: string; trace_id: string; error_message: string; created: string }> {
  return db.prepare(`
    SELECT id, trace_id, error_message, created FROM pending_digests
    WHERE status = 'failed'
    ORDER BY created DESC
    LIMIT 10
  `).all() as Array<{ id: string; trace_id: string; error_message: string; created: string }>;
}

export function getPendingDigestCount(db: Database.Database): { pending: number; failed: number } {
  const row = db.prepare(`
    SELECT
      SUM(CASE WHEN status IN ('pending','processing') THEN 1 ELSE 0 END) as pending,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed
    FROM pending_digests
  `).get() as { pending: number; failed: number } | undefined;
  return { pending: row?.pending ?? 0, failed: row?.failed ?? 0 };
}
