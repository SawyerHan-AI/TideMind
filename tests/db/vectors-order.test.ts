import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { expect, it } from 'vitest';
import { ensureSchema } from '../../src/db/schema.js';
import { nodeFilterSql } from '../../src/db/node-filter.js';
import type { SearchFilter } from '../../src/db/repository.js';
import { activateVectorRuntime, commitVectorBundle } from '../../src/db/vector-cache-store.js';
import { ELIGIBLE_VECTOR_SEGMENTS_SQL, registerVectorInputFunction } from '../../src/db/vector-query.js';
import { searchVectors } from '../../src/db/vectors.js';
import { createVectorBundle } from '../../src/embedding/bundle-contract.js';
import { segmentForEmbedding } from '../../src/embedding/input-contract.js';
import { selectEmbeddingProfile } from '../../src/embedding/profile.js';
import { stampVector } from '../../src/embedding/vector-space.js';
import type { AppConfig } from '../../src/types.js';

it('keeps exact KNN tie order across heat changes, multiple segments and selective filters', () => {
  const db = new Database(':memory:');
  try {
    ensureSchema(db);
    db.loadExtension(sqliteVec.getLoadablePath());
    registerVectorInputFunction(db);
    const selection = selectEmbeddingProfile({ embedding: { provider: 'gemini', dimensions: 3 } } as AppConfig, 'fixture');
    const runtime = activateVectorRuntime(db, { selection, accountId: null, syncEnabled: false, backgroundBuilder: true });
    const query = stampVector(new Float32Array([1, 0, 0]), runtime);
    const owners = new Map<string, string>();
    const insert = db.prepare(`INSERT INTO nodes(id,type,heat,is_meta,content,created,updated)
      VALUES (?,?,?,?,?,datetime('now'),datetime('now'))`);
    db.transaction(() => {
      for (let i = 0; i < 72; i++) {
        const node = { id: '笔记#' + ((i * 31) % 72), content: 'x'.repeat(i % 2 ? 900 : 30) };
        insert.run(node.id, i % 4 ? 'fact' : 'idea', (i * 13 % 90 + 3) / 100, i % 5 ? 0 : 1, node.content);
        const vectors = segmentForEmbedding(node.content).map((_, index) => {
          owners.set(node.id + '#' + index, node.id);
          return i % 3 ? query : new Float32Array([0, 1, 0]);
        });
        expect(commitVectorBundle(db, createVectorBundle(node, selection.profile, vectors), runtime, false)).toBe(true);
      }
    })();

    // Use the original, fully filtered MATCH query as the ordering oracle.
    const compare = (filter: SearchFilter) => {
      const { conditions, params } = nodeFilterSql(db, filter, 'n');
      const where = conditions.length ? ' AND ' + conditions.join(' AND ') : '';
      const rows = db.prepare(`
        SELECT id, distance FROM nodes_vec WHERE embedding MATCH ?
          AND id IN (${ELIGIBLE_VECTOR_SEGMENTS_SQL}${where}) ORDER BY distance LIMIT 18
      `).all(Buffer.from(query.buffer), selection.id, ...params) as { id: string; distance: number }[];
      const expected = new Map<string, number>();
      for (const row of rows) {
        const owner = owners.get(row.id)!;
        if (!expected.has(owner)) expected.set(owner, row.distance);
      }
      const top = [...expected].slice(0, 6).map(([id, distance]) => ({ id, distance }));
      expect(top).toHaveLength(6);
      expect(searchVectors(db, query, 6, filter)).toEqual(top);
      expect(searchVectors(db, query, 6, filter)).toEqual(top);
    };
    compare({});
    db.exec('UPDATE nodes SET heat=1-heat; UPDATE nodes SET archived=1 WHERE rowid%7=0');
    compare({});
    compare({ is_meta: false });
    compare({ type: 'idea' });
    db.exec('BEGIN; UPDATE nodes SET archived=0');
    compare({ is_meta: false });
    db.exec('ROLLBACK');
    compare({});
  } finally { db.close(); }
});
