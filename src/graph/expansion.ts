import type Database from 'better-sqlite3';
import type { BrainNode, Intent } from '../types.js';
import { parseRelations } from '../db/links.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('expansion');

const EXPANSION_HEAT_THRESHOLD = 0.01;

/** creative intent 下类比/发散链接优先 */
const CREATIVE_RELATION_PRIORITY: Record<string, number> = {
  analogous: 0,
  contradicts: 1,
  part_of: 2,
  summarizes: 3,
  supports: 4,
  continues: 5,
  updates: 6,
  caused_by: 7,
  tagged: 8,
};

// 普通遍历按原顺序流式读取，达到 maxNodes 就停止。creative 需要先比较所有
// 候选的主关系；关系筛选则匹配任一关系，且必须来自同一条合格的链接。
function* expansionTargets(
  links: Iterable<[string, string]>,
  creative: boolean,
  relation?: string,
): Generator<string> {
  const ranked: Array<{ id: string; priority: number }> = [];
  for (const [id, raw] of links) {
    const relations = creative || relation ? parseRelations(raw) : [];
    if (relation && !relations.some(r => r.type === relation)) continue;
    if (!creative) {
      yield id;
      continue;
    }
    const primary = relations.reduce((best, r) => r.confidence > best.confidence ? r : best, relations[0]);
    ranked.push({ id, priority: CREATIVE_RELATION_PRIORITY[primary?.type ?? 'analogous'] ?? 99 });
  }
  ranked.sort((a, b) => a.priority - b.priority);
  for (const { id } of ranked) yield id;
}

/**
 * 图遍历扩展：从一个节点出发，沿链接 BFS 遍历
 */
export function expandFromNode(
  db: Database.Database,
  startId: string,
  options: {
    depth?: number;
    maxNodes?: number;
    minStrength?: number;
    intent?: Intent;
    relation?: string;
    excludeMeta?: boolean;
  } = {},
): BrainNode[] {
  const {
    depth = 1,
    maxNodes = 20,
    intent,
  } = options;

  // creative intent：降低 strength 过滤阈值，优先类比链接
  const minStrength = options.minStrength ?? (intent === 'creative' ? 0.3 : 0.5);

  if (depth <= 0 || maxNodes <= 0) return [];

  const nodes = db.transaction(() => {
    // 归档保留原有边，且 heat=0.02 仍高于阈值。起点和每一跳使用同一可见性规则。
    const visibleNode = db.prepare(`
      SELECT * FROM nodes WHERE id = ? AND heat > ? AND archived = 0 AND is_superseded = 0
    `);
    if (!visibleNode.get(startId, EXPANSION_HEAT_THRESHOLD)) return [];

    // +status 避免 SQLite 选中低选择性的状态索引，保留按两个端点索引遍历的顺序。
    const neighbors = db.prepare(`
      SELECT CASE WHEN from_id = @id THEN to_id ELSE from_id END, relation
      FROM links WHERE (from_id = @id OR to_id = @id)
        AND +status = 'confirmed' AND deleted = 0 AND strength >= @minStrength
    `).raw();
    const visited = new Set([startId]);
    const result: BrainNode[] = [];
    let frontier = [startId];

    for (let d = 0; d < depth && frontier.length; d++) {
      const next: string[] = [];
      for (const id of frontier) {
        const links = neighbors.iterate({ id, minStrength }) as Iterable<[string, string]>;
        for (const targetId of expansionTargets(links, intent === 'creative', options.relation)) {
          if (visited.has(targetId)) continue;
          visited.add(targetId);
          const target = visibleNode.get(targetId, EXPANSION_HEAT_THRESHOLD) as BrainNode | undefined;
          if (!target) continue;

          next.push(targetId);
          if (options.excludeMeta && target.is_meta) continue;
          result.push(target);
          if (result.length >= maxNodes) return result;
        }
      }
      frontier = next;
    }

    return result;
  })();
  log.debug(`从 ${startId} 扩展: depth=${depth} found=${nodes.length} nodes`);
  return nodes;
}
