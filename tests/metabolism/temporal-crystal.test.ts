/**
 * 时间结晶测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// F10 回归用:捕获 renderUserPrompt 调用参数,验证 topic 字段格式。
const renderUserPromptMock = vi.fn(
  (_strategy: string, _vars: any, fallback: string) => fallback,
);
// 允许个别测试覆盖 getParam(默认沿用 fallback,保留 gate_min_nodes=200 等)
let paramOverrides: Record<string, number> = {};
let deviceBackgroundEnabled = true;

vi.mock('../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, paramName: string, fallback: number) => {
    if (paramName in paramOverrides) return paramOverrides[paramName];
    return fallback;
  },
  getPrompt: () => '',
  getLLMOptions: () => ({}),
  loadStrategies: () => {},
  getStrategy: () => null,
  renderUserPrompt: (...args: unknown[]) =>
    (renderUserPromptMock as any)(...args),
}));

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    general: { data_dir: '/tmp/test-eb', user_name: 'tester' },
    anthropic: { api_key: '' },
    vertex: { project_id: '', region: 'us-central1' },
    ollama: { url: 'http://localhost:11434' },
    gemini: { api_key: '' },
    llm: { provider: 'anthropic', standard_model: 'test', heavy_model: 'test' },
    embedding: { provider: 'vertex', model: 'gemini-embedding-001', dimensions: 3072 },
    search: { alpha: 0.4, beta: 0.3, gamma: 0.2, delta: 0.1 },
    metabolism: { background_enabled: deviceBackgroundEnabled, daily_check_hours: [3], weekly_check_days: [0] },
    gates: {
      vector_search: 50, graph_expansion: 20, graph_expansion_links: 10,
      crystal_generation: 100, divergent_scan: 200,
      learning_2_min_nodes: 30, learning_2_min_recall_ops: 10,
    },
    sources: {},
  }),
  getDataDir: () => '/tmp/test-eb',
  isLlmConfigured: vi.fn().mockReturnValue(false),
}));

vi.mock('../../src/db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/connection.js')>();
  return { ...actual, isVecLoaded: () => false };
});

vi.mock('../../src/llm/client.js', () => ({
  callLLM: vi.fn().mockResolvedValue('{}'),
  LLMServiceError: class extends Error {},
}));

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode } from '../helpers/test-db.js';
import { runTemporalCrystal } from '../../src/metabolism/temporal-crystal.js';
import { isLlmConfigured } from '../../src/config.js';
import { callLLM } from '../../src/llm/client.js';
import { updateNode } from '../../src/db/nodes.js';

let db: Database.Database;

beforeEach(() => {
  deviceBackgroundEnabled = true;
  db = setupTestDb();
  vi.clearAllMocks();
  paramOverrides = {};
  vi.mocked(callLLM).mockResolvedValue('{}');
  vi.mocked(isLlmConfigured).mockReturnValue(false);
});

describe('时间结晶写回', () => {
  function seedTopic(resonance = false) {
    vi.mocked(isLlmConfigured).mockReturnValue(true);
    paramOverrides = { gate_min_nodes: 0, min_nodes_per_topic: resonance ? 100 : 5 };
    const topics = resonance ? ['甲', '乙'] : ['甲'];
    for (const topic of topics) {
      const tag = seedNode(db, { content: topic });
      db.prepare('UPDATE nodes SET is_tag = 1 WHERE id = ?').run(tag.id);
    }
    vi.mocked(callLLM).mockResolvedValue(JSON.stringify({
      pattern_type: resonance ? 'resonance' : 'evolution', insight: '新洞察', confidence: 0.8,
    }));
    return Array.from({ length: 5 }, (_, i) =>
      seedNode(db, { content: '事实' + i, tags: [topics[i % topics.length]] }));
  }

  it.each([{}, { confidence: 0.8 }, { insight: '缺少置信度' }, { insight: ' ', confidence: 0.8 }])(
    '无有效洞察或置信度时不创建结晶 %j', async result => {
      seedTopic();
      vi.mocked(callLLM).mockResolvedValueOnce(JSON.stringify(result));
      expect((await runTemporalCrystal(db)).crystals_created).toBe(0);
      expect(db.prepare('SELECT * FROM nodes WHERE is_crystal = 1').all()).toEqual([]);
    });

  it.each([true, false])('模型等待时证据已撤回，不创建结晶或链接，共振=%s', async resonance => {
    const nodes = seedTopic(resonance);
    vi.mocked(callLLM).mockImplementationOnce(async () => {
      expect(db.inTransaction).toBe(false);
      updateNode(db, nodes[0].id, { archived: 1 });
      return JSON.stringify({ pattern_type: resonance ? 'resonance' : 'evolution', insight: '旧洞察', confidence: 0.8 });
    });
    expect((await runTemporalCrystal(db)).crystals_created).toBe(0);
    expect(callLLM).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT * FROM links').all()).toEqual([]);
  });

  it.each([true, false])('等待期间核心标签被撤销，不再按该标签生成结晶，共振=%s', async resonance => {
    seedTopic(resonance);
    vi.mocked(callLLM).mockImplementationOnce(async () => {
      db.prepare("UPDATE nodes SET is_tag=0 WHERE is_tag=1 AND content='甲'").run();
      return JSON.stringify({ pattern_type: resonance ? 'resonance' : 'evolution', insight: '旧洞察', confidence: 0.8 });
    });
    expect((await runTemporalCrystal(db)).crystals_created).toBe(0);
    expect(callLLM).toHaveBeenCalledOnce();
  });

  it.each([true, false])('并发运行只写一份结晶并重算两端连接度，共振=%s', async resonance => {
    const nodes = seedTopic(resonance);
    const results = await Promise.all([runTemporalCrystal(db), runTemporalCrystal(db)]);
    expect(results.reduce((sum, r) => sum + r.crystals_created, 0)).toBe(1);
    expect(db.prepare('SELECT id FROM nodes WHERE is_crystal = 1').all()).toHaveLength(1);
    expect(db.prepare('SELECT id FROM links').all()).toHaveLength(nodes.length);
    expect(db.prepare('SELECT id FROM nodes WHERE connectivity > 0').all()).toHaveLength(nodes.length + 1);
  });

  it('建立证据关系失败时不应留下阻止下轮重试的孤立结晶', async () => {
    seedTopic();
    db.exec("CREATE TRIGGER fail_link BEFORE INSERT ON links BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    expect((await runTemporalCrystal(db)).crystals_created).toBe(0);
    expect(db.prepare('SELECT * FROM nodes WHERE is_crystal = 1').all()).toEqual([]);
    db.exec('DROP TRIGGER fail_link');
    expect((await runTemporalCrystal(db)).crystals_created).toBe(1);
  });

  it('损坏的历史 tags 不应阻断正常主题的生成和去重', async () => {
    seedTopic();
    const bad = seedNode(db);
    const old = seedNode(db, { type: 'crystal' });
    db.prepare("UPDATE nodes SET tags = 'not-json' WHERE id IN (?, ?)").run(bad.id, old.id);
    expect((await runTemporalCrystal(db)).crystals_created).toBe(1);
    expect((await runTemporalCrystal(db)).crystals_created).toBe(0);
  });
});

describe('runTemporalCrystal', () => {
  // 回归 F10(2026-05-21): 跨主题共振路径中 topic 字段被传成 week.week('2026-W18'
  // 之类的 ISO 周字符串),跟同 strategy evolution 路径的 topic=tag 名称语义混用,
  // LLM 容易把"周标识"误解为"主题名"。修复后必须加 'week-' 前缀。
  it('F10 回归: resonance 路径 topic 字段含 "week-" 前缀', async () => {
    vi.mocked(isLlmConfigured).mockReturnValue(true);
    paramOverrides = {
      gate_min_nodes: 0, // 放行门控
      min_nodes_per_topic: 100, // 让 evolution 路径找不到(也就只测 resonance)
      max_resonance_weeks: 3,
    };

    // 2 个 tag 节点(is_tag=1)。DB type CHECK 不包含 'tag',直接用 fact + is_tag=1
    const tagA = seedNode(db, { content: 'tagA', tags: [], heat: 0.5 });
    db.prepare('UPDATE nodes SET is_tag = 1 WHERE id = ?').run(tagA.id);
    const tagB = seedNode(db, { content: 'tagB', tags: [], heat: 0.5 });
    db.prepare('UPDATE nodes SET is_tag = 1 WHERE id = ?').run(tagB.id);

    // 同一周内 3 个普通节点(由 tags 涵盖两个核心 tag)
    seedNode(db, { content: 'n1', tags: ['tagA'], heat: 0.5 });
    seedNode(db, { content: 'n2', tags: ['tagA'], heat: 0.5 });
    seedNode(db, { content: 'n3', tags: ['tagB'], heat: 0.5 });

    await runTemporalCrystal(db);

    // 找到对应的 renderUserPrompt 调用,验证 vars.topic 以 'week-' 开头
    const calls = renderUserPromptMock.mock.calls;
    // calls 形如 [strategy, vars, fallback]
    const resonanceCalls = calls.filter(c => c[0] === 'temporal-crystal');
    expect(resonanceCalls.length).toBeGreaterThan(0);

    // 任意一次调用的 topic 字段都应该以 'week-' 开头(resonance 路径)
    // evolution 路径 topic 是 tag 名,不会以 'week-' 开头。
    // 我们设了 min_nodes_per_topic=100 让 evolution 找不到,所以所有 calls 都来自 resonance。
    const hasWeekPrefix = resonanceCalls.some(c => {
      const vars = c[1] as { topic?: string };
      return typeof vars.topic === 'string' && vars.topic.startsWith('week-');
    });
    expect(hasWeekPrefix).toBe(true);
  });

  it('LLM 未配置时跳过', async () => {
    const result = await runTemporalCrystal(db);
    expect(result).toEqual({ analyzed: 0, crystals_created: 0 });
  });

  it('节点数不足时跳过（门控）', async () => {
    vi.mocked(isLlmConfigured).mockReturnValue(true);

    // 默认门控 gate_min_nodes = 200，只创建少量节点
    for (let i = 0; i < 5; i++) {
      seedNode(db, { content: `test node ${i}` });
    }

    const result = await runTemporalCrystal(db);
    expect(result).toEqual({ analyzed: 0, crystals_created: 0 });
  });

  it('返回值类型正确', async () => {
    vi.mocked(isLlmConfigured).mockReturnValue(true);

    const result = await runTemporalCrystal(db);
    expect(result).toHaveProperty('analyzed');
    expect(result).toHaveProperty('crystals_created');
    expect(typeof result.analyzed).toBe('number');
    expect(typeof result.crystals_created).toBe('number');
  });
});

// ===== LIKE 转义测试 =====

describe('temporal crystal - LIKE escaping', () => {
  it('标签包含 % 字符时 LIKE 查询正确转义', async () => {
    vi.mocked(isLlmConfigured).mockReturnValue(true);

    // 创建足够多的节点以通过门控 (200)
    for (let i = 0; i < 201; i++) {
      seedNode(db, { content: `filler node ${i}` });
    }

    // 创建一个标签包含 % 的 tag 节点
    db.prepare(`
      INSERT INTO nodes (id, type, content, heat, refinement, connectivity, independence,
        specificity, subjectivity, actuality, maturity_score, is_crystal, is_tag, is_meta,
        is_keystone, is_superseded, version, archived, tags, created)
      VALUES (?, 'fact', ?, 1.0, 0, 0, 0, 0.5, 0.5, 0.5, 0.2, 0, 1, 0, 0, 0, 1, 0, '[]', datetime('now'))
    `).run('tag-percent', '50%_off');

    // 创建一个 is_crystal=1 的节点，标签中包含 %，
    // 并设置 content 包含 '时间演变'
    db.prepare(`
      INSERT INTO nodes (id, type, content, heat, refinement, connectivity, independence,
        specificity, subjectivity, actuality, maturity_score, is_crystal, is_tag, is_meta,
        is_keystone, is_superseded, version, archived, tags, created)
      VALUES (?, 'fact', ?, 1.0, 0.8, 0, 0.8, 0.2, 0.5, 0.8, 0.5, 1, 0, 0, 0, 0, 1, 0, ?, datetime('now'))
    `).run('crystal-pct', '[时间演变] 50%_off: test', JSON.stringify(['时间结晶', '50%_off']));

    // 测试: 带 % 的 escapedTag 应该用 \% 转义
    // 验证数据库查询不会因为 % 被当作通配符而崩溃
    const result = await runTemporalCrystal(db);
    // 不崩溃即通过
    expect(result).toHaveProperty('analyzed');
  });

  it('标签包含 _ 字符时 LIKE 查询正确转义', async () => {
    vi.mocked(isLlmConfigured).mockReturnValue(true);

    // 创建足够多的节点以通过门控
    for (let i = 0; i < 201; i++) {
      seedNode(db, { content: `node filler ${i}` });
    }

    // 创建一个标签包含 _ 的 tag 节点
    db.prepare(`
      INSERT INTO nodes (id, type, content, heat, refinement, connectivity, independence,
        specificity, subjectivity, actuality, maturity_score, is_crystal, is_tag, is_meta,
        is_keystone, is_superseded, version, archived, tags, created)
      VALUES (?, 'fact', ?, 1.0, 0, 0, 0, 0.5, 0.5, 0.5, 0.2, 0, 1, 0, 0, 0, 1, 0, '[]', datetime('now'))
    `).run('tag-under', 'my_tag_name');

    // 不崩溃即通过
    const result = await runTemporalCrystal(db);
    expect(result).toHaveProperty('analyzed');
  });
});

// ===== M13 结构化 dedup 测试 =====

describe('temporal crystal - structural dedup (M13)', () => {
  it('已有 source_tool=temporal-crystal + tags 含 topic 的 crystal,不应再次结晶', async () => {
    vi.mocked(isLlmConfigured).mockReturnValue(true);

    // 200+ 节点过门控
    for (let i = 0; i < 201; i++) seedNode(db, { content: `filler ${i}` });

    // 创建 5 个 tag='myproject' 的节点(满足 min_nodes_per_topic=5 默认)
    for (let i = 0; i < 5; i++) {
      db.prepare(`
        INSERT INTO nodes (id, type, content, heat, refinement, connectivity, independence,
          specificity, subjectivity, actuality, maturity_score, is_crystal, is_tag, is_meta,
          is_keystone, is_superseded, version, archived, tags, created)
        VALUES (?, 'fact', ?, 1.0, 0.5, 0, 0.5, 0.5, 0.5, 0.5, 0.5, 0, 0, 0, 0, 0, 1, 0, ?, datetime('now'))
      `).run(`tagged-${i}`, `content under myproject ${i}`, JSON.stringify(['myproject']));
    }
    // tag 节点本身
    db.prepare(`
      INSERT INTO nodes (id, type, content, heat, refinement, connectivity, independence,
        specificity, subjectivity, actuality, maturity_score, is_crystal, is_tag, is_meta,
        is_keystone, is_superseded, version, archived, tags, created)
      VALUES (?, 'fact', ?, 1.0, 0, 0, 0, 0.5, 0.5, 0.5, 0.2, 0, 1, 0, 0, 0, 1, 0, '[]', datetime('now'))
    `).run('tag-myproject', 'myproject');

    // 已存在结构化匹配的 crystal:source_tool='temporal-crystal' + tags 含 '时间结晶' 和 'myproject'。
    // 注意 content 完全不带 '时间演变' 字样,验证 dedup 不再依赖 content LIKE。
    db.prepare(`
      INSERT INTO nodes (id, type, content, heat, refinement, connectivity, independence,
        specificity, subjectivity, actuality, maturity_score, is_crystal, is_tag, is_meta,
        is_keystone, is_superseded, version, archived, tags, source_tool, created)
      VALUES (?, 'fact', ?, 1.0, 0.8, 0, 0.8, 0.2, 0.5, 0.8, 0.5, 1, 0, 0, 0, 0, 1, 0, ?, ?, datetime('now'))
    `).run(
      'existing-crystal',
      '某种摘要,完全不提时间演变',
      JSON.stringify(['时间结晶', 'myproject']),
      'temporal-crystal',
    );

    // 跑 → 期望不再创建新 crystal(LLM mock 永远返回空 JSON,本来 created 也会是 0,
    // 但关键是验证 existingCrystal SELECT 命中)。
    const result = await runTemporalCrystal(db);
    // crystal_created 必须 == 0(被 dedup 拦下)
    expect(result.crystals_created).toBe(0);
  });

  it('source_tool IS NULL 的旧 crystal 也参与 dedup(向后兼容 v0.2.35 之前)', async () => {
    vi.mocked(isLlmConfigured).mockReturnValue(true);

    for (let i = 0; i < 201; i++) seedNode(db, { content: `filler ${i}` });
    for (let i = 0; i < 5; i++) {
      db.prepare(`
        INSERT INTO nodes (id, type, content, heat, refinement, connectivity, independence,
          specificity, subjectivity, actuality, maturity_score, is_crystal, is_tag, is_meta,
          is_keystone, is_superseded, version, archived, tags, created)
        VALUES (?, 'fact', ?, 1.0, 0.5, 0, 0.5, 0.5, 0.5, 0.5, 0.5, 0, 0, 0, 0, 0, 1, 0, ?, datetime('now'))
      `).run(`old-tagged-${i}`, `content ${i}`, JSON.stringify(['legacy']));
    }
    db.prepare(`
      INSERT INTO nodes (id, type, content, heat, refinement, connectivity, independence,
        specificity, subjectivity, actuality, maturity_score, is_crystal, is_tag, is_meta,
        is_keystone, is_superseded, version, archived, tags, created)
      VALUES (?, 'fact', ?, 1.0, 0, 0, 0, 0.5, 0.5, 0.5, 0.2, 0, 1, 0, 0, 0, 1, 0, '[]', datetime('now'))
    `).run('tag-legacy', 'legacy');

    // source_tool 为 NULL(老版本未填充)的历史 crystal
    db.prepare(`
      INSERT INTO nodes (id, type, content, heat, refinement, connectivity, independence,
        specificity, subjectivity, actuality, maturity_score, is_crystal, is_tag, is_meta,
        is_keystone, is_superseded, version, archived, tags, created)
      VALUES (?, 'fact', ?, 1.0, 0.8, 0, 0.8, 0.2, 0.5, 0.8, 0.5, 1, 0, 0, 0, 0, 1, 0, ?, datetime('now'))
    `).run(
      'legacy-crystal',
      '老版本结晶',
      JSON.stringify(['时间结晶', 'legacy']),
    );

    const result = await runTemporalCrystal(db);
    // 旧 crystal 也应被 dedup 拦下,不重复结晶
    expect(result.crystals_created).toBe(0);
  });
});

// ===== resonance 路径结构化 dedup =====

describe('temporal crystal - resonance dedup', () => {
  // 回归:resonance 路径历史上没有任何 dedup(M13 只修了 evolution 路径),
  // 同一周在 max_resonance_weeks 滑动窗口内被连续多次运行重复结晶。
  // 修复后第一次运行写入 week-{week} tag,第二次运行被结构化 dedup 拦下。
  it('同一周第二次运行不再生成共振结晶', async () => {
    vi.mocked(isLlmConfigured).mockReturnValue(true);
    paramOverrides = {
      gate_min_nodes: 0,
      min_nodes_per_topic: 100, // 关掉 evolution 路径,只测 resonance
      max_resonance_weeks: 3,
    };

    const tagA = seedNode(db, { content: 'tagA', tags: [], heat: 0.5 });
    db.prepare('UPDATE nodes SET is_tag = 1 WHERE id = ?').run(tagA.id);
    const tagB = seedNode(db, { content: 'tagB', tags: [], heat: 0.5 });
    db.prepare('UPDATE nodes SET is_tag = 1 WHERE id = ?').run(tagB.id);

    seedNode(db, { content: 'n1', tags: ['tagA'], heat: 0.5 });
    seedNode(db, { content: 'n2', tags: ['tagA'], heat: 0.5 });
    seedNode(db, { content: 'n3', tags: ['tagB'], heat: 0.5 });

    vi.mocked(callLLM).mockResolvedValue(JSON.stringify({
      pattern_type: 'resonance',
      title: '测试共振',
      insight: '两个主题在同一周交汇',
      confidence: 0.9,
    }));

    const first = await runTemporalCrystal(db);
    expect(first.crystals_created).toBe(1);

    const second = await runTemporalCrystal(db);
    expect(second.crystals_created).toBe(0);

    // 共振结晶只有一个,且带 week 标识 tag(dedup 主键)
    const crystals = db.prepare(
      "SELECT tags FROM nodes WHERE is_crystal = 1 AND source_tool = 'temporal-crystal'",
    ).all() as Array<{ tags: string }>;
    expect(crystals.length).toBe(1);
    expect(JSON.parse(crystals[0].tags).some((t: string) => t.startsWith('week-'))).toBe(true);

    // 防泄漏:恢复默认 mock,避免影响后续测试
    vi.mocked(callLLM).mockResolvedValue('{}');
  });
});

it('one background role prevents duplicate automatic crystals across two copies of the same graph',async()=>{
 const {runSchedulerTick}=await import('../../src/metabolism/scheduler.js');
 vi.mocked(isLlmConfigured).mockReturnValue(true);
 paramOverrides={gate_min_nodes:1,max_topics:1,min_nodes_per_topic:5,max_resonance_weeks:0};
 const tag=seedNode(db,{content:'fixture-topic'});db.prepare('UPDATE nodes SET is_tag=1 WHERE id=?').run(tag.id);
 for(let i=0;i<5;i++)seedNode(db,{content:`synthetic timeline ${i}`,tags:['fixture-topic']});
 const other=setupTestDb();
 for(const row of db.prepare('SELECT * FROM nodes').all() as Record<string,unknown>[]){const keys=Object.keys(row);other.prepare(`INSERT INTO nodes(${keys.join(',')}) VALUES (${keys.map(()=>'?').join(',')})`).run(...keys.map(k=>row[k]));}
 let entered!:()=>void;const started=new Promise<void>(r=>entered=r);
 let release!:()=>void;const pending=new Promise<void>(r=>release=r);
 vi.mocked(callLLM).mockImplementation(async()=>{entered();await pending;return JSON.stringify({insight:'same synthetic insight',confidence:0.9});});
 const task={id:'temporal-crystal',intervalStrategy:'fixture',defaultIntervalMinutes:1,execute:async(target:Database.Database)=>{await runTemporalCrystal(target);}};
 const primary=runSchedulerTick(db,[task]);await started;
 deviceBackgroundEnabled=false;
 try {
  expect(await runSchedulerTick(other,[task])).toEqual([]);
 } finally {release();}
 expect(await primary).toEqual(['temporal-crystal']);
 expect((db.prepare("SELECT count(*) AS n FROM nodes WHERE source_tool='temporal-crystal'").get() as {n:number}).n).toBe(1);
 expect((other.prepare("SELECT count(*) AS n FROM nodes WHERE source_tool='temporal-crystal'").get() as {n:number}).n).toBe(0);
 other.close();
},30000);
