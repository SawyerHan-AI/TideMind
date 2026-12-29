import type Database from 'better-sqlite3';
import type { BrainLink } from '../types.js';
import { searchVectors } from '../db/vectors.js';
import { getNodesByIds } from '../db/nodes.js';
import { createLink, linkExists } from '../db/links.js';
import { updateConnectivity } from './maturity.js';
import { getParam } from '../strategy/loader.js';
import { inferLinkType } from '../llm/link-judge.js';
import { l2DistanceToSimilarity } from '../utils/similarity.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('landing');
const ACTUALITY_ADJUSTMENT = 0.05;

export interface LandingResult {
  action: 'new' | 'merge';
  mergeTarget?: string;
  confirmedLinks: BrainLink[];
  pendingLinks: BrainLink[];
}

/**
 * 着陆连接算法
 *
 * 新节点进入图时，自动找到最近邻并建立连接
 */
export function findLandingConnections(
  db: Database.Database,
  nodeId: string,
  embedding: Float32Array,
  options: {
    dedupThreshold?: number;
    landingThreshold?: number;
    pendingThreshold?: number;
    topK?: number;
    /**
     * 跳过去重合并分支（仅建立连接，不执行 merge）。
     *
     * 适用于"调用方已持有外部身份"的场景：logseq/obsidian 等外部笔记
     * 同步路径下，节点身份由 file+segment hash / block UUID 决定，
     * 编辑历史由 supersede 链表达——不需要也不应该用向量相似度猜归属。
     *
     * 为 true 时，即使最近邻相似度 ≥ dedupThreshold，也返回 action='new'
     * 并继续走链接建立流程。
     */
    skipDedupMerge?: boolean;
  } = {},
): LandingResult {
  const {
    dedupThreshold = getParam('metabolism-params', 'dedup_threshold', 0.92),
    landingThreshold = getParam('metabolism-params', 'landing_link_threshold', 0.80),
    pendingThreshold = getParam('metabolism-params', 'pending_link_threshold', 0.60),
    topK = getParam('metabolism-params', 'landing_link_top_k', 2),
    skipDedupMerge = false,
  } = options;

  const result: LandingResult = {
    action: 'new',
    confirmedLinks: [],
    pendingLinks: [],
  };

  if (!embedding || embedding.length === 0) {
    log.warn(`节点 ${nodeId} 无 embedding，跳过 landing connections`);
    return result;
  }

  // 向量搜索 top-10 最近邻
  const neighbors = searchVectors(db, embedding, 10);

  // 即使放宽阈值也无法命中的候选不必读正文或获取写锁。自定义去重门槛可以更低。
  const minimum = Math.min(skipDedupMerge ? Infinity : dedupThreshold, pendingThreshold - ACTUALITY_ADJUSTMENT);
  const candidates = neighbors
    .filter(n => n.id !== nodeId)
    .map(n => ({
      id: n.id,
      similarity: l2DistanceToSimilarity(n.distance),
    }))
    .filter(c => c.similarity >= minimum)
    .sort((a, b) => b.similarity - a.similarity);

  if (candidates.length === 0) return result;

  // 搜索结束后再获取写锁。重查两端可见性，建链与连通度一起提交，失败可完整重试。
  return db.transaction(() => {
    const nodes = getNodesByIds(db, [nodeId, ...candidates.map(c => c.id)]);
    const activeNode = (id: string) => {
      const node = nodes.get(id);
      return node && node.archived === 0 && node.is_superseded === 0 && node.heat > 0.01 ? node : undefined;
    };
    const sourceNode = activeNode(nodeId);
    if (!sourceNode) return result;

    // 低确定性放宽候选门槛，但即使位于 topK 也只能待评估，不能绕过后续判断。
    const lowActuality = sourceNode.actuality < 0.3;
    const adjustment = sourceNode.actuality > 0.8 ? ACTUALITY_ADJUSTMENT : lowActuality ? -ACTUALITY_ADJUSTMENT : 0;
    let landingCount = 0;
    let pendingCount = 0;
    for (const c of candidates) {
      const targetNode = activeNode(c.id);
      if (!targetNode) continue;
      if (!skipDedupMerge && c.similarity >= dedupThreshold) {
        result.action = 'merge';
        result.mergeTarget = c.id;
        return result;
      }
      if (c.similarity < pendingThreshold + adjustment) break;
      const inTopK = c.similarity >= landingThreshold + adjustment && landingCount < topK;
      if (!inTopK && pendingCount >= topK * 3) break;
      if (linkExists(db, nodeId, c.id)) continue;

      const confirmed = inTopK && !lowActuality;
      const label = confirmed ? '着陆连接' : inTopK ? '低确定性待评估' : '待确认连接';
      const link = createLink(db, {
        from_id: nodeId,
        to_id: c.id,
        relation: [inferLinkType(sourceNode, targetNode)],
        strength: c.similarity,
        note: `${label} (similarity=${c.similarity.toFixed(3)})`,
        auto: true,
        status: confirmed ? 'confirmed' : 'pending',
      });
      if (!link) continue;

      // 降级为 pending 的边仍占用 topK 预算，但不能计入已确认边的连通度。
      if (inTopK) landingCount++;
      else pendingCount++;
      if (confirmed) result.confirmedLinks.push(link);
      else result.pendingLinks.push(link);
    }

    if (result.confirmedLinks.length > 0) {
      updateConnectivity(db, nodeId);
      for (const link of result.confirmedLinks) updateConnectivity(db, link.to_id);
    }

    log.debug(`node=${nodeId} action=${result.action} confirmed=${result.confirmedLinks.length} pending=${result.pendingLinks.length}`);
    return result;
  }).immediate();
}
