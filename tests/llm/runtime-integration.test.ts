import Anthropic from '@anthropic-ai/sdk';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { configState, runCliLLMMock, fetchMock, vertexCreate } = vi.hoisted(() => ({
  configState: {
    current: {
      general: { data_dir: '/tmp/tidemind-runtime-integration', user_name: 'test' },
      anthropic: { api_key: 'legacy-key-that-must-not-be-used' },
      vertex: { project_id: '', region: 'us-central1' },
      ollama: { url: 'http://localhost:11434' },
      gemini: { api_key: '' },
      llm: {
        provider: 'anthropic',
        light_model: 'legacy-light',
        standard_model: 'claude-sonnet-4-6',
        heavy_model: 'legacy-heavy',
        prompt_cache_enabled: true,
        standard_connection: undefined as string | undefined,
        standard_provider: undefined as string | undefined,
      },
      embedding: { provider: 'vertex', model: 'gemini-embedding-001', dimensions: 3072 },
      search: {},
      gates: {},
      metabolism: {},
      digest: { interactive_mode: 'silent' },
      cloud: { enabled: false, sync_enabled: false, metabolism_enabled: false, server_url: '' },
      update: { channel: 'stable' },
    },
  },
  runCliLLMMock: vi.fn(),
  fetchMock: vi.fn(),
  vertexCreate: vi.fn(),
}));

vi.mock('google-auth-library', () => ({ GoogleAuth: class {} }));
vi.mock('@anthropic-ai/vertex-sdk', () => ({
  default: class { messages = { create: vertexCreate }; },
}));

vi.mock('undici', async importOriginal => ({
  ...await importOriginal<typeof import('undici')>(),
  fetch: fetchMock,
}));

vi.mock('../../src/config.js', () => ({
  getConfig: () => configState.current,
  getDataDir: () => configState.current.general.data_dir,
}));

vi.mock('../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, _param: string, fallback: number) => fallback,
  getPrompt: () => '',
  loadStrategies: () => {},
  getStrategy: () => null,
}));

vi.mock('../../src/llm/cli/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/llm/cli/index.js')>();
  return {
    ...actual,
    runCliLLM: runCliLLMMock,
  };
});

import Database from 'better-sqlite3';
import { ensureSchema } from '../../src/db/schema.js';
import { createConnection } from '../../src/db/connections.js';
import {
  assertRouteCallable,
  LLMRouteError,
  resolveLLMRoute,
} from '../../src/llm/route.js';
import {
  assertConnectionHealthCallable,
  getConnectionHealth,
  recordConnectionFailure,
  recordConnectionSuccess,
} from '../../src/llm/connection-health.js';
import {
  acquireCliCapacityLease,
  assertCliCapacityFence,
  releaseCliCapacityLease,
  renewCliCapacityLease,
} from '../../src/llm/cli/capacity-lease.js';
import {
  reconcileCliRuntimeState,
  resolveAmbiguousConnection,
  startCliInvocation,
} from '../../src/llm/cli/invocation-state.js';
import { markPendingDigestAmbiguous } from '../../src/db/pending-digests.js';
import {
  getAuthBinding,
  reconcileAuthBinding,
  recordModelObservation,
} from '../../src/db/model-discovery.js';
import type { CliAuthIdentity } from '../../src/llm/cli/types.js';
import { CliLLMError } from '../../src/llm/cli/errors.js';
import {
  callLLM,
  clearUsageDb,
  LLMServiceError,
  recordConnectionSuccessBestEffort,
  setUsageDb,
} from '../../src/llm/client.js';
import {
  clearMetabolismWorkerRuntimeContext,
  installMetabolismWorkerRuntimeContext,
} from '../../src/metabolism/worker-runtime-context.js';

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  ensureSchema(db);
  return db;
}

function cliAuth(
  providerType: 'claude-cli' | 'codex-cli',
  scopeState: 'known' | 'unknown',
  scope = 'xinghai-org',
): CliAuthIdentity {
  const scopeKey = scopeState === 'known' ? `${providerType}:${scope}` : `${providerType}:unknown`;
  return {
    providerType,
    method: providerType === 'claude-cli' ? 'claude.ai' : 'chatgpt',
    accountIdentifier: null,
    accountScope: scopeState === 'known' ? scopeKey : `${providerType}:local-login`,
    scopeState,
    scopeKey,
    scopeLabel: null,
  };
}

/**
 * A CLI connection after a successful environment check under the new semantics:
 * status online + an auth binding. No legacy candidate/available columns are written;
 * admission must not depend on them.
 */
function configureCliConnection(
  db: Database.Database,
  providerType: 'claude-cli' | 'codex-cli' = 'claude-cli',
  options: { scopeState?: 'known' | 'unknown' | null } = {},
): string {
  const connection = createConnection(db, {
    name: `Local ${providerType}`,
    provider_type: providerType,
  });
  db.prepare(`
    UPDATE model_connections
    SET status = 'online',
        candidate_models = NULL,
        available_models = NULL,
        validation_fingerprint = 'generation-fixture'
    WHERE id = ?
  `).run(connection.id);
  const scopeState = options.scopeState === undefined ? 'known' : options.scopeState;
  if (scopeState) {
    reconcileAuthBinding(db, {
      connectionId: connection.id,
      auth: cliAuth(providerType, scopeState),
      cliGeneration: 'generation-fixture',
      authStoreSignal: null, identityProbe: { status: 'observed' },
    });
  }
  return connection.id;
}

