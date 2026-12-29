/**
 * CRITICAL 修复回归(审计):updateNode 的 edit_seq bump 语义 —— 代谢内容改写必须与用户编辑
 * 可区分,否则跨设备并发时本地代谢会静默覆盖用户编辑(丢数据)。
 */

import { describe, it, expect } from 'vitest';
import { setupTestDb, seedNode } from '../helpers/test-db.js';
import { updateNode, getNode } from '../../src/db/nodes.js';

function editSeq(db: ReturnType<typeof setupTestDb>, id: string): number {
  const value = getNode(db, id)?.edit_seq;
  if (typeof value !== 'number') throw new Error('SQLite fixture must have an edit_seq');
  return value;
}

describe('updateNode edit_seq bump 语义', () => {
  it('the first edit on an old row advances the effective version, not zero', () => {
    const db = setupTestDb();
    const n = seedNode(db);
    db.prepare('UPDATE nodes SET version = 8, edit_seq = 0 WHERE id = ?').run(n.id);
    updateNode(db, n.id, { content: 'a new edit' });
    expect(getNode(db, n.id)).toMatchObject({ version: 9, edit_seq: 9 });
    updateNode(db, n.id, { content: 'automatic edit' }, undefined, { skipEditSeqBump: true });
    updateNode(db, n.id, { title: 'next title' });
    expect(getNode(db, n.id)).toMatchObject({ version: 10, edit_seq: 10 });
    db.close();
  });

  it('用户编辑内容类字段(content)→ bump edit_seq', () => {
    const db = setupTestDb();
    const n = seedNode(db, { content: 'x' });
    const before = editSeq(db, n.id);
    updateNode(db, n.id, { content: 'user edited' });
    expect(editSeq(db, n.id)).toBe(before + 1);
  });

  it('CRITICAL:代谢改写(skipEditSeqBump)→ 内容改了但 edit_seq 不 bump', () => {
    const db = setupTestDb();
    const n = seedNode(db, { content: 'x' });
    const before = editSeq(db, n.id);
    updateNode(db, n.id, { content: 'metabolized' }, 'reconsolidation', { skipEditSeqBump: true });
    expect(getNode(db, n.id)!.content).toBe('metabolized'); // 内容确实改了
    expect(editSeq(db, n.id)).toBe(before); // 但 edit_seq 不动 → 用户编辑(更高 edit_seq)永远赢
  });

  it('派生字段(heat)变更 → 不 bump edit_seq', () => {
    const db = setupTestDb();
    const n = seedNode(db, { content: 'x' });
    const before = editSeq(db, n.id);
    updateNode(db, n.id, { heat: 0.5 });
    expect(editSeq(db, n.id)).toBe(before);
  });

  it('代谢 skipEditSeqBump 仍 bump version(谱系门控不受影响)', () => {
    const db = setupTestDb();
    const n = seedNode(db, { content: 'x' });
    const before = n.version;
    updateNode(db, n.id, { content: 'metabolized' }, 'reconsolidation', { skipEditSeqBump: true });
    expect(getNode(db, n.id)?.version).toBe(before + 1); // version 仍 +1(代谢谱系),只 edit_seq 因果版本不动
  });
});
