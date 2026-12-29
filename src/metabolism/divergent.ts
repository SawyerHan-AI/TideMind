import type Database from 'better-sqlite3';
import { getNode, getNodesByIds, createNode, isCurrentModelInput, updateNode, parseTags } from '../db/nodes.js';
import type { BrainNode } from '../types.js';
import { getLinksForNode, createLink, linkExists } from '../db/links.js';
import { isTaggedLink } from '../graph/maturity.js';
import { generateBridgeInsight, generateCrystal, enrichCrystalContent } from '../llm/extract.js';
import { getGraphVocabulary } from '../db/stats.js';
import { getGateStatus, invalidateGateCache } from '../db/stats.js';
import { now } from '../utils/time.js';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from '../config.js';
import { getParam } from '../strategy/loader.js';
// inferSemtype removed — no longer needed with JSON relation format
import { logStrategyFeedback, logTimelineEvent } from '../db/log.js';
import { updateConnectivity, refreshMaturityScore } from '../graph/maturity.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('divergent');

/**
 * 归一化分数:共享邻居数 / 几何平均度数。
 *
 * Why: hub 节点(度数极大)即便有 N 个共享邻居,也只是因为度数大顺带,
 * 信息价值低。压低 hub 对,把"度数小、共享邻居多"的稀有对推到前面。
 * How to apply: runDivergentScan 找到候选 pair 后用本函数算 score 排序。
 * 退化:degA 或 degB 为 0 时 denom=0,这里 fallback 1 避免除零(理论上
 * 不可能进这一支,因为 shared 都非空意味着两边各至少有 1 度)。
 */
export function scoreCandidatePair(shared: number, degA: number, degB: number): number {
  const denom = Math.sqrt(degA * degB) || 1;
  return shared / denom;
}

/** 沿来源节点的入边查近期结晶，避免每个候选都遍历全部结晶。
 * 单个来源是枢纽去重，两个来源则必须由同一个结晶同时总结。 */
function recentCrystalLookup(db: Database.Database, days: number) {
  const statement = db.prepare(`
    SELECT 1 FROM links l CROSS JOIN nodes n ON n.id = l.from_id
    WHERE l.to_id IN (?, ?) AND l.deleted = 0
      AND n.is_crystal = 1 AND n.is_superseded = 0 AND julianday(n.created) >= julianday('now') - ?
      AND EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(l.relation) THEN l.relation ELSE '[]' END) j
        WHERE CASE WHEN j.type='object' THEN json_extract(j.value, '$.type') END = 'summarizes'
      )
    GROUP BY l.from_id HAVING COUNT(DISTINCT l.to_id) = ?
    LIMIT 1
  `);
  return (a: string, b = a) => !!statement.get(a, b, days, a === b ? 1 : 2);
}

interface CrystalDraft {
  content: string;
  title?: string;
  tags?: string[];
  confidence: number;
}

function validCrystal(value: Partial<CrystalDraft> | null, minimum: number): value is CrystalDraft {
  return typeof value?.content === 'string' && !!value.content.trim()
    && typeof value.confidence === 'number' && value.confidence >= minimum && value.confidence <= 1
    && (value.tags == null || (Array.isArray(value.tags) && value.tags.every(t => typeof t === 'string')));
}

function crystalFields(draft: CrystalDraft) {
  return {
    type: 'fact' as const,
    content: draft.content,
    title: typeof draft.title === 'string' && draft.title.trim() ? draft.title : draft.content.slice(0, 50),
    heat: 1.0, refinement: 0.8, independence: 0.8,
    specificity: 0.2, subjectivity: 0.5, actuality: 0.8,
    is_crystal: 1, tags: draft.tags ?? [],
  };
}

/** 加锁后核对来源、按任务复查去重和关联，再一起写节点与边。镜像只反映已提交的结晶。 */
function saveCrystal(
  db: Database.Database,
  sources: BrainNode[],
  confidence: number,
  createIfCurrent: () => BrainNode | null,
  status: 'confirmed' | 'pending' = 'confirmed',
): string | undefined {
  const crystal = db.transaction(() => {
    if (!sources.every(n => isCurrentModelInput(db, n))) return;
    const node = createIfCurrent();
    if (!node) return;
    for (const source of sources) {
      const link = createLink(db, {
        from_id: node.id, to_id: source.id,
        relation: [{ type: 'summarizes', confidence }],
        strength: confidence, auto: true, status,
      });
      if (!link) throw new Error('结晶证据关联写入失败');
      updateConnectivity(db, source.id);
    }
    updateConnectivity(db, node.id);
    return node;
  }).immediate();
  if (!crystal) return;
  syncCrystalToMarkdown(crystal.id, crystal.content, parseTags(crystal.tags));
  return crystal.id;
}