beforeEach(() => {
  runCliLLMMock.mockReset();
  configState.current.llm.standard_connection = undefined;
  configState.current.llm.standard_provider = undefined;
  configState.current.llm.standard_model = 'claude-sonnet-4-6';
});
afterEach(() => {
  clearUsageDb();
  clearMetabolismWorkerRuntimeContext();
});

describe('HTTP provider completion and failure handling', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = freshDb();
    setUsageDb(db);
    fetchMock.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    configState.current.gemini.api_key = '';
    db.close();
  });

  function select(provider: 'gemini' | 'openai-compatible' | 'anthropic', key = 'fixture-key') {
    const { id } = createConnection(db, {
      name: 'Fixture', provider_type: provider,
      credentials: { api_key: key, base_url: 'https://fixture.invalid' },
    });
    configState.current.llm.standard_connection = id;
    configState.current.llm.standard_provider = provider;
    return id;
  }

  it.each([
    ['gemini', 401, 'not_authenticated'],
    ['openai-compatible', 403, 'transient'],
    ['gemini', 503, 'transient'],
    ['openai-compatible', 429, 'rate_limit'],
  ] as const)('preserves %s HTTP %d through the circuit and caller', async (provider, status, kind) => {
    const connectionId = select(provider);
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => new Response('fixture', { status }));
    const rejected = callLLM({ prompt: 'fixture' }).catch(error => error);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await rejected).toMatchObject({ name: 'LLMServiceError', statusCode: status, connectionId });
    expect(fetchMock).toHaveBeenCalledTimes(status === 429 || status >= 500 ? 3 : 1);
    expect(getConnectionHealth(db, connectionId)).toMatchObject({
      lastErrorKind: kind, needsUserAction: status === 401, failureCount: 1,
      circuitState: status === 401 || status === 429 ? 'open' : 'closed',
    });
  });

  it('does not open a connection circuit for repeated request-specific 400 errors', async () => {
    const id = select('openai-compatible');
    fetchMock.mockImplementation(async () => new Response('context too long', { status: 400 }));
    for (let i = 0; i < 3; i++) {
      await expect(callLLM({ prompt: 'fixture' })).rejects.not.toBeInstanceOf(LLMServiceError);
    }
    expect(getConnectionHealth(db, id)).toBeNull();
  });

  it.each(['anthropic', 'gemini'] as const)('respects a Headers Retry-After on %s', async provider => {
    select(provider);
    vi.useFakeTimers();
    const controller = new AbortController();
    fetchMock.mockImplementation(async () => new Response('{}', {
      status: 429, headers: { 'Retry-After': '30', 'Content-Type': 'application/json' },
    }));
    const reason = new Error('stop retry');
    const cancelled = expect(callLLM({ prompt: 'fixture', signal: controller.signal })).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(2_500);
    controller.abort(reason);
    await cancelled;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses a final HTTP-date Retry-After as the earliest recovery probe time', async () => {
    const id = select('openai-compatible');
    vi.useFakeTimers();
    const retryAt = Math.ceil(Date.now() / 1000) * 1000 + 30 * 60_000;
    fetchMock.mockImplementation(async () => new Response('rate limited', {
      status: 429, headers: { 'Retry-After': new Date(retryAt).toUTCString() },
    }));
    const pending = callLLM({ prompt: 'fixture' }).catch(error => error);
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(await pending).toMatchObject({ statusCode: 429, connectionId: id });
    expect(getConnectionHealth(db, id)?.retryAt).toBe(retryAt);
  });

  it('does not spend against the legacy Gemini key if the selected connection has no key', async () => {
    configState.current.gemini.api_key = 'legacy-fixture';
    const id = select('gemini', '');
    fetchMock.mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: 'wrong' }] } }] }));
    await expect(callLLM({ prompt: 'fixture' })).rejects.toMatchObject({ connectionId: id });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses the configured Ollama URL exactly once (named connection: %s)', async named => {
    const url = 'http://fixture.invalid/v1/';
    const previous = configState.current.ollama.url;
    configState.current.llm.standard_provider = 'ollama';
    if (named) {
      configState.current.llm.standard_connection = createConnection(db, {
        name: 'Fixture', provider_type: 'ollama', credentials: { url },
      }).id;
    } else configState.current.ollama.url = url;
    try {
      fetchMock.mockResolvedValueOnce(Response.json({
        choices: [{ message: { content: '<think>part</think>answer' } }],
        usage: { prompt_tokens: 5, completion_tokens: 8 },
      }));
      await expect(callLLM({ prompt: 'fixture' })).resolves.toBe('answer');
      expect(fetchMock.mock.calls[0][0]).toBe('http://fixture.invalid/v1/chat/completions');
      expect(db.prepare('SELECT output_tokens, thinking_tokens FROM llm_usage_log').get())
        .toEqual({ output_tokens: 8, thinking_tokens: 1 });
    } finally { configState.current.ollama.url = previous; }
  });

  it('joins only Gemini answer parts and counts the full output once', async () => {
    select('gemini');
    fetchMock.mockResolvedValueOnce(Response.json({
      candidates: [{ content: { parts: [
        { text: 'hidden', thought: true }, { text: '{"answer":' }, { text: 'true}' },
      ] } }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 5, thoughtsTokenCount: 7 },
    }));
    await expect(callLLM({ prompt: 'fixture' })).resolves.toBe('{"answer":true}');
    expect(db.prepare('SELECT output_tokens, thinking_tokens FROM llm_usage_log').get())
      .toEqual({ output_tokens: 12, thinking_tokens: 7 });
  });

  it('preserves all Anthropic text blocks and counts cache tokens once at their own rates', async () => {
    select('anthropic');
    fetchMock.mockResolvedValueOnce(Response.json({
      model: 'claude-sonnet-4-6',
      content: [
        { type: 'text', text: 'first' }, { type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'second' },
      ],
      usage: { input_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 20, output_tokens: 4 },
    }));
    await expect(callLLM({ prompt: 'fixture' })).resolves.toBe('firstsecond');
    expect(db.prepare('SELECT input_tokens, cached_input_tokens, estimated_cost FROM llm_usage_log').get())
      .toEqual({ input_tokens: 60, cached_input_tokens: 50, estimated_cost: 174 / 1_000_000 });
  });

  it('keeps invalid saved credentials scoped to the selected connection', async () => {
    const id = select('gemini');
    db.prepare('UPDATE model_connections SET credentials = ? WHERE id = ?').run('{', id);
    await expect(callLLM({ prompt: 'fixture' })).rejects.toMatchObject({
      name: 'LLMServiceError', connectionId: id,
    });
    expect(getConnectionHealth(db, id)?.failureCount).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not pause newly saved credentials for a late 401 from the old key', async () => {
    const id = select('gemini');
    fetchMock.mockImplementation(async () => {
      db.prepare('UPDATE model_connections SET credentials = ? WHERE id = ?')
        .run(JSON.stringify({ api_key: 'updated-fixture' }), id);
      return new Response('expired', { status: 401 });
    });
    await expect(callLLM({ prompt: 'fixture' })).rejects.toThrow();
    expect(getConnectionHealth(db, id)).toBeNull();
  });

  it('keeps an old Vertex 401 out of health after replacing the key file within the same project', async () => {
    const { id } = createConnection(db, {
      name: 'Vertex fixture', provider_type: 'vertex', credentials: { project_id: 'test', region: 'us-central1' },
    });
    configState.current.llm.standard_connection = id;
    configState.current.llm.standard_provider = 'vertex';
    const previous = configState.current.general.data_dir;
    const dir = mkdtempSync(join(tmpdir(), 'llm-test-'));
    try {
      configState.current.general.data_dir = dir;
      const credential = join(dir, `vertex-credentials-${id}.json`);
      writeFileSync(credential, '{"fixture":"old"}');
      vertexCreate.mockImplementationOnce(async () => {
        writeFileSync(credential, '{"fixture":"updated"}');
        throw new Anthropic.APIError(401, {}, 'expired fixture', new Headers());
      });
      await expect(callLLM({ prompt: 'fixture' })).rejects.toMatchObject({ statusCode: 401 });
      expect(getConnectionHealth(db, id)).toBeNull();
    } finally {
      configState.current.general.data_dir = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks the frozen Vertex worker revision and tolerates reordered credential keys', async () => {
    const { id, name } = createConnection(db, {
      name: 'Vertex fixture', provider_type: 'vertex', credentials: { region: 'us-central1', project_id: 'test' },
    });
    configState.current.llm.standard_connection = id;
    configState.current.llm.standard_provider = 'vertex';
    installMetabolismWorkerRuntimeContext({
      runtimeRevision: 1, config: configState.current, dataDir: configState.current.general.data_dir,
      connectionSnapshot: { connections: [{
        id, name, providerType: 'vertex', archived: false, status: 'online', statusReason: null,
        candidateModels: null, availableModels: null, validationFingerprint: null, authFingerprint: null,
        modelValidationJson: null, credentials: { project_id: 'test', region: 'us-central1' },
      }] },
      strategySnapshot: {}, credentials: { vertexFiles: { [id]: { project_id: 'test' } } },
    });
    db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('metabolism_worker_runtime_revision', '1')").run();
    vertexCreate.mockRejectedValueOnce(new Anthropic.APIError(403, {}, 'policy', new Headers()));
    await expect(callLLM({ prompt: 'fixture' })).rejects.toMatchObject({ statusCode: 403 });
    expect(getConnectionHealth(db, id)).toMatchObject({ failureCount: 1, needsUserAction: false });
    vertexCreate.mockImplementationOnce(async () => {
      db.prepare("UPDATE metadata SET value = 'invalid' WHERE key = 'metabolism_worker_runtime_revision'").run();
      throw new Anthropic.APIError(401, {}, 'expired fixture', new Headers());
    });
    await expect(callLLM({ prompt: 'fixture' })).rejects.toMatchObject({ statusCode: 401 });
    expect(getConnectionHealth(db, id)).toMatchObject({ failureCount: 1, needsUserAction: false });
  });

  it('keeps a legacy 401 recoverable without a named connection reset', async () => {
    configState.current.gemini.api_key = 'legacy-fixture';
    configState.current.llm.standard_provider = 'gemini';
    fetchMock.mockResolvedValueOnce(new Response('fixture', { status: 401 }));
    await expect(callLLM({ prompt: 'fixture' })).rejects.toMatchObject({ statusCode: 401, connectionId: null });
    expect(getConnectionHealth(db, 'legacy:gemini')).toMatchObject({
      needsUserAction: false, retryAt: expect.any(Number),
    });
  });

  it('does not attribute late usage and health to a replacement database', async () => {
    const id = select('openai-compatible');
    const replacement = freshDb();
    try {
      fetchMock.mockImplementation(async () => {
        setUsageDb(replacement);
        return Response.json({ choices: [{ message: { content: 'ok' } }] });
      });
      await expect(callLLM({ prompt: 'fixture' })).resolves.toBe('ok');
      expect(replacement.prepare('SELECT * FROM llm_usage_log').all()).toEqual([]);
      expect(getConnectionHealth(replacement, id)).toBeNull();
      expect(db.prepare('SELECT connection_id FROM llm_usage_log').get()).toEqual({ connection_id: id });
      expect(getConnectionHealth(db, id)?.lastSuccessAt).toEqual(expect.any(Number));
    } finally { replacement.close(); }
  });

  it('discards a response that completed concurrently with caller cancellation', async () => {
    const id = select('openai-compatible');
    const controller = new AbortController();
    const reason = new Error('cancel fixture');
    fetchMock.mockImplementation(async () => {
      controller.abort(reason);
      return Response.json({ choices: [{ message: { content: 'late' } }] });
    });
    await expect(callLLM({ prompt: 'fixture', signal: controller.signal })).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getConnectionHealth(db, id)).toBeNull();
    expect(db.prepare('SELECT * FROM llm_usage_log').all()).toEqual([]);
  });
});

