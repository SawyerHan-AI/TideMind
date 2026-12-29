// ============================================================
// Logseq 初始化管线
//
// Phase 0-8 批量导入流程，专为首次大量笔记导入设计。
// 与增量同步（index.ts）互补：初始化完成后走增量。
// ============================================================

import fs from 'node:fs';
import { safeReadTextFileSync, safeStatSync } from '../../utils/safe-fs.js';
import { expandTilde } from '../../utils/path.js';
import type Database from 'better-sqlite3';
import { getConfig, reloadConfig, isLlmConfigured } from '../../config.js';
import { createLogger } from '../../utils/logger.js';
import { logTimelineEvent } from '../../db/log.js';
import { now } from '../../utils/time.js';

import { SqliteRepository } from '../../db/sqlite-repository.js';
import { walkMdFiles, buildBlockIndex, readAndPreprocessFile, stripCodeForScan } from './preprocessor.js';
import { SYSTEM_PROPERTIES } from './types.js';
import { segmentContent } from './segmenter.js';
import { classifyFiles, buildInDegreeMap, type ClassifiedFile, type ClassificationResult } from './classifier.js';
import { inferPageDates, sortByTime, type InferredDates } from './time-inference.js';
import { computeInitialHeat } from './initial-heat.js';
import { importVersionHistory, scanVersionFiles, deduplicateVersions } from './version-files.js';
import {
  ensureSyncSchema, setFileState, getFileState, computeContentHash, computeSegmentHash, getFileStat,
  markFullScanCompleted, resetFullScanState,
} from './sync-state.js';
import { digest } from '../../tools/digest.js';
import { createLink, linkExists } from '../../db/links.js';
import { createTagNodeScope, promotePropertyValues, getOrCreateTagNode } from '../shared/property-promote.js';
import { runAnnotation } from '../../metabolism/annotate.js';
import { runLinkEvaluate } from '../../metabolism/link-evaluate.js';
import { runKeystoneIdentification } from '../../metabolism/divergent.js';
import { runCrystalEmergence } from '../../metabolism/divergent.js';
import { runTemporalCrystal } from '../../metabolism/temporal-crystal.js';
import { promoteFrequentTags } from '../../metabolism/tag-promote.js';
import { discardSourceSegments } from '../shared/version.js';
import { processFileChange } from './queue.js';
import { findLandingConnections } from '../../graph/landing.js';
import { getVectorForNode, hasVectors } from '../../db/vectors.js';
import { estimateCost } from '../../llm/pricing.js';
import type { InitSessionContext } from '../shared/init-session.js';

const log = createLogger('logseq-init');

// --- 预览（不执行导入） ---

export interface InitPreview {
  classification: ClassificationResult;
  /** version-files 统计（去重后） */
  versionFiles: { totalRaw: number; afterDedup: number; groups: number };
  /** 所有扫描到的文件总数（普通文件 + 原始版本文件，与扫描阶段口径一致） */
  totalFiles: number;
  /** 文件明细分解 */
  breakdown: { label: string; count: number }[];
  estimatedNodes: number;
  estimatedCost: {
    annotation: number;
    linkEval: number;
    emergence: number;
    total: number;
  };
}

/**
 * 预览初始化结果（Phase 1 前的扫描）
 */
