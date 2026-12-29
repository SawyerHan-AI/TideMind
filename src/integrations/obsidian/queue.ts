// ============================================================
// Obsidian 处理队列
//
// 限速批量处理文件：preprocess → classify → segment → digest。
// 包含属性值提升为 tag 节点、文件夹 tag 节点链等 Obsidian 特有逻辑。
// ============================================================

import path from 'node:path';
import type Database from 'better-sqlite3';
import type { ImportProgress, QueueConfig, FileSyncState } from './types.js';
import type { ObsidianFileCategory } from './types.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('obsidian');
import { preprocessFile, isSafeVaultFile } from './preprocessor.js';
import { inferObsidianSnapshotInfo } from './time-inference.js';
import { refreshObsidianLinks } from './explicit-links.js';
import { segmentContent } from './segmenter.js';
import { SqliteRepository } from '../../db/sqlite-repository.js';
import { parseCanvas } from './canvas-parser.js';
import {
  getFileState, setFileState, isFileChanged,
  computeContentHash, computeSegmentHash, getFileStat,
} from './sync-state.js';
import { OBSIDIAN_EXCLUDED_DIRS } from './types.js';
import { digest } from '../../tools/digest.js';
import { createLink, linkExists } from '../../db/links.js';
import { replaceSourceSegments, discardSourceSegments } from '../shared/version.js';
import { now } from '../../utils/time.js';
import { promotePropertyValues as promoteProps, getOrCreateTagNode, createTagNodeScope, type TagNodeScope } from '../shared/property-promote.js';
import { OBSIDIAN_SYSTEM_PROPERTIES } from './types.js';

export type ObsidianQueueOptions = Partial<QueueConfig> & {
  refreshLinks?: boolean;
  initialHeat?: number;
  created?: string;
  category?: ObsidianFileCategory;
};

const DEFAULT_CONFIG: QueueConfig = {
  concurrency: 3,
  batchSize: 10,
  delayBetweenBatches: 1000,
};

// --- 进度追踪（多实例 Map） ---

const DEFAULT_PROGRESS: ImportProgress = {
  phase: 'idle',
  totalFiles: 0,
  processedFiles: 0,
  skippedFiles: 0,
  failedFiles: 0,
  currentFile: null,
  startedAt: null,
};

const progressMap = new Map<string, ImportProgress>();
const DEFAULT_SOURCE = '__default__';

function getProgress(sourceId?: string): ImportProgress {
  const key = sourceId ?? DEFAULT_SOURCE;
  if (!progressMap.has(key)) {
    progressMap.set(key, { ...DEFAULT_PROGRESS });
  }
  return progressMap.get(key)!;
}

export function getImportProgress(sourceId?: string): ImportProgress {
  return { ...getProgress(sourceId) };
}

export function resetProgress(sourceId?: string): void {
  const key = sourceId ?? DEFAULT_SOURCE;
  progressMap.set(key, { ...DEFAULT_PROGRESS });
}

// --- 核心处理 ---

/**
 * 批量处理文件列表
 *
 * @param db - 数据库
 * @param files - 待处理的文件绝对路径列表
 * @param vaultRoot - Obsidian vault 根目录
 * @param config - 队列配置
 * @param sourceId - 笔记源 ID（多实例支持）
 * @param shouldStop - 可选中断谓词，在 batch / 并发组边界检查
 */
