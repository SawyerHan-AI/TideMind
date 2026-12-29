import { getTideMindVersion } from './utils/app-version.js';
import { isDiagnosticRequested, readDiagnosticContext, type ValidatedDiagnosticContext } from './agent-diagnostic-contract.js';
import { migrateExistingDatabaseIfNeeded } from './db/pre-migration.js';
import { assertSupportedDatabaseFile, openCompatibleDatabase } from './db/schema-compatibility.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { parse as parseToml, stringify as stringifyToml, TomlError } from 'smol-toml';
import Database from 'better-sqlite3';
import type { AppConfig } from './types.js';
import { isEmbeddingProviderType, isLLMProviderType } from './llm/provider-types.js';
import { loadStrategies, initFileWatchers } from './strategy/loader.js';
import { syncSkillFiles, createSyncHashStoreFromDb } from './utils/sync-skill-files.js';
import { createLogger } from './utils/logger.js';
import { getMetabolismWorkerRuntimeContext } from './metabolism/worker-runtime-context.js';

const log = createLogger('config');

/**
 * 运行时校验关键配置字段。不用 Zod 避免依赖——手动检查足够。
 * 在 deepMerge 后调用，确保合并后的配置是合理的。
 */
function validateConfig(config: AppConfig): void {
  if (!isLLMProviderType(config.llm.provider)) {
    throw new Error(`config.llm.provider 不受支持，当前值: ${String(config.llm.provider)}`);
  }
  for (const [key, value] of [
    ['light_provider', config.llm.light_provider],
    ['standard_provider', config.llm.standard_provider],
    ['heavy_provider', config.llm.heavy_provider],
  ] as const) {
    if (value !== undefined && !isLLMProviderType(value)) {
      throw new Error(`config.llm.${key} 不受支持，当前值: ${String(value)}`);
    }
  }
  if (!isEmbeddingProviderType(config.embedding.provider)) {
    throw new Error(`config.embedding.provider 不受支持，当前值: ${String(config.embedding.provider)}`);
  }
  // gates 必须为正数
  for (const [key, val] of Object.entries(config.gates)) {
    if (typeof val !== 'number' || val < 0) {
      throw new Error(`config.gates.${key} 必须为非负数，当前值: ${val}`);
    }
  }
  // The per-device role is boolean; schedule intervals remain positive numbers.
  for (const [key, val] of Object.entries(config.metabolism)) {
    if (key === 'background_enabled') {
      if (typeof val !== 'boolean') throw new Error('config.metabolism.background_enabled must be a boolean');
      continue;
    }
    if (typeof val !== 'number' || val <= 0) {
      throw new Error(`config.metabolism.${key} 必须为正数，当前值: ${val}`);
    }
  }
  // embedding dimensions 必须为正整数
  if (!Number.isInteger(config.embedding.dimensions) || config.embedding.dimensions <= 0) {
    throw new Error(`config.embedding.dimensions 必须为正整数，当前值: ${config.embedding.dimensions}`);
  }
}

