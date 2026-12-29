// ============================================================
// Logseq 处理队列
//
// 限速批量处理文件：preprocess → segment → digest。
// 遵循 vectors.ts reembedAllNodes 的模式。
// ============================================================

import path from 'node:path';
import type Database from 'better-sqlite3';
import type { ImportProgress, QueueConfig, FileSyncState } from './types.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('logseq');
import { readAndPreprocessFile, updateBlockIndexForFile } from './preprocessor.js';
import { segmentContent } from './segmenter.js';
import {
  getFileState, setFileState, isFileChanged,
  computeFileHash, computeContentHash, computeSegmentHash, getFileStat,
} from './sync-state.js';
import { SqliteRepository } from '../../db/sqlite-repository.js';
import { digest } from '../../tools/digest.js';
import { createLink, linkExists } from '../../db/links.js';
import { now } from '../../utils/time.js';
import { createTagNodeScope, promotePropertyValues } from '../shared/property-promote.js';
import { discardSourceSegments, replaceSourceSegments } from '../shared/version.js';
import { markNodeSupersededRecordOnly } from '../../db/node-lifecycle.js';
import { parseJournalDate, extractJournalDateLoose } from './journal-date.js';
import { SYSTEM_PROPERTIES } from './types.js';
import { computeTimeFactor } from './initial-heat.js';

/**
 * 从文件名推断 journal 创建日期。**判据必须与 classifier.ts:86-89 / preprocessor.ts(F6) 的
 * isJournal/journalMatch 完全对齐**:不只 `journals/` 目录,任意目录下的日期命名文件
 * (YYYY-MM-DD / YYYY_MM_DD / YYYYMMDD)也算 journal。
 *
 * F6(2026-06-24)把 isJournal 放宽到日期命名 page 文件后,此处必须同步放宽——否则增量路径对
 * `pages/2022_02_17.md` 推不出日期 → created=now()+qualityHeat,而 init 路径(classifier 填 journalDate
 * + time-inference 层1)给真实日期 created + 年龄衰减 heat,两路径不一致 → 编辑触发重 digest 把真实
 * created/heat 冲成 now() → recall 按 created/heat 排序时旧日记被错误顶到最前(正是上方注释警告的回归)。
 *
 * 非日期命名文件返回 null,由调用方走 now() fallback。
 */
