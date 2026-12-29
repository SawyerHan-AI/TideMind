// ============================================================
// Notion 集成 — 生命周期管理
// ============================================================

import type Database from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '../../utils/logger.js';
import { clearTagNodeCache } from '../shared/property-promote.js';
import { isConfirmedNotionPageGoneError, listAllPages, getPageProperties, validateToken } from './api-client.js';
import {
  clearPageFailure, getPageState, getPageEdits, hasCompletedFullScan, listAllPendingRetry,
  recordScanCompleted, removePageState, removePendingRelationsForSource, CLOCK_SKEW_SAFETY_MS,
} from './sync-state.js';
import { processNotionPages, resetProgress } from './queue.js';
import { isNotionInitializing } from './initialization.js';
import { activeNotionSources, cancelNotionWork, currentNotionWork, runNotionWork } from './source-work.js';
import { archiveNodeWithVectors } from '../../db/node-lifecycle.js';
import type { NotionPageSummary } from './types.js';
import { trackBackgroundWork } from '../../utils/background-work.js';

const log = createLogger('notion');

interface Poller {
  db: Database.Database;
  path: string;
  interval: number;
  controller: AbortController;
  ready: Promise<void>;
  timer?: ReturnType<typeof setInterval>;
  polls: number;
  edits?: Map<string, string>;
}
const pollers = new Map<string, Poller>();

export function isNotionSyncing(sourceId: string): boolean {
  return !!currentNotionWork(sourceId);
}

/** 相同配置复用同一次启动。替换配置先同步失活旧实例，再等旧任务排空。 */
export function startNotionSource(
  db: Database.Database,
  sourceId: string,
  path: string,
  pollInterval = 300,
): Promise<void> {
  const existing = pollers.get(sourceId);
  if (existing && !existing.controller.signal.aborted && existing.db === db &&
      existing.path === path && existing.interval === pollInterval) return existing.ready;

  const previous = existing ? stopNotionSource(sourceId) : currentNotionWork(sourceId);
  const poller: Poller = {
    db, path, interval: pollInterval, controller: new AbortController(), ready: Promise.resolve(), polls: 0,
  };
  pollers.set(sourceId, poller);
  poller.ready = startPolling(sourceId, poller, previous).finally(() => {
    if (!poller.timer && pollers.get(sourceId) === poller) pollers.delete(sourceId);
  });
  return poller.ready;
}

async function startPolling(sourceId: string, poller: Poller, previous?: Promise<unknown>): Promise<void> {
  const { db, path, interval, controller: { signal } } = poller;
  // 独立的手动重扫或初始化由其调用者接收结果；这里只等它退出。
  if (previous) await Promise.allSettled([previous]);
  if (signal.aborted) return;
  const token = extractToken(path);
  if (!token) throw new Error('无效的 Notion 配置: path 不包含 token');

  const validation = await validateToken(token, { signal }).catch(err => {
    // 网络抖动不代表 token 无效，先启动轮询，下一轮再试。
    if (!signal.aborted) log.warn(`Notion token 瞬时验证失败: ${(err as Error).message}`);
  });
  if (signal.aborted) return;
  if (validation && !validation.valid) throw new Error(`Notion token 验证失败(401),sourceId: ${sourceId}`);

  if (!hasCompletedFullScan(db, sourceId) && !isNotionInitializing(sourceId) && !isNotionSyncing(sourceId)) {
    const work = runScan(db, token, sourceId, poller).catch(err => {
      if (!signal.aborted) log.error(`全量同步失败: ${(err as Error).message}`);
    });
    void trackBackgroundWork(work);
  }
  poller.timer = setInterval(() => {
    if (signal.aborted || isNotionInitializing(sourceId) || isNotionSyncing(sourceId)) return;
    const work = runScan(db, token, sourceId, poller).catch(err => {
      if (!signal.aborted) log.error(`周期同步失败: ${(err as Error).message}`);
    });
    void trackBackgroundWork(work);
  }, interval * 1000);
  log.info(`轮询已启动: ${sourceId}，间隔: ${interval}s`);
}

/** 立即停止调度与写入，返回的 promise 等待校验、在途请求和页面补偿全部完成。 */
export async function stopNotionSource(sourceId: string): Promise<void> {
  const poller = pollers.get(sourceId);
  if (poller?.timer) clearInterval(poller.timer);
  poller?.controller.abort();
  const work = cancelNotionWork(sourceId);
  resetProgress(sourceId);
  await Promise.allSettled([poller?.ready, work]);
  if (pollers.get(sourceId) === poller) pollers.delete(sourceId);
}

export async function stopNotionIntegration(): Promise<void> {
  const ids = new Set([...pollers.keys(), ...activeNotionSources()]);
  resetProgress(); // 也清除已经完成、不再占用活动任务的手动重扫。
  await Promise.all([...ids].map(stopNotionSource));
}

export async function triggerFullRescan(
  db: Database.Database,
  sourceId: string,
  path: string,
): Promise<void> {
  const token = extractToken(path);
  if (!token) return;
  const poller = pollers.get(sourceId);
  if (isNotionSyncing(sourceId) || isNotionInitializing(sourceId) ||
      (poller && (!poller.timer || poller.controller.signal.aborted))) {
    throw new Error('Sync in progress, cannot trigger full rescan');
  }
  resetProgress(sourceId);
  await runScan(db, token, sourceId);
}