const DEFAULT_CONFIG: AppConfig = {
  general: {
    data_dir: path.join(os.homedir(), '.tidemind'),
    user_name: os.userInfo().username,
  },
  // 服务连接
  anthropic: {
    api_key: process.env.ANTHROPIC_API_KEY ?? '',
  },
  vertex: {
    project_id: '',
    region: 'us-central1',
  },
  ollama: {
    url: 'http://localhost:11434',
  },
  gemini: {
    api_key: '',
  },
  // 功能用途
  llm: {
    provider: 'anthropic' as const,
    light_model: 'claude-haiku-4-5',
    standard_model: 'claude-sonnet-4-6',
    heavy_model: 'claude-opus-4-7',
    prompt_cache_enabled: true,
  },
  embedding: {
    provider: 'vertex' as const,
    model: 'gemini-embedding-001',
    dimensions: 3072,
  },
  /** @deprecated 搜索权重已迁移到 data/strategies/recall-rank.md，此处仅保留向后兼容 */
  search: {
    alpha: 0.3,
    beta: 0.5,
    gamma: 0.1,
    delta: 0.1,
  },
  gates: {
    vector_search: 50,
    graph_expansion: 100,
    graph_expansion_links: 50,
    crystal_generation: 200,
    divergent_scan: 500,
    learning_2_min_nodes: 500,
    learning_2_min_recall_ops: 200,
  },
  metabolism: {
    background_enabled: true,
    annotate_interval_minutes: 3,
    daily_check_hours: 24,
    weekly_check_days: 7,
  },
  // 外脑归类模糊时的交互模式。默认 silent（保持既有启发式自动处理），
  // 用户可改为 ask 让 brain_digest 在决策模糊时通过 MCP elicitation 向客户端弹框追问。
  digest: {
    interactive_mode: 'silent' as const,
  },
  // cloud.server_url: 客户端连接云服务器的地址。
  // 对应服务端 pro/cloud-server/src/config.ts 中的 baseUrl（从 BASE_URL 环境变量加载）。
  // 两者应指向同一个域名，只是读取方式不同：客户端从 config.toml，服务端从环境变量。
  cloud: {
    enabled: false,
    sync_enabled: false,
    // 本地/云代谢互斥开关。true 时本地 scheduler 跳过所有任务,服务端代谢接管。
    metabolism_enabled: false,
    server_url: 'https://cloud.tidemind.ai',
  },
  update: {
    channel: 'stable',
  },
};

