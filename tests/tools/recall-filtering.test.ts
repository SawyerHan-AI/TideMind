import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupTestDb, seedLink, seedNode, seedNodes } from '../helpers/test-db.js';
import { SqliteRepository } from '../../src/db/sqlite-repository.js';
import { normalizeRecallInput } from '../../src/tools/recall-input.js';
import { recall } from '../../src/tools/recall.js';

vi.mock('../../src/config.js', () => ({ isLlmConfigured: () => false }));
vi.mock('../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, _key: string, fallback: number) => fallback,
}));
vi.mock('../../src/db/stats.js', () => ({
  getGateStatus: () => ({ features: { graph_expansion: true, vector_search: true } }),
  invalidateGateCache: () => {},
}));

// 真实 FTS、图遍历、加热与后续队列。向量模型始终替换为本地 mock。
describe('recall - 启用图扩展时的范围与副作用', () => {
  let db: ReturnType<typeof setupTestDb>;
  let repo: SqliteRepository;

  beforeEach(() => {
    db = setupTestDb();
    repo = new SqliteRepository(db);
    vi.spyOn(repo.vectors, 'embedQuery').mockResolvedValue(null);
  });
  afterEach(() => db.close());

  it('严格匹配支持索引默认条数和超过 100 的显式 limit，不查向量或邻居', async () => {
    seedNodes(db, 110, { content: 'orchard maple', tags: ['grove'] });
    const links = vi.spyOn(repo.links, 'getLinksForNodes');
    const input = { query: 'orchard maple', match: 'all', mode: 'index' } as const;
    expect((await recall(repo, input)).nodes).toHaveLength(30);
    const scoped = await recall(repo, { ...input, tags: ['grove'], limit: 105 });
    expect(scoped.nodes).toHaveLength(105);
    expect(repo.vectors.embedQuery).not.toHaveBeenCalled();
    expect(links).not.toHaveBeenCalled();
  });

  it('范围内唯一命中落在全库前 100 条之外时仍为 exact，recent 也从全库命中取最新', async () => {
    seedNodes(db, 110, { content: 'violet', tags: ['field'] });
    db.exec("UPDATE nodes SET created='2020-01-01T00:00:00.000Z'");
    const wanted = seedNode(db, { content: 'violet', tags: ['Field'], type: 'idea', heat: 0.2 });
    db.prepare(`INSERT INTO node_provenance(node_id,agent_id,source_kind,created)
      VALUES (?, 'example', 'windsurf', ?)`).run(wanted.id, wanted.created);

    for (const scope of [
      { time: { preset: 'recent_week' } }, { type: 'idea' }, { tags: ['Field'] },
      { from_agents: ['devin'] }, { sort: 'recent' },
    ]) {
      const params = { ...scope, query: 'violet', match: 'all', limit: 1 };
      const result = await recall(repo, normalizeRecallInput(params, null, undefined));
      expect(result.exact_matches?.map(n => n.id)).toEqual([wanted.id]);
      expect(result.related_matches).toEqual([]);
    }
  });

  it('向量与邻居同样遵守标签 AND、来源 OR 的组合范围', async () => {
    const direct = seedNode(db, { content: 'violet', tags: ['A', 'B'], source_tool: 'codex' });
    const semantic = seedNode(db, { tags: ['B', 'A'], source_tool: 'obsidian' });
    const wrongTags = seedNode(db, { tags: ['A'], source_tool: 'codex', heat: 0.3 });
    const wrongSource = seedNode(db, { tags: ['A', 'B'], source_tool: 'other', heat: 0.3 });
    seedLink(db, direct.id, wrongSource.id);
    vi.mocked(repo.vectors.embedQuery).mockResolvedValueOnce(new Float32Array([1]));
    vi.spyOn(repo.vectors, 'isQueryCurrent').mockReturnValue(true);
    vi.spyOn(repo.vectors, 'searchVectors').mockReturnValue([
      { id: wrongTags.id, distance: 0 }, { id: semantic.id, distance: 0.1 },
    ]);
    const result = await recall(repo, {
      query: 'violet', tags: ['A', 'B'], from_agents: ['codex', 'obsidian'],
    });
    expect(result.nodes.map(n => n.id).sort()).toEqual([direct.id, semantic.id].sort());
    expect(result.related_matches).toEqual([]);
    expect(repo.nodes.getNode(wrongTags.id)?.heat).toBe(0.3);
    expect(repo.nodes.getNode(wrongSource.id)?.heat).toBe(0.3);
  });

  it('等待向量期间归档的关键词命中不能再次返回、加热或入队', async () => {
    const node = seedNode(db, { content: 'marigold' });
    vi.mocked(repo.vectors.embedQuery).mockImplementationOnce(async () => {
      db.prepare('UPDATE nodes SET archived=1, heat=0.02 WHERE id=?').run(node.id);
      return null;
    });
    const result = await recall(repo, { query: 'marigold' });
    expect(result.nodes).toEqual([]);
    expect(repo.nodes.getNode(node.id)?.heat).toBe(0.02);
    expect(db.prepare('SELECT * FROM recall_followups').all()).toEqual([]);
  });

  it('按标签和文件浏览只返回并加热范围内的节点', async () => {
    const inside = seedNode(db, { tags: ['grove'] });
    const outside = seedNode(db, { heat: 0.4 });
    seedLink(db, inside.id, outside.id);
    db.exec('CREATE TABLE obsidian_sync(file_path TEXT, node_ids TEXT)');
    db.prepare('INSERT INTO obsidian_sync VALUES (?, ?)').run('note.md', JSON.stringify([inside.id]));
    for (const params of [{ tags: ['grove'] }, { vault_file: 'note.md' }]) {
      const result = await recall(repo, normalizeRecallInput(params, null, undefined));
      expect(result.nodes.map(n => n.id)).toEqual([inside.id]);
      expect(result.related_matches).toEqual([]);
    }
    expect(repo.nodes.getNode(outside.id)?.heat).toBe(0.4);
    expect(db.prepare('SELECT node_ids_json FROM recall_followups').pluck().all())
      .toEqual([JSON.stringify([inside.id])]);
  });

  it('浏览和热度兜底在截取前跳过 meta，显式请求 meta 仍可见', async () => {
    const [first] = seedNodes(db, 4, { type: 'meta', tags: ['grove'] });
    const visible = seedNode(db, { tags: ['grove'], heat: 0.4 });
    const filter = { tags: ['grove'], limit: 1, sort: 'relevance' as const };
    expect((await recall(repo, filter)).nodes.map(n => n.id)).toEqual([visible.id]);
    const fallback = await recall(repo, { ...filter, query: 'absent', match: 'all' });
    expect(fallback.related_matches?.map(n => n.id)).toEqual([visible.id]);
    expect((await recall(repo, { type: 'meta' })).nodes.map(n => n.id)).toContain(first.id);
  });

  it('仅指定历史上界时，兜底不再叠加默认的最近 30 天下界', async () => {
    const old = seedNode(db, { content: 'old record' });
    db.prepare("UPDATE nodes SET created='2025-01-01T00:00:00.000Z' WHERE id=?").run(old.id);
    const params = { query: 'absent', match: 'all', time: { before: '2025-02-01' } };
    const result = await recall(repo, normalizeRecallInput(params, null, undefined));
    expect(result.nodes).toEqual([]);
    expect(result.related_matches?.map(n => n.id)).toEqual([old.id]);
  });

  it('限定关系后按有效邻居计数，并且不会从首条结果再扩展出起点', async () => {
    const [start, other, target] = seedNodes(db, 3);
    seedLink(db, start.id, other.id, { relation: [{ type: 'contradicts', confidence: 1 }] });
    seedLink(db, start.id, target.id);
    for (const limit of [1, 8]) {
      const result = await recall(repo, { from_node: start.id, relation: 'supports', limit });
      expect(result.nodes.map(n => n.id)).toEqual([target.id]);
    }
  });

  it('按查询重排邻居使用召回超时，降级时剔除已失效的节点', async () => {
    const [start, old, current] = seedNodes(db, 3);
    seedLink(db, start.id, old.id);
    seedLink(db, start.id, current.id);
    vi.mocked(repo.vectors.embedQuery).mockImplementationOnce(async () => {
      db.prepare('UPDATE nodes SET is_superseded=1 WHERE id=?').run(old.id);
      return null;
    });
    const result = await recall(repo, { from_node: start.id, query: 'rank' });
    expect(repo.vectors.embedQuery).toHaveBeenCalledWith('rank', { timeoutMs: 3000 });
    expect(result.nodes.map(n => n.id)).toEqual([current.id]);
  });
});