export function previewInit(db: Database.Database, sourceId?: string, sourcePath?: string): InitPreview | null {
  reloadConfig(); // 确保读到客户端最新保存的 config
  const config = getConfig();

  let graphRoot: string;
  if (sourcePath) {
    graphRoot = expandTilde(sourcePath);
  } else {
    const logseqPath = config.sources?.logseq?.path;
    if (!logseqPath) return null;
    graphRoot = expandTilde(logseqPath);
  }
  if (!fs.existsSync(graphRoot)) return null;

  const allFiles = walkMdFiles(graphRoot);
  const classification = classifyFiles(allFiles, graphRoot);

  // 统计 version-files（去重后的数量才是实际会入库的）
  const versionGroups = scanVersionFiles(graphRoot);
  let versionTotalRaw = 0;
  let versionAfterDedup = 0;
  for (const [, versions] of versionGroups) {
    versionTotalRaw += versions.length;
    versionAfterDedup += deduplicateVersions(versions).length;
  }

  // 粗估节点数
  const c = classification.summary.byCategory;
  const estimatedNodes =
    c.journal * 2.7 +  // 日记平均每篇 2.7 个一级块
    c.normal +
    c.short_definition +
    c.pdf_annotation * 5 +
    c.empty_tag +
    c.index_page +
    versionAfterDedup;  // 版本文件每个产生 1 个 superseded 节点

  // 粗估费用（基于 token 数估算）
  const avgTokensPerNode = 200;
  const totalInputTokens = estimatedNodes * avgTokensPerNode;

  // 从配置读取当前模型定价
  const annotationCost = estimateCost(
    config.llm.light_model, totalInputTokens * 4, totalInputTokens * 0.3, 0,
  );
  const linkEvalCost = estimateCost(
    config.llm.standard_model, totalInputTokens * 8, totalInputTokens * 0.5, 0,
  );
  const emergenceCost = estimateCost(
    config.llm.heavy_model, totalInputTokens * 0.1, totalInputTokens * 0.02, totalInputTokens * 0.05,
  );

  // breakdown: 有效笔记按分类 + 历史版本
  const breakdown: { label: string; count: number }[] = [];
  // 有效笔记（按类型展开）
  if (c.journal) breakdown.push({ label: 'journal', count: c.journal });
  if (c.normal) breakdown.push({ label: 'normal', count: c.normal });
  if (c.pdf_annotation) breakdown.push({ label: 'pdf_annotation', count: c.pdf_annotation });
  if (c.short_definition) breakdown.push({ label: 'short_definition', count: c.short_definition });
  if (c.index_page) breakdown.push({ label: 'index_page', count: c.index_page });
  if (c.empty_tag) breakdown.push({ label: 'empty_tag', count: c.empty_tag });
  // 历史版本
  if (versionTotalRaw > 0) breakdown.push({ label: 'version_files', count: versionTotalRaw });

  return {
    classification,
    versionFiles: {
      totalRaw: versionTotalRaw,
      afterDedup: versionAfterDedup,
      groups: versionGroups.size,
    },
    // 与扫描阶段口径一致：普通文件 + 原始版本文件数
    totalFiles: classification.summary.total + versionTotalRaw,
    breakdown,
    estimatedNodes: Math.round(estimatedNodes),
    estimatedCost: {
      annotation: Math.round(annotationCost * 100) / 100,
      linkEval: Math.round(linkEvalCost * 100) / 100,
      emergence: Math.round(emergenceCost * 100) / 100,
      total: Math.round((annotationCost + linkEvalCost + emergenceCost) * 100) / 100,
    },
  };
}

// --- 主初始化流程 ---

export interface InitReport {
  totalFiles: number;
  nodesCreated: number;
  linksCreated: number;
  danglingRefs: number;
  timeCoverage: number;  // 有时间信息的节点比例
  crystalsCreated: number;
  totalCost: number;
  durationMs: number;
}

/**
 * 执行完整初始化管线（Phase 0-8）
 *
 * 由 InitSessionManager 调用，状态、进度、中断信号都通过 ctx 完成。
 * 函数本身不再持有任何全局状态——所有 sourceId 维度的并发互斥由 SessionManager 负责。
 */
