import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const { home, handlers, db, notify, release, stop, start, refresh, signedIn, generation, electronMock } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const os = await vi.importActual<typeof import('node:os')>('node:os');
  const handlers = new Map<string, Handler>();
  return {
    home: fs.mkdtempSync(path.join(os.tmpdir(), 'config-ipc-')),
    handlers,
    db: { current: null as Database.Database | null },
    notify: vi.fn(),
    release: vi.fn(),
    stop: vi.fn(),
    start: vi.fn(),
    refresh: vi.fn(async () => null as unknown),
    signedIn: vi.fn(() => false),
    generation: vi.fn(() => 0),
    electronMock: {
      ipcMain: { handle: (key: string, fn: Handler) => handlers.set(key, fn) },
      BrowserWindow: { getAllWindows: () => [] },
      dialog: {},
    },
  };
});
vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>();
  return { ...os, default: { ...os, homedir: () => home, userInfo: () => ({ username: 'fixture' }) } };
});
vi.mock('electron', () => electronMock);
vi.mock('../../client/node_modules/electron/index.js', () => electronMock);
vi.mock('../../client/electron/db.js', () => ({ getClientDb: () => db.current }));
vi.mock('../../client/electron/cloud/vector-runtime.js', () => ({ refreshDesktopVectorRuntime: refresh }));
vi.mock('../../client/electron/cloud/primary-device.js', () => ({ releasePrimaryIfHeld: release, evaluateLocalRole: vi.fn() }));
vi.mock('../../client/electron/cloud/sync-client.js', () => ({
  destroySyncClient: stop, createCloudSyncClient: () => ({ start, getStatus: () => 'idle' }),
}));
vi.mock('../../client/electron/cloud/auth-client.js', () => ({ isLoggedIn: signedIn, currentSignInGeneration: generation }));
vi.mock('../../client/electron/workers/metabolism-worker-runtime-mutations.js', () => ({ notifyMetabolismWorkerRuntimeMutation: notify }));
vi.mock('../../client/electron/runtime/runtime-paths.js', () => ({}));
vi.mock('../../client/electron/i18n.js', () => ({ mainT: (key: string) => key }));
vi.mock('@server/llm/client.js', () => ({ clearClientCache: vi.fn() }));
vi.mock('@server/db/nodes.js', () => ({ createNode: vi.fn() }));

import { getConfig, getLoadedConfigSourcePath, loadConfig, resetConfigCache } from '../../src/config.js';
import { registerConfigHandlers } from '../../client/electron/ipc/config.js';
import { registerCloudHandlers } from '../../client/electron/ipc/cloud.js';
import { registerHealthHandlers } from '../../client/electron/ipc/health.js';
import { setUpdateChannel } from '../../client/electron/updater/channel.js';

const root = path.join(home, '.tidemind');
const entry = path.join(root, 'config.toml');
const custom = path.join(home, 'active data');
const invoke = (name: string, ...args: unknown[]) => handlers.get(name)!(null, ...args);
function register(dataDir = root) {
  registerConfigHandlers(dataDir);
  registerHealthHandlers(dataDir);
  registerCloudHandlers(db.current!);
}