function inferJournalDate(relPath: string): string | null {
  const basename = relPath.replace(/^.*\//, '').replace(/\.md$/i, '');
  const std = parseJournalDate(basename); // 共享判据(含 month/day 范围校验),与 classifier/preprocessor 一致
  if (std) return std;
  // journals/ 目录的自定义命名(带额外 token,如 2022_02_17_Thursday)宽松提取,对齐 classifier init 路径——
  // 否则 init 宽松提取出日期、增量返回 null → created 分叉 → 编辑后 recall 排序回归(第三轮审计 HIGH)。
  if (relPath.startsWith('journals/')) return extractJournalDateLoose(basename);
  return null;
}


const DEFAULT_CONFIG: QueueConfig = {
  concurrency: 3,
  batchSize: 10,
  delayBetweenBatches: 1000,
};

// 这些值直接用作循环步长。配置中的零、负数或小数会让扫描停滞或丢文件。
function queueStep(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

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

function resetProgress(sourceId?: string): void {
  const key = sourceId ?? DEFAULT_SOURCE;
  progressMap.set(key, { ...DEFAULT_PROGRESS });
}

// --- 核心处理 ---

/**
 * 批量处理文件列表
 *
 * @param db - 数据库
 * @param files - 待处理的文件绝对路径列表
 * @param graphRoot - Logseq graph 根目录
 * @param config - 队列配置
 * @param sourceId - 笔记源 ID（多实例支持）
 * @param shouldStop - 可选中断谓词，在 batch / 并发组边界检查
 */
export async function processFileQueue(
  db: Database.Database,
  files: string[],
  graphRoot: string,
  config: Partial<QueueConfig> = {},
  sourceId?: string,
  shouldStop?: () => boolean,
): Promise<void> {
  const cfg = {
    concurrency: queueStep(config.concurrency, DEFAULT_CONFIG.concurrency),
    batchSize: queueStep(config.batchSize, DEFAULT_CONFIG.batchSize),
    delayBetweenBatches: config.delayBetweenBatches ?? DEFAULT_CONFIG.delayBetweenBatches,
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

    // 每个 batch 内，最多 concurrency 个并行
    for (let j = 0; j < batch.length; j += cfg.concurrency) {
      if (shouldStop?.()) { aborted = true; break outer; }
      const concurrent = batch.slice(j, j + cfg.concurrency);
      // 即使某个文件的 finally 补偿抛错，也必须等同组其他文件收尾后才能释放扫描或关库。
      const results = await Promise.allSettled(
        concurrent.map(file => processOneFile(db, file, graphRoot, sourceId, shouldStop)),
      );
      const failure = results.find(result => result.status === 'rejected');
      if (failure) {
        progress.phase = 'idle';
        progress.currentFile = null;
        throw failure.reason;
      }
      if (shouldStop?.()) { aborted = true; break outer; }
    }

    // batch 间延迟
    if (i + cfg.batchSize < files.length) {
      await delay(cfg.delayBetweenBatches);
    }
  }

  progress.phase = aborted ? 'idle' : 'done';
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
  graphRoot: string,
  sourceId?: string,
  shouldStop?: () => boolean,
): Promise<boolean> {
  const repo = new SqliteRepository(db);
  const relPath = path.relative(graphRoot, filePath).replace(/\\/g, '/');
  const progress = getProgress(sourceId);
  progress.currentFile = relPath;

  // 本轮新建（非复用旧 ID）的节点。声明在 try 外，让 catch/finally 能据此清理已建节点
  // （段级部分失败补偿 + shutdown abort，避免孤儿 + 重复）。
  const createdThisRun: string[] = [];
  const tagScope = createTagNodeScope(db, shouldStop);
  // F-shutdown(2026-06-24 第二轮审计 HIGH):setFileState 成功才置 true;finally 据此回滚未提交的
  // createdThisRun。否则 digest 后 shouldStop 提前 return(shutdown)的节点 active 留库却不在 sync state。
  let committed = false;

  try {
    if (shouldStop?.()) return false;

    // 检查同步状态
    const syncState = getFileState(db, relPath, sourceId);
    if (!isFileChanged(filePath, syncState)) {
      progress.skippedFiles++;
      return false;
    }

    if (shouldStop?.()) return false;

    // 避免 TOCTOU：在预处理（读内容）的同一时刻抓取 stat，作为本轮的 snapshot。
    // digest 期间（LLM 调用，可达分钟级）用户若编辑文件，必须保证写回的
    // content_hash + mtime + size 都来自被 digest 的那份内容，否则：
    //   - 用 digest 后重读的新 hash → 下轮 isFileChanged 判未变更，编辑永久丢失；
    //   - 用 digest 后重读的新 mtime/size → state 不再描述被 digest 的 snapshot，
    //     会破坏审计与后续变化判断的一致性。
    // 与 Obsidian 对齐（obsidian/queue.ts 用 preprocessed.rawContent 算 hash）。
    const entrySnapshotStat = getFileStat(filePath);
    // 预处理
    const preprocessResult = readAndPreprocessFile(filePath, graphRoot);
    if (preprocessResult.kind !== 'ready') {
      // unreadable/dataless 必须保留旧节点与旧state；readable但语义为空时，
      // 分类与hash来自同一次读取，覆盖短文件、清洗后为空、area-only hls等所有null原因。
      if (preprocessResult.kind === 'unreadable') {
        progress.skippedFiles++;
        return false;
      }
      const emptySnapshotHash = computeContentHash(preprocessResult.rawContent);
      const emptySnapshotStat = getFileStat(filePath);
      // The file may become valid between preprocess and commit. Only retire
      // nodes when the content still matches the empty/short snapshot; an edit
      // after this comparison remains detectable because we persist the old hash.
      if (computeFileHash(filePath) !== emptySnapshotHash) return false;
      // 文件可读但 <10 字 → 真清空 → 退休旧 sync state 节点(防永久活跃孤儿),再写空 sync state
      const retired = commitEmptySnapshot(
        db, syncState?.node_ids ?? [], relPath,
        emptySnapshotHash, emptySnapshotStat, sourceId,
      );
      if (retired > 0) log.info(`文件清空到无内容:已退休 ${retired} 个旧节点 (${relPath})`);
      progress.skippedFiles++;
      return retired > 0; // 有退休=实质处理(changed,允许写 timeline)
    }
    const preprocessed = preprocessResult.page;

    // read-time snapshot:入口 getFileStat 抓到 dataless 返回 null,但 preprocessFile 随后
    // 成功(文件在 stat 与 read 之间被 iCloud 下载)→ 文件此刻可读,在 digest 前(此刻仍是被
    // digest 那份内容)补抓一次 stat,与下面用 rawContent 算的 hash 同源。绝不在 digest 后补抓
    //(那时已可能被编辑,mtime/size=新值 配 hash=旧值,破坏同一 snapshot 约束)。
    const snapshotStat = entrySnapshotStat ?? getFileStat(filePath);

    // 分段 + 过滤空段
    // 关键约束（node_ids / segment_hashes 索引对齐）：必须用与 digest 完全相同的
    // 门槛过滤，digest 会硬拒 `trimmed.length < 5 且无 title` 的内容（digest.ts:211）。
    // journal 段不传 title（见下方循环），所以 2-4 字的短 block（如中文「买菜」）会被
    // digest 拒绝、不产生节点；若仍进循环，allHashes 会比 allNodeIds 多一项并永久错位，
    // 导致后续段的旧节点被错配 supersede + 未变段被重复 digest。提前用同一谓词剔除，
    // 保证「进循环的每段都会产出一个节点」，两数组逐索引严格对齐。
    const willHaveTitle = !preprocessed.metadata.isJournal;
    const segments = segmentContent(
      preprocessed.cleanContent,
      preprocessed.title,
      preprocessed.metadata.isJournal,
    ).filter(s => {
      const trimmed = s.content.trim();
      if (trimmed.length === 0) return false;
      // 与 digest.ts 的硬拒门槛对齐(F5): 无 title 时 <5 字符 或 纯分隔符/空 bullet 都被拒,
      // 否则 allHashes/allNodeIds 索引错位(digest 会拒它,这里不剔则两数组长度失配)。
      const structStripped = trimmed.replace(/[-\s•*]/g, '');
      if ((trimmed.length < 5 || structStripped.length === 0) && !willHaveTitle) return false;
      return true;
    });

    if (segments.length === 0) {
      const emptySnapshotHash = computeContentHash(preprocessed.rawContent);
      if (computeFileHash(filePath) !== emptySnapshotHash) return false;
      // F2 修复:掏空到无有效段时先退休旧节点(防永久活跃孤儿),再写空 sync state
      const retired = commitEmptySnapshot(
        db, syncState?.node_ids ?? [], relPath,
        emptySnapshotHash, snapshotStat, sourceId,
      );
      if (retired > 0) log.info(`文件掏空到 0 有效段:已退休 ${retired} 个旧节点 (${relPath})`);
      progress.skippedFiles++;
      return retired > 0;
    }

    // 旧版本状态
    const oldNodeIds = syncState?.node_ids ?? [];
    const oldHashes = syncState?.segment_hashes ?? [];

    // 预计算公共上下文参数（所有段共享）
    const propEntries = Object.entries(preprocessed.metadata.properties);
    const propsStr = propEntries.length > 0
      ? propEntries.slice(0, 10).map(([k, v]) => `${k}: ${v}`).join(', ')
      : '';
    // 注意：combinedTags 的定义在下面的循环体内，每段独立构建。
    // 此处不预计算 combinedTags，避免与循环内同名 const 造成语义混淆。

    // 逐段比对 + 增量 digest
    const allNodeIds: string[] = [];
    const allHashes: string[] = [];

    for (let i = 0; i < segments.length; i++) {
      if (shouldStop?.()) return false;

      const segment = segments[i];
      const newHash = computeSegmentHash(segment.content);
      allHashes.push(newHash);

      // 段内容未变且有对应旧节点 → 保留原节点 ID
      if (i < oldHashes.length && oldHashes[i] === newHash && i < oldNodeIds.length) {
        allNodeIds.push(oldNodeIds[i]);
        continue;
      }

      // 段内容变化或新增段 → digest 新节点
      const contextParts = [
        `Logseq: ${preprocessed.title}`,
        segment.context !== preprocessed.title ? segment.context : '',
        preprocessed.metadata.tags.length > 0
          ? `标签: ${preprocessed.metadata.tags.join(', ')}`
          : '',
        propsStr ? `属性: ${propsStr}` : '',
        preprocessed.metadata.pageRefs.length > 0
          ? `关联页面: ${preprocessed.metadata.pageRefs.slice(0, 5).join(', ')}`
          : '',
      ].filter(Boolean).join(' | ');

      // 合并 tags + pageRefs 作为标签（去重）
      const combinedTags = [
        ...new Set([
          ...preprocessed.metadata.tags,
          ...preprocessed.metadata.pageRefs,
        ]),
      ];
      // PDF 标注文件追加标签
      if (relPath.includes('hls__')) {
        if (!combinedTags.includes('PDF标注')) combinedTags.push('PDF标注');
      }

      // 时间戳和热度推断（与 initialization.ts 保持一致）：
      // journal 文件直接从文件名拿日期；非 journal 文件不传，让 digest() 走 now() + qualityHeat。
      // 不这样做的话，watcher 路径创建的节点 created 全部是 now()，heat 没做年龄衰减，
      // recall 按 created DESC 排序时会把它们错误地顶到最前面。
      // 详见 docs/design/incident-recovery-2026-04-23-icloud-dataless.md §5.2
      const inferredDate = inferJournalDate(relPath);
      const inferredCreated = inferredDate ? `${inferredDate}T00:00:00.000Z` : undefined;
      const inferredInitialHeat = inferredDate
        ? computeTimeFactor({ date: inferredDate, source: 'journal_name' }, now())
        : undefined;

      const result = await digest(repo, {
        content: segment.content,
        // 日记页子节点不设 title——日期标题对多个 segment 都一样，不如让 annotate 生成有意义的标题
        title: preprocessed.metadata.isJournal ? undefined : preprocessed.title,
        source: {
          tool: 'logseq',
          files: [relPath],
        },
        context: contextParts,
        tags: combinedTags.length > 0 ? combinedTags : undefined,
        async: false,
        // 身份由 FileSyncState.node_ids + segment hash 负责，走 supersede 链
        // 跳过 landing 的向量归并，避免不同段落之间因相似度误并
        skipDedupMerge: true,
        // journal 文件：传推断的 created + 年龄衰减 heat；pages 文件：不传，保留默认行为
        created: inferredCreated,
        initialHeat: inferredInitialHeat,
      });

      // 先登记新 ID 再响应取消，否则等待 digest 期间的取消会漏掉刚写入的节点。
      const id = result.created_nodes?.[0]?.id;
      if (!id) throw new Error('Logseq segment was not saved');
      createdThisRun.push(id);
      allNodeIds.push(id);
    }

    if (shouldStop?.()) return false;
    // 属性改动可能复用仍活跃的正文。只预备标签，把连边放进文件提交事务，
    // 避免提交失败后旧正文仍指向新标签，使补偿误判为已被其他文件采用。
    const propertyLinks: Array<() => void> = [];
    if (propEntries.length) {
      await promotePropertyValues(db, preprocessed.metadata.properties, allNodeIds,
        'logseq', SYSTEM_PROPERTIES, undefined, tagScope, create => propertyLinks.push(create));
    }
    if (shouldStop?.()) return false;

    const snapshotHash = computeContentHash(preprocessed.rawContent);
    const fileState: FileSyncState = {
      file_path: relPath,
      content_hash: snapshotHash,
      mtime: snapshotStat?.mtime ?? 0,
      size: snapshotStat?.size ?? 0,
      last_synced: now(),
      node_ids: allNodeIds,
      segment_hashes: allHashes,
    };
    db.transaction(() => {
      replaceSourceSegments(db, oldNodeIds, allNodeIds);
      for (const create of propertyLinks) create();
      if (allNodeIds.length > 1) {
        for (let i = 1; i < allNodeIds.length; i++) {
          if (!linkExists(db, allNodeIds[i], allNodeIds[i - 1])) {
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
      }
      setFileState(db, fileState, sourceId);
    }).immediate();
    committed = true; // F-shutdown:sync state 已写,createdThisRun 已纳入 node_ids,无需回滚

    // 更新 block 索引（按 graphRoot 隔离）
    updateBlockIndexForFile(filePath, graphRoot);

    progress.processedFiles++;
    return true;
  } catch (err) {
    log.error(`文件处理失败 (${relPath}):`, (err as Error).message);
    progress.failedFiles++;
    return false;
  } finally {
    try {
      if (!committed) discardSourceSegments(db, createdThisRun);
    } finally { tagScope.finish(); }
  }
}

/**
 * 处理单个文件变更（watcher 调用，轻量版）
 */
export async function processFileChange(
  db: Database.Database,
  filePath: string,
  graphRoot: string,
  sourceId?: string,
  shouldStop?: () => boolean,
): Promise<boolean> {
  return processOneFile(db, filePath, graphRoot, sourceId, shouldStop);
}

// --- 工具 ---

/**
 * 对空文件/短文件/无内容段的文件也写入 sync state，
 * 避免每次重启因 !syncState 而重复判定为"新文件"。
 */
function markFileSnapshotAsProcessed(
  db: Database.Database,
  relPath: string,
  contentHash: string,
  fileStat: { mtime: number; size: number } | null,
  sourceId?: string,
): void {
  const fileState: FileSyncState = {
    file_path: relPath,
    content_hash: contentHash,
    mtime: fileStat?.mtime ?? 0,
    size: fileStat?.size ?? 0,
    last_synced: now(),
    node_ids: [],
    segment_hashes: [],
  };
  setFileState(db, fileState, sourceId);
}

/**
 * 文件清空/掏空到无可 digest 内容时，在同一事务中退休旧节点并提交空 snapshot。
 * 否则旧节点永久 active 成孤儿——markFileSnapshotAsProcessed 把 node_ids 覆盖成 [] 却从不退旧节点，
 * archiveOrphanNodes 又只在文件**物理删除**时兜底(清空但仍存在
 * 的文件不在删除集)。正中"反复改写/删减 logseq 日记/把日记掏空成指针页"的高频场景(与上轮 ~3000 孤儿同根)。
 * 无新节点作后继 → markNodeSupersededRecordOnly(record-only,不迁移链接);幂等(已 superseded 再标无害)。
 */
function commitEmptySnapshot(
  db: Database.Database,
  priorNodeIds: string[],
  relPath: string,
  contentHash: string,
  fileStat: { mtime: number; size: number } | null,
  sourceId?: string,
): number {
  return db.transaction(() => {
    for (const id of priorNodeIds) markNodeSupersededRecordOnly(db, id);
    markFileSnapshotAsProcessed(db, relPath, contentHash, fileStat, sourceId);
    return priorNodeIds.length;
  })();
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export { resetProgress };
