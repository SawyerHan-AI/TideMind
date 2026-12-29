/**
 * 云端返回 401 时强制刷新（设计 primary-device-acceptance-fixes §4.4 c、§10.6）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// --- 共享 mock 状态 --------------------------------------------------------

interface MockState {
  tmpDir: string;
  storage: Map<string, Buffer>;
  // fetch 调用计数,测 mutex 关键不变量
  fetchCalls: number;
}

const state: MockState = {
  tmpDir: '',
  storage: new Map(),
  fetchCalls: 0,
};

// electron mock — auth-client.ts 顶层 import 'electron'(safeStorage 只在 legacy
// 路径用,本测试走 mocked secure-store,所以 safeStorage 给最低限度 stub 就够了)。
// 注意双路径 mock,理由参见 secure-store.test.ts:vitest 不会自动把 bare 'electron'
// mock 应用到 client/node_modules/electron/index.js 的解析结果。
const electronMock = {
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(() => Buffer.alloc(0)),
    decryptString: vi.fn(() => ''),
  },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: { isSupported: () => false },
  app: { getPath: () => state.tmpDir },
};
vi.mock('electron', () => electronMock);
vi.mock('../../client/node_modules/electron/index.js', () => electronMock);

// secure-store mock:每个 (service, account) 用 Map 模拟 keychain。
// isUsingNative=false 让 migrateLegacyAuthIfNeeded 直接 short-circuit。
vi.mock('../../client/electron/cloud/secure-store.js', () => ({
  secureStore: {
    isUsingNative: () => false,
    isAvailable: () => true,
    set: (s: string, a: string, v: Buffer) => { state.storage.set(`${s}::${a}`, Buffer.from(v)); },
    get: (s: string, a: string) => state.storage.get(`${s}::${a}`) ?? null,
    delete: (s: string, a: string) => { state.storage.delete(`${s}::${a}`); },
  },
}));

vi.mock('../../client/electron/cloud/sync-client.js', () => ({ destroySyncClient: vi.fn() }));
vi.mock('../../client/electron/cloud/vector-runtime.js', () => ({ refreshDesktopVectorRuntime: vi.fn() }));

vi.mock('../../src/config.js', () => ({
  getDataDir: () => state.tmpDir,
  getConfig: () => ({ general: { data_dir: state.tmpDir }, cloud: { server_url: 'https://cloud.test.example' } }),
}));

vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

// --- 测试主体 --------------------------------------------------------------

/** 已登录，访问令牌在本机看来还有 50 分钟才到期（不会走到期刷新）。 */
function seedValidAuth(refreshToken = 'rt-1'): void {
  state.storage.set('TideMind::cloud-auth', Buffer.from(JSON.stringify({
    accessToken: 'access-1', refreshToken, userId: 'u-1', email: 'starsea@example.test', plan: 'free',
    expiresAt: Date.now() + 50 * 60_000, lastSyncedAt: null,
  }), 'utf-8'));
}
async function loadAuthClient(): Promise<typeof import('../../client/electron/cloud/auth-client.js')> {
  vi.resetModules();
  const mod = await import('../../client/electron/cloud/auth-client.js');
  mod.initAuth();
  return mod;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const tokens = (n: number) => new Response(JSON.stringify({ access_token: `access-${n}`, refresh_token: `rt-${n}`, expires_in: 3600 }), { status: 200 });

describe('reportUnauthorized: a 401 from the cloud forces one real refresh', () => {
  let originalFetch: typeof globalThis.fetch;
  beforeEach(() => {
    state.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-unauthorized-test-'));
    state.storage = new Map();
    state.fetchCalls = 0;
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    fs.rmSync(state.tmpDir, { recursive: true, force: true });
  });
  const respond = (make: () => Response | Promise<Response>) => {
    globalThis.fetch = vi.fn(async () => { state.fetchCalls++; return make(); }) as unknown as typeof fetch;
  };

  it('the cloud rejects the refresh: the session is cleared and the listener runs once', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    const cleared = vi.fn();
    auth.setAuthClearedListener(cleared);
    respond(() => new Response(JSON.stringify({ error: 'Refresh token revoked' }), { status: 401 }));
    expect(await auth.refreshTokenIfNeeded()).toBe('access-1');       // 本机认为未到期：不发请求
    expect(state.fetchCalls).toBe(0);
    expect(await auth.reportUnauthorized()).toBe('signed_out');
    expect(state.fetchCalls).toBe(1);
    expect(auth.isLoggedIn()).toBe(false);
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(await auth.reportUnauthorized()).toBe('unchanged');        // 已登出：不再请求
    expect(state.fetchCalls).toBe(1);
  });

  it('the refresh succeeds: stays signed in with the new tokens', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    respond(() => tokens(2));
    expect(await auth.reportUnauthorized()).toBe('refreshed');
    expect(auth.isLoggedIn()).toBe(true);
    expect(await auth.refreshTokenIfNeeded()).toBe('access-2');
  });

  it.each([
    ['a network error', () => { throw new Error('offline'); }],
    ['a server error', () => new Response('boom', { status: 503 })],
  ])('%s keeps the session', async (_name, make) => {
    seedValidAuth();
    const auth = await loadAuthClient();
    respond(make as () => Response);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = auth.reportUnauthorized();
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toBe('unchanged');
    expect(auth.isLoggedIn()).toBe(true);
  }, 30_000);

  it('is throttled to one refresh per minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-20T00:00:00Z'));
    seedValidAuth();
    const auth = await loadAuthClient();
    let n = 1;
    respond(() => tokens(++n));
    expect(await auth.reportUnauthorized()).toBe('refreshed');
    expect(await auth.reportUnauthorized()).toBe('unchanged');
    expect(state.fetchCalls).toBe(1);
    vi.setSystemTime(new Date('2026-11-20T00:01:01Z'));
    expect(await auth.reportUnauthorized()).toBe('refreshed');
    expect(state.fetchCalls).toBe(2);
  });

  it('concurrent reports and an expiry refresh share one request (a second submission would trip reuse detection)', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    respond(async () => { await gate; return tokens(2); });
    const a = auth.reportUnauthorized();
    const b = auth.reportUnauthorized();
    auth.updateCloudAuth({ expiresAt: Date.now() + 1000 });            // 让到期刷新也想发请求
    const c = auth.refreshTokenIfNeeded();
    release();
    expect(await a).toBe('refreshed');
    expect(await b).toBe('refreshed');
    expect(await c).toBe('access-2');
    expect(state.fetchCalls).toBe(1);
  });

  it('noteUnauthorized only reacts to 401', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    const { noteUnauthorized } = await import('../../client/electron/cloud/unauthorized.js');
    respond(() => tokens(2));
    noteUnauthorized(403); noteUnauthorized(500); noteUnauthorized(200);
    expect(state.fetchCalls).toBe(0);
    noteUnauthorized(401);
    expect(state.fetchCalls).toBe(1);
    // 等待已经开始的刷新，避免异步写入溢出到下一例。
    expect(await auth.reportUnauthorized()).toBe('refreshed');
    expect(state.fetchCalls).toBe(1);
  });

  it('signing out asks the cloud with a fresh token when the cached one has expired', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    auth.updateCloudAuth({ expiresAt: Date.now() - 1000 });
    const seen: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push(`${String(url).replace('https://cloud.test.example', '')} ${(init?.headers as Record<string, string> | undefined)?.Authorization ?? ''}`.trim());
      return String(url).endsWith('/auth/token') ? tokens(2) : new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    await auth.logout();
    expect(seen).toEqual(['/auth/token', '/auth/logout Bearer access-2']);
    expect(auth.isLoggedIn()).toBe(false);
  });

  it.each(['password', 'oauth'])('keeps the current account active until the %s profile is ready', async mode => {
    seedValidAuth();
    const auth = await loadAuthClient();
    await import('../../client/electron/cloud/session.js');
    const { destroySyncClient } = await import('../../client/electron/cloud/sync-client.js');
    const stopped: string[] = [];
    vi.mocked(destroySyncClient).mockImplementation(() => { stopped.push(auth.getCloudAuth()!.userId); });
    const profile = deferred<Response>();
    const sent = deferred<void>();
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/auth/login') || url.endsWith('/auth/token')) return tokens(2);
      sent.resolve();
      return profile.promise;
    }) as unknown as typeof fetch;
    const pending = mode === 'oauth'
      ? auth.handleOAuthCallback(new URL(auth.getLoginUrl()).searchParams.get('redirect') + '&code=fixture')
      : auth.login('second@example.test', 'example');
    await sent.promise;
    const active = await auth.refreshTokenIfNeeded();
    auth.updateCloudAuth({ lastSyncedAt: '2026-12-01T00:00:00Z' });
    const stored = JSON.parse(state.storage.get('TideMind::cloud-auth')!.toString());
    profile.resolve(Response.json({ user: { id: 'second', email: 'second@example.test' } }));
    await pending;
    expect(active).toBe('access-1');
    expect(stopped).toEqual(['u-1']);
    expect(stored).toMatchObject({ userId: 'u-1', accessToken: 'access-1' });
    expect(auth.getCloudAuth()).toMatchObject({ userId: 'second', accessToken: 'access-2', lastSyncedAt: null });
  });

  it('still accepts the legacy browser callback without a token exchange', async () => {
    const auth = await loadAuthClient();
    const redirect = new URL(auth.getLoginUrl()).searchParams.get('redirect');
    respond(() => Response.json({ user: { id: 'legacy', email: 'legacy@example.test' } }));
    const credentials = await auth.handleOAuthCallback(redirect + '&access_token=fixture&refresh_token=legacy');
    expect(credentials).toMatchObject({ userId: 'legacy', accessToken: 'fixture' });
    expect(credentials.expiresAt).toBeGreaterThan(Date.now());
    expect(state.fetchCalls).toBe(1);
  });

  it('an earlier browser callback cannot cancel the current browser sign-in', async () => {
    const auth = await loadAuthClient();
    const first = new URL(auth.getLoginUrl()).searchParams.get('redirect') + '&code=first';
    const second = new URL(auth.getRegisterUrl()).searchParams.get('redirect') + '&code=second';
    respond(() => state.fetchCalls === 1 ? tokens(2) : Response.json({ user: { id: 'second' } }));
    await expect(auth.handleOAuthCallback(first)).rejects.toThrow('OAuth state mismatch');
    expect(state.fetchCalls).toBe(0);
    await expect(auth.handleOAuthCallback(second)).resolves.toMatchObject({ userId: 'second' });
    await expect(auth.handleOAuthCallback(second)).rejects.toThrow('OAuth state mismatch');
    expect(state.fetchCalls).toBe(2);
  });

  it('opening a new browser sign-in supersedes an older exchange still in progress', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    const first = new URL(auth.getLoginUrl()).searchParams.get('redirect') + '&code=first';
    const exchange = deferred<Response>();
    respond(() => state.fetchCalls === 1 ? exchange.promise : Response.json({ user: { id: 'second' } }));
    const pending = auth.handleOAuthCallback(first);
    auth.getLoginUrl();
    exchange.resolve(tokens(2));
    await expect(pending).rejects.toThrow('Sign-in superseded');
    expect(auth.getCloudAuth()?.userId).toBe('u-1');
  });

  it('password login closes a pending browser sign-in', async () => {
    const auth = await loadAuthClient();
    const first = new URL(auth.getLoginUrl()).searchParams.get('redirect') + '&code=first';
    respond(() => state.fetchCalls % 2 ? tokens(2) : Response.json({ user: { id: 'second' } }));
    await auth.login('second@example.test', 'example');
    await expect(auth.handleOAuthCallback(first)).rejects.toThrow('OAuth state mismatch');
    expect(state.fetchCalls).toBe(2);
    expect(auth.getCloudAuth()?.userId).toBe('second');
  });

  it.each(['login', 'refresh'])('a malformed successful %s response cannot replace valid credentials', async mode => {
    seedValidAuth();
    const auth = await loadAuthClient();
    respond(() => Response.json({ access_token: 'incomplete', expires_in: 3600 }));
    if (mode === 'refresh') {
      auth.updateCloudAuth({ expiresAt: 0 });
      await expect(auth.refreshTokenIfNeeded()).rejects.toThrow('Invalid token response');
    } else {
      await expect(auth.login('second@example.test', 'example')).rejects.toThrow('Invalid token response');
    }
    expect(auth.getCloudAuth()?.accessToken).toBe('access-1');
    expect((await loadAuthClient()).getCloudAuth()?.refreshToken).toBe('rt-1');
  });

  it('a logout during profile lookup cancels the pending login and leaves storage empty', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    const profile = deferred<Response>();
    const sent = deferred<void>();
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/auth/login')) return tokens(2);
      if (url.endsWith('/auth/logout')) return Response.json({});
      sent.resolve();
      return profile.promise;
    }) as unknown as typeof fetch;
    const pending = auth.login('second@example.test', 'example');
    await sent.promise;
    await auth.logout();
    profile.resolve(Response.json({ user: { id: 'second' } }));
    await expect(pending).rejects.toThrow('Sign-in superseded');
    expect(auth.isLoggedIn()).toBe(false);
    expect(state.storage.size).toBe(0);
  });

  it('an unavailable profile does not prevent a valid sign-in', async () => {
    const auth = await loadAuthClient();
    respond(() => state.fetchCalls === 1 ? tokens(2) : new Response('', { status: 503 }));
    await auth.login('second@example.test', 'example');
    expect(auth.getCloudAuth()).toMatchObject({ email: 'second@example.test', userId: '', accessToken: 'access-2' });
    expect((await loadAuthClient()).getCloudAuth()?.accessToken).toBe('access-2');
  });

  it.each(['expiry', '401'])('logout uses the old in-flight %s refresh even when a new account signs in', async mode => {
    seedValidAuth();
    const auth = await loadAuthClient();
    const rotated = deferred<Response>();
    const revoked: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/token')) return rotated.promise;
      if (url.endsWith('/auth/login')) return tokens(2);
      if (url.endsWith('/auth/logout')) {
        revoked.push((init?.headers as Record<string, string>).Authorization);
        return Response.json({});
      }
      return Response.json({ user: { id: 'second', email: 'second@example.test' } });
    }) as unknown as typeof fetch;
    if (mode === 'expiry') auth.updateCloudAuth({ expiresAt: 0 });
    const oldRead = mode === 'expiry' ? auth.refreshTokenIfNeeded() : auth.reportUnauthorized();
    const signOut = auth.logout();
    await auth.login('second@example.test', 'example');
    rotated.resolve(tokens(3));
    await signOut;
    expect(await oldRead).toBe(mode === 'expiry' ? null : 'unchanged');
    expect(revoked).toEqual(['Bearer access-3']);
    expect(auth.getCloudAuth()).toMatchObject({ userId: 'second', accessToken: 'access-2' });
  });

  it('still uses the same account billing fallback after a temporary refresh failure', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    auth.updateCloudAuth({ expiresAt: 0 });
    const billingUrl = 'https://billing.example.test/portal';
    respond(() => state.fetchCalls === 1 ? new Response('temporary', { status: 429 }) : Response.redirect(billingUrl));
    expect(await auth.authedRedirectLocation('/api/v1/billing/portal')).toBe(billingUrl);
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/billing/portal'), expect.objectContaining({ headers: { Authorization: 'Bearer access-1' } }),
    );
  });

  it.each(['refresh', 'redirect'])('discards the old account billing request when switching during %s', async phase => {
    seedValidAuth();
    const auth = await loadAuthClient();
    if (phase === 'refresh') auth.updateCloudAuth({ expiresAt: 0 });
    const response = deferred<Response>();
    const sent = deferred<void>();
    const billing: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/login')) return tokens(2);
      if (url.endsWith('/auth/me')) return Response.json({ user: { id: 'second' } });
      if (url.endsWith('/portal')) billing.push((init?.headers as Record<string, string>).Authorization);
      sent.resolve();
      return response.promise;
    }) as unknown as typeof fetch;
    const redirect = auth.authedRedirectLocation('/api/v1/billing/portal');
    await sent.promise;
    await auth.login('second@example.test', 'example');
    response.resolve(phase === 'refresh'
      ? new Response('temporary', { status: 429 })
      : Response.redirect('https://billing.example.test/old'));
    expect(await redirect).toBeNull();
    expect(billing).toEqual(phase === 'refresh' ? [] : ['Bearer access-1']);
  });

  it('a completed logout of the previous sign-in leaves the new sign-in and its persisted credentials intact', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    const logout = deferred<Response>();
    const sent = deferred<void>();
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/logout')) {
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer access-1');
        sent.resolve();
        return logout.promise;
      }
      if (url.endsWith('/auth/login')) return tokens(2);
      return Response.json({ user: { id: 'second', email: 'second@example.test' } });
    }) as unknown as typeof fetch;
    const pending = auth.logout();
    await sent.promise;
    await auth.login('second@example.test', 'example');
    logout.resolve(Response.json({}));
    await pending;
    expect(auth.getCloudAuth()?.userId).toBe('second');
    expect((await loadAuthClient()).getCloudAuth()?.accessToken).toBe('access-2');
  });

  it('an expired refresh cannot return credentials from a replacement session or clear its in-flight refresh', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    auth.updateCloudAuth({ expiresAt: 0 });
    const first = deferred<Response>();
    const second = deferred<Response>();
    let requests = 0;
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/auth/login')) return tokens(2);
      if (url.endsWith('/auth/token')) return ++requests === 1 ? first.promise : second.promise;
      return Response.json({ user: { id: 'second', email: 'second@example.test' } });
    }) as unknown as typeof fetch;
    const oldRead = auth.refreshTokenIfNeeded();
    await auth.login('second@example.test', 'example');
    auth.updateCloudAuth({ expiresAt: 0 });
    const newRead = auth.refreshTokenIfNeeded();
    first.resolve(tokens(3));
    expect(await oldRead).toBeNull();
    const sameRead = auth.refreshTokenIfNeeded();
    second.resolve(tokens(4));
    expect(await Promise.all([newRead, sameRead])).toEqual(['access-4', 'access-4']);
    expect(requests).toBe(2);
    expect(auth.getCloudAuth()).toMatchObject({ userId: 'second', refreshToken: 'rt-4' });
  });

  it('switching accounts while /me is decoding the response cannot overwrite the current plan', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    const decoding = deferred<void>();
    const plan = deferred<unknown>();
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/login')) return tokens(2);
      if ((init?.headers as Record<string, string>).Authorization === 'Bearer access-1') {
        return { ok: true, json: () => { decoding.resolve(); return plan.promise; } };
      }
      return Response.json({ user: { id: 'second', email: 'second@example.test', plan: 'pro' } });
    }) as unknown as typeof fetch;
    const previous = auth.refreshPlanNow();
    await decoding.promise;
    await auth.login('second@example.test', 'example');
    plan.resolve({ user: { plan: 'team' } });
    await previous;
    expect(auth.getCloudAuth()).toMatchObject({ userId: 'second', plan: 'pro' });
  });

  it('a refresh completing after the logout deadline revokes the late token without restoring local auth', async () => {
    seedValidAuth();
    const auth = await loadAuthClient();
    auth.updateCloudAuth({ expiresAt: 0 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const late = deferred<Response>();
    const seen: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/token')) return late.promise;
      seen.push((init?.headers as Record<string, string>).Authorization);
      return Response.json({});
    }) as unknown as typeof fetch;
    const pending = auth.logout();
    await vi.advanceTimersByTimeAsync(5_001);
    await pending;
    expect(auth.isLoggedIn()).toBe(false);
    late.resolve(tokens(2));
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(['Bearer access-1', 'Bearer access-2']);
    expect(auth.isLoggedIn()).toBe(false);
    expect(state.storage.has('TideMind::cloud-auth')).toBe(false);
  });

  it('a refresh answered after the user signed in again does not overwrite the new sign-in', async () => {
    seedValidAuth('rt-old');
    const auth = await loadAuthClient();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    globalThis.fetch = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/auth/token')) { await gate; return tokens(9); }
      if (u.endsWith('/auth/login')) return new Response(JSON.stringify({ access_token: 'access-new', refresh_token: 'rt-new', expires_in: 3600 }), { status: 200 });
      return new Response(JSON.stringify({ user: { id: 'u-2', email: 'datapilot@example.test', plan: 'pro' } }), { status: 200 });
    }) as unknown as typeof fetch;
    const pending = auth.reportUnauthorized();
    await auth.login('datapilot@example.test', 'DataPilot-pass-1');
    release();
    await pending;
    expect(auth.getCloudAuth()).toMatchObject({ accessToken: 'access-new', refreshToken: 'rt-new', email: 'datapilot@example.test' });
  });

  it('a rejected refresh of the previous sign-in does not sign the new one out', async () => {
    seedValidAuth('rt-old');
    const auth = await loadAuthClient();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    globalThis.fetch = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/auth/token')) { await gate; return new Response('{}', { status: 401 }); }
      if (u.endsWith('/auth/login')) return new Response(JSON.stringify({ access_token: 'access-new', refresh_token: 'rt-new', expires_in: 3600 }), { status: 200 });
      return new Response(JSON.stringify({ user: { id: 'u-2', email: 'datapilot@example.test' } }), { status: 200 });
    }) as unknown as typeof fetch;
    const pending = auth.reportUnauthorized();
    await auth.login('datapilot@example.test', 'DataPilot-pass-1');
    release();
    await pending;
    expect(auth.isLoggedIn()).toBe(true);
    expect(auth.getCloudAuth()?.accessToken).toBe('access-new');
  });
});