export async function processFileQueue(
  db: Database.Database,
  files: string[],
  vaultRoot: string,
  config: ObsidianQueueOptions = {},
  sourceId?: string,
  shouldStop?: () => boolean,
): Promise<void> {
  const positiveInt = (value: number | undefined, fallback: number): number =>
    value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
  const cfg: QueueConfig = {
    concurrency: positiveInt(config.concurrency, DEFAULT_CONFIG.concurrency),
    batchSize: positiveInt(config.batchSize, DEFAULT_CONFIG.batchSize),
    delayBetweenBatches: config.delayBetweenBatches !== undefined && Number.isFinite(config.delayBetweenBatches)
      && config.delayBetweenBatches >= 0 ? config.delayBetweenBatches : DEFAULT_CONFIG.delayBetweenBatches,
  };
  const progress = getProgress(sourceId);

  Object.assign(progress, {
    phase: 'processing',
    totalFiles: files.length,
    processedFiles: 0,
    skippedFiles: 0,
    failedFiles: 0,
    currentFile: null,
    startedAt: new Date().toISOString(),
  });

  // 按 batch 处理
  let aborted = false;
  outer: for (let i = 0; i < files.length; i += cfg.batchSize) {
    if (shouldStop?.()) { aborted = true; break outer; }
    const batch = files.slice(i, i + cfg.batchSize);

    for (let j = 0; j < batch.length; j += cfg.concurrency) {
      if (shouldStop?.()) { aborted = true; break outer; }
      const concurrent = batch.slice(j, j + cfg.concurrency);
      await Promise.all(
        concurrent.map(file => processOneFile(db, file, vaultRoot, sourceId, shouldStop, config)),
      );
    }

    if (i + cfg.batchSize < files.length) {
      await delay(cfg.delayBetweenBatches);
    }
  }

  if (config.refreshLinks !== false && !aborted && !shouldStop?.()) await refreshObsidianLinks(db, vaultRoot, sourceId, shouldStop);
  progress.phase = aborted || shouldStop?.() ? 'idle' : 'done';
  progress.currentFile = null;
  log.info(
    `导入完成: ${progress.processedFiles} 处理, ${progress.skippedFiles} 跳过, ${progress.failedFiles} 失败`,
  );
}

/**
 * 处理单个文件
 *
 * Cloud mode 说明：watcher 始终在本地运行（检测文件变化），并通过 digest() 写入本地 SQLite。
 * 在 cloud mode 下，MCP router 会拦截 MCP 调用并路由到云端，但 watcher 直接调用 digest()
 * 不经过 MCP，因此绕过了 router。当前这是可接受的，因为：
 *   1. 本地 digest 创建的节点存储在本地 SQLite
 *   2. 迁移向导会在首次同步时将所有本地数据上传到云端
 *   3. TODO(cloud): 未来 watcher 应改为入队 outbox，直接推送到云端
 */
