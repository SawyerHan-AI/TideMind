/**
 * fts.ts 全文搜索单元测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Mock strategy loader（在所有 import 之前） ----
vi.mock('../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, param: string, fallback: number) => {
    const defaults: Record<string, number> = {
      heat_weight: 0.2,
      refinement_weight: 0.3,
      connectivity_weight: 0.3,
      independence_weight: 0.2,
    };
    return defaults[param] ?? fallback;
  },
  getPrompt: () => '',
  loadStrategies: () => {},
  getStrategy: () => null,
}));

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode } from '../helpers/test-db.js';
import { searchFTS, rebuildFTS } from '../../src/db/fts.js';
import { archiveNode, updateNode } from '../../src/db/nodes.js';

let db: Database.Database;

beforeEach(() => {
  db = setupTestDb();
});

describe('searchFTS', () => {
  it('should find a node by content keyword', () => {
    seedNode(db, { content: 'quantum computing is fascinating' });
    const results = searchFTS(db, 'quantum');
    expect(results).toHaveLength(1);
    expect(results[0].content).toContain('quantum');
  });

  it('should return empty for non-matching query', () => {
    seedNode(db, { content: 'hello world' });
    const results = searchFTS(db, 'xyzzyx');
    expect(results).toHaveLength(0);
  });

  it('should exclude low-heat nodes', () => {
    const node = seedNode(db, { content: 'archivable content about neutrons' });
    db.prepare('UPDATE nodes SET heat = 0.005 WHERE id = ?').run(node.id);

    const results = searchFTS(db, 'neutrons');
    expect(results).toHaveLength(0);
  });

  it('should not crash on FTS special characters', () => {
    seedNode(db, { content: 'safe content here' });

    // These should not throw
    expect(() => searchFTS(db, 'AND OR NOT')).not.toThrow();
    expect(() => searchFTS(db, '() [] {}')).not.toThrow();
    expect(() => searchFTS(db, '"quoted" * ^ ~')).not.toThrow();
    expect(() => searchFTS(db, 'NEAR(a, b)')).not.toThrow();
  });

  it('should return multiple results ordered by rank', () => {
    // Seed nodes with varying relevance
    seedNode(db, { content: 'machine learning basics introduction' });
    seedNode(db, { content: 'machine learning deep learning neural networks machine learning' });
    seedNode(db, { content: 'unrelated cooking recipe' });

    const results = searchFTS(db, 'machine learning');
    expect(results.length).toBeGreaterThanOrEqual(2);
    // rank is negative in BM25; lower (more negative) = better match
    // Results should be ordered by rank ascending (best first)
    for (let i = 1; i < results.length; i++) {
      expect(results[i].rank).toBeGreaterThanOrEqual(results[i - 1].rank);
    }
  });

  it('使用同一组标题、正文、标签权重返回 BM25 分数和排序', () => {
    const title = seedNode(db, { title: 'quartz', content: 'many extra words to extend the document length' });
    seedNode(db, { title: 'example', content: 'quartz' });
    seedNode(db, { content: 'another document', tags: ['quartz'] });
    const results = searchFTS(db, 'quartz');
    const weighted = db.prepare(`
      SELECT rowid, bm25(nodes_fts, 5.0, 1.0, 2.0) AS rank
      FROM nodes_fts WHERE nodes_fts MATCH 'quartz' ORDER BY rank
    `).all();
    expect(results[0].id).toBe(title.id);
    expect(results.map(({ rowid, rank }) => ({ rowid, rank }))).toEqual(weighted);
  });

  it('全文索引不可用时仍按匹配模式返回可用的行号', () => {
    const match = seedNode(db, { content: 'alpha beta' });
    seedNode(db, { content: 'alpha' });
    db.exec('DROP TABLE nodes_fts');
    const rowid = db.prepare('SELECT rowid FROM nodes WHERE id=?').pluck().get(match.id);
    expect(searchFTS(db, 'alpha beta', 10, 'and')).toEqual([{ rowid, id: match.id, content: 'alpha beta', rank: -1 }]);
  });

  it('should return empty for empty query', () => {
    seedNode(db, { content: 'some content' });
    const results = searchFTS(db, '');
    expect(results).toHaveLength(0);
  });

  it('should return empty for query that becomes empty after sanitization', () => {
    seedNode(db, { content: 'some content' });
    const results = searchFTS(db, 'AND OR NOT');
    expect(results).toHaveLength(0);
  });

  // M7 修复回归保护:archived 节点 heat=0.02 仍 > 0.01 阈值,
  // searchFTS 必须显式过滤 archived = 0,否则归档记忆会出现在搜索结果中。
  it('should not return archived nodes (M7 regression)', () => {
    const a = seedNode(db, { content: 'before archive memorable phrase quokka' });
    seedNode(db, { content: 'kept memorable phrase quokka' });

    // 归档第一条
    archiveNode(db, a.id);

    const results = searchFTS(db, 'quokka');
    // 应该只返回未归档的那一条
    expect(results).toHaveLength(1);
    expect(results[0].id).not.toBe(a.id);
  });
});

// ===== FTS triggers =====

describe('FTS triggers', () => {
  it('insert trigger: new node is immediately searchable', () => {
    seedNode(db, { content: 'synapse plasticity research' });
    const results = searchFTS(db, 'synapse');
    expect(results).toHaveLength(1);
  });

  it('update trigger: updated content is reflected in search', () => {
    const node = seedNode(db, { content: 'old searchable term xylophone' });
    expect(searchFTS(db, 'xylophone')).toHaveLength(1);

    updateNode(db, node.id, { content: 'new searchable term accordion' });

    expect(searchFTS(db, 'xylophone')).toHaveLength(0);
    expect(searchFTS(db, 'accordion')).toHaveLength(1);
  });

  it('delete trigger: deleted node is removed from search', () => {
    const node = seedNode(db, { content: 'ephemeral data dinosaur' });
    expect(searchFTS(db, 'dinosaur')).toHaveLength(1);

    db.prepare('DELETE FROM nodes WHERE id = ?').run(node.id);
    expect(searchFTS(db, 'dinosaur')).toHaveLength(0);
  });
});

// ===== rebuildFTS =====

describe('rebuildFTS', () => {
  it('should rebuild without error', () => {
    seedNode(db, { content: 'rebuild test content' });
    expect(() => rebuildFTS(db)).not.toThrow();

    // Search should still work after rebuild
    const results = searchFTS(db, 'rebuild');
    expect(results).toHaveLength(1);
  });
});

it('BM25 同分时保留原热度索引的顺序，并在截断前过滤归档结果', () => {
  seedNode(db, { content: 'fixed term', heat: 0.4 });
  const a = seedNode(db, { content: 'fixed term', heat: 0.8 });
  const b = seedNode(db, { content: 'fixed term', heat: 0.8 });
  const hidden = seedNode(db, { content: 'fixed term', heat: 1 });
  archiveNode(db, hidden.id);
  expect(searchFTS(db, 'fixed term', 2).map(row => row.id)).toEqual([a.id, b.id]);
});
