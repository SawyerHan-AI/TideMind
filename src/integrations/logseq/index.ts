// ============================================================
// Logseq 集成入口
//
// 编排：初始导入 + 增量同步 + 文件监听
// 支持多实例（多个 Logseq graph）
// ============================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { getConfig } from '../../config.js';
import { createLogger } from '../../utils/logger.js';
import { logTimelineEvent } from '../../db/log.js';
import { archiveNodeWithVectors } from '../../db/node-lifecycle.js';
import { expandTilde } from '../../utils/path.js';

import { buildBlockIndex, walkMdFiles, shouldProcessFile } from './preprocessor.js';
import {
  ensureSyncSchema, getAllFileStates, hasCompletedFullScan,
  markFullScanCompleted, resetFullScanState, removeStaleFiles,
} from './sync-state.js';
import {
  processFileQueue, processFileChange, getImportProgress, resetProgress,
} from './queue.js';
import { clearTagNodeCache } from '../shared/property-promote.js';
import { DatalessSkipCounter, safeStatSync } from '../../utils/safe-fs.js';
import { trackBackgroundWork } from '../../utils/background-work.js';
import {
  buildKnownRelPathSet,
  collectChangedProcessableFiles,
  createSourceFileScan,
  getAllKnownFiles,
} from '../shared/source-file-state.js';
import { updateLastSynced } from '../shared/note-sources.js';

const log = createLogger('logseq');
const DEFAULT_FILE_POLL_INTERVAL = 300;
const WATCHER_DEBOUNCE_MS = 1000;

// 回调始终指向本次启动的实例。重新使用 sourceId 不会解除旧任务的停止标记。
// ready 包含首扫和监听器安装，独立的手动扫描只占用 scan，不留下常驻实例。
interface LogseqSource {
  db: Database.Database;
  sourceId?: string;
  root: string;
  interval?: number;
  ready?: Promise<void>;
  scan?: Promise<void>;
  draining?: Promise<void>;
  isStopped: () => boolean;
  watchers: fs.FSWatcher[];
  poll?: NodeJS.Timeout;
  debounce: Map<string, NodeJS.Timeout>;
  fileChains: Map<string, Promise<void>>;
}
const sources = new Map<string, LogseqSource>();
// 已显式停用的来源不能由迟到的手动重扫重新启用。旧回调的失活依据仍是其原实例。
const stoppedSources = new Set<string>();

function openSource(db: Database.Database, sourceId: string | undefined, root: string): LogseqSource | undefined {
  const directory = safeStatSync(root);
  if (!directory?.isDirectory()) {
    log.error(`Logseq 目录不可用: ${root} (source=${sourceId})`);
    return;
  }
  const source: LogseqSource = {
    db, sourceId, root, watchers: [], debounce: new Map(), fileChains: new Map(),
    isStopped: () => {
      if (source.draining) return true;
      // 挂载点离线或被替换时，不能用同名目录证明原 graph 的笔记已删除。
      const current = safeStatSync(root);
      return !current?.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino;
    },
  };
  sources.set(sourceId ?? '__default__', source);
  return source;
}

/**
 * 扫描等待已入队的所有文件，后来的文件只等当时的扫描及同文件前驱。
 * 同步截取前驱，避免互相等待，也保留不同文件的并发处理能力。
 */
function scheduleScan(source: LogseqSource, task: () => Promise<void>): Promise<void> {
  const predecessors = [source.scan, ...source.fileChains.values()];
  const work = Promise.allSettled(predecessors).then(() => {
    if (!source.isStopped()) return task();
  });
  source.scan = work;
  const finish = () => {
    if (source.ready === work && !source.poll) source.ready = undefined;
    if (source.scan !== work) return;
    source.scan = undefined;
    const key = source.sourceId ?? '__default__';
    if (!source.ready && !source.draining && sources.get(key) === source) sources.delete(key);
  };
  void work.then(finish, finish);
  return work;
}

function recordSuccessfulSync(db: Database.Database, sourceId?: string): void {
  if (sourceId && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='note_sources'").get()) {
    updateLastSynced(db, sourceId);
  }
}

