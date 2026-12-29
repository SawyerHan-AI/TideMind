import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authStoreSignal,
  checkCliEnvironment,
  clearCodexAccountCache,
} from '../../../src/llm/cli/readiness.js';
import { prepareCodexToolCatalog } from '../../../src/llm/cli/codex-tool-catalog.js';
vi.mock('../../../src/llm/cli/codex-tool-catalog.js', () => ({ prepareCodexToolCatalog: vi.fn(async () => '{"models":[]}') }));
import { CODEX_EXEC_CONFIG_OVERRIDES } from '../../../src/llm/cli/catalogs.js';
import { CliLLMError } from '../../../src/llm/cli/errors.js';
import type { readCodexMetadata } from '../../../src/llm/cli/codex-app-server.js';

const fakeCli = resolve(fileURLToPath(new URL('../../fixtures/llm-cli/fake-cli.mjs', import.meta.url)));
const features01561 = readFileSync(fileURLToPath(new URL(
  '../../fixtures/llm-cli/codex-0.156.1-features.txt', import.meta.url,
)), 'utf8');
const features01561Disabled = readFileSync(fileURLToPath(new URL(
  '../../fixtures/llm-cli/codex-0.156.1-features-disabled.txt', import.meta.url,
)), 'utf8').replace(/^unified_exec\s+(.+?)\s+true$/m, 'unified_exec $1 false');
// Successful readiness fixtures model a CLI that really disables shell execution.

const EXEC_HELP = '--ignore-user-config --ignore-rules --ephemeral --json --skip-git-repo-check --strict-config';
const CLAUDE_HELP = [
  '-p, --print', '--safe-mode', '--tools <tools...>', 'Use "" to disable all tools',
  '--disable-slash-commands', '--no-session-persistence', '--strict-mcp-config',
  '--output-format <format>', '--system-prompt-file',
].join('\n');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => clearCodexAccountCache());

function trustedHome(kind: 'codex' | 'claude'): { home: string; executable: string } {
  const home = mkdtempSync(join(homedir(), '.tidemind-readiness-'));
  tempDirs.push(home);
  const executable = join(home, kind);
  copyFileSync(fakeCli, executable);
  chmodSync(executable, 0o700);
  return { home, executable };
}

type ExecCall = { args: readonly string[] };

function codexExec(options: {
  effective?: string;
  versionOutput?: string;
  features?: string;
  featuresStderr?: string;
  effectiveStderr?: string;
  featuresExitCode?: number;
  effectiveExitCode?: number;
} = {}) {
  const calls: ExecCall[] = [];
  const exec = vi.fn(async (_file: string, args: readonly string[]) => {
    calls.push({ args });
    if (args[0] === 'exec' && args[1] === '--help') return { stdout: EXEC_HELP, stderr: '', exitCode: 0 };
    if (args[0] === 'debug') return { stdout: 'Usage: codex debug prompt-input', stderr: '', exitCode: 0 };
    if (args.length === 2 && args[0] === 'features') return {
      stdout: options.features ?? features01561,
      stderr: options.featuresStderr ?? '',
      exitCode: options.featuresExitCode ?? 0,
    };
    if (args.at(-2) === 'features' && args.at(-1) === 'list') {
      return {
        stdout: options.effective ?? features01561Disabled,
        stderr: options.effectiveStderr ?? '',
        exitCode: options.effectiveExitCode ?? 0,
      };
    }
    return { stdout: '', stderr: 'unexpected', exitCode: 2 };
  });
  return { exec, calls };
}

function resolveOptions(executable: string, version: string) {
  return {
    candidates: [executable],
    exec: async () => ({ stdout: version, stderr: '' }),
  };
}

const CHATGPT = { kind: 'chatgpt' as const, accountId: 'acct-xinghai', email: 'fixture@xinghai.example', planType: 'pro' };

