import type Database from 'better-sqlite3';
import { retireNodeWithoutReplacement, supersedeNodeWithLinks } from '../../db/node-lifecycle.js';

/**
 * 将旧节点标记为被取代，迁移链接到新节点
 *
 * 1. 迁移旧节点的所有链接到新节点（from/to 两个方向）
 * 2. 如果迁移后产生重复链接，删除重复的
 * 3. 创建 oldNodeId -> newNodeId 的 updates 链接
 * 4. 删除旧节点上除 updates 链接外的所有链接
 * 5. 标记旧节点 is_superseded=1，派生字段落地板（heat=0.01, connectivity=0,
 *    maturity_score=0）并 bump edit_seq（让退休成为因果版本事件，可靠同步到云端）
 */
export function supersedeNode(
  db: Database.Database,
  oldNodeId: string,
  newNodeId: string,
): void {
  supersedeNodeWithLinks(db, oldNodeId, newNodeId);
}

/** 与来源进度在同一事务内调用。未改动的分段保留身份，缩短的尾段合入最后一个新分段。 */
export function replaceSourceSegments(db: Database.Database, previous: string[], current: string[]): void {
  if (!current.length) throw new Error('Missing replacement segments');
  const retained = new Set(current);
  for (const [index, oldId] of previous.entries()) {
    if (!retained.has(oldId)) supersedeNodeWithLinks(db, oldId, current[Math.min(index, current.length - 1)]);
  }
}

/** 仅清理本轮新建、未被来源进度接纳的节点，连带软删除可能已经建立的边。 */
export function discardSourceSegments(db: Database.Database, created: string[]): void {
  if (!created.length) return;
  db.transaction(() => {
    for (const id of created) retireNodeWithoutReplacement(db, id);
  }).immediate();
}