describe('显式 connection + model 路由', () => {
  it('连接缺失时失败，不回退到已配置的 legacy Anthropic', () => {
    const db = freshDb();
    configState.current.llm.standard_connection = 'mc_missing';
    configState.current.llm.standard_provider = 'claude-cli';

    expect(() => resolveLLMRoute('standard', db)).toThrowError(
      expect.objectContaining<Partial<LLMRouteError>>({
        kind: 'connection_missing',
        connectionId: 'mc_missing',
      }),
    );
    db.close();
  });

  it('严格使用连接 provider 和已选模型（不再要求 available_models），归档或 provider 不一致均不可回退', () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db, 'claude-cli');
    configState.current.llm.standard_connection = connectionId;
    configState.current.llm.standard_provider = 'claude-cli';

    const route = resolveLLMRoute('standard', db);
    expect(route).toMatchObject({
      connectionId,
      providerType: 'claude-cli',
      modelAlias: 'claude-sonnet-4-6',
      sourceType: 'local_subscription',
      admission: { allowed: true, selectionMode: 'pinned_id', firstCall: true },
    });
    expect(() => assertRouteCallable(route)).not.toThrow();

    configState.current.llm.standard_provider = 'anthropic';
    expect(() => resolveLLMRoute('standard', db)).toThrowError(
      expect.objectContaining({ kind: 'provider_mismatch', connectionId }),
    );

    configState.current.llm.standard_provider = 'claude-cli';
    db.prepare('UPDATE model_connections SET archived = 1 WHERE id = ?').run(connectionId);
    expect(() => resolveLLMRoute('standard', db)).toThrowError(
      expect.objectContaining({ kind: 'connection_archived', connectionId }),
    );
    db.close();
  });

  it('Worker generation在连接物理删除后仍使用完整冻结route投影完成drain', () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db, 'claude-cli');
    configState.current.llm.standard_connection = connectionId;
    configState.current.llm.standard_provider = 'claude-cli';
    installMetabolismWorkerRuntimeContext({
      runtimeRevision: 1,
      config: configState.current,
      connectionSnapshot: { connections: [{
        id: connectionId, name: 'Local claude-cli', providerType: 'claude-cli', archived: false,
        status: 'online', statusReason: null, candidateModels: JSON.stringify(['claude-sonnet-4-6']),
        availableModels: JSON.stringify(['claude-sonnet-4-6']), validationFingerprint: 'validated-fixture',
        identityProbe: { status: 'observed' },
        authFingerprint: null, modelValidationJson: null, credentials: {},
      }] },
      strategySnapshot: {}, credentials: {}, dataDir: configState.current.general.data_dir,
    });
    db.prepare('DELETE FROM model_connections WHERE id = ?').run(connectionId);
    expect(resolveLLMRoute('standard', db)).toMatchObject({ connectionId, providerType: 'claude-cli', status: 'online' });
    db.close();
  });
});

