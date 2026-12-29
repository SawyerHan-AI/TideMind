/**
 * logseq/index.ts 编排模块测试
 *
 * 测试入口函数的 config 边界、停止清理、孤立节点归档逻辑。
 * 大部分依赖 mock，仅 DB 使用内存真实实例。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import path from 'node:path';

// ---- Mocks（必须在 import 之前） ----

vi.mock('../../../src/strategy/loader.js', () => ({
  getParam: (_s: string, _p: string, fallback: number) => fallback,
  getPrompt: () => '',
  loadStrategies: () => {},
  getStrategy: () => null,
}));

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

vi.mock('../../../src/db/log.js', () => ({
  logTimelineEvent: vi.fn(),
}));

let mockConfig: Record<string, unknown> | null = null;
vi.mock('../../../src/config.js', () => ({
  getConfig: () => mockConfig ?? {
    general: { data_dir: '/tmp/test-eb', user_name: 'tester' },
    anthropic: { api_key: 'test-key' },
    vertex: { project_id: '', region: 'us-central1' },
    ollama: { url: 'http://localhost:11434' },
    gemini: { api_key: '' },
    llm: { provider: 'anthropic', standard_model: 'test', heavy_model: 'test' },
    embedding: { provider: 'vertex', model: 'gemini-embedding-001', dimensions: 3072 },
    search: { alpha: 0.4, beta: 0.3, gamma: 0.2, delta: 0.1 },
    metabolism: { daily_check_hours: [3], weekly_check_days: [0] },
    gates: {
      vector_search: 50,
      graph_expansion: 20,
      graph_expansion_links: 10,
      crystal_generation: 100,
      divergent_scan: 200,
      learning_2_min_nodes: 30,
      learning_2_min_recall_ops: 10,
    },
    sources: {},
  },
  getDataDir: () => '/tmp/test-eb',
  isLlmConfigured: () => true,
}));

vi.mock('../../../src/db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/db/connection.js')>();
  return { ...actual, isVecLoaded: () => false };
});

vi.mock('../../../src/llm/embedding.js', () => ({
  getEmbedding: vi.fn().mockResolvedValue(new Float32Array(3072)),
}));

vi.mock('../../../src/llm/client.js', () => ({
  callLLM: vi.fn().mockResolvedValue('LLM response'),
}));

vi.mock('../../../src/graph/landing.js', () => ({
  findLandingConnections: vi.fn().mockReturnValue({ action: 'new', confirmedLinks: [], pendingLinks: [] }),
}));

vi.mock('../../../src/graph/dedup.js', () => ({
  reconsolidateNode: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/db/vectors.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/db/vectors.js')>(),
  insertVector: vi.fn(),
}));

vi.mock('../../../src/stream/writer.js', () => ({
  appendToStream: vi.fn().mockReturnValue('stream:2026-03-25:abc123:1'),
}));

// ---- Imports（mock 之后） ----

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode } from '../../helpers/test-db.js';
import { invalidateGateCache } from '../../../src/db/stats.js';
import {
  ensureSyncSchema, setFileState, hasCompletedFullScan, markFullScanCompleted,
  getFileState, removeStaleFiles, computeContentHash,
} from '../../../src/integrations/logseq/sync-state.js';
import { getNode } from '../../../src/db/nodes.js';
import {
  startLogseqIntegration, stopLogseqIntegration, triggerFullRescan, startLogseqSource, stopLogseqSource,
} from '../../../src/integrations/logseq/index.js';

import { waitForBackgroundWork } from '../../../src/utils/background-work.js';
import * as digestModule from '../../../src/tools/digest.js';
import * as queue from '../../../src/integrations/logseq/queue.js';


// ---- Test suite ----

let db: Database.Database;
let tmpDir: string;

beforeEach(() => {
  db = setupTestDb();
  invalidateGateCache();
  mockConfig = null;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'logseq-index-test-'));
});

afterEach(async () => {
  await stopLogseqIntegration(); // async(drain 在途链)→ await 再 close db,对齐生产 shutdown 顺序
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================
// startLogseqIntegration - config 边界
// ============================================================

describe('startLogseqIntegration', () => {
  it('config.sources.logseq 未定义时静默返回', async () => {
    // 默认 mockConfig 的 sources 为空对象 -> logseq undefined
    await expect(startLogseqIntegration(db)).resolves.toBeUndefined();
    // 确认没有创建同步表（因为提前返回了）
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='logseq_sync'",
    ).all();
    expect(tables).toHaveLength(0);
  });

  it('logseq.path 为空字符串时静默返回', async () => {
    mockConfig = {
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
      sources: { logseq: { path: '' } },
    };
    await expect(startLogseqIntegration(db)).resolves.toBeUndefined();
  });

  it('graph 路径不存在时静默返回（不抛异常）', async () => {
    mockConfig = {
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
      sources: { logseq: { path: '/tmp/definitely-does-not-exist-xyz123' } },
    };
    await expect(startLogseqIntegration(db)).resolves.toBeUndefined();
    // 同步表也不应被创建（因为路径检查在 ensureSyncSchema 之前）
    // 但实际代码中 ensureSyncSchema 不在此 if 分支，先确认行为即可
  });
});

// ============================================================
// stopLogseqIntegration - 清理
// ============================================================

describe('stopLogseqIntegration', () => {
  it('未启动时调用不抛异常', async () => {
    await expect(stopLogseqIntegration()).resolves.toBeUndefined();
  });

  it('多次调用不抛异常', async () => {
    await stopLogseqIntegration();
    await stopLogseqIntegration();
    await expect(stopLogseqIntegration()).resolves.toBeUndefined();
  });
});

// ============================================================
// archiveOrphanNodes - 通过 DB 层间接测试
// ============================================================

describe('archiveOrphanNodes (间接测试)', () => {
  it('stale 文件关联的节点被归档：archived=1, heat=0.01', () => {
    ensureSyncSchema(db);

    // 创建两个节点
    const node1 = seedNode(db, { content: '将被归档的节点 A', heat: 0.8 });
    const node2 = seedNode(db, { content: '将被归档的节点 B', heat: 0.6 });
    const nodeKeep = seedNode(db, { content: '保留的节点', heat: 0.5 });

    // 模拟同步记录：一个 stale 文件关联 node1 和 node2
    setFileState(db, {
      file_path: 'pages/deleted-note.md',
      content_hash: 'abc123',
      mtime: Date.now(),
      size: 100,
      last_synced: new Date().toISOString(),
      node_ids: [node1.id, node2.id],
    });

    // 另一个仍存在的文件关联 nodeKeep
    setFileState(db, {
      file_path: 'pages/existing-note.md',
      content_hash: 'def456',
      mtime: Date.now(),
      size: 200,
      last_synced: new Date().toISOString(),
      node_ids: [nodeKeep.id],
    });

    // archiveOrphanNodes 是私有函数，无法直接调用。
    // 通过 removeStaleFiles 获取 orphanNodeIds，然后手动模拟归档逻辑。
    const currentFiles = new Set(['pages/existing-note.md']);
    const { removed, orphanNodeIds } = removeStaleFiles(db, currentFiles);

    expect(removed).toBe(1);
    expect(orphanNodeIds).toContain(node1.id);
    expect(orphanNodeIds).toContain(node2.id);
    expect(orphanNodeIds).toHaveLength(2);

    // 手动执行与 archiveOrphanNodes 相同的 SQL
    const stmt = db.prepare(
      'UPDATE nodes SET archived = 1, heat = 0.01 WHERE id = ? AND archived = 0',
    );
    for (const id of orphanNodeIds) {
      stmt.run(id);
    }

    // 验证节点状态
    const archived1 = getNode(db, node1.id);
    const archived2 = getNode(db, node2.id);
    const kept = getNode(db, nodeKeep.id);

    expect(archived1).not.toBeNull();
    expect(archived1!.archived).toBe(1);
    expect(archived1!.heat).toBeCloseTo(0.01);

    expect(archived2).not.toBeNull();
    expect(archived2!.archived).toBe(1);
    expect(archived2!.heat).toBeCloseTo(0.01);

    expect(kept).not.toBeNull();
    expect(kept!.archived).toBe(0);
    expect(kept!.heat).toBeCloseTo(0.5);
  });

  it('已归档的节点不被重复更新', () => {
    ensureSyncSchema(db);

    const node = seedNode(db, { content: '已经归档的节点', heat: 0.5 });

    // 手动标记为已归档
    db.prepare('UPDATE nodes SET archived = 1, heat = 0.05 WHERE id = ?').run(node.id);

    // 执行与 archiveOrphanNodes 相同的 SQL（WHERE archived = 0 会跳过已归档的）
    const result = db.prepare(
      'UPDATE nodes SET archived = 1, heat = 0.01 WHERE id = ? AND archived = 0',
    ).run(node.id);

    expect(result.changes).toBe(0);

    // heat 保持 0.05 而不是被覆盖为 0.01
    const after = getNode(db, node.id);
    expect(after!.heat).toBeCloseTo(0.05);
  });
});

// ============================================================
// triggerFullRescan - 基本行为
// ============================================================

describe('triggerFullRescan', () => {
  it('config 无 logseq 路径时静默返回', async () => {
    // 默认 config.sources 为空
    await expect(triggerFullRescan(db)).resolves.toBeUndefined();
  });

  it('路径不存在时静默返回', async () => {
    mockConfig = {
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
      sources: { logseq: { path: '/tmp/nonexistent-graph-xyz987' } },
    };
    await expect(triggerFullRescan(db)).resolves.toBeUndefined();
  });

  it('重置 full scan 标志后重新执行同步', async () => {
    ensureSyncSchema(db);
    markFullScanCompleted(db);
    expect(hasCompletedFullScan(db)).toBe(true);

    // 配置指向一个空临时目录（无 .md 文件 -> runSync 快速返回）
    mockConfig = {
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
      sources: { logseq: { path: tmpDir, watch: false } },
    };

    await triggerFullRescan(db);

    // triggerFullRescan 先 resetFullScanState，然后 runSync 内部
    // 因为 allFiles.length === 0 直接 return，不会 markFullScanCompleted
    // 所以最终 full scan 标志应该被清除
    expect(hasCompletedFullScan(db)).toBe(false);
  });
});

// ============================================================
// 同步状态与归档 - 端到端小场景
// ============================================================

describe('sync state + archive 端到端', () => {
  it('removeStaleFiles 正确识别已删除文件并收集 orphan node IDs', () => {
    ensureSyncSchema(db);

    // 模拟 3 个同步记录
    const n1 = seedNode(db, { content: 'note1 内容' });
    const n2 = seedNode(db, { content: 'note2 内容' });
    const n3 = seedNode(db, { content: 'note3 内容' });

    setFileState(db, {
      file_path: 'pages/note1.md',
      content_hash: 'h1',
      mtime: 1000,
      size: 50,
      last_synced: '2026-01-01T00:00:00Z',
      node_ids: [n1.id],
    });
    setFileState(db, {
      file_path: 'pages/note2.md',
      content_hash: 'h2',
      mtime: 2000,
      size: 60,
      last_synced: '2026-01-01T00:00:00Z',
      node_ids: [n2.id],
    });
    setFileState(db, {
      file_path: 'journals/note3.md',
      content_hash: 'h3',
      mtime: 3000,
      size: 70,
      last_synced: '2026-01-01T00:00:00Z',
      node_ids: [n3.id],
    });

    // 只有 note1.md 还存在
    const currentFiles = new Set(['pages/note1.md']);
    const { removed, orphanNodeIds } = removeStaleFiles(db, currentFiles);

    expect(removed).toBe(2);
    expect(orphanNodeIds).toHaveLength(2);
    expect(orphanNodeIds).toContain(n2.id);
    expect(orphanNodeIds).toContain(n3.id);
    expect(orphanNodeIds).not.toContain(n1.id);
  });
});

it.each(['denied', 'placeholder'])('不把无法读取的 Logseq 笔记当成删除（%s）', async reason => {
  ensureSyncSchema(db);
  const pages = path.join(tmpDir, 'pages');
  const subdir = path.join(pages, 'restricted');
  fs.mkdirSync(subdir, { recursive: true });
  fs.writeFileSync(path.join(pages, 'visible.md'), '- Visible note');
  const file = path.join(subdir, reason === 'denied' ? 'kept.md' : '.kept.md.icloud');
  fs.writeFileSync(file, '- Existing note');
  const old = seedNode(db, { content: 'Existing note', source_tool: 'logseq' });
  setFileState(db, {
    file_path: 'pages/restricted/kept.md', content_hash: 'old', mtime: 0, size: 0,
    last_synced: '2026-01-01', node_ids: [old.id],
  }, 'scan-source');
  const original = fs.readdirSync.bind(fs);
  const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: string, opts: {withFileTypes: true}) => {
    if (reason === 'denied' && String(dir) === subdir) throw Object.assign(new Error('fixture EACCES'), { code: 'EACCES' });
    return original(dir, opts);
  }) as typeof fs.readdirSync);
  try { await triggerFullRescan(db, 'scan-source', tmpDir); } finally { spy.mockRestore(); }
  expect(fs.existsSync(file)).toBe(true);
  expect(getNode(db, old.id)?.archived).toBe(0);
  expect(db.prepare("SELECT file_path FROM logseq_sync WHERE source_id='scan-source' AND file_path='pages/restricted/kept.md'").get()).toBeDefined();
});

describe('来源生命周期', () => {
  const source = 'lifecycle';
  const rel = 'pages/example.md';
  const first = '- A synthetic first edition for the Logseq lifecycle test.';
  const second = '- A second edition saved while the first edition is being processed.';
  const third = '- A final edit saved before the previous manual scan completed.';
  let file: string;
  let watchers: Array<{ notify: () => void; close: ReturnType<typeof vi.fn>; emitter: EventEmitter }>;

  // 只替换系统事件与 digest 边界。扫描、文件读取、节点提交和取消补偿走真实路径。
  beforeEach(() => {
    ensureSyncSchema(db);
    file = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(file));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    watchers = [];
    vi.spyOn(fs, 'watch').mockImplementation(((dir: string, ...args: unknown[]) => {
      const listener = args.at(-1) as (type: string, file: string) => void;
      const name = path.relative(dir, path.join(tmpDir, rel));
      const close = vi.fn();
      const emitter = Object.assign(new EventEmitter(), { close, ref: vi.fn(), unref: vi.fn() });
      watchers.push({ notify: () => listener('change', name), close, emitter });
      return emitter;
    }) as typeof fs.watch);
    vi.spyOn(digestModule, 'digest').mockImplementation(async (repo, input) => {
      const node = repo.nodes.createNode({ content: input.content, source_tool: 'logseq' });
      return { status: 'processed', trace_id: 'fixture', created_nodes: [node] };
    });
  });

  afterEach(async () => {
    await stopLogseqIntegration();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function blockNextDigest() {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const save = vi.mocked(digestModule.digest).getMockImplementation()!;
    vi.mocked(digestModule.digest).mockImplementationOnce(async (...args) => {
      const result = await save(...args);
      await gate;
      return result;
    });
    return release;
  }

  function activeIds(): unknown[] {
    return db.prepare("SELECT id FROM nodes WHERE source_tool='logseq' AND is_superseded=0 AND archived=0").pluck().all();
  }

  it('空路径不会回退到进程工作目录', async () => {
    const safe = await import('../../../src/utils/safe-fs.js');
    const stat = vi.spyOn(safe, 'safeStatSync').mockReturnValue(null);
    await startLogseqSource(db, 'empty-config', '');
    expect(stat).not.toHaveBeenCalledWith(process.cwd());
    expect(watchers).toHaveLength(0);
  });

  it('同配置重叠启动共享就绪状态，变更间隔后停用旧监听及迟到事件', async () => {
    const starting = startLogseqSource(db, source, tmpDir, 60);
    const repeated = startLogseqSource(db, source, path.join(tmpDir, '.'), 60);
    await Promise.all([starting, repeated]);
    await startLogseqSource(db, source, tmpDir, 60);
    expect(repeated).toBe(starting);
    expect(watchers).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    await startLogseqSource(db, source, tmpDir, 120);
    expect(watchers[0].close).toHaveBeenCalledTimes(1);
    expect(watchers).toHaveLength(2);
    fs.writeFileSync(file, first);
    watchers[0].notify();
    await vi.advanceTimersByTimeAsync(1000);
    expect(digestModule.digest).not.toHaveBeenCalled();
    await stopLogseqSource(source);
    expect(vi.getTimerCount()).toBe(0);
    await triggerFullRescan(db, source, tmpDir);
    expect(digestModule.digest).not.toHaveBeenCalled();
  });

  it.each(['初扫', '轮询', '手动重扫', '监听'])('%s 在途时停止会同步失活、排空补偿，快速重启只允许新实例写库', async phase => {
    const source = 'lifecycle-' + phase;
    const scan = vi.spyOn(queue, 'processFileQueue');
    const change = vi.spyOn(queue, 'processFileChange');
    if (phase === '轮询' || phase === '监听') await startLogseqSource(db, source, tmpDir, 30);
    fs.writeFileSync(file, first);
    const release = blockNextDigest();
    const work = phase === '初扫' ? startLogseqSource(db, source, tmpDir)
      : phase === '手动重扫' ? triggerFullRescan(db, source, tmpDir) : undefined;
    if (phase === '监听') watchers[0].notify();
    try {
      await vi.advanceTimersByTimeAsync(phase === '轮询' ? 30000 : 1000);
      expect(activeIds()).toHaveLength(1);
      const stopped = phase === '监听' ? change.mock.calls[0][4] : scan.mock.calls[0][5];
      let drained = false;
      let allDrained = false;
      const stop = stopLogseqSource(source).then(() => { drained = true; });
      const stopAll = stopLogseqIntegration().then(() => { allDrained = true; });
      expect(stopped?.()).toBe(true);
      fs.writeFileSync(file, second);
      const restart = startLogseqSource(db, source, tmpDir, 90);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped?.()).toBe(true);
      expect(drained).toBe(false);
      expect(allDrained).toBe(false);
      expect(digestModule.digest).toHaveBeenCalledTimes(1);
      release();
      await Promise.all([stop, stopAll, work, restart]);
      expect(watchers.filter(w => !w.close.mock.calls.length)).toHaveLength(1);
      const state = getFileState(db, rel, source);
      expect(state?.content_hash).toBe(computeContentHash(second));
      expect(activeIds()).toEqual(state?.node_ids);
      expect(activeIds()).toHaveLength(1);
      expect(stopped?.()).toBe(true);
    } finally {
      release();
      await work;
      await waitForBackgroundWork();
    }
  });

  it('重扫等旧监听提交，重扫期间的新编辑不会被 30 秒重试上限丢弃', async () => {
    await startLogseqSource(db, source, tmpDir, 300);
    fs.writeFileSync(file, first);
    const releaseWatcher = blockNextDigest();
    const releaseScan = blockNextDigest();
    try {
      watchers[0].notify();
      await vi.advanceTimersByTimeAsync(1000);
      expect(digestModule.digest).toHaveBeenCalledTimes(1);
      fs.writeFileSync(file, second);
      const rescan = triggerFullRescan(db, source, tmpDir);
      await vi.advanceTimersByTimeAsync(0);
      expect(digestModule.digest).toHaveBeenCalledTimes(1);
      releaseWatcher();
      await vi.advanceTimersByTimeAsync(0);
      expect(digestModule.digest).toHaveBeenCalledTimes(2);
      fs.writeFileSync(file, third);
      const changes = vi.spyOn(queue, 'processFileChange');
      for (let i = 0; i < 3; i++) {
        watchers[0].notify();
        await vi.advanceTimersByTimeAsync(12000);
      }
      expect(changes).not.toHaveBeenCalled();
      expect(digestModule.digest).toHaveBeenCalledTimes(2);
      releaseScan();
      await rescan;
      await waitForBackgroundWork();
      const state = getFileState(db, rel, source);
      expect(changes).toHaveBeenCalledTimes(1);
      expect(state?.content_hash).toBe(computeContentHash(third));
      expect(activeIds()).toEqual(state?.node_ids);
      expect(activeIds()).toHaveLength(1);
    } finally {
      releaseWatcher();
      releaseScan();
      await waitForBackgroundWork();
    }
  });

  it('根目录替换时保留状态，原目录回归后完整空扫描归档最后一篇', async () => {
    const root = path.join(tmpDir, 'graph');
    const offline = path.join(tmpDir, 'offline');
    fs.mkdirSync(path.join(root, 'pages'), { recursive: true });
    fs.writeFileSync(path.join(root, rel), first);
    await startLogseqSource(db, source, root, 30);
    const id = getFileState(db, rel, source)!.node_ids[0];
    fs.renameSync(root, offline);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'unrelated.md'), second);
    await triggerFullRescan(db, source, root);
    expect(getNode(db, id)?.archived).toBe(0);
    expect(getFileState(db, 'unrelated.md', source)).toBeNull();
    fs.rmSync(root, { recursive: true });
    fs.renameSync(offline, root);
    fs.unlinkSync(path.join(root, rel));
    await vi.advanceTimersByTimeAsync(30000);
    expect(getNode(db, id)?.archived).toBe(1);
    expect(getFileState(db, rel, source)).toBeNull();
  });

  it('未指定来源的兼容入口绝不清理其他 graph 的文件和节点', async () => {
    const node = seedNode(db, { source_tool: 'logseq' });
    setFileState(db, {
      file_path: rel, content_hash: 'old', size: 1, mtime: 1, last_synced: 't', node_ids: [node.id],
    }, source);
    fs.writeFileSync(path.join(tmpDir, 'another.md'), first);
    await triggerFullRescan(db, undefined, tmpDir);
    expect(getFileState(db, rel, source)?.node_ids).toEqual([node.id]);
    expect(getNode(db, node.id)?.archived).toBe(0);
  });

  it('扫描后才回流的文件保留已导入版本，下轮再处理改动', async () => {
    fs.writeFileSync(file, first);
    await startLogseqSource(db, source, tmpDir, 30);
    const state = getFileState(db, rel, source)!;
    fs.unlinkSync(file);
    const readDir = fs.readdirSync.bind(fs);
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: string, opts: { withFileTypes: true }) => {
      const result = readDir(dir, opts);
      if (dir === path.dirname(file)) fs.writeFileSync(file, second);
      return result;
    }) as typeof fs.readdirSync);
    await triggerFullRescan(db, source, tmpDir);
    spy.mockRestore();
    expect(getFileState(db, rel, source)?.node_ids).toEqual(state.node_ids);
    expect(getNode(db, state.node_ids[0])?.archived).toBe(0);
    await vi.advanceTimersByTimeAsync(30000);
    expect(getFileState(db, rel, source)?.content_hash).toBe(computeContentHash(second));
  });

  it('监听报错后由轮询兜底，未变更时每目录只遍历一次', async () => {
    fs.writeFileSync(file, first);
    await startLogseqSource(db, source, tmpDir, 30);
    watchers[0].emitter.emit('error', new Error('fixture watcher'));
    const dirs = vi.spyOn(fs, 'readdirSync');
    await vi.advanceTimersByTimeAsync(30000);
    expect(dirs.mock.calls.filter(([dir]) => dir === path.dirname(file))).toHaveLength(1);
    expect(digestModule.digest).toHaveBeenCalledTimes(1);
  });

  it('归档失败时同步记录随事务回滚，重试能清理最后一篇', async () => {
    fs.writeFileSync(file, first);
    await startLogseqSource(db, source, tmpDir);
    const state = getFileState(db, rel, source)!;
    fs.unlinkSync(file);
    db.exec("CREATE TRIGGER fail_archive BEFORE UPDATE OF archived ON nodes BEGIN SELECT RAISE(ABORT, 'fixture archive'); END");
    await expect(triggerFullRescan(db, source, tmpDir)).rejects.toThrow('fixture archive');
    expect(getFileState(db, rel, source)).toEqual(state);
    expect(getNode(db, state.node_ids[0])?.archived).toBe(0);
    db.exec('DROP TRIGGER fail_archive');
    await triggerFullRescan(db, source, tmpDir);
    expect(getFileState(db, rel, source)).toBeNull();
    expect(getNode(db, state.node_ids[0])?.archived).toBe(1);
  });

  it('其他来源还在引用的历史节点不能随本源文件删除而一起归档', async () => {
    const node = seedNode(db, { source_tool: 'logseq' });
    for (const id of [source, 'other']) {
      setFileState(db, {file_path: rel, content_hash: 'old', mtime: 1, size: 1, last_synced: 't', node_ids: [node.id]}, id);
    }
    await startLogseqSource(db, source, tmpDir);
    expect(getFileState(db, rel, source)).toBeNull();
    expect(getFileState(db, rel, 'other')?.node_ids).toEqual([node.id]);
    expect(getNode(db, node.id)?.archived).toBe(0);
  });

  it('只有成功处理的新内容才刷新监听来源的同步时间', async () => {
    const { createNoteSource, getNoteSource } = await import('../../../src/integrations/shared/note-sources.js');
    const created = createNoteSource(db, {name: 'Synthetic graph', toolType: 'logseq', path: tmpDir});
    await startLogseqSource(db, created.id, tmpDir, 90);
    db.prepare('UPDATE note_sources SET last_synced = NULL WHERE id = ?').run(created.id);
    const timestamp = () => getNoteSource(db, created.id)?.last_synced;
    fs.writeFileSync(file, first);
    watchers[0].notify();
    await vi.advanceTimersByTimeAsync(1000);
    expect(timestamp()).toBeTruthy();
    db.prepare('UPDATE note_sources SET last_synced = NULL WHERE id = ?').run(created.id);
    watchers[0].notify();
    await vi.advanceTimersByTimeAsync(1000);
    expect(timestamp()).toBeNull();
  });

  it('监听器注册失败时仍通过轮询处理文件', async () => {
    vi.mocked(fs.watch).mockImplementationOnce(() => { throw new Error('watch unavailable'); });
    await startLogseqSource(db, source, tmpDir, 30);
    fs.writeFileSync(file, first);
    await vi.advanceTimersByTimeAsync(30000);
    expect(getFileState(db, rel, source)?.content_hash).toBe(computeContentHash(first));
  });
});