async function processOneFile(
  db: Database.Database,
  filePath: string,
  vaultRoot: string,
  sourceId?: string,
  shouldStop?: () => boolean,
  options: ObsidianQueueOptions = {},
): Promise<boolean> {
  // 返回 boolean = 文件是否产生了实质处理(已变更并已 digest/supersede)。
  // watcher 用这个决定是否写 timeline 事件,与 Logseq 的 S10 修复对齐 —
  // 单纯的 mtime 漂移 / 编辑器格式化未改内容,不应产生 obsidian_file_change 噪声。
  const repo = new SqliteRepository(db);
  const relPath = path.relative(vaultRoot, filePath).replace(/\\/g, '/');
  const progress = getProgress(sourceId);
  progress.currentFile = relPath;

  // 本轮新建（非复用旧 ID）的节点。声明在 try 外，让 catch 能据此清理已建节点。
  const createdThisRun: string[] = [];
  let committed = false;
  const tagScope = createTagNodeScope(db, shouldStop);

  try {
    if (shouldStop?.() || !isSafeVaultFile(filePath, vaultRoot)) return false;

    // 检查同步状态
    const syncState = getFileState(db, relPath, sourceId);
    if (!isFileChanged(filePath, syncState, vaultRoot)) {
      progress.skippedFiles++;
      return false;
    }

    if (shouldStop?.()) return false;

    // Canvas 文件走单独管线
    if (filePath.endsWith('.canvas')) {
      const canvasChanged = await processCanvasFile(db, filePath, vaultRoot, relPath, syncState, sourceId, shouldStop, createdThisRun, options.created, options.initialHeat);
      committed = !shouldStop?.();
      if (shouldStop?.()) return false;
      // 仅当实际产生处理（产出/supersede 节点）才计入 processed 并允许写 timeline，
      // 与 .md 路径对齐——清空/空转的 canvas 不再每次 trigger 写噪声事件。
      if (canvasChanged) progress.processedFiles++;
      else progress.skippedFiles++;
      return canvasChanged;
    }

    // 避免 TOCTOU：在预处理（读内容）的同一时刻抓 stat 作为本轮 snapshot。
    // digest 期间（LLM 调用，可达分钟级）用户若编辑文件,写回 sync state 的
    // content_hash + mtime + size 必须都来自被 digest 的那份内容,否则:
    //   - 用 digest 后重读的新 hash → 下轮 isFileChanged 判未变更,编辑永久丢失;
    //   - 用 digest 后重读的新 mtime/size → isFileChanged 的 mtime+size 快速路径
    //     直接短路,hash 比对都走不到,同样丢失编辑。
    // 与 Logseq 对齐(logseq/queue.ts 同款 snapshotStat)。
    const entrySnapshotStat = getFileStat(filePath);

    // 预处理
    const preprocessed = preprocessFile(filePath, vaultRoot);
    if (!preprocessed) {
      progress.skippedFiles++;
      return false;
    }

    // read-time snapshot:入口 getFileStat 抓到 dataless 返回 null,但 preprocessFile 随后
    // 成功(文件在 stat 与 read 之间被 iCloud 下载)→ 文件此刻可读,在 digest 前(此刻仍是被
    // digest 那份内容)补抓一次 stat,与下面用 rawContent 算的 hash 同源。绝不在 digest 后补抓。
    const snapshotStat = entrySnapshotStat ?? fallbackStat(filePath);

    // 避免 TOCTOU：用预处理时读到的 rawContent 计算 hash
    const contentHash = computeContentHash(preprocessed.rawContent);

    const snapshotInfo = inferObsidianSnapshotInfo(filePath, vaultRoot, preprocessed.rawContent);
    const category = options.category ?? snapshotInfo.category;
    const originalCreated = options.created ?? snapshotInfo.created;
    if (category === 'template' || category === 'attachment') {
      progress.skippedFiles++;
      return false;
    }

    // 分段
    const segments = segmentContent(preprocessed.cleanContent, category, preprocessed.title);

    // 记录旧版本节点 ID
    const oldNodeIds = syncState?.node_ids ?? [];

    // 空正文仍有文件身份；统一使用分段管线，确保旧版会被替代且可复用。
    const isMetadataPage = segments.length === 0;
    if (isMetadataPage) segments.push({ content: preprocessed.title, context: preprocessed.title });

    // 逐段 digest(段级 dedup,与 Logseq parity):
    // 段内容 hash 未变 → 保留旧 nodeId,跳过 digest;变了或新增段才走 LLM 路径。
    // 显著减少小修改的写放大(原版每次小改都重 digest 整个文件所有段)。
    const oldHashes = syncState?.segment_hashes ?? [];
    const allNodeIds: string[] = [];
    const allHashes: string[] = [];
    // createdThisRun（声明在 try 外）：本轮新建的节点 ID。若中途某段抛错
    // （SQLITE_BUSY / 磁盘错误 / shutdown closeDb），catch 里据此清理已建节点，避免：
    //   (a) 这些节点不在任何 sync state 里 → 永远不被 supersede（孤儿，且带向量持续被 recall）；
    //   (b) 下次重跑因 isFileChanged 仍为 true 重新 digest 同一段 → 产生重复活跃节点。

    for (let i = 0; i < segments.length; i++) {
      if (shouldStop?.()) return false;
      const segment = segments[i];
      const newHash = computeSegmentHash(JSON.stringify([segment.content, preprocessed.title, segment.context, preprocessed.metadata]));
      allHashes.push(newHash);

      // 段内容未变且有对应旧节点 → 保留原节点 ID
      if (oldHashes.length === oldNodeIds.length && i < oldHashes.length && oldHashes[i] === newHash && i < oldNodeIds.length && db.prepare('SELECT id FROM nodes WHERE id = ? AND is_superseded = 0 AND archived = 0').get(oldNodeIds[i])) {
        allNodeIds.push(oldNodeIds[i]);
        continue;
      }

      const propEntries = Object.entries(preprocessed.metadata.properties);
      const propsStr = propEntries.length > 0
        ? propEntries.slice(0, 10).map(([k, v]) => `${k}: ${v}`).join(', ')
        : '';

      const contextParts = [
        `Obsidian: ${preprocessed.title}`,
        segment.context !== preprocessed.title ? segment.context : '',
        preprocessed.metadata.tags.length > 0
          ? `标签: ${preprocessed.metadata.tags.join(', ')}`
          : '',
        propsStr ? `属性: ${propsStr}` : '',
        preprocessed.metadata.pageRefs.length > 0
          ? `关联页面: ${preprocessed.metadata.pageRefs.slice(0, 5).join(', ')}`
          : '',
      ].filter(Boolean).join(' | ');

      const combinedTags = [
        ...new Set([
          ...preprocessed.metadata.tags,
          ...(isMetadataPage ? [preprocessed.title] : []),
          ...preprocessed.metadata.pageRefs,
        ]),
      ];

      const result = await digest(repo, {
        content: segment.content,
        title: preprocessed.title,
        created: originalCreated,
        initialHeat: options.initialHeat,
        source: { tool: 'obsidian', files: [relPath] },
        context: contextParts,
        tags: combinedTags.length > 0 ? combinedTags : undefined,
        async: false,
        // 身份由 relPath + segment 顺序负责，走 supersede 链
        skipDedupMerge: true,
      });

      if (!result.created_nodes?.length) throw new Error(`digest 未产生节点: ${relPath}`);
      const newIds = result.created_nodes.map(n => n.id);
      allNodeIds.push(...newIds);
      createdThisRun.push(...newIds);
    }

    // 属性值提升为 tag 节点
    if (shouldStop?.()) return false;
    const propertyLinks: Array<() => void> = [];
    await promoteProps(db, preprocessed.metadata.properties, allNodeIds, 'obsidian',
      OBSIDIAN_SYSTEM_PROPERTIES, undefined, tagScope, create => propertyLinks.push(create));

    // 文件夹路径 → tag 节点链
    if (shouldStop?.()) return false;
    const folders = allNodeIds.length ? await resolveFolderTags(db, relPath, tagScope) : [];

    // 更新同步状态(包含 segment_hashes 供下次段级 dedup 用)
    if (shouldStop?.()) return false;
    db.transaction(() => {
      // 多段 part_of 关系串联。必须先 linkExists 守卫:每次同步都会重新生成
      // allNodeIds(supersede 链),原版每次都创建新 part_of 链接,长期累积导致
      // 同一对节点之间叠加几十条相同 link 噪声。
      if (allNodeIds.length > 1) {
        for (let i = 1; i < allNodeIds.length; i++) {
          if (linkExists(db, allNodeIds[i], allNodeIds[i - 1], 'from_to')) continue;
          createLink(db, {
            from_id: allNodeIds[i],
            to_id: allNodeIds[i - 1],
            relation: [{ type: 'part_of', confidence: 0.95 }],
            strength: 0.9,
            note: `页面分段 ${i + 1}/${allNodeIds.length}: ${preprocessed.title}`,
            auto: true,
            status: 'confirmed',
          });
        }
      }

      // 版本替代:段级 dedup 后,allNodeIds[i] === oldNodeIds[i] 时表示段未变(直接复用),
      // 此时不应再 supersede 自己到自己。只 supersede 真正变化的段 + 段数减少场景的多余旧段。
      if (allNodeIds.length > 0) replaceSourceSegments(db, oldNodeIds, allNodeIds);
      for (const create of propertyLinks) create();
      linkFolderTags(db, allNodeIds[0], folders);
      updateSyncState(db, relPath, allNodeIds, sourceId, contentHash,
        allNodeIds.length === segments.length ? allHashes : [], snapshotStat);
    })();
    committed = true;

    progress.processedFiles++;
    return true;
  } catch (err) {
    log.error(`文件处理失败 (${relPath}):`, (err as Error).message);
    // 段级 digest 部分失败补偿：本轮已建节点 + 旧节点都未被 supersede，sync state
    // 也未更新。这些新建节点不在任何 sync state 里，永不会被后续 supersede（孤儿），
    // 且下次重跑会重复 digest 同段产生重复活跃节点。这里把它们标记 superseded
    //（heat=0.01 + is_superseded=1，recall 与向量搜索都会过滤掉，与 M18 空文件路径
    // 用同一原语），旧节点仍是活跃版本、recall 一致；下次重跑从干净状态重建。
    // closeDb 导致的 'database is not open' 等场景清理也可能失败，故整体 try 兜底。
    progress.failedFiles++;
    return false;
  } finally {
    if (!committed && createdThisRun.length > 0) {
      try {
        discardSourceSegments(db, createdThisRun);
        log.warn(`部分失败回滚:已标记本轮新建的 ${createdThisRun.length} 个节点为 superseded (${relPath})`);
      } catch (cleanupErr) {
        log.error(`部分失败回滚清理也失败 (${relPath}):`, (cleanupErr as Error).message);
      }
    }
    try { tagScope.finish(); }
    catch (cleanupErr) { log.error(`tag 补偿失败 (${relPath}):`, (cleanupErr as Error).message); }
  }
}