describe('connection-scoped circuit', () => {
  it('respects explicit retry time and reopens on a failed half-open probe', () => {
    const db = freshDb();
    try {
      const event = {
        scopeId: 'mc_probe', connectionId: 'mc_probe', providerType: 'gemini' as const,
        modelAlias: 'test', outcome: 'definite_failure' as const,
      };
      const retryAt = Date.now() + 20 * 60_000;
      recordConnectionFailure(db, {
        ...event, error: { kind: 'rate_limit', message: 'fixture', retryAt },
      });
      db.prepare('UPDATE llm_connection_health SET opened_at = ?').run(Date.now() - 10 * 60_000);
      expect(() => assertConnectionHealthCallable(db, event.scopeId)).toThrow();
      const probeToken = assertConnectionHealthCallable(db, event.scopeId, retryAt + 1);
      expect(probeToken).not.toBeNull();
      db.prepare('UPDATE llm_connection_health SET retry_at = ?').run(Date.now() - 1);
      recordConnectionFailure(db, {
        ...event, probeToken, error: { kind: 'transient', message: 'fixture' },
      });
      expect(getConnectionHealth(db, event.scopeId)).toMatchObject({
        circuitState: 'open', failureCount: 2, cooldownMs: 10 * 60_000,
      });
    } finally { db.close(); }
  });

  it('A 连接打开 circuit 不影响 B 连接', () => {
    const db = freshDb();
    const baseEvent = {
      connectionId: 'mc_a',
      providerType: 'claude-cli' as const,
      modelAlias: 'claude-sonnet-4-6',
      outcome: 'definite_failure' as const,
      error: { kind: 'transient' as const, message: 'temporary failure' },
    };
    for (let i = 0; i < 3; i++) {
      recordConnectionFailure(db, { ...baseEvent, scopeId: 'mc_a' });
    }

    expect(getConnectionHealth(db, 'mc_a')).toMatchObject({
      circuitState: 'open',
      failureCount: 3,
    });
    expect(() => assertConnectionHealthCallable(db, 'mc_a')).toThrowError(
      expect.objectContaining({ name: 'LLMConnectionCircuitOpenError' }),
    );
    expect(getConnectionHealth(db, 'mc_b')).toBeNull();
    expect(() => assertConnectionHealthCallable(db, 'mc_b')).not.toThrow();

    recordConnectionSuccess(db, {
      scopeId: 'mc_b',
      connectionId: 'mc_b',
      providerType: 'codex-cli',
      modelAlias: 'gpt-5',
      outcome: 'success',
    });
    expect(getConnectionHealth(db, 'mc_a')?.circuitState).toBe('open');
    expect(getConnectionHealth(db, 'mc_b')).toMatchObject({
      circuitState: 'closed',
      failureCount: 0,
    });
    db.close();
  });

  it('half-open 状态只允许一个原子探测 owner，完成后释放', () => {
    const db = freshDb();
    const baseEvent = {
      scopeId: 'mc_probe',
      connectionId: 'mc_probe',
      providerType: 'codex-cli' as const,
      modelAlias: 'default',
      outcome: 'definite_failure' as const,
      error: { kind: 'transient' as const, message: 'temporary failure' },
    };
    for (let i = 0; i < 3; i++) recordConnectionFailure(db, baseEvent);
    db.prepare(`
      UPDATE llm_connection_health
      SET retry_at = ?, opened_at = ?
      WHERE scope_id = 'mc_probe'
    `).run(Date.now() - 1, Date.now() - 10 * 60_000);

    const probeStartedAt = Date.now();
    const firstProbe = assertConnectionHealthCallable(
      db,
      'mc_probe',
      probeStartedAt,
      20 * 60_000,
    );
    expect(firstProbe).toMatch(/^[a-f0-9-]{36}$/);
    expect(() => assertConnectionHealthCallable(db, 'mc_probe')).toThrowError(
      expect.objectContaining({ name: 'LLMConnectionCircuitOpenError' }),
    );
    expect(() => assertConnectionHealthCallable(
      db,
      'mc_probe',
      probeStartedAt + 61_000,
      20 * 60_000,
    )).toThrowError(
      expect.objectContaining({ name: 'LLMConnectionCircuitOpenError' }),
    );
    recordConnectionFailure(db, { ...baseEvent, probeToken: firstProbe });
    expect(db.prepare('SELECT COUNT(*) AS count FROM llm_connection_probe_leases').get())
      .toEqual({ count: 0 });
    db.prepare(`
      UPDATE llm_connection_health SET retry_at = ?
      WHERE scope_id = 'mc_probe'
    `).run(Date.now() - 1);
    const secondProbe = assertConnectionHealthCallable(db, 'mc_probe');
    expect(secondProbe).not.toBe(firstProbe);
    recordConnectionSuccess(db, {
      scopeId: 'mc_probe',
      connectionId: 'mc_probe',
      providerType: 'codex-cli',
      modelAlias: 'default',
      outcome: 'success',
      probeToken: firstProbe,
    });
    expect(getConnectionHealth(db, 'mc_probe')?.circuitState).toBe('half-open');
    recordConnectionSuccess(db, {
      scopeId: 'mc_probe',
      connectionId: 'mc_probe',
      providerType: 'codex-cli',
      modelAlias: 'default',
      outcome: 'success',
      probeToken: secondProbe,
    });
    expect(getConnectionHealth(db, 'mc_probe')?.circuitState).toBe('closed');
    db.close();
  });
});

