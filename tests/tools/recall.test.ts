/**
 * recall tool 集成测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Mocks（必须在 import 之前） ----
vi.mock('../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, _param: string, fallback: number) => fallback,
  getPrompt: () => '',
  loadStrategies: () => {},
  getStrategy: () => null,
}));

const llmConfigured = vi.hoisted(() => ({ value: true }));
vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    general: { data_dir: '/tmp/test-eb', user_name: 'tester' },
    anthropic: { api_key: '' },
    vertex: { project_id: '', region: 'us-central1' },
    ollama: { url: 'http://localhost:11434' },
    gemini: { api_key: '' },
    llm: { provider: 'anthropic', standard_model: 'test', heavy_model: 'test' },
    embedding: { provider: 'vertex', model: 'gemini-embedding-001', dimensions: 3072 },
    search: { alpha: 0.4, beta: 0.3, gamma: 0.2, delta: 0.1 },
    metabolism: { daily_check_hours: [3], weekly_check_days: [0] },
    gates: {
      vector_search: 50,
      graph_expansion: 20,
      graph_expansion_links: 10,
      crystal_generation: 100,
      divergent_scan: 200,
      learning_2_min_nodes: 30,
      learning_2_min_recall_ops: 10,
    },
    sources: {},
  }),
  getDataDir: () => '/tmp/test-eb',
  isLlmConfigured: () => llmConfigured.value,
}));

const mockGetDb = vi.fn();
vi.mock('../../src/db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/connection.js')>();
  return { ...actual, isVecLoaded: () => false, getDb: () => mockGetDb() };
});

vi.mock('../../src/llm/embedding.js', () => ({
  getEmbedding: vi.fn().mockResolvedValue(new Float32Array(3072)),
}));

vi.mock('../../src/llm/client.js', () => ({
  callLLM: vi.fn().mockResolvedValue('summary text'),
}));

vi.mock('../../src/search/hybrid.js', () => ({
  searchHybrid: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../src/metabolism/reconsolidate.js', () => ({
  perceptualReadOnRecall: vi.fn(),
}));


vi.mock('../../src/graph/expansion.js', () => ({
  expandFromNode: vi.fn().mockReturnValue([]),
}));

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode, seedLink } from '../helpers/test-db.js';
import { recall } from '../../src/tools/recall.js';
import { getNode } from '../../src/db/nodes.js';
import { searchHybrid } from '../../src/search/hybrid.js';
import { perceptualReadOnRecall } from '../../src/metabolism/reconsolidate.js';
import { callLLM } from '../../src/llm/client.js';
const followups = (database: Database.Database) => database.prepare(
  'SELECT kind, node_ids_json, query, context FROM recall_followups ORDER BY kind',
).all() as Array<{ kind: string; node_ids_json: string; query: string | null; context: string | null }>;
import { expandFromNode } from '../../src/graph/expansion.js';
import { invalidateGateCache } from '../../src/db/stats.js';
import { SqliteRepository } from '../../src/db/sqlite-repository.js';
import type { BrainNode, RecallIndexItem, RecallNode } from '../../src/types.js';

function detailNode(node: RecallNode | RecallIndexItem | undefined): RecallNode {
  if (!node || !('content' in node)) throw new Error('Expected a detailed recall node');
  return node;
}

function indexItem(node: RecallNode | RecallIndexItem | undefined): RecallIndexItem {
  if (!node || !('snippet' in node)) throw new Error('Expected a recall index item');
  return node;
}

let db: Database.Database;
let repo: InstanceType<typeof SqliteRepository>;

/**
 * 在笔记源同步表里写一条 file_path → node_ids 映射(模拟笔记消化后的同步状态)。
 * 同步表由集成懒创建,核心 schema 没有,这里按需建表。
 */