function semanticNeighbors(db: Database.Database, id: string): Set<string> {
  return new Set(getLinksForNode(db, id)
    .filter(l => l.status === 'confirmed' && !isTaggedLink(l))
    .map(l => l.from_id === id ? l.to_id : l.from_id));
}

/**
 * 发散扫描 — 结构洞检测
 *
 * 找到"共享邻居 ≥ 2 但无直接链接"的节点对
 * 用 LLM 评估是否有意外关联
 */
export async function runDivergentScan(
  db: Database.Database,
  options: { maxPairs?: number } = {},
): Promise<Array<{ nodeA: string; nodeB: string; insight: string }>> {
  const maxPairs = options.maxPairs ?? getParam('scan-divergent', 'max_candidate_pairs', 10);
  const gates = getGateStatus(db);

  if (!gates.features.divergent_scan || maxPairs <= 0) return [];

  // 获取活跃节点
  const minHeat = getParam('scan-divergent', 'min_heat_threshold', 0.1);
  const maxActiveNodes = getParam('scan-divergent', 'max_active_nodes', 100);
  // 显式 archived = 0:不依赖 heat 阈值兜底。strategy 参数被调低 heat_threshold
  // 时会让 archived 节点(heat 固定 0.02)误进活跃集。
  const activeNodes = db.prepare(
    `SELECT id FROM nodes WHERE heat > ? AND archived = 0 AND is_meta = 0 AND is_superseded = 0 ORDER BY heat DESC LIMIT ?`,
  ).all(minHeat, maxActiveNodes) as Array<{ id: string }>;

  if (activeNodes.length < 10) return [];

  // 共享邻居可在活跃节点名单之外，但不能是已归档或被取代的记录。
  // 在排名前统一过滤，否则过期关系会占掉有限的模型名额。
  const adjacency = new Map<string, Set<string>>();
  const neighborIds = new Set<string>();
  for (const { id } of activeNodes) {
    const neighbors = semanticNeighbors(db, id);
    adjacency.set(id, neighbors);
    for (const neighbor of neighbors) neighborIds.add(neighbor);
  }
  const visible = new Set(db.prepare(`
    SELECT id FROM nodes WHERE id IN (SELECT value FROM json_each(?))
      AND archived = 0 AND is_superseded = 0
  `).pluck().all(JSON.stringify([...neighborIds])));
  for (const neighbors of adjacency.values()) {
    for (const id of neighbors) if (!visible.has(id)) neighbors.delete(id);
  }

  // 找候选对：共享邻居 ≥ 2 且无直接链接
  const candidates: Array<{ a: string; b: string; shared: number; sharedIds: string[]; score?: number }> = [];

  const nodeIds = activeNodes.map(n => n.id);

  // 只绑定一个 JSON 清单，同时覆盖不同批次之间的已有链接（包括用户拒绝过的边）。
  const existingLinksAll = db.prepare(`
    WITH candidates AS MATERIALIZED (SELECT value FROM json_each(?))
    SELECT from_id, to_id FROM links
    WHERE from_id IN candidates AND to_id IN candidates AND deleted = 0
  `).all(JSON.stringify(nodeIds)) as Array<{ from_id: string; to_id: string }>;
  const linkSet = new Set<string>();
  for (const l of existingLinksAll) {
    linkSet.add(`${l.from_id}|${l.to_id}`);
    linkSet.add(`${l.to_id}|${l.from_id}`);
  }

  // 修复 M15(2026-05-09):候选对原本只用"共享邻居 >= 2"过滤,O(n²) 跑完
  // 配合按 shared 绝对数排序,hub 节点(高度数)会和很多其它节点共享 ≥ 2 邻居,
  // 占满 maxPairs 预算 — 实际并不是真正的"发散桥接信号"。改为共享邻居数 /
  // sqrt(degA * degB) 归一化后再排序,把"hub-everyone"压低,让真正稀有共享
  // 邻居的对子排前。
  const minShared = getParam('scan-divergent', 'min_shared_neighbors', 2);
  for (let i = 0; i < nodeIds.length - 1; i++) {
    for (let j = i + 1; j < nodeIds.length; j++) {
      const a = nodeIds[i];
      const b = nodeIds[j];

      if (linkSet.has(`${a}|${b}`)) continue;

      const neighborsA = adjacency.get(a) ?? new Set();
      const neighborsB = adjacency.get(b) ?? new Set();

      const shared: string[] = [];
      for (const n of neighborsA) {
        if (neighborsB.has(n)) shared.push(n);
      }

      if (shared.length >= minShared) {
        const score = scoreCandidatePair(shared.length, neighborsA.size, neighborsB.size);
        candidates.push({ a, b, shared: shared.length, sharedIds: shared, score });
      }
    }
  }

  // 按归一化 score 降序(hub 节点对子被压到后面)
  candidates.sort((x, y) => (y.score ?? 0) - (x.score ?? 0));

  // 用 LLM 生成桥接洞察
  const minConfidence = getParam('scan-divergent', 'min_confidence', 0.5);
  const bridges: Array<{ bridgeId: string; nodeA: string; nodeB: string; insight: string }> = [];

  // Dedup: 已经存在为 (a,b) 对生成的 is_crystal=1 bridge 节点,且创建日期在近 N 天内,
  // 则跳过 — 避免每周 tick 对同一 hub 无限堆 crystal。
  // 签名: 一个 crystal 节点通过 summarizes 链接同时指向 a 和 b(顺序无关),
  // 且节点 created 在 dedup_window_days 内。
  const dedupWindowDays = getParam('scan-divergent', 'bridge_dedup_days', 30);
  const hasRecentBridge = recentCrystalLookup(db, dedupWindowDays);

  for (const candidate of candidates.slice(0, maxPairs)) {
    const { a, b, sharedIds } = candidate;
    if (hasRecentBridge(a, b) || linkExists(db, a, b)) continue;
    const inputs = getNodesByIds(db, [a, b, ...sharedIds]);
    const nodeA = inputs.get(a);
    const nodeB = inputs.get(b);
    if (!nodeA || nodeA.archived || nodeA.is_superseded || !nodeB || nodeB.archived || nodeB.is_superseded) continue;

    const shared = sharedIds.map(id => inputs.get(id))
      .filter((n): n is BrainNode => !!n && !n.archived && !n.is_superseded && !!n.content);
    if (shared.length < minShared) continue;

    const result = await generateBridgeInsight(nodeA.content, nodeB.content, shared.map(n => n.content));
    if (result?.has_insight !== true || !validCrystal(result, minConfidence)) continue;

    const bridgeId = saveCrystal(db, [nodeA, nodeB], result.confidence, () => {
      if (hasRecentBridge(a, b) || linkExists(db, a, b)) return null;
      const currentA = semanticNeighbors(db, a);
      const currentB = semanticNeighbors(db, b);
      if (!shared.every(n => currentA.has(n.id) && currentB.has(n.id) && isCurrentModelInput(db, n))) return null;
      return createNode(db, {
        ...crystalFields(result),
        refinement: 0.7, specificity: 0.3, actuality: 0.7,
        source_tool: 'divergent-scan',
      });
    }, 'pending');
    if (bridgeId) bridges.push({ bridgeId, nodeA: a, nodeB: b, insight: result.content });
  }

  log.info(`发散扫描: 候选对=${candidates.length} 桥接洞察=${bridges.length}`);

  if (bridges.length > 0) {
    logTimelineEvent(db, {
      type: 'think_emerge',
      subtype: 'divergent_scan',
      title: JSON.stringify({ key: 'bridge_insights', params: { count: bridges.length } }),
      detail: {
        candidates_evaluated: Math.min(candidates.length, maxPairs),
        bridges_created: bridges.length,
      },
      node_ids: bridges.map(b => b.bridgeId),
      important: 1,
    });
  }

  logStrategyFeedback(db, {
    strategy_name: 'scan-divergent',
    feedback_signal: candidates.length > 0
      ? bridges.length / Math.min(candidates.length, maxPairs)
      : 0,
  });

  // 发散扫描会创建 is_crystal=1 的 bridge 节点,crystal gate 依赖 crystal 计数,
  // 新增后必须让下一次 getGateStatus 读到最新值。
  if (bridges.length > 0) {
    invalidateGateCache();
  }

  return bridges.map(b => ({ nodeA: b.nodeA, nodeB: b.nodeB, insight: b.insight }));
}