describe('CLI capacity lease 与 fencing', () => {
  it('活跃租约拒绝并发，过期后恢复且旧 owner 不能续租、删除或通过 fence', () => {
    const db = freshDb();
    const first = acquireCliCapacityLease(db, {
      accountScope: 'codex:account-a',
      connectionId: 'mc_a',
      invocationId: 'inv_a',
      ownerId: 'daemon-a',
      ownerPid: 101,
      nowMs: 1_000,
      leaseMs: 5_000,
    });
    expect(first.fencingToken).toBe(1);
    expect(() => acquireCliCapacityLease(db, {
      accountScope: 'codex:account-a',
      connectionId: 'mc_b',
      invocationId: 'inv_b',
      ownerId: 'daemon-b',
      ownerPid: 202,
      nowMs: 2_000,
      leaseMs: 5_000,
    })).toThrowError(expect.objectContaining({ kind: 'capacity' }));

    const second = acquireCliCapacityLease(db, {
      accountScope: 'codex:account-a',
      connectionId: 'mc_b',
      invocationId: 'inv_b',
      ownerId: 'daemon-b',
      ownerPid: 202,
      nowMs: 6_001,
      leaseMs: 5_000,
    });
    expect(second.fencingToken).toBe(2);
    expect(() => assertCliCapacityFence(db, first, 6_002)).toThrowError(
      expect.objectContaining({ kind: 'capacity' }),
    );
    expect(() => renewCliCapacityLease(db, first, 5_000, 6_002)).toThrowError(
      expect.objectContaining({ kind: 'capacity' }),
    );
    expect(releaseCliCapacityLease(db, first)).toBe(false);
    expect(() => assertCliCapacityFence(db, second, 6_002)).not.toThrow();
    expect(releaseCliCapacityLease(db, second)).toBe(true);
    db.close();
  });
});

