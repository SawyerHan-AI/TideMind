/**
 * reconsolidate.ts 单元测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Mocks ----
vi.mock('../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, param: string, fallback: number) => {
    const overrides: Record<string, number> = {
      reconsolidate_min_nodes: 3,
      reconsolidate_days_threshold: 7,
      deep_reconsolidate_max_per_recall: 3,
      perceptual_read_link_strength: 0.5,
      max_conflict_checks_per_recall: 2,
    };
    return overrides[param] ?? fallback;
  },
  getPrompt: () => '',
  getLLMOptions: () => ({}),
  renderUserPrompt: (_name: string, _vars: unknown, fallback: string) => fallback,
  loadStrategies: () => {},
  getStrategy: () => null,
}));

vi.mock('../../src/db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/connection.js')>();
  return { ...actual, isVecLoaded: vi.fn().mockReturnValue(true) };
});

vi.mock('../../src/llm/link-judge.js', () => ({
  inferLinkType: vi.fn().mockReturnValue({ type: 'supports', confidence: 0.7 }),
  refineLinkTypeAsync: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/graph/maturity.js', () => ({
  updateConnectivity: vi.fn(),
  computeMaturityScore: vi.fn().mockReturnValue(0.5),
  refreshMaturityScore: vi.fn(),
}));

vi.mock('../../src/llm/client.js', () => ({
  callLLM: vi.fn().mockResolvedValue('{"needs_update": false}'),
  LLMServiceError: class extends Error {},
}));

vi.mock('../../src/llm/route.js', () => ({
  resolveLLMRoute: () => ({ scopeId: 'fixture' }),
  assertRouteCallable: () => {},
}));

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    general: { data_dir: '/tmp/test-eb' },
    anthropic: { api_key: '' },
    vertex: { project_id: '', region: 'us-central1' },
    ollama: { url: 'http://localhost:11434' },
    gemini: { api_key: '' },
    llm: { provider: 'anthropic', standard_model: '', heavy_model: '' },
    embedding: { provider: 'vertex', model: 'gemini-embedding-001', dimensions: 3072 },
    search: { alpha: 0.3, beta: 0.5, gamma: 0.1, delta: 0.1 },
    gates: {},
    metabolism: {},
  }),
  getDataDir: () => '/tmp/test-eb',
  isLlmConfigured: vi.fn(() => false),
}));

vi.mock('../../src/llm/prompts.js', () => ({
  RECONSOLIDATE_SYSTEM: 'system prompt',
  reconsolidatePrompt: vi.fn().mockReturnValue('prompt'),
}));

vi.mock('../../src/llm/extract.js', () => ({
  evaluateContradiction: vi.fn().mockResolvedValue({ contradicts: false, explanation: '', resolution: '' }),
}));

vi.mock('../../src/metabolism/conflict-heuristics.js', () => ({
  detectConflictSignals: vi.fn().mockReturnValue([]),
}));

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode, seedLink } from '../helpers/test-db.js';
import { perceptualReadOnRecall, planReconsolidateItems, runReconsolidateFollowup } from '../../src/metabolism/reconsolidate.js';
import { enqueueRecallFollowup } from '../../src/db/recall-followups.js';
import { detectConflictSignals } from '../../src/metabolism/conflict-heuristics.js';
import { isVecLoaded } from '../../src/db/connection.js';
import { linkExists } from '../../src/db/links.js';
import { isLlmConfigured } from '../../src/config.js';
import { callLLM } from '../../src/llm/client.js';
import { getNode, updateNode } from '../../src/db/nodes.js';
import type { BrainNode } from '../../src/types.js';

let db: Database.Database;

beforeEach(() => {
  db = setupTestDb();
  vi.mocked(isVecLoaded).mockReturnValue(true);
});

// ===== 感知读 (shallow reconsolidate) =====

describe('perceptualReadOnRecall - shallow/perceptual read', () => {
  it('should not create links when nodes.length < minNodes (3)', () => {
    const nodes = [
      seedNode(db, { content: 'node 1' }),
      seedNode(db, { content: 'node 2' }),
    ];

    perceptualReadOnRecall(db, nodes);

    expect(linkExists(db, nodes[0].id, nodes[1].id)).toBe(false);
  });

  it('should create pending links between unlinked nodes when density < 0.3', () => {
    const nodes = [
      seedNode(db, { content: 'node A' }),
      seedNode(db, { content: 'node B' }),
      seedNode(db, { content: 'node C' }),
    ];

    perceptualReadOnRecall(db, nodes);

    // With 3 nodes and 0 existing links, density = 0 < 0.3
    // Should create pending links between pairs
    let linkCount = 0;
    if (linkExists(db, nodes[0].id, nodes[1].id)) linkCount++;
    if (linkExists(db, nodes[0].id, nodes[2].id)) linkCount++;
    if (linkExists(db, nodes[1].id, nodes[2].id)) linkCount++;
    expect(linkCount).toBeGreaterThan(0);
  });

  it('should cap pending links at MAX_PENDING_LINKS_PER_RECALL (5)', () => {
    // Create 6 nodes → 15 possible pairs, all should create pending links
    // But max 5 per recall
    const nodes: BrainNode[] = [];
    for (let i = 0; i < 6; i++) {
      nodes.push(seedNode(db, { content: `node ${i}` }));
    }

    perceptualReadOnRecall(db, nodes);

    // Count created links
    let linkCount = 0;
    for (let i = 0; i < nodes.length - 1; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        if (linkExists(db, nodes[i].id, nodes[j].id)) linkCount++;
      }
    }
    expect(linkCount).toBeLessThanOrEqual(5);
  });

  it('should skip link creation when density >= 0.3', () => {
    const nodes = [
      seedNode(db, { content: 'node A' }),
      seedNode(db, { content: 'node B' }),
      seedNode(db, { content: 'node C' }),
    ];

    // Create 1 link out of 3 possible → density = 1/3 ≈ 0.33 >= 0.3
    seedLink(db, nodes[0].id, nodes[1].id);

    // Track links before
    const hadAC = linkExists(db, nodes[0].id, nodes[2].id);
    const hadBC = linkExists(db, nodes[1].id, nodes[2].id);

    perceptualReadOnRecall(db, nodes);

    // Density is 0.33 >= 0.3, so no new pending links should be created
    expect(linkExists(db, nodes[0].id, nodes[2].id)).toBe(hadAC);
    expect(linkExists(db, nodes[1].id, nodes[2].id)).toBe(hadBC);
  });

  it('should skip meta+meta node pairs', () => {
    const metaA = seedNode(db, { type: 'meta', content: 'meta A' });
    const metaB = seedNode(db, { type: 'meta', content: 'meta B' });
    const fact = seedNode(db, { content: 'fact node' });

    perceptualReadOnRecall(db, [metaA, metaB, fact]);

    // meta+meta pair should be skipped
    expect(linkExists(db, metaA.id, metaB.id)).toBe(false);
    // meta+fact pair may be created
    // fact+meta pair may be created
  });

  it('should not create links when vec is not loaded', () => {
    vi.mocked(isVecLoaded).mockReturnValue(false);

    const nodes = [
      seedNode(db, { content: 'node A' }),
      seedNode(db, { content: 'node B' }),
      seedNode(db, { content: 'node C' }),
    ];

    perceptualReadOnRecall(db, nodes);

    expect(linkExists(db, nodes[0].id, nodes[1].id)).toBe(false);
  });

  it('should not create duplicate links (skips existing)', () => {
    const nodes = [
      seedNode(db, { content: 'node A' }),
      seedNode(db, { content: 'node B' }),
      seedNode(db, { content: 'node C' }),
    ];

    // Pre-create a link between A and B
    seedLink(db, nodes[0].id, nodes[1].id);

    perceptualReadOnRecall(db, nodes);

    // The existing A-B link should not cause errors
    // Check that the link count for A-B is still 1
    const links = db.prepare(
      'SELECT COUNT(*) as cnt FROM links WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)',
    ).get(nodes[0].id, nodes[1].id, nodes[1].id, nodes[0].id) as { cnt: number };
    expect(links.cnt).toBe(1);
  });
});

// ===== 深度读：由队列条目驱动 =====

function row(nodeIds: string[], handled: string[] = [], context: string | null = null) {
  return { id: 'row', kind: 'reconsolidate' as const, nodeIds, query: null, context, handled, attempts: 0, updated: '' };
}
const planItems = (...args: Parameters<typeof planReconsolidateItems>) => planReconsolidateItems(...args).items;
function ageNode(id: string, days = 10) {
  const past = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('UPDATE nodes SET created = ? WHERE id = ?').run(past, id);
}

describe('planReconsolidateItems - deep reconsolidate', () => {
  it('跨节点冲突首次明确失败时保留重试机会，成功后才创建一条 pending 关联', async () => {
    const a = seedNode(db, { refinement: 0.4 });
    const b = seedNode(db, { refinement: 0.4 });
    enqueueRecallFollowup(db, { kind: 'reconsolidate', nodeIds: [a.id, b.id] });
    vi.mocked(isLlmConfigured).mockReturnValue(true);
    vi.mocked(detectConflictSignals).mockReturnValue([
      { type: 'cross_node', nodeA: a.id, nodeB: b.id, confidence: 0.5, reason: 'fixture' },
    ]);
    try {
      vi.mocked(callLLM).mockClear().mockRejectedValueOnce(new Error('retryable'));
      await runReconsolidateFollowup(db);
      expect(db.prepare('SELECT status,handled_json FROM recall_followups').get()).toEqual({ status: 'pending', handled_json: '[]' });
      expect(linkExists(db, a.id, b.id)).toBe(false);
      db.prepare('UPDATE recall_followups SET not_before=NULL').run();
      await runReconsolidateFollowup(db);
      expect(callLLM).toHaveBeenCalledTimes(2);
      expect(getNode(db, a.id)?.last_reconsolidated).toBeTruthy();
      expect(db.prepare('SELECT status,strength FROM links').all()).toEqual([{ status: 'pending', strength: 0.5 }]);
      expect(db.prepare('SELECT * FROM recall_followups').all()).toEqual([]);
    } finally {
      vi.mocked(detectConflictSignals).mockReturnValue([]);
      vi.mocked(isLlmConfigured).mockReturnValue(false);
    }
  });

  it('对话期间用户创建的关系不被冲突推断替换或重复创建', async () => {
    const a = seedNode(db, { refinement: 0.4 });
    const b = seedNode(db, { refinement: 0.4 });
    vi.mocked(isLlmConfigured).mockReturnValue(true);
    vi.mocked(detectConflictSignals).mockReturnValueOnce([
      { type: 'cross_node', nodeA: a.id, nodeB: b.id, confidence: 0.5, reason: 'fixture' },
    ]);
    try {
      vi.mocked(callLLM).mockImplementationOnce(async () => {
        seedLink(db, b.id, a.id, { auto: false, status: 'confirmed' });
        return '{"conflict_detected":true,"conflict_with_index":1}';
      });
      await planItems(db, row([a.id, b.id]))[0].run();
      expect(db.prepare('SELECT from_id,status,auto FROM links').all()).toEqual([{ from_id: b.id, status: 'confirmed', auto: 0 }]);
    } finally {
      vi.mocked(isLlmConfigured).mockReturnValue(false);
    }
  });

  it('非模型降级也不应回写计划制定后已经归档的节点', async () => {
    const node = seedNode(db, { refinement: 0.4 });
    ageNode(node.id);
    const [item] = planItems(db, row([node.id]));
    updateNode(db, node.id, { archived: 1 });
    await item.run();
    expect(getNode(db, node.id)).toMatchObject({ refinement: 0.4, last_reconsolidated: null });
  });

  it.each(['context', 'booleans', 'independence'])('再巩固只依据仍然有效的输入和明确的更新指令 %s', async (reason) => {
    const target = seedNode(db, { content: '原文', refinement: 0.4, independence: 0.5 });
    const ref = seedNode(db, { content: '参考信息' });
    ageNode(target.id);
    vi.mocked(isLlmConfigured).mockReturnValue(true);
    try {
      vi.mocked(callLLM).mockImplementationOnce(async () => {
        expect(db.inTransaction).toBe(false);
        if (reason === 'independence') {
          updateNode(db, target.id, { independence: 0.8 });
          return '{"needs_update":false}';
        }
        if (reason === 'context') updateNode(db, ref.id, { content: '用户纠正' });
        const flag = reason === 'context' ? true : 'false';
        return JSON.stringify({ needs_update: flag, updated_content: '错误改写', conflict_detected: flag, conflict_with_index: 1 });
      });
      await planItems(db, row([target.id, ref.id]))[0].run();
      expect(getNode(db, target.id)).toMatchObject({
        content: '原文', version: 1, independence: reason === 'independence' ? 0.8 : 0.5,
      });
      expect(linkExists(db, target.id, ref.id)).toBe(false);
      expect(db.prepare('SELECT * FROM node_versions WHERE node_id=?').all(target.id)).toEqual([]);
    } finally {
      vi.mocked(isLlmConfigured).mockReturnValue(false);
    }
  });

  it('同一批前一项已修改上下文，下一项用最新内容判断并保留对话上下文序号偏移', async () => {
    const a = seedNode(db, { content: '原文 A', refinement: 0.4 });
    const b = seedNode(db, { content: '原文 B', refinement: 0.4 });
    ageNode(a.id); ageNode(b.id);
    vi.mocked(isLlmConfigured).mockReturnValue(true);
    try {
      vi.mocked(callLLM)
        .mockResolvedValueOnce('{"needs_update":true,"updated_content":"更新 A"}')
        .mockResolvedValueOnce('{"needs_update":true,"updated_content":"更新 B","conflict_detected":true,"conflict_with_index":2}');
      for (const item of planItems(db, row([a.id, b.id], [], '对话'))) await item.run();
      expect(getNode(db, a.id)).toMatchObject({ content: '更新 A', version: 2 });
      expect(getNode(db, b.id)).toMatchObject({ content: '更新 B', version: 2 });
      expect(linkExists(db, a.id, b.id)).toBe(true);
    } finally {
      vi.mocked(isLlmConfigured).mockReturnValue(false);
    }
  });

  it('plans a deep read for old version-1 nodes only', () => {
    const old = seedNode(db, { content: 'old node' });
    const revised = seedNode(db, { content: 'revised node' });
    const fresh = seedNode(db, { content: 'fresh node' });
    ageNode(old.id); ageNode(revised.id);
    db.prepare('UPDATE nodes SET version = 2 WHERE id = ?').run(revised.id);
    const items = planItems(db, row([old.id, revised.id, fresh.id]));
    expect(items.map(i => i.key)).toEqual([`deep:${old.id}`]);
  });

  it('respects the per-row deep limit across runs and never repeats a handled item', () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) { const n = seedNode(db, { content: `old node ${i}` }); ageNode(n.id); ids.push(n.id); }
    expect(planItems(db, row(ids))).toHaveLength(3);
    const second = planItems(db, row(ids, [`deep:${ids[0]}`, `deep:${ids[1]}`]));
    expect(second.map(i => i.key)).toEqual([`deep:${ids[2]}`]);
    expect(planItems(db, row(ids, ids.slice(0, 3).map(id => `deep:${id}`)))).toHaveLength(0);
  });

  it('skips archived or missing nodes', () => {
    const node = seedNode(db, { content: 'archived' });
    ageNode(node.id);
    db.prepare('UPDATE nodes SET archived = 1 WHERE id = ?').run(node.id);
    expect(planItems(db, row([node.id, 'missing']))).toHaveLength(0);
  });

  it('plans conflict-driven deep reads within their own budget', () => {
    const a = seedNode(db, { content: 'a' });
    const b = seedNode(db, { content: 'b' });
    vi.mocked(detectConflictSignals).mockReturnValueOnce([
      { type: 'context_mismatch', nodeA: a.id, confidence: 0.8 },
      { type: 'context_mismatch', nodeA: b.id, confidence: 0.8 },
      { type: 'context_mismatch', nodeA: a.id, confidence: 0.9 },
    ] as any);
    const items = planItems(db, row([a.id, b.id], [], 'ctx'));
    expect(items.map(i => i.key)).toEqual([`conflict:${a.id}`, `conflict:${b.id}`]);
  });

  it('without an LLM the queued deep read applies the non-model fallback and is removed', async () => {
    const node = seedNode(db, { content: 'fallback', refinement: 0.5 });
    ageNode(node.id);
    enqueueRecallFollowup(db, { kind: 'reconsolidate', nodeIds: [node.id] });
    await runReconsolidateFollowup(db);
    const after = db.prepare('SELECT refinement, last_reconsolidated FROM nodes WHERE id = ?').get(node.id) as any;
    expect(after.refinement).toBeCloseTo(0.6, 5);
    expect(after.last_reconsolidated).toBeTruthy();
    expect(db.prepare('SELECT count(*) AS n FROM recall_followups').get()).toEqual({ n: 0 });
  });
});

// ===== quality gate for perceptual read =====

describe('perceptualReadOnRecall - search score quality gate', () => {
  it('should skip perceptual read when avgSearchScore is below 0.3', () => {
    const nodes = [
      seedNode(db, { content: 'node A' }),
      seedNode(db, { content: 'node B' }),
      seedNode(db, { content: 'node C' }),
    ];

    // Pass very low search score
    perceptualReadOnRecall(db, nodes, 0.1);

    // With avgSearchScore=0.1 < 0.3, perceptual read should be skipped
    expect(linkExists(db, nodes[0].id, nodes[1].id)).toBe(false);
    expect(linkExists(db, nodes[0].id, nodes[2].id)).toBe(false);
    expect(linkExists(db, nodes[1].id, nodes[2].id)).toBe(false);
  });

  it('should allow perceptual read when avgSearchScore is undefined', () => {
    const nodes = [
      seedNode(db, { content: 'node X' }),
      seedNode(db, { content: 'node Y' }),
      seedNode(db, { content: 'node Z' }),
    ];

    // No avgSearchScore → passQualityGate = true
    perceptualReadOnRecall(db, nodes);

    // Should create some pending links (density = 0)
    let linkCount = 0;
    if (linkExists(db, nodes[0].id, nodes[1].id)) linkCount++;
    if (linkExists(db, nodes[0].id, nodes[2].id)) linkCount++;
    if (linkExists(db, nodes[1].id, nodes[2].id)) linkCount++;
    expect(linkCount).toBeGreaterThan(0);
  });
});

it('迟到的深度再巩固不得覆盖用户纠正或加热归档记录', async () => {
  const node = seedNode(db, { content: 'before', refinement: 0.4 });
  ageNode(node.id);
  vi.mocked(isLlmConfigured).mockReturnValue(true);
  try {
    vi.mocked(callLLM).mockImplementationOnce(async () => {
      expect(db.inTransaction).toBe(false);
      updateNode(db, node.id, { content: 'user edit' });
      return JSON.stringify({ needs_update: true, updated_content: 'stale' });
    });
    await planItems(db, row([node.id]))[0].run();
    expect(callLLM).toHaveBeenCalled();
    expect(getNode(db, node.id)).toMatchObject({ content: 'user edit', version: 2, refinement: 0.4, last_reconsolidated: null });
  } finally {
    vi.mocked(isLlmConfigured).mockReturnValue(false);
  }
});
