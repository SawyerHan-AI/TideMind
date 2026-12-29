/**
 * Logseq initialization (runInitialization → processFileForInit) 集成测试
 *
 * 当前专测：初始全量导入路径的 TOCTOU——digest（分钟级）期间用户编辑文件,
 * 写回 sync state 的 content_hash + mtime + size 必须都来自被 digest 的那份内容
 * （snapshot），而不是 digest 后重读盘的新值。否则下一轮增量 isFileChanged 的
 * mtime+size 快速路径会短路判未变更,这次编辑永久丢失。与 Obsidian init 的同名
 * 修复(tests/integrations/obsidian/initialization.test.ts)对齐——之前 Logseq init
 * 的 TOCTOU 修复 parity 声明未被任何测试验证(Round 5 LOW 测试缺口)。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---- Mocks（必须在 import 之前） ----

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

vi.mock('../../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, _param: string, fallback: number) => fallback,
  getPrompt: () => '',
  loadStrategies: () => {},
  getStrategy: () => null,
}));

vi.mock('../../../src/config.js', () => ({
  getConfig: () => ({
    general: { data_dir: '/tmp/test-eb', user_name: 'tester' },
    anthropic: { api_key: 'test-key' },
    vertex: { project_id: '', region: 'us-central1' },
    ollama: { url: 'http://localhost:11434' },
    gemini: { api_key: '' },
    llm: { provider: 'anthropic', light_model: 'test', standard_model: 'test', heavy_model: 'test' },
    embedding: { provider: 'vertex', model: 'gemini-embedding-001', dimensions: 3072 },
    search: { alpha: 0.4, beta: 0.3, gamma: 0.2, delta: 0.1 },
    metabolism: { daily_check_hours: [3], weekly_check_days: [0] },
    gates: {
      vector_search: 50, graph_expansion: 20, graph_expansion_links: 10,
      crystal_generation: 100, divergent_scan: 200,
      learning_2_min_nodes: 30, learning_2_min_recall_ops: 10,
    },
    sources: {},
  }),
  reloadConfig: () => {},
  getDataDir: () => '/tmp/test-eb',
  // LLM 关掉：Phase 4/6/8 直接跳过，测试只跑 Phase 0-3（含 Phase 2 = processFileForInit）。
  isLlmConfigured: () => false,
}));

const mockGetDb = vi.fn();
vi.mock('../../../src/db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/db/connection.js')>();
  return { ...actual, isVecLoaded: () => false, getDb: () => mockGetDb() };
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

vi.mock('../../../src/db/vectors.js', () => ({
  insertVector: vi.fn(),
  getVectorForNode: vi.fn().mockReturnValue(null),
  hasVectors: vi.fn().mockReturnValue(false),
}));

// 代谢阶段（Phase 3.5 / 5 / 7 / 8）no-op，让测试聚焦 Phase 2 入库 + sync state。
vi.mock('../../../src/metabolism/tag-promote.js', () => ({
  promoteFrequentTags: vi.fn().mockResolvedValue({ promoted: 0, linksCreated: 0 }),
}));
vi.mock('../../../src/metabolism/annotate.js', () => ({
  runAnnotation: vi.fn().mockResolvedValue({ annotated: 0 }),
}));
vi.mock('../../../src/metabolism/link-evaluate.js', () => ({
  runLinkEvaluate: vi.fn().mockResolvedValue({ evaluated: 0 }),
}));
vi.mock('../../../src/metabolism/divergent.js', () => ({
  runKeystoneIdentification: vi.fn().mockReturnValue(0),
  runCrystalEmergence: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../../src/metabolism/temporal-crystal.js', () => ({
  runTemporalCrystal: vi.fn().mockResolvedValue({ crystals_created: 0 }),
}));

// 版本文件导入（Phase 2.5）no-op：测试图谱里没有版本文件,但该调用无条件执行。
vi.mock('../../../src/integrations/logseq/version-files.js', () => ({
  importVersionHistory: vi.fn().mockResolvedValue(0),
  scanVersionFiles: vi.fn().mockReturnValue(new Map()),
  deduplicateVersions: vi.fn().mockReturnValue([]),
}));

vi.mock('../../../src/stream/writer.js', () => ({
  appendToStream: vi.fn().mockReturnValue('stream:2026-01-01:abc:1'),
}));

// 部分 mock sync-state：默认保留真实实现,只在 dataless→readable race 测试里
// 控制 getFileStat 返回 null,其余函数(ensureSyncSchema/setFileState/getFileState/
// isFileChanged/computeFileHash...)走真实逻辑。两种 race 模式:
//   - forceFileStatNull=true: 全部 getFileStat 返回 null(连 read-time 补抓也失败,
//     极罕见兜底:走 mtime/size=0 + hash,验证不产生孤儿)。
//   - nullFirstFileStatOnly=true: 仅入口那次 getFileStat 返回 null(模拟 stat 时 dataless),
//     read-time 补抓那次返回真实 stat(文件已被 iCloud 下载) → 这是真实 race,
//     验证 read-time snapshot 与 hash 同源(bug A 不丢编辑 / bug B 不留孤儿)。
let forceFileStatNull = false;
let nullFirstFileStatOnly = false;
let fileStatCallCount = 0;
vi.mock('../../../src/integrations/logseq/sync-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/integrations/logseq/sync-state.js')>();
  return {
    ...actual,
    getFileStat: (filePath: string) => {
      fileStatCallCount++;
      if (forceFileStatNull) return null;
      if (nullFirstFileStatOnly && fileStatCallCount === 1) return null;
      return actual.getFileStat(filePath);
    },
  };
});

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode } from '../../helpers/test-db.js';
import { runInitialization } from '../../../src/integrations/logseq/initialization.js';
import { ensureSyncSchema, getFileState, isFileChanged, hasCompletedFullScan } from '../../../src/integrations/logseq/sync-state.js';
import { appendToStream } from '../../../src/stream/writer.js';
import type { InitSessionContext } from '../../../src/integrations/shared/init-session.js';

let tmpDir: string;
let db: Database.Database;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-logseq-init-'));
  db = setupTestDb();
  mockGetDb.mockReturnValue(db);
  ensureSyncSchema(db);
  // setupTestDb 不含 sqlite-vec。Phase 5 的 embeddedCount 查询会 JOIN nodes_vec,
  // 建个普通占位表让查询不报 "no such table"（向量逻辑已被 mock,这里只需表存在）。
  db.exec('CREATE TABLE IF NOT EXISTS nodes_vec (id TEXT PRIMARY KEY, embedding BLOB)');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.mocked(appendToStream).mockReset();
  vi.mocked(appendToStream).mockReturnValue('stream:2026-01-01:abc:1' as never);
  forceFileStatNull = false;
  nullFirstFileStatOnly = false;
  fileStatCallCount = 0;
  db.close();
});

/** 写 Logseq 页面 .md（递归建目录） */
function writeMd(relPath: string, content: string): string {
  const absPath = path.join(tmpDir, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf-8');
  return absPath;
}

/** 最小 InitSessionContext stub（不 abort，回调全 no-op） */
function makeCtx(sourceId: string): InitSessionContext {
  return {
    sourceId,
    signal: new AbortController().signal,
    reportPhase: () => {},
    advance: () => {},
    setProgress: () => {},
    heartbeat: () => {},
  };
}

// ============================================================
// TOCTOU：init digest 期间文件被编辑（对齐 Obsidian init 的同名修复）
// ============================================================

describe('TOCTOU: Logseq init digest 期间文件被编辑', () => {
  it('regular .md：init digest 期间编辑文件后,state 记录 snapshot;下一轮 isFileChanged 仍为 true', async () => {
    // pages/ 下、>200 字节、<30 refs ⇒ 分类为 normal（常规 .md 路径,走 preprocessFile）。
    const rel = 'pages/init-toctou.md';
    const absPath = writeMd(
      rel,
      '- This original block is intentionally long enough to remain its own semantic segment and comfortably pass the minimum content quality gate for digest in the Logseq pipeline.',
    );

    // appendToStream 在 digest 内部、updateSyncState 之前被 await：借此模拟
    // "init digest 期间用户编辑文件"的 TOCTOU 窗口。第一次调用时把文件改成新内容,
    // 并把 mtime 明显前进（确保不是仅靠 mtime 漂移触发,而是验证快速路径短路问题）。
    let edited = false;
    vi.mocked(appendToStream).mockImplementation((async () => {
      if (!edited) {
        edited = true;
        fs.writeFileSync(
          absPath,
          '- This block was edited DURING the init digest window and must be detected on the next sync round, not silently dropped by the mtime+size fast path.',
          'utf-8',
        );
        const future = new Date(Date.now() + 5000);
        fs.utimesSync(absPath, future, future);
      }
      return 'stream:2026-01-01:abc:1';
    }) as never);

    await runInitialization(db, makeCtx('__default__'), tmpDir);

    const state = getFileState(db, rel);
    expect(state).not.toBeNull();

    // 关键断言：存储的 content_hash + mtime + size 必须都是 snapshot（被 digest 的原始内容）,
    // 而不是 digest 后重读的新值。磁盘当前是"新内容" → isFileChanged 应判为已变更。
    // 修复前：updateSyncState 走重读盘,mtime/size 成了编辑后的新值,isFileChanged 的
    // mtime+size 快速路径直接短路返回 false,这次编辑永久丢失。
    expect(isFileChanged(absPath, state)).toBe(true);
  });

  it('regular .md：未编辑时 state 记录 snapshot;下一轮 isFileChanged 为 false（不误报变更）', async () => {
    // 反向断言：正常路径（digest 期间无人编辑）写入的 snapshot 必须与磁盘一致,
    // 否则会每轮重复 digest 同一文件。验证 snapshot 写的是真实 mtime/size/hash。
    const rel = 'pages/init-stable.md';
    const absPath = writeMd(
      rel,
      '- A stable Logseq block that is never edited during the digest window and should not be re-digested on the next incremental sync round.',
    );

    await runInitialization(db, makeCtx('__default__'), tmpDir);

    const state = getFileState(db, rel);
    expect(state).not.toBeNull();
    expect(isFileChanged(absPath, state)).toBe(false);
  });
});

// ============================================================
// dataless → readable 窄 race（Round 5 LOW 回归）：digest 前抓 stat 时文件 dataless
// (getFileStat=null),但随后 preprocessFile 成功(文件被 iCloud 下载)→ 节点已 digest 入库。
// 此时 updateSyncState 必须仍写 state(因 contentHash 已算出,证明内容已读),否则节点
// 成孤儿,且下一轮 isFileChanged(无 state)=true 重新 digest 产生重复节点。
// ============================================================

describe('dataless→readable race: snapshotStat=null 但 contentHash 已算出 → 仍写 state', () => {
  it('regular .md：getFileStat 返回 null 但文件可读,节点入库后必有 sync state（不产生孤儿/重复）', async () => {
    const rel = 'pages/init-race.md';
    writeMd(
      rel,
      '- This block is digested while getFileStat reports the file as dataless, but preprocessFile reads it fine because iCloud downloaded it between stat and read.',
    );

    // 模拟 digest 前 getFileStat 抓到 dataless：强制返回 null。文件本身真实可读,
    // preprocessFile 会成功 → 节点 digest 入库 + contentHash 算出。
    forceFileStatNull = true;

    await runInitialization(db, makeCtx('__default__'), tmpDir);

    // 修复前：updateSyncState 在 snapshotStat===null 时无条件 return,节点已入库却不写
    // state → 下一轮 isFileChanged(state=null)=true 重新 digest,重复节点。
    // 修复后：contentHash 已提供 ⇒ 不跳过,用 contentHash + 重抓 stat(此处仍 null,退回
    // mtime/size=0)写 state。关键是"必须存在一条 state 记录且 hash 正确"。
    const state = getFileState(db, rel);
    expect(state).not.toBeNull();
    expect(state!.content_hash).toBeTruthy();
    // 入库节点应被该 state 记录关联(非孤儿)。
    expect(state!.node_ids.length).toBeGreaterThan(0);
  });
});

// ============================================================
// F3(2026-06-24 logseq-orphan): init 写 segment_hashes,首次编辑可段级复用不全量重 digest
// ============================================================
describe('F3: 初始化写入 segment_hashes（与 node_ids 等长）', () => {
  it('regular .md：runInitialization 后 sync state 的 segment_hashes 与 node_ids 等长且非空', async () => {
    const rel = 'pages/f3-init.md';
    writeMd(rel, '- 第一段有实质内容的笔记甲乙丙丁戊\n- 第二段有实质内容的笔记己庚辛壬癸');

    await runInitialization(db, makeCtx('__default__'), tmpDir);

    const state = getFileState(db, rel);
    expect(state).not.toBeNull();
    expect(state!.node_ids.length).toBeGreaterThan(0);
    // 修复前 updateSyncState 不传 segment_hashes → setFileState 写空数组 → 首次编辑 oldHashes=[]
    // 全量重 digest。修复后严格等长 node_ids,首次编辑能段级命中复用。
    expect(state!.segment_hashes?.length).toBe(state!.node_ids.length);
    expect(state!.segment_hashes?.every(h => typeof h === 'string' && h.length > 0)).toBe(true);
  });
});

// ============================================================
// 真实 race（Round 6 回归）：入口 getFileStat=null(dataless),read-time 补抓成功。
// read-time snapshot 必须与 contentHash 同源:
//   - bug A：digest 期间编辑 → 下一轮 isFileChanged 仍为 true(不丢编辑)。
//   - bug B：无编辑 → state 写入且 isFileChanged 为 false(无孤儿、下轮不重复 digest)。
// 修复前(c08a2ce):snapshotStat===null 分支在 digest 后才 getFileStat 重抓,mtime/size=
// 编辑后新值 配 digest 前 hash → bug A 下 isFileChanged 快速路径短路判未变更,编辑永久丢失。
// ============================================================

describe('dataless→readable 真实 race: 入口 null + read-time 补抓成功（Round 6）', () => {
  it('bug A：入口 dataless + digest 期间编辑 → 下一轮 isFileChanged 仍为 true（不丢编辑）', async () => {
    const rel = 'pages/init-race-edit.md';
    const absPath = writeMd(
      rel,
      '- This original block is long enough to pass the digest quality gate and become its own Logseq node in the initial full scan.',
    );

    // 仅入口 getFileStat 返回 null（stat 时 dataless）；read-time 补抓返回真实 stat。
    nullFirstFileStatOnly = true;

    // digest 期间(appendToStream 在 updateSyncState 之前 await)编辑文件 + 前进 mtime。
    let edited = false;
    vi.mocked(appendToStream).mockImplementation((async () => {
      if (!edited) {
        edited = true;
        fs.writeFileSync(
          absPath,
          '- This block was edited DURING the digest window in the dataless race and must survive into the next sync round.',
          'utf-8',
        );
        const future = new Date(Date.now() + 5000);
        fs.utimesSync(absPath, future, future);
      }
      return 'stream:2026-01-01:abc:1';
    }) as never);

    await runInitialization(db, makeCtx('__default__'), tmpDir);

    const state = getFileState(db, rel);
    expect(state).not.toBeNull();
    // read-time snapshot = 编辑前 mtime/size,与编辑前 hash 同源。磁盘当前是编辑后内容 →
    // mtime/size 已变 → 快速路径不短路 → hash 比对 → 判变更。回归守卫(bug A)。
    expect(isFileChanged(absPath, state)).toBe(true);
  });

  it('bug B：入口 dataless + 无编辑 → state 写入且 isFileChanged 为 false（无孤儿/不重复 digest）', async () => {
    const rel = 'pages/init-race-stable.md';
    const absPath = writeMd(
      rel,
      '- A stable Logseq block in the dataless race that is never edited; the read-time snapshot must match disk so the next round skips it.',
    );

    nullFirstFileStatOnly = true;

    await runInitialization(db, makeCtx('__default__'), tmpDir);

    const state = getFileState(db, rel);
    expect(state).not.toBeNull();
    expect(state!.node_ids.length).toBeGreaterThan(0); // 节点非孤儿
    // read-time snapshot = 真实 mtime/size,与磁盘一致 → 下轮跳过,不重复 digest。回归守卫(bug B)。
    expect(isFileChanged(absPath, state)).toBe(false);
  });
});

describe('来源初始化的中断与断点', () => {
  const sourceId = 'synthetic-init';
  const rel = 'pages/a.md';
  const content = '- Synthetic graph note for the initialization test.';

  function activeIds(): unknown[] {
    return db.prepare("SELECT id FROM nodes WHERE source_tool='logseq' AND is_superseded=0 AND archived=0").pluck().all();
  }

  it.each(['note', 'report'])('在 %s 落库后收到取消，补偿未提交的节点并且不写完成标志', async kind => {
    if (kind === 'note') writeMd(rel, content);
    const digestModule = await import('../../../src/tools/digest.js');
    const abort = new AbortController();
    const spy = vi.spyOn(digestModule, 'digest').mockImplementationOnce(async (repo, input) => {
      const node = repo.nodes.createNode({ content: input.content, source_tool: 'logseq' });
      abort.abort(new Error('fixture cancelled'));
      return { status: 'processed', trace_id: 'fixture', created_nodes: [node] };
    });
    try {
      const ctx = { ...makeCtx(sourceId), signal: abort.signal };
      await expect(runInitialization(db, ctx, tmpDir)).rejects.toThrow('fixture cancelled');
      expect(getFileState(db, rel, sourceId)).toBeNull();
      expect(activeIds()).toEqual([]);
      expect(hasCompletedFullScan(db, sourceId)).toBe(false);
    } finally { spy.mockRestore(); }
  });

  it('正常完成时绑定来源报告，未下载文件回流前不标记全量完成', async () => {
    writeMd('pages/.offline.md.icloud', 'placeholder');
    await runInitialization(db, makeCtx(sourceId), tmpDir);
    const [id] = activeIds();
    expect(id).toBeDefined();
    expect(db.prepare('SELECT value FROM metadata WHERE key=?').pluck().get(
      `logseq_init_report:${sourceId}:${id}`,
    )).toBe(id);
    expect(hasCompletedFullScan(db, sourceId)).toBe(false);
  });

  it('写报告身份失败时取消整次完成提交，已入库文件保留可恢复断点', async () => {
    writeMd(rel, content);
    db.exec(`CREATE TRIGGER fail_report BEFORE INSERT ON metadata
      WHEN NEW.key LIKE 'logseq_init_report:%'
      BEGIN SELECT RAISE(ABORT, 'fixture report'); END`);
    await expect(runInitialization(db, makeCtx(sourceId), tmpDir)).rejects.toThrow('fixture report');
    expect(hasCompletedFullScan(db, sourceId)).toBe(false);
    expect(activeIds()).toEqual(getFileState(db, rel, sourceId)?.node_ids);
    expect(activeIds()).toHaveLength(1);
    db.exec('DROP TRIGGER fail_report');
    writeMd(rel, '- This edit changes a note after its first partial import.');
    await runInitialization(db, makeCtx(sourceId), tmpDir);
    expect(hasCompletedFullScan(db, sourceId)).toBe(true);
    expect(isFileChanged(path.join(tmpDir, rel), getFileState(db, rel, sourceId))).toBe(false);
    expect(activeIds()).toHaveLength(2); // 修订后的一篇文件及本次报告
  });

  it.each(['', 'label:: alpha-property\n- ' + 'A'.repeat(250) + '\n- ' + 'B'.repeat(250)])(
    '同步记录提交失败不留下孤儿，重试只生成一套文件节点', async text => {
      const target = 'pages/fixture-node.md';
      writeMd(target, text);
      db.exec("CREATE TRIGGER fail_file BEFORE INSERT ON logseq_sync BEGIN SELECT RAISE(ABORT, 'fixture file'); END");
      await expect(runInitialization(db, makeCtx(sourceId), tmpDir)).rejects.toThrow(/入库失败/);
      expect(activeIds()).toEqual([]);
      expect(hasCompletedFullScan(db, sourceId)).toBe(false);
      expect(getFileState(db, target, sourceId)).toBeNull();
      expect(db.prepare('SELECT id FROM links WHERE deleted = 0').all()).toHaveLength(0);
      db.exec('DROP TRIGGER fail_file');
      await runInitialization(db, makeCtx(sourceId), tmpDir);
      expect(getFileState(db, target, sourceId)?.node_ids.length).toBeGreaterThan(0);
      expect(hasCompletedFullScan(db, sourceId)).toBe(true);
    },
  );

  it('图谱目录不可读时初始化报错，避免把空结果记成成功', async () => {
    const original = fs.readdirSync.bind(fs);
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((directory: string, opts: {withFileTypes: true}) => {
      if (directory === tmpDir) throw new Error('fixture EIO');
      return original(directory, opts);
    }) as typeof fs.readdirSync);
    try {
      await expect(runInitialization(db, makeCtx(sourceId), tmpDir)).rejects.toThrow(/扫描不完整/);
      expect(hasCompletedFullScan(db, sourceId)).toBe(false);
      expect(activeIds()).toEqual([]);
    } finally { spy.mockRestore(); }
  });

  it('历史版本保存中取消，只退休刚创建的历史节点，不处理后续版本', async () => {
    const history = await vi.importActual<typeof import('../../../src/integrations/logseq/version-files.js')>(
      '../../../src/integrations/logseq/version-files.js',
    );
    const current = seedNode(db, { source_tool: 'logseq' });
    const controller = new AbortController();
    for (const day of ['01', '02']) {
      writeMd(`logseq/version-files/local/pages/Example/2026-01-${day}T10_00_00.000Z.Host.md`, content + day);
    }
    const digestModule = await import('../../../src/tools/digest.js');
    const spy = vi.spyOn(digestModule, 'digest').mockImplementation(async (repo, input) => {
      const node = repo.nodes.createNode({ content: input.content, source_tool: 'logseq' });
      controller.abort(new Error('cancel history'));
      return { status: 'processed', trace_id: 'fixture', created_nodes: [node] };
    });
    try {
      const sources = new Map([['Example', [current.id]]]);
      await expect(history.importVersionHistory(db, tmpDir, sources, controller.signal)).rejects.toThrow('cancel history');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(activeIds()).toEqual([current.id]);
    } finally { spy.mockRestore(); }
  });

  it('向量扩展不可用时仍能完成普通文本导入', async () => {
    db.exec('DROP TABLE nodes_vec');
    writeMd(rel, content);
    const report = await runInitialization(db, makeCtx(sourceId), tmpDir);
    expect(report.nodesCreated).toBe(1);
    expect(getFileState(db, rel, sourceId)?.node_ids).toHaveLength(1);
  });

  function seedEmbeddedNodes() {
    return Array.from({ length: 18 }, (_, index) => {
      const id = seedNode(db, { content: 'Synthetic article ' + index }).id;
      db.prepare('INSERT INTO node_segments VALUES (?, ?, 0)').run(id + '#0', id);
      db.prepare('INSERT INTO nodes_vec (id) VALUES (?)').run(id + '#0');
      return id;
    });
  }

  it('Landing 调整批大小后连续遍历每个节点一次', async () => {
    const vectors = await import('../../../src/db/vectors.js');
    const ids = seedEmbeddedNodes();
    vi.mocked(vectors.hasVectors).mockReturnValue(true);
    vi.mocked(vectors.getVectorForNode).mockClear();
    try {
      await runInitialization(db, makeCtx(sourceId), tmpDir);
      const observed = vi.mocked(vectors.getVectorForNode).mock.calls.map(args => args[1]);
      expect(observed.sort()).toEqual(ids.sort());
    } finally { vi.mocked(vectors.hasVectors).mockReturnValue(false); }
  });

  it('同步批处理之间允许取消请求进入，不再继续写链接或报告', async () => {
    const vectors = await import('../../../src/db/vectors.js');
    const ids = seedEmbeddedNodes();
    const controller = new AbortController();
    const ctx = { ...makeCtx(sourceId), signal: controller.signal };
    ctx.reportPhase = phase => {
      if (phase === 5) setImmediate(() => controller.abort(new Error('cancel batch')));
    };
    vi.mocked(vectors.hasVectors).mockReturnValue(true);
    vi.mocked(vectors.getVectorForNode).mockClear();
    try {
      await expect(runInitialization(db, ctx, tmpDir)).rejects.toThrow('cancel batch');
      expect(vi.mocked(vectors.getVectorForNode).mock.calls.length).toBeLessThan(ids.length);
      expect(hasCompletedFullScan(db, sourceId)).toBe(false);
    } finally { vi.mocked(vectors.hasVectors).mockReturnValue(false); }
  });
});

it('扫描、索引和时间推断共用首次读取，入库仍按最新内容重新取快照', async () => {
  const safe = await import('../../../src/utils/safe-fs.js');
  const rel = 'pages/readable.md';
  const file = writeMd(rel, '- A synthetic first note with enough content for processing.');
  const read = vi.spyOn(safe, 'safeReadTextFileSync');
  const ctx = makeCtx('read-once');
  ctx.reportPhase = phase => {
    if (phase === 2) fs.writeFileSync(file, '- Revised text after classification but before the initial commit.');
  };
  try {
    await runInitialization(db, ctx, tmpDir);
    expect(read.mock.calls.filter(args => args[0] === file)).toHaveLength(2);
    const state = getFileState(db, rel, 'read-once')!;
    expect(state.node_ids).toHaveLength(1);
    expect(isFileChanged(file, state)).toBe(false);
  } finally { read.mockRestore(); }
});
