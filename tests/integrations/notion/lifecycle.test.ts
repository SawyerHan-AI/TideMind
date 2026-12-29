import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { setupTestDb, seedNode } from '../../helpers/test-db.js';
import { getNode } from '../../../src/db/nodes.js';
import { getImportProgress, isNotionSyncing, startNotionSource, stopNotionSource, stopNotionIntegration, triggerFullRescan } from '../../../src/integrations/notion/index.js';
import { getPageState, updatePageState, hasCompletedFullScan, markFullScanCompleted, recordPageFailure, listAllPendingRetry, NOTION_RETRY_MAX_ATTEMPTS } from '../../../src/integrations/notion/sync-state.js';
import { waitForBackgroundWork } from '../../../src/utils/background-work.js';

const api = vi.hoisted(() => ({
  pages: [] as Array<Record<string, unknown>>,
  search: vi.fn(), props: vi.fn(), blocks: vi.fn(), validate: vi.fn(), digest: vi.fn(),
  relation: vi.fn(), init: vi.fn(),
}));
vi.mock('../../../src/integrations/notion/api-client.js', () => ({
  getPageBlocks: api.blocks, getPageProperties: api.props, validateToken: api.validate,
  getFullRelationProperty: api.relation, getParentTitle: async () => null,
  isConfirmedNotionPageGoneError: (e: { status: number }) => e.status === 404,
  listAllPages: async function* (token: string, options: unknown) {
    await api.search(token, options);
    yield* api.pages;
  },
}));
vi.mock('../../../src/integrations/notion/initialization.js', () => ({ isNotionInitializing: api.init }));
vi.mock('../../../src/tools/digest.js', () => ({ digest: api.digest }));

const id = 'notion-lifecycle';
const uri = 'notion://fixture';
const page = { id: 'p', title: 'Fixture', lastEditedTime: '2020-01-01T00:00:00.000Z', parentType: 'workspace' };
const props = { id: 'p', properties: { title: { type: 'title', title: [{ plain_text: 'Fixture' }] } } };
const paragraph = { id: 'b', parent: { type: 'page_id', page_id: 'p' }, type: 'paragraph', paragraph: { rich_text: [{ plain_text: 'Sample body' }] } };
let db: Database.Database;
const lastSynced = () => db.prepare('SELECT last_synced FROM note_sources WHERE id=?').pluck().get(id);
const poll = async (seconds = 1) => {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
  await waitForBackgroundWork();
};
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release, wait };
}

beforeEach(() => {
  vi.useFakeTimers();
  db = setupTestDb();
  db.prepare("INSERT INTO note_sources(id,name,tool_type,path,created) VALUES(?,'fixture','notion',?,'2026-01-01')").run(id, uri);
  api.pages = [page];
  api.search.mockReset();
  api.validate.mockReset().mockResolvedValue({ valid: true });
  api.blocks.mockReset().mockResolvedValue([paragraph]);
  api.props.mockReset().mockImplementation(async (_: string, pageId: string) => ({ ...props, id: pageId }));
  api.digest.mockReset().mockImplementation(async () => ({ status: 'processed', created_nodes: [seedNode(db, { source_tool: 'notion' })] }));
  api.init.mockReset().mockReturnValue(false);
  api.relation.mockReset().mockResolvedValue(['linked']);
});
afterEach(async () => {
  await stopNotionIntegration();
  vi.useRealTimers();
  db.close();
});