describe('invocation 冷启动恢复与 ambiguous digest', () => {
  it('未提交 prompt 的 running 变 definite，已提交的变 ambiguous 并暂停连接', () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db);
    startCliInvocation(db, {
      id: 'inv_definite',
      connectionId,
      providerType: 'claude-cli',
      accountScope: 'claude:account-a',
      modelAlias: 'claude-sonnet-4-6',
    });
    startCliInvocation(db, {
      id: 'inv_ambiguous',
      connectionId,
      providerType: 'claude-cli',
      accountScope: 'claude:account-b',
      modelAlias: 'claude-sonnet-4-6',
    });
    db.prepare(
      "UPDATE cli_invocations SET prompt_committed = 1, started_at = '1970-01-01T00:00:00.000Z' WHERE id = ?",
    ).run('inv_ambiguous');
    db.prepare(
      "UPDATE cli_invocations SET started_at = '1970-01-01T00:00:00.000Z' WHERE id = ?",
    ).run('inv_definite');

    const result = reconcileCliRuntimeState(db, 120_000);
    expect(result).toMatchObject({
      definiteFailures: ['inv_definite'],
      ambiguousInvocations: ['inv_ambiguous'],
    });
    expect(db.prepare(
      'SELECT outcome, error_kind FROM cli_invocations WHERE id = ?',
    ).get('inv_definite')).toEqual({
      outcome: 'definite_failure',
      error_kind: 'process_crash',
    });
    expect(db.prepare(
      'SELECT outcome, error_kind FROM cli_invocations WHERE id = ?',
    ).get('inv_ambiguous')).toEqual({
      outcome: 'ambiguous',
      error_kind: 'process_exit_unconfirmed',
    });
    expect(db.prepare(
      'SELECT status FROM model_connections WHERE id = ?',
    ).get(connectionId)).toEqual({ status: 'ambiguous' });
    db.close();
  });

  it('ambiguous pending digest 不进入普通重试，用户重新验证后才延迟回队', () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db);
    startCliInvocation(db, {
      id: 'inv_digest_ambiguous',
      connectionId,
      providerType: 'claude-cli',
      accountScope: 'claude:account-c',
      modelAlias: 'claude-sonnet-4-6',
    });
    db.prepare(`
      UPDATE cli_invocations
      SET prompt_committed = 1, outcome = 'ambiguous', error_kind = 'ambiguous_outcome'
      WHERE id = 'inv_digest_ambiguous'
    `).run();
    db.prepare(`
      INSERT INTO pending_digests (
        id, trace_id, input_json, status, error_message, retry_count,
        created, next_retry_at, processing_started_at
      ) VALUES (
        'pd_ambiguous', 'trace_ambiguous', '{}', 'processing', 'in-flight', 0,
        '2026-07-29T00:00:00.000Z', '2026-07-29T00:01:00.000Z',
        '2026-07-29T00:00:00.000Z'
      )
    `).run();

    markPendingDigestAmbiguous(
      db,
      'pd_ambiguous',
      'inv_digest_ambiguous',
      '结果未知',
    );
    expect(db.prepare(`
      SELECT status, ambiguous_invocation_id, processing_started_at
      FROM pending_digests WHERE id = 'pd_ambiguous'
    `).get()).toEqual({
      status: 'ambiguous',
      ambiguous_invocation_id: 'inv_digest_ambiguous',
      processing_started_at: null,
    });

    expect(resolveAmbiguousConnection(db, connectionId, {
      nowMs: 20_000,
      digestDelayMs: 60_000,
    })).toBe(1);
    expect(db.prepare(`
      SELECT status, ambiguous_invocation_id, processing_started_at, next_retry_at
      FROM pending_digests WHERE id = 'pd_ambiguous'
    `).get()).toEqual({
      status: 'pending',
      ambiguous_invocation_id: null,
      processing_started_at: null,
      next_retry_at: new Date(80_000).toISOString(),
    });
    expect(db.prepare(
      "SELECT resolution FROM cli_invocations WHERE id = 'inv_digest_ambiguous'",
    ).get()).toEqual({ resolution: 'user_revalidated' });
    db.close();
  });
});