export async function runInitialization(
  db: Database.Database,
  ctx: InitSessionContext,
  sourcePath?: string,
): Promise<InitReport> {
  const sourceId = ctx.sourceId;
  const signal = ctx.signal;
  const startTime = Date.now();
  const startedAtIso = now();

  signal.throwIfAborted();
  reloadConfig(); // 确保读到客户端最新保存的 config
  const config = getConfig();

  let graphRoot: string;
  if (sourcePath) {
    graphRoot = expandTilde(sourcePath);
  } else {
    const logseqPath = config.sources?.logseq?.path;
    if (!logseqPath) throw new Error('Logseq path not configured');
    graphRoot = expandTilde(logseqPath);
  }
  const rootStat = safeStatSync(graphRoot);
  if (!rootStat?.isDirectory()) throw new Error(`Logseq path not found: ${graphRoot}`);
  const rootChanged = () => {
    const current = safeStatSync(graphRoot);
    return !current?.isDirectory() || current.dev !== rootStat.dev || current.ino !== rootStat.ino;
  };
  const checkAborted = () => {
    signal.throwIfAborted();
    if (rootChanged()) throw new Error('Logseq 目录已断开或被替换');
  };

  ensureSyncSchema(db);
  resetFullScanState(db, sourceId);

  let nodesCreated = 0;
  let linksCreated = 0;

  // === Phase 0: 扫描分类 ===
  ctx.reportPhase(0, '扫描分类', 0);
  log.info('Phase 0: 扫描分类');

  let offline = false;
  let incomplete = false;
  const allFiles = walkMdFiles(graphRoot, () => { offline = true; }, () => { incomplete = true; });
  // 分类、UUID 索引和时间推断共用同一份读取。入库前仍重新读取每个文件的最新快照。
  const contentCache = new Map<string, string>();
  const classification = classifyFiles(allFiles, graphRoot, contentCache);
  if (incomplete || classification.files.length !== allFiles.length) throw new Error('Logseq 扫描不完整，请检查文件或目录是否可读');
  ctx.setProgress({ total: classification.summary.total, current: classification.summary.total });

  checkAborted();

  // === Phase 1: 全量预处理 + 时间推断 ===
  ctx.reportPhase(1, '预处理', classification.summary.total);
  log.info('Phase 1: 全量预处理');

  buildBlockIndex(graphRoot, allFiles, contentCache);
  const readCached = (fp: string): string | null => contentCache.get(fp) ?? null;

  // 时间推断（六层策略链）
  const inferredDates = inferPageDates(classification.files, readCached);

  // 入度统计
  const inDegreeMap = buildInDegreeMap(classification.files, readCached);

  // 导入日期基准
  const importDate = new Date().toISOString().slice(0, 10);

  // 按时间排序（contentCache 保留到 Phase 3 后再释放）
  const sortedFiles = sortByTime(classification.files, inferredDates);
  ctx.setProgress({ current: sortedFiles.length });

  checkAborted();

  // === Phase 2: 按时间排序入库 ===
  ctx.reportPhase(2, '入库', sortedFiles.length);
  log.info(`Phase 2: 按时间排序入库 (${sortedFiles.length} 个文件)`);

  // 文件 → 节点ID 映射（用于 Phase 3 显式链接）
  const fileToNodeIds = new Map<string, string[]>();
  let failedFiles = 0;

  for (const file of sortedFiles) {
    checkAborted();

    try {
      // 恢复时复核上次已提交的文件。等待重试期间的编辑按增量更新，避免直接跳过旧版本。
      let state = getFileState(db, file.relPath, sourceId);
      let nodeIds: string[];
      if (state?.node_ids.length) {
        const snapshot = safeReadTextFileSync(file.filePath);
        if (!snapshot.ok) throw new Error('断点文件暂不可读');
        contentCache.set(file.filePath, snapshot.content);
        const hash = computeContentHash(snapshot.content);
        if (hash !== state.content_hash) {
          await processFileChange(db, file.filePath, graphRoot, sourceId, () => signal.aborted || rootChanged());
          checkAborted();
          state = getFileState(db, file.relPath, sourceId);
          if (state?.content_hash !== hash) throw new Error('断点文件更新未完成');
        }
        nodeIds = state.node_ids;
      } else {
        nodeIds = await processFileForInit(db, file, graphRoot, inferredDates, inDegreeMap, importDate, { ctx, checkAborted, contentCache });
      }
      if (nodeIds.length > 0) {
        fileToNodeIds.set(file.title, nodeIds);
        nodesCreated += nodeIds.length;
      }
    } catch (err) {
      checkAborted();
      failedFiles++;
      log.warn(`文件入库失败 ${file.relPath}: ${(err as Error).message}`);
    }

    ctx.advance();
    ctx.heartbeat();
  }

  if (failedFiles > 0) throw new Error(`Logseq 文件入库失败 (${failedFiles})，已保留成功文件的断点`);
  log.info(`Phase 2 完成: ${nodesCreated} 个节点`);
  checkAborted();

  // === Phase 2.5: 版本文件导入 ===
  log.info('Phase 2.5: 版本文件导入');
  try {
    const versionCount = await importVersionHistory(db, graphRoot, fileToNodeIds, signal);
    if (versionCount > 0) {
      log.info(`Phase 2.5 完成: ${versionCount} 个历史版本`);
    }
  } catch (err) {
    log.warn(`版本文件导入失败: ${(err as Error).message}`);
  }

  checkAborted();

  // === Phase 3: Logseq 显式链接 ===
  ctx.reportPhase(3, '显式链接', nodesCreated);
  log.info('Phase 3: Logseq 显式链接转化');

  const explicitResult = await createExplicitLinks(db, sortedFiles, fileToNodeIds, contentCache, signal);
  linksCreated += explicitResult.created;
  const danglingRefs = explicitResult.dangling;
  ctx.setProgress({ current: nodesCreated });

  // Phase 3 之后释放内容缓存
  contentCache.clear();

  log.info(`Phase 3 完成: ${explicitResult.created} 条显式链接, ${danglingRefs} 个悬空引用`);
  checkAborted();

  // === Phase 3.5: 标签提升 ===
  // 所有节点和基本链接已建立，标签引用计数准确
  // 此时提升标签，使其参与后续的标注、Landing Connections 等流程
  log.info('Phase 3.5: 标签提升');
  try {
    const tagResult = await promoteFrequentTags(db);
    if (tagResult.promoted > 0) {
      nodesCreated += tagResult.promoted;
      linksCreated += tagResult.linksCreated;
      log.info(`Phase 3.5 完成: ${tagResult.promoted} 个标签晋升, ${tagResult.linksCreated} 条链接`);
    }
  } catch (err) {
    log.warn(`标签提升失败（不影响初始化）: ${(err as Error).message}`);
  }
  checkAborted();

  // === Phase 4: 节点标注 ===
  const pendingAnnotateCount = (db.prepare(
    'SELECT COUNT(*) as cnt FROM nodes WHERE refinement = 0 AND heat > 0.01 AND is_crystal = 0 AND is_meta = 0 AND is_superseded = 0 AND archived = 0',
  ).get() as { cnt: number }).cnt;
  ctx.reportPhase(4, '节点标注', pendingAnnotateCount);
  log.info(`Phase 4: 节点标注 (${pendingAnnotateCount} 个待标注节点)`);

  if (isLlmConfigured()) {
    // 多轮标注直到没有未标注节点
    // 安全上限：直接用待标注数量，确保即使每轮只处理 1 个也不会提前截断
    const maxAnnotateRounds = Math.max(200, pendingAnnotateCount);
    let annotateRound = 0;
    while (annotateRound < maxAnnotateRounds) {
      const result = await runAnnotation(db, { signal });
      if (!result || result.annotated === 0) break;
      annotateRound++;
      if (annotateRound % 10 === 0) log.info(`Phase 4 进度: 第 ${annotateRound} 轮标注`);
      ctx.advance();
      ctx.heartbeat();
      checkAborted();
    }
    log.info(`Phase 4 完成: ${annotateRound} 轮标注`);
  }

  checkAborted();

  // === Phase 5: Landing Connections ===
  // nodes_vec.id 存的是 segment_id（`${nodeId}#${index}`），不是 node.id。
  // 必须通过 node_segments 桥接才能统计"已 embed 的节点数"。
  const embeddedNodes = hasVectors(db) ? db.prepare(`
    SELECT DISTINCT n.id FROM nodes n
    JOIN node_segments s ON s.node_id = n.id
    JOIN nodes_vec v ON v.id = s.segment_id
    WHERE n.heat > 0.01 AND n.is_meta = 0 AND n.is_superseded = 0 AND n.archived = 0
  `).all() as Array<{ id: string }> : [];
  ctx.reportPhase(5, 'Landing 连接', embeddedNodes.length);
  log.info(`Phase 5: Landing Connections (${embeddedNodes.length} 个节点)`);

  const landingResult = await createLandingConnections(
    db, embeddedNodes,
    () => signal.aborted,
    (n: number) => { ctx.advance(n); ctx.heartbeat(); },
  );
  linksCreated += landingResult;

  log.info(`Phase 5 完成: ${landingResult} 条 landing 连接`);
  checkAborted();

  // === Phase 6: 链接评估 ===
  const pendingLinkCount = (db.prepare(
    "SELECT COUNT(*) as cnt FROM links WHERE status = 'pending' AND deleted = 0",
  ).get() as { cnt: number }).cnt;
  ctx.reportPhase(6, '链接评估', pendingLinkCount);
  log.info(`Phase 6: 链接评估 (${pendingLinkCount} 条待评估链接)`);

  if (isLlmConfigured()) {
    const maxEvalRounds = Math.max(200, pendingLinkCount);
    let evalRound = 0;
    while (evalRound < maxEvalRounds) {
      const result = await runLinkEvaluate(db, { signal });
      if (result.evaluated === 0) break;
      evalRound++;
      if (evalRound % 10 === 0) log.info(`Phase 6 进度: 第 ${evalRound} 轮评估 (确认=${result.confirmed} 删除=${result.deleted})`);
      ctx.advance();
      ctx.heartbeat();
      checkAborted();
    }
    log.info(`Phase 6 完成: ${evalRound} 轮评估`);
  }

  checkAborted();

  // === Phase 7: Keystone 标记 ===
  ctx.reportPhase(7, 'Keystone 标记', 0);
  log.info('Phase 7: Keystone 标记');
  runKeystoneIdentification(db);
  ctx.setProgress({ current: 1 });

  checkAborted();

  // === Phase 8: 涌现 ===
  ctx.reportPhase(8, '涌现', 0);
  log.info('Phase 8: 涌现');

  let crystalsCreated = 0;
  if (isLlmConfigured()) {
    try {
      const crystalNodeIds = await runCrystalEmergence(db);
      crystalsCreated += crystalNodeIds.length; // 返回类型是 string[]（新结晶节点 ID）
    } catch (err) {
      log.warn(`拓扑结晶失败: ${(err as Error).message}`);
    }

    checkAborted();
    try {
      const temporalResult = await runTemporalCrystal(db);
      crystalsCreated += temporalResult.crystals_created;
    } catch (err) {
      log.warn(`时间结晶失败: ${(err as Error).message}`);
    }
  }

  checkAborted();

  // 计算时间覆盖率（文件级别：有推断日期的文件 / 总文件数）
  const totalFiles = classification.files.length;
  const filesWithTime = classification.files.filter(
    f => f.journalDate || (inferredDates.has(f.title) && inferredDates.get(f.title)!.source !== 'fallback'),
  ).length;
  const timeCoverage = totalFiles > 0 ? filesWithTime / totalFiles : 0;

  // 计算总费用
  const totalCost = (db.prepare(`
    SELECT COALESCE(SUM(estimated_cost), 0) as total
    FROM llm_usage_log
    WHERE created >= ?
  `).get(startedAtIso) as { total: number }).total;

  const durationMs = Date.now() - startTime;
  const report: InitReport = {
    totalFiles: classification.summary.total,
    nodesCreated,
    linksCreated,
    danglingRefs,
    timeCoverage: Math.round(timeCoverage * 100) / 100,
    crystalsCreated,
    totalCost: Math.round(totalCost * 100) / 100,
    durationMs,
  };

  // 报告身份、全扫标记与时间线必须一起提交。回退时只识别本来源明确记录的报告。
  const reportIds = await saveReportAsNode(db, report);
  try {
    checkAborted();
    db.transaction(() => {
      for (const id of reportIds) {
        db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(`logseq_init_report:${sourceId}:${id}`, id);
      }
      if (!offline) markFullScanCompleted(db, sourceId);
      logTimelineEvent(db, {
        type: 'memory',
        subtype: 'logseq_sync',
        title: JSON.stringify({ key: 'logseq_init_complete', params: { nodes: nodesCreated, links: linksCreated, crystals: crystalsCreated } }),
        detail: report as unknown as Record<string, unknown>,
        important: 1,
      });
    })();
  } catch (err) {
    discardSourceSegments(db, reportIds);
    throw err;
  }

  log.info(`初始化完成! 耗时 ${Math.round(durationMs / 1000)}s, ${nodesCreated} 节点, ${linksCreated} 链接`);

  return report;
}