let cachedConfig: AppConfig | null = null;

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    // 防御原型污染：用户 config.toml 若含 __proto__/constructor/prototype 键
    // 会污染所有对象的原型链。在合并前显式过滤。
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (
      source[key] && typeof source[key] === 'object' && !Array.isArray(source[key]) &&
      target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(target[key] as Record<string, unknown>, source[key] as Record<string, unknown>);
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

// 跟踪缓存 config 的来源路径(M21 修复)。
// 历史 bug:任何 caller 第一次调 loadConfig() 后,后续 loadConfig('/other/path')
// 直接返回缓存,与 configPath 参数静默不一致。
// 修复策略:**只在显式传入 configPath 且与缓存来源不同时**才绕过缓存重读;
// 不传参数(getConfig 走的路径)仍按缓存返回 — 大多数下游调用通过 getConfig
// 拿默认配置,需要保持"显式 load 后续返回该 load 内容"的行为。
let cachedConfigSource: string | null = null;

/** File that supplied the loaded routes, including a custom data-directory setup. */
export function getLoadedConfigSourcePath(): string | null {
  return cachedConfigSource;
}

/**
 * 桌面、daemon 和 MCP 按同一入口加载配置。general.data_dir 是数据目录，
 * 不代表配置也搬到了那里。显式 loadConfig(path) 的覆盖优先。
 */
export function getConfigSourcePath(): string {
  return cachedConfigSource ?? path.join(DEFAULT_CONFIG.general.data_dir, 'config.toml');
}

/** Resolve only the configured control path before applying the child-only diagnostic route. */
export function getRuntimeDiagnosticContext(configPath?: string): ValidatedDiagnosticContext | null {
  if (!isDiagnosticRequested()) return null;
  const source = configPath ?? getConfigSourcePath();
  let raw: Record<string, unknown>;
  try { raw = fs.existsSync(source) ? parseToml(fs.readFileSync(source, 'utf8')) as Record<string, unknown> : {}; }
  catch { throw new Error('agent_diagnostic:control_configuration_unavailable'); }
  const general = raw.general && typeof raw.general === 'object' ? raw.general as Record<string, unknown> : {};
  if (general.data_dir !== undefined && typeof general.data_dir !== 'string') throw new Error('agent_diagnostic:control_configuration_invalid');
  const configured = typeof general.data_dir === 'string' ? general.data_dir : DEFAULT_CONFIG.general.data_dir;
  const dataDir = configured.startsWith('~') ? configured.replace('~', os.homedir()) : configured;
  if (!path.isAbsolute(dataDir)) throw new Error('agent_diagnostic:control_path_invalid');
  const context = readDiagnosticContext({ trustedControlDatabasePath: path.join(dataDir, 'graph', 'brain.sqlite') });
  if (context && context.binding.runtimeVersion !== getTideMindVersion()) throw new Error('agent_diagnostic:runtime_version_mismatch');
  return context;
}

function diagnosticConfiguration(context: ValidatedDiagnosticContext): AppConfig {
  const isolated = structuredClone(DEFAULT_CONFIG);
  isolated.general = { data_dir: context.dataDir, user_name: 'Tide Mind diagnostic' };
  isolated.anthropic.api_key = '';
  return isolated;
}

export function loadConfig(configPath?: string, refresh = false): AppConfig {
  const workerRuntime = getMetabolismWorkerRuntimeContext();
  const diagnostic = getRuntimeDiagnosticContext(configPath);
  if (diagnostic) {
    if (workerRuntime && workerRuntime.dataDir !== diagnostic.dataDir) throw new Error('agent_diagnostic:worker_domain_mismatch');
    return diagnosticConfiguration(diagnostic);
  }
  if (workerRuntime) {
    if (configPath !== undefined) throw new Error('metabolism Worker禁止从文件重新加载配置');
    return workerRuntime.config;
  }
  // 显式切换来源时禁止沿用旧配置。同一入口的刷新要等校验通过再替换缓存。
  if (configPath !== undefined && cachedConfig && cachedConfigSource !== configPath) {
    cachedConfig = null;
    cachedConfigSource = null;
  } else if (cachedConfig && !refresh) {
    return cachedConfig;
  }

  let userConfig: Record<string, unknown> = {};
  const configFile = configPath ?? getConfigSourcePath();

  if (fs.existsSync(configFile)) {
    const raw = fs.readFileSync(configFile, 'utf-8');
    userConfig = parseToml(raw) as Record<string, unknown>;
  }

  const merged = resolveConfig(userConfig);
  cachedConfig = merged;
  cachedConfigSource = configFile;
  return merged;
}

function resolveConfig(userConfig: Record<string, unknown>): AppConfig {
  const merged = deepMerge(DEFAULT_CONFIG as unknown as Record<string, unknown>, userConfig) as unknown as AppConfig;

  // 校验关键配置
  validateConfig(merged);

  // 展开 ~ 为 home 目录
  if (merged.general.data_dir.startsWith('~')) {
    merged.general.data_dir = merged.general.data_dir.replace('~', os.homedir());
  }

  // 环境变量覆盖
  if (process.env.ANTHROPIC_API_KEY && !merged.anthropic.api_key) {
    // 未覆盖的 section 可能仍与默认值和上次缓存共享引用。
    merged.anthropic = { ...merged.anthropic, api_key: process.env.ANTHROPIC_API_KEY };
  }

  return merged;
}

export class ConfigParseError extends Error {}

/**
 * 基于当前磁盘内容同步合并，避免跨 await 覆盖其它设置。只持久化用户配置，
 * 不把默认值、环境变量或展开后的路径写回。提交成功才更新当前缓存。
 */
export function persistConfigPatch(patch: Record<string, unknown>, entry = getConfigSourcePath()): void {
  if (getMetabolismWorkerRuntimeContext() || getRuntimeDiagnosticContext(entry)) {
    throw new Error('This runtime cannot change configuration');
  }
  // lstat 能区分新文件和断开的软链接；后者必须拒写，不能用 rename 换掉入口。
  const exists = fs.lstatSync(entry, { throwIfNoEntry: false });
  const target = exists ? fs.realpathSync(entry) : entry;
  let current: Record<string, unknown> = {};
  if (exists) {
    try {
      current = parseToml(fs.readFileSync(target, 'utf8'));
    } catch (error) {
      // TomlError 附带上下文，可能含有凭据。只上报位置。
      if (error instanceof TomlError) throw new ConfigParseError('Invalid config.toml at ' + error.line + ':' + error.column);
      throw error;
    }
  }
  const text = stringifyToml(deepMerge(current, patch));
  const next = resolveConfig(parseToml(text));
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw error;
  }
  cachedConfig = next;
  cachedConfigSource = entry;
}