describe('统一模型准入（route，design §5.4）', () => {
  function route(db: Database.Database) {
    return resolveLLMRoute('standard', db);
  }
  function observe(
    db: Database.Database,
    connectionId: string,
    modelId: string,
    outcome: Parameters<typeof recordModelObservation>[1]['outcome'],
    extra: { backoffUntil?: string | null } = {},
  ) {
    const binding = getAuthBinding(db, connectionId)!;
    recordModelObservation(db, {
      connectionId,
      scopeKey: binding.scopeKey,
      authEpoch: binding.authEpoch,
      modelId,
      selectionMode: 'pinned_id',
      outcome,
      source: 'business',
      backoffUntil: extra.backoffUntil ?? null,
    });
  }

  it('新发现或手动输入、已被选入路由的模型允许首次后台调用（firstCall）', async () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db, 'codex-cli');
    configState.current.llm.standard_connection = connectionId;
    configState.current.llm.standard_provider = 'codex-cli';
    configState.current.llm.standard_model = 'gpt-9.9-datapilot-preview';
    expect(route(db).admission).toEqual({ allowed: true, selectionMode: 'pinned_id', firstCall: true });

    setUsageDb(db);
    runCliLLMMock.mockResolvedValue({
      text: 'first-call-ok',
      selectedModelAlias: 'gpt-9.9-datapilot-preview',
      actualModel: 'gpt-9.9-datapilot-preview',
      inputTokens: 1,
      cachedInputTokens: 0,
      outputTokens: 1,
      reasoningTokens: 0,
      providerUsage: null,
    });
    await expect(callLLM({ prompt: 'x', model: 'standard', operationName: 'first-call' }))
      .resolves.toBe('first-call-ok');
    expect(runCliLLMMock).toHaveBeenCalledTimes(1);
    expect(runCliLLMMock.mock.calls[0][2]).toMatchObject({ modelAlias: 'gpt-9.9-datapilot-preview' });

    // A historical success in the same scope/epoch: allowed, no longer a first call.
    observe(db, connectionId, 'gpt-9.9-datapilot-preview', 'success');
    expect(route(db).admission).toEqual({ allowed: true, selectionMode: 'pinned_id', firstCall: false });
    db.close();
  });

  it('scope unknown 阻断后台调用且不调用模型', async () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db, 'claude-cli', { scopeState: 'unknown' });
    configState.current.llm.standard_connection = connectionId;
    configState.current.llm.standard_provider = 'claude-cli';
    const resolved = route(db);
    expect(resolved.admission).toMatchObject({ allowed: false, reason: 'scope_unknown' });
    expect(() => assertRouteCallable(resolved)).toThrowError(
      expect.objectContaining({ kind: 'scope_unknown', connectionId }),
    );
    setUsageDb(db);
    await expect(callLLM({ prompt: 'x', model: 'standard' }))
      .rejects.toMatchObject({ kind: 'scope_unknown' });
    expect(runCliLLMMock).not.toHaveBeenCalled();
    db.close();
  });

  it('模型级故障只阻断该模型：mismatch / model_rejected / backoff；同连接其他模型不受影响', () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db, 'claude-cli');
    configState.current.llm.standard_connection = connectionId;
    configState.current.llm.standard_provider = 'claude-cli';
    configState.current.llm.standard_model = 'claude-sonnet-4-6';

    observe(db, connectionId, 'claude-sonnet-4-6', 'mismatch');
    expect(() => assertRouteCallable(route(db))).toThrowError(
      expect.objectContaining({ kind: 'model_mismatch' }),
    );
    observe(db, connectionId, 'claude-sonnet-4-6', 'model_rejected');
    expect(() => assertRouteCallable(route(db))).toThrowError(
      expect.objectContaining({ kind: 'model_unavailable' }),
    );
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    observe(db, connectionId, 'claude-sonnet-4-6', 'temporary_failure', { backoffUntil: retryAt });
    const backedOff = route(db);
    expect(backedOff.admission).toMatchObject({ allowed: false, reason: 'backoff', retryAt });
    expect(() => assertRouteCallable(backedOff)).toThrowError(
      expect.objectContaining({ kind: 'model_backoff' }),
    );
    observe(db, connectionId, 'claude-sonnet-4-6', 'temporary_failure', {
      backoffUntil: new Date(Date.now() - 1_000).toISOString(),
    });
    expect(() => assertRouteCallable(route(db))).not.toThrow();

    observe(db, connectionId, 'claude-sonnet-4-6', 'model_rejected');
    configState.current.llm.standard_model = 'claude-opus-4-1';
    expect(() => assertRouteCallable(route(db))).not.toThrow();
    expect(db.prepare('SELECT status FROM model_connections WHERE id = ?').get(connectionId))
      .toEqual({ status: 'online' });
    db.close();
  });

  it('epoch 变化后旧 epoch 的模型故障只作历史，不再阻断', () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db, 'claude-cli');
    configState.current.llm.standard_connection = connectionId;
    configState.current.llm.standard_provider = 'claude-cli';
    observe(db, connectionId, 'claude-sonnet-4-6', 'model_rejected');
    expect(route(db).admission).toMatchObject({ allowed: false, reason: 'model_rejected' });
    reconcileAuthBinding(db, {
      connectionId,
      auth: cliAuth('claude-cli', 'known', 'datapilot-org'),
      cliGeneration: 'generation-fixture',
      authStoreSignal: null, identityProbe: { status: 'observed' },
    });
    expect(route(db).admission).toEqual({ allowed: true, selectionMode: 'pinned_id', firstCall: true });
    db.close();
  });

  it('环境状态阻断：checking/testing → busy，ambiguous，环境失败 → unavailable', () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db, 'claude-cli');
    configState.current.llm.standard_connection = connectionId;
    configState.current.llm.standard_provider = 'claude-cli';
    const expectations: Array<[string, string]> = [
      ['checking', 'connection_busy'],
      ['testing', 'connection_busy'],
      ['ambiguous', 'ambiguous_outcome'],
      ['not_authenticated', 'connection_unavailable'],
      ['unsupported_version', 'connection_unavailable'],
      ['offline', 'connection_unavailable'],
      ['unconfigured', 'connection_unavailable'],
    ];
    for (const [status, kind] of expectations) {
      db.prepare('UPDATE model_connections SET status = ? WHERE id = ?').run(status, connectionId);
      expect(() => assertRouteCallable(route(db)), status).toThrowError(expect.objectContaining({ kind }));
    }
    for (const status of ['untested', 'online', 'degraded']) {
      db.prepare('UPDATE model_connections SET status = ? WHERE id = ?').run(status, connectionId);
      expect(() => assertRouteCallable(route(db)), status).not.toThrow();
    }
    db.close();
  });

  it('尚无认证绑定（升级后未复检）的 CLI 连接：route 不预判 scope，交给 service 建立绑定后在租约内再准入', async () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db, 'claude-cli', { scopeState: null });
    configState.current.llm.standard_connection = connectionId;
    configState.current.llm.standard_provider = 'claude-cli';
    expect(getAuthBinding(db, connectionId)).toBeNull();
    setUsageDb(db);
    runCliLLMMock.mockResolvedValue({
      text: 'ok',
      selectedModelAlias: 'default',
      actualModel: null,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      providerUsage: null,
    });
    await expect(callLLM({ prompt: 'x', model: 'standard', operationName: 'post-upgrade' }))
      .resolves.toBe('ok');
    expect(runCliLLMMock).toHaveBeenCalledTimes(1);
    db.close();
  });
});