// --- 内部函数 ---

/**
 * 将单个文件处理为节点（不创建 landing connections）
 */
async function processFileForInit(
  db: Database.Database,
  file: ClassifiedFile,
  graphRoot: string,
  inferredDates: InferredDates,
  inDegreeMap: Map<string, number>,
  importDate: string,
  options: { ctx: InitSessionContext; checkAborted: () => void; contentCache: Map<string, string> },
): Promise<string[]> {
  const { ctx: { sourceId, signal }, checkAborted, contentCache } = options;
  const repo = new SqliteRepository(db);
  // 计算初始 heat 和原始创建时间
  const dateInfo = inferredDates.get(file.title);
  const inDegree = inDegreeMap.get(file.title) ?? 0;
  const initialHeat = computeInitialHeat(dateInfo, inDegree, importDate);
  const originalCreated = dateInfo?.date
    ? `${dateInfo.date}T00:00:00.000Z`
    : undefined;

  // 内容、hash 和 stat 全部在 digest 前获取，提交失败或取消时只补偿本文件新建的节点。
  const snapshotStat = getFileStat(file.filePath);
  const nodeIds: string[] = [];
  const segmentHashes: string[] = [];
  const tagScope = createTagNodeScope(db, () => signal.aborted);
  const propertyLinks: Array<() => void> = [];
  const commit = (contentHash: string, stat: ReturnType<typeof getFileStat>, title = file.title) => {
    checkAborted();
    db.transaction(() => {
      for (const create of propertyLinks) create();
      for (let i = 1; i < nodeIds.length; i++) {
        createLink(db, {
          from_id: nodeIds[i],
          to_id: nodeIds[i - 1],
          relation: [{ type: 'part_of', confidence: 0.95 }],
          strength: 0.9,
          note: `页面分段 ${i + 1}/${nodeIds.length}: ${title}`,
          auto: true,
          status: 'confirmed',
        });
      }
      setFileState(db, {
        file_path: file.relPath, content_hash: contentHash, mtime: stat?.mtime ?? 0, size: stat?.size ?? 0,
        last_synced: now(), node_ids: nodeIds, segment_hashes: segmentHashes,
      }, sourceId);
    }).immediate();
    return nodeIds;
  };

  try {
    if (file.category === 'empty_tag') {
      const snapshot = safeReadTextFileSync(file.filePath);
      if (!snapshot.ok) throw new Error('空白页暂不可读');
      // 分类之后文件可能已经写入正文，不能以标题节点覆盖新内容的 hash。
      if (Buffer.byteLength(snapshot.content) <= 2) {
        contentCache.set(file.filePath, snapshot.content);
        const stat = snapshotStat ?? getFileStat(file.filePath);
        const result = await digest(repo, {
          content: file.title,
          source: { tool: 'logseq', files: [file.relPath] },
          context: `Logseq 标签页: ${file.title}`,
          tags: [file.title],
          async: false, initialHeat, created: originalCreated, skipDedupMerge: true,
        });
        for (const node of result.created_nodes ?? []) {
          nodeIds.push(node.id);
          segmentHashes.push(computeSegmentHash(file.title));
        }
        return commit(computeContentHash(snapshot.content), stat);
      }
    }

    const snapshot = readAndPreprocessFile(file.filePath, graphRoot);
    if (snapshot.kind === 'unreadable') throw new Error('笔记暂不可读');
    if (snapshot.kind === 'empty') return [];
    const preprocessed = snapshot.page;
    contentCache.set(file.filePath, preprocessed.rawContent);
    const regularSnapshot = snapshotStat ?? getFileStat(file.filePath);
    const contentHash = computeContentHash(preprocessed.rawContent);

    const segments = segmentContent(
      preprocessed.cleanContent,
      preprocessed.title,
      file.category === 'journal',
    );

    if (segments.length === 0) return [];

    // #5 Logseq 属性提取：将自定义属性拼入上下文
    const propEntries = Object.entries(preprocessed.metadata.properties);
    const propsStr = propEntries.length > 0
      ? `属性: ${propEntries.slice(0, 10).map(([k, v]) => `${k}=${v}`).join(', ')}`
      : '';

    for (const segment of segments) {
      const contextParts = [
        `Logseq: ${preprocessed.title}`,
        segment.context !== preprocessed.title ? segment.context : '',
        propsStr,
        preprocessed.metadata.tags.length > 0
          ? `标签: ${preprocessed.metadata.tags.join(', ')}`
          : '',
        preprocessed.metadata.pageRefs.length > 0
          ? `关联页面: ${preprocessed.metadata.pageRefs.slice(0, 5).join(', ')}`
          : '',
      ].filter(Boolean).join(' | ');

      const combinedTags = [
        ...new Set([
          ...preprocessed.metadata.tags,
          ...preprocessed.metadata.pageRefs,
        ]),
      ];

      const result = await digest(repo, {
        content: segment.content,
        // 日记页子节点不设 title——日期标题对多个 segment 都一样，不如让 annotate 生成有意义的标题
        title: file.category === 'journal' ? undefined : preprocessed.title,
        source: { tool: 'logseq', files: [file.relPath] },
        context: contextParts,
        tags: combinedTags.length > 0 ? combinedTags : undefined,
        async: false,
        initialHeat,
        created: originalCreated,
        // 身份由 file.relPath + segment 顺序负责
        skipDedupMerge: true,
      });

      if (result.created_nodes && result.created_nodes.length > 0) {
        const segHash = computeSegmentHash(segment.content); // F3:与增量路径 queue.ts 同算法
        for (const n of result.created_nodes) {
          nodeIds.push(n.id);
          segmentHashes.push(segHash); // 同段多节点共享 hash,保持与 nodeIds 等长
        }
      }
      checkAborted();
    }

    // 属性值提升为 tag 节点
    if (propEntries.length > 0) {
      await promotePropertyValues(
        db, preprocessed.metadata.properties, nodeIds,
        'logseq', SYSTEM_PROPERTIES, originalCreated, tagScope, create => propertyLinks.push(create),
      );
    }

    return commit(contentHash, regularSnapshot, preprocessed.title);
  } catch (error) {
    discardSourceSegments(db, nodeIds);
    throw error;
  } finally {
    tagScope.finish();
  }
}

