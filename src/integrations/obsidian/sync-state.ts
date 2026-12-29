// ============================================================
// Obsidian 同步状态持久化
//
// 使用专用 SQLite 表 obsidian_sync 追踪每个文件的 hash/mtime，
// 避免重启后重复 digest。
//
// 逻辑与 Logseq sync-state 完全一致，仅表名和元数据 key 不同。
// ============================================================

import crypto from 'node:crypto';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FileSyncState } from './types.js';
import { createLogger } from '../../utils/logger.js';
import { safeReadVaultTextFileSync, safeStatSync, isDataless } from '../../utils/safe-fs.js';
import { planStaleSyncStateCleanup } from '../shared/source-file-state.js';
import { execIgnoringDuplicateColumn } from '../../db/migration-helpers.js';

const log = createLogger('obsidian:sync');

/**
 * 确保同步表存在
 */
export function ensureSyncSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS obsidian_sync (
      file_path TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL,
      mtime INTEGER NOT NULL,
      size INTEGER NOT NULL,
      last_synced TEXT NOT NULL,
      node_ids TEXT,
      source_id TEXT DEFAULT '',
      segment_hashes TEXT DEFAULT '[]'
    )
  `);
  // 兼容：为已有表添加 source_id 列
  // MEDIUM 6 (audit-10, 2026-05-21):统一走 helper,避免裸 try/catch{} 吞 SQLITE_FULL/BUSY
  execIgnoringDuplicateColumn(db, "ALTER TABLE obsidian_sync ADD COLUMN source_id TEXT DEFAULT ''");
  // 兼容(2026-05-19):为已有表添加 segment_hashes 列(段级 dedup,与 Logseq parity)。
  execIgnoringDuplicateColumn(db, "ALTER TABLE obsidian_sync ADD COLUMN segment_hashes TEXT DEFAULT '[]'");

  // 迁移到复合主键 (file_path, source_id)，支持多实例
  db.transaction(() => {
    const tableInfo = db.prepare("PRAGMA table_info(obsidian_sync)").all() as Array<{ name: string; pk: number }>;
    const pkColumns = tableInfo.filter(c => c.pk > 0).map(c => c.name);
    // 仅当主键只有 file_path 时才迁移
    const rebuild = pkColumns.length === 1 && pkColumns[0] === 'file_path';
    if (rebuild) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS obsidian_sync_v2 (
          file_path TEXT NOT NULL,
          source_id TEXT NOT NULL DEFAULT '__default__',
          content_hash TEXT,
          mtime INTEGER,
          size INTEGER,
          last_synced TEXT,
          node_ids TEXT DEFAULT '[]',
          segment_hashes TEXT DEFAULT '[]',
          PRIMARY KEY (file_path, source_id)
        )
      `);
      db.exec(`
        INSERT OR IGNORE INTO obsidian_sync_v2 (file_path, source_id, content_hash, mtime, size, last_synced, node_ids, segment_hashes)
        SELECT file_path, COALESCE(NULLIF(source_id, ''), '__default__'), content_hash, mtime, size, last_synced, node_ids, COALESCE(segment_hashes, '[]')
        FROM obsidian_sync
      `);
      db.exec('DROP TABLE obsidian_sync');
      db.exec('ALTER TABLE obsidian_sync_v2 RENAME TO obsidian_sync');
    }
    // Older checkpoints have no generation proof. Validate once on the next scan.
    if (rebuild || !tableInfo.some(column => column.name === 'verified_stamp')) {
      db.exec('ALTER TABLE obsidian_sync ADD COLUMN verified_stamp TEXT');
    }
  })();

  log.debug('同步表 obsidian_sync 已就绪');
}

/**
 * 获取单个文件的同步状态
 */
export function getFileState(
  db: Database.Database,
  filePath: string,
  sourceId?: string,
): FileSyncState | null {
  const row = db.prepare('SELECT * FROM obsidian_sync WHERE file_path = ? AND source_id = ?').get(filePath, sourceId ?? '__default__') as Record<string, unknown> | undefined;

  return row ? decodeFileState(row) : null;
}

function decodeFileState(row: Record<string, unknown>): FileSyncState {
  return {
    file_path: row.file_path as string,
    content_hash: row.content_hash as string,
    mtime: row.mtime as number,
    size: row.size as number,
    last_synced: row.last_synced as string,
    node_ids: row.node_ids ? JSON.parse(row.node_ids as string) : [],
    segment_hashes: row.segment_hashes ? JSON.parse(row.segment_hashes as string) : [],
    verified_stamp: typeof row.verified_stamp === 'string' ? row.verified_stamp : undefined,
  };
}

