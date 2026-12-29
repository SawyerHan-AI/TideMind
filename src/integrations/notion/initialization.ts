// ============================================================
// Notion 初始化流程（9 阶段）
//
// Phase 0-2: Notion 专属（扫描 → 预处理 → 入库）
// Phase 3-8: 复用共享逻辑（显式链接 → 标注 → 连接 → 评估 → Keystone → 涌现）
// ============================================================

import type Database from 'better-sqlite3';
import { createLogger } from '../../utils/logger.js';
import { listAllPages } from './api-client.js';
import { processNotionPages } from './queue.js';
import { CLOCK_SKEW_SAFETY_MS, recordScanCompleted } from './sync-state.js';
import { runNotionWork } from './source-work.js';
import type { NotionPageSummary } from './types.js';

// 共享管线
import { runAnnotation } from '../../metabolism/annotate.js';
import { runLinkEvaluate } from '../../metabolism/link-evaluate.js';
import { runKeystoneIdentification, runCrystalEmergence } from '../../metabolism/divergent.js';
import { runTemporalCrystal } from '../../metabolism/temporal-crystal.js';
import { promoteFrequentTags } from '../../metabolism/tag-promote.js';
import { clearTagNodeCache } from '../shared/property-promote.js';
import { isLlmConfigured } from '../../config.js';
import { initSessionManager, type InitSessionContext } from '../shared/init-session.js';

const log = createLogger('notion:init');

// ── 类型 ──────────────────────────────────────────────────────

export interface InitReport {
  totalPages: number;
  nodesCreated: number;
  linksCreated: number;
  durationMs: number;
}

/**
 * 兼容 index.ts 的首次扫描、手动重扫与轮询互斥逻辑。
 * 这些路径不走 IPC，不直接持有 InitSessionContext，需要一个静态查询。
 */
export function isNotionInitializing(sourceId: string): boolean {
  const snap = initSessionManager.snapshot(sourceId);
  return !!snap && (snap.status === 'running' || snap.status === 'aborting');
}

// ── 预览 ──────────────────────────────────────────────────────

export async function previewInit(
  token: string,
): Promise<{ totalPages: number } | null> {
  try {
    let count = 0;
    for await (const page of listAllPages(token)) {
      if (!page.inTrash) count++;
    }
    return { totalPages: count };
  } catch (e) {
    log.error(`预览失败: ${(e as Error).message}`);
    return null;
  }
}

// ── 主初始化流程 ──────────────────────────────────────────────

export async function runInitialization(
  db: Database.Database,
  ctx: InitSessionContext,
  token: string,
): Promise<InitReport> {
  return runNotionWork(ctx.sourceId, stopSignal =>
    initialize(db, ctx, token, AbortSignal.any([ctx.signal, stopSignal])),
  );
}