describe('checkCliEnvironment — Codex execution contract and identity', () => {
  it('discards a final catalog read that completes after cancellation', async () => {
    const { home, executable } = trustedHome('codex');
    const controller = new AbortController();
    await expect(checkCliEnvironment({
      providerType: 'codex-cli', homeDir: home, sourceEnv: { HOME: home }, dataDir: home,
      platform: 'darwin', signal: controller.signal,
      resolveOptions: resolveOptions(executable, 'codex-cli 0.156.1'),
      exec: codexExec().exec,
      readCodexAccount: async () => ({ account: CHATGPT, accountAfter: null, models: null }),
      prepareCodexCatalog: async () => { controller.abort(); return '{"models":[]}'; },
    })).rejects.toMatchObject({ kind: 'aborted' });
  });

  it('revalidates a saved nonstandard candidate and never falls back when it disappears', async () => {
    const { home, executable } = trustedHome('codex');
    const probe = vi.fn(async () => ({ stdout: 'codex-cli 0.156.1', stderr: '' }));
    const { exec } = codexExec();
    const options = {
      providerType: 'codex-cli' as const, candidatePath: executable,
      allowLoginShell: true, homeDir: home, sourceEnv: { HOME: home }, dataDir: home,
      platform: 'darwin' as const,
      resolveOptions: { candidates: ['/not-the-selected-cli'], exec: probe }, exec,
      readCodexAccount: vi.fn(async () => ({ account: CHATGPT, accountAfter: null, models: null })) as unknown as typeof readCodexMetadata,
    };
    const first = await checkCliEnvironment(options);
    expect(first.resolved.path).toBe(realpathSync(executable));
    expect(first.capabilityStatus).toBe('verified');
    expect(first.auth.scopeState).toBe('known');
    rmSync(executable);
    probe.mockClear();
    await expect(checkCliEnvironment(options)).rejects.toMatchObject({ kind: 'not_installed' });
    expect(probe).not.toHaveBeenCalled();
  }, 30_000);

  it('reads back the effective features with every --disable plus the inference overrides', async () => {
    const { home, executable } = trustedHome('codex');
    const { exec, calls } = codexExec();
    const readCodexAccount = vi.fn(async () => ({ account: CHATGPT, accountAfter: null, models: null }));
    const environment = await checkCliEnvironment({
      providerType: 'codex-cli',
      homeDir: home,
      sourceEnv: { HOME: home },
      dataDir: home,
      platform: 'darwin',
      resolveOptions: resolveOptions(executable, 'codex-cli 0.156.1'),
      exec,
      readCodexAccount: readCodexAccount as unknown as typeof readCodexMetadata,
    });
    expect(readCodexAccount).toHaveBeenCalledWith(expect.objectContaining({ includeModels: false, dataDir: home }));
    expect(environment.auth).toMatchObject({ scopeState: 'known', method: 'chatgpt', scopeLabel: 'pro' });
    expect(environment.codexContract).toMatchObject({
      cliVersion: '0.156.1',
      residualFeatures: [
        'item_ids', 'resize_all_images', 'terminal_resize_reflow',
        'tool_search_always_defer_mcp_tools', 'tui_app_server',
      ],
    });
    // Every listed feature except already-off deprecated flags (4 in the 0.156.1 fixture).
    expect(environment.codexContract!.disableFeatures).toHaveLength(146);
    const readback = calls.find(call => call.args.at(-1) === 'list' && call.args.length > 2)!;
    const disables = environment.codexContract!.disableFeatures.flatMap(name => ['--disable', name]);
    expect(readback.args).toEqual([...disables, ...CODEX_EXEC_CONFIG_OVERRIDES, 'features', 'list']);
    expect(environment.cliGeneration).toMatch(/^[a-f0-9]{64}$/);
    expect(environment.validationFingerprint).toBe(environment.cliGeneration);
    expect(environment.authStoreSignal).toBeNull();
  }, 30_000);

  // A real 0.157.1 metadata-only probe returned valid stdout with a PATH warning
  // on stderr. This covers that channel boundary, not the lost original App row.
  const featureWarning = 'WARNING: proceeding, even though we could not create PATH aliases: temporary directory unavailable';

  it('accepts feature stdout with stderr warnings in both phases without changing the verified contract', async () => {
    const { home, executable } = trustedHome('codex');
    const run = (exec: ReturnType<typeof codexExec>['exec']) => checkCliEnvironment({
      providerType: 'codex-cli',
      homeDir: home,
      sourceEnv: { HOME: home },
      dataDir: home,
      platform: 'darwin',
      resolveOptions: resolveOptions(executable, 'codex-cli 0.156.1'),
      exec,
      readCodexAccount: (async () => ({ account: CHATGPT, accountAfter: null, models: null })) as never,
    });
    const baseline = await run(codexExec().exec);
    const warned = await run(codexExec({
      featuresStderr: featureWarning,
      effectiveStderr: featureWarning,
    }).exec);
    expect(warned.capabilityStatus).toBe('verified');
    expect(warned.codexContract).toEqual(baseline.codexContract);
    expect(warned.cliGeneration).toBe(baseline.cliGeneration);
  });

  it.each([
    {
      name: 'empty initial stdout',
      probe: { features: '', featuresStderr: features01561 },
      message: 'Codex feature list is empty',
    },
    {
      name: 'unknown initial stdout row',
      probe: { features: features01561 + '\n' + featureWarning, featuresStderr: features01561 },
      message: 'Codex feature list contains an unrecognized row',
    },
    {
      name: 'empty effective stdout',
      probe: { effective: '', effectiveStderr: features01561Disabled },
      message: 'Codex feature list is empty',
    },
    {
      name: 'unknown effective stdout row',
      probe: { effective: features01561Disabled + '\n' + featureWarning, effectiveStderr: features01561Disabled },
      message: 'Codex feature list contains an unrecognized row',
    },
    {
      name: 'shell still enabled in effective stdout',
      probe: {
        effective: features01561Disabled.replace(/^shell_tool(\s+.+?\s+)false$/m, 'shell_tool$1true'),
        effectiveStderr: features01561Disabled,
      },
      message: 'Codex shell_tool must be explicitly disabled',
    },
    {
      name: 'unreviewed residual feature in effective stdout',
      probe: {
        effective: features01561Disabled.replace(/^hooks_v2(\s+.+?\s+)false$/m, 'hooks_v2$1true'),
        effectiveStderr: featureWarning,
      },
      message: 'Codex has active features that cannot be disabled or constrained: hooks_v2',
    },
    {
      name: 'nonzero initial exit with valid stdout',
      probe: { featuresExitCode: 3, featuresStderr: featureWarning },
      message: 'Codex CLI capability probe failed',
    },
    {
      name: 'nonzero effective exit with valid stdout',
      probe: { effectiveExitCode: 3, effectiveStderr: featureWarning },
      message: 'Codex rejected the isolation overrides',
    },
  ])('rejects $name without accepting capability evidence from stderr', async ({ probe, message }) => {
    const { home, executable } = trustedHome('codex');
    const prepareCatalog = vi.fn(async () => '{"models":[]}');
    await expect(checkCliEnvironment({
      providerType: 'codex-cli',
      homeDir: home,
      sourceEnv: { HOME: home },
      dataDir: home,
      platform: 'darwin',
      resolveOptions: resolveOptions(executable, 'codex-cli 0.156.1'),
      exec: codexExec(probe).exec,
      readCodexAccount: (async () => ({ account: CHATGPT, accountAfter: null, models: null })) as never,
      prepareCodexCatalog: prepareCatalog,
    })).rejects.toMatchObject({ kind: 'unsupported_version', message });
    expect(prepareCatalog).not.toHaveBeenCalled();
  });

  it('cli generation is stable for the same binary/contract and changes with the version', async () => {
    const { home, executable } = trustedHome('codex');
    const run = (version: string) => checkCliEnvironment({
      providerType: 'codex-cli',
      homeDir: home,
      sourceEnv: { HOME: home },
      dataDir: home,
      platform: 'darwin',
      resolveOptions: resolveOptions(executable, `codex-cli ${version}`),
      exec: codexExec().exec,
      readCodexAccount: (async () => ({ account: CHATGPT, accountAfter: null, models: null })) as never,
    });
    const a = await run('0.156.1');
    const b = await run('0.156.1');
    const c = await run('0.157.0');
    expect(a.cliGeneration).toBe(b.cliGeneration);
    expect(c.cliGeneration).not.toBe(a.cliGeneration);
    expect(a.authFingerprint).toBe(c.authFingerprint);
  }, 30_000);

  it('blocks when an unreviewed feature stays enabled after --disable', async () => {
    const { home, executable } = trustedHome('codex');
    const effective = `${features01561Disabled.replace(/^hooks_v2(\s+\S+\s+)false$/m, 'hooks_v2$1true')}`;
    expect(effective).toMatch(/^hooks_v2\s+stable\s+true$/m);
    await expect(checkCliEnvironment({
      providerType: 'codex-cli',
      homeDir: home,
      sourceEnv: { HOME: home },
      dataDir: home,
      platform: 'darwin',
      resolveOptions: resolveOptions(executable, 'codex-cli 0.156.1'),
      exec: codexExec({ effective }).exec,
      readCodexAccount: (async () => ({ account: CHATGPT, accountAfter: null, models: null })) as never,
    })).rejects.toMatchObject({ kind: 'unsupported_version', message: expect.stringContaining('hooks_v2') });
  }, 30_000);

  it('marks a failed metadata session as an unobserved identity, not as a structural unknown scope', async () => {
    const { home, executable } = trustedHome('codex');
    const environment = await checkCliEnvironment({
      providerType: 'codex-cli',
      homeDir: home,
      sourceEnv: { HOME: home },
      dataDir: home,
      platform: 'darwin',
      resolveOptions: resolveOptions(executable, 'codex-cli 0.156.1'),
      exec: codexExec().exec,
      readCodexAccount: (async () => { throw new CliLLMError('timeout', 'metadata timed out'); }) as never,
    });
    // `login status` still proves the CLI is logged in, but carries no account identity.
    expect(environment.auth).toMatchObject({
      scopeState: 'unknown',
      scopeKey: 'codex-cli:unknown',
      accountScope: 'codex-cli:local-login',
    });
    expect(environment.identityProbe).toMatchObject({ status: 'failed', kind: 'timeout' });
    expect((environment.identityProbe as { elapsedMs: number }).elapsedMs).toBeGreaterThanOrEqual(0);
  }, 30_000);

  it('distinguishes observed, structurally unknown and unsupported identities', async () => {
    const { home, executable } = trustedHome('codex');
    const run = (readCodexAccount: unknown) => checkCliEnvironment({
      providerType: 'codex-cli',
      homeDir: home,
      sourceEnv: { HOME: home },
      dataDir: home,
      platform: 'darwin',
      resolveOptions: resolveOptions(executable, 'codex-cli 0.156.1'),
      exec: codexExec().exec,
      readCodexAccount: readCodexAccount as never,
      freshAuth: true,
    });
    const observed = await run(async () => ({ account: CHATGPT, accountAfter: null, models: null }));
    expect(observed.identityProbe).toEqual({ status: 'observed' });
    expect(observed.auth.scopeState).toBe('known');
    // The account was read but has no workspace id: a structural unknown, still observed.
    const noWorkspace = await run(async () => ({
      account: { ...CHATGPT, accountId: null }, accountAfter: null, models: null,
    }));
    expect(noWorkspace.identityProbe).toEqual({ status: 'observed' });
    expect(noWorkspace.auth.scopeState).toBe('unknown');
    // Older CLIs: no account/read, or no metadata session at all.
    const noMethod = await run(async () => ({ account: null, accountAfter: null, models: null }));
    expect(noMethod.identityProbe).toEqual({ status: 'unsupported' });
    const noSession = await run(async () => { throw new CliLLMError('unsupported_version', 'no metadata session'); });
    expect(noSession.identityProbe).toEqual({ status: 'unsupported' });
    expect(noSession.auth.scopeState).toBe('unknown');
    // Transport-level failures of every kind are "not observed".
    for (const kind of ['protocol', 'process_crash', 'output_limit', 'scope_unknown'] as const) {
      const failed = await run(async () => { throw new CliLLMError(kind, 'fixture'); });
      expect(failed.identityProbe, kind).toMatchObject({ status: 'failed', kind });
    }
  }, 60_000);

  it('propagates not_authenticated / wrong_auth_method from account/read without falling back', async () => {
    const { home, executable } = trustedHome('codex');
    const base = {
      providerType: 'codex-cli' as const,
      homeDir: home,
      sourceEnv: { HOME: home },
      dataDir: home,
      platform: 'darwin' as const,
      resolveOptions: resolveOptions(executable, 'codex-cli 0.156.1'),
      exec: codexExec().exec,
    };
    await expect(checkCliEnvironment({
      ...base,
      readCodexAccount: (async () => ({ account: { kind: 'none', requiresOpenaiAuth: true }, accountAfter: null, models: null })) as never,
    })).rejects.toMatchObject({ kind: 'not_authenticated' });
    await expect(checkCliEnvironment({
      ...base,
      readCodexAccount: (async () => ({ account: { kind: 'api_key' }, accountAfter: null, models: null })) as never,
    })).rejects.toMatchObject({ kind: 'wrong_auth_method' });
  }, 30_000);

  it('caches a known identity only while the auth-store signal is unchanged', async () => {
    const { home, executable } = trustedHome('codex');
    mkdirSync(join(home, '.codex'));
    const authFile = join(home, '.codex', 'auth.json');
    writeFileSync(authFile, '{"fixture":true}');
    const readCodexAccount = vi.fn(async () => ({ account: CHATGPT, accountAfter: null, models: null }));
    const run = (freshAuth = false) => checkCliEnvironment({
      providerType: 'codex-cli',
      homeDir: home,
      sourceEnv: { HOME: home },
      dataDir: home,
      platform: 'darwin',
      resolveOptions: resolveOptions(executable, 'codex-cli 0.156.1'),
      exec: codexExec().exec,
      readCodexAccount: readCodexAccount as never,
      freshAuth,
    });
    const first = await run();
    expect(first.authStoreSignal).toMatch(/^store-0:\d+:\d+:\d+$/);
    expect(first.identityProbe).toEqual({ status: 'observed' });
    const second = await run();
    expect(second.identityProbe).toEqual({ status: 'cached' });
    expect(readCodexAccount).toHaveBeenCalledTimes(1);
    utimesSync(authFile, new Date(), new Date(Date.now() + 60_000));
    const third = await run();
    expect(third.authStoreSignal).not.toBe(first.authStoreSignal);
    expect(readCodexAccount).toHaveBeenCalledTimes(2);
    const fresh = await run(true);
    expect(fresh.identityProbe).toEqual({ status: 'observed' });
    expect(readCodexAccount).toHaveBeenCalledTimes(3);
  }, 30_000);

  it('only macOS is supported in this release', async () => {
    await expect(checkCliEnvironment({ providerType: 'codex-cli', platform: 'linux' }))
      .rejects.toMatchObject({ kind: 'unsupported_version' });
  });
});