beforeEach(() => {
  resetConfigCache();
  vi.clearAllMocks();
  signedIn.mockReturnValue(false);
  generation.mockReturnValue(0);
  handlers.clear();
  fs.mkdirSync(root, { recursive: true });
  db.current = new Database(':memory:');
  db.current.exec('CREATE TABLE strategy_versions (strategy_name, version, content, change_reason, changed_by, created)');
});
afterEach(() => {
  resetConfigCache();
  db.current!.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const name of fs.readdirSync(home)) fs.rmSync(path.join(home, name), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe('desktop config entry', () => {
  it('uses the same custom-directory config as cold start, even when a stale copy exists', async () => {
    fs.mkdirSync(custom);
    fs.writeFileSync(entry, '[general]\ndata_dir = "~/active data"\n[gemini]\napi_key = "fixture"\n[vertex]\nproject_id = "current"\n');
    const stale = path.join(custom, 'config.toml');
    const original = '[vertex]\nproject_id = "stale"\n';
    fs.writeFileSync(stale, original);
    register(custom);
    expect(invoke('config:get')).toMatchObject({ vertex: { project_id: 'current' } });
    expect(invoke('health:vertex')).toMatchObject({ projectId: 'current' });
    expect(invoke('config:update', { llm: { light_model: 'edited' } })).toEqual({ success: true });
    await setUpdateChannel('beta');
    resetConfigCache();
    expect(getConfig()).toMatchObject({
      general: { data_dir: custom }, gemini: { api_key: 'fixture' },
      llm: { light_model: 'edited' }, update: { channel: 'beta' },
    });
    expect(fs.readFileSync(stale, 'utf8')).toBe(original);
  });

  it('rereads legacy health preferences while resolving credentials in the data directory', async () => {
    fs.mkdirSync(custom);
    fs.writeFileSync(entry, '[general]\ndata_dir = "~/active data"\n[vertex]\nproject_id = "configured"\nregion = "global"\n');
    fs.writeFileSync(path.join(custom, 'vertex-credentials.json'), '{"type":"service_account","project_id":"from-file"}');
    register(custom);
    expect(invoke('health:vertex')).toEqual({ configured: true, region: 'global', projectId: 'configured', hasCredentials: true });
    fs.writeFileSync(entry, '[general]\ndata_dir = "~/active data"\n[vertex]\nregion = "us-east5"\n');
    expect(invoke('health:vertex')).toEqual({ configured: true, region: 'us-east5', projectId: 'from-file', hasCredentials: true });
    await expect(invoke('health:ollama')).resolves.toBeNull();
  });

  it('keeps an explicitly loaded config source across update and refresh', async () => {
    const explicit = path.join(home, 'custom-entry.toml');
    fs.writeFileSync(explicit, '[general]\ndata_dir = "~/active data"\n');
    loadConfig(explicit);
    register(custom);
    expect(invoke('config:update', { onboarding_completed: true })).toEqual({ success: true });
    expect(getConfig()).toMatchObject({ general: { data_dir: custom }, onboarding_completed: true });
    await setUpdateChannel('beta');
    expect(getLoadedConfigSourcePath()).toBe(explicit);
    expect(invoke('config:get')).toMatchObject({ onboarding_completed: true, update: { channel: 'beta' } });
    expect(fs.existsSync(entry)).toBe(false);
    expect(fs.existsSync(path.join(custom, 'config.toml'))).toBe(false);
  });

  it('does not silently switch to another config after an explicit source becomes unreadable', async () => {
    const explicit = path.join(home, 'custom-entry.toml');
    fs.writeFileSync(explicit, '[general]\ndata_dir = "~/active data"\n');
    loadConfig(explicit);
    register(custom);
    fs.writeFileSync(explicit, '[broken');
    expect(invoke('config:get')).toEqual({});
    await expect(setUpdateChannel('beta')).rejects.toThrow();
    expect(fs.existsSync(entry)).toBe(false);
    expect(fs.readFileSync(explicit, 'utf8')).toBe('[broken');
    fs.writeFileSync(explicit, '[general]\ndata_dir = "~/active data"\n');
    await setUpdateChannel('beta');
    expect(invoke('config:get')).toMatchObject({ update: { channel: 'beta' } });
  });

  it.skipIf(process.platform === 'win32')('writes through the live symlink and keeps private file permissions', async () => {
    const target = path.join(home, 'shared.toml');
    fs.writeFileSync(target, '[general]\nuser_name = "original"\n', { mode: 0o600 });
    fs.symlinkSync('../shared.toml', entry);
    register();
    expect(invoke('config:update', { general: { user_name: 'changed' } })).toEqual({ success: true });
    await setUpdateChannel('beta');
    expect(fs.readlinkSync(entry)).toBe('../shared.toml');
    expect(parse(fs.readFileSync(target, 'utf8'))).toMatchObject({
      general: { user_name: 'changed' }, update: { channel: 'beta' },
    });
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('leaves a broken symlink untouched and reports failure', () => {
    fs.symlinkSync('../temporarily-missing.toml', entry);
    register();
    expect(invoke('config:update', { onboarding_completed: true })).toMatchObject({ success: false });
    expect(fs.readlinkSync(entry)).toBe('../temporarily-missing.toml');
    expect(notify).not.toHaveBeenCalled();
  });

  it('never writes an environment fallback to disk or leaks it into the old cache on failure', () => {
    register();
    const before = getConfig();
    const original = before.anthropic.api_key;
    vi.stubEnv('ANTHROPIC_API_KEY', 'fixture-env-override');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('fixture rename failure'); });
    expect(invoke('config:update', { onboarding_completed: true })).toMatchObject({ success: false });
    expect(before.anthropic.api_key).toBe(original);
    expect(invoke('config:update', { onboarding_completed: true })).toMatchObject({ success: true });
    expect(parse(fs.readFileSync(entry, 'utf8'))).toEqual({ onboarding_completed: true });
  });

  it('does not commit a patch the runtime would reject', () => {
    const initial = '[gates]\nvector_search = 123\n';
    fs.writeFileSync(entry, initial);
    register();
    expect(invoke('config:update', { embedding: { dimensions: 0 } })).toMatchObject({ success: false });
    expect(fs.readFileSync(entry, 'utf8')).toBe(initial);
    expect(getConfig().gates.vector_search).toBe(123);
    expect(notify).not.toHaveBeenCalled();
  });

  it('preserves invalid TOML, reports a failed rename, then accepts a retry', () => {
    fs.writeFileSync(entry, '[broken');
    register();
    expect(invoke('config:update', { onboarding_completed: true })).toMatchObject({ success: false, error: 'config_parse_failed' });
    expect(fs.readFileSync(entry, 'utf8')).toBe('[broken');
    const original = '[gates]\nvector_search = 123\n';
    fs.writeFileSync(entry, original);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('fixture rename failure'); });
    expect(invoke('config:update', { onboarding_completed: true })).toMatchObject({ success: false });
    expect(fs.readFileSync(entry, 'utf8')).toBe(original);
    expect(fs.readdirSync(root)).toEqual(['config.toml']);
    expect(notify).not.toHaveBeenCalled();
    expect(invoke('config:update', { onboarding_completed: true })).toEqual({ success: true });
    expect(getConfig()).toMatchObject({ gates: { vector_search: 123 }, onboarding_completed: true });
    expect(notify).toHaveBeenCalledWith('config');
  });

  it.each(['disable', 'account change'])('a pending enable cannot restart sync after %s', async action => {
    fs.writeFileSync(entry, '[cloud]\nsync_enabled = false\n');
    register();
    signedIn.mockReturnValue(true);
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    let enter!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    refresh.mockImplementationOnce(async () => { enter(); await pending; });
    const enabling = invoke('cloud:set-sync-enabled', true);
    await entered;
    if (action === 'disable') {
      expect(await invoke('cloud:set-sync-enabled', false)).toEqual({ success: true });
      expect(getConfig().cloud?.sync_enabled).toBe(false);
    } else {
      generation.mockReturnValue(1);
    }
    resume();
    await enabling;
    expect(start).not.toHaveBeenCalled();
  });

  it('starts one client if the saved enable is still current', async () => {
    fs.writeFileSync(entry, '[cloud]\nsync_enabled = false\n');
    register();
    signedIn.mockReturnValue(true);
    expect(await invoke('cloud:set-sync-enabled', true)).toEqual({ success: true });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a slow role release cannot overwrite intervening settings or create another config', async () => {
    fs.mkdirSync(custom);
    fs.writeFileSync(entry, '[general]\ndata_dir = "~/active data"\n[cloud]\nsync_enabled = true\n');
    register(custom);
    release.mockImplementationOnce(async () => {
      expect(invoke('config:update', { gates: { vector_search: 246 } })).toEqual({ success: true });
    });
    await expect(invoke('cloud:set-sync-enabled', false)).resolves.toEqual({ success: true });
    expect(release).toHaveBeenCalledTimes(1);
    resetConfigCache();
    expect(getConfig()).toMatchObject({ cloud: { sync_enabled: false, enabled: false }, gates: { vector_search: 246 } });
    expect(fs.existsSync(path.join(custom, 'config.toml'))).toBe(false);
  });

  it('does not stop sync if saving the disabled preference fails', async () => {
    const original = '[cloud]\nsync_enabled = true\n';
    fs.writeFileSync(entry, original);
    register();
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('fixture rename failure'); });
    await expect(invoke('cloud:set-sync-enabled', false)).resolves.toMatchObject({ success: false, error: 'sync_error' });
    expect(stop).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(fs.readFileSync(entry, 'utf8')).toBe(original);
    expect(fs.readdirSync(root)).toEqual(['config.toml']);
  });
});