export function startLogseqSource(
  db: Database.Database,
  sourceId: string,
  sourcePath: string,
  pollInterval?: number,
): Promise<void> {
  if (!sourcePath) return stopLogseqSource(sourceId);
  const root = path.resolve(expandTilde(sourcePath));
  const interval = Math.max(30, pollInterval ?? DEFAULT_FILE_POLL_INTERVAL) * 1000;
  const existing = sources.get(sourceId);
  if (existing?.ready && !existing.draining && existing.db === db &&
      existing.root === root && existing.interval === interval) return existing.ready;

  const drain = stopLogseqSource(sourceId);
  const source = openSource(db, sourceId, root);
  if (!source) return drain;
  stoppedSources.delete(sourceId);
  source.interval = interval;
  source.scan = drain;
  source.ready = scheduleScan(source, async () => {
    ensureSyncSchema(db);
    resetProgress(sourceId);
    try {
      await runSync(source);
    } catch (err) {
      // 暂时的首扫失败仍允许监听和定时扫描恢复。
      log.error(`Logseq 首次同步失败 (source=${sourceId}):`, (err as Error).message);
    }
    if (source.isStopped()) return;
    startFilteredWatcher(source);
    source.poll = setInterval(() => {
      if (source.scan || source.isStopped()) return;
      const work = scheduleScan(source, () => runSync(source)).catch(err =>
        log.error(`Logseq 周期同步失败 (source=${sourceId}):`, (err as Error).message),
      );
      void trackBackgroundWork(work);
    }, interval);
    log.info(`Logseq 周期同步已启动: 每 ${interval / 1000}s 兜底扫描删除 (source=${sourceId})`);
  });
  return source.ready;
}

export function stopLogseqSource(sourceId: string): Promise<void> {
  stoppedSources.add(sourceId);
  const source = sources.get(sourceId);
  if (!source) return Promise.resolve();
  if (source.draining) return source.draining;

  // 先同步关闭入口。只有所有 digest 的 finally 完成补偿后才能关库，重复 stop 等同一次排空。
  source.draining = Promise.allSettled([source.scan, ...source.fileChains.values()]).then(() => {
    if (sources.get(sourceId) === source) sources.delete(sourceId);
  });
  for (const watcher of source.watchers) {
    try { watcher.close(); } catch { /* already closed */ }
  }
  for (const timer of source.debounce.values()) clearTimeout(timer);
  source.debounce.clear();
  clearInterval(source.poll);
  return source.draining;
}

/**
 * 兼容旧接口：从 config.toml 启动 Logseq 集成（单实例）
 */
export async function startLogseqIntegration(db: Database.Database): Promise<void> {
  const config = getConfig();
  const logseqConfig = config.sources?.logseq;

  if (!logseqConfig?.path) return;

  // 使用固定 sourceId 兼容旧的单实例模式
  await startLogseqSource(db, '__legacy_logseq__', logseqConfig.path);
}