describe('checkCliEnvironment — Claude Code', () => {
  it('uses auth status (legacy oauth fixture → unknown scope) and a help-stable generation', async () => {
    const { home, executable } = trustedHome('claude');
    const exec = vi.fn(async (_file: string, args: readonly string[]) => (
      args[0] === '--help'
        ? { stdout: `${CLAUDE_HELP}\nrandom banner ${Math.random()}`, stderr: '', exitCode: 0 }
        : { stdout: 'claude auth status [--json]', stderr: '', exitCode: 0 }
    ));
    const run = () => checkCliEnvironment({
      providerType: 'claude-cli',
      homeDir: home,
      sourceEnv: { HOME: home },
      platform: 'darwin',
      resolveOptions: resolveOptions(executable, '2.1.280 (Claude Code)'),
      exec,
    });
    const a = await run();
    const b = await run();
    expect(a.auth).toMatchObject({ providerType: 'claude-cli', method: 'oauth', scopeState: 'unknown' });
    expect(a.identityProbe).toEqual({ status: 'observed' });
    expect(a.codexContract).toBeUndefined();
    // Unrelated help text changes do not change the generation (design §6).
    expect(a.cliGeneration).toBe(b.cliGeneration);
  }, 30_000);
});

describe('authStoreSignal', () => {
  it('is a non-secret stat signal and null for keychain-only stores', () => {
    const home = mkdtempSync(join(homedir(), '.tidemind-readiness-'));
    tempDirs.push(home);
    expect(authStoreSignal('claude-cli', home)).toBeNull();
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', '.credentials.json'), '{"secret":"never-read"}');
    const signal = authStoreSignal('claude-cli', home)!;
    expect(signal).toMatch(/^store-0:\d+:\d+:\d+$/);
    expect(signal).not.toContain('never-read');
    expect(authStoreSignal('codex-cli', home)).toBeNull();
  });
});
