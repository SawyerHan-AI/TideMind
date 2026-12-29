/**
 * llm/embedding.ts 单元测试
 *
 * 测试 getEmbedding / isEmbeddingAvailable 的路由逻辑和 null 处理。
 * 所有外部调用 (fetch, google-auth-library) 被 mock。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

vi.mock('../../src/config.js', () => ({
  getConfig: vi.fn().mockReturnValue({
    general: { data_dir: '/tmp/test-eb' },
    embedding: { provider: 'ollama', model: 'nomic-embed-text', dimensions: 3072 },
    ollama: { url: 'http://localhost:11434' },
    vertex: { project_id: '', region: 'us-central1' },
    gemini: { api_key: '' },
  }),
  getDataDir: () => '/tmp/test-eb',
}));

const accessToken = vi.hoisted(() => vi.fn());
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    async getClient() { return { getAccessToken: accessToken }; }
  },
}));

import { getConfig } from '../../src/config.js';

// We need to test the module in isolation, so mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

describe('embedding - provider routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ollama provider returns null when embeddings array is empty', async () => {
    vi.mocked(getConfig).mockReturnValue({
      general: { data_dir: '/tmp/test-eb' },
      embedding: { provider: 'ollama', model: 'nomic-embed-text', dimensions: 3072 },
      ollama: { url: 'http://localhost:11434' },
      vertex: { project_id: '', region: 'us-central1' },
      gemini: { api_key: '' },
    } as any);

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ embeddings: [] }),
    });

    // Re-import to pick up fresh mock
    const { getEmbedding } = await import('../../src/llm/embedding.js');
    const result = await getEmbedding('test text');
    expect(result).toBeNull();
  });

  it('ollama provider returns null on HTTP error', async () => {
    vi.mocked(getConfig).mockReturnValue({
      general: { data_dir: '/tmp/test-eb' },
      embedding: { provider: 'ollama', model: 'nomic-embed-text', dimensions: 3072 },
      ollama: { url: 'http://localhost:11434' },
      vertex: { project_id: '', region: 'us-central1' },
      gemini: { api_key: '' },
    } as any);

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
    });

    const { getEmbedding } = await import('../../src/llm/embedding.js');
    const result = await getEmbedding('test text');
    expect(result).toBeNull();
  });

  it('ollama provider returns null on connection failure', async () => {
    vi.mocked(getConfig).mockReturnValue({
      general: { data_dir: '/tmp/test-eb' },
      embedding: { provider: 'ollama', model: 'nomic-embed-text', dimensions: 3072 },
      ollama: { url: 'http://localhost:11434' },
      vertex: { project_id: '', region: 'us-central1' },
      gemini: { api_key: '' },
    } as any);

    mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const { getEmbedding } = await import('../../src/llm/embedding.js');
    const result = await getEmbedding('test text');
    expect(result).toBeNull();
  });

  it('ollama provider returns Float32Array on success', async () => {
    // 用 dim=3 配置 + 单位向量,匹配 getEmbedding 出口的 dim 校验 + L2 归一化
    // (S7+S19 修复 2026-05-09 引入)。原 mock 用 dim=3072 + 3 维数据是历史
    // 测试遗漏的不一致,本应被新校验拒(行为正确,改测试数据匹配)。
    vi.mocked(getConfig).mockReturnValue({
      general: { data_dir: '/tmp/test-eb' },
      embedding: { provider: 'ollama', model: 'nomic-embed-text', dimensions: 3 },
      ollama: { url: 'http://localhost:11434' },
      vertex: { project_id: '', region: 'us-central1' },
      gemini: { api_key: '' },
    } as any);

    // [0.6, 0.8, 0] 已是单位向量(0.36+0.64+0=1),归一化是 no-op,
    // 测试断言可保留对原始数值的精确比较。
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ embeddings: [[0.6, 0.8, 0]] }),
    });

    const { getEmbedding } = await import('../../src/llm/embedding.js');
    const result = await getEmbedding('test text');
    expect(result).toBeInstanceOf(Float32Array);
    expect(result!.length).toBe(3);
    expect(result![0]).toBeCloseTo(0.6);
  });

  it('gemini provider returns null when API key is missing', async () => {
    vi.mocked(getConfig).mockReturnValue({
      general: { data_dir: '/tmp/test-eb' },
      embedding: { provider: 'gemini', model: 'gemini-embedding-001', dimensions: 3072 },
      ollama: { url: 'http://localhost:11434' },
      vertex: { project_id: '', region: 'us-central1' },
      gemini: { api_key: '' },
    } as any);

    const { getEmbedding } = await import('../../src/llm/embedding.js');
    const result = await getEmbedding('test text');
    expect(result).toBeNull();
  });

  it('gemini provider returns null when response has no values', async () => {
    vi.mocked(getConfig).mockReturnValue({
      general: { data_dir: '/tmp/test-eb' },
      embedding: { provider: 'gemini', model: 'gemini-embedding-001', dimensions: 3072 },
      ollama: { url: 'http://localhost:11434' },
      vertex: { project_id: '', region: 'us-central1' },
      gemini: { api_key: 'test-key' },
    } as any);

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ embedding: {} }),
    });

    const { getEmbedding } = await import('../../src/llm/embedding.js');
    const result = await getEmbedding('test text');
    // values is undefined → null
    expect(result).toBeNull();
  });
});

describe('getEmbeddings - batch', () => {
  it('returns array of results matching input length', async () => {
    vi.mocked(getConfig).mockReturnValue({
      general: { data_dir: '/tmp/test-eb' },
      embedding: { provider: 'ollama', model: 'nomic-embed-text', dimensions: 3072 },
      ollama: { url: 'http://localhost:11434' },
      vertex: { project_id: '', region: 'us-central1' },
      gemini: { api_key: '' },
    } as any);

    // Mock two calls
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ embeddings: [[0.1, 0.2]] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ embeddings: [[0.3, 0.4]] }),
      });

    const { getEmbeddings } = await import('../../src/llm/embedding.js');
    const results = await getEmbeddings(['text1', 'text2']);
    expect(results).toHaveLength(2);
  });

  it('F6 修复: 第二条 fetch 失败时整批不应 reject,第二位置为 null', async () => {
    // 历史 bug:Promise.all 一败俱败 — 当时如果某天 getEmbedding 改成会 throw
    // (比如重构后忘了 catch),Promise.all 会让整批 reject,调用方得到
    // unhandled rejection。改为 Promise.allSettled 后失败条目变成 null 占位,
    // 整批不 reject,与既有 contract"返 (Float32Array|null)[]"对齐。
    //
    // 当前 getEmbedding 自身 catch fetch error 返 null,黑盒下走 fulfilled→null
    // 路径。这里至少验证整批不 reject + 位置正确,作为契约 regression guard
    // (未来若 getEmbedding 改成可能 throw,allSettled 的兜底依然能保住整批不 reject)。
    vi.mocked(getConfig).mockReturnValue({
      general: { data_dir: '/tmp/test-eb' },
      embedding: { provider: 'ollama', model: 'nomic-embed-text', dimensions: 2 },
      ollama: { url: 'http://localhost:11434' },
      vertex: { project_id: '', region: 'us-central1' },
      gemini: { api_key: '' },
    } as any);

    mockFetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ embeddings: [[0.1, 0.2]] }) })
      .mockRejectedValueOnce(new Error('fetch failed'));

    const { getEmbeddings: gE } = await import('../../src/llm/embedding.js');
    await expect(gE(['ok-text', 'failing-text'])).resolves.toBeDefined();

    // 重置 fetch 计数
    mockFetch.mockReset();
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ embeddings: [[0.1, 0.2]] }) })
      .mockRejectedValueOnce(new Error('fetch failed again'));

    const results = await gE(['ok-text', 'failing-text']);
    expect(results).toHaveLength(2);
    // 第二条 reject 被 getOllamaEmbedding 自身 try/catch 兜底成 null,位置仍然对应。
    expect(results[1]).toBeNull();
  });
});

describe('private embedding request snapshot', () => {
  it('uses the supplied provider snapshot and keeps its dimensions stable across await', async () => {
    mockFetch.mockReset();
    const snapshot = {
      general: { data_dir: '/tmp/test-eb' },
      embedding: { provider: 'gemini', model: 'gemini-embedding-001', dimensions: 2 },
      gemini: { api_key: 'synthetic-original-key' },
      vertex: { project_id: '', region: 'us-central1' }, ollama: { url: 'http://localhost:11434' },
    } as any;
    vi.mocked(getConfig).mockReturnValue({ ...snapshot, embedding: { provider: 'ollama', model: 'different', dimensions: 99 } });
    mockFetch.mockImplementationOnce(async (_url, options) => {
      expect(options.headers['x-goog-api-key']).toBe('synthetic-original-key');
      snapshot.embedding.dimensions = 99;
      snapshot.gemini.api_key = 'synthetic-later-key';
      return { ok: true, json: async () => ({ embedding: { values: [0.6, 0.8] } }) };
    });
    const { getEmbedding } = await import('../../src/llm/embedding.js');
    const result = await getEmbedding('synthetic text', { configSnapshot: snapshot });
    expect(result?.length).toBe(2);
    expect(String(mockFetch.mock.calls[0][0])).toContain('generativelanguage.googleapis.com');
  });
});

it('detects Vertex credential-file replacement even without an explicit cache-clear callback', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const configuration = await import('../../src/config.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-signal-'));
  const source = vi.spyOn(configuration, 'getDataDir').mockReturnValue(dir);
  try {
    const file = path.join(dir, 'vertex-credentials.json');
    fs.writeFileSync(file, JSON.stringify({ project_id: 'synthetic-a', private_key: 'synthetic-not-a-key' }));
    const config = { embedding: { provider: 'vertex' } } as any;
    const { getEmbeddingCredentialSignal } = await import('../../src/llm/embedding.js');
    const first = getEmbeddingCredentialSignal(config);
    expect(getEmbeddingCredentialSignal(config)).toBe(first);
    fs.writeFileSync(file, JSON.stringify({ project_id: 'synthetic-b', private_key: 'synthetic-replacement' }));
    const second = getEmbeddingCredentialSignal(config);
    expect(second).not.toBe(first);
    expect(second).not.toContain('synthetic');
  } finally { source.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('does not borrow the legacy service account for a selected Vertex connection with no dedicated file', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const configuration = await import('../../src/config.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-selected-'));
  const source = vi.spyOn(configuration, 'getDataDir').mockReturnValue(dir);
  mockFetch.mockReset();
  try {
    fs.writeFileSync(path.join(dir,'vertex-credentials.json'),JSON.stringify({project_id:'legacy-fixture',private_key:'not-a-real-key'}));
    const snapshot={embedding:{provider:'vertex',connection:'mc_12345678',model:'gemini-embedding-001',dimensions:3},vertex:{project_id:'',region:'us-central1'}} as any;
    const {getEmbedding,getEmbeddingCredentialSignal}=await import('../../src/llm/embedding.js');
    const before=getEmbeddingCredentialSignal(snapshot);
    fs.writeFileSync(path.join(dir,'vertex-credentials.json'),JSON.stringify({project_id:'different-legacy',private_key:'different-not-a-key'}));
    expect(getEmbeddingCredentialSignal(snapshot)).toBe(before);
    expect(await getEmbedding('synthetic',{configSnapshot:snapshot})).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  } finally {source.mockRestore();fs.rmSync(dir,{recursive:true,force:true});}
});

it('rejects a selected Vertex connection absent from the Worker snapshot instead of using legacy credentials', async () => {
  const runtime = await import('../../src/metabolism/worker-runtime-context.js');
  mockFetch.mockReset();
  runtime.installMetabolismWorkerRuntimeContext({
    runtimeRevision: 1, dataDir: '/synthetic-worker-data',
    config: { general: { data_dir: '/synthetic-worker-data' }, metabolism: {}, llm: {}, embedding: {} },
    connectionSnapshot: { connections: [] }, strategySnapshot: {},
    credentials: { legacyVertex: { project_id: 'legacy-fixture', private_key: 'not-a-real-key' }, vertexFiles: {} },
  });
  try {
    const {getEmbedding}=await import('../../src/llm/embedding.js');
    const config={embedding:{provider:'vertex',connection:'mc_12345678',dimensions:3},vertex:{project_id:'selected-project',region:'us-central1'}} as any;
    expect(await getEmbedding('synthetic',{configSnapshot:config})).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  } finally { runtime.clearMetabolismWorkerRuntimeContext(); }
});

it('charges Vertex token acquisition and fetch to the same recall deadline', async () => {
  const { getEmbedding, clearEmbeddingTokenCache } = await import('../../src/llm/embedding.js');
  const runtime = await import('../../src/metabolism/worker-runtime-context.js');
  const config = {
    embedding: { provider: 'vertex', dimensions: 2 },
    vertex: { project_id: 'synthetic', region: 'us-central1' },
  } as ReturnType<typeof getConfig>;
  runtime.installMetabolismWorkerRuntimeContext({
    runtimeRevision: 1, dataDir: '/synthetic-worker-data',
    config: { ...config, general: { data_dir: '/synthetic-worker-data' }, metabolism: {}, llm: {} },
    connectionSnapshot: { connections: [] }, strategySnapshot: {},
    credentials: { legacyVertex: { project_id: 'synthetic' } },
  });
  vi.useFakeTimers();
  const clock = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  try {
    clearEmbeddingTokenCache();
    accessToken.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(2500);
      return { token: 'synthetic-token' };
    });
    mockFetch.mockReset().mockImplementationOnce(async (_url, { signal }) => {
      vi.advanceTimersByTime(500);
      signal.throwIfAborted();
      return { ok: true, json: async () => ({ predictions: [{ embeddings: { values: [1, 0] } }] }) };
    });
    const result = await getEmbedding('text', { configSnapshot: config, timeoutMs: 3000 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(result).toBeNull();
  } finally {
    clearEmbeddingTokenCache();
    clock.mockRestore();
    vi.useRealTimers();
    runtime.clearMetabolismWorkerRuntimeContext();
  }
});

it.each([
  { values: [0, 0] }, { values: [1, null] }, { values: [1e100, 0] }, { values: ['1', 0] },
])('does not report malformed or unusable provider coordinates as a success: $values', async ({ values }) => {
  const { getEmbedding, setEmbeddingSuccessHook } = await import('../../src/llm/embedding.js');
  const success = vi.fn();
  setEmbeddingSuccessHook(success);
  try {
    const config = {
      embedding: { provider: 'ollama', dimensions: 2, model: 'synthetic' },
      ollama: { url: 'http://localhost:11434' },
    } as ReturnType<typeof getConfig>;
    mockFetch.mockReset().mockResolvedValueOnce({ ok: true, json: async () => ({ embeddings: [values] }) });
    expect(await getEmbedding('synthetic', { configSnapshot: config })).toBeNull();
    expect(success).not.toHaveBeenCalled();
  } finally { setEmbeddingSuccessHook(null); }
});
