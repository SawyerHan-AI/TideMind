// ============================================================
// Apple Notes 适配器入口
//
// 轮询 NoteStore.sqlite 和 WAL，增量同步变更笔记。
// 与 Logseq/Obsidian 的关键差异：
// - 数据源是 SQLite 数据库而非文件系统目录
// - 不用 fs.watch，用 setInterval 轮询
// - 路径格式：/path/to/NoteStore.sqlite?accounts=1,3
// ============================================================

import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { createLogger } from '../../utils/logger.js';
import { clearTagNodeCache } from '../shared/property-promote.js';
import { logTimelineEvent } from '../../db/log.js';
import { updateLastSynced } from '../shared/note-sources.js';
import { archiveNodeWithVectors } from '../../db/node-lifecycle.js';
import {
  openNoteStoreDb,
  detectSchemaVersion,
  listFolders,
  buildFolderPathMap,
  listNotes,
  listNotesModifiedSince,
  listAllNoteUuids,
  parseAccountsFromPath,
  preloadNoteTags,
  preloadNoteAttachmentTexts,
} from './database.js';
import { initProto } from './protobuf.js';
import { ensureSyncSchema, removeStaleNotes, hasCompletedFullScan, markFullScanCompleted, resetFullScanState } from './sync-state.js';
import { processNoteQueue, getImportProgress as getQueueProgress, resetProgress } from './queue.js';
import { DEFAULT_POLL_INTERVAL, type AppleTag } from './types.js';
import { trackBackgroundWork } from '../../utils/background-work.js';

const log = createLogger('apple-notes');

// ======== 多实例状态 ========

// 每次启动捕获独立实例。重启只会创建新实例，不能把旧队列的 stopped 改回 false。
interface AppleSource {
  start?: { db: Database.Database; path: string; interval: number; ready: Promise<void> };
  timer?: NodeJS.Timeout;
  work?: Promise<void>;
  stopped?: boolean;
  checkpoint?: { version?: string; since: number; revisions: Map<string, number> };
}
const sources = new Map<string, AppleSource>();

/** 首扫、手动重扫与轮询共用一条串行链。停止时等待链尾，排队期间不再接纳新轮询。 */
function enqueue(source: AppleSource, run: () => Promise<void>): Promise<void> {
  const work = (source.work ?? Promise.resolve()).then(() => {
    if (!source.stopped) return run();
  }).finally(() => {
    if (source.work === work) source.work = undefined;
  });
  source.work = work;
  return work;
}

// ======== 入口函数 ========

/**
 * 启动一个 Apple Notes 同步源。
 *
 * @param db - Tide Mind 主数据库
 * @param sourceId - note_sources 表中的 ID
 * @param sourcePath - 格式：/path/to/NoteStore.sqlite?accounts=1,3
 * @param pollInterval - 轮询间隔（秒），默认 60
 */
export function startAppleNotesSource(
  db: Database.Database,
  sourceId: string,
  sourcePath: string,
  pollInterval?: number,
): Promise<void> {
  const interval = pollInterval ?? DEFAULT_POLL_INTERVAL;
  const existing = sources.get(sourceId)?.start;
  if (existing?.db === db && existing.path === sourcePath && existing.interval === interval) return existing.ready;

  // 首次 await 前先登记。即使还在等旧队列退出或预加载 protobuf，stopAll 也能取消。
  const source: AppleSource = { work: stopAppleNotesSource(sourceId) };
  sources.set(sourceId, source);
  const ready = enqueue(source, async () => {
    const { dbPath, accountZpks } = parseAccountsFromPath(sourcePath);
    if (!fs.existsSync(dbPath)) {
      log.error(`NoteStore.sqlite 不存在: ${dbPath} (source=${sourceId})`);
      return;
    }

    log.info(`初始化 Apple Notes 集成: ${dbPath} (source=${sourceId}, accounts=${accountZpks?.join(',') ?? 'all'})`);
    ensureSyncSchema(db);
    await initProto();
    if (source.stopped) return;

    try {
      await runSync(db, dbPath, accountZpks, sourceId, source);
    } catch (err) {
      if (source.stopped) throw err;
      // 首扫失败仍启动轮询，用户修正问题后下次 tick 会重试。
      log.error(`Apple Notes 首次同步失败 (source=${sourceId}):`, (err as Error).message);
    }
    if (source.stopped) return;

    source.timer = setInterval(() => {
      if (source.stopped || source.work) return;
      const work = enqueue(source, () => pollForChanges(db, dbPath, accountZpks, sourceId, source)).catch(err =>
        log.error(`Apple Notes 轮询失败 (source=${sourceId}):`, (err as Error).message),
      );
      void trackBackgroundWork(work);
    }, interval * 1000);
    log.info(`Apple Notes 轮询已启动: 每 ${interval} 秒 (source=${sourceId})`);
  }).finally(() => {
    // 路径缺失或初始化失败时可按相同配置重试。
    if (!source.timer) source.start = undefined;
  });
  source.start = { db, path: sourcePath, interval, ready };
  return ready;
}

