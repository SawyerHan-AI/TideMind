/**
 * BM25 搜索单元测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Mock strategy loader（在所有 import 之前） ----
vi.mock('../../src/strategy/loader.js', () => ({
  getStrategyParam: (key: string, fallback: number) => fallback,
  getParam: (_strategy: string, _param: string, fallback: number) => fallback,
  getPrompt: () => '',
  loadStrategies: () => {},
  getStrategy: () => null,
}));

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode } from '../helpers/test-db.js';
import { searchBM25 } from '../../src/search/bm25.js';
import { SqliteRepository } from '../../src/db/sqlite-repository.js';

let db: Database.Database;
let repo: InstanceType<typeof SqliteRepository>;

beforeEach(() => {
  db = setupTestDb();
  repo = new SqliteRepository(db);
});

// ===== 基本搜索 =====

describe('searchBM25', () => {
  it('全文匹配及 LIKE 降级都在截取前应用类型、时间、标签与来源范围', () => {
    for (let i = 0; i < 5; i++) seedNode(db, { content: 'violet', tags: ['petal'] });
    const wanted = seedNode(db, {
      content: 'violet', type: 'idea', heat: 0.2, tags: ['Petal', 'blue'], source_tool: 'codex',
    });
    const opts = {
      limit: 1, tags: ['Petal', 'blue'], fromAgents: ['codex'], type: 'idea', createdAfter: wanted.created,
    };
    const find = () => searchBM25(repo, 'violet', opts).map(r => r.node.id);
    expect(find()).toEqual([wanted.id]);
    db.exec('DROP TABLE nodes_fts');
    expect(find()).toEqual([wanted.id]);
    expect(searchBM25(repo, 'violet', { ...opts, tags: ['petal'] })).toEqual([]);
  });

  it('should return results matching the query', () => {
    seedNode(db, { content: 'quantum physics breakthrough discovery' });
    seedNode(db, { content: 'classical music composition theory' });

    const results = searchBM25(repo, 'quantum');
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results[0].node.content).toContain('quantum');
    expect(results[0].source).toBe('bm25');
  });

  it('should return normalized scores in [0,1] with best=1.0', () => {
    seedNode(db, { content: 'algorithm optimization benchmark performance' });
    seedNode(db, { content: 'algorithm design patterns' });
    seedNode(db, { content: 'unrelated gardening tips' });

    const results = searchBM25(repo, 'algorithm');
    expect(results.length).toBeGreaterThanOrEqual(2);

    // Best result should have score 1.0
    expect(results[0].score).toBe(1.0);

    // All scores should be in [0, 1]
    for (const r of results) {
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(1);
    }
  });

  it('should return score 1.0 when only one result exists', () => {
    seedNode(db, { content: 'zygomorphic flower symmetry' });

    const results = searchBM25(repo, 'zygomorphic');
    expect(results).toHaveLength(1);
    // range === 0 => score = 1.0
    expect(results[0].score).toBe(1.0);
  });

  it('should filter by type', () => {
    seedNode(db, { content: 'serverless deployment strategy', type: 'fact' });
    seedNode(db, { content: 'serverless architecture overview', type: 'idea' });

    const results = searchBM25(repo, 'serverless', { type: 'fact' });
    expect(results).toHaveLength(1);
    expect(results[0].node.type).toBe('fact');
  });

  it('should filter by type', () => {
    seedNode(db, { content: 'refactoring methodology guide', type: 'fact' });
    seedNode(db, { content: 'refactoring improvement idea', type: 'idea' });

    const results = searchBM25(repo, 'refactoring', { type: 'idea' });
    expect(results).toHaveLength(1);
    expect(results[0].node.type).toBe('idea');
  });

  it('should exclude archived nodes', () => {
    const node = seedNode(db, { content: 'ephemeral temporary data' });
    seedNode(db, { content: 'ephemeral cloud computing' });

    // Archive the first node directly
    db.prepare('UPDATE nodes SET heat = 0.005 WHERE id = ?').run(node.id);

    const results = searchBM25(repo, 'ephemeral');
    expect(results).toHaveLength(1);
    expect(results[0].node.id).not.toBe(node.id);
  });

  it('should respect limit parameter', () => {
    for (let i = 0; i < 10; i++) {
      seedNode(db, { content: `concurrent processing worker ${i}` });
    }

    const results = searchBM25(repo, 'concurrent', { limit: 3 });
    expect(results.length).toBeLessThanOrEqual(3);
  });

  it('should return empty array when no results match', () => {
    seedNode(db, { content: 'hello world programming' });

    const results = searchBM25(repo, 'xylophone');
    expect(results).toEqual([]);
  });

  it('should not crash on special characters', () => {
    seedNode(db, { content: 'normal content here' });

    // FTS5 special characters should be safely escaped
    expect(() => searchBM25(repo, '(foo) AND "bar" [baz]')).not.toThrow();
    expect(() => searchBM25(repo, '***')).not.toThrow();
    expect(() => searchBM25(repo, 'hello:world^2~3')).not.toThrow();
    expect(() => searchBM25(repo, '')).not.toThrow();

    const empty = searchBM25(repo, '');
    expect(empty).toEqual([]);
  });

  it('should combine type and excludeMeta filters', () => {
    seedNode(db, { content: 'kubernetes orchestration cluster', type: 'fact' });
    seedNode(db, { content: 'kubernetes deployment idea', type: 'idea' });
    seedNode(db, { content: 'kubernetes meta info', type: 'meta' });

    const results = searchBM25(repo, 'kubernetes', { type: 'fact', excludeMeta: true });
    expect(results).toHaveLength(1);
    expect(results[0].node.type).toBe('fact');
  });
});