it('同配置并发启动共用校验，停止和再次停止均等待在途校验', async () => {
  const block = gate();
  api.validate.mockImplementationOnce(async () => { await block.wait; return { valid: true }; });
  const first = startNotionSource(db, id, uri, 1);
  const same = startNotionSource(db, id, uri, 1);
  const stopped = vi.fn();
  const all = Promise.all([stopNotionSource(id), stopNotionIntegration()].map(p => Promise.resolve(p).then(stopped)));
  await vi.advanceTimersByTimeAsync(0);
  const countBeforeRelease = stopped.mock.calls.length;
  block.release();
  await Promise.all([first, same, all]);
  expect(api.validate).toHaveBeenCalledOnce();
  expect(countBeforeRelease).toBe(0);
  expect(stopped).toHaveBeenCalledTimes(2);
  expect(api.search).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['manual', 'initial', 'poll'])('stop 同步失活并等待 digest 补偿，随即重启不会跳过新扫描 (%s)', async kind => {
  const block = gate();
  let partial = '';
  api.digest.mockImplementationOnce(async () => {
    const node = seedNode(db, { source_tool: 'notion' });
    partial = node.id;
    await block.wait;
    return { status: 'processed', created_nodes: [node] };
  });
  if (kind === 'poll') markFullScanCompleted(db, id);
  const running = kind === 'manual' ? triggerFullRescan(db, id, uri) : startNotionSource(db, id, uri, 1);
  await vi.advanceTimersByTimeAsync(kind === 'poll' ? 1000 : 0);
  const stopped = vi.fn();
  const draining = Promise.resolve(stopNotionSource(id)).then(() => {
    stopped(getNode(db, partial)?.is_superseded, getPageState(db, page.id, id));
  });
  const progress = getImportProgress(id);
  const start = startNotionSource(db, id, 'notion://replacement', 1);
  await vi.advanceTimersByTimeAsync(0);
  const early = { stopped: stopped.mock.calls.length, validations: api.validate.mock.calls.length };
  block.release();
  await Promise.all([running, draining, start]);
  await poll(kind === 'poll' ? 1 : 0);
  expect(progress.phase).toBe('idle');
  expect(early).toEqual({ stopped: 0, validations: kind === 'manual' ? 0 : 1 });
  expect(stopped).toHaveBeenCalledWith(1, null);
  expect(api.search.mock.calls.map(([token]) => token)).toEqual(['fixture', 'replacement']);
  expect(isNotionSyncing(id)).toBe(false);
  expect(getPageState(db, page.id, id)?.node_ids).toHaveLength(1);
  expect(listAllPendingRetry(db, id)).toEqual([]);
});

it('替换配置等待旧请求结束，重复停止可取消尚未开始校验的新配置', async () => {
  const block = gate();
  api.search.mockImplementationOnce(() => block.wait);
  await startNotionSource(db, id, uri, 1);
  await vi.advanceTimersByTimeAsync(0);
  const replaced = startNotionSource(db, id, 'notion://replacement', 2);
  const stopped = stopNotionIntegration();
  block.release();
  await Promise.all([replaced, stopped]);
  await poll(3);
  expect(api.validate).toHaveBeenCalledOnce();
  expect(api.search).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  expect(lastSynced()).toBeNull();
});

it('周期扫描补回迟到的旧页和早于水位的修改，跳过内容未变的后续轮次', async () => {
  markFullScanCompleted(db, id);
  db.prepare("UPDATE note_sources SET last_synced = '2026-01-01T00:00:00.000Z'").run();
  const old = seedNode(db);
  updatePageState(db, 'updated', 'v1', '2019-01-01', 'page', [old.id], id);
  api.pages = [page, { ...page, id: 'updated' }];
  await startNotionSource(db, id, uri, 1);
  await poll(3);
  expect(api.props.mock.calls.map(([, pageId]) => pageId)).toEqual(['p', 'updated']);
  expect(getPageState(db, 'p', id)?.node_ids).toHaveLength(1);
  expect(getNode(db, old.id)?.is_superseded).toBe(1);
});

it('周期扫描不反复拉取空页，搜索暂时缺失后可重新识别', async () => {
  markFullScanCompleted(db, id);
  api.blocks.mockResolvedValue([]);
  await startNotionSource(db, id, uri, 1);
  await poll(3);
  expect(api.blocks).toHaveBeenCalledOnce();
  expect(api.digest).not.toHaveBeenCalled();
  api.pages = [];
  await poll();
  api.pages = [page];
  api.blocks.mockResolvedValue([paragraph]);
  await poll();
  expect(api.digest).toHaveBeenCalledOnce();
});

it('一轮搜索失败后重新完成首次全量，并在持续增量变更时按周期确认删除', async () => {
  api.search.mockRejectedValueOnce(new Error('incomplete search'));
  await startNotionSource(db, id, uri, 1);
  await poll(0);
  expect(lastSynced()).toBeNull();
  expect(hasCompletedFullScan(db, id)).toBe(false);
  await poll();
  expect(hasCompletedFullScan(db, id)).toBe(true);
  const old = seedNode(db);
  updatePageState(db, 'gone', 'old', '2020-01-01', 'page', [old.id], id);
  api.props.mockImplementation(async (_: string, pageId: string) => {
    if (pageId === 'gone') throw Object.assign(new Error('not found'), { status: 404 });
    return props;
  });
  api.pages = [{ ...page, lastEditedTime: '2099-01-01' }];
  await poll(10);
  expect(api.search).toHaveBeenCalledTimes(12);
  expect(getNode(db, old.id)?.archived).toBe(1);
});

it('达到重试上限的旧页不会在重叠窗口反复重试，手动重扫可恢复', async () => {
  markFullScanCompleted(db, id);
  api.pages = [{ ...page, lastEditedTime: new Date().toISOString() }];
  for (let i = 0; i < NOTION_RETRY_MAX_ATTEMPTS; i++) recordPageFailure(db, page.id, id, 'fixture');
  await startNotionSource(db, id, uri, 1);
  await poll();
  expect(api.props).not.toHaveBeenCalled();
  await triggerFullRescan(db, id, uri);
  expect(api.props).toHaveBeenCalledOnce();
  expect(listAllPendingRetry(db, id)).toEqual([]);
});

it('关系分页失败不能提交截断快照，恢复后引用尾部变化也能更新版本', async () => {
  const relation = { type: 'relation', id: 'r', has_more: true, relation: [{ id: 'first' }] };
  api.props.mockResolvedValue({ ...props, properties: { ...props.properties, relation } });
  api.relation.mockRejectedValueOnce(new Error('incomplete relation'));
  await triggerFullRescan(db, id, uri);
  expect(getPageState(db, page.id, id)).toBeNull();
  expect(listAllPendingRetry(db, id)).toHaveLength(1);
  await triggerFullRescan(db, id, uri);
  const first = getPageState(db, page.id, id);
  expect(first?.node_ids).toHaveLength(1);
  api.relation.mockResolvedValueOnce(['changed-tail']);
  api.pages = [{ ...page, lastEditedTime: '2021-01-01' }];
  await triggerFullRescan(db, id, uri);
  expect(getPageState(db, page.id, id)?.content_hash).not.toBe(first?.content_hash);
  expect(db.prepare('SELECT target_page_id FROM notion_pending_relations').pluck().all()).toEqual(['changed-tail']);
});

it('初始化中手动重扫会明确拒绝，不重置进行中的进度', async () => {
  api.init.mockReturnValue(true);
  await expect(triggerFullRescan(db, id, uri)).rejects.toThrow(/Sync in progress/);
  expect(api.search).not.toHaveBeenCalled();
});

it('手动重扫确认旧页已移除后，相同版本重新共享时下一轮可以恢复', async () => {
  await startNotionSource(db, id, uri, 1);
  await poll(0);
  const old = getPageState(db, page.id, id)!;
  api.pages = [];
  api.props.mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 404 }));
  await triggerFullRescan(db, id, uri);
  expect(getPageState(db, page.id, id)).toBeNull();
  api.pages = [page];
  await poll();
  const restored = getPageState(db, page.id, id);
  expect(restored?.node_ids).toHaveLength(1);
  expect(restored?.node_ids).not.toEqual(old.node_ids);
});