async function runSync(source: LogseqSource): Promise<void> {
  const { db, sourceId, root: graphRoot, isStopped } = source;
  const isFirstRun = !hasCompletedFullScan(db, sourceId);

  // 重置 tag 节点缓存，防止跨周期缓存失效
  clearTagNodeCache();
  if (isStopped()) {
    log.info(`Logseq 同步被中止 (source=${sourceId})`);
    return;
  }

  // 扫描所有 .md 文件
  // iCloud dataless 文件通过 walkMdFiles 内部 onDatalessSkip 回调暴露给我们。
  // 关键修复（2026-04-23 iCloud 回归事故）：把 dataless 路径也纳入 currentRelPaths，
  // 否则 removeStaleFiles 会把 dataless 误判为"文件被删除"，批量归档节点 + 清 sync 记录，
  // 等文件从 iCloud 回流后再被 watcher 当"全新文件"重新 digest，产生大量重复节点。
  // 详见 docs/design/incident-recovery-2026-04-23-icloud-dataless.md
  const datalessSkip = new DatalessSkipCounter();
  const datalessPaths: string[] = [];
  let complete = true;
  const processableFiles = walkMdFiles(graphRoot, (fp) => {
    datalessSkip.record(fp);
    datalessPaths.push(fp);
  }, () => { complete = false; });
  const scan = createSourceFileScan(processableFiles, datalessPaths);
  // allKnown = 物理存在的所有笔记文件（含 dataless），用于"是否真的被删除"的判定
  const allKnownFiles = getAllKnownFiles(scan);
  log.info(
    `扫描到 ${allKnownFiles.length} 个 .md 文件（可处理 ${processableFiles.length}，dataless ${datalessPaths.length}，source=${sourceId ?? 'default'}）`,
  );
  if (datalessSkip.total > 0) {
    log.warn(
      `Logseq 源 ${sourceId ?? 'default'} 有 ${datalessSkip.total} 个文件处于 iCloud 离线状态已跳过处理 ` +
      `（示例: ${datalessSkip.sample}）。在 Finder 里下载或关闭"优化 Mac 存储"可恢复。` +
      `这些文件的 sync state 会被保留，不会触发误归档。`,
    );
  }

  if (isStopped()) {
    log.info(`Logseq 同步被中止 (source=${sourceId})`);
    return;
  }

  // 构建 block UUID 索引
  log.info('构建 block UUID 索引...');
  const scannedContentHashes = buildBlockIndex(graphRoot, processableFiles);
  if (scannedContentHashes.size !== processableFiles.length) complete = false;
  if (isStopped()) return;

  // 加载同步状态，找出需要处理的文件
  // 复用同轮索引的读取结果。进入处理队列后，仍按每个文件的最新可读快照复核。
  const syncStates = getAllFileStates(db, sourceId);
  const filesToProcess = collectChangedProcessableFiles(
    graphRoot,
    scan.processableFiles,
    syncStates,
    (filePath, syncState) => {
      const hash = scannedContentHashes.get(filePath);
      return hash !== undefined && hash !== syncState?.content_hash;
    },
  );

  // 清理已删除文件的同步记录，归档关联 nodes
  // 用 allKnownFiles（含 dataless）构造集合 → 只有真正物理不存在的文件才会被判"已删除"
  // 完整空扫描也可能意味着最后一篇被删除。无删除的常规轮询无需争抢 SQLite 写锁。
  const paths = buildKnownRelPathSet(graphRoot, scan);
  let stale = false;
  if (!complete) {
    log.warn('Logseq 扫描不完整，保留未找到文件的同步状态');
  } else {
    // 枚举和索引之间可能有文件回流，归档前只对疑似删除的路径再核实一次。
    for (const rel of syncStates.keys()) {
      if (paths.has(rel)) continue;
      const file = path.join(graphRoot, rel);
      const stub = path.join(path.dirname(file), `.${path.basename(file)}.icloud`);
      if (safeStatSync(file) || safeStatSync(stub)) paths.add(rel);
      else stale = true;
    }
  }
  if (isStopped()) return;
  if (stale) {
    db.transaction(() => {
      const { removed, orphanNodeIds } = removeStaleFiles(db, paths, sourceId);
      const archived = archiveOrphanNodes(db, orphanNodeIds);
      if (removed) log.info(`清理 ${removed} 条过期同步记录，归档 ${archived} 个节点`);
    }).immediate();
  }

  if (filesToProcess.length === 0) {
    log.info('无需处理的文件变更');
    // 首次运行但所有文件均为最新（例如重启后再次触发），标记完成
    if (complete) recordSuccessfulSync(db, sourceId);
    if (complete && !datalessPaths.length && isFirstRun && allKnownFiles.length > 0) markFullScanCompleted(db, sourceId);
    return;
  }

  log.info(
    `${isFirstRun ? '首次导入' : '增量同步'}: ${filesToProcess.length} 个文件待处理`,
  );

  // 处理文件队列
  const config = getConfig();
  await processFileQueue(db, filesToProcess, graphRoot, {
    concurrency: config.sources?.logseq?.import_concurrency,
    batchSize: config.sources?.logseq?.import_batch_size,
  }, sourceId, isStopped);

  if (isStopped()) {
    log.info(`Logseq 同步被中止，跳过后置操作 (source=${sourceId})`);
    return;
  }

  // 记录同步事件到时间线（仅当有实际处理或失败时）
  const prog = getImportProgress(sourceId);

  if (prog.processedFiles > 0 || prog.failedFiles > 0) {
    logTimelineEvent(db, {
      type: 'memory',
      subtype: 'logseq_sync',
      title: JSON.stringify({ key: isFirstRun ? 'logseq_first_import' : 'logseq_incremental_sync', params: { total: filesToProcess.length, processed: prog.processedFiles, skipped: prog.skippedFiles, failed: prog.failedFiles } }),
      detail: {
        is_first_run: isFirstRun,
        total: filesToProcess.length,
        processed: prog.processedFiles,
        skipped: prog.skippedFiles,
        failed: prog.failedFiles,
        source_id: sourceId,
      },
      important: isFirstRun ? 1 : 0,
      actor: 'brain',
    });
  }

  // 标记全量扫描完成
  if (complete && prog.failedFiles === 0) recordSuccessfulSync(db, sourceId);
  if (complete && !datalessPaths.length && isFirstRun && prog.failedFiles === 0) {
    markFullScanCompleted(db, sourceId);
  }
}

/**
 * 启动文件监听（带目录过滤）
 *
 * Linux 的 fs.watch 不支持 recursive:true（会抛 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM）。
 * 为避免引入 chokidar 依赖，Linux 下只监听顶级 `pages/` 和 `journals/` 两个目录（Logseq 典型结构）。
 * 子目录（如用户自建分类）不会被监听；macOS / Windows 仍走 recursive 监听。
 */
