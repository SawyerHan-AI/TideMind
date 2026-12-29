// ============================================================
// 笔记源初始化回退
//
// 从 sync state 表中读取所有 node_ids，
// 在事务中删除 links → nodes → vectors → sync state → note_sources 记录
// ============================================================

import type Database from 'better-sqlite3';
import { deleteNodeDependentsBatch } from '../../db/node-lifecycle.js';
import { createLogger } from '../../utils/logger.js';
import { noteSourceRuntime } from './note-sources.js';

const log = createLogger('rollback');

/**
 * 回退一个笔记源的初始化数据。
 * 删除该笔记源创建的所有 nodes、links、向量、sync state，以及 note_sources 记录。
 */
export function rollbackNoteSource(
  db: Database.Database,
  sourceId: string,
  toolType: string,
): void {
  const { syncTable } = noteSourceRuntime.adapter(toolType);
  // 读取映射与删除必须基于同一份数据。首次向导还未运行时，同步表可能尚未创建。
  const removed = db.transaction(() => {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
    const hasSyncTable = hasTable.get(syncTable);
    const rows = hasSyncTable ? db.prepare(
      `SELECT node_ids FROM ${syncTable} WHERE source_id = ? AND node_ids IS NOT NULL`,
    ).all(sourceId) as Array<{ node_ids: string }> : [];

    const allNodeIds = new Set<string>();
    for (const row of rows) {
      try {
        const ids = JSON.parse(row.node_ids);
        if (Array.isArray(ids)) {
          for (const id of ids) allNodeIds.add(id);
        }
      } catch { /* ignore malformed */ }
    }

    const reportPrefix = `${toolType}_init_report:${sourceId}:`;
    const hasReports = toolType === 'obsidian' || toolType === 'logseq';
    if (hasReports) {
      const reportIds = db.prepare('SELECT value FROM metadata WHERE substr(key, 1, ?) = ?').pluck().all(reportPrefix.length, reportPrefix);
      for (const id of reportIds) if (typeof id === 'string') allNodeIds.add(id);
    }

    log.info(`回退笔记源 ${sourceId}: 找到 ${allNodeIds.size} 个节点, ${rows.length} 个文件记录`);

    // 批量删除（SQLite 的 IN 子句有变量数限制，分批处理）
    const BATCH_SIZE = 500;
    const nodeIdArray = Array.from(allNodeIds);

    for (let i = 0; i < nodeIdArray.length; i += BATCH_SIZE) {
      const batch = nodeIdArray.slice(i, i + BATCH_SIZE);
      const placeholders = batch.map(() => '?').join(',');

      deleteNodeDependentsBatch(db, batch, { ignoreMissingTables: true });

      // 删除节点本身
      db.prepare(`DELETE FROM nodes WHERE id IN (${placeholders})`).run(...batch);
    }

    // 删除 sync state
    if (hasSyncTable) db.prepare(`DELETE FROM ${syncTable} WHERE source_id = ?`).run(sourceId);

    // 清理 Notion pending relations / pending_retry（如果存在）
    if (toolType === 'notion') {
      for (const table of ['notion_pending_relations', 'notion_pending_retry']) {
        if (hasTable.get(table)) db.prepare(`DELETE FROM ${table} WHERE source_id = ?`).run(sourceId);
      }
    }

    // 删除 note_sources 记录
    db.prepare('DELETE FROM note_sources WHERE id = ?').run(sourceId);
    if (hasReports) {
      db.prepare('DELETE FROM metadata WHERE substr(key, 1, ?) = ?').run(reportPrefix.length, reportPrefix);
    }
    if (toolType === 'obsidian') {
      db.prepare('DELETE FROM metadata WHERE key = ?').run(`obsidian_explicit_links_v1_${sourceId}`);
    }

    // 清理 metadata 中的 full_scan 标记
    db.prepare(`DELETE FROM metadata WHERE key = ?`).run(`${toolType}_full_scan_completed_${sourceId}`);
    return allNodeIds.size;
  }).immediate();

  log.info(`回退完成: 删除 ${removed} 个节点及相关链接`);
}