describe('后台 CLI 调用重试边界', () => {
  it.each(['claude-cli', 'codex-cli'] as const)('counts cached input according to the %s usage shape', async provider => {
    const db = freshDb();
    try {
      configState.current.llm.standard_connection = configureCliConnection(db, provider);
      configState.current.llm.standard_provider = provider;
      setUsageDb(db);
      runCliLLMMock.mockResolvedValue({
        text: 'ok', actualModel: null, inputTokens: 10, cachedInputTokens: 3, outputTokens: 5, reasoningTokens: 2,
        providerUsage: provider === 'claude-cli' ? { cache_creation_input_tokens: 2 } : {},
      });
      await expect(callLLM({ prompt: 'fixture' })).resolves.toBe('ok');
      expect(db.prepare('SELECT input_tokens, cached_input_tokens, output_tokens FROM llm_usage_log').get())
        .toEqual({ input_tokens: provider === 'claude-cli' ? 15 : 10,
          cached_input_tokens: provider === 'claude-cli' ? 5 : 3, output_tokens: 5 });
    } finally { db.close(); }
  });

  it('retryable CLI transient failure 也只调用一次模型', async () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db);
    configState.current.llm.standard_connection = connectionId;
    configState.current.llm.standard_provider = 'claude-cli';
    setUsageDb(db);
    runCliLLMMock.mockRejectedValue(new CliLLMError(
      'transient',
      'temporary process failure',
      { retryable: true },
    ));

    await expect(callLLM({
      prompt: 'single attempt',
      model: 'standard',
      operationName: 'runtime-integration',
    })).rejects.toMatchObject({ kind: 'transient' });
    expect(runCliLLMMock).toHaveBeenCalledTimes(1);
    db.close();
  });

  it('CLI 已成功后健康状态落库失败仍返回模型文本且不重放', async () => {
    const db = freshDb();
    const connectionId = configureCliConnection(db);
    configState.current.llm.standard_connection = connectionId;
    configState.current.llm.standard_provider = 'claude-cli';
    setUsageDb(db);
    runCliLLMMock.mockResolvedValue({
      text: 'provider-success',
      selectedModelAlias: 'claude-sonnet-4-6',
      actualModel: 'claude-sonnet-4-6',
      inputTokens: 10,
      cachedInputTokens: 0,
      outputTokens: 2,
      reasoningTokens: 0,
      providerUsage: null,
    });
    const originalPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('UPDATE llm_connection_health')) {
        throw new Error('simulated health bookkeeping failure');
      }
      return originalPrepare(sql);
    });

    await expect(callLLM({
      prompt: 'completed once',
      model: 'standard',
      operationName: 'runtime-health-failure',
    })).resolves.toBe('provider-success');
    expect(runCliLLMMock).toHaveBeenCalledTimes(1);
    prepareSpy.mockRestore();
    db.close();
  });
});

describe('provider 成功后的本地记账边界', () => {
  it('非 CLI provider 已成功后，健康状态数据库故障不会改写主调用结果语义', () => {
    const db = freshDb();
    db.close();
    expect(() => recordConnectionSuccessBestEffort(db, {
      scopeId: 'mc_http',
      connectionId: 'mc_http',
      providerType: 'ollama',
      modelAlias: 'qwen-local',
      actualModel: 'qwen-local',
      outcome: 'success',
      probeToken: null,
    }, 'OpenAI-compatible')).not.toThrow();
  });
});