export function getAllFileStates(db: Database.Database, sourceId?: string): Map<string, FileSyncState> {
  const rows = db.prepare('SELECT * FROM obsidian_sync WHERE source_id = ?').iterate(sourceId ?? '__default__');
  const map = new Map<string, FileSyncState>();
  for (const row of rows) {
    const state = decodeFileState(row as Record<string, unknown>);
    map.set(state.file_path, state);
  }
  return map;
}

/**
 * 更新文件同步状态
 */
export function setFileState(
  db: Database.Database,
  state: FileSyncState,
  sourceId?: string,
): void {
  db.prepare(`
    INSERT OR REPLACE INTO obsidian_sync
    (file_path, content_hash, mtime, size, last_synced, node_ids, source_id, segment_hashes, verified_stamp)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    state.file_path,
    state.content_hash,
    state.mtime,
    state.size,
    state.last_synced,
    JSON.stringify(state.node_ids),
    sourceId ?? '__default__',
    JSON.stringify(state.segment_hashes ?? []),
    state.verified_stamp ?? null,
  );
}

/**
 * 删除文件同步记录
 */
function removeFileState(
  db: Database.Database,
  filePath: string,
  sourceId?: string,
): void {
  db.prepare('DELETE FROM obsidian_sync WHERE file_path = ? AND source_id = ?').run(filePath, sourceId ?? '__default__');
}

/**
 * 清理已不存在的文件记录
 *
 * @param currentFiles - 当前 vault 中存在的文件路径集合
 * @returns 被清理的文件及其关联 node_ids（用于归档）
 */
export function removeStaleFiles(
  db: Database.Database,
  currentFiles: Set<string>,
  sourceId?: string,
): { removed: number; orphanNodeIds: string[] } {
  const allStates = getAllFileStates(db, sourceId);
  const plan = planStaleSyncStateCleanup(allStates, currentFiles);

  for (const filePath of plan.staleFilePaths) {
    removeFileState(db, filePath, sourceId);
  }

  if (plan.staleFilePaths.length > 0) {
    log.info(`清理了 ${plan.staleFilePaths.length} 条过期同步记录`);
  }

  return { removed: plan.staleFilePaths.length, orphanNodeIds: plan.orphanNodeIds };
}

// --- 全量扫描状态 ---

/**
 * 检查是否已完成过全量扫描
 */
export function hasCompletedFullScan(db: Database.Database, sourceId?: string): boolean {
  const key = sourceId ? `obsidian_full_scan_completed_${sourceId}` : 'obsidian_full_scan_completed';
  const row = db.prepare(
    'SELECT value FROM metadata WHERE key = ?',
  ).get(key) as { value: string } | undefined;
  return !!row;
}

/**
 * 标记全量扫描完成
 */
export function markFullScanCompleted(db: Database.Database, sourceId?: string): void {
  const key = sourceId ? `obsidian_full_scan_completed_${sourceId}` : 'obsidian_full_scan_completed';
  db.prepare(
    'INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)',
  ).run(key, new Date().toISOString());
  log.info('全量扫描已标记完成');
}

/**
 * 重置全量扫描状态（手动触发重新导入时使用）
 */
export function resetFullScanState(db: Database.Database, sourceId?: string): void {
  const key = sourceId ? `obsidian_full_scan_completed_${sourceId}` : 'obsidian_full_scan_completed';
  db.transaction(() => {
    db.prepare('DELETE FROM metadata WHERE key = ?').run(key);
    db.prepare('UPDATE obsidian_sync SET verified_stamp = NULL WHERE source_id = ? AND verified_stamp IS NOT NULL')
      .run(sourceId ?? '__default__');
  })();
  log.info('全量扫描状态已重置');
}

// --- 变更检测 ---

// mtime can be preserved by a sync client. Reuse a verified hash only for
// the same inode and high-resolution change time. Coarse clocks fall back to IO.
function fileStamp(stat: Stats): string | undefined {
  const { dev, ino, birthtimeMs, ctimeMs, mtimeMs, size } = stat;
  if (!ino || !Number.isFinite(ctimeMs) || ctimeMs % 1000 === 0) return undefined;
  return [dev, ino, birthtimeMs, ctimeMs, mtimeMs, size].join(':');
}

export async function collectVaultChanges(
  db: Database.Database,
  vaultRoot: string,
  files: Map<string, { file: string; stat: Stats }>,
  states: Map<string, FileSyncState>,
  sourceId: string | undefined,
  stopped: () => boolean,
): Promise<{ changed: string[]; complete: boolean }> {
  const changed: string[] = [];
  const validated: Array<[string, string, string]> = [];
  let complete = true;
  let deadline = performance.now() + 8;
  for (const [relPath, { file, stat }] of files) {
    const state = states.get(relPath);
    if (!state) { changed.push(file); continue; }
    const stamp = fileStamp(stat);
    if (stamp && stamp === state.verified_stamp) continue;
    const hash = computeFileHash(file, vaultRoot);
    if (hash === null) complete = false;
    else if (hash !== state.content_hash) changed.push(file);
    else if (stamp) validated.push([stamp, relPath, hash]);

    if (performance.now() >= deadline) {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (stopped()) return { changed: [], complete: false };
      deadline = performance.now() + 8;
    }
  }
  if (validated.length && !stopped()) {
    const update = db.prepare(`UPDATE obsidian_sync SET verified_stamp = ?
      WHERE file_path = ? AND content_hash = ? AND source_id = ?`);
    db.transaction(() => {
      for (const row of validated) update.run(...row, sourceId ?? '__default__');
    })();
  }
  return { changed, complete };
}

/** 同步工具可能保留 mtime 并等长改写正文。只以安全读取的内容摘要判定是否改变。 */
export function isFileChanged(
  filePath: string,
  syncState: FileSyncState | null,
  vaultRoot?: string,
): boolean {
  const stat = safeStatSync(filePath);
  if (!stat) return false; // 文件不存在，由 removeStaleFiles 清理
  if (isDataless(stat)) return false; // iCloud 驱逐：不触发下载，也不覆盖 state

  if (!syncState) return true; // 新文件

  const hash = computeFileHash(filePath, vaultRoot);
  if (hash === null) return false;
  return hash !== syncState.content_hash;
}

/**
 * 计算文件内容 hash（SHA-256 前 16 字符）
 *
 * 注意：这里做 CRLF 归一化后再 hash，与 preprocessFile 内部的归一化保持一致。
 * 否则 CRLF 文件会出现：入库时用预处理 snapshot 的 hash（已归一化），
 * 下次 isFileChanged 又用此函数重新读 raw bytes 算 hash（未归一化），
 * 两个 hash 永不相等 → 每次都误判为"变更"。
 *
 * iCloud dataless / stub / missing 返回 null，调用方应据此跳过 state 写入。
 */
export function computeFileHash(filePath: string, vaultRoot = path.dirname(filePath)): string | null {
  const res = safeReadVaultTextFileSync(filePath, vaultRoot);
  if (!res.ok) return null;
  return computeContentHash(res.content);
}

/**
 * 对已读取的字符串内容计算 hash（避免 TOCTOU：入库与 hash 用同一份 content）
 *
 * 统一做 CRLF → LF 归一化，保证不同调用方（直接读文件 vs. preprocessFile 已读取的
 * rawContent）对同一文件得到相同 hash。
 */
export function computeContentHash(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * 段级 hash:用于增量 digest(段未变 → 保留旧 nodeId,避免重复 digest 写放大)。
 * 与 Logseq 的同名函数对称。
 */
export function computeSegmentHash(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/**
 * 获取文件 stat（mtime/size）的 snapshot。与 Logseq 的同名函数对称。
 *
 * 用于消除 TOCTOU:processOneFile 在预处理时抓 snapshot,digest(分钟级 LLM)期间
 * 用户若编辑文件,写回 sync state 的 mtime/size 必须来自被 digest 的那份内容,而不是
 * digest 后重读的新值，避免进度中记录的文件信息与内容摘要不一致。
 *
 * dataless 返回 null(调用方应据此跳过写 state)。
 */
export function getFileStat(filePath: string): { mtime: number; size: number; verified_stamp?: string } | null {
  const stat = safeStatSync(filePath);
  if (!stat) return null;
  if (isDataless(stat)) return null; // dataless：当作没有可用 stat（调用方应跳过写 state）
  return { mtime: Math.floor(stat.mtimeMs), size: stat.size, verified_stamp: fileStamp(stat) };
}
