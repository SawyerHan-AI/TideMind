/**
 * 画像凝练（profile-synthesize）
 *
 * 定期从 crystals、preferences、tags 中综合生成用户画像。
 * 画像增量演进——每次在上一版基础上增补修改。
 * 归类：思考涌现
 */

import type Database from 'better-sqlite3';
import { createNode, getNodesByIds, isCurrentModelInput } from '../db/nodes.js';
import type { BrainNode } from '../types.js';
import { daysAgo } from '../utils/time.js';
import { createLogger } from '../utils/logger.js';
import { callLLM } from '../llm/client.js';
import { isLlmConfigured } from '../config.js';
import { getParam, getPrompt, getLLMOptions, renderUserPrompt } from '../strategy/loader.js';
import { logTimelineEvent } from '../db/log.js';
import { supersedeNodeWithLinks } from '../db/node-lifecycle.js';
import { parseProfileResponse, sanitizeProfileContent } from './profile-parse.js';

const log = createLogger('profile-synthesize');

const STRATEGY_NAME = 'profile-synthesize';

type ProfileInput = Pick<BrainNode, 'id' | 'content' | 'title'>;

const FALLBACK_SYSTEM = `你是一个用户画像综合器。从结晶洞察、用户偏好和知识标签中，综合生成一段全面的用户画像。

根据输入的记忆材料，生成或更新用户画像。画像应该增量演进、全面但不冗余、有依据、自然流畅。

输出 JSON:
{
  "profile_text": "自然语言画像描述",
  "structured": {}
}

只输出 JSON，不要其他内容。`;

/** 查找当前有效的画像节点 */
function findCurrentProfile(db: Database.Database): BrainNode | null {
  const row = db.prepare(
    `SELECT * FROM nodes
     WHERE type = 'meta' AND title = 'user-profile' AND is_superseded = 0 AND archived = 0
     ORDER BY julianday(created) DESC, rowid DESC LIMIT 1`,
  ).get() as BrainNode | undefined;
  return row ?? null;
}

/** 统计自指定时间以来新增的特定类型/角色节点数 */
function countNewNodesSince(
  db: Database.Database,
  since: string,
  filter: { type?: string; is_crystal?: number },
): number {
  const conditions = ['julianday(created) > julianday(?)', 'is_superseded = 0', 'archived = 0'];
  const params: unknown[] = [since];

  if (filter.type) {
    conditions.push('type = ?');
    params.push(filter.type);
  }
  if (filter.is_crystal !== undefined) {
    conditions.push('is_crystal = ?');
    params.push(filter.is_crystal);
  }

  const row = db.prepare(
    `SELECT COUNT(*) as cnt FROM nodes WHERE ${conditions.join(' AND ')}`,
  ).get(...params) as { cnt: number };
  return row.cnt;
}

/** 检查是否应该触发画像生成 */
function shouldRun(db: Database.Database, current: BrainNode | null): boolean {
  // 从未生成过画像——必须跑
  if (!current) return true;

  const since = current.created;
  const triggerCrystals = getParam(STRATEGY_NAME, 'trigger_min_new_crystals', 3);
  const triggerPrefs = getParam(STRATEGY_NAME, 'trigger_min_new_preferences', 4);
  const triggerMaxDays = getParam(STRATEGY_NAME, 'trigger_max_days', 7);

  // 新增结晶达到阈值
  const newCrystals = countNewNodesSince(db, since, { is_crystal: 1 });
  if (newCrystals >= triggerCrystals) {
    log.info(`触发：新增 ${newCrystals} 条结晶 >= ${triggerCrystals}`);
    return true;
  }

  // 新增意愿达到阈值
  const newPrefs = countNewNodesSince(db, since, { type: 'preference' });
  if (newPrefs >= triggerPrefs) {
    log.info(`触发：新增 ${newPrefs} 条意愿 >= ${triggerPrefs}`);
    return true;
  }

  // 兜底：超过最大天数
  const daysSince = daysAgo(since);
  if (daysSince >= triggerMaxDays) {
    log.info(`触发：距上次生成已 ${daysSince.toFixed(1)} 天 >= ${triggerMaxDays}`);
    return true;
  }

  log.info(`跳过：新结晶 ${newCrystals}/${triggerCrystals}，新意愿 ${newPrefs}/${triggerPrefs}，天数 ${daysSince.toFixed(1)}/${triggerMaxDays}`);
  return false;
}

/** 获取与 crystal 有链接的 preference 节点 ID 集合（用于去重） */
function getPreferencesLinkedToCrystals(db: Database.Database): Set<string> {
  const rows = db.prepare(`
    SELECT DISTINCT n.id
    FROM nodes n
    JOIN links l ON (l.from_id = n.id OR l.to_id = n.id) AND l.deleted = 0 AND l.status != 'rejected_by_user'
    JOIN nodes c ON c.id = CASE WHEN l.from_id = n.id THEN l.to_id ELSE l.from_id END
    WHERE n.type = 'preference' AND n.is_superseded = 0 AND n.archived = 0
      AND c.is_crystal = 1 AND c.is_superseded = 0 AND c.archived = 0 AND c.heat > 0.01
  `).all() as Array<{ id: string }>;
  return new Set(rows.map(r => r.id));
}