/**
 * 结晶涌现 — 识别自然涌现的枢纽节点并提升为 crystal
 *
 * 两条路径，统一使用 generateCrystal 生成全新的结晶节点：
 * - Path A（枢纽结晶）：从 keystone 节点 + 邻居中提炼结晶（输入中用 ★枢纽★ 标记核心节点）
 * - Path B（聚类合成）：密集团簇无单一枢纽时，LLM 从平等的多个节点中合成结晶
 */
export async function runCrystalEmergence(
  db: Database.Database,
): Promise<string[]> {
  const gates = getGateStatus(db);
  if (!gates.features.crystal_generation) return [];

  const promotedIds: string[] = [];

  // --- Path A: 识别自然枢纽并提升 ---
  const hubMinLinks = getParam('metabolism-params', 'hub_min_links', 5);
  const hubMinDiversity = getParam('metabolism-params', 'hub_min_diversity', 3);
  const hubMinIndegree = getParam('metabolism-params', 'hub_min_indegree', 3);

  // 先用端点索引统计度数，只为前 20 名解析关系。+status 排除低选择性的状态
  // 索引，否则 SQLite 在每个节点上都会重扫全部 confirmed 链接。OR 保证自环只算一次。
  const candidates = db.prepare(`
    WITH ranked AS MATERIALIZED (
      SELECT n.id, n.content, n.independence, n.refinement,
        (SELECT COUNT(*) FROM links
         WHERE (from_id=n.id OR to_id=n.id) AND +status='confirmed' AND deleted=0) AS link_count
      FROM nodes n
      WHERE n.heat>0.01 AND n.is_crystal=0 AND n.is_meta=0 AND n.is_superseded=0 AND n.archived=0
      ORDER BY link_count DESC, n.heat DESC, n.rowid
      LIMIT 20
    )
    SELECT n.*,
      (SELECT COUNT(DISTINCT CASE WHEN j.type='object' THEN json_extract(j.value,'$.type') END)
       FROM links l, json_each(CASE WHEN json_valid(l.relation) THEN l.relation ELSE '[]' END) j
       WHERE (l.from_id=n.id OR l.to_id=n.id) AND +l.status='confirmed' AND l.deleted=0) AS link_diversity,
      (SELECT COUNT(*) FROM links WHERE to_id=n.id AND +status='confirmed' AND deleted=0) AS in_degree
    FROM ranked n ORDER BY n.link_count DESC
  `).all() as Array<{
    id: string; content: string; independence: number; refinement: number;
    link_count: number; link_diversity: number; in_degree: number;
  }>;

  const hubCandidates = candidates.filter(c =>
    c.link_count >= hubMinLinks &&
    c.link_diversity >= hubMinDiversity &&
    c.in_degree >= hubMinIndegree,
  );

  // Path A: 满足条件的枢纽节点 → 从枢纽+邻居生成全新结晶节点
  // Path A 和 Path B 统一使用 generateCrystal，区别在于 Path A 输入中标记枢纽
  const pathBPool: BrainNode[] = [];
  const pathACrystalIds = new Set<string>();
  let pathACount = 0;

  const vocab = getGraphVocabulary(db);

  // Dedup(与 runDivergentScan::hasRecentBridge 同模式):枢纽本身永远
  // is_crystal=0、confirmed 链接只增不减(本任务建的 summarizes 链接还推高
  // 其 link_count),同一批枢纽每个周期都会重新入选 top-20。近 N 天内已有
  // is_crystal=1 节点通过 summarizes 指向该枢纽 → 跳过,避免近似重复的
  // crystal 无限堆积(Path B 池同理,被跳过的枢纽也不进池)。
  const crystalDedupDays = getParam('crystal-emerge', 'crystal_dedup_days', 30);
  const hasRecentCrystal = recentCrystalLookup(db, crystalDedupDays);

  // GROUP BY 防止同一邻居的多条关系挤占名额。模型返回时复用相同查询核对有效关联。
  const neighborQuery = db.prepare(`
    SELECT n.* FROM links l
    CROSS JOIN nodes n ON n.id = CASE WHEN l.from_id=@id THEN l.to_id ELSE l.from_id END
    WHERE (l.from_id=@id OR l.to_id=@id) AND n.id != @id
      AND +l.status = 'confirmed' AND l.deleted = 0 AND n.heat > 0.01 AND n.is_superseded = 0 AND n.archived = 0
    GROUP BY n.id
    ORDER BY MAX(l.strength) DESC LIMIT 5
  `);
  const neighborsFor = (id: string) => neighborQuery.all({ id }) as BrainNode[];

  // 置信度门槛:crystal-emerge.params.md 声明 min_confidence(低于此置信度
  // 不创建结晶节点),与 runDivergentScan 的 minConfidence 对齐;否则 LLM 输出
  // 0.1 置信度的结晶也会以 heat=1.0 落库。
  const minCrystalConfidence = getParam('crystal-emerge', 'min_confidence', 0.4);

  for (const { id } of hubCandidates) {
    if (hasRecentCrystal(id)) continue;
    const hub = getNode(db, id);
    if (!hub || hub.archived || hub.is_superseded || hub.is_crystal || hub.is_meta) continue;
    const isSpecific = hub.independence >= 0.4 && hub.content.length >= 30 && hub.refinement >= 0.2;
    const neighbors = isSpecific ? neighborsFor(id) : [];
    if (!neighbors.length) {
      pathBPool.push(hub);
      continue;
    }

    const contents = [`★枢纽★ ${hub.content}`, ...neighbors.map(n => n.content)];
    try {
      const draft = await generateCrystal(contents, vocab.crystalSummaries);
      if (!validCrystal(draft, minCrystalConfidence)) continue;
      const crystalId = saveCrystal(db, [hub, ...neighbors], draft.confidence, () => {
        if (hasRecentCrystal(id)) return null;
        const current = new Set(neighborsFor(id).map(n => n.id));
        if (!neighbors.every(n => current.has(n.id))) return null;
        return createNode(db, {
          ...crystalFields(draft),
          source_tool: 'crystal-emergence',
        });
      });
      if (crystalId) {
        promotedIds.push(crystalId);
        pathACrystalIds.add(crystalId);
        pathACount++;
      }
    } catch (err) {
      log.warn(`枢纽结晶生成失败 id=${id}: ${(err as Error).message}`);
    }
  }

  // --- Path B: 密集团簇 → 综合 crystal ---
  const cluster = pathBPool.filter(n => !hasRecentCrystal(n.id) && isCurrentModelInput(db, n)).slice(0, 10);
  if (cluster.length >= 3) {
    const draft = await generateCrystal(cluster.map(n => n.content), vocab.crystalSummaries);
    if (validCrystal(draft, minCrystalConfidence)) {
      const crystalId = saveCrystal(db, cluster, draft.confidence, () => {
        if (cluster.some(n => hasRecentCrystal(n.id))) return null;
        return createNode(db, {
          ...crystalFields(draft),
          source_tool: 'crystal-emerge',
        });
      });
      if (crystalId) promotedIds.push(crystalId);
    }
  }

  log.info(`crystal 涌现: Path A(枢纽结晶)=${pathACount} Path B(聚类合成)=${promotedIds.length - pathACount}`);

  for (const crystalId of promotedIds) {
    const node = getNode(db, crystalId);
    logTimelineEvent(db, {
      type: 'think_emerge',
      subtype: 'crystal_update',
      title: JSON.stringify({ key: 'crystal_generated' }),
      detail: {
        action: pathACrystalIds.has(crystalId) ? 'promoted' : 'generated',
        crystal_id: crystalId,
        summary: node?.content.slice(0, 80) ?? '',
      },
      node_ids: [crystalId],
      important: 1,
    });
  }

  // 检查已有 crystal 的证据变化
  const refreshedIds = await checkCrystalEvidence(db);
  promotedIds.push(...refreshedIds);

  if (promotedIds.length > 0) {
    invalidateGateCache();
  }

  // 策略反馈
  logStrategyFeedback(db, {
    strategy_name: 'crystal-emergence',
    feedback_signal: promotedIds.length > 0 ? 0.5 : 0,
  });

  return promotedIds;
}