export function getConfig(refreshBackgroundRole = false): AppConfig {
  const config = loadConfig();
  // A long-lived MCP process has its own config cache. Read only this local role
  // when scheduling; do not reload credentials or mutate a Worker's frozen config.
  if (!refreshBackgroundRole || getMetabolismWorkerRuntimeContext() || getRuntimeDiagnosticContext()) return config;
  const source = getConfigSourcePath();
  const document = fs.existsSync(source) ? parseToml(fs.readFileSync(source,'utf8')) as Record<string, unknown> : {};
  if (document.metabolism !== undefined && (document.metabolism === null || typeof document.metabolism !== 'object' || Array.isArray(document.metabolism))) throw new Error('config.metabolism must be an object');
  const metabolism = document.metabolism as Record<string, unknown> | undefined;
  const role = metabolism?.background_enabled;
  if (role !== undefined && typeof role !== 'boolean') throw new Error('config.metabolism.background_enabled must be a boolean');
  return {...config,metabolism:{...config.metabolism,background_enabled:role !== false}};
}

/** 清除 config 缓存，下次 getConfig() 会重新读取 TOML 文件 */
export function reloadConfig(): void {
  if (getMetabolismWorkerRuntimeContext()) throw new Error('metabolism Worker运行时配置不可热重载');
  cachedConfig = null;
  cachedConfigSource = null;
}

export function getDataDir(): string {
  const diagnostic = getRuntimeDiagnosticContext();
  if (diagnostic) {
    const worker = getMetabolismWorkerRuntimeContext();
    if (worker && worker.dataDir !== diagnostic.dataDir) throw new Error('agent_diagnostic:worker_domain_mismatch');
    return diagnostic.dataDir;
  }
  const workerRuntime = getMetabolismWorkerRuntimeContext();
  if (workerRuntime) return workerRuntime.dataDir;
  return getConfig().general.data_dir;
}

/**
 * 判断 LLM 是否已配置（根据当前 provider 检查对应凭证）
 */
export function isLlmConfigured(): boolean {
  const config = getConfig();

  // 新路径：有 connection_id 说明已通过 UI 配置过
  if (config.llm.standard_connection || config.llm.light_connection || config.llm.heavy_connection) {
    return true;
  }

  // 旧路径：按 provider 检查凭证
  if (config.llm.provider === 'vertex') {
    // Vertex 需要凭证文件 + project_id（凭证文件中可含 project_id）
    const credPath = path.join(getDataDir(), 'vertex-credentials.json');
    if (!fs.existsSync(credPath)) return false;
    if (config.vertex.project_id) return true;
    // 尝试从凭证文件读 project_id
    try {
      const cred = JSON.parse(fs.readFileSync(credPath, 'utf-8'));
      return !!cred.project_id;
    } catch {
      return false;
    }
  }
  if (config.llm.provider === 'gemini') {
    return !!config.gemini.api_key;
  }
  if (config.llm.provider === 'ollama') {
    return !!config.ollama.url;
  }
  if (config.llm.provider === 'openai-compatible') {
    // openai-compatible 通过 connection 配置，走不到这里
    // 但如果手动编辑 config.toml 也能用
    return true;
  }
  if (config.llm.provider === 'claude-cli' || config.llm.provider === 'codex-cli') {
    // CLI 必须通过显式 connection 保存验证结果；只有 provider 没有连接 ID
    // 既无法定位状态，也不能安全调用。
    return false;
  }
  // Anthropic 直连需要 api_key
  return !!config.anthropic.api_key;
}