async function initialize(
  db: Database.Database, ctx: InitSessionContext, token: string, signal: AbortSignal,
): Promise<InitReport> {
  const sourceId = ctx.sourceId;
  const startTime = Date.now();

  const checkAborted = () => {
    if (signal.aborted) {
      throw signal.reason ?? new Error('初始化已中断');
    }
  };

  checkAborted();
  clearTagNodeCache();

  // 与扫描路径使用相同的起点和重叠窗口，避免漏掉初始化期间的编辑。
  const scanStartedAt = new Date(Date.now() - CLOCK_SKEW_SAFETY_MS).toISOString();

  // ── Phase 0: 扫描 ──
  ctx.reportPhase(0, '扫描页面', 0);
  log.info('Phase 0: 扫描所有可访问页面...');

  const allPages: NotionPageSummary[] = [];
  for await (const page of listAllPages(token, { signal })) {
    checkAborted();
    if (page.inTrash) continue;
    allPages.push(page);
    ctx.advance();
    ctx.heartbeat();
  }
  checkAborted();
  ctx.setProgress({ total: allPages.length });

  log.info(`Phase 0 完成: 发现 ${allPages.length} 个页面`);

  // ── Phase 1 + 2: 预处理 + 入库（合并为一步，因为 Notion 每页都需要 API 调用） ──
  ctx.reportPhase(2, '预处理与入库', allPages.length);
  log.info(`Phase 1-2: 预处理并入库 ${allPages.length} 个页面...`);

  const createdIds: string[] = [];
  const lastLink = db.prepare('SELECT COALESCE(MAX(rowid), 0) FROM links').pluck().get() as number;
  await processNotionPages(db, token, allPages, sourceId, ids => {
    createdIds.push(...ids);
    ctx.advance();
    ctx.heartbeat();
  }, () => signal.aborted, signal);

  checkAborted();

  const nodesCreated = createdIds.length;

  log.info(`Phase 2 完成: 创建 ${nodesCreated} 个节点`);

  // ── Phase 3: 显式链接（已在 queue 中处理 relation 和 mention） ──
  ctx.reportPhase(3, '显式链接', 0);
  log.info('Phase 3: 显式链接已在入库阶段完成');

  // ── Phase 3.5: Tag 调整 ──
  checkAborted();
  log.info('Phase 3.5: Tag 频率调整...');
  await promoteFrequentTags(db);

  // ── Phase 4: 批量标注 ──
  checkAborted();
  const pendingAnnotateCount = (db.prepare(
    "SELECT COUNT(*) as cnt FROM nodes WHERE refinement = 0 AND archived = 0 AND is_superseded = 0"
  ).get() as { cnt: number }).cnt;
  ctx.reportPhase(4, '批量标注', pendingAnnotateCount);
  log.info(`Phase 4: 标注 ${pendingAnnotateCount} 个节点...`);

  if (isLlmConfigured()) {
    const maxAnnotateRounds = Math.max(200, pendingAnnotateCount);
    let annotateRound = 0;
    while (annotateRound < maxAnnotateRounds) {
      checkAborted();
      const result = await runAnnotation(db, { signal });
      if (result.annotated === 0) break;
      ctx.advance(result.annotated);
      ctx.heartbeat();
      annotateRound++;
      if (annotateRound % 10 === 0) log.info(`Phase 4: 第 ${annotateRound} 轮`);
    }
  }

  // ── Phase 5: Landing 连接 ──
  checkAborted();
  log.info('Phase 5: Landing 连接...');

  const { findLandingConnections } = await import('../../graph/landing.js');
  const { getVectorForNode, hasVectors } = await import('../../db/vectors.js');
  checkAborted();
  {
    // nodes_vec.id 是 segment_id，不是 node.id。必须通过 node_segments 桥接。
    const nodes = hasVectors(db) ? db.prepare(`
      SELECT DISTINCT n.id FROM nodes n
      JOIN node_segments s ON s.node_id = n.id
      JOIN nodes_vec v ON v.id = s.segment_id
      WHERE n.heat > 0.01 AND n.is_meta = 0 AND n.is_superseded = 0 AND n.archived = 0
    `).all() as Array<{ id: string }> : [];
    ctx.reportPhase(5, 'Landing 连接', nodes.length);
    for (const { id } of nodes) {
      checkAborted();
      try {
        const embedding = getVectorForNode(db, id);
        if (embedding) findLandingConnections(db, id, embedding, { skipDedupMerge: true });
      } catch { /* skip individual node errors */ }
      ctx.advance();
      ctx.heartbeat();
    }
  }

  // ── Phase 6: 链接评估 ──
  checkAborted();
  const pendingLinkCount = (db.prepare(
    "SELECT COUNT(*) as cnt FROM links WHERE status = 'pending' AND deleted = 0"
  ).get() as { cnt: number }).cnt;
  ctx.reportPhase(6, '链接评估', pendingLinkCount);
  log.info(`Phase 6: 评估 ${pendingLinkCount} 条链接...`);

  if (isLlmConfigured()) {
    const maxEvalRounds = Math.max(200, pendingLinkCount);
    let evalRound = 0;
    while (evalRound < maxEvalRounds) {
      checkAborted();
      const result = await runLinkEvaluate(db, { signal });
      if (result.evaluated === 0) break;
      ctx.advance(result.evaluated);
      ctx.heartbeat();
      evalRound++;
      if (evalRound % 10 === 0) log.info(`Phase 6: 第 ${evalRound} 轮`);
    }
  }

  // ── Phase 7: Keystone 标记 ──
  checkAborted();
  ctx.reportPhase(7, 'Keystone 标记', 0);
  log.info('Phase 7: Keystone 标记...');
  runKeystoneIdentification(db);

  // ── Phase 8: 涌现 ──
  checkAborted();
  ctx.reportPhase(8, '涌现', 0);
  log.info('Phase 8: 晶体涌现...');
  await runCrystalEmergence(db);
  checkAborted();
  await runTemporalCrystal(db);
  checkAborted();

  // 只统计本轮创建且连接到新页面节点的自动链接，排除历史存量和其他来源。
  const linksCreated = createdIds.length ? db.prepare(`
    WITH imported AS (SELECT value FROM json_each(?))
    SELECT COUNT(*) FROM links WHERE rowid > ? AND auto = 1 AND deleted = 0
      AND (from_id IN imported OR to_id IN imported)
  `).pluck().get(JSON.stringify(createdIds), lastLink) as number : 0;

  recordScanCompleted(db, sourceId, scanStartedAt, true);

  log.info(`初始化完成: ${nodesCreated} 节点, ${linksCreated} 链接, 耗时 ${((Date.now() - startTime) / 1000).toFixed(1)}s`);

  return {
    totalPages: allPages.length,
    nodesCreated,
    linksCreated,
    durationMs: Date.now() - startTime,
  };
}