function startFilteredWatcher(source: LogseqSource): void {
  const { db, root, sourceId, debounce, fileChains, isStopped } = source;
  const waiting = new Set<string>();

  const handleChange = (relPath: string): void => {
    if (waiting.has(relPath) || !shouldProcessFile(relPath) || isStopped()) return;
    clearTimeout(debounce.get(relPath));
    debounce.set(relPath, setTimeout(() => {
      debounce.delete(relPath);
      if (isStopped()) return;
      const filePath = path.join(root, relPath);
      // 只等待事件入队前的扫描，不按秒重试。即使导入持续很久也不会丢掉后续编辑。
      waiting.add(relPath);
      const work = Promise.allSettled([source.scan, fileChains.get(relPath)]).then(async () => {
        waiting.delete(relPath);
        if (isStopped() || !fs.existsSync(filePath)) return;
        const changed = await processFileChange(db, filePath, root, sourceId, isStopped);
        if (isStopped() || !changed) return;
        recordSuccessfulSync(db, sourceId);
        logTimelineEvent(db, {
          type: 'memory',
          subtype: 'logseq_file_change',
          title: JSON.stringify({ key: 'logseq_file_changed', params: { filename: relPath } }),
          detail: { file: relPath, source_id: sourceId },
          actor: 'brain',
        });
      }).catch(err => log.error('文件变更处理失败:', (err as Error).message))
        .finally(() => { if (fileChains.get(relPath) === work) fileChains.delete(relPath); });
      fileChains.set(relPath, work);
      void trackBackgroundWork(work);
    }, WATCHER_DEBOUNCE_MS));
  };

  // 监听暂时不可用时仍保留周期扫描，避免丢失其后的新增、修改和删除。
  const linux = os.platform() === 'linux';
  for (const subdir of linux ? ['pages', 'journals'] : ['']) {
    const dir = path.join(root, subdir);
    if (!fs.existsSync(dir)) continue;
    const reportError = (err: Error) => log.error(`监听 ${dir} 失败:`, err.message);
    try {
      const watcher = fs.watch(dir, { recursive: !linux }, (_eventType, filename) => {
        if (filename) handleChange(path.join(subdir, filename));
      });
      watcher.on('error', reportError);
      source.watchers.push(watcher);
    } catch (err) {
      reportError(err as Error);
    }
  }
}

export async function triggerFullRescan(
  db: Database.Database,
  sourceId?: string,
  sourcePath?: string,
): Promise<void> {
  const configured = sourcePath || getConfig().sources?.logseq?.path;
  if (!configured) return;
  const root = path.resolve(expandTilde(configured));
  if (sourceId === undefined && sources.get('__legacy_logseq__')?.root === root) {
    sourceId = '__legacy_logseq__';
  }
  if (sourceId !== undefined && stoppedSources.has(sourceId)) return;
  const source = sources.get(sourceId ?? '__default__') ?? openSource(db, sourceId, root);
  if (!source || source.db !== db || source.root !== root || source.draining) return;

  await scheduleScan(source, async () => {
    if (!source.ready) ensureSyncSchema(db);
    // 仅在拿到执行权后重置，避免覆盖在途同步的进度。
    resetFullScanState(db, sourceId);
    resetProgress(sourceId);
    await runSync(source);
  });
}

/**
 * 归档因源文件被删除而孤立的节点
 *
 * archived = 1 仅用于此场景：外部笔记源删除导致的归档。
 * 走 archiveNode() 统一清理 nodes_vec / node_segments——防止已删除内容残留在
 * 向量召回里（向量搜索只看 nodes_vec 表，不过滤 archived 字段）。
 */
function archiveOrphanNodes(db: Database.Database, nodeIds: string[]): number {
  if (!nodeIds.length) return 0;
  // 历史版本可能共享节点。删掉失效记录后，仍被其他文件或 graph 引用的 ID 必须保留。
  const orphans = new Set(nodeIds);
  const retained = db.prepare(`
    SELECT ref.value FROM logseq_sync s, json_each(s.node_ids) ref
    WHERE ref.value IN (SELECT value FROM json_each(?))
  `).pluck().iterate(JSON.stringify(nodeIds));
  for (const id of retained) orphans.delete(id as string);
  let archived = 0;
  for (const id of orphans) if (archiveNodeWithVectors(db, id)) archived++;
  return archived;
}

/**
 * 停止所有 Logseq 集成
 */
export async function stopLogseqIntegration(): Promise<void> {
  await Promise.all([...sources.keys()].map(stopLogseqSource));
}

// 导出进度查询
export { getImportProgress } from './queue.js';