/** 粗略估算文本 token 数（中文约 1.5 字/token，英文约 4 字符/token） */
function estimateTokens(text: string): number {
  // 简单启发：中文字符按 1.5 字/token，ASCII 按 4 字符/token
  let cjk = 0;
  let ascii = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) > 0x2e80) cjk++;
    else ascii++;
  }
  return Math.ceil(cjk / 1.5 + ascii / 4);
}

/** 渲染 profile_fields 为人类可读列表 */
function renderProfileFields(fieldsJson: string): string {
  try {
    const fields = JSON.parse(fieldsJson) as Array<{ name: string; description: string }>;
    if (!Array.isArray(fields) || fields.length === 0) return '';
    return fields.map(f => `- **${f.name}**: ${f.description}`).join('\n');
  } catch {
    return '';
  }
}

// parseProfileResponse / sanitizeProfileContent 已迁出到 ./profile-parse.ts
// （读取侧 prepare.ts 与云端经 @core 复用同一份提取逻辑，避免本地/云端解析漂移）。

export async function runProfileSynthesize(db: Database.Database): Promise<void> {
  if (!isLlmConfigured()) {
    log.debug('LLM 未配置，跳过');
    return;
  }
  const currentProfile = findCurrentProfile(db);
  if (!shouldRun(db, currentProfile)) return;

  const inputMaxTokens = getParam(STRATEGY_NAME, 'input_max_tokens', 15000);

  // 1. 上一版画像
  //    F3 基线净化:若上一版节点是历史污染的 raw JSON,直接喂回 prompt 会诱导 LLM
  //    继续输出脏格式(自我延续,见 design §2.3)。先 sanitize——可提取则用干净文本做基线,
  //    不可提取则视为无上一版(不喂脏样本)。supersede 目标仍用 currentProfile.id,不受影响。
  const previousProfileText = currentProfile
    ? sanitizeProfileContent(currentProfile.content)?.profileText ?? null
    : null;
  const previousProfileSection = previousProfileText
    ? `## 上一版画像（请在此基础上增量更新）\n\n${previousProfileText}\n\n---`
    : '';

  // 2. Crystal 节点
  const crystals = db.prepare(`
    SELECT id, content, title FROM nodes
    WHERE is_crystal = 1 AND is_superseded = 0 AND archived = 0 AND heat > 0.01
    ORDER BY maturity_score DESC
  `);

  // 3. Preference 节点（去重）
  const linkedPrefIds = getPreferencesLinkedToCrystals(db);
  const allPreferences = db.prepare(`
    SELECT id, content, title FROM nodes
    WHERE type = 'preference' AND is_superseded = 0 AND archived = 0 AND heat > 0.01
    ORDER BY maturity_score DESC
  `).all() as ProfileInput[];
  const preferences = allPreferences.filter(p => !linkedPrefIds.has(p.id));

  // 4. 核心 Tags
  const tags = db.prepare(`
    SELECT n.id, COALESCE(n.title, n.content) AS title, COUNT(l.id) as link_count FROM nodes n
    LEFT JOIN links l ON (l.from_id = n.id OR l.to_id = n.id) AND l.deleted = 0 AND l.status != 'rejected_by_user'
    WHERE n.is_tag = 1 AND n.is_superseded = 0 AND n.archived = 0 AND n.heat > 0.01
    GROUP BY n.id
    ORDER BY link_count DESC
    LIMIT 30
  `).all() as Array<{ id: string; title: string; link_count: number }>;

  // 5. 只取预算内按成熟度降序的连续前缀。与逐个从尾部截断等价，
  // 无需每删一条就重新扫描所有结晶文本。
  const baseTokens = estimateTokens(previousProfileSection)
    + estimateTokens(preferences.map(p => p.content).join('\n'))
    + estimateTokens(tags.map(t => t.title).join(', '))
    + 500; // system prompt + fields 等固定开销

  const selected: ProfileInput[] = [];
  const crystalTexts: string[] = [];
  let tokens = baseTokens;
  for (const c of crystals.iterate() as Iterable<ProfileInput>) {
    const text = c.title ? `**${c.title}**\n${c.content}` : c.content;
    tokens += estimateTokens(text);
    if (tokens > inputMaxTokens) break;
    selected.push(c);
    crystalTexts.push(text);
  }

  const crystalsText = crystalTexts.length > 0
    ? crystalTexts.map((t, i) => `${i + 1}. ${t}`).join('\n\n')
    : '（暂无结晶）';

  const preferencesSection = preferences.length > 0
    ? `## 用户意愿\n\n${preferences.map(p => `- ${p.content}`).join('\n')}`
    : '';

  const tagsText = tags.map(t => `${t.title}（${t.link_count} 条关联）`).join('、');

  // 6. Profile fields
  const profileFieldsJson = getParam(STRATEGY_NAME, 'profile_fields', '[]') as string;
  const fieldsRendered = renderProfileFields(profileFieldsJson);
  const profileFieldsSection = fieldsRendered
    ? `## 结构化字段要求\n\n以下字段如果能从上述材料中推断出来，请填写到 structured 对象中。推断不出来的字段直接省略。你也可以在这些字段之外自由添加你认为有价值的字段。\n\n${fieldsRendered}`
    : '';

  // 7. 渲染 user prompt
  const variables: Record<string, string> = {
    previous_profile_section: previousProfileSection,
    crystals: crystalsText,
    preferences_section: preferencesSection,
    tags: tagsText,
    profile_fields_section: profileFieldsSection,
  };

  const fallbackUserPrompt = [previousProfileSection, `## 结晶洞察\n\n${crystalsText}`, preferencesSection, `## 核心标签\n\n${tagsText}`, profileFieldsSection]
    .filter(Boolean).join('\n\n');

  log.info(`输入：${crystalTexts.length} 条结晶, ${preferences.length} 条意愿, ${tags.length} 个标签`);

  // 8. 调用 LLM
  const response = await callLLM({
    prompt: renderUserPrompt(STRATEGY_NAME, variables, fallbackUserPrompt),
    system: getPrompt(STRATEGY_NAME, FALLBACK_SYSTEM),
    ...getLLMOptions(STRATEGY_NAME),
    maxTokens: 10000,
    operationName: STRATEGY_NAME,
  });

  if (!response) {
    log.warn('LLM 无响应');
    return;
  }

  // 9. 解析输出
  //    F2:解析彻底失败(慢路径也救不回、结果仍是 raw JSON blob)→ 放弃本轮,
  //    保留上一版画像。绝不把脏全文存库(那正是 2026-06 事故的危害形态,且会
  //    作为基线喂回下一轮自我延续)。错误的画像比过时的画像危害大。
  const parsed = parseProfileResponse(response);
  if (!parsed) {
    log.warn('画像解析彻底失败,放弃本轮更新,保留上一版画像');
    return;
  }
  const { profileText, structured } = parsed;

  // 10. 组装存储内容（profile_text + structured 合并存入 content）
  const contentParts = [profileText];
  if (Object.keys(structured).length > 0) {
    contentParts.push('\n\n---\n\n```json\n' + JSON.stringify(structured, null, 2) + '\n```');
  }
  const finalContent = contentParts.join('');

  // 等待模型时，另一轮可能已生成画像，或输入已被用户修改、撤回。
  // 只核对实际送入模型的内容。热度和连接数的正常变动不应废弃本次结果。
  db.transaction(() => {
    const latest = findCurrentProfile(db);
    if (latest?.id !== currentProfile?.id || (currentProfile && !isCurrentModelInput(db, currentProfile))) return;
    const inputs = getNodesByIds(db, [...selected, ...preferences, ...tags].map(n => n.id));
    for (const original of selected) {
      const n = inputs.get(original.id);
      if (!n?.is_crystal || n.archived || n.is_superseded || n.content !== original.content || n.title !== original.title) return;
    }
    for (const original of preferences) {
      const n = inputs.get(original.id);
      if (n?.type !== 'preference' || n.archived || n.is_superseded || n.content !== original.content) return;
    }
    for (const original of tags) {
      const n = inputs.get(original.id);
      if (!n?.is_tag || n.archived || n.is_superseded || (n.title ?? n.content) !== original.title) return;
    }

    // 11. 创建新节点并 supersede 旧节点
    const newNode = createNode(db, {
      type: 'meta',
      content: finalContent,
      title: 'user-profile',
      is_meta: 1,
      source_tool: 'profile-synthesize',
      tags: ['user-profile'],
      heat: 1.0,
      refinement: 0.8,
      independence: 1.0,
    });

    if (currentProfile) {
      supersedeNodeWithLinks(db, currentProfile.id, newNode.id);
      log.info(`画像更新：${currentProfile.id} → ${newNode.id}`);
    } else {
      log.info(`首次画像生成：${newNode.id}`);
    }

    // 12. 记录时间线事件
    logTimelineEvent(db, {
      type: 'think_emerge',
      subtype: 'profile_synthesize',
      title: JSON.stringify({ key: 'profile_synthesized', params: { crystals: crystalTexts.length, preferences: preferences.length } }),
      detail: { node_id: newNode.id, is_update: !!currentProfile },
      node_ids: [newNode.id],
      important: 1,
    });
  }).immediate();
}
