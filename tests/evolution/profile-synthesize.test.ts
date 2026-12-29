/**
 * 画像凝练（profile-synthesize）测试
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Mocks（必须在 import 之前） ----
vi.mock('../../src/strategy/loader.js', () => {
  let params: Record<string, unknown> = {};
  return {
    getParam: (_strategy: string, param: string, fallback: unknown) =>
      params[param] !== undefined ? params[param] : fallback,
    getPrompt: (_s: string, fallback: string) => fallback,
    getLLMOptions: () => ({ model: 'standard' }),
    renderUserPrompt: (_s: string, vars: Record<string, string>, fallback: string) => {
      // 简单拼接所有 vars 模拟渲染
      return Object.values(vars).filter(Boolean).join('\n\n') || fallback;
    },
    loadStrategies: () => {},
    getStrategy: () => null,
    __setParams: (p: Record<string, unknown>) => { params = p; },
  };
});

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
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
      vector_search: 50, graph_expansion: 20, graph_expansion_links: 10,
      crystal_generation: 100, divergent_scan: 200,
      learning_2_min_nodes: 30, learning_2_min_recall_ops: 10,
    },
    sources: {},
  }),
  getDataDir: () => '/tmp/test-eb',
  isLlmConfigured: () => true,
}));

vi.mock('../../src/db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/connection.js')>();
  return { ...actual, isVecLoaded: () => false };
});

vi.mock('../../src/llm/client.js', () => ({
  callLLM: vi.fn(),
}));

import type Database from 'better-sqlite3';
import { setupTestDb, seedNode, seedLink } from '../helpers/test-db.js';
import { runProfileSynthesize } from '../../src/evolution/profile-synthesize.js';
import { callLLM } from '../../src/llm/client.js';
import { updateNode } from '../../src/db/nodes.js';

let db: Database.Database;

beforeEach(() => {
  db = setupTestDb();
  vi.clearAllMocks();
  vi.mocked(callLLM).mockResolvedValue(JSON.stringify({
    profile_text: '用户是一个开发者，偏好简洁的代码风格。',
    structured: { role: 'developer' },
  }));
});

/** 查当前有效画像节点 */
function getProfileNode(db: Database.Database) {
  return db.prepare(
    "SELECT * FROM nodes WHERE type = 'meta' AND title = 'user-profile' AND is_superseded = 0 ORDER BY created DESC LIMIT 1",
  ).get() as { id: string; content: string; type: string; is_superseded: number } | undefined;
}

describe('profile-synthesize - 触发条件', () => {
  it('首次生成：无历史画像时必须跑', async () => {
    seedNode(db, { type: 'crystal', content: 'user likes simplicity' });

    await runProfileSynthesize(db);

    expect(callLLM).toHaveBeenCalledTimes(1);
    const profile = getProfileNode(db);
    expect(profile).toBeDefined();
    expect(profile!.content).toContain('开发者');
  });

  it('已有画像但未满足触发条件：跳过', async () => {
    // 先创建一个已有的画像节点
    db.prepare(`
      INSERT INTO nodes (id, type, content, title, heat, refinement, connectivity, independence, maturity_score, is_meta, created)
      VALUES ('prof-old', 'meta', '旧画像', 'user-profile', 1.0, 0, 0, 0, 0.2, 1, datetime('now'))
    `).run();

    // 没有新增结晶或 preference
    await runProfileSynthesize(db);

    expect(callLLM).not.toHaveBeenCalled();
  });

  it('新增 ≥3 条结晶：触发更新', async () => {
    // 旧画像
    db.prepare(`
      INSERT INTO nodes (id, type, content, title, heat, refinement, connectivity, independence, maturity_score, is_meta, created)
      VALUES ('prof-old', 'meta', '旧画像', 'user-profile', 1.0, 0, 0, 0, 0.2, 1, datetime('now', '-1 hour'))
    `).run();

    // 3 条新结晶（创建时间晚于旧画像）
    seedNode(db, { type: 'crystal', content: 'crystal 1' });
    seedNode(db, { type: 'crystal', content: 'crystal 2' });
    seedNode(db, { type: 'crystal', content: 'crystal 3' });

    await runProfileSynthesize(db);

    expect(callLLM).toHaveBeenCalledTimes(1);
  });

  it('新增 ≥4 条 preference：触发更新', async () => {
    db.prepare(`
      INSERT INTO nodes (id, type, content, title, heat, refinement, connectivity, independence, maturity_score, is_meta, created)
      VALUES ('prof-old', 'meta', '旧画像', 'user-profile', 1.0, 0, 0, 0, 0.2, 1, datetime('now', '-1 hour'))
    `).run();

    for (let i = 0; i < 4; i++) {
      seedNode(db, { type: 'preference', content: `pref ${i}` });
    }

    await runProfileSynthesize(db);

    expect(callLLM).toHaveBeenCalledTimes(1);
  });

  it('兜底：超过 max_days 强制触发', async () => {
    // 10 天前的画像
    db.prepare(`
      INSERT INTO nodes (id, type, content, title, heat, refinement, connectivity, independence, maturity_score, is_meta, created)
      VALUES ('prof-old', 'meta', '旧画像', 'user-profile', 1.0, 0, 0, 0, 0.2, 1, datetime('now', '-10 days'))
    `).run();

    // 没有新增内容
    await runProfileSynthesize(db);

    expect(callLLM).toHaveBeenCalledTimes(1);
  });
});