/**
 * 处理 Canvas 文件
 *
 * 与 .md 路径保持一致的版本管理：
 * - 记录旧 nodeIds（来自 syncState），新一轮入库后 supersede
 * - 未能配对的旧节点直接标 is_superseded + 清理 links
 * 避免每次编辑 Canvas 都累积旧节点、重复建链。
 */
async function processCanvasFile(
  db: Database.Database,
  filePath: string,
  vaultRoot: string,
  relPath: string,
  syncState: FileSyncState | null,
  sourceId?: string,
  shouldStop?: () => boolean,
  createdThisRun: string[] = [],
  originalCreated?: string,
  initialHeat?: number,
): Promise<boolean> {
  // 返回 boolean = 是否产生了实质处理（产出/supersede 了节点）。供 processOneFile
  // 决定是否写 timeline 事件，与 .md 路径对齐——避免空转 canvas 反复写噪声事件。
  const repo = new SqliteRepository(db);
  if (shouldStop?.()) return false;

  // 避免 TOCTOU：在 parse(读内容)的同一时刻抓 stat 作为本轮 snapshot。canvas digest
  // 对每个 text/link 节点逐个 await(可达分钟级),期间用户若编辑 .canvas,写回 sync state
  // 的 content_hash + mtime + size 必须都来自被 digest 的那份内容,否则下次 isFileChanged
  // 的 mtime+size 快速路径会短路 / 用新 hash 判未变更,这次编辑永久丢失。与 .md 路径
  //(processOneFile)及 Logseq 对齐。
  const entrySnapshotStat = getFileStat(filePath);

  const parsed = parseCanvas(filePath, vaultRoot);
  if (!parsed) {
    // 解析失败（JSON.parse 抛错 / 缺 nodes 数组）≠ 用户清空 canvas。最常见成因是
    // Obsidian 非原子保存的半截写、Obsidian Sync / iCloud 冲突损坏文件——内容仍在，
    // 只是这一瞬读到的是坏文件。此处绝不能 supersede 旧节点：markNodeSupersededRecordOnly
    // 不迁移链接，下次成功解析又建全新 ID，旧节点 + 入边会被永久遗弃 = 一次瞬时
    // 解析失败抹掉用户手绘 canvas 记忆。
    //
    // 不提交失败输入的 hash，让同一内容仍可重试，并让初始化感知失败。
    throw new Error(`Canvas 读取或解析失败: ${relPath}`);
  }

  // 记录旧版本节点 ID（首次导入时为空）
  const oldNodeIds = syncState?.node_ids ?? [];

  // read-time snapshot:入口 stat 为 null 但 parseCanvas 随后成功 ⇒ 文件此刻可读,在 digest
  // 前补抓 stat,与下面用 rawContent 算的 hash 同源。绝不在 digest 后补抓。
  const snapshotStat = entrySnapshotStat ?? fallbackStat(filePath);

  // 避免 TOCTOU：用 parse 时刻读到的 rawContent 算 hash,而不是 digest 后重读盘。
  const contentHash = computeContentHash(parsed.rawContent);
  originalCreated ??= inferObsidianSnapshotInfo(filePath, vaultRoot, parsed.rawContent).created;

  const nodeIds: string[] = [];
  // Canvas node id → brain node id（用于 edge 映射）
  const canvasNodeToBrainNode = new Map<string, string>();

  // Text 节点 → digest
  for (const textNode of parsed.textNodes) {
    if (shouldStop?.()) return false;
    if (!textNode.text.trim()) continue;

    const tags = [...textNode.groupLabels];
    const result = await digest(repo, {
      content: textNode.text,
      created: originalCreated,
      initialHeat,
      source: { tool: 'obsidian', files: [relPath] },
      context: `Obsidian Canvas: ${path.basename(filePath, '.canvas')}`,
      tags: tags.length > 0 ? tags : undefined,
      async: false,
      // Canvas 节点身份由 canvas file + textNode.id 负责
      skipDedupMerge: true,
    });
    if (!result.created_nodes?.length) throw new Error(`Canvas digest 未产生节点: ${relPath}`);
    if (result.created_nodes?.[0]) {
      const brainNodeId = result.created_nodes[0].id;
      nodeIds.push(...result.created_nodes.map(n => n.id));
      createdThisRun.push(...result.created_nodes.map(n => n.id));
      canvasNodeToBrainNode.set(textNode.id, brainNodeId);
    }
  }

  // Link 节点 → digest（含 URL）
  for (const linkNode of parsed.linkNodes) {
    if (shouldStop?.()) return false;
    const result = await digest(repo, {
      content: `外部链接: ${linkNode.url}`,
      created: originalCreated,
      initialHeat,
      source: { tool: 'obsidian', files: [relPath] },
      context: `Obsidian Canvas: ${path.basename(filePath, '.canvas')} | url: ${linkNode.url}`,
      async: false,
      // Canvas link 节点身份由 canvas file + linkNode.id 负责
      skipDedupMerge: true,
    });
    if (!result.created_nodes?.length) throw new Error(`Canvas digest 未产生节点: ${relPath}`);
    if (result.created_nodes) {
      nodeIds.push(...result.created_nodes.map(n => n.id));
      createdThisRun.push(...result.created_nodes.map(n => n.id));
      canvasNodeToBrainNode.set(linkNode.id, result.created_nodes[0].id);
    }
  }

  // Edge → BrainLink（Canvas 内节点间的连接）
  // 注意：这里只处理 text↔text 的连接，file 节点的连接需要在初始化阶段处理
  for (const edge of parsed.edges) {
    const fromNodeId = canvasNodeToBrainNode.get(edge.fromId);
    const toNodeId = canvasNodeToBrainNode.get(edge.toId);
    if (!fromNodeId || !toNodeId) continue;
    if (fromNodeId === toNodeId) continue;
    if (linkExists(db, fromNodeId, toNodeId)) continue;

    createLink(db, {
      from_id: fromNodeId,
      to_id: toNodeId,
      relation: [{ type: 'tagged', confidence: edge.confidence }],
      strength: 0.9,
      note: edge.label ? `Canvas: ${edge.label}` : 'Canvas 连接',
      auto: true,
      status: 'pending',
    });
  }

  // 版本替代：旧节点链接迁移到新节点，旧节点标记为 superseded
  if (shouldStop?.()) return false;

  return db.transaction(() => {
    if (nodeIds.length) replaceSourceSegments(db, oldNodeIds, nodeIds);
    else discardSourceSegments(db, oldNodeIds);
    updateSyncState(db, relPath, nodeIds, sourceId, contentHash, undefined, snapshotStat);
    // 已提交的节点不再属于补偿集合。
    createdThisRun.length = 0;
    return nodeIds.length > 0 || oldNodeIds.length > 0;
  })();
}