/**
 * Phase 3: 创建 Logseq 显式链接
 */
async function createExplicitLinks(
  db: Database.Database,
  files: ClassifiedFile[],
  fileToNodeIds: Map<string, string[]>,
  fileContentCache: Map<string, string>,
  signal: AbortSignal,
): Promise<{ created: number; dangling: number }> {
  let created = 0;
  let dangling = 0;

  for (const file of files) {
    // 索引页不创建链接（避免超级 hub）
    if (file.category === 'index_page') continue;

    const sourceNodeIds = fileToNodeIds.get(file.title);
    if (!sourceNodeIds || sourceNodeIds.length === 0) continue;

    // 链接必须对应实际入库的内容，避免读到导入期间的又一次改动。
    const content = fileContentCache.get(file.filePath);
    if (content === undefined) continue;

    // 修复(2026-05-09):先 stripCodeForScan 把代码块/行内 backtick 替换成
    // 空格再跑 regex,否则用户笔记里的代码示例(围栏内含 `[[name]]`)会被
    // 误算成引用,污染图谱 + 错误悬空 tag。保持字符偏移不变,后续 ref 解析
    // (alias / path)行为不变。
    const scanContent = stripCodeForScan(content);
    const refs = [...scanContent.matchAll(/\[\[([^\]]+)\]\]/g)].map(m => m[1]);
    const uniqueRefs = [...new Set(refs)];

    for (const ref of uniqueRefs) {
      signal.throwIfAborted();
      const sourceId = sourceNodeIds[0];
      const targetNodeIds = fileToNodeIds.get(ref);

      if (targetNodeIds && targetNodeIds.length > 0) {
        // 目标页面存在 → 直接链接
        const targetId = targetNodeIds[0];
        if (sourceId === targetId) continue;
        if (linkExists(db, sourceId, targetId)) continue;

        createLink(db, {
          from_id: sourceId,
          to_id: targetId,
          relation: [{ type: 'tagged', confidence: 0.5 }],
          strength: 0.9,
          note: `Logseq 显式引用: [[${ref}]]`,
          auto: true,
          status: 'pending',
        });
        created++;
      } else {
        // 悬空引用 → 创建 tag 节点
        const scope = createTagNodeScope(db, () => signal.aborted);
        try {
          const tagNodeId = await getOrCreateTagNode(db, ref, 'logseq', undefined, scope);
          signal.throwIfAborted();
          if (tagNodeId !== sourceId && !linkExists(db, sourceId, tagNodeId)) {
            createLink(db, {
              from_id: sourceId,
              to_id: tagNodeId,
              relation: [{ type: 'tagged', confidence: 0.5 }],
              strength: 0.7,
              note: `Logseq 悬空引用: [[${ref}]]`,
              auto: true,
              status: 'pending',
            });
            created++;
          }
        } catch {
          signal.throwIfAborted();
          dangling++;
        } finally {
          scope.finish();
        }
      }
    }
  }

  return { created, dangling };
}