describe('profile-synthesize - 存储', () => {
  it('首次生成并发完成时只保留一个有效画像和一条事件', async () => {
    await Promise.all([runProfileSynthesize(db), runProfileSynthesize(db)]);
    expect(callLLM).toHaveBeenCalledTimes(2);
    expect(db.prepare("SELECT id FROM nodes WHERE title='user-profile'").all()).toHaveLength(1);
    expect(db.prepare("SELECT id FROM timeline_events WHERE subtype='profile_synthesize'").all()).toHaveLength(1);
  });

  it.each(['baseline', 'preference', 'crystal', 'tag'])('等待期间输入 %s 被手动修订，放弃旧推断', async (target) => {
    const old = seedNode(db, { type: 'meta', title: 'user-profile', content: '之前的画像' });
    db.prepare("UPDATE nodes SET created=datetime('now','-10 days') WHERE id=?").run(old.id);
    const pref = seedNode(db, { type: 'preference', content: '旧意愿' });
    const crystal = seedNode(db, { type: 'crystal', content: '旧结晶' });
    const tag = seedNode(db, { title: '标签', content: '词条' });
    db.prepare('UPDATE nodes SET is_tag=1 WHERE id=?').run(tag.id);
    vi.mocked(callLLM).mockImplementationOnce(async () => {
      expect(db.inTransaction).toBe(false);
      if (target === 'baseline') updateNode(db, old.id, { content: '手动改写' });
      if (target === 'preference') updateNode(db, pref.id, { archived: 1 });
      if (target === 'crystal') updateNode(db, crystal.id, { content: '修订结晶' });
      if (target === 'tag') updateNode(db, tag.id, { title: '新标签' });
      return '{"profile_text":"过时的结果"}';
    });
    await runProfileSynthesize(db);
    expect(callLLM).toHaveBeenCalledTimes(1);
    expect(getProfileNode(db)?.id).toBe(old.id);
    expect(db.prepare("SELECT id FROM timeline_events WHERE subtype='profile_synthesize'").all()).toEqual([]);
  });

  it('迁移旧画像关联失败时一并撤销新画像', async () => {
    const old = seedNode(db, { type: 'meta', title: 'user-profile', content: '旧画像' });
    db.prepare("UPDATE nodes SET created=datetime('now','-10 days') WHERE id=?").run(old.id);
    db.exec("CREATE TRIGGER fail_link BEFORE INSERT ON links BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    await expect(runProfileSynthesize(db)).rejects.toThrow('fixture');
    expect(db.prepare("SELECT id FROM nodes WHERE title='user-profile'").all()).toEqual([{ id: old.id }]);
  });

  it('按成熟度取预算内的连续前缀，不能跳过超出预算的高分条目再填入低分条目', async () => {
    const contents = ['高分', 'x'.repeat(60000), '低分'];
    contents.forEach((content, i) => {
      const n = seedNode(db, { type: 'crystal', content });
      db.prepare('UPDATE nodes SET maturity_score=? WHERE id=?').run(1 - i / 4, n.id);
    });
    await runProfileSynthesize(db);
    expect(vi.mocked(callLLM).mock.calls[0][0].prompt).toBe('1. 高分');
  });

  it('新画像 supersede 旧画像', async () => {
    // 旧画像
    db.prepare(`
      INSERT INTO nodes (id, type, content, title, heat, refinement, connectivity, independence, maturity_score, is_meta, created)
      VALUES ('prof-old', 'meta', '旧画像', 'user-profile', 1.0, 0, 0, 0, 0.2, 1, datetime('now', '-10 days'))
    `).run();

    await runProfileSynthesize(db);

    // 旧节点被标记为 superseded
    const old = db.prepare("SELECT is_superseded FROM nodes WHERE id = 'prof-old'").get() as { is_superseded: number };
    expect(old.is_superseded).toBe(1);

    // 存在新的活跃画像节点
    const current = getProfileNode(db);
    expect(current).toBeDefined();
    expect(current!.id).not.toBe('prof-old');
  });

  it('content 包含 profile_text 和 structured JSON', async () => {
    seedNode(db, { type: 'crystal', content: 'user likes tdd' });

    await runProfileSynthesize(db);

    const profile = getProfileNode(db);
    expect(profile!.content).toContain('开发者');
    expect(profile!.content).toContain('developer');
    expect(profile!.content).toContain('```json');
  });

  it('旧节点的 updates 链接指向新节点', async () => {
    db.prepare(`
      INSERT INTO nodes (id, type, content, title, heat, refinement, connectivity, independence, maturity_score, is_meta, created)
      VALUES ('prof-old', 'meta', '旧画像', 'user-profile', 1.0, 0, 0, 0, 0.2, 1, datetime('now', '-10 days'))
    `).run();

    await runProfileSynthesize(db);

    const updatesLink = db.prepare(
      "SELECT to_id FROM links WHERE from_id = 'prof-old' AND relation LIKE '%updates%'",
    ).get() as { to_id: string } | undefined;
    expect(updatesLink).toBeDefined();

    const newProfile = getProfileNode(db);
    expect(updatesLink!.to_id).toBe(newProfile!.id);
  });
});

describe('profile-synthesize - preference 去重', () => {
  it('用户明确拒绝的关联不能排除其原始意愿', async () => {
    const crystal = seedNode(db, { type: 'crystal', content: '结晶' });
    const pref = seedNode(db, { type: 'preference', content: '保留意愿' });
    seedLink(db, crystal.id, pref.id, { status: 'rejected_by_user' });
    await runProfileSynthesize(db);
    expect(vi.mocked(callLLM).mock.calls[0][0].prompt).toContain('保留意愿');
  });

  it('与 crystal 有链接的 preference 不出现在 LLM 输入中', async () => {
    const crystal = seedNode(db, { type: 'crystal', content: 'user prefers concise code' });
    const prefLinked = seedNode(db, { type: 'preference', content: 'prefer concise', heat: 0.7 });
    const prefFree = seedNode(db, { type: 'preference', content: 'likes dark theme', heat: 0.7 });

    // 链接 crystal 和 prefLinked
    seedLink(db, crystal.id, prefLinked.id, { relation: [{ type: 'supports', confidence: 0.8 }] });

    await runProfileSynthesize(db);

    // 检查 LLM 调用的 prompt 参数
    const call = vi.mocked(callLLM).mock.calls[0][0] as { prompt: string };
    expect(call.prompt).toContain('likes dark theme'); // 未链接的保留
    expect(call.prompt).not.toContain('prefer concise'); // 已被 crystal 链接的被去重
  });
});

describe('profile-synthesize - 错误处理', () => {
  it('LLM 无响应时不创建节点', async () => {
    vi.mocked(callLLM).mockResolvedValueOnce('');
    seedNode(db, { type: 'crystal', content: 'some crystal' });

    await runProfileSynthesize(db);

    const profile = getProfileNode(db);
    expect(profile).toBeUndefined();
  });

  it('LLM 返回非 JSON 时退化为纯文本画像', async () => {
    vi.mocked(callLLM).mockResolvedValueOnce('这是一段纯文本画像');
    seedNode(db, { type: 'crystal', content: 'some crystal' });

    await runProfileSynthesize(db);

    const profile = getProfileNode(db);
    expect(profile).toBeDefined();
    expect(profile!.content).toContain('纯文本画像');
  });
});

describe('profile-synthesize - F2 解析彻底失败放弃本轮', () => {
  // 不可救:fenced JSON、无 profile_text 键、未转义引号破坏顶层解析 → parseProfileResponse 返回 null
  const UNSALVAGEABLE = `\`\`\`json
{ "wrong_key": "缺 profile_text 未转义 " 破坏", "list": ["x", "y"] }
\`\`\``;

  it('首次生成时解析失败 → 不创建任何画像节点', async () => {
    vi.mocked(callLLM).mockResolvedValueOnce(UNSALVAGEABLE);
    seedNode(db, { type: 'crystal', content: 'some crystal' });

    await runProfileSynthesize(db);

    expect(getProfileNode(db)).toBeUndefined();
  });

  it('已有画像时解析失败 → 旧画像不被 supersede,内容不被脏全文覆盖', async () => {
    db.prepare(`
      INSERT INTO nodes (id, type, content, title, heat, refinement, connectivity, independence, maturity_score, is_meta, created)
      VALUES ('prof-old', 'meta', '健康的旧画像', 'user-profile', 1.0, 0, 0, 0, 0.2, 1, datetime('now', '-10 days'))
    `).run();
    vi.mocked(callLLM).mockResolvedValueOnce(UNSALVAGEABLE);

    await runProfileSynthesize(db);

    const old = db.prepare("SELECT is_superseded, content FROM nodes WHERE id = 'prof-old'")
      .get() as { is_superseded: number; content: string };
    expect(old.is_superseded).toBe(0);            // 仍是当前有效画像
    expect(old.content).toBe('健康的旧画像');      // 未被脏全文污染
    // 没有产生新的画像节点
    const count = db.prepare("SELECT COUNT(*) c FROM nodes WHERE title = 'user-profile'").get() as { c: number };
    expect(count.c).toBe(1);
  });
});

describe('profile-synthesize - F3 污染基线净化', () => {
  // 历史污染节点:content 是原始 fenced JSON(模拟 2026-06 事故的存量数据)
  const POISON_CONTENT = `\`\`\`json
{
  "profile_text": "用户是星海科技的产品负责人，主导 DataPilot 数据分析系统。",
  "structured": { "role": "PM", "skills": ["数据分析", "产品设计"] }
}
\`\`\``;

  it('上一版画像是污染 raw JSON 时,喂回 prompt 的是净化后的干净文本而非 fence 全文', async () => {
    db.prepare(`
      INSERT INTO nodes (id, type, content, title, heat, refinement, connectivity, independence, maturity_score, is_meta, created)
      VALUES ('prof-poison', 'meta', ?, 'user-profile', 1.0, 0, 0, 0, 0.2, 1, datetime('now', '-10 days'))
    `).run(POISON_CONTENT);

    await runProfileSynthesize(db); // 默认 mock 返回健康响应

    const call = vi.mocked(callLLM).mock.calls[0][0] as { prompt: string };
    expect(call.prompt).toContain('星海科技');         // 净化提取出的文本进了 prompt
    expect(call.prompt).not.toContain('```json');       // 原始 fence 没被喂回去
    expect(call.prompt).not.toContain('"profile_text"'); // JSON 结构噪音没被喂回去
  });
});

describe('profile-synthesize - 时间线记录', () => {
  it('生成后记录 timeline 事件', async () => {
    seedNode(db, { type: 'crystal', content: 'crystal' });

    await runProfileSynthesize(db);

    const events = db.prepare(
      "SELECT * FROM timeline_events WHERE subtype = 'profile_synthesize'",
    ).all();
    expect(events.length).toBe(1);
  });
});