describe('settings file edits', () => {
  const system = path.join(root, 'strategies', 'sample.system.md');
  const params = path.join(root, 'strategies', 'sample.params.md');
  const descriptions = path.join(root, 'mcp-descriptions.json');
  beforeEach(() => {
    register();
    fs.mkdirSync(path.dirname(system));
    fs.writeFileSync(system, 'system prompt');
  });

  it('records parameter-only files separately and keeps the embedded system fallback', () => {
    fs.writeFileSync(params, '| limit | 5 | max |\n');
    invoke('config:strategyParamUpdate', 'sample', 'limit', '8');
    expect(invoke('config:strategy:versions', 'sample')).toEqual([]);
    expect(db.current!.prepare('SELECT strategy_name, content FROM strategy_versions').get())
      .toEqual({ strategy_name: 'sample.params', content: '| limit | 8 | max |\n' });
    fs.writeFileSync(system, '## System Prompt\nfixture\n## Params\n| threshold | 3 | min |\n');
    invoke('config:strategyParamUpdate', 'sample', 'threshold', '9');
    expect(invoke('config:strategy:versions', 'sample')).toMatchObject([{ content: fs.readFileSync(system, 'utf8') }]);
  });

  it.each(['user', 'learning2'])('excludes legacy %s parameter versions from system rollback', source => {
    const paramContent = '## 参数\n| limit | 2 | max |\n';
    fs.writeFileSync(params, '| limit | 3 | max |\n');
    const add = db.current!.prepare('INSERT INTO strategy_versions VALUES (?, ?, ?, ?, ?, ?)');
    add.run('sample', 1, 'old system prompt', null, 'user', '2025-01-01');
    add.run('sample', 2, paramContent, source === 'user' ? '参数 limit 更新为 2' : 'Learning II 参数调整: limit 3 → 2', source, '2025-01-02');
    expect(invoke('config:strategy:versions', 'sample')).toMatchObject([{ version: 1 }]);
    expect(() => invoke('config:strategy:rollback', 'sample', 2)).toThrow();
    expect(fs.readFileSync(system, 'utf8')).toBe('system prompt');
    invoke('config:strategy:rollback', 'sample', 1);
    expect(fs.readFileSync(system, 'utf8')).toBe('old system prompt');
    expect(fs.readFileSync(params, 'utf8')).toBe('| limit | 3 | max |\n');
  });

  it('keeps legitimate unsplit parameter tables in system history', () => {
    fs.writeFileSync(system, '## 参数\n| limit | 3 | max |\n');
    invoke('config:strategyParamUpdate', 'sample', 'limit', '9');
    expect(invoke('config:strategy:versions', 'sample')).toMatchObject([{ content: fs.readFileSync(system, 'utf8') }]);
    invoke('config:strategy:rollback', 'sample', 1);
    expect(invoke('config:strategyParams', 'sample')).toMatchObject({ limit: 9 });
  });

  it('round trips profile descriptions that contain Markdown separators and replacement tokens', () => {
    fs.writeFileSync(params, '| profile_fields | [] | fields |\n');
    const fields = [{ name: 'example', description: 'alpha | beta $&' }];
    invoke('config:strategyParamUpdate', 'sample', 'profile_fields', JSON.stringify(fields));
    const stored = invoke('config:strategyParams', 'sample') as { profile_fields: string };
    expect(JSON.parse(stored.profile_fields)).toEqual(fields);
  });

  it('does not replace the previous prompt or publish a version if saving fails', () => {
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('fixture rename failure'); });
    expect(() => invoke('config:strategy:update', 'sample', 'pending')).toThrow('fixture rename failure');
    expect(fs.readFileSync(system, 'utf8')).toBe('system prompt');
    expect(invoke('config:strategy:versions', 'sample')).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('edits only the selected MCP description and preserves concurrent edits', () => {
    fs.writeFileSync(descriptions, JSON.stringify({ first: 'initial', second: 'external edit' }));
    invoke('config:mcp-descriptions:update', { first: 'mine', second: 'stale' }, 'first');
    expect(JSON.parse(fs.readFileSync(descriptions, 'utf8'))).toEqual({ first: 'mine', second: 'external edit' });
    invoke('config:mcp-descriptions:update', { first: 'replacement' });
    expect(JSON.parse(fs.readFileSync(descriptions, 'utf8'))).toEqual({ first: 'replacement' });
  });

  it('refuses to discard malformed MCP descriptions when saving or rolling back', () => {
    invoke('config:mcp-descriptions:update', { first: 'initial' });
    fs.writeFileSync(descriptions, '{"second":');
    expect(() => invoke('config:mcp-descriptions:update', { first: 'edited' }, 'first')).toThrow();
    expect(() => invoke('config:mcp-descriptions:rollback', 'first', 1)).toThrow();
    expect(fs.readFileSync(descriptions, 'utf8')).toBe('{"second":');
  });
});