/** 同步取消，返回的 promise 在已进入的队列及其补偿操作都退出后才完成。 */
export function stopAppleNotesSource(sourceId: string): Promise<void> {
  const source = sources.get(sourceId);
  if (!source) {
    sources.set(sourceId, { stopped: true });
    return Promise.resolve();
  }
  source.stopped = true;
  if (source.timer) clearInterval(source.timer);
  source.timer = undefined;
  source.start = undefined;
  source.checkpoint = undefined;
  return source.work ?? Promise.resolve();
}

export async function stopAppleNotesIntegration(): Promise<void> {
  const results = await Promise.allSettled([...sources.keys()].map(stopAppleNotesSource));
  const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
  if (errors.length) throw new AggregateError(errors, 'Apple Notes 停止失败');
}

/**
 * 触发全量重新扫描
 */
export async function triggerFullRescan(
  db: Database.Database,
  sourceId?: string,
  sourcePath?: string,
): Promise<void> {
  if (!sourcePath) {
    log.error('triggerFullRescan 需要 sourcePath');
    return;
  }

  const { dbPath, accountZpks } = parseAccountsFromPath(sourcePath);

  const key = sourceId ?? '';
  const source = sources.get(key) ?? {};
  if (source.stopped) return;
  if (source.start && (source.start.db !== db || source.start.path !== sourcePath)) {
    throw new Error('Apple Notes 来源配置已变更，取消旧路径的重扫');
  }
  sources.set(key, source);
  await enqueue(source, async () => {
    // 独立重扫可能早于首次启动。没有加载 proto 时每条解码都会被当作跳过。
    ensureSyncSchema(db);
    await initProto();
    if (source.stopped) return;
    resetFullScanState(db, sourceId);
    resetProgress(sourceId);
    source.checkpoint = undefined;
    await runSync(db, dbPath, accountZpks, sourceId, source);
  });
}

/**
 * 获取导入进度
 */
export function getImportProgress(sourceId?: string) {
  return getQueueProgress(sourceId);
}

// ======== 同步逻辑 ========

/** 归档孤立节点（外部笔记被删除时调用）
 *
 * 走 archiveNode() 统一清理 nodes_vec / node_segments——防止已删除笔记
 * 残留在向量召回里（向量搜索只看 nodes_vec 表，不过滤 archived）。
 */
function archiveMissingNotes(db: Database.Database, currentUuids: Set<string>, sourceId?: string): void {
  db.transaction(() => {
    const { removed, orphanNodeIds } = removeStaleNotes(db, currentUuids, sourceId ?? '');
    for (const id of orphanNodeIds) archiveNodeWithVectors(db, id);
    if (removed) log.info(`已删除笔记 ${removed} 条，归档 ${orphanNodeIds.length} 个节点`);
  }).immediate();
}