/**
 * 文件夹路径 → tag 节点链
 *
 * References/Books/xxx.md →
 *   tag "References" ──part_of──→ tag "Books" ──tagged──→ content node
 */
async function resolveFolderTags(db: Database.Database, relPath: string, scope: TagNodeScope): Promise<string[]> {
  const tags: string[] = [];
  for (const name of path.dirname(relPath).split('/')) {
    if (name === '.' || OBSIDIAN_EXCLUDED_DIRS.includes(name)) continue;
    if (scope.isStopped()) break;
    try {
      tags.push(await getOrCreateTagNode(db, name, 'obsidian', undefined, scope));
    } catch (err) {
      log.debug(`文件夹 tag 创建失败 ${name}: ${(err as Error).message}`);
    }
  }
  return tags;
}

// Write both the folder hierarchy and the note edge with its checkpoint.
// A link to a shared parent must not keep an uncommitted child tag alive.
function linkFolderTags(db: Database.Database, note: string, folders: string[]): void {
  for (let index = 0; index < folders.length; index++) {
    const parent = folders[index];
    const leaf = index === folders.length - 1;
    const child = leaf ? note : folders[index + 1];
    if (parent === child || linkExists(db, child, parent)) continue;
    createLink(db, {
      from_id: child,
      to_id: parent,
      relation: [leaf ? { type: 'tagged', confidence: 0.7 } : { type: 'part_of', confidence: 0.9 }],
      strength: leaf ? 0.7 : 0.8,
      note: leaf ? 'Obsidian 文件夹分类' : 'Obsidian 文件夹层级',
      auto: true,
      status: 'confirmed',
    });
  }
}

