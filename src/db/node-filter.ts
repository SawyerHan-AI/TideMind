import type Database from 'better-sqlite3';
import type { SearchFilter } from './repository.js';
import { expandSourceKinds } from './node-provenance.js';

/** 浏览、全文和降级查询在同一组 nodes 条件下取前 N 条。 */
export function nodeFilterSql(db: Database.Database, filter: SearchFilter, alias: 'nodes' | 'n' = 'nodes') {
  const table = alias === 'n' ? 'n' : 'nodes';
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (filter.type) {
    conditions.push(`${table}.type = ?`);
    params.push(filter.type);
  }
  if (filter.is_meta !== undefined) {
    conditions.push(`${table}.is_meta = ?`);
    params.push(filter.is_meta ? 1 : 0);
  }
  if (filter.createdAfter) {
    conditions.push(`${table}.created >= ?`);
    params.push(filter.createdAfter);
  }
  if (filter.createdBefore) {
    conditions.push(`${table}.created <= ?`);
    params.push(filter.createdBefore);
  }
  // JSON 数组成员精确匹配，多标签 AND。仅数组元素的 key 是整数，
  // 旧库中的坏 JSON、标量或对象均不能误命中或中止整个查询。
  for (const tag of new Set(filter.tags)) {
    // 先跳过不含原文的普通行。转义后的标签未必含原文，带反斜杠时仍做完整 JSON 检查。
    conditions.push(`(instr(${table}.tags, ?) OR instr(${table}.tags, char(92))) AND EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(${table}.tags) THEN ${table}.tags END) AS t
      WHERE typeof(t.key) = 'integer' AND t.type = 'text' AND t.value = ?
    )`);
    params.push(tag, tag);
  }
  if (filter.fromAgents?.length) {
    // 优先直接来源；实际来源按节点主键检查，无需拉取该 Agent 在整个库中的所有 id。
    const marks = filter.fromAgents.map(() => '?').join(',');
    let source = `${table}.source_tool IN (${marks})`;
    params.push(...filter.fromAgents);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='node_provenance'").get()) {
      const kinds = expandSourceKinds(filter.fromAgents);
      const match = `source_kind IN (${kinds.map(() => '?').join(',')})`;
      // 不存在的来源只查一次类别索引，避免为每个候选查主键。
      source += ` OR (EXISTS (SELECT 1 FROM node_provenance WHERE ${match})
        AND EXISTS (SELECT 1 FROM node_provenance WHERE node_id = ${table}.id AND ${match}))`;
      params.push(...kinds, ...kinds);
    }
    conditions.push(`(${source})`);
  }
  return { conditions, params };
}

/** 对向量或图给出的有限 ID 集合复用同一套标签及来源规则。 */
export function filterCandidateIds(
  db: Database.Database,
  ids: string[],
  { tags, fromAgents }: Pick<SearchFilter, 'tags' | 'fromAgents'>,
): string[] {
  if (!ids.length || (!tags?.length && !fromAgents?.length)) return ids;
  const { conditions, params } = nodeFilterSql(db, { tags, fromAgents });
  return db.prepare(`
    SELECT nodes.id FROM json_each(?) AS candidate
    CROSS JOIN nodes ON nodes.id = candidate.value
    WHERE ${conditions.join(' AND ')}
  `).pluck().all(JSON.stringify(ids), ...params) as string[];
}