async function runSync(
  db: Database.Database,
  dbPath: string,
  accountZpks: number[] | undefined,
  sourceId: string | undefined,
  source: AppleSource,
): Promise<void> {
  const isStopped = () => !!source.stopped;

  const isFirstRun = !hasCompletedFullScan(db, sourceId);
  log.info(`Apple Notes 同步开始 (firstRun=${isFirstRun}, source=${sourceId})`);

  clearTagNodeCache();

  if (isStopped()) {
    log.info(`Apple Notes 同步被中止 (source=${sourceId})`);
    return;
  }

  let noteStoreDb: ReturnType<typeof openNoteStoreDb>;
  try {
    noteStoreDb = openNoteStoreDb(dbPath);
  } catch (err) {
    log.error('无法打开 NoteStore.sqlite:', (err as Error).message);
    return;
  }

  try {
    const schema = detectSchemaVersion(noteStoreDb);
    log.info(`NoteStore.sqlite schema 版本: macOS ${schema.version}`);

    if (isStopped()) {
      log.info(`Apple Notes 同步被中止 (source=${sourceId})`);
      return;
    }

    // 获取文件夹路径映射和所有笔记。若 NoteStore 当前不可读（Full Disk
    // Access 被撤销、Apple Notes 正在写库导致 SQLITE_BUSY/LOCKED 等），
    // 不能继续做 stale cleanup，否则可能把"本轮没读到"误判成"用户删除"。
    let folders: ReturnType<typeof listFolders>;
    let allNotes: ReturnType<typeof listNotes>;
    try {
      folders = listFolders(noteStoreDb, schema);
      allNotes = listNotes(noteStoreDb, schema, accountZpks, true);
    } catch (err) {
      log.warn(`Apple Notes 读取失败,跳过本轮 stale cleanup (source=${sourceId}): ${(err as Error).message}`);
      return;
    }
    const folderPathMap = buildFolderPathMap(folders);
    log.info(`发现 ${allNotes.length} 条笔记`);

    if (isStopped()) {
      log.info(`Apple Notes 同步被中止 (source=${sourceId})`);
      return;
    }

    // 清理已不存在的笔记
    archiveMissingNotes(db, new Set(allNotes.map(n => n.uuid)), sourceId);

    if (isStopped()) {
      log.info(`Apple Notes 同步被中止 (source=${sourceId})`);
      return;
    }

    // 批量预加载标签和附件文本（一次查询，取代 N+1）
    const noteZpks = allNotes.map(n => n.zpk);
    const tagsByNote = schema.hasHashtags
      ? preloadNoteTags(noteStoreDb, noteZpks)
      : new Map<number, AppleTag[]>();
    const attachTextsByNote = preloadNoteAttachmentTexts(noteStoreDb, noteZpks);

    // 处理笔记（传入 shouldStop 回调，让 queue 在 batch 之间检查中断）
    const result = await processNoteQueue(
      db, allNotes, folderPathMap, tagsByNote, attachTextsByNote, sourceId ?? '',
      undefined, isStopped,
    );

    if (isStopped()) {
      log.info(`Apple Notes 同步被中止，跳过后置操作 (source=${sourceId})`);
      return;
    }

    // 队列按笔记隔离异常。只有整批都成功才能越过最早的失败笔记。
    if (result.notesFailed) return;

    const progress = getImportProgress(sourceId);
    log.info(
      `Apple Notes 同步完成: ${progress.processedNotes} 处理, ${progress.skippedNotes} 跳过, ${progress.failedNotes} 失败`,
    );

    // 记录 timeline 事件
    if (progress.processedNotes > 0) {
      logTimelineEvent(db, {
        type: 'memory',
        subtype: 'apple_notes_sync',
        title: JSON.stringify({
          key: isFirstRun ? 'apple_notes_first_import' : 'apple_notes_incremental_sync',
          params: { total: allNotes.length, processed: progress.processedNotes, skipped: progress.skippedNotes, failed: progress.failedNotes },
        }),
        detail: {
          is_first_run: isFirstRun,
          total: allNotes.length,
          processed: progress.processedNotes,
          skipped: progress.skippedNotes,
          failed: progress.failedNotes,
          source_id: sourceId,
        },
        important: isFirstRun ? 1 : 0,
      });
    }

    if (isFirstRun) markFullScanCompleted(db, sourceId);
    if (sourceId) {
      updateLastSynced(db, sourceId);
      source.checkpoint = {
        revisions: new Map(allNotes.filter(n => n.zdata !== null).map(n => [n.uuid, n.modificationDate])),
        since: allNotes.reduce((max, n) => Math.max(max, n.modificationDate), 0),
      };
    }
  } finally {
    noteStoreDb.close();
  }
}

