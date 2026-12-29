/**
 * editNode flow 集成测试
 *
 * 覆盖客户端 `write:editNode` IPC 的核心流程：
 *   digest(new content + new title) → supersedeNode(old, new)
 *
 * 验证标题可编辑后的端到端行为：
 * - 新节点同时携带新 title 和新 content
 * - 旧节点被标记 superseded
 * - 链接正确迁移到新节点
 * - 只改 title 或只改 content 都走同一条路径
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { handlers, electron, vectors } = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => Promise<{ success: boolean; newNodeId?: string; error?: string }>>();
  const electron = { ipcMain: { handle: (key: string, fn: (...args: unknown[]) => Promise<{ success: boolean }>) => handlers.set(key, fn) } };
  return { handlers, electron, vectors: { enabled: false, insert: vi.fn(), nearest: vi.fn() } };
});
vi.mock('electron', () => electron);
vi.mock('../../client/node_modules/electron/index.js', () => electron);
vi.mock('../../src/db/vectors.js', async importActual => ({
  ...await importActual<typeof import('../../src/db/vectors.js')>(),
  insertSegmentVectors: vectors.insert,
  getVectorForNode: () => new Float32Array([1, 0, 0]),
  searchVectors: vectors.nearest,
}));

vi.mock('../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, _param: string, fallback: number) => fallback,
  getPrompt: () => '',
  getLLMOptions: () => ({}),
  renderUserPrompt: () => 'test',
  loadStrategies: () => {},
  getStrategy: () => null,
}));

vi.mock('../../src/stream/writer.js', () => ({
  appendToStream: vi.fn().mockReturnValue('stream:test:1'),
}));

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    general: { data_dir: '/tmp/test-eb', user_name: 'tester' },
    anthropic: { api_key: 'test-key' },
    vertex: { project_id: '', region: 'us-central1' },
    ollama: { url: 'http://localhost:11434' },
    gemini: { api_key: '' },
    llm: { provider: 'anthropic', standard_model: 'test', heavy_model: 'test' },
    embedding: { provider: 'vertex', model: 'gemini-embedding-001', dimensions: 3072 },
    search: {},
    metabolism: {},
    gates: {},
    sources: {},
  }),
  getDataDir: () => '/tmp/test-eb',
  isLlmConfigured: () => true,
}));

vi.mock('../../src/db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/connection.js')>();
  return { ...actual, isVecLoaded: () => vectors.enabled };
});

vi.mock('../../src/llm/client.js', () => ({
  callLLM: vi.fn().mockResolvedValue(''),
}));

vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode, seedLink } from '../helpers/test-db.js';
import { registerWriteHandlers } from '../../client/electron/ipc/write.js';
import { callLLM } from '../../src/llm/client.js';
import { appendToStream } from '../../src/stream/writer.js';
import { getNode } from '../../src/db/nodes.js';
import { getLinksFrom, getLinksTo } from '../../src/db/links.js';
let db: Database.Database;
beforeEach(() => {
  vi.clearAllMocks();
  vectors.enabled = false;
  vectors.insert.mockReset().mockResolvedValue(1);
  vectors.nearest.mockReset().mockReturnValue([]);
  db = setupTestDb();
  registerWriteHandlers(db);
});
afterEach(() => db.close());

function editNode(...args: unknown[]) {
  return handlers.get('write:editNode')!(null, ...args);
}

describe('editNode flow (digest + supersede with title)', () => {
  it('同时改 title 和 content 时，新节点携带新值且旧节点被 supersede', async () => {
    const oldNode = seedNode(db, {
      title: '旧标题',
      content: '旧的正文内容，足够长以通过质量门控',
    });

    const res = await editNode(
      oldNode.id,
      '新的正文内容，也是足够长的',
      '新标题',
      'manual edit',
    );

    expect(res.success).toBe(true);
    expect(res.newNodeId).toBeDefined();

    const newNode = getNode(db, res.newNodeId!)!;
    expect(newNode.title).toBe('新标题');
    expect(newNode.content).toBe('新的正文内容，也是足够长的');

    // 旧节点被标记 superseded
    const updatedOld = getNode(db, oldNode.id)!;
    expect(updatedOld.is_superseded).toBe(1);
  });

  it('只改 title 不改 content 时，新节点仍然生成并 supersede 旧节点', async () => {
    const oldNode = seedNode(db, {
      title: '原标题',
      content: '这段正文保持不变，长度足够通过质量门控',
    });

    const res = await editNode(
      oldNode.id,
      oldNode.content,
      '修改后的标题',
      'title rename',
    );

    expect(res.success).toBe(true);
    const newNode = getNode(db, res.newNodeId!)!;
    expect(newNode.title).toBe('修改后的标题');
    expect(newNode.content).toBe(oldNode.content);
    expect(newNode.id).not.toBe(oldNode.id);

    const updatedOld = getNode(db, oldNode.id)!;
    expect(updatedOld.is_superseded).toBe(1);
  });

  it('只改 content 不改 title 时，新节点保留原 title', async () => {
    const oldNode = seedNode(db, {
      title: '固定标题',
      content: '旧正文内容，足够长通过门控',
    });

    const res = await editNode(
      oldNode.id,
      '全新的正文内容，同样足够长',
      '固定标题',
      'content only',
    );

    expect(res.success).toBe(true);
    const newNode = getNode(db, res.newNodeId!)!;
    expect(newNode.title).toBe('固定标题');
    expect(newNode.content).toBe('全新的正文内容，同样足够长');
  });

  it('编辑后链接迁移到新节点', async () => {
    const oldNode = seedNode(db, {
      title: '节点A',
      content: '节点A的正文内容足够长',
    });
    const other = seedNode(db, {
      title: '节点B',
      content: '节点B的正文内容足够长',
    });
    // old → other (outgoing)
    seedLink(db, oldNode.id, other.id);
    // other → old (incoming)
    seedLink(db, other.id, oldNode.id);

    const res = await editNode(
      oldNode.id,
      '节点A的新正文内容',
      '节点A改名',
      'edit with links',
    );

    expect(res.success).toBe(true);
    const newNodeId = res.newNodeId!;

    // 新节点应当承接原有的双向链接（迁移 + 一条 updates 链接指向新节点）
    const newOut = getLinksFrom(db, newNodeId);
    const newIn = getLinksTo(db, newNodeId);
    expect(newOut.some(l => l.to_id === other.id)).toBe(true);
    expect(newIn.some(l => l.from_id === other.id)).toBe(true);
  });

  it('编辑一个原本没有 title 的节点，可以补上 title', async () => {
    const oldNode = seedNode(db, {
      // 不传 title，留空
      content: '一段无标题的旧记忆内容足够长',
    });
    expect(oldNode.title).toBeNull();

    const res = await editNode(
      oldNode.id,
      oldNode.content,
      '补上的新标题',
      'add title',
    );

    expect(res.success).toBe(true);
    const newNode = getNode(db, res.newNodeId!)!;
    expect(newNode.title).toBe('补上的新标题');
  });

  it('编辑不存在的节点 ID 返回错误，不创建新节点', async () => {
    const res = await editNode(
      'nonexistent-id',
      '新内容足够长足够长',
      '新标题',
      'should fail',
    );

    expect(res.success).toBe(false);
    expect(res.error).toContain('不存在');
  });
});

describe('桌面写入必须遵守用户选中的版本和对象', () => {
  it('即使旧节点是相似度最高的候选，也保留原文和一个可见的新版本', async () => {
    const old = seedNode(db, { title: '旧标题', content: '原文中的长期计划和下一个目标' });
    vectors.enabled = true;
    vectors.nearest.mockReturnValue([{ id: old.id, distance: 0 }]);
    vi.mocked(callLLM).mockResolvedValue('错误覆盖旧稿的自动合并内容，原文中的计划');
    const saved = await editNode(old.id, '原文中的长期计划和下一个目标', '新标题', '改标题');
    expect(saved.success).toBe(true);
    expect(callLLM).not.toHaveBeenCalled();
    expect(getNode(db, old.id)).toMatchObject({ content: old.content, title: old.title, is_superseded: 1 });
    expect(getNode(db, saved.newNodeId!)).toMatchObject({ title: '新标题', archived: 0, is_superseded: 0 });
    expect(db.prepare('SELECT id FROM nodes WHERE archived=0 AND is_superseded=0').pluck().all()).toEqual([saved.newNodeId]);
  });

  it('保存时原文已改变或已被其他窗口替换，拒绝创建分叉', async () => {
    const old = seedNode(db, { content: '原始版本内容' });
    vi.mocked(appendToStream).mockImplementationOnce(async () => {
      db.prepare("UPDATE nodes SET content='并发更新保留',version=version+1 WHERE id=?").run(old.id);
      return 'stream:fixture';
    });
    expect((await editNode(old.id, '编辑器的旧稿', '修改', '')).success).toBe(false);
    expect(getNode(db, old.id)?.content).toBe('并发更新保留');
    expect(db.prepare('SELECT COUNT(*) FROM nodes').pluck().get()).toBe(1);
    const result = await editNode(old.id, '新的编辑版本', '修改', '');
    expect(result.success).toBe(true);
    expect((await editNode(old.id, '又一个旧稿', '旧窗口', '')).success).toBe(false);
    expect(db.prepare('SELECT COUNT(*) FROM nodes').pluck().get()).toBe(2);
  });

  it('窗口已经过时的保存请求不会追加原始记录或改写节点', async () => {
    const old = seedNode(db, { title: 'Before' });
    const edit = [old.id, 'Draft content', 'After', 'reason'];
    expect(old.edit_seq).toBeDefined();
    for (const [version, seq] of [[old.version + 1, old.edit_seq], [old.version, old.edit_seq! + 1]]) {
      expect(await editNode(...edit, version, seq)).toMatchObject({ success: false, error: 'edit_conflict' });
    }
    expect(appendToStream).not.toHaveBeenCalled();
    expect(getNode(db, old.id)).toMatchObject({ title: 'Before', is_superseded: 0 });
  });

  it.each(['is_tag', 'is_crystal', 'is_meta', 'is_keystone'])('手动编辑保留节点的 %s 身份', async role => {
    const old = seedNode(db, { title: 'Before' });
    db.prepare(`UPDATE nodes SET ${role} = 1 WHERE id = ?`).run(old.id);
    const saved = await editNode(old.id, 'Edited body', 'Edited title', 'reason', old.version, old.edit_seq);
    expect(saved.success).toBe(true);
    expect(getNode(db, saved.newNodeId!)).toMatchObject({ [role]: 1, is_superseded: 0 });
  });

  it('迁移失败时不遗留未关联的新版本', async () => {
    const old = seedNode(db);
    db.exec("CREATE TRIGGER fail_replace BEFORE UPDATE OF is_superseded ON nodes BEGIN SELECT RAISE(ABORT,'fixture'); END");
    const saved = await editNode(old.id, '这个版本不应残留', '标题', '失败演练');
    expect(saved.success).toBe(false);
    expect(db.prepare('SELECT id FROM nodes').pluck().all()).toEqual([old.id]);
    expect(db.prepare('SELECT COUNT(*) FROM links').pluck().get()).toBe(0);
    expect(getNode(db, old.id)?.is_superseded).toBe(0);
  });

  it('归档操作返回实际状态，删除链接只影响所选链接', async () => {
    const a = seedNode(db), b = seedNode(db);
    const selected = seedLink(db, a.id, b.id)!;
    const kept = seedLink(db, b.id, a.id)!;
    const remove = handlers.get('write:deleteLink')!;
    expect(await remove(null, selected.id)).toMatchObject({ success: true });
    expect(getLinksFrom(db, b.id).map(x => x.id)).toEqual([kept.id]);
    expect(await remove(null, selected.id)).toMatchObject({ success: false });
    const archive = handlers.get('write:archiveNode')!;
    expect(await archive(null, a.id)).toMatchObject({ success: true });
    expect(await archive(null, a.id)).toMatchObject({ success: false });
    expect(await archive(null, 'missing')).toMatchObject({ success: false });
  });
});