/**
 * 检查已有 crystal 的底层证据是否有变
 * 如果支撑节点被修改/删除，标记 crystal 需要刷新
 */
async function checkCrystalEvidence(db: Database.Database): Promise<string[]> {
  const refreshed: string[] = [];

  // 找所有 crystal 节点
  // F9: 需要 version 字段以便写入 node_versions 时记 OLD version,与 db/nodes.ts 对齐
  const crystals = db.prepare(`
    SELECT * FROM nodes INDEXED BY idx_nodes_is_crystal WHERE is_crystal = 1 AND heat > 0.01 AND is_superseded = 0 AND archived = 0
    ORDER BY heat DESC LIMIT 10
  `).all() as BrainNode[];

  // 只认结晶指向证据的 confirmed summarizes 边。重复边不应重复计入门槛。
  const sourceQuery = db.prepare(`
    SELECT n.* FROM links l
    CROSS JOIN nodes n ON n.id = l.to_id
    WHERE l.from_id = @id AND n.id != @id AND +l.status = 'confirmed' AND l.deleted = 0
      AND EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(l.relation) THEN l.relation ELSE '[]' END) j
        WHERE CASE WHEN j.type='object' THEN json_extract(j.value, '$.type') END = 'summarizes'
      )
      AND n.heat > 0.01 AND n.is_superseded = 0 AND n.archived = 0
    GROUP BY n.id ORDER BY MAX(l.strength) DESC LIMIT 10
  `);
  const supportersFor = (id: string) => sourceQuery.all({ id }) as BrainNode[];

  // updateNode 的人工正文编辑写入版本历史，不改 last_reconsolidated。
  // updated 会被加热、连接度变化触碰，不能用作内容变更依据。
  const lastChange = db.prepare(`
    SELECT MAX(COALESCE(julianday(?), 0), COALESCE(MAX(julianday(changed_at)), 0))
    FROM node_versions WHERE node_id = ?
  `).pluck();
  const changedAt = (n: BrainNode, fallback: string | null = null) =>
    lastChange.get(n.last_reconsolidated || fallback, n.id) as number;

  for (const crystal of crystals) {
    const supporters = supportersFor(crystal.id);
    if (!supporters.length) continue;
    const crystalTs = changedAt(crystal, crystal.created);
    const modifiedSupporters = supporters.filter(n => changedAt(n) > crystalTs);

    // 如果超过 30% 的支撑节点被修改，刷新 crystal
    if (modifiedSupporters.length >= Math.max(1, supporters.length * 0.3)) {
      try {
        const supporterContents = supporters.map(s => s.content);
        const enriched = await enrichCrystalContent(crystal.content, supporterContents);
        if (enriched?.trim() && enriched !== crystal.content) {
          // 等待模型时用户可以改写或归档结晶。版本历史和内容只在同一输入上原子写入。
          const applied = db.transaction(() => {
            if (!isCurrentModelInput(db, crystal) || !getNode(db, crystal.id)?.is_crystal) return false;
            const current = new Set(supportersFor(crystal.id).map(n => n.id));
            if (current.size !== supporters.length ||
                !supporters.every(n => current.has(n.id) && isCurrentModelInput(db, n))) return false;
            updateNode(db, crystal.id, { content: enriched, last_reconsolidated: now() },
              'crystal evidence refresh', { skipEditSeqBump: true });
            refreshMaturityScore(db, crystal.id);
            return true;
          }).immediate();
          if (applied) {
            refreshed.push(crystal.id);
            log.debug(`crystal 证据刷新 id=${crystal.id}`);
          }
        }
      } catch (err) {
        log.warn(`结晶证据刷新失败 id=${crystal.id}: ${(err as Error).message}`);
      }
    }
  }

  return refreshed;
}

