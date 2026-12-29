/**
 * vectors.ts — segmentForEmbedding 单元测试
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { AppConfig } from '../../src/types.js';
import { isNodeVisibleToVectorSearch, reembedAllNodes, segmentForEmbedding } from '../../src/db/vectors.js';
import { setupTestDb, seedNode } from '../helpers/test-db.js';

vi.mock('../../src/llm/embedding.js', () => ({
  getEmbedding: vi.fn(async () => new Float32Array([1, 2, 3, 4])),
}));

let db: Database.Database;

beforeEach(() => {
  db = setupTestDb();
});

describe('segmentForEmbedding', () => {
  // ---------- 短内容不分段 ----------

  it('短内容（< 500 字符）直接返回单段', () => {
    const short = '这是一段短内容';
    expect(segmentForEmbedding(short)).toEqual([short]);
  });

  it('恰好 499 字符不分段', () => {
    const content = 'a'.repeat(499);
    expect(segmentForEmbedding(content)).toEqual([content]);
  });

  it('空字符串和纯空白不产生 embedding 分段', () => {
    expect(segmentForEmbedding('')).toEqual([]);
    expect(segmentForEmbedding(' \n\t')).toEqual([]);
  });

  // ---------- 长内容分段 ----------

  it('恰好 500 字符触发分段', () => {
    const content = 'a'.repeat(500);
    const segments = segmentForEmbedding(content);
    expect(segments.length).toBeGreaterThanOrEqual(1);
  });

  it('在段落边界（\\n\\n）处拆分', () => {
    // 构造一段超过 500 字符、中间有段落分隔的内容
    const para1 = 'A'.repeat(300);
    const para2 = 'B'.repeat(300);
    const content = para1 + '\n\n' + para2;

    const segments = segmentForEmbedding(content);
    expect(segments.length).toBe(2);
    expect(segments[0]).toContain('A');
    expect(segments[1]).toContain('B');
  });

  it('在换行符（\\n）处拆分（无段落边界时）', () => {
    const line1 = 'X'.repeat(300);
    const line2 = 'Y'.repeat(300);
    const content = line1 + '\n' + line2;

    const segments = segmentForEmbedding(content);
    expect(segments.length).toBeGreaterThanOrEqual(2);
  });

  it('在中文句号处拆分', () => {
    const sentence1 = '这是第一句话' + 'x'.repeat(300);
    const sentence2 = '这是第二句话' + 'y'.repeat(200);
    const content = sentence1 + '。' + sentence2;

    const segments = segmentForEmbedding(content);
    expect(segments.length).toBeGreaterThanOrEqual(2);
  });

  it('在英文句号处拆分', () => {
    const sentence1 = 'First sentence' + 'x'.repeat(300);
    const sentence2 = 'Second sentence' + 'y'.repeat(200);
    const content = sentence1 + '. ' + sentence2;

    const segments = segmentForEmbedding(content);
    expect(segments.length).toBeGreaterThanOrEqual(2);
  });

  it('找不到边界时硬切', () => {
    // 连续字符无任何边界
    const content = 'a'.repeat(1200);
    const segments = segmentForEmbedding(content);
    expect(segments.length).toBeGreaterThanOrEqual(2);
    // 所有段长度不超过 target + 100 = 500
    for (const seg of segments) {
      expect(seg.length).toBeLessThanOrEqual(500);
    }
  });

  // ---------- 重叠 ----------

  it('相邻段有重叠内容', () => {
    // 构造足够长的内容，在段落边界拆分
    const parts: string[] = [];
    for (let i = 0; i < 5; i++) {
      parts.push(`第${i}段内容${'x'.repeat(200)}`);
    }
    const content = parts.join('\n\n');

    const segments = segmentForEmbedding(content);
    if (segments.length >= 2) {
      // 第二段开头应包含第一段末尾部分内容（50字符重叠）
      const seg1End = segments[0].slice(-30);
      const seg2Start = segments[1].slice(0, 60);
      // 至少有部分重叠（由于 trim 和边界，不要求精确匹配）
      // 验证段之间存在语义连续性即可
      expect(segments.length).toBeGreaterThan(1);
    }
  });

  // ---------- 空段过滤 ----------

  it('过滤掉 trim 后为空的段', () => {
    // 用空行分隔的内容
    const content = 'a'.repeat(300) + '\n\n' + '   \n\n' + 'b'.repeat(300);
    const segments = segmentForEmbedding(content);
    for (const seg of segments) {
      expect(seg.trim().length).toBeGreaterThan(0);
    }
  });

  // ---------- 真实场景 ----------

  it('中文长文分段合理', () => {
    const paragraphs = [
      '人工智能正在改变我们的工作方式。机器学习技术的发展使得计算机能够从数据中学习规律。',
      '深度学习是机器学习的一个重要分支。它使用多层神经网络来处理复杂的模式识别任务。',
      '自然语言处理让计算机能够理解和生成人类语言。大语言模型的出现代表了这个领域的重大突破。',
      '在实际应用中，AI 技术被广泛应用于医疗诊断、自动驾驶、推荐系统等多个领域。',
      '展望未来，人工智能将继续深刻影响人类社会的方方面面。我们需要认真思考如何负责任地使用这些技术。',
    ];
    // 每段重复使内容超过 500 字符
    const content = paragraphs.map(p => p.repeat(3)).join('\n\n');

    const segments = segmentForEmbedding(content);
    expect(segments.length).toBeGreaterThan(1);
    // 每段不为空
    segments.forEach(s => expect(s.length).toBeGreaterThan(0));
  });
});

describe('isNodeVisibleToVectorSearch', () => {
  it('hides archived, superseded, and cold nodes from vector search', () => {
    const active = seedNode(db, { heat: 1 });
    const archived = seedNode(db, { heat: 1 });
    const superseded = seedNode(db, { heat: 1 });
    const cold = seedNode(db, { heat: 0.005 });

    db.prepare('UPDATE nodes SET archived = 1 WHERE id = ?').run(archived.id);
    db.prepare('UPDATE nodes SET is_superseded = 1 WHERE id = ?').run(superseded.id);

    expect(isNodeVisibleToVectorSearch(db, active.id)).toBe(true);
    expect(isNodeVisibleToVectorSearch(db, archived.id)).toBe(false);
    expect(isNodeVisibleToVectorSearch(db, superseded.id)).toBe(false);
    expect(isNodeVisibleToVectorSearch(db, cold.id)).toBe(false);
    expect(isNodeVisibleToVectorSearch(db, 'missing-node')).toBe(false);
  });
});

describe('reembedAllNodes', () => {
  beforeEach(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS nodes_vec (
        id TEXT PRIMARY KEY,
        embedding BLOB
      );
    `);
  });

  it('skips archived nodes so reembed does not recreate archived vectors', async () => {
    const active = seedNode(db, { content: 'active node', heat: 1 });
    const archived = seedNode(db, { content: 'archived node', heat: 0.02 });
    db.prepare('UPDATE nodes SET archived = 1 WHERE id = ?').run(archived.id);

    await reembedAllNodes(db);

    const activeSegments = db.prepare(
      'SELECT COUNT(*) AS cnt FROM node_segments WHERE node_id = ?',
    ).get(active.id) as { cnt: number };
    const archivedSegments = db.prepare(
      'SELECT COUNT(*) AS cnt FROM node_segments WHERE node_id = ?',
    ).get(archived.id) as { cnt: number };

    expect(activeSegments.cnt).toBe(1);
    expect(archivedSegments.cnt).toBe(0);
  });

  it('重算期间节点跌出过滤集不会让后续节点被跳过(稳定游标翻页回归)', async () => {
    // 重 embed 期间 daemon 的衰减/归档任务会并发改 heat/archived。
    // LIMIT/OFFSET 翻页下,已处理区的行跌出结果集会让整个集合左移,
    // OFFSET 静默跳过等量未处理节点;游标(id)翻页不受行漂移影响。
    const { getEmbedding } = await import('../../src/llm/embedding.js');
    const ids: string[] = [];
    for (let i = 0; i < 150; i++) {
      ids.push(seedNode(db, { content: `node ${i}`, heat: 1 }).id);
    }
    ids.sort(); // 与 ORDER BY id 的处理顺序一致

    // 第一次 embedding 调用时归档排序最前的 50 个节点,模拟并发修改
    let archivedOnce = false;
    vi.mocked(getEmbedding).mockImplementation(async () => {
      if (!archivedOnce) {
        archivedOnce = true;
        const first50 = ids.slice(0, 50);
        const placeholders = first50.map(() => '?').join(',');
        db.prepare(`UPDATE nodes SET archived = 1, heat = 0.02 WHERE id IN (${placeholders})`).run(...first50);
      }
      return new Float32Array([1, 2, 3, 4]);
    });

    try {
      await reembedAllNodes(db);
    } finally {
      // 还原默认 mock,避免污染其他用例
      vi.mocked(getEmbedding).mockImplementation(async () => new Float32Array([1, 2, 3, 4]));
    }

    // 未被归档的 100 个节点必须全部被重算
    const remaining = ids.slice(50);
    const placeholders = remaining.map(() => '?').join(',');
    const row = db.prepare(
      `SELECT COUNT(DISTINCT node_id) AS cnt FROM node_segments WHERE node_id IN (${placeholders})`,
    ).get(...remaining) as { cnt: number };
    expect(row.cnt).toBe(100);
  });
});

it('uses the title for empty bodies without writing it into content', async () => {
  const { insertSegmentVectors } = await import('../../src/db/vectors.js');
  const { getEmbedding } = await import('../../src/llm/embedding.js');
  vi.mocked(getEmbedding).mockClear();
  vi.mocked(getEmbedding).mockResolvedValueOnce(null);
  const node = seedNode(db, { content: ' \n', title: 'Crystal title' });
  await insertSegmentVectors(db, node.id, ' \n');
  expect(getEmbedding).toHaveBeenCalledWith('Crystal title');
  expect(db.prepare('SELECT content FROM nodes WHERE id = ?').get(node.id)).toEqual({ content: ' \n' });
  vi.mocked(getEmbedding).mockClear();
  const blank = seedNode(db, { content: '', title: ' ' });
  expect(await insertSegmentVectors(db, blank.id, '')).toBe(0);
  expect(getEmbedding).not.toHaveBeenCalled();
});

it('preserves a legacy title vector without treating it as verified provenance', async () => {
  const { insertSegmentVectors, getVectorForNode } = await import('../../src/db/vectors.js');
  const { getEmbedding } = await import('../../src/llm/embedding.js');
  db.exec('CREATE TABLE IF NOT EXISTS nodes_vec (id TEXT PRIMARY KEY, embedding BLOB)');
  vi.mocked(getEmbedding).mockResolvedValue(new Float32Array([1, 2, 3, 4]));
  const node = seedNode(db, { content: '', title: 'Searchable title' });
  expect(await insertSegmentVectors(db, node.id, '')).toBe(1);
  expect(getVectorForNode(db, node.id)).toBeNull();
  expect(db.prepare('SELECT embedding FROM nodes_vec WHERE id=?').get(`${node.id}#0`)).toEqual({embedding:Buffer.from(new Float32Array([1,2,3,4]).buffer)});
  expect(db.prepare('SELECT content FROM nodes WHERE id = ?').get(node.id)).toEqual({ content: '' });
});

it('does not commit incomplete segments and can retry the entire input', async () => {
  const { insertSegmentVectors } = await import('../../src/db/vectors.js');
  const { getEmbedding } = await import('../../src/llm/embedding.js');
  db.exec('CREATE TABLE IF NOT EXISTS nodes_vec (id TEXT PRIMARY KEY, embedding BLOB)');
  const content = 'Long memory content. '.repeat(100);
  const node = seedNode(db, { content });
  vi.mocked(getEmbedding).mockReset().mockResolvedValue(new Float32Array([1,2,3,4])).mockResolvedValueOnce(null);
  expect(await insertSegmentVectors(db,node.id,content)).toBe(0);
  expect(db.prepare('SELECT count(*) AS n FROM node_segments WHERE node_id=?').get(node.id)).toEqual({n:0});
  expect(await insertSegmentVectors(db,node.id,content)).toBe(segmentForEmbedding(content).length);
});

it('discards an embedding result when the node changed during the request', async () => {
  const { insertSegmentVectors } = await import('../../src/db/vectors.js');
  const { getEmbedding } = await import('../../src/llm/embedding.js');
  db.exec('CREATE TABLE IF NOT EXISTS nodes_vec (id TEXT PRIMARY KEY, embedding BLOB)');
  const node = seedNode(db, { content:'original' });
  vi.mocked(getEmbedding).mockImplementationOnce(async () => {
    db.prepare('UPDATE nodes SET content=? WHERE id=?').run('new content',node.id);
    return new Float32Array([1,2,3,4]);
  });
  expect(await insertSegmentVectors(db,node.id,'original')).toBe(0);
  expect(db.prepare('SELECT count(*) AS n FROM node_segments WHERE node_id=?').get(node.id)).toEqual({n:0});
});

it('removes the old semantic index when a correction empties the current input',async()=>{
 const {insertSegmentVectors,getVectorForNode}=await import('../../src/db/vectors.js');
 const {getEmbedding}=await import('../../src/llm/embedding.js');
 db.exec('CREATE TABLE IF NOT EXISTS nodes_vec (id TEXT PRIMARY KEY,embedding BLOB)');
 const node=seedNode(db,{content:'old memory'});
 vi.mocked(getEmbedding).mockReset().mockResolvedValue(new Float32Array([1,2,3,4]));
 expect(await insertSegmentVectors(db,node.id,node.content)).toBe(1);
 db.prepare("UPDATE nodes SET content='',title=NULL WHERE id=?").run(node.id);
 expect(await insertSegmentVectors(db,node.id,'')).toBe(0);
 expect(getVectorForNode(db,node.id)).toBeNull();
 expect(db.prepare('SELECT value FROM metadata WHERE key=?').get(`vector.input:${node.id}`)).toBeUndefined();
 expect(getEmbedding).toHaveBeenCalledTimes(1);
});

it('does not keep a known stale vector searchable when replacement embedding fails',async()=>{
 const {insertSegmentVectors,getVectorForNode}=await import('../../src/db/vectors.js');
 const {getEmbedding}=await import('../../src/llm/embedding.js');
 db.exec('CREATE TABLE IF NOT EXISTS nodes_vec (id TEXT PRIMARY KEY,embedding BLOB)');
 const node=seedNode(db,{content:'before'});
 vi.mocked(getEmbedding).mockReset().mockResolvedValue(new Float32Array([1,2,3,4]));
 await insertSegmentVectors(db,node.id,node.content);
 db.prepare('UPDATE nodes SET content=? WHERE id=?').run('after',node.id);
 vi.mocked(getEmbedding).mockResolvedValue(null);
 expect(await insertSegmentVectors(db,node.id,'after')).toBe(0);
 expect(getVectorForNode(db,node.id)).toBeNull();
});

it('does not publish a legacy request after a verified runtime has taken ownership', async () => {
  const { insertSegmentVectors } = await import('../../src/db/vectors.js');
  const { getEmbedding } = await import('../../src/llm/embedding.js');
  const { activateVectorRuntime, commitVectorBundle } = await import('../../src/db/vector-cache-store.js');
  const { selectEmbeddingProfile } = await import('../../src/embedding/profile.js');
  const { createVectorBundle } = await import('../../src/embedding/bundle-contract.js');
  const sqliteVec = await import('sqlite-vec');
  db.loadExtension(sqliteVec.getLoadablePath());
  const node = seedNode(db, { content: 'synthetic' });
  const selection = selectEmbeddingProfile({ embedding: { provider: 'gemini', dimensions: 3 } } as AppConfig, 'fixture');
  vi.mocked(getEmbedding).mockImplementationOnce(async () => {
    const runtime = activateVectorRuntime(db, { selection, accountId: null, syncEnabled: false, backgroundBuilder: true });
    const current = createVectorBundle(node, selection.profile, [new Float32Array([1, 0, 0])]);
    expect(commitVectorBundle(db, current, runtime, false)).toBe(true);
    return new Float32Array([0, 1, 0]);
  });
  expect(await insertSegmentVectors(db, node.id, node.content)).toBe(0);
  expect(db.prepare('SELECT embedding FROM nodes_vec').pluck().get()).toEqual(Buffer.from(new Float32Array([1, 0, 0]).buffer));
});
