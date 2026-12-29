/**
 * divergent.ts 单元测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Mocks ----
vi.mock('../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, param: string, fallback: number) => {
    const overrides: Record<string, number> = {
      min_heat_threshold: 0.1,
      max_active_nodes: 100,
      max_candidate_pairs: 10,
      min_shared_neighbors: 2,
      hub_min_links: 5,
      hub_min_diversity: 3,
      hub_min_indegree: 3,
    };
    return overrides[param] ?? fallback;
  },
  getPrompt: () => '',
  loadStrategies: () => {},
  getStrategy: () => null,
}));

vi.mock('../../src/db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/connection.js')>();
  return { ...actual, isVecLoaded: () => false };
});

vi.mock('../../src/llm/extract.js', () => ({
  generateBridgeInsight: vi.fn(),
  evaluateDivergentConnection: vi.fn().mockResolvedValue({
    has_connection: true,
    insight: 'test insight',
    confidence: 0.7,
    relation_type: 'analogous',
  }),
  generateCrystal: vi.fn().mockResolvedValue(null),
  enrichCrystalContent: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../src/llm/link-judge.js', () => ({
  inferLinkType: vi.fn().mockReturnValue({ type: 'supports', confidence: 0.7 }),
  refineLinkTypeAsync: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/graph/maturity.js', () => ({
  isTaggedLink: () => false,
  updateConnectivity: vi.fn(),
  computeMaturityScore: vi.fn().mockReturnValue(0.5),
  refreshMaturityScore: vi.fn(),
}));

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    general: { data_dir: '/tmp/test-eb' },
    anthropic: { api_key: 'test-key' },
    vertex: { project_id: '', region: 'us-central1' },
    ollama: { url: 'http://localhost:11434' },
    gemini: { api_key: '' },
    llm: { provider: 'anthropic', standard_model: '', heavy_model: '' },
    embedding: { provider: 'vertex', model: 'gemini-embedding-001', dimensions: 3072 },
    search: { alpha: 0.3, beta: 0.5, gamma: 0.1, delta: 0.1 },
    gates: {
      vector_search: 50,
      graph_expansion: 100,
      graph_expansion_links: 50,
      crystal_generation: 200,
      divergent_scan: 500,
      learning_2_min_nodes: 500,
      learning_2_min_recall_ops: 200,
    },
    metabolism: { daily_check_hours: 24, weekly_check_days: 7 },
  }),
  getDataDir: () => '/tmp/test-eb',
  isLlmConfigured: () => true,
}));

vi.mock('../../src/db/stats.js', () => ({
  getGateStatus: vi.fn().mockReturnValue({
    node_count: 600,
    link_count: 100,
    recall_count: 50,
    features: {
      basic_digest: true,
      bm25_search: true,
      vector_search: true,
      graph_expansion: true,
      crystal_generation: true,
      divergent_scan: true,
    },
  }),
  invalidateGateCache: vi.fn(),
  getGraphVocabulary: vi.fn().mockReturnValue({ coreTags: [], tags: [], crystalSummaries: [] }),
}));

vi.mock('../../src/db/log.js', () => ({
  logStrategyFeedback: vi.fn(),
  logTimelineEvent: vi.fn(),
  getRecallCount: vi.fn().mockReturnValue(50),
}));

const writeMirror = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      mkdirSync: vi.fn(),
      promises: { ...actual.promises, writeFile: writeMirror },
    },
  };
});

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode, seedLink } from '../helpers/test-db.js';
import {
  runDivergentScan,
  runCrystalEmergence,
  runKeystoneIdentification,
} from '../../src/metabolism/divergent.js';
import { getGateStatus } from '../../src/db/stats.js';
import { generateBridgeInsight, generateCrystal, enrichCrystalContent } from '../../src/llm/extract.js';
import { updateNode, getNode } from '../../src/db/nodes.js';
import type { BrainNode } from '../../src/types.js';

let db: Database.Database;

beforeEach(() => {
  vi.clearAllMocks();
  db = setupTestDb();
  vi.mocked(generateBridgeInsight).mockResolvedValue({ has_insight: true, content: '桥接', confidence: 0.9 });
  vi.mocked(generateCrystal).mockResolvedValue(null);
});

// ===== runKeystoneIdentification =====

describe('runKeystoneIdentification', () => {
  it('should return 0 when fewer than 20 active nodes', () => {
    for (let i = 0; i < 10; i++) {
      seedNode(db, { content: `node ${i}` });
    }
    const result = runKeystoneIdentification(db);
    expect(result).toBe(0);
  });

  it('should mark top 5% of nodes as keystone when >= 20 nodes', () => {
    const nodes = [];
    for (let i = 0; i < 25; i++) {
      nodes.push(seedNode(db, { content: `node ${i}` }));
    }
    // Set varying connectivity
    for (let i = 0; i < 25; i++) {
      db.prepare('UPDATE nodes SET connectivity = ? WHERE id = ?').run(i * 0.04, nodes[i].id);
    }

    const result = runKeystoneIdentification(db);
    // top 5% of 25 = ceil(1.25) = 2
    expect(result).toBe(2);

    // Verify the highest connectivity nodes are marked
    const keystones = db.prepare('SELECT id FROM nodes WHERE is_keystone = 1').all() as Array<{ id: string }>;
    expect(keystones).toHaveLength(2);
  });

  it('should clear old keystone marks before re-marking', () => {
    const nodes = [];
    for (let i = 0; i < 25; i++) {
      nodes.push(seedNode(db, { content: `node ${i}` }));
    }

    // Manually mark a node as keystone
    db.prepare('UPDATE nodes SET is_keystone = 1 WHERE id = ?').run(nodes[0].id);

    // Set lowest connectivity for node 0
    db.prepare('UPDATE nodes SET connectivity = 0 WHERE id = ?').run(nodes[0].id);
    for (let i = 1; i < 25; i++) {
      db.prepare('UPDATE nodes SET connectivity = ? WHERE id = ?').run(i * 0.04, nodes[i].id);
    }

    runKeystoneIdentification(db);

    // Node 0 should no longer be keystone (lowest connectivity)
    const node0 = db.prepare('SELECT is_keystone FROM nodes WHERE id = ?').get(nodes[0].id) as { is_keystone: number };
    expect(node0.is_keystone).toBe(0);
  });

  // 守护：keystone 标记变更会影响 UI（"关键种"标签）+ recall 排序，
  // 必须 bump updated 让 cloud reconcile 同步、UI watcher 感知。
  it('should bump updated on nodes whose is_keystone state changes', async () => {
    const nodes = [];
    for (let i = 0; i < 25; i++) {
      nodes.push(seedNode(db, { content: `node ${i}` }));
    }
    // 让 nodes[0] 已经是 keystone（会被 step1 清掉），nodes[24] 即将成为 keystone
    db.prepare('UPDATE nodes SET is_keystone = 1, updated = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', nodes[0].id);
    db.prepare('UPDATE nodes SET updated = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', nodes[24].id);
    for (let i = 0; i < 25; i++) {
      db.prepare('UPDATE nodes SET connectivity = ? WHERE id = ?').run(i * 0.04, nodes[i].id);
    }

    runKeystoneIdentification(db);

    const cleared = db.prepare('SELECT updated FROM nodes WHERE id = ?').get(nodes[0].id) as { updated: string };
    const promoted = db.prepare('SELECT updated FROM nodes WHERE id = ?').get(nodes[24].id) as { updated: string };
    expect(cleared.updated > '2020-01-01T00:00:00.000Z').toBe(true);
    expect(promoted.updated > '2020-01-01T00:00:00.000Z').toBe(true);
  });
});


// ===== runDivergentScan =====

describe('runDivergentScan', () => {
  function seedBridge() {
    const a = seedNode(db, { content: '节点 A' });
    const b = seedNode(db, { content: '节点 B' });
    for (let i = 0; i < 8; i++) seedNode(db);
    const shared = [seedNode(db, { heat: 0.05 }), seedNode(db, { heat: 0.05 })];
    for (const n of shared) {
      seedLink(db, a.id, n.id);
      seedLink(db, b.id, n.id);
    }
    return { a, b, shared };
  }

  it('归档的共享邻居不能进入模型或成为桥接依据', async () => {
    const { shared } = seedBridge();
    updateNode(db, shared[0].id, { archived: 1 });
    expect(await runDivergentScan(db)).toEqual([]);
    expect(generateBridgeInsight).not.toHaveBeenCalled();
  });

  it('失效的共享邻居不能在排序时挤掉有效候选', async () => {
    const { shared } = seedBridge();
    updateNode(db, shared[0].id, { archived: 1 });
    const c = seedNode(db, { content: '节点 C' });
    const d = seedNode(db, { content: '节点 D' });
    for (let i = 0; i < 2; i++) {
      const neighbor = seedNode(db, { heat: 0.05 });
      seedLink(db, c.id, neighbor.id);
      seedLink(db, d.id, neighbor.id);
    }
    seedLink(db, c.id, seedNode(db, { heat: 0.05 }).id);
    const result = await runDivergentScan(db, { maxPairs: 1 });
    expect(result).toHaveLength(1);
    expect(new Set([result[0].nodeA, result[0].nodeB])).toEqual(new Set([c.id, d.id]));
  });

  it.each(['endpoint', 'context', 'edge'])('等待期间桥接依据变化，不写入结晶和镜像 %s', async change => {
    const { a, b, shared } = seedBridge();
    vi.mocked(generateBridgeInsight).mockImplementationOnce(async () => {
      expect(db.inTransaction).toBe(false);
      if (change === 'endpoint') updateNode(db, a.id, { archived: 1 });
      if (change === 'context') updateNode(db, shared[0].id, { content: '修改后的上下文' });
      if (change === 'edge') seedLink(db, a.id, b.id, { status: 'rejected_by_user' });
      return { has_insight: true, content: '旧结论', confidence: 0.8 };
    });
    expect(await runDivergentScan(db)).toEqual([]);
    expect(generateBridgeInsight).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT id FROM nodes WHERE is_crystal = 1').all()).toEqual([]);
    expect(writeMirror).not.toHaveBeenCalled();
  });

  it('并发桥接只生成一份洞察、两条 pending 关联和一份镜像', async () => {
    seedBridge();
    const results = await Promise.all([runDivergentScan(db), runDivergentScan(db)]);
    expect(results.flat()).toHaveLength(1);
    expect(db.prepare("SELECT id FROM links WHERE status='pending'").all()).toHaveLength(2);
    expect(writeMirror).toHaveBeenCalledOnce();
  });

  it('should return empty when divergent_scan gate is disabled', async () => {
    vi.mocked(getGateStatus).mockReturnValueOnce({
      node_count: 10,
      link_count: 0,
      recall_count: 0,
      features: {
        basic_digest: true,
        bm25_search: true,
        vector_search: false,
        graph_expansion: false,
        crystal_generation: false,
        divergent_scan: false,
      },
    });

    const result = await runDivergentScan(db);
    expect(result).toEqual([]);
  });

  it('should return empty when fewer than 10 active nodes', async () => {
    for (let i = 0; i < 5; i++) {
      seedNode(db, { content: `node ${i}` });
    }

    const result = await runDivergentScan(db);
    expect(result).toEqual([]);
  });
});

// ===== runCrystalEmergence =====

describe('runCrystalEmergence', () => {
  /**
   * 构造一个满足 Path A 条件的枢纽:
   * link_count >= 5(confirmed)、link_diversity >= 3、in_degree >= 3、
   * isSpecific(independence >= 0.4 / content >= 30 字 / refinement >= 0.2)
   */
  function seedHub(): BrainNode {
    const hub = seedNode(db, {
      content: '这是一个内容足够长的枢纽节点,描述了某个核心概念及其多个关联侧面。',
      independence: 0.8,
      refinement: 0.8,
      heat: 1.0,
    });
    const neighbors = Array.from({ length: 5 }, (_, i) =>
      seedNode(db, { content: `neighbor ${i}`, heat: 1.0 }));
    // 3 条入边(3 种 relation type → diversity 3)+ 2 条出边 → link_count 5
    seedLink(db, neighbors[0].id, hub.id, { relation: [{ type: 'supports', confidence: 0.7 }] });
    seedLink(db, neighbors[1].id, hub.id, { relation: [{ type: 'contradicts', confidence: 0.7 }] });
    seedLink(db, neighbors[2].id, hub.id, { relation: [{ type: 'analogous', confidence: 0.7 }] });
    seedLink(db, hub.id, neighbors[3].id, { relation: [{ type: 'supports', confidence: 0.7 }] });
    seedLink(db, hub.id, neighbors[4].id, { relation: [{ type: 'supports', confidence: 0.7 }] });
    return hub;
  }

  it.each(['hub', 'neighbor', 'link'])('枢纽结晶写回时核对全部证据 %s', async change => {
    const hub = seedHub();
    const edge = db.prepare('SELECT id, from_id FROM links WHERE to_id = ? LIMIT 1').get(hub.id) as { id: string; from_id: string };
    vi.mocked(generateCrystal).mockImplementationOnce(async () => {
      if (change === 'hub') updateNode(db, hub.id, { content: '人工修改' });
      if (change === 'neighbor') updateNode(db, edge.from_id, { archived: 1 });
      if (change === 'link') db.prepare("UPDATE links SET status='rejected_by_user' WHERE id=?").run(edge.id);
      return { content: '旧结果', tags: [], confidence: 0.8 };
    });
    expect(await runCrystalEmergence(db)).toEqual([]);
    expect(generateCrystal).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT id FROM nodes WHERE is_crystal=1').all()).toEqual([]);
    expect(writeMirror).not.toHaveBeenCalled();
  });

  it('证据边写入失败，结晶节点随事务回滚且不写镜像', async () => {
    seedHub();
    db.exec("CREATE TRIGGER fail_link BEFORE INSERT ON links BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    vi.mocked(generateCrystal).mockResolvedValueOnce({ content: '结果', tags: [], confidence: 0.8 });
    expect(await runCrystalEmergence(db)).toEqual([]);
    expect(db.prepare('SELECT id FROM nodes WHERE is_crystal=1').all()).toEqual([]);
    expect(writeMirror).not.toHaveBeenCalled();
  });

  it.each([true, false])('聚类合成并发时只接受仍有效的一份结果，输入被撤回=%s', async invalid => {
    const hubs = [seedHub(), seedHub(), seedHub()];
    for (const hub of hubs) updateNode(db, hub.id, { refinement: 0.1 });
    vi.mocked(generateCrystal).mockImplementation(async () => {
      if (invalid) updateNode(db, hubs[1].id, { archived: 1 });
      return { content: '聚类合成', tags: [], confidence: 0.8 };
    });
    const results = await Promise.all([runCrystalEmergence(db), runCrystalEmergence(db)]);
    expect(generateCrystal).toHaveBeenCalled();
    expect(results.flat()).toHaveLength(invalid ? 0 : 1);
    expect(writeMirror).toHaveBeenCalledTimes(invalid ? 0 : 1);
    expect(db.prepare("SELECT id FROM links WHERE relation LIKE '%summarizes%'").all()).toHaveLength(invalid ? 0 : 3);
  });

  it('置信度低于 min_confidence 时不落库', async () => {
    seedHub();
    vi.mocked(generateCrystal).mockResolvedValue({
      content: '低置信度结晶', tags: ['t'], confidence: 0.1,
    });

    const promoted = await runCrystalEmergence(db);
    expect(promoted).toHaveLength(0);
    const crystals = db.prepare('SELECT COUNT(*) as cnt FROM nodes WHERE is_crystal = 1').get() as { cnt: number };
    expect(crystals.cnt).toBe(0);

    vi.mocked(generateCrystal).mockResolvedValue(null);
  });

  // 回归:枢纽永远 is_crystal=0 且 confirmed 链接只增不减,没有 dedup 时
  // 同一枢纽每个周期都重新入选,无限堆积近似重复 crystal。
  it('近期已有 crystal 总结过的枢纽不再重复生成', async () => {
    const hub = seedHub();
    vi.mocked(generateCrystal).mockResolvedValue({
      content: '这是一条有效的结晶洞察', tags: ['洞察'], confidence: 0.8,
    });

    const first = await runCrystalEmergence(db);
    expect(first.length).toBeGreaterThan(0);

    // 第二次运行:hub 已有近期 summarizes crystal → 跳过,不再调 LLM
    vi.mocked(generateCrystal).mockClear();
    const second = await runCrystalEmergence(db);
    expect(second).toHaveLength(0);
    expect(generateCrystal).not.toHaveBeenCalled();

    // crystal 总量仍是 1
    const crystals = db.prepare('SELECT COUNT(*) as cnt FROM nodes WHERE is_crystal = 1').get() as { cnt: number };
    expect(crystals.cnt).toBe(1);
    // dedup 签名:crystal → hub 的 summarizes 链接存在
    const link = db.prepare(
      "SELECT 1 FROM links l, json_each(l.relation) j WHERE l.to_id = ? AND json_extract(j.value, '$.type') = 'summarizes' LIMIT 1",
    ).get(hub.id);
    expect(link).toBeTruthy();

    vi.mocked(generateCrystal).mockResolvedValue(null);
  });
});

