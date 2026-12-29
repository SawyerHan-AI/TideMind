import type Database from 'better-sqlite3';
import type { GateStatus } from '../types.js';
import { getNodeCount, parseTags } from './nodes.js';
import { getLinkCount } from './links.js';
import { getRecallCount } from './log.js';
import { getConfig } from '../config.js';
import { getParam } from '../strategy/loader.js';

let gateCache = new WeakMap<Database.Database, { value: GateStatus; time: number }>();
const CACHE_TTL_MS = 60_000; // 60 秒缓存

/**
 * 读取门控阈值：策略文件参数优先，config.toml 作为 fallback。
 */
function getGateThreshold(strategyName: string, paramName: string, configFallback: number): number {
  return getParam(strategyName, paramName, configFallback);
}

export function getGateStatus(db: Database.Database): GateStatus {
  const cached = gateCache.get(db);
  if (cached && Date.now() - cached.time < CACHE_TTL_MS) return cached.value;

  const config = getConfig();
  const nodeCount = getNodeCount(db, false);
  const linkCount = getLinkCount(db);
  const recallCount = getRecallCount(db);

  const gates: GateStatus = {
    node_count: nodeCount,
    link_count: linkCount,
    recall_count: recallCount,
    features: {
      basic_digest: true,
      bm25_search: true,
      vector_search: nodeCount >= getGateThreshold('recall-search', 'gate_min_nodes', config.gates.vector_search),
      graph_expansion: nodeCount >= getGateThreshold('recall-search', 'gate_expansion_min_nodes', config.gates.graph_expansion)
        && linkCount >= getGateThreshold('recall-search', 'gate_expansion_min_links', config.gates.graph_expansion_links),
      crystal_generation: nodeCount >= getGateThreshold('crystal-emerge', 'gate_min_nodes', config.gates.crystal_generation),
      divergent_scan: nodeCount >= getGateThreshold('scan-divergent', 'gate_min_nodes', config.gates.divergent_scan),
    },
  };
  gateCache.set(db, { value: gates, time: Date.now() });
  return gates;
}

export function invalidateGateCache(): void {
  gateCache = new WeakMap();
  vocabCache = new WeakMap();
}

// ============================================================
// 图谱词汇表 — 为 LLM 调用提供一致性上下文
// ============================================================

export interface GraphVocabulary {
  /** 核心标签（is_tag=1 的活跃节点） */
  coreTags: string[];
  /** 高频标签（top 50，按频率降序） */
  tags: string[];
  /** 已有结晶摘要（top 10） */
  crystalSummaries: string[];
}

let vocabCache = new WeakMap<Database.Database, { value: GraphVocabulary; time: number }>();
const VOCAB_CACHE_TTL_MS = 120_000; // 2 分钟缓存

export function getGraphVocabulary(db: Database.Database): GraphVocabulary {
  const cached = vocabCache.get(db);
  if (cached && Date.now() - cached.time < VOCAB_CACHE_TTL_MS) return cached.value;

  // 核心标签（is_tag=1 的活跃节点）
  const coreTags = db.prepare(`
    SELECT content FROM nodes INDEXED BY idx_nodes_is_tag WHERE is_tag = 1 AND heat > 0.01 AND is_superseded = 0 AND archived = 0 ORDER BY heat DESC
  `).pluck().all() as string[];

  // 单列直接读取字符串，保留原查询的遍历顺序，供同频标签稳定排序。
  const tagRows = db.prepare(`
    SELECT tags FROM nodes WHERE tags IS NOT NULL AND heat > 0.01 AND is_superseded = 0 AND archived = 0
  `).pluck().all() as string[];
  const tagCounter = new Map<string, number>();
  for (const raw of tagRows) {
    for (const tag of parseTags(raw)) {
      tagCounter.set(tag, (tagCounter.get(tag) ?? 0) + 1);
    }
  }
  const tags = [...tagCounter.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 50)
    .map(([tag]) => tag);

  // 已有结晶摘要
  const crystalSummaries = (db.prepare(`
    SELECT content FROM nodes INDEXED BY idx_nodes_is_crystal WHERE is_crystal = 1 AND heat > 0.01 AND is_superseded = 0 AND archived = 0 ORDER BY heat DESC LIMIT 10
  `).pluck().all() as string[]).map(content => content.slice(0, 120));

  const vocabulary = { coreTags, tags, crystalSummaries };
  vocabCache.set(db, { value: vocabulary, time: Date.now() });
  return vocabulary;
}