export { getImportProgress } from './queue.js';

/**
 * 手动重扫、首次扫描及其失败后的重试做全量确认。
 * 增量扫描也遍历整个 Search 列表，复用该列表每十轮确认一次删除。
 */
function runScan(
  db: Database.Database, token: string, sourceId: string, poller?: Poller,
): Promise<void> {
  return runNotionWork(sourceId, async signal => {
    const full = !poller || !hasCompletedFullScan(db, sourceId);
    if (full) clearTagNodeCache();

    // 在扫描起点记录水位，预留与下轮的重叠窗口以容忍时钟漂移和分钟级编辑时间。
    const scanStartedAt = new Date(Date.now() - CLOCK_SKEW_SAFETY_MS).toISOString();
    const lastSynced = db.prepare('SELECT last_synced FROM note_sources WHERE id = ?').pluck().get(sourceId);
    const threshold = typeof lastSynced === 'string' ? Date.parse(lastSynced) - CLOCK_SKEW_SAFETY_MS : 0;
    const previous = (!full ? poller.edits : undefined) ?? getPageEdits(db, sourceId);
    const retries = new Map(listAllPendingRetry(db, sourceId).map(row => [row.page_id, row]));

    // Search 不严格有序，迟到的共享页面和漏过的修改可能比水位更旧。
    // 每页只处理一次，只有整轮成功才记住所见版本，包括无需入图的空页面。
    const edits = new Map<string, string>();
    const changed = new Map<string, NotionPageSummary>();
    for await (const page of listAllPages(token, { signal })) {
      if (signal.aborted) return;
      if (page.inTrash) continue;
      const { id, lastEditedTime } = page;
      const seen = edits.get(id);
      if (seen && seen >= lastEditedTime) continue;
      edits.set(id, lastEditedTime);
      const retry = retries.get(id);
      if (!full && retry?.status === 'dead_letter' && Date.parse(lastEditedTime) <= Date.parse(retry.last_attempt)) continue;
      if (retry || previous.get(id) !== lastEditedTime || (!full && Date.parse(lastEditedTime) > threshold)) {
        changed.set(id, page);
      } else if (seen) {
        changed.delete(id);
      }
    }

    if (signal.aborted) return;
    if (changed.size) {
      await processNotionPages(db, token, [...changed.values()], sourceId, undefined, () => signal.aborted, signal);
      if (signal.aborted) return;
    }
    const polls = full ? 0 : poller.polls + 1;
    if (polls % 10 === 0) {
      await confirmMissingPages(db, token, sourceId, edits, signal, full ? previous : undefined);
      if (signal.aborted) return;
    }
    recordScanCompleted(db, sourceId, scanStartedAt, full);
    if (poller) {
      poller.polls = polls;
      poller.edits = edits;
    }
  });
}

export async function detectDeletedPages(
  db: Database.Database,
  token: string,
  sourceId: string,
): Promise<void> {
  await runNotionWork(sourceId, async signal => {
    const currentIds = new Set<string>();
    for await (const page of listAllPages(token, { signal })) {
      if (!page.inTrash) currentIds.add(page.id);
    }
    await confirmMissingPages(db, token, sourceId, currentIds, signal);
  });
}

/** Search 可能漏页。全量扫描和定期扫描都必须拿到单页消失的明确信号。 */
async function confirmMissingPages(
  db: Database.Database, token: string, sourceId: string,
  currentIds: ReadonlySet<string> | ReadonlyMap<string, string>, signal: AbortSignal,
  storedEdits?: ReadonlyMap<string, string>,
): Promise<void> {
  if (signal.aborted) return;
  // 只有 Search 缺失的页面需要读取和解析节点列表。
  for (const pageId of (storedEdits ?? getPageEdits(db, sourceId)).keys()) {
    if (currentIds.has(pageId)) continue;
    const state = getPageState(db, pageId, sourceId);
    if (!state) continue;
    try {
      const page = await getPageProperties(token, pageId, { signal });
      if (signal.aborted) return;
      if (!page?.archived && !page?.in_trash) continue;
    } catch (err) {
      if (signal.aborted) return;
      if (!isConfirmedNotionPageGoneError(err)) {
        log.warn(`删除确认暂不可用，保留原页: ${pageId}`);
        continue;
      }
    }
    db.transaction(() => {
      // 单页确认需要等待网络，期间已被其他连接更新的版本不能据此归档。
      if (!isDeepStrictEqual(state, getPageState(db, pageId, sourceId))) return;
      for (const id of state.node_ids) archiveNodeWithVectors(db, id);
      removePendingRelationsForSource(db, pageId, sourceId);
      clearPageFailure(db, pageId, sourceId);
      removePageState(db, pageId, sourceId);
    }).immediate();
    // 手动重扫也可能移除或遇到新版页面；下轮需要重新确认，不能沿用旧缓存。
    pollers.get(sourceId)?.edits?.delete(pageId);
  }
}

function extractToken(path: string): string | null {
  if (path.startsWith('notion://')) return path.slice('notion://'.length);
  if (path.startsWith('ntn_') || path.startsWith('secret_')) return path;
  return null;
}
