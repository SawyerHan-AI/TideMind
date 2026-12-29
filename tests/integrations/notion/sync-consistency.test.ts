import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { setupTestDb, seedNode } from '../../helpers/test-db.js';
import { getNode } from '../../../src/db/nodes.js';
import { getImportProgress, startNotionSource, stopNotionSource, stopNotionIntegration, triggerFullRescan } from '../../../src/integrations/notion/index.js';
import { getPageState, updatePageState, markFullScanCompleted, getPagesPendingRetry, recordPageFailure } from '../../../src/integrations/notion/sync-state.js';

vi.mock('../../../src/stream/writer.js', () => ({ appendToStream: async () => 'stream/2026-01-01.md#fixture' }));

const api = vi.hoisted(() => ({
  pages: [] as Array<Record<string, unknown>>,
  props: vi.fn(), blocks: vi.fn(), validate: vi.fn(),
}));
vi.mock('../../../src/integrations/notion/api-client.js', () => ({
  getPageBlocks: api.blocks, getPageProperties: api.props, validateToken: api.validate,
  getFullRelationProperty: async () => [], getParentTitle: async () => null,
  isConfirmedNotionPageGoneError: (e: { status: number }) => e.status === 404,
  listAllPages: async function* () { yield* api.pages; },
}));
vi.mock('../../../src/integrations/notion/initialization.js', () => ({ isNotionInitializing: () => false }));

const source = 'test-source';
const uri = 'notion://fixture';
let db: Database.Database;

beforeEach(() => {
  db = setupTestDb();
  db.prepare("INSERT INTO note_sources(id,name,tool_type,path,created) VALUES(?,'fixture','notion',?,'2026-01-01')").run(source, uri);
  api.pages = [];
  api.validate.mockReset().mockResolvedValue({ valid: true });
  api.blocks.mockReset().mockResolvedValue([]);
  api.props.mockReset().mockResolvedValue({ id: 'p', properties: { title: { type: 'title', title: [{ plain_text: 'Fixture' }] } } });
});
afterEach(() => {
  stopNotionSource(source);
  vi.useRealTimers();
  db.close();
});

it('block 读取失败的页面留在重试队列，成功后才移除', async () => {
  vi.useFakeTimers();
  api.pages = [{ id: 'p', title: 'Fixture', lastEditedTime: '2020-01-01T00:00:00Z', parentType: 'workspace' }];
  api.blocks.mockRejectedValueOnce(new Error('service temporarily unavailable'));
  recordPageFailure(db, 'p', source, 'previous failure');
  await triggerFullRescan(db, source, uri);
  expect(getImportProgress(source)).toMatchObject({ processedFiles: 0, failedFiles: 1 });
  expect(getPagesPendingRetry(db, source)).toEqual(['p']);
  expect(getPageState(db, 'p', source)).toBeNull();
  await startNotionSource(db, source, uri, 1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(api.blocks).toHaveBeenCalledTimes(2);
  expect(getPagesPendingRetry(db, source)).toEqual([]);
});

it.each(['accessible', 'transient', 'deleted', 'trash'])('搜索遗漏页面时逐页确认再清理 (%s)', async status => {
  const n = seedNode(db);
  updatePageState(db, 'p', 'old', '2026-01-01', 'page', [n.id], source);
  if (status === 'transient' || status === 'deleted') {
    api.props.mockRejectedValueOnce(Object.assign(new Error(status), { status: status === 'deleted' ? 404 : 503 }));
  } else api.props.mockResolvedValueOnce({ id: 'p', in_trash: status === 'trash' });
  await triggerFullRescan(db, source, uri);
  expect(api.props).toHaveBeenCalledOnce();
  const removed = status === 'deleted' || status === 'trash';
  expect(getNode(db, n.id)?.archived).toBe(Number(removed));
  expect(getPageState(db, 'p', source) === null).toBe(removed);
});

it.each(['one', 'all'])('校验期间停止来源后不再启动定时器 (%s)', async stop => {
  vi.useFakeTimers();
  markFullScanCompleted(db, source);
  let release!: () => void;
  api.validate.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ valid: true }); }));
  const startup = startNotionSource(db, source, uri, 1);
  if (stop === 'all') stopNotionIntegration();
  else stopNotionSource(source);
  release();
  await startup;
  expect(vi.getTimerCount()).toBe(0);
});

it('等待远端删除确认时停用，迟到的 404 不会归档节点', async () => {
  const n = seedNode(db);
  updatePageState(db, 'p', 'old', '2026-01-01', 'page', [n.id], source);
  api.props.mockImplementationOnce(async () => {
    stopNotionSource(source);
    throw Object.assign(new Error('not found'), { status: 404 });
  });
  await triggerFullRescan(db, source, uri);
  expect(getNode(db, n.id)?.archived).toBe(0);
  expect(getPageState(db, 'p', source)).not.toBeNull();
  expect(db.prepare('SELECT last_synced FROM note_sources WHERE id=?').pluck().get(source)).toBeNull();
});


it('empty blocks retire old body after a successful read but a brand new empty page is still skipped', async () => {
  const lastEditedTime = '2026-12-29T00:00:00Z';
  api.pages = [{ id: 'p', title: 'Fixture', lastEditedTime, parentType: 'workspace' }];
  api.props.mockResolvedValue({
    id: 'p', last_edited_time: lastEditedTime,
    properties: { title: { type: 'title', title: [{ plain_text: 'Fixture' }] } },
  });
  await triggerFullRescan(db, source, uri);
  expect(getPageState(db, 'p', source)).toBeNull();
  const old = seedNode(db, { content: 'The original content was deleted by the user.', source_tool: 'notion' });
  updatePageState(db, 'p', 'old-hash', '2026-01-01T00:00:00Z', 'page', [old.id], source);
  api.blocks.mockRejectedValueOnce(new Error('partial read'));
  await triggerFullRescan(db, source, uri);
  expect(getNode(db, old.id)?.is_superseded).toBe(0);
  await triggerFullRescan(db, source, uri);
  expect(getNode(db, old.id)?.is_superseded).toBe(1);
  const current = getPageState(db, 'p', source)!;
  expect(current.content_hash).not.toBe('old-hash');
  expect(current.node_ids).toHaveLength(1);
  expect(getNode(db, current.node_ids[0])).toMatchObject({ content: 'Fixture', is_superseded: 0 });
  await triggerFullRescan(db, source, uri);
  expect(getPageState(db, 'p', source)).toEqual(current);
});