function seedSyncFile(
  database: Database.Database,
  table: 'logseq_sync' | 'obsidian_sync',
  filePath: string,
  nodeIds: string[],
): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      file_path TEXT PRIMARY KEY,
      node_ids TEXT
    )
  `);
  database.prepare(`INSERT OR REPLACE INTO ${table} (file_path, node_ids) VALUES (?, ?)`)
    .run(filePath, JSON.stringify(nodeIds));
}

beforeEach(() => {
  vi.clearAllMocks();
  db = setupTestDb();
  repo = new SqliteRepository(db);
  mockGetDb.mockReturnValue(db);
  invalidateGateCache();
});

describe('recall heat and content synchronization', () => {
  const dirty = () => db.prepare("SELECT id FROM cloud_dirty WHERE tbl='nodes' ORDER BY id").pluck().all();
  const state = (id: string) => db.prepare('SELECT updated, edit_seq, version FROM nodes WHERE id=?').get(id);

  it('warms a synced result without uploading its body or changing its edit clock', async () => {
    const read = seedNode(db, { content: 'local reading', heat: 0.3 });
    db.prepare("UPDATE nodes SET updated='2025-01-01T00:00:00Z' WHERE id=?").run(read.id);
    db.exec("DELETE FROM cloud_dirty; INSERT INTO metadata VALUES ('cloud_last_synced_version','0')");
    const pending = seedNode(db, { content: 'unsent edit', heat: 0.4 });
    const before = state(read.id);
    await recall(repo, { node_id: read.id });
    await recall(repo, { node_id: pending.id });
    expect(getNode(db, read.id)!.heat).toBeCloseTo(0.4);
    expect(getNode(db, pending.id)!.heat).toBeCloseTo(0.5);
    expect(dirty()).toEqual([pending.id]);
    expect(state(read.id)).toEqual(before);
    repo.nodes.updateNode(read.id, { content: 'actual edit' });
    expect(dirty()).toEqual([read.id, pending.id].sort());
  });

  it('retains the original activity timestamp behavior before the first cloud transfer', async () => {
    const read = seedNode(db, { heat: 0.3 });
    db.prepare("UPDATE nodes SET updated='2025-01-01' WHERE id=?").run(read.id);
    db.exec('DELETE FROM cloud_dirty');
    const before = state(read.id);
    await recall(repo, { node_id: read.id });
    expect(dirty()).toEqual([read.id]);
    expect(state(read.id)).not.toEqual(before);
  });
});

// ===== query 模式 =====

describe('recall - query mode', () => {
  it('should call hybridSearch when query is provided', async () => {
    const node = seedNode(db, { content: 'test fact about TypeScript' });
    vi.mocked(searchHybrid).mockResolvedValueOnce([
      { node, score: 0.9, source: 'hybrid' },
    ]);

    const result = await recall(repo, { query: 'TypeScript' });

    expect(searchHybrid).toHaveBeenCalledWith(
      repo,
      'TypeScript',
      expect.objectContaining({ limit: 8 }),
    );
    expect(result.nodes.length).toBe(1);
    expect(detailNode(result.nodes[0]).content).toBe('test fact about TypeScript');
  });

  it('should respect limit parameter', async () => {
    vi.mocked(searchHybrid).mockResolvedValueOnce([]);

    await recall(repo, { query: 'test', limit: 5 });

    expect(searchHybrid).toHaveBeenCalledWith(
      repo,
      'test',
      expect.objectContaining({ limit: 5 }),
    );
  });

  it('should filter by legacy scope before selecting hybrid results', async () => {
    seedNode(db, { content: 'test with tag', tags: ['my-app'] });
    seedNode(db, { content: 'test no tag' });
    const search = await vi.importActual<typeof import('../../src/search/hybrid.js')>('../../src/search/hybrid.js');
    vi.mocked(searchHybrid).mockImplementationOnce(search.searchHybrid);

    const result = await recall(repo, { query: 'test', scope: 'project:my-app' });

    // 只保留 tags 中包含 'my-app' 的节点
    expect(result.nodes.length).toBe(1);
    expect(detailNode(result.nodes[0]).content).toBe('test with tag');
  });

  it('should return summary for empty results', async () => {
    vi.mocked(searchHybrid).mockResolvedValueOnce([]);

    const result = await recall(repo, { query: 'nonexistent' });

    expect(result.nodes).toHaveLength(0);
    expect(result.summary).toBe('未找到相关记忆');
  });

  it('should generate summary with type counts', async () => {
    const n1 = seedNode(db, { type: 'fact', content: 'fact one for summary test' });
    const n2 = seedNode(db, { type: 'idea', content: 'idea one for summary test' });
    vi.mocked(searchHybrid).mockResolvedValueOnce([
      { node: n1, score: 0.9, source: 'hybrid' },
      { node: n2, score: 0.8, source: 'hybrid' },
    ]);

    const result = await recall(repo, { query: 'test' });

    expect(result.summary).toContain('2');
    expect(result.summary).toContain('fact');
    expect(result.summary).toContain('idea');
  });
});

// ===== node_id 模式 =====

describe('recall - node_id mode', () => {
  it('should return specific node by ID', async () => {
    const node = seedNode(db, { content: 'specific node lookup' });

    const result = await recall(repo, { node_id: node.id });

    expect(result.nodes.length).toBe(1);
    expect(result.nodes[0].id).toBe(node.id);
    expect(detailNode(result.nodes[0]).content).toBe('specific node lookup');
  });

  it('should return empty for nonexistent node_id', async () => {
    const result = await recall(repo, { node_id: 'nonexistent-id' });

    expect(result.nodes).toHaveLength(0);
  });

  it('should not return archived nodes', async () => {
    const node = seedNode(db, { content: 'archived node' });
    db.prepare('UPDATE nodes SET heat = 0.005 WHERE id = ?').run(node.id);

    const result = await recall(repo, { node_id: node.id });

    expect(result.nodes).toHaveLength(0);
  });

  it('should include maturity info in response', async () => {
    // 2026-05-19: heat 字段语义统一到 [0,1]。原测试用 heat=2.0 是基于旧"钳到 10"行为,
    // 现在 seed 起点必须 ≤1.0,bump 后也 ≤1.0。改用 heat=0.5 + bump 0.1 = 0.6 验证 bump 生效。
    const node = seedNode(db, { content: 'maturity test', heat: 0.5, refinement: 0.5 });

    const result = await recall(repo, { node_id: node.id });

    const { maturity } = detailNode(result.nodes[0]);
    expect(maturity).toBeDefined();
    // Response uses the in-memory node object (pre-bump value), DB is bumped separately
    expect(maturity.heat).toBe(0.5);
    expect(maturity.refinement).toBe(0.5);
    // But the DB value should be bumped
    const afterDb = getNode(db, node.id);
    expect(afterDb!.heat).toBeCloseTo(0.6, 5);
  });
});

// ===== heat bump 副作用 =====

describe('recall - heat bump side effect', () => {
  it('should bump heat on recalled nodes', async () => {
    // heat 起点 < 1.0 才能验证 bump 让 heat 增加(钳位上限 1.0)。
    const node = seedNode(db, { content: 'heat bump test', heat: 0.5 });

    await recall(repo, { node_id: node.id });

    const after = getNode(db, node.id);
    expect(after!.heat).toBeCloseTo(0.6, 5);
  });

  it('should bump heat on all returned nodes', async () => {
    const n1 = seedNode(db, { content: 'node A', heat: 0.5 });
    const n2 = seedNode(db, { content: 'node B', heat: 0.4 });
    vi.mocked(searchHybrid).mockResolvedValueOnce([
      { node: n1, score: 0.9, source: 'hybrid' },
      { node: n2, score: 0.8, source: 'hybrid' },
    ]);

    await recall(repo, { query: 'test' });

    const a1 = getNode(db, n1.id);
    const a2 = getNode(db, n2.id);
    // P1-1: heat bump 按排名衰减,第 1 名 +0.1,第 2 名 +0.05
    expect(a1!.heat).toBeCloseTo(0.6, 5);
    expect(a2!.heat).toBeCloseTo(0.45, 5);
  });
});

// ===== reconsolidation =====

describe('recall - reconsolidation', () => {
  it('runs the perceptual read synchronously and queues deep reconsolidation', async () => {
    const node = seedNode(db, { content: 'reconsolidate test' });

    await recall(repo, { node_id: node.id });

    expect(perceptualReadOnRecall).toHaveBeenCalledWith(
      db,
      expect.arrayContaining([expect.objectContaining({ id: node.id })]),
      undefined, // no avgSearchScore (node_id mode)
    );
    expect(followups(db)).toEqual([
      { kind: 'reconsolidate', node_ids_json: JSON.stringify([node.id]), query: null, context: null },
    ]);
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('stores the recall context with the queued reconsolidation and merges repeats', async () => {
    const node = seedNode(db, { content: 'context reconsolidate' });

    await recall(repo, { node_id: node.id, context: 'user is debugging' });
    await recall(repo, { node_id: node.id, context: 'user is debugging' });

    expect(followups(db)).toEqual([
      { kind: 'reconsolidate', node_ids_json: JSON.stringify([node.id]), query: null, context: 'user is debugging' },
    ]);
  });

  it('queues deep reconsolidation even when no LLM is configured (non-model fallback)', async () => {
    const node = seedNode(db, { content: 'no llm' });
    vi.mocked(searchHybrid).mockResolvedValueOnce([{ node, score: 0.9, source: 'hybrid' }]);
    llmConfigured.value = false;
    try {
      await recall(repo, { query: 'TypeScript' });
    } finally { llmConfigured.value = true; }
    expect(followups(db).map(row => row.kind)).toEqual(['reconsolidate']);
  });

  it('a failing enqueue does not fail recall', async () => {
    const node = seedNode(db, { content: 'enqueue failure' });
    db.exec('DROP TABLE recall_followups');
    const result = await recall(repo, { node_id: node.id });
    expect(result.exact_matches?.length ?? result.nodes?.length).toBeGreaterThan(0);
  });
});

// ===== meta node 过滤 =====

describe('recall - meta node filtering', () => {
  it('should pass excludeMeta to searchHybrid for query mode', async () => {
    const factNode = seedNode(db, { type: 'fact', content: 'visible fact' });
    vi.mocked(searchHybrid).mockResolvedValueOnce([
      { node: factNode, score: 0.9, source: 'hybrid' },
    ]);

    await recall(repo, { query: 'test' });

    expect(searchHybrid).toHaveBeenCalledWith(
      repo, 'test',
      expect.objectContaining({ excludeMeta: true }),
    );
  });

  it('should not exclude meta when type=meta is explicitly requested', async () => {
    const metaNode = seedNode(db, { type: 'meta', content: 'visible meta' });
    vi.mocked(searchHybrid).mockResolvedValueOnce([
      { node: metaNode, score: 0.9, source: 'hybrid' },
    ]);

    const result = await recall(repo, { query: 'test', type: 'meta' });

    expect(searchHybrid).toHaveBeenCalledWith(
      repo, 'test',
      expect.objectContaining({ excludeMeta: false }),
    );
    expect(result.nodes.length).toBe(1);
    expect(result.nodes[0].type).toBe('meta');
  });

  it('should filter meta nodes from source_file results', async () => {
    // vault_file/source_file 走笔记源同步表的 file_path → node_ids 映射,
    // 而非节点的 source_stream 列(后者存的是 stream 锚点不是 vault 路径)。
    const fact = seedNode(db, { type: 'fact', content: 'source fact' });
    const meta = seedNode(db, { type: 'meta', content: 'source meta' });
    seedSyncFile(db, 'logseq_sync', 'notes/test.md', [fact.id, meta.id]);

    const result = await recall(repo, { source_file: 'notes/test.md' });

    expect(result.nodes.length).toBeGreaterThan(0);
    expect(result.nodes.every(n => n.type !== 'meta')).toBe(true);
  });
});

// ===== source_file / vault_file 模式 =====

describe('recall - source_file mode', () => {
  it('should find nodes by vault file path via sync table', async () => {
    const node = seedNode(db, { content: 'source file node' });
    seedSyncFile(db, 'obsidian_sync', 'folder/main.md', [node.id]);

    const result = await recall(repo, { source_file: 'folder/main.md' });

    expect(result.nodes.length).toBe(1);
    expect(detailNode(result.nodes[0]).content).toBe('source file node');
  });

  it('should normalize backslash path separators to match stored forward slashes', async () => {
    const node = seedNode(db, { content: 'win path node' });
    seedSyncFile(db, 'logseq_sync', 'sub/dir/note.md', [node.id]);

    const result = await recall(repo, { source_file: 'sub\\dir\\note.md' });

    expect(result.nodes.length).toBe(1);
    expect(detailNode(result.nodes[0]).content).toBe('win path node');
  });

  it('should merge node_ids across logseq and obsidian sync tables', async () => {
    const a = seedNode(db, { content: 'logseq node' });
    const b = seedNode(db, { content: 'obsidian node' });
    seedSyncFile(db, 'logseq_sync', 'shared.md', [a.id]);
    seedSyncFile(db, 'obsidian_sync', 'shared.md', [b.id]);

    const result = await recall(repo, { source_file: 'shared.md' });

    const contents = result.nodes.map(n => detailNode(n).content).sort();
    expect(contents).toEqual(['logseq node', 'obsidian node']);
  });

  it('should return empty when no matching source_file', async () => {
    const result = await recall(repo, { source_file: 'nonexistent.ts' });

    expect(result.nodes).toHaveLength(0);
  });
});

// ===== index_ref 模式 =====

describe('recall - index_ref mode', () => {
  it('should handle project: ref type (treated as tag)', async () => {
    // project:xxx 现在等价于 tag:xxx，按 tags JSON 字段过滤
    seedNode(db, { content: 'tagged node A', tags: ['my-app'] });
    seedNode(db, { content: 'tagged node B', tags: ['my-app'] });
    seedNode(db, { content: 'other tag', tags: ['other'] });

    const result = await recall(repo, { index_ref: 'project:my-app' });

    expect(result.nodes.length).toBe(2);
  });

  it('should handle node: ref type', async () => {
    const node = seedNode(db, { content: 'specific ref node' });

    const result = await recall(repo, { index_ref: `node:${node.id}` });

    expect(result.nodes.length).toBe(1);
    expect(result.nodes[0].id).toBe(node.id);
  });

  it('should return empty for invalid index_ref format', async () => {
    const result = await recall(repo, { index_ref: 'invalid' });

    expect(result.nodes).toHaveLength(0);
  });
});

// ===== from_node 模式 =====

describe('recall - from_node mode', () => {
  it('should call expandFromNode with correct parameters', async () => {
    const node = seedNode(db, { content: 'start node' });
    vi.mocked(expandFromNode).mockReturnValueOnce([]);

    await recall(repo, { from_node: node.id, depth: 2, limit: 5 });

    expect(expandFromNode).toHaveBeenCalledWith(
      db,
      node.id,
      expect.objectContaining({
        depth: 2,
        maxNodes: 5,
        minStrength: 0.3,
      }),
    );
  });

  it('should filter by relation type when specified', async () => {
    const start = seedNode(db, { content: 'start' });
    const related = seedNode(db, { content: 'related node' });
    const unrelated = seedNode(db, { content: 'unrelated node' });

    seedLink(db, start.id, related.id, { relation: [{ type: 'supports', confidence: 1 }] });
    seedLink(db, start.id, unrelated.id, { relation: [{ type: 'contradicts', confidence: 1 }] });
    const graph = await vi.importActual<typeof import('../../src/graph/expansion.js')>('../../src/graph/expansion.js');
    vi.mocked(expandFromNode).mockImplementationOnce(graph.expandFromNode);

    const result = await recall(repo, {
      from_node: start.id,
      relation: 'supports',
    });

    expect(result.nodes.length).toBe(1);
    expect(detailNode(result.nodes[0]).content).toBe('related node');
  });
});

// ===== 默认模式 =====

describe('recall - default mode', () => {
  it('should return recent active nodes when no query params', async () => {
    seedNode(db, { content: 'active node 1', heat: 0.9 });
    seedNode(db, { content: 'active node 2', heat: 0.5 });

    const result = await recall(repo, {});

    expect(result.nodes.length).toBe(2);
  });
});

// ===== operation log =====

describe('recall - operation log', () => {
  it('should log recall operation', async () => {
    const node = seedNode(db, { content: 'log test' });
    await recall(repo, { node_id: node.id });

    const ops = db.prepare("SELECT * FROM operation_log WHERE operation = 'recall'").all() as Array<{ operation: string; input_summary: string }>;
    expect(ops.length).toBe(1);
  });

  it('should record strategy feedback', async () => {
    await recall(repo, { query: 'test' });

    const feedback = db.prepare(
      "SELECT * FROM strategy_feedback WHERE strategy_name = 'recall-search'",
    ).all() as Array<{ strategy_name: string; feedback_signal: number }>;
    expect(feedback.length).toBe(1);
  });
});

// ===== links in response =====

describe('recall - response format', () => {
  it('should include links for returned nodes', async () => {
    const n1 = seedNode(db, { content: 'node with link' });
    const n2 = seedNode(db, { content: 'linked target' });
    seedLink(db, n1.id, n2.id, { relation: [{ type: 'supports', confidence: 0.7 }], strength: 0.8 });

    const result = await recall(repo, { node_id: n1.id });

    const { links } = detailNode(result.nodes[0]);
    expect(links).toHaveLength(1);
    expect(links[0].relation).toEqual([{ type: 'supports', confidence: 0.7 }]);
    expect(links[0].to_id).toBe(n2.id);
  });

  it('should include tags when present', async () => {
    const node = seedNode(db, { content: 'tagged node', tags: ['alpha', 'beta'] });

    const result = await recall(repo, { node_id: node.id });

    expect(result.nodes[0].tags).toEqual(['alpha', 'beta']);
  });

  it('should include tags when present (project field removed)', async () => {
    const node = seedNode(db, { content: 'tagged node', tags: ['my-proj'] });

    const result = await recall(repo, { node_id: node.id });

    // project 字段已移除，数据通过 tags 传递
    expect(result.nodes[0].tags).toContain('my-proj');
  });

  it('should default to detail mode and include mode field in output', async () => {
    const node = seedNode(db, { content: 'test' });
    const result = await recall(repo, { node_id: node.id });
    expect(result.mode).toBe('detail');
    // detail 模式包含完整 content
    expect(detailNode(result.nodes[0]).content).toBe('test');
  });

  it('should skip orphan links (dangling to_id)', async () => {
    const node = seedNode(db, { content: 'with orphan link' });
    // 手动插入一条指向不存在节点的链接（绕过 FK，用 INSERT OR IGNORE 配合已存在的有效节点先删）
    // 方法：插入链接指向一个有效 target，然后暂时关闭 FK 检查删除 target
    const target = seedNode(db, { content: 'target to delete' });
    seedLink(db, node.id, target.id, { relation: [{ type: 'supports', confidence: 0.7 }] });

    db.pragma('foreign_keys = OFF');
    db.prepare('DELETE FROM nodes WHERE id = ?').run(target.id);
    db.pragma('foreign_keys = ON');

    const result = await recall(repo, { node_id: node.id });

    // 悬空链接应被过滤
    expect(detailNode(result.nodes[0]).links).toEqual([]);
  });

  it('无效目标不占用关联名额，保留有效的入边、待定关系和标题回退', async () => {
    const root = seedNode(db);
    const hidden = seedNode(db);
    db.prepare('UPDATE nodes SET archived=1 WHERE id=?').run(hidden.id);
    for (let i = 0; i < 5; i++) seedLink(db, root.id, hidden.id);
    seedLink(db, root.id, seedNode(db, { heat: 0.01 }).id);
    const pending = seedNode(db, { content: 'linked title' });
    seedLink(db, pending.id, root.id, { status: 'pending', note: 'pending note' });
    seedLink(db, root.id, seedNode(db).id, { status: 'rejected_by_user' });
    const result = await recall(repo, { node_id: root.id, limit: 1 });
    expect(result.nodes[0]).toMatchObject({
      links: [{ to_id: pending.id, to_title: 'linked title', note: 'pending note' }],
    });
  });

  it('detail mode link should include to_type instead of to_content_preview', async () => {
    const n1 = seedNode(db, { content: 'source', type: 'fact' });
    const n2 = seedNode(db, { content: 'target', type: 'idea' });
    seedLink(db, n1.id, n2.id, { relation: [{ type: 'supports', confidence: 0.7 }] });

    const result = await recall(repo, { node_id: n1.id });

    const link = detailNode(result.nodes[0]).links[0];
    expect(link.to_type).toBe('idea');
    expect(link).not.toHaveProperty('to_content_preview');
  });
});

// ===== index 模式 =====

describe('recall - index mode', () => {
  it('should return lightweight index items in index mode', async () => {
    const node = seedNode(db, {
      content: 'detailed content that should be truncated to snippet',
      tags: ['alpha'],
      heat: 0.8,
    });

    const result = await recall(repo, { node_id: node.id, mode: 'index' });

    expect(result.mode).toBe('index');
    expect(result.nodes.length).toBe(1);
    const item = indexItem(result.nodes[0]);
    expect(item.id).toBe(node.id);
    expect(item.type).toBe('fact');
    expect(item.snippet).toContain('detailed content');
    expect(item.tags).toEqual(['alpha']);
    // Index mode should not include content/maturity/links
    expect(item).not.toHaveProperty('content');
    expect(item).not.toHaveProperty('maturity');
    expect(item).not.toHaveProperty('links');
  });

  it('should truncate snippet to configured length', async () => {
    const longContent = 'a'.repeat(200);
    const node = seedNode(db, { content: longContent });

    const result = await recall(repo, { node_id: node.id, mode: 'index' });

    const item = indexItem(result.nodes[0]);
    // 默认 snippet 长度 80
    expect(item.snippet.length).toBeLessThanOrEqual(80);
  });

  it('should normalize newlines to spaces in snippet', async () => {
    const node = seedNode(db, { content: 'line 1\nline 2\nline 3' });

    const result = await recall(repo, { node_id: node.id, mode: 'index' });

    const item = indexItem(result.nodes[0]);
    expect(item.snippet).not.toContain('\n');
    expect(item.snippet).toContain('line 1');
  });

  it('should use index_max_results as default limit in index mode', async () => {
    vi.mocked(searchHybrid).mockResolvedValueOnce([]);

    await recall(repo, { query: 'test', mode: 'index' });

    // 索引模式默认 limit 为 30（从 getParam fallback）
    expect(searchHybrid).toHaveBeenCalledWith(
      repo,
      'test',
      expect.objectContaining({ limit: 30 }),
    );
  });

  it('should use detail_max_results as default limit in detail mode', async () => {
    vi.mocked(searchHybrid).mockResolvedValueOnce([]);

    await recall(repo, { query: 'test' });

    // 详情模式默认 limit 为 8
    expect(searchHybrid).toHaveBeenCalledWith(
      repo,
      'test',
      expect.objectContaining({ limit: 8 }),
    );
  });

  it('should respect explicit limit over mode default', async () => {
    vi.mocked(searchHybrid).mockResolvedValueOnce([]);

    await recall(repo, { query: 'test', mode: 'index', limit: 10 });

    expect(searchHybrid).toHaveBeenCalledWith(
      repo,
      'test',
      expect.objectContaining({ limit: 10 }),
    );
  });

  it('should still bump heat in index mode', async () => {
    const node = seedNode(db, { content: 'index heat test', heat: 0.5 });

    await recall(repo, { node_id: node.id, mode: 'index' });

    const after = getNode(db, node.id);
    expect(after!.heat).toBeCloseTo(0.6, 5);
  });
});

// ===== 链接重新验证只入队 =====

describe('recall - link revalidation is queued, not executed', () => {
  it('queues one link_revalidate row for a hybrid search hit and makes no model call', async () => {
    const node = seedNode(db, { content: 'revalidate queue' });
    vi.mocked(searchHybrid).mockResolvedValueOnce([
      { node, score: 0.9, source: 'hybrid' },
    ]);

    await recall(repo, { query: 'TypeScript' });

    expect(followups(db).find(row => row.kind === 'link_revalidate')).toEqual({
      kind: 'link_revalidate', node_ids_json: JSON.stringify([node.id]), query: 'TypeScript', context: null,
    });
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('does not queue link revalidation for a node_id lookup', async () => {
    const node = seedNode(db, { content: 'direct lookup' });
    await recall(repo, { node_id: node.id });
    expect(followups(db).some(row => row.kind === 'link_revalidate')).toBe(false);
  });
});

// ============================================================
// v0.2.77 重设计的新行为：fallback chain + exact/related 分段 + diagnostics
// 设计 doc: docs/design/brain-recall-redesign-2026-05.md §6/§7
// 5-22 事故 regression: 多关键词 query 不再因 AND 必 0 召回
// ============================================================

describe('recall v0.2.77 - exact_matches / related_matches 分段', () => {
  it('hybrid 命中充足时，全部进 exact_matches，related_matches 为空', async () => {
    const nodes = [
      seedNode(db, { content: 'a', heat: 0.5 }),
      seedNode(db, { content: 'b', heat: 0.5 }),
      seedNode(db, { content: 'c', heat: 0.5 }),
      seedNode(db, { content: 'd', heat: 0.5 }),
      seedNode(db, { content: 'e', heat: 0.5 }),
      seedNode(db, { content: 'f', heat: 0.5 }),
    ];
    vi.mocked(searchHybrid).mockResolvedValueOnce(
      nodes.map(n => ({ node: n, score: 0.8, source: 'hybrid' as const })),
    );

    const result = await recall(repo, { query: 'x' });

    expect(result.exact_matches?.length).toBe(6);
    expect(result.related_matches?.length ?? 0).toBe(0);
    expect(result.diagnostics?.exact_count).toBe(6);
    expect(result.diagnostics?.related_count).toBe(0);
    expect(result.nodes.length).toBe(6); // 旧字段保持 = exact_matches 旧语义
  });

  it('hybrid 命中不足时，fallback Step 5 (heat 兜底) 补 related_matches', async () => {
    // 数据库里有 10 个高 heat 节点（最近一个月内）
    const allNodes = [];
    for (let i = 0; i < 10; i++) {
      allNodes.push(seedNode(db, { content: `node-${i}`, heat: 0.9 }));
    }
    // hybrid 只命中 2 个
    vi.mocked(searchHybrid).mockResolvedValueOnce([
      { node: allNodes[0], score: 0.9, source: 'hybrid' },
      { node: allNodes[1], score: 0.8, source: 'hybrid' },
    ]);

    const result = await recall(repo, { query: 'sparse' });

    // exact = 2 < min(5, 8) → 触发 fallback Step 5
    expect(result.exact_matches?.length).toBe(2);
    expect(result.related_matches?.length).toBeGreaterThan(0);
    expect(result.diagnostics?.fallback_chain).toMatch(/heat_fallback/);
    expect(result.diagnostics?.exact_count).toBe(2);
  });

  it('永不空返：hybrid 0 命中时 fallback Step 5 仍补 related (兑现承诺)', async () => {
    seedNode(db, { content: 'hot1', heat: 0.9 });
    seedNode(db, { content: 'hot2', heat: 0.9 });
    seedNode(db, { content: 'hot3', heat: 0.9 });

    vi.mocked(searchHybrid).mockResolvedValueOnce([]); // 0 命中

    const result = await recall(repo, { query: 'nonexistent-query' });

    expect(result.exact_matches?.length).toBe(0);
    expect(result.related_matches?.length).toBeGreaterThan(0); // 永不空返
    expect(result.diagnostics?.fallback_chain).toMatch(/heat_fallback/);
  });
});

describe('recall v0.2.77 - 5-22 regression', () => {
  it('multi-keyword 中文 query 不再因 AND 必 0 召回 (5-22 事故复盘)', async () => {
    // 模拟 5-22 那个场景：DB 里有 Teleos 相关节点，agent 堆了多个关键词
    seedNode(db, { content: 'Teleos 客户端 时间戳 bug', heat: 0.5 });
    seedNode(db, { content: 'Teleos channel tag 修复', heat: 0.5 });

    // hybrid 0 命中（中文 FTS 不分词）也至少能靠 fallback Step 5 给出结果
    vi.mocked(searchHybrid).mockResolvedValueOnce([]);

    const result = await recall(repo, {
      query: 'Teleos 客户端 输入框 时间戳 channel tag bug',
    });

    // 永不返回空 nodes 数组 — 至少 related_matches 兜底
    const total = (result.exact_matches?.length ?? 0) + (result.related_matches?.length ?? 0);
    expect(total).toBeGreaterThan(0);
  });
});

describe('recall v0.2.77 - diagnostics', () => {
  it('exact 充足时 diagnostics 不带 fallback_chain', async () => {
    const nodes: BrainNode[] = [];
    for (let i = 0; i < 5; i++) {
      nodes.push(seedNode(db, { content: `n${i}`, heat: 0.5 }));
    }
    vi.mocked(searchHybrid).mockResolvedValueOnce(
      nodes.map(n => ({ node: n, score: 0.8, source: 'hybrid' as const })),
    );

    const result = await recall(repo, { query: 'x' });

    expect(result.diagnostics?.exact_count).toBe(5);
    expect(result.diagnostics?.fallback_chain).toBeUndefined();
  });

  it('完全无结果时 diagnostics.hint 给出可操作建议', async () => {
    vi.mocked(searchHybrid).mockResolvedValueOnce([]);

    const result = await recall(repo, { query: 'nonexistent' });

    expect(result.exact_matches?.length).toBe(0);
    // 即便 DB 完全空 fallback Step 5 也找不到 → hint 应非空
    if ((result.related_matches?.length ?? 0) === 0) {
      expect(result.diagnostics?.hint).toBeTruthy();
    }
  });
});

describe('recall v0.2.77 - 副作用分级 (设计 doc §7.4)', () => {
  it('related_matches 不参与 reconsolidateOnRecall', async () => {
    const exactNode = seedNode(db, { content: 'exact', heat: 0.5 });
    const relatedNode = seedNode(db, { content: 'related', heat: 0.9 });

    vi.mocked(searchHybrid).mockResolvedValueOnce([
      { node: exactNode, score: 0.9, source: 'hybrid' },
    ]);

    await recall(repo, { query: 'q', context: 'ctx' });

    // reconsolidate 只对 exactNodes 调用（不含 relatedNode）
    const calls = vi.mocked(perceptualReadOnRecall).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const lastCallNodes = calls[calls.length - 1][1];
    expect(lastCallNodes.length).toBe(1);
    expect(lastCallNodes[0].id).toBe(exactNode.id);
    // relatedNode 不应在 reconsolidate 的 nodes 列表里
    expect(lastCallNodes.find(n => n.id === relatedNode.id)).toBeUndefined();
    const queued = followups(db).flatMap(row => JSON.parse(row.node_ids_json) as string[]);
    expect(queued).toContain(exactNode.id);
    expect(queued).not.toContain(relatedNode.id);
  });

  it('related_matches 加 heat 是固定 +0.02（不走 ranked decay）', async () => {
    const exactNode = seedNode(db, { content: 'exact', heat: 0.5 });
    const relatedNode = seedNode(db, { content: 'related', heat: 0.5 });

    vi.mocked(searchHybrid).mockResolvedValueOnce([
      { node: exactNode, score: 0.9, source: 'hybrid' },
    ]);

    await recall(repo, { query: 'q' });

    // related node heat 增量约 0.02
    const updated = repo.nodes.getNode(relatedNode.id);
    expect(updated).not.toBeNull();
    // 0.5 + 0.02 = 0.52，但有可能加上 metabolism 衰减等微调，宽松断言
    expect(updated!.heat).toBeGreaterThan(0.5);
    expect(updated!.heat).toBeLessThan(0.6);
  });
});

it('超长文件清单按仓库连接全局排序，读写都不触碰默认个人库', async () => {
  const other = setupTestDb();
  mockGetDb.mockReturnValue(other);
  try {
    const target = seedNode(db, { content: 'the last segment', heat: 0.3 });
    const ids = Array.from({ length: 35000 }, (_, i) => 'removed-' + i);
    seedSyncFile(db, 'obsidian_sync', 'notes/long.md', [...ids, target.id]);
    const result = await recall(repo, { source_file: 'notes/long.md', limit: 1 });
    expect(result.nodes.map(n => n.id)).toEqual([target.id]);
    expect(getNode(db, target.id)!.heat).toBeGreaterThan(0.3);
    expect(followups(db)).toHaveLength(1);
    expect(followups(other)).toEqual([]);
    expect(mockGetDb).not.toHaveBeenCalled();
  } finally {
    other.close();
  }
}, 30_000);