export function ensureDataDirs(): void {
  if (getMetabolismWorkerRuntimeContext()) throw new Error('metabolism Worker禁止创建数据目录');
  const diagnostic = getRuntimeDiagnosticContext();
  if (diagnostic) {
    // No user strategies, profile, Skill synchronization or background watchers.
    for (const name of ['', 'stream', 'graph', 'crystal', 'strategies', 'skill', 'exports']) fs.mkdirSync(path.join(diagnostic.dataDir, name), { recursive: true, mode: 0o700 });
    return;
  }
  const dataDir = getDataDir();
  migrateExistingDatabaseIfNeeded(path.join(dataDir, 'graph', 'brain.sqlite'), getLoadedConfigSourcePath() ?? undefined);
  const dirs = [
    dataDir,
    path.join(dataDir, 'stream'),
    path.join(dataDir, 'graph'),
    path.join(dataDir, 'crystal'),
    path.join(dataDir, 'strategies'),
    path.join(dataDir, 'skill'),
    path.join(dataDir, 'exports'),
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  // 首次运行：复制默认策略和 Skill 文件
  copyDefaultFiles(dataDir);

  // 加载策略文件到内存
  loadStrategies(path.join(dataDir, 'strategies'));

  // 初始化 Skill 和 MCP 描述文件的变更监控
  initFileWatchers(dataDir);
}

/**
 * 查找项目 data/ 目录的位置
 */
function findSourceDataDir(): string | null {
  const candidates = [
    path.join(__dirname, '..', 'data'),           // 从 dist/ 运行时
    path.join(__dirname, '..', '..', 'data'),     // 其他情况
    ...(typeof (process as unknown as { resourcesPath?: unknown }).resourcesPath === 'string'
      ? [path.join((process as unknown as { resourcesPath: string }).resourcesPath, 'data')]
      : []),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * 如果目标目录为空，从项目 data/ 目录复制默认文件
 */
function copyDefaultFiles(dataDir: string): void {
  const sourceDir = findSourceDataDir();
  if (!sourceDir) return;

  // 复制策略文件（首次）+ 同步缺失参数（每次）
  const strategiesDir = path.join(dataDir, 'strategies');
  const sourceStrategies = path.join(sourceDir, 'strategies');
  if (fs.existsSync(sourceStrategies)) {
    const existingFiles = fs.readdirSync(strategiesDir);
    if (existingFiles.length === 0) {
      // 首次运行：全量复制
      for (const file of fs.readdirSync(sourceStrategies)) {
        fs.copyFileSync(path.join(sourceStrategies, file), path.join(strategiesDir, file));
      }
    } else {
      // 非首次：补全缺失的策略文件 + 同步缺失参数
      syncStrategyParams(sourceStrategies, strategiesDir);
    }
  }

  // 同步 Skill 文件：hash-based 同步 + 旧品牌过渡清理。
  // 详见 src/utils/sync-skill-files.ts。
  // DB 可能还没建（首次运行），此时 hashStore 为 undefined，会退化为 legacy marker 检测。
  const skillDir = path.join(dataDir, 'skill');
  const sourceSkill = path.join(sourceDir, 'skill');
  let skillDb: Database.Database | null = null;
  let hashStore: ReturnType<typeof createSyncHashStoreFromDb> | undefined;
  try {
    const dbPath = path.join(dataDir, 'graph', 'brain.sqlite');
    if (fs.existsSync(dbPath)) {
      skillDb = openCompatibleDatabase(dbPath);
      skillDb.pragma('journal_mode = WAL');
      skillDb.pragma('busy_timeout = 5000');
      // createSyncHashStoreFromDb 会执行 CREATE TABLE IF NOT EXISTS，
      // 必须在同一个 try 里以便表创建/prepare 失败时能整体降级
      hashStore = createSyncHashStoreFromDb(skillDb);
    }
  } catch {
    // DB 不可用或建表/prepare 失败 → 降级为 legacy marker 模式
    if (skillDb) { try { skillDb.close(); } catch { /* ignore */ } }
    skillDb = null;
    hashStore = undefined;
  }
  syncSkillFiles(sourceSkill, skillDir, { hashStore });
  if (skillDb) {
    try { skillDb.close(); } catch { /* ignore */ }
  }
}

/**
 * 同步策略文件：
 * 1. 源码有但运行时没有的文件 → 复制
 * 2. 两边都有的文件 → 把源码中有但运行时缺失的参数追加到运行时文件的参数表末尾
 *
 * 不会覆盖用户已修改的参数值或 prompt 内容。
 */
function fileHash(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function syncStrategyParams(sourceDir: string, targetDir: string): void {
  assertSupportedDatabaseFile(path.join(getDataDir(), 'graph', 'brain.sqlite'));
  // 打开 DB 获取/写入 sync_hashes（尽力而为）
  let db: Database.Database | null = null;
  try {
    const dbPath = path.join(getDataDir(), 'graph', 'brain.sqlite');
    if (fs.existsSync(dbPath)) {
      db = openCompatibleDatabase(dbPath);
      db.pragma('journal_mode = WAL');
      db.pragma('busy_timeout = 5000');
      db.exec('CREATE TABLE IF NOT EXISTS sync_hashes (file_name TEXT PRIMARY KEY, source_hash TEXT NOT NULL, synced_at TEXT NOT NULL)');
    }
  } catch (err) { log.debug('sync_hashes DB 初始化失败，退化为全量覆盖', err); }

  for (const file of fs.readdirSync(sourceDir)) {
    if (!file.endsWith('.md')) continue;
    const targetPath = path.join(targetDir, file);
    const sourcePath = path.join(sourceDir, file);
    const sourceContent = fs.readFileSync(sourcePath, 'utf-8');
    const sourceHash = fileHash(sourceContent);

    if (!fs.existsSync(targetPath)) {
      // 新策略文件，直接复制
      fs.copyFileSync(sourcePath, targetPath);
      if (db) {
        try { db.prepare('INSERT OR REPLACE INTO sync_hashes (file_name, source_hash, synced_at) VALUES (?, ?, datetime(\'now\'))').run(file, sourceHash); } catch (err) { log.debug('写入 sync_hashes 失败', err); }
      }
      continue;
    }

    // 哈希比较：源码内容变了 → 覆盖运行时文件
    const needsOverwrite = (() => {
      if (db) {
        try {
          const row = db.prepare('SELECT source_hash FROM sync_hashes WHERE file_name = ?').get(file) as { source_hash: string } | undefined;
          return !row || row.source_hash !== sourceHash;
        } catch (err) { log.debug('读取 sync_hashes 失败', err); return true; }
      }
      // DB 不可用时，比较文件内容判断是否需要覆盖
      const targetContent = fs.readFileSync(targetPath, 'utf-8');
      return sourceContent !== targetContent;
    })();

    if (needsOverwrite) {
      fs.copyFileSync(sourcePath, targetPath);
      // 记录升级到 strategy_versions 表
      try {
        const strategyName = file.replace('.md', '');
        recordStrategyUpgrade(strategyName, sourceContent);
      } catch (err) { log.debug('记录策略版本失败', err); }
      // 更新 sync hash
      if (db) {
        try { db.prepare('INSERT OR REPLACE INTO sync_hashes (file_name, source_hash, synced_at) VALUES (?, ?, datetime(\'now\'))').run(file, sourceHash); } catch (err) { log.debug('更新 sync_hashes 失败', err); }
      }
      continue;
    }

    // 源码未变：只补缺失参数
    const targetContent = fs.readFileSync(targetPath, 'utf-8');
    const sourceParams = parseMarkdownParams(sourceContent);
    const targetParams = parseMarkdownParams(targetContent);

    const missing: Array<{ key: string; line: string }> = [];
    for (const [key, line] of Object.entries(sourceParams)) {
      if (!(key in targetParams)) {
        missing.push({ key, line });
      }
    }

    if (missing.length === 0) continue;

    // 找到最后一个参数行的位置，在其后追加
    const lines = targetContent.split('\n');
    let lastParamLineIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith('|') && !lines[i].match(/^\|\s*-+/) && !lines[i].match(/^\|\s*参数/)) {
        lastParamLineIdx = i;
        break;
      }
      if (lines[i].match(/^\s*-\s+[\w_]+\s*:/)) {
        lastParamLineIdx = i;
        break;
      }
    }

    if (lastParamLineIdx >= 0) {
      const insertLines = missing.map(m => m.line);
      lines.splice(lastParamLineIdx + 1, 0, ...insertLines);
      fs.writeFileSync(targetPath, lines.join('\n'));
    }
  }

  if (db) try { (db as { close(): void }).close(); } catch (err) { log.debug('关闭 sync_hashes DB 失败', err); }
}

/**
 * 记录策略文件版本升级到 DB（尽力而为，DB 不可用时静默跳过）
 */
function recordStrategyUpgrade(strategyName: string, content: string): void {
  let db: Database.Database | null = null;
  try {
    const dbPath = path.join(getDataDir(), 'graph', 'brain.sqlite');
    if (!fs.existsSync(dbPath)) return;
    db = openCompatibleDatabase(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
    const tableExists = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='strategy_versions'"
    ).get();
    if (!tableExists) return;
    const maxVersion = (db.prepare(
      'SELECT MAX(version) as v FROM strategy_versions WHERE strategy_name = ?'
    ).get(strategyName) as { v: number | null })?.v ?? 0;
    db.prepare(
      'INSERT INTO strategy_versions (strategy_name, version, content, change_reason, changed_by, created) VALUES (?, ?, ?, ?, ?, datetime(\'now\'))',
    ).run(strategyName, maxVersion + 1, content, '源码同步更新', 'system');
  } catch (err) { log.debug('recordStrategyUpgrade DB 操作失败', err); } finally {
    if (db) try { db.close(); } catch (err) { log.debug('关闭 strategy_versions DB 失败', err); }
  }
}

/**
 * 定期从源码目录同步策略文件到运行时目录。
 * daemon tick 中调用，无需重启即可让源码变更生效。
 */
export function syncStrategiesFromSource(): void {
  const sourceDir = findSourceDataDir();
  if (!sourceDir) return;
  const dataDir = getDataDir();
  const strategiesDir = path.join(dataDir, 'strategies');
  const sourceStrategies = path.join(sourceDir, 'strategies');
  if (!fs.existsSync(sourceStrategies) || !fs.existsSync(strategiesDir)) return;
  // 运行时目录为空说明还没初始化过，应走 ensureDataDirs
  if (fs.readdirSync(strategiesDir).length === 0) return;
  syncStrategyParams(sourceStrategies, strategiesDir);
}

/**
 * 补填 sync_hashes：ensureDataDirs 时 DB 可能还不存在，
 * daemon 在 getDb() 之后调用此函数补填已同步文件的哈希。
 */
export function backfillSyncHashes(): void {
  try {
    const dbPath = path.join(getDataDir(), 'graph', 'brain.sqlite');
    if (!fs.existsSync(dbPath)) return;
    const db = openCompatibleDatabase(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
    db.exec('CREATE TABLE IF NOT EXISTS sync_hashes (file_name TEXT PRIMARY KEY, source_hash TEXT NOT NULL, synced_at TEXT NOT NULL)');

    const existing = (db.prepare('SELECT count(*) as c FROM sync_hashes').get() as { c: number }).c;
    if (existing > 0) { db.close(); return; }

    const sourceDir = findSourceDataDir();
    if (!sourceDir) { db.close(); return; }
    const sourceStrategies = path.join(sourceDir, 'strategies');
    if (!fs.existsSync(sourceStrategies)) { db.close(); return; }

    const insert = db.prepare('INSERT OR REPLACE INTO sync_hashes (file_name, source_hash, synced_at) VALUES (?, ?, datetime(\'now\'))');
    const tx = db.transaction(() => {
      for (const file of fs.readdirSync(sourceStrategies).filter(f => f.endsWith('.md'))) {
        const content = fs.readFileSync(path.join(sourceStrategies, file), 'utf-8');
        insert.run(file, fileHash(content));
      }
    });
    tx();
    db.close();
  } catch (err) {
    // 之前是裸 catch {}：DB 锁冲突 / 磁盘错误 / schema 缺失都会静默吞掉，
    // 问题永远暴露不出来。保留"尽力而为"语义，但通过 log.warn 留观测线。
    log.warn('backfillSyncHashes 失败', err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

/**
 * 从 markdown 参数表中提取 { key: 完整行 } 映射
 */
function parseMarkdownParams(content: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const line of content.split('\n')) {
    // 格式 1: 表格 | key | value | description |
    if (line.startsWith('|') && !line.match(/^\|\s*-+/) && !line.match(/^\|\s*参数/)) {
      const cells = line.split('|').map(c => c.trim()).filter(Boolean);
      if (cells.length >= 2 && cells[0] !== 'param' && cells[0] !== 'key') {
        params[cells[0]] = line;
      }
    }
    // 格式 2: 列表 - key: value
    else if (line.match(/^\s*-\s+\w[\w_]*\s*:/)) {
      const m = line.match(/^\s*-\s+([\w_]+)\s*:\s*(.+)$/);
      if (m) {
        params[m[1]] = line;
      }
    }
  }
  return params;
}

export function resetConfigCache(): void {
  cachedConfig = null;
  cachedConfigSource = null;
}