/**
 * Phase 5: 为所有节点创建 landing connections（批处理 + 动态并发 + 重试）
 */
async function createLandingConnections(
  db: Database.Database,
  nodes: Array<{ id: string }>,
  isAborted: () => boolean,
  onProgress: (count: number) => void,
): Promise<number> {
  let totalLinks = 0;
  const failed: string[] = [];

  // 动态批大小（SQLite 同步驱动，实际顺序执行，此参数控制 abort 检查和进度汇报频率）
  let batchSize = 5;
  const MIN_BATCH_SIZE = 2;
  const MAX_BATCH_SIZE = 15;

  const processNode = (id: string): number => {
    // 通过 node_segments 查 segment 0 的 embedding；getVectorForNode 已封装此逻辑
    const embedding = getVectorForNode(db, id);
    if (!embedding) return 0;
    // 初始化的批量 landing 只建连接，不归并——节点已经入库且各自有外部身份
    const result = findLandingConnections(db, id, embedding, { skipDedupMerge: true });
    return result.confirmedLinks.length + result.pendingLinks.length;
  };

  // 分批处理
  for (let i = 0; i < nodes.length;) {
    if (isAborted()) break;

    const batch = nodes.slice(i, i + batchSize);
    const batchStart = Date.now();

    for (const { id } of batch) {
      try {
        totalLinks += processNode(id);
      } catch (err) {
        failed.push(id);
        log.debug(`Landing 失败 node=${id}: ${(err as Error).message}`);
      }
    }

    i += batch.length; // 下批大小可变，游标只按本批实际处理的数量前进。
    onProgress(batch.length);

    // 动态调整批大小
    const elapsed = Date.now() - batchStart;
    if (elapsed < 2000 && batchSize < MAX_BATCH_SIZE) {
      batchSize = Math.min(batchSize + 2, MAX_BATCH_SIZE);
    } else if (elapsed > 5000 && batchSize > MIN_BATCH_SIZE) {
      batchSize = Math.max(batchSize - 2, MIN_BATCH_SIZE);
    }
    // SQLite 同步执行会阻塞下一次取消通知，每批结束后让事件循环处理已到达的请求。
    await new Promise<void>(resolve => setImmediate(resolve));
  }

  // 重试失败节点（最多 2 轮）
  for (let retry = 0; retry < 2 && failed.length > 0; retry++) {
    if (isAborted()) break;
    const retryList = [...failed];
    failed.length = 0;
    log.info(`Landing 重试第 ${retry + 1} 轮: ${retryList.length} 个节点`);
    for (const id of retryList) {
      try {
        totalLinks += processNode(id);
      } catch {
        failed.push(id);
      }
    }
  }

  if (failed.length > 0) {
    log.warn(`Landing 最终失败 ${failed.length} 个节点`);
  }

  return totalLinks;
}

/**
 * 将初始化报告作为节点存入图谱（走 digest 流程，获得 embedding + landing）
 */
async function saveReportAsNode(db: Database.Database, report: InitReport): Promise<string[]> {
  const repo = new SqliteRepository(db);
  const reportContent = [
    `Logseq 初始化报告`,
    ``,
    `- 处理文件: ${report.totalFiles}`,
    `- 创建节点: ${report.nodesCreated}`,
    `- 创建链接: ${report.linksCreated}`,
    `- 悬空引用: ${report.danglingRefs}`,
    `- 时间覆盖率: ${Math.round(report.timeCoverage * 100)}%`,
    `- 涌现结晶: ${report.crystalsCreated}`,
    `- 总费用: $${report.totalCost}`,
    `- 耗时: ${Math.round(report.durationMs / 1000)}s`,
  ].join('\n');

  const result = await digest(repo, {
    content: reportContent,
    source: { tool: 'logseq' },
    tags: ['初始化'],
    async: false,
    // 初始化报告每次都是独立事件，不应被向量归并
    skipDedupMerge: true,
  });
  if (!result.created_nodes?.length) throw new Error('Logseq 初始化报告未保存');
  return result.created_nodes.map(node => node.id);
}
