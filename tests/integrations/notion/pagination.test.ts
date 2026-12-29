import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  getFullRelationProperty, getPageBlocks, isConfirmedNotionPageGoneError, listAllPages,
  RateLimiter, validateToken,
} from '../../../src/integrations/notion/api-client.js';
import { InitAbortError } from '../../../src/integrations/shared/init-session.js';

const api = vi.hoisted(() => ({ search: vi.fn(), blocks: vi.fn(), relations: vi.fn(), options: vi.fn() }));
vi.mock('@notionhq/client', () => ({
  Client: class {
    constructor(options: unknown) { api.options(options); }
    search = api.search;
    blocks = { children: { list: api.blocks } };
    pages = { properties: { retrieve: api.relations } };
  },
}));
const token = 'fixture';
const search = async (options?: { signal: AbortSignal }) => {
  for await (const page of listAllPages(token, options)) void page;
};
const fetchers = [
  { name: '搜索', call: () => search(), mock: api.search },
  { name: '正文', call: () => getPageBlocks(token, 'p'), mock: api.blocks },
  { name: '关系', call: () => getFullRelationProperty(token, 'p', 'relation'), mock: api.relations },
];
beforeEach(() => {
  vi.spyOn(RateLimiter.prototype, 'acquire').mockResolvedValue();
  vi.useFakeTimers();
  for (const { mock } of fetchers) mock.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(fetchers)('$name 分页 has_more 缺少游标时拒绝提交', async ({ call, mock }) => {
  mock.mockResolvedValueOnce({ object: 'list', results: [], has_more: true, next_cursor: null });
  await expect(call()).rejects.toThrow(/cursor/i);
  expect(mock).toHaveBeenCalledOnce();
});

it.each(fetchers)('$name 分页遇到游标循环立即停止，避免无限请求', async ({ call, mock }) => {
  for (const cursor of ['one', 'two', 'one']) {
    mock.mockResolvedValueOnce({ object: 'list', results: [], has_more: true, next_cursor: cursor });
  }
  mock.mockResolvedValueOnce({ object: 'list', results: [], has_more: false, next_cursor: null });
  await expect(call()).rejects.toThrow(/cursor/i);
  expect(mock).toHaveBeenCalledTimes(3);
});

it('关系分页传递游标，保留所有结果', async () => {
  api.relations
    .mockResolvedValueOnce({ object: 'list', results: [{ type: 'relation', relation: { id: 'one' } }], has_more: true, next_cursor: 'next' })
    .mockResolvedValueOnce({ object: 'list', results: [{ type: 'relation', relation: { id: 'two' } }], has_more: false, next_cursor: null });
  await expect(getFullRelationProperty(token, 'p', 'relation')).resolves.toEqual(['one', 'two']);
  expect(api.relations.mock.calls[1][0].start_cursor).toBe('next');
});

it('SDK 返回有明确状态的 401 时终止校验，503 文案中的数字不改变错误分类', async () => {
  api.search.mockRejectedValueOnce(Object.assign(new Error('token is invalid'), { status: 401 }));
  await expect(validateToken(token)).resolves.toMatchObject({ valid: false });
  api.search.mockRejectedValueOnce(Object.assign(new Error('trace 401'), { status: 500 }));
  await expect(validateToken(token)).rejects.toThrow(/transient/);
  expect(isConfirmedNotionPageGoneError(Object.assign(new Error('trace 404'), { status: 503 }))).toBe(false);
});

it('正文被限流时可立即取消等待，停止后不再重试', async () => {
  api.blocks.mockRejectedValue(Object.assign(new Error('slow down'), { status: 429, headers: { 'retry-after': '60' } }));
  const ctrl = new AbortController();
  const result = getPageBlocks(token, 'p', { signal: ctrl.signal });
  const rejected = result.catch(error => error);
  await vi.advanceTimersByTimeAsync(1);
  ctrl.abort();
  await vi.runAllTimersAsync();
  expect(await rejected).toBeInstanceOf(InitAbortError);
  expect(api.blocks).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('启动校验向 SDK 的请求传递停止信号', async () => {
  const ctrl = new AbortController();
  const fetch = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetch);
  api.search.mockResolvedValueOnce({ results: [] });
  await validateToken(token, { signal: ctrl.signal });
  const clientOptions = api.options.mock.lastCall?.[0];
  await clientOptions.fetch('https://fixture.invalid/', { headers: {} });
  expect(fetch.mock.calls[0][1].signal).toBe(ctrl.signal);
});

it('正文分页出现只含 ID 的部分块时，不能当作正文被删除', async () => {
  api.blocks.mockResolvedValueOnce({
    results: [{ object: 'block', id: 'partial' }], has_more: false, next_cursor: null,
  });
  await expect(getPageBlocks(token, 'p')).rejects.toThrow(/block/i);
});

it('关系翻页中途不再返回列表时拒绝部分结果', async () => {
  api.relations
    .mockResolvedValueOnce({ object: 'list', results: [{ type: 'relation', relation: { id: 'one' } }], has_more: true, next_cursor: 'next' })
    .mockResolvedValueOnce({ object: 'property_item', type: 'relation', relation: { id: 'two' } });
  await expect(getFullRelationProperty(token, 'p', 'relation')).rejects.toThrow(/relation/i);
});

it('旧版页面只带 archived 标记时按回收站处理', async () => {
  api.search.mockResolvedValueOnce({
    results: [{ object: 'page', id: 'old', archived: true, properties: {}, parent: { type: 'workspace' } }],
    has_more: false, next_cursor: null,
  });
  const result = await listAllPages(token).next();
  expect(result.value).toMatchObject({ id: 'old', inTrash: true });
});

it('等待速率额度的请求被取消时立即结束', async () => {
  vi.restoreAllMocks();
  const limiter = new RateLimiter(1, 1);
  await limiter.acquire();
  const ctrl = new AbortController();
  const result = limiter.acquire(ctrl.signal).catch(err => err);
  ctrl.abort();
  const pending = vi.getTimerCount();
  await vi.runAllTimersAsync();
  expect(pending).toBe(0);
  expect(await result).toBeInstanceOf(InitAbortError);
});