it('明确的 401 终止启动，同配置仍可重试，瞬时网络抖动继续轮询', async () => {
  api.validate.mockResolvedValueOnce({ valid: false });
  await expect(startNotionSource(db, id, uri, 1)).rejects.toThrow(/401/);
  expect(api.search).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  api.validate.mockRejectedValueOnce(new Error('network error'));
  await startNotionSource(db, id, uri, 1);
  await startNotionSource(db, id, uri, 1);
  await poll();
  expect(api.validate).toHaveBeenCalledTimes(2);
  expect(api.search).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(1);
});

it('写入水位失败不遗留首次完成标记，重扫复用已提交的页面', async () => {
  db.exec("CREATE TRIGGER fail_scan BEFORE UPDATE OF last_synced ON note_sources BEGIN SELECT RAISE(ABORT,'write failed'); END");
  await expect(triggerFullRescan(db, id, uri)).rejects.toThrow('write failed');
  expect(hasCompletedFullScan(db, id)).toBe(false);
  expect(lastSynced()).toBeNull();
  db.exec('DROP TRIGGER fail_scan');
  await triggerFullRescan(db, id, uri);
  expect(api.digest).toHaveBeenCalledOnce();
  expect(hasCompletedFullScan(db, id)).toBe(true);
});

it('保存重试记录失败不推进扫描水位，重试仍能拿到页面', async () => {
  db.exec("CREATE TRIGGER fail_retry BEFORE INSERT ON notion_pending_retry BEGIN SELECT RAISE(ABORT,'write failed'); END");
  api.blocks.mockRejectedValueOnce(new Error('read failed'));
  await expect(triggerFullRescan(db, id, uri)).rejects.toThrow('write failed');
  expect(hasCompletedFullScan(db, id)).toBe(false);
  expect(lastSynced()).toBeNull();
  db.exec('DROP TRIGGER fail_retry');
  await triggerFullRescan(db, id, uri);
  expect(api.digest).toHaveBeenCalledOnce();
});