// needsWeeklyMaintenance 已于 2026-04-21 删除 (见 src/metabolism/divergent.ts 注释),
// 调度统一由 scheduler.ts::tryClaimTask 接管,按任务级 last_task_{id} 粒度判定。

it('结晶证据刷新不覆盖等待模型期间的纠正，不写虚假的版本历史', async () => {
  const crystal = seedNode(db, { type: 'crystal', content: 'before' });
  const source = seedNode(db, { content: 'changed source' });
  db.prepare("UPDATE nodes SET created='2026-01-01T00:00:00Z' WHERE id=?").run(crystal.id);
  db.prepare("UPDATE nodes SET last_reconsolidated='2026-03-01T00:00:00Z' WHERE id=?").run(source.id);
  seedLink(db, crystal.id, source.id, { relation: [{ type: 'summarizes', confidence: 1 }] });
  vi.mocked(enrichCrystalContent).mockImplementationOnce(async () => {
    expect(db.inTransaction).toBe(false);
    updateNode(db, crystal.id, { content: 'manual correction' }, 'correction');
    return 'stale';
  });
  expect(await runCrystalEmergence(db)).toEqual([]);
  expect(getNode(db, crystal.id)).toMatchObject({ content: 'manual correction', version: 2 });
  expect(db.prepare('SELECT content,change_reason FROM node_versions WHERE node_id=?').all(crystal.id))
    .toEqual([{ content: 'before', change_reason: 'correction' }]);
});

