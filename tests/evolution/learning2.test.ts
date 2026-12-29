/**
 * learning2.ts 测试 — Learning II 参数趋势调优引擎
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ---- Mock strategy loader ----
const mockGetStrategy = vi.fn();
vi.mock('../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, _param: string, fallback: any) => fallback,
  getPrompt: () => '',
  loadStrategies: () => {},
  getStrategy: (...args: any[]) => mockGetStrategy(...args),
  getLLMOptions: () => ({ model: 'standard' as const }),
  renderUserPrompt: (_strategy: string, _vars: any, fallback: string) => fallback,
}));

// ---- Mock config ----
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-test-'));
vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    general: { data_dir: tmpDir, user_name: 'test' },
    anthropic: { api_key: '' },
    vertex: { project_id: '', region: 'us-central1' },
    ollama: { url: 'http://localhost:11434' },
    gemini: { api_key: '' },
    llm: { provider: 'anthropic', standard_model: '', heavy_model: '' },
    embedding: { provider: 'vertex', model: 'gemini-embedding-001', dimensions: 3072 },
    search: { alpha: 0.3, beta: 0.5, gamma: 0.1, delta: 0.1 },
    gates: {
      vector_search: 50, graph_expansion: 100, graph_expansion_links: 50,
      crystal_generation: 200, divergent_scan: 500,
      learning_2_min_nodes: 5, learning_2_min_recall_ops: 2, // 降低门槛方便测试
    },
    metabolism: { daily_check_hours: 24, weekly_check_days: 7 },
  }),
  // runLearning2 的 Step 3(趋势调参)有 isLlmConfigured 前置检查,默认放行
  isLlmConfigured: vi.fn(() => true),
}));

// ---- Mock LLM client ----
const mockCallLLM = vi.fn();
vi.mock('../../src/llm/client.js', () => ({
  callLLM: (...args: any[]) => mockCallLLM(...args),
  // learning2.ts catch 块用 `err instanceof LLMServiceError` 区分服务错误与业务错误
  LLMServiceError: class LLMServiceError extends Error {
    constructor(message: string, public readonly statusCode?: number) {
      super(message);
      this.name = 'LLMServiceError';
    }
  },
}));

// ---- Mock maturity ----
vi.mock('../../src/graph/maturity.js', () => ({
  refreshMaturityScore: vi.fn(),
  computeMaturityScore: (h: number, r: number, c: number, i: number) =>
    0.2 * Math.min(h, 1) + 0.3 * r + 0.3 * c + 0.2 * i,
}));

// ---- Mock feedback-signals (avoid DB-heavy signal collection in unit tests) ----
vi.mock('../../src/evolution/feedback-signals.js', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return {
    ...actual,
    collectAllSignals: vi.fn(),
  };
});

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode } from '../helpers/test-db.js';
import { logParamFeedback } from '../../src/db/log.js';
import { canRunLearning2, runLearning2, checkMonitoringWindows, clampParam, PARAM_RANGES } from '../../src/evolution/learning2.js';
import { invalidateGateCache } from '../../src/db/stats.js';
import { isLlmConfigured } from '../../src/config.js';
import { LLMServiceError } from '../../src/llm/client.js';

let db: Database.Database;
let strategiesDir: string;

beforeEach(() => {
  db = setupTestDb();
  invalidateGateCache();
  vi.clearAllMocks();

  // 创建临时策略目录
  strategiesDir = path.join(tmpDir, 'strategies');
  fs.mkdirSync(strategiesDir, { recursive: true });

  // 清理旧文件
  for (const f of fs.readdirSync(strategiesDir)) {
    fs.unlinkSync(path.join(strategiesDir, f));
  }
});

// ── 辅助函数 ──────────────────────────────────────────────────

function seedRecallOps(db: Database.Database, count: number) {
  for (let i = 0; i < count; i++) {
    db.prepare(`INSERT INTO operation_log (operation, created) VALUES ('recall', datetime('now'))`).run();
  }
}

// 与生产命名一致:策略文件是 {name}.system.md(loader 只认这个后缀),
// updateStrategyParam 的回退路径也指向它。
function writeStrategyFile(name: string, content: string) {
  fs.writeFileSync(path.join(strategiesDir, `${name}.system.md`), content);
}

function readStrategyFile(name: string): string {
  return fs.readFileSync(path.join(strategiesDir, `${name}.system.md`), 'utf-8');
}

function insertParamFeedback(db: Database.Database, strategyName: string, signalType: string, value: number, daysAgo: number) {
  const created = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`
    INSERT INTO param_feedback (strategy_name, signal_type, signal_value, created)
    VALUES (?, ?, ?, ?)
  `).run(strategyName, signalType, value, created);
}

function insertParamAdjustment(db: Database.Database, opts: {
  strategy_name: string; param_name: string; signal_type: string;
  old_value: number; new_value: number;
  pre_avg: number; status?: string;
  monitoring_start?: string; monitoring_end?: string;
}) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO param_adjustments (strategy_name, param_name, signal_type, old_value, new_value, reason, status, pre_avg, monitoring_start, monitoring_end, created)
    VALUES (?, ?, ?, ?, ?, 'test', ?, ?, ?, ?, ?)
  `).run(
    opts.strategy_name, opts.param_name, opts.signal_type,
    opts.old_value, opts.new_value,
    opts.status ?? 'active', opts.pre_avg,
    opts.monitoring_start ?? new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
    opts.monitoring_end ?? new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(),
    now,
  );
}

// ── canRunLearning2 ──────────────────────────────────────────

describe('canRunLearning2', () => {
  it('节点和 recall 都不够时返回 false', () => {
    expect(canRunLearning2(db)).toBe(false);
  });

  it('满足门控时返回 true', () => {
    // config mock 中 min_nodes=5, min_recall_ops=2
    for (let i = 0; i < 5; i++) seedNode(db);
    seedRecallOps(db, 2);
    expect(canRunLearning2(db)).toBe(true);
  });
});

// ── checkMonitoringWindows ───────────────────────────────────

describe('checkMonitoringWindows', () => {
  const evolutionLogPath = () => path.join(strategiesDir, 'evolution-log.jsonl');

  it('监控期间用户已修改同一个参数时，不用旧的回滚覆盖新值', () => {
    writeStrategyFile('test-strategy', '| threshold | 0.7 | user edit |');
    insertParamAdjustment(db, {
      strategy_name: 'test-strategy', param_name: 'threshold', signal_type: 'link_survival',
      old_value: 0.5, new_value: 0.55, pre_avg: 0.6,
    });
    for (let i = 0; i < 5; i++) insertParamFeedback(db, 'test-strategy', 'link_survival', -0.5, i + 2);
    expect(checkMonitoringWindows(db, strategiesDir, evolutionLogPath()).rollbacks).toEqual([]);
    expect(readStrategyFile('test-strategy')).toBe('| threshold | 0.7 | user edit |');
    expect(db.prepare('SELECT * FROM strategy_versions').all()).toEqual([]);
  });

  it('回滚兼容旧记录舍入差异，准确恢复用户原先设置的小数位', () => {
    writeStrategyFile('test-strategy', '| threshold | 0.3667 | test |');
    insertParamAdjustment(db, {
      strategy_name: 'test-strategy', param_name: 'threshold', signal_type: 'link_survival',
      old_value: 0.333333, new_value: 0.3666663, pre_avg: 0.6,
    });
    for (let i = 0; i < 5; i++) insertParamFeedback(db, 'test-strategy', 'link_survival', -0.5, i + 2);
    expect(checkMonitoringWindows(db, strategiesDir, evolutionLogPath()).rollbacks).toEqual(['test-strategy.threshold']);
    expect(readStrategyFile('test-strategy')).toBe('| threshold | 0.333333 | test |');
  });

  it('没有到期的调整时返回空', () => {
    const result = checkMonitoringWindows(db, strategiesDir, evolutionLogPath());
    expect(result.rollbacks).toHaveLength(0);
    expect(result.confirmations).toHaveLength(0);
  });

  it('监控期间反馈更差时回滚', () => {
    writeStrategyFile('test-strategy', `# Test\n\n| 参数 | 值 | 说明 |\n|------|-----|------|\n| threshold | 0.55 | test |\n`);

    // 插入一条已到期的调整：0.5 → 0.55
    const monitorStart = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const monitorEnd = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    insertParamAdjustment(db, {
      strategy_name: 'test-strategy', param_name: 'threshold', signal_type: 'link_survival',
      old_value: 0.5, new_value: 0.55, pre_avg: 0.6,
      monitoring_start: monitorStart, monitoring_end: monitorEnd,
    });

    // 在监控窗口内插入差反馈
    for (let i = 0; i < 5; i++) {
      const created = new Date(Date.now() - (7 - i) * 24 * 60 * 60 * 1000).toISOString();
      db.prepare(`INSERT INTO param_feedback (strategy_name, signal_type, signal_value, created) VALUES (?, ?, ?, ?)`)
        .run('test-strategy', 'link_survival', -0.5, created);
    }

    const result = checkMonitoringWindows(db, strategiesDir, evolutionLogPath());
    expect(result.rollbacks).toContain('test-strategy.threshold');

    // 文件应该被回滚到 0.5
    const content = readStrategyFile('test-strategy');
    expect(content).toContain('0.5');

    // DB 状态应更新
    const adj = db.prepare('SELECT status FROM param_adjustments WHERE strategy_name = ?').get('test-strategy') as any;
    expect(adj.status).toBe('rolled_back');
  });

  it('监控期间反馈持平或改善时确认', () => {
    writeStrategyFile('test-strategy', `# Test\n\n| 参数 | 值 | 说明 |\n|------|-----|------|\n| threshold | 0.55 | test |\n`);

    insertParamAdjustment(db, {
      strategy_name: 'test-strategy', param_name: 'threshold', signal_type: 'link_survival',
      old_value: 0.5, new_value: 0.55, pre_avg: 0.3,
    });

    // 在监控窗口内插入好反馈
    for (let i = 0; i < 5; i++) {
      const created = new Date(Date.now() - (7 - i) * 24 * 60 * 60 * 1000).toISOString();
      db.prepare(`INSERT INTO param_feedback (strategy_name, signal_type, signal_value, created) VALUES (?, ?, ?, ?)`)
        .run('test-strategy', 'link_survival', 0.5, created);
    }

    const result = checkMonitoringWindows(db, strategiesDir, evolutionLogPath());
    expect(result.confirmations).toContain('test-strategy.threshold');

    const adj = db.prepare('SELECT status FROM param_adjustments WHERE strategy_name = ?').get('test-strategy') as any;
    expect(adj.status).toBe('confirmed');
  });

  it('只比较同类型信号（不混合）', () => {
    writeStrategyFile('metabolism-params', `# Test\n\n| 参数 | 值 | 说明 |\n|------|-----|------|\n| decay_base | 0.055 | test |\n`);

    insertParamAdjustment(db, {
      strategy_name: 'metabolism-params', param_name: 'decay_base', signal_type: 'node_awakening',
      old_value: 0.05, new_value: 0.055, pre_avg: 0.3,
    });

    // 插入 link_survival 信号（不同类型）= 差反馈
    for (let i = 0; i < 5; i++) {
      const created = new Date(Date.now() - (7 - i) * 24 * 60 * 60 * 1000).toISOString();
      db.prepare(`INSERT INTO param_feedback (strategy_name, signal_type, signal_value, created) VALUES (?, ?, ?, ?)`)
        .run('metabolism-params', 'link_survival', -0.8, created);
    }

    // 插入 node_awakening 信号（同类型）= 好反馈
    for (let i = 0; i < 5; i++) {
      const created = new Date(Date.now() - (7 - i) * 24 * 60 * 60 * 1000).toISOString();
      db.prepare(`INSERT INTO param_feedback (strategy_name, signal_type, signal_value, created) VALUES (?, ?, ?, ?)`)
        .run('metabolism-params', 'node_awakening', 0.5, created);
    }

    const result = checkMonitoringWindows(db, strategiesDir, path.join(strategiesDir, 'evolution-log.jsonl'));
    // 应该用 node_awakening 信号判断（好反馈），所以确认而非回滚
    expect(result.confirmations).toContain('metabolism-params.decay_base');
    expect(result.rollbacks).toHaveLength(0);
  });
});

// ── runLearning2 ─────────────────────────────────────────────

describe('runLearning2', () => {
  it('门控不通过时直接返回', async () => {
    const result = await runLearning2(db);
    expect(result.signals_collected).toBe(false);
    expect(result.adjustments).toHaveLength(0);
  });

  it('门控通过但反馈不够时不调整', async () => {
    for (let i = 0; i < 5; i++) seedNode(db);
    seedRecallOps(db, 2);

    const result = await runLearning2(db);
    expect(result.signals_collected).toBe(true);
    expect(result.adjustments).toHaveLength(0);
  });

  it('趋势下降时调用 LLM 并调整参数', async () => {
    // 满足门控
    for (let i = 0; i < 5; i++) seedNode(db);
    seedRecallOps(db, 2);

    // 写策略文件
    writeStrategyFile('recall-rank', [
      '# Recall Search',
      '',
      '| 参数 | 值 | 说明 |',
      '|------|-----|------|',
      '| alpha | 0.3 | BM25 权重 |',
      '| beta | 0.5 | 向量权重 |',
    ].join('\n'));

    // mock getStrategy 返回策略数据
    mockGetStrategy.mockImplementation((name: string) => {
      if (name === 'recall-rank') {
        return { name, version: 1, status: 'active', systemPrompt: null, params: { alpha: 0.3, beta: 0.5 }, rawContent: '' };
      }
      return null;
    });

    // 插入足够反馈：前半好后半差（趋势下降）
    for (let i = 0; i < 15; i++) {
      insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.6, 25 - i); // 早期：好
    }
    for (let i = 0; i < 15; i++) {
      insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.1, 10 - i); // 近期：差
    }

    // LLM 建议 decrease
    mockCallLLM.mockResolvedValue('{"direction": "decrease", "reason": "recall 命中率下降，降低 BM25 权重试试"}');

    const result = await runLearning2(db);
    expect(result.adjustments.length).toBeGreaterThan(0);
    expect(result.adjustments[0]).toContain('alpha');

    // 文件应该被更新
    const content = readStrategyFile('recall-rank');
    expect(content).not.toContain('| alpha | 0.3 '); // 值应该变了

    // DB 应有调整记录
    const adj = db.prepare('SELECT * FROM param_adjustments WHERE strategy_name = ?').get('recall-rank') as any;
    expect(adj).toBeTruthy();
    expect(adj.status).toBe('active');
    expect(adj.signal_type).toBe('recall_hit');
    expect(adj.old_value).toBe(0.3);
    expect(adj.new_value).toBeCloseTo(0.27, 2); // 0.3 * 0.9 = 0.27

    // LLM 应该被调用
    expect(mockCallLLM).toHaveBeenCalled();
  });

  it('LLM 返回 hold 时不调整', async () => {
    for (let i = 0; i < 5; i++) seedNode(db);
    seedRecallOps(db, 2);

    writeStrategyFile('recall-rank', '# Test\n\n| 参数 | 值 | 说明 |\n|------|-----|------|\n| alpha | 0.3 | test |\n');

    mockGetStrategy.mockImplementation((name: string) => {
      if (name === 'recall-rank') return { name, version: 1, status: 'active', systemPrompt: null, params: { alpha: 0.3 }, rawContent: '' };
      return null;
    });

    for (let i = 0; i < 15; i++) insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.6, 25 - i);
    for (let i = 0; i < 15; i++) insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.1, 10 - i);

    mockCallLLM.mockResolvedValue('{"direction": "hold", "reason": "信号不够明确"}');

    const result = await runLearning2(db);
    expect(result.adjustments).toHaveLength(0);
  });

  it('冷却期内不重复调整同一策略', async () => {
    for (let i = 0; i < 5; i++) seedNode(db);
    seedRecallOps(db, 2);

    writeStrategyFile('recall-rank', '# Test\n\n| 参数 | 值 | 说明 |\n|------|-----|------|\n| alpha | 0.3 | test |\n');
    mockGetStrategy.mockImplementation((name: string) => {
      if (name === 'recall-rank') return { name, version: 1, status: 'active', systemPrompt: null, params: { alpha: 0.3 }, rawContent: '' };
      return null;
    });

    // 插入一条最近的调整（3天前）
    db.prepare(`
      INSERT INTO param_adjustments (strategy_name, param_name, signal_type, old_value, new_value, reason, status, pre_avg, monitoring_start, monitoring_end, created)
      VALUES ('recall-rank', 'alpha', 'recall_hit', 0.3, 0.27, 'test', 'confirmed', 0.5, ?, ?, ?)
    `).run(
      new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
      new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    );

    for (let i = 0; i < 15; i++) insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.6, 25 - i);
    for (let i = 0; i < 15; i++) insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.1, 10 - i);

    mockCallLLM.mockResolvedValue('{"direction": "decrease", "reason": "test"}');

    const result = await runLearning2(db);
    // 冷却期 14 天内，不应调整
    expect(result.adjustments).toHaveLength(0);
    expect(mockCallLLM).not.toHaveBeenCalled();
  });

  // 回归:updateStrategyParam 的回退路径必须是 {name}.system.md。
  // 历史 bug:回退写 {name}.md,但 loader 只认 .system.md 且仓库里根本没有
  // {name}.md → recall-rank / metabolism-params 等只有 .system.md 的策略
  // 每周期白烧一次 LLM 后静默 continue,Learning II 对核心调参目标永久无效。
  it('参数表只在 {name}.system.md 中时调整仍能写入(回退路径)', async () => {
    for (let i = 0; i < 5; i++) seedNode(db);
    seedRecallOps(db, 2);

    // writeStrategyFile 写的就是 .system.md;确认没有 .params.md 干扰
    writeStrategyFile('recall-rank', '# Test\n\n| 参数 | 值 | 说明 |\n|------|-----|------|\n| alpha | 0.3 | test |\n');
    expect(fs.existsSync(path.join(strategiesDir, 'recall-rank.params.md'))).toBe(false);

    mockGetStrategy.mockImplementation((name: string) => {
      if (name === 'recall-rank') return { name, version: 1, status: 'active', systemPrompt: null, params: { alpha: 0.3 }, rawContent: '' };
      return null;
    });

    for (let i = 0; i < 15; i++) insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.6, 25 - i);
    for (let i = 0; i < 15; i++) insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.1, 10 - i);

    mockCallLLM.mockResolvedValue('{"direction": "decrease", "reason": "test"}');

    const result = await runLearning2(db);
    expect(result.adjustments.length).toBeGreaterThan(0);
    expect(readStrategyFile('recall-rank')).toContain('| alpha | 0.27 ');
  });

  it('LLM 服务错误时向上抛(scheduler 需要熔断信号)', async () => {
    for (let i = 0; i < 5; i++) seedNode(db);
    seedRecallOps(db, 2);

    writeStrategyFile('recall-rank', '# Test\n\n| 参数 | 值 | 说明 |\n|------|-----|------|\n| alpha | 0.3 | test |\n');
    mockGetStrategy.mockImplementation((name: string) => {
      if (name === 'recall-rank') return { name, version: 1, status: 'active', systemPrompt: null, params: { alpha: 0.3 }, rawContent: '' };
      return null;
    });

    for (let i = 0; i < 15; i++) insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.6, 25 - i);
    for (let i = 0; i < 15; i++) insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.1, 10 - i);

    mockCallLLM.mockRejectedValue(new LLMServiceError('llm down'));

    await expect(runLearning2(db)).rejects.toThrow('llm down');
  });

  it('LLM 未配置时跳过趋势调参(Step 1/2 照常执行)', async () => {
    vi.mocked(isLlmConfigured).mockReturnValueOnce(false);

    for (let i = 0; i < 5; i++) seedNode(db);
    seedRecallOps(db, 2);

    writeStrategyFile('recall-rank', '# Test\n\n| 参数 | 值 | 说明 |\n|------|-----|------|\n| alpha | 0.3 | test |\n');
    mockGetStrategy.mockImplementation((name: string) => {
      if (name === 'recall-rank') return { name, version: 1, status: 'active', systemPrompt: null, params: { alpha: 0.3 }, rawContent: '' };
      return null;
    });

    for (let i = 0; i < 15; i++) insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.6, 25 - i);
    for (let i = 0; i < 15; i++) insertParamFeedback(db, 'recall-rank', 'recall_hit', 0.1, 10 - i);

    const result = await runLearning2(db);
    expect(result.signals_collected).toBe(true); // Step 1 不受影响
    expect(result.adjustments).toHaveLength(0);
    expect(mockCallLLM).not.toHaveBeenCalled(); // 不白撞 LLM
  });

  it('清理旧 A/B 测试残留', async () => {
    for (let i = 0; i < 5; i++) seedNode(db);
    seedRecallOps(db, 2);

    // 插入旧 metadata
    db.prepare("INSERT INTO metadata (key, value) VALUES ('learning2:variant:test', '{}')").run();

    // 创建旧 variant 文件
    writeStrategyFile('test.variant-abc', '# old variant');
    writeStrategyFile('test.backup-abc', '# old backup');

    await runLearning2(db);

    // 旧 metadata 应被清除
    const oldMeta = db.prepare("SELECT * FROM metadata WHERE key LIKE 'learning2:variant:%'").all();
    expect(oldMeta).toHaveLength(0);

    // 旧文件应被删除
    const files = fs.readdirSync(strategiesDir);
    expect(files.some(f => f.includes('.variant-'))).toBe(false);
    expect(files.some(f => f.includes('.backup-'))).toBe(false);

    // 清理标记应存在
    const cleaned = db.prepare("SELECT * FROM metadata WHERE key = 'learning2_legacy_cleaned'").get();
    expect(cleaned).toBeTruthy();
  });
});

describe('学习调参写回', () => {
  function decliningFeedback(strategy = 'recall-rank', param = 'alpha', value = 0.3, signal = 'recall_hit') {
    for (let i = 0; i < 5; i++) seedNode(db);
    seedRecallOps(db, 2);
    writeStrategyFile(strategy, `| ${param} | ${value} | test |`);
    mockGetStrategy.mockImplementation((name: string) =>
      name === strategy ? { params: { [param]: value } } : null);
    for (let i = 0; i < 10; i++) {
      insertParamFeedback(db, strategy, signal, 0.7, 28 - i);
      insertParamFeedback(db, strategy, signal, 0.1, 10 - i);
    }
    mockCallLLM.mockResolvedValue('{"direction":"decrease"}');
  }

  it('无法识别调参方向时不默认降低参数', async () => {
    decliningFeedback();
    mockCallLLM.mockResolvedValue('{"reason":"unknown"}');
    expect((await runLearning2(db)).adjustments).toEqual([]);
    expect(readStrategyFile('recall-rank')).toContain('| alpha | 0.3 |');
  });

  it('前后半月按 UTC 实际时间划分，SQLite 格式也能落入后半月', async () => {
    const midday = new Date().setUTCHours(12, 0, 0, 0);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(midday);
    try {
      decliningFeedback();
      const late = new Date(midday - 15 * 86400000 + 3600000).toISOString().slice(0, 19).replace('T', ' ');
      db.prepare('UPDATE param_feedback SET created=? WHERE signal_value < 0.2').run(late);
      expect((await runLearning2(db)).adjustments).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('模型返回前用户已修改参数，保留用户设置', async () => {
    decliningFeedback();
    mockCallLLM.mockImplementation(async () => {
      writeStrategyFile('recall-rank', '| alpha | 0.4 | user edit |');
      return '{"direction":"decrease"}';
    });
    await runLearning2(db);
    expect(readStrategyFile('recall-rank')).toBe('| alpha | 0.4 | user edit |');
    expect(db.prepare('SELECT * FROM param_adjustments').all()).toEqual([]);
  });

  it.each([true, false])('按实际修改的文件记录版本，参数位于独立文件=%s', async (split) => {
    decliningFeedback();
    const params = path.join(strategiesDir, 'recall-rank.params.md');
    fs.writeFileSync(params, split ? '| alpha | 0.3 | params |' : '| beta | 0.4 | params |');
    await runLearning2(db);
    const content = split ? fs.readFileSync(params, 'utf8') : readStrategyFile('recall-rank');
    expect(content).toContain('| alpha | 0.27 |');
    expect(db.prepare('SELECT strategy_name,content FROM strategy_versions').all()).toEqual([
      { strategy_name: split ? 'recall-rank.params' : 'recall-rank', content },
    ]);
  });

  it('记录写入失败不应单独改动策略文件', async () => {
    decliningFeedback();
    db.exec("CREATE TRIGGER fail_adjustment BEFORE INSERT ON param_adjustments BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    expect((await runLearning2(db)).adjustments).toEqual([]);
    expect(readStrategyFile('recall-rank')).toBe('| alpha | 0.3 | test |');
    expect(db.prepare('SELECT * FROM strategy_versions').all()).toEqual([]);
  });

  it('批次上限调参后仍然可用于 SQLite LIMIT', async () => {
    decliningFeedback('annotate', 'batch_size', 9, 'correction');
    await runLearning2(db);
    expect(readStrategyFile('annotate')).toContain('| batch_size | 8 |');
    expect(db.prepare("SELECT new_value FROM param_adjustments WHERE strategy_name='annotate'").get()).toEqual({ new_value: 8 });
  });

  it('首次清理保留无关备份与非策略文件', async () => {
    decliningFeedback();
    const files = ['notes.backup-manual.json', 'custom.variant-blue.txt', 'plan.backup-draft.md'];
    for (const file of files) fs.writeFileSync(path.join(strategiesDir, file), 'keep');
    await runLearning2(db);
    expect(fs.readdirSync(strategiesDir)).toEqual(expect.arrayContaining(files));
  });
});

// ── logParamFeedback / getParamFeedback ──────────────────────

describe('logParamFeedback', () => {
  it('正确写入 param_feedback 表', () => {
    logParamFeedback(db, {
      strategy_name: 'test-strategy',
      param_name: 'threshold',
      signal_type: 'link_survival',
      signal_value: 0.5,
      context: '{"test": true}',
    });

    const rows = db.prepare('SELECT * FROM param_feedback').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].strategy_name).toBe('test-strategy');
    expect(rows[0].param_name).toBe('threshold');
    expect(rows[0].signal_type).toBe('link_survival');
    expect(rows[0].signal_value).toBe(0.5);
  });
});


// ── clampParam ────────────────────────────────────────────────

describe('clampParam', () => {
  it('已知阈值 dedup_threshold 被推到 0.4 时钳回 0.85', () => {
    expect(clampParam('dedup_threshold', 0.4)).toBe(0.85);
  });

  it('已知阈值 landing_link_threshold 被推到 1.2 时钳回 0.90', () => {
    expect(clampParam('landing_link_threshold', 1.2)).toBe(0.90);
  });

  it('整数阈值 landing_link_top_k 被推到 0 时钳回 1', () => {
    expect(clampParam('landing_link_top_k', 0)).toBe(1);
  });

  it('整数阈值会先 round 再钳位', () => {
    expect(clampParam('landing_link_top_k', 2.7)).toBe(3);
    expect(clampParam('landing_link_top_k', 100)).toBe(5);
  });

  it('未在 PARAM_RANGES 表中的 key 透传不钳', () => {
    expect(clampParam('custom_unknown_param', 99.0)).toBe(99.0);
    expect(clampParam('custom_unknown_param', -100)).toBe(-100);
  });

  it('合法区间内的值透传不变', () => {
    expect(clampParam('dedup_threshold', 0.92)).toBe(0.92);
    expect(clampParam('decay_base', 0.05)).toBe(0.05);
    expect(clampParam('vector_similarity_threshold', 0.55)).toBe(0.55);
  });

  it('边界值精确包含', () => {
    expect(clampParam('dedup_threshold', 0.85)).toBe(0.85);
    expect(clampParam('dedup_threshold', 0.98)).toBe(0.98);
  });

  it('PARAM_RANGES 表覆盖所有已知业务侧阈值', () => {
    // 防止漏录入新参数。如果新增可调参数,这里要同步更新。
    const knownThresholds = [
      'dedup_threshold', 'landing_link_threshold', 'pending_link_threshold',
      'landing_link_top_k', 'decay_base', 'decay_damping',
      'link_decay_base', 'link_delete_threshold', 'vector_similarity_threshold',
    ];
    for (const key of knownThresholds) {
      expect(PARAM_RANGES[key]).toBeDefined();
    }
  });
});