/**
 * 将 crystal 节点内容同步写入 ~/.tidemind/crystal/ 目录
 *
 * 1. 使用完整 id 作为 filename 前缀:原本 `id.slice(0, 8)` 在 65k+ crystal
 *    节点下有生日攻击级碰撞概率(8 字符 hex ≈ 4.3e9 空间,sqrt ≈ 65k),
 *    两个不同 crystal 会互相覆盖。完整 id 保证唯一。
 * 2. 用 fs.promises.writeFile + 目录同步 mkdir + 返回 Promise,
 *    调用点按 fire-and-forget 走(错误在内部记 log,不影响调度器 tick)。
 *    同步 writeFileSync 会阻塞 scheduler 串行链路,触发其他到期任务错过窗口。
 */
function syncCrystalToMarkdown(id: string, content: string, tags: string[], promoted: boolean = false): void {
  const crystalDir = path.join(getDataDir(), 'crystal');
  try {
    // mkdir 用同步是安全的:它只在首个 crystal 时真建目录,后续是无开销 noop。
    fs.mkdirSync(crystalDir, { recursive: true });
  } catch (err) {
    log.error('Crystal 镜像目录创建失败:', (err as Error).message);
    return;
  }

  const title = Array.from(content).slice(0, 30).join('').replace(/[/\\:*?"<>|]/g, '_').trim();
  // 用完整 id 避免 slice(0,8) 的生日碰撞;文件系统 255 字节限制对 uuid+30 字符标题 (< 100) 绰绰有余。
  const fileName = `${id}_${title}.md`;
  const filePath = path.join(crystalDir, fileName);

  const md = [
    `# ${content.slice(0, 60)}`,
    '',
    content,
    '',
    tags.length > 0 ? `标签: ${tags.join(', ')}` : '',
    '',
    `---`,
    `节点 ID: ${id}`,
    `来源: ${promoted ? '自然涌现（提升）' : '综合生成'}`,
    `时间: ${now()}`,
  ].filter(Boolean).join('\n');

  // 改用异步 writeFile,避免阻塞 scheduler 串行 tick。
  // 错误在回调里吞并记 log —— crystal 镜像仅为可视化辅助,写失败不影响业务。
  fs.promises.writeFile(filePath, md).catch(err => {
    log.error('Crystal 镜像同步失败:', (err as Error).message);
  });
}

// needsWeeklyMaintenance 已于 2026-04-21 删除:
// - 读的 key `last_weekly_maintenance` 早已无人写入(claimMaintenance 亦同日删除);
// - 任务调度全面迁到 scheduler.ts::tryClaimTask + 任务级 last_task_{id};
// - 业务代码无 caller,仅 tests 里有单测,一并清理。
// 如有新需求应按任务粒度查 last_task_{id},不再用全局 weekly 维护概念。

/**
 * 关键种识别 — connectivity top-5% 的节点标记为 keystone
 */
export function runKeystoneIdentification(db: Database.Database): number {
  // 获取活跃节点总数
  const total = (db.prepare('SELECT COUNT(*) as cnt FROM nodes WHERE heat > 0.01 AND is_meta = 0 AND is_superseded = 0 AND archived = 0').get() as { cnt: number }).cnt;
  if (total < 20) return 0; // 太少没意义

  // Top 5% 节点标记为 keystone
  const topN = Math.max(1, Math.ceil(total * 0.05));
  // 原子: clear + set 必须在同一事务,否则中间有窗口"无人是 keystone",
  // 并发读到的 is_keystone 状态全错。better-sqlite3 同步 → 事务直接包起来。
  const result = db.transaction(() => {
    const ts = now();
    db.prepare('UPDATE nodes SET is_keystone = 0, updated = ? WHERE is_keystone = 1').run(ts);
    return db.prepare(`
      UPDATE nodes SET is_keystone = 1, updated = ?
      WHERE id IN (
        SELECT id FROM nodes
        WHERE heat > 0.01 AND is_meta = 0 AND is_superseded = 0 AND archived = 0
        ORDER BY connectivity DESC
        LIMIT ?
      )
    `).run(ts, topN);
  })();

  if (result.changes > 0) {
    const keystoneIds = db.prepare(
      'SELECT id FROM nodes WHERE is_keystone = 1'
    ).all() as Array<{ id: string }>;
    logTimelineEvent(db, {
      type: 'think_emerge',
      subtype: 'keystone_identification',
      title: JSON.stringify({ key: 'keystones_identified', params: { count: result.changes } }),
      detail: { total_active: total, keystones_marked: result.changes, threshold_percentile: 0.05 },
      node_ids: keystoneIds.map(k => k.id),
    });
  }

  return result.changes;
}