it.each(['edit', 'remove', 'reject', 'demote'])('结晶刷新等待期间证据改变，不写入过时版本 %s', async change => {
  const crystal = seedNode(db, { type: 'crystal', content: '旧结晶' });
  const source = seedNode(db, { content: '支撑事实' });
  db.prepare("UPDATE nodes SET created='2026-01-01T00:00:00Z' WHERE id=?").run(crystal.id);
  db.prepare("UPDATE nodes SET last_reconsolidated='2026-03-01T00:00:00Z' WHERE id=?").run(source.id);
  const edge = seedLink(db, crystal.id, source.id, { relation: [{ type: 'summarizes', confidence: 1 }] })!;
  vi.mocked(enrichCrystalContent).mockImplementationOnce(async () => {
    if (change === 'edit') updateNode(db, source.id, { content: '修改支撑事实' });
    if (change === 'remove') updateNode(db, source.id, { archived: 1 });
    if (change === 'reject') db.prepare("UPDATE links SET status='rejected_by_user' WHERE id=?").run(edge.id);
    if (change === 'demote') updateNode(db, crystal.id, { is_crystal: 0 });
    return '过时内容';
  });
  expect(await runCrystalEmergence(db)).toEqual([]);
  expect(enrichCrystalContent).toHaveBeenCalledOnce();
  expect(getNode(db, crystal.id)).toMatchObject({ content: '旧结晶', version: 1 });
});

it('人工修改支撑事实产生的版本历史可触发刷新，单纯加热和无变化的下一轮不重复刷新', async () => {
  const crystal = seedNode(db, { type: 'crystal', content: '原结晶' });
  const source = seedNode(db, { content: '原事实' });
  db.prepare("UPDATE nodes SET created='2026-01-01T00:00:00Z' WHERE id=?").run(crystal.id);
  seedLink(db, crystal.id, source.id, { relation: [{ type: 'summarizes', confidence: 1 }] });
  updateNode(db, source.id, { heat: 0.8 });
  expect(await runCrystalEmergence(db)).toEqual([]);
  updateNode(db, source.id, { content: '修订事实' });
  vi.mocked(enrichCrystalContent).mockResolvedValueOnce('新结晶');
  expect(await runCrystalEmergence(db)).toEqual([crystal.id]);
  expect(await runCrystalEmergence(db)).toEqual([]);
  expect(enrichCrystalContent).toHaveBeenCalledExactlyOnceWith('原结晶', ['修订事实']);
});