// WAL 模式下新增内容可能长时间只写 -wal。主文件和 WAL 任一替换、增长或
// 改写都要重新查询；无法确认文件状态时也不允许用上轮结果跳过查询。
function storeVersion(dbPath: string): string | undefined {
  const stamp = (file: string): string => {
    const stat = fs.statSync(file, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  };
  try {
    const main = stamp(dbPath);
    try { return main + '/' + stamp(dbPath + '-wal'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return main;
    }
  } catch { /* 只读连接将决定文件是否可用 */ }
  return undefined;
}

async function pollForChanges(
  db: Database.Database,
  dbPath: string,
  accountZpks: number[] | undefined,
  sourceId: string,
  source: AppleSource,
): Promise<void> {
  const isStopped = () => !!source.stopped;

  const version = storeVersion(dbPath);
  const previous = source.checkpoint;
  if (version && previous?.version === version) return;
  const since = previous?.since ?? 0;
  const revisions = new Map<string, number>();
  const checkpoint = (through: number) => {
    db.transaction(() => {
      updateLastSynced(db, sourceId);
      // 首扫失败后首个成功的轮询已覆盖全库，补记完成以免重启时再当成首次导入。
      if (!previous && !hasCompletedFullScan(db, sourceId)) markFullScanCompleted(db, sourceId);
    }).immediate();
    source.checkpoint = { version, since: through, revisions };
  };

  if (isStopped()) return;

  // 内层：查询变更的笔记
  let noteStoreDb: ReturnType<typeof openNoteStoreDb>;
  try {
    noteStoreDb = openNoteStoreDb(dbPath);
  } catch {
    return;
  }

  try {
    const schema = detectSchemaVersion(noteStoreDb);

    if (isStopped()) return;

    // 清理已删除的笔记（检查当前数据库 UUID 列表）。读取失败时跳过 stale
    // cleanup，避免 DB locked / 权限错误被误判为所有笔记都删除。
    let currentUuids: Set<string>;
    try {
      currentUuids = listAllNoteUuids(noteStoreDb, schema, accountZpks, revisions);
    } catch (err) {
      log.warn(`Apple Notes UUID 扫描失败,跳过 stale cleanup (source=${sourceId}): ${(err as Error).message}`);
      return;
    }
    archiveMissingNotes(db, currentUuids, sourceId);
    // iCloud 补到本机的旧笔记、同时间戳新增、较早的编辑都可能落在全局时间戳以前。
    // 复用删除检测的轻量清单，只补读这些 UUID 的正文，整批成功才推进清单。
    const lateUuids: string[] = [];
    for (const [uuid, modified] of revisions) {
      if (modified <= since && previous?.revisions.get(uuid) !== modified) lateUuids.push(uuid);
    }
    const changedNotes = listNotesModifiedSince(noteStoreDb, schema, since, accountZpks, lateUuids);
    if (!changedNotes.length) {
      checkpoint(since);
      return;
    }

    if (isStopped()) return;

    log.info(`检测到 ${changedNotes.length} 条变更笔记 (source=${sourceId})`);

    // 获取文件夹路径映射
    const folders = listFolders(noteStoreDb, schema);
    const folderPathMap = buildFolderPathMap(folders);

    // 批量预加载标签和附件文本
    const noteZpks = changedNotes.map(n => n.zpk);
    const tagsByNote = schema.hasHashtags
      ? preloadNoteTags(noteStoreDb, noteZpks)
      : new Map<number, AppleTag[]>();
    const attachTextsByNote = preloadNoteAttachmentTexts(noteStoreDb, noteZpks);

    // 处理变更的笔记（传入 shouldStop 回调）
    const result = await processNoteQueue(
      db, changedNotes, folderPathMap, tagsByNote, attachTextsByNote, sourceId,
      undefined, isStopped,
    );

    if (isStopped() || result.notesFailed) return;

    const progress = getImportProgress(sourceId);
    if (progress.processedNotes > 0) {
      logTimelineEvent(db, {
        type: 'memory',
        subtype: 'apple_notes_sync',
        title: JSON.stringify({
          key: 'apple_notes_incremental_sync',
          params: { processed: progress.processedNotes },
        }),
        detail: {
          processed: progress.processedNotes,
          incremental: true,
          source_id: sourceId,
        },
        actor: 'brain',
      });
    }
    checkpoint(changedNotes.reduce((max, n) => Math.max(max, n.modificationDate), since));
  } finally {
    noteStoreDb.close();
  }
}