it('停止所有来源后也清除已完成的独立手动重扫进度', async () => {
  await triggerFullRescan(db, id, uri);
  expect(getImportProgress(id).phase).toBe('done');
  const stopping = stopNotionIntegration();
  expect(getImportProgress(id).phase).toBe('idle');
  await stopping;
});

it('搜索尚未移除已归档页面时，以单页状态为准，不再导入正文', async () => {
  api.props.mockResolvedValueOnce({ ...props, archived: true });
  await triggerFullRescan(db, id, uri);
  expect(api.blocks).not.toHaveBeenCalled();
  expect(api.digest).not.toHaveBeenCalled();
  expect(getPageState(db, page.id, id)).toBeNull();
});

it('搜索结果领先于属性快照时，维持旧状态并排队重读', async () => {
  const n = seedNode(db);
  updatePageState(db, page.id, 'old', '2019-01-01', 'page', [n.id], id);
  api.props.mockResolvedValueOnce({ ...props, last_edited_time: '2019-01-01T00:00:00.000Z' });
  await triggerFullRescan(db, id, uri);
  expect(getPageState(db, page.id, id)?.node_ids).toEqual([n.id]);
  expect(listAllPendingRetry(db, id)).toHaveLength(1);
  await startNotionSource(db, id, uri, 1);
  await poll();
  expect(getNode(db, n.id)?.is_superseded).toBe(1);
  expect(listAllPendingRetry(db, id)).toHaveLength(0);
});

it('等待单页删除确认期间同步版本已变化时，过期的 404 不能删除新版本', async () => {
  api.pages = [];
  const first = seedNode(db);
  const current = seedNode(db);
  updatePageState(db, page.id, 'old', '2020-01-01', 'page', [first.id], id);
  api.props.mockImplementationOnce(async () => {
    updatePageState(db, page.id, 'new', '2020-02-01', 'page', [current.id], id);
    throw Object.assign(new Error('gone'), { status: 404 });
  });
  await triggerFullRescan(db, id, uri);
  expect(getPageState(db, page.id, id)?.node_ids).toEqual([current.id]);
  expect(getNode(db, current.id)?.archived).toBe(0);
});