// --- 工具 ---

// A post-read stat can recover size/mtime for a returning iCloud file,
// but cannot prove the identity of the earlier read. Rehash next time.
function fallbackStat(filePath: string): ReturnType<typeof getFileStat> {
  const stat = getFileStat(filePath);
  return stat && { mtime: stat.mtime, size: stat.size };
}

function updateSyncState(
  db: Database.Database,
  relPath: string,
  nodeIds: string[],
  sourceId: string | undefined,
  contentHash: string,
  segmentHashes: string[] | undefined,
  snapshotStat: ReturnType<typeof getFileStat>,
): void {
  // Never attach metadata read after digest to a previously captured body.
  setFileState(db, {
    file_path: relPath,
    content_hash: contentHash,
    mtime: snapshotStat?.mtime ?? 0,
    size: snapshotStat?.size ?? 0,
    verified_stamp: snapshotStat?.verified_stamp,
    last_synced: now(),
    node_ids: nodeIds,
    segment_hashes: segmentHashes ?? [],
  }, sourceId);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 处理单个文件变更（watcher 调用）。返回 true 表示文件实际被处理过(产生节点变化),
 * watcher 据此决定是否写 timeline 事件。与 Logseq 的 S10 修复对齐,避免 mtime 漂移
 * (git pull / Dropbox 同步 / 编辑器格式化保存) 触发空噪声事件。
 */
export async function processFileChange(
  db: Database.Database,
  filePath: string,
  vaultRoot: string,
  sourceId?: string,
  shouldStop?: () => boolean,
): Promise<boolean> {
  const changed = await processOneFile(db, filePath, vaultRoot, sourceId, shouldStop);
  if (changed && !shouldStop?.()) await refreshObsidianLinks(db, vaultRoot, sourceId, shouldStop);
  return changed;
}
