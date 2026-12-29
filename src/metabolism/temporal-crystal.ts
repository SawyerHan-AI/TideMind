// ============================================================
// 思考（涌现）— 时间结晶
//
// 发现跨时间维度的模式和演变：
// 1. 同主题时间链：同一话题在不同时间点的演变轨迹
// 2. 跨主题共振：不同话题在相近时间段的关联
// 3. 周期性回访：定期出现的主题模式
// ============================================================

import type Database from 'better-sqlite3';
import type { BrainNode } from '../types.js';
import { createNode, isCurrentModelInput, parseTags } from '../db/nodes.js';
import { createLink } from '../db/links.js';
import { isLlmConfigured } from '../config.js';
import { callLLM, LLMServiceError } from '../llm/client.js';
import { getParam, getPrompt, getLLMOptions, renderUserPrompt } from '../strategy/loader.js';
import { logTimelineEvent } from '../db/log.js';
import { invalidateGateCache } from '../db/stats.js';
// now/generateId 不再需要 — 统一走 createNode
import { updateConnectivity } from '../graph/maturity.js';
import { createLogger } from '../utils/logger.js';
import { parseLLMJson } from '../llm/json-parse.js';

const log = createLogger('temporal-crystal');

const FALLBACK_SYSTEM = `你是一个时间维度的知识分析器。你的任务是从一组按时间排列的记忆片段中，发现跨时间的模式和演变。

分析以下按时间排列的记忆片段，找出：
1. 核心主题是如何随时间演变的
2. 有哪些关键转折点或认知升级
3. 是否存在被遗忘但有价值的早期洞察

输出 JSON:
{
  "pattern_type": "evolution" | "resonance" | "periodic",
  "title": "一句话标题",
  "insight": "2-3句话的深度分析",
  "key_node_ids": ["涉及的关键节点ID"],
  "confidence": 0.0-1.0
}

只输出 JSON。`;

export interface TemporalCrystalResult {
  analyzed: number;
  crystals_created: number;
}

/**
 * 时间结晶：发现跨时间维度的模式
 */
export async function runTemporalCrystal(db: Database.Database): Promise<TemporalCrystalResult> {
  if (!isLlmConfigured()) {
    log.debug('时间结晶跳过: LLM 未配置');
    return { analyzed: 0, crystals_created: 0 };
  }

  const minNodes = getParam('temporal-crystal', 'gate_min_nodes', 200);
  const totalNodes = (db.prepare('SELECT COUNT(*) as cnt FROM nodes WHERE heat > 0.01 AND is_superseded = 0 AND archived = 0').get() as { cnt: number }).cnt;
  if (totalNodes < minNodes) {
    log.debug(`时间结晶跳过: 节点数 ${totalNodes} < 门控 ${minNodes}`);
    return { analyzed: 0, crystals_created: 0 };
  }

  let analyzed = 0;
  let crystals_created = 0;

  // --- 模式 1: 同主题时间链 ---
  const evolutionResult = await findTopicEvolution(db);
  analyzed += evolutionResult.analyzed;
  crystals_created += evolutionResult.created;

  // --- 模式 2: 跨主题共振 ---
  const resonanceResult = await findCrossTopicResonance(db);
  analyzed += resonanceResult.analyzed;
  crystals_created += resonanceResult.created;

  if (crystals_created > 0) {
    log.info(`时间结晶: 分析=${analyzed} 新结晶=${crystals_created}`);
    logTimelineEvent(db, {
      type: 'think_emerge',
      subtype: 'crystal_update',
      title: JSON.stringify({ key: 'temporal_crystal', params: { count: crystals_created } }),
      detail: { analyzed, crystals_created },
      important: 1,
    });
    // crystal 门控依赖 is_crystal=1 节点计数,新增 crystal 后必须刷新
    invalidateGateCache();
  }

  return { analyzed, crystals_created };
}

interface TemporalInsight {
  pattern_type?: string;
  title?: string;
  insight: string;
  key_node_ids?: string[];
  confidence: number;
}

function parseInsight(response: string, minimum: number): TemporalInsight | null {
  const result = parseLLMJson<TemporalInsight>(response);
  if (!result || typeof result.insight !== 'string' || !result.insight.trim()
    || !Number.isFinite(result.confidence) || result.confidence < minimum || result.confidence > 1) return null;
  return result;
}

/** 标签提升后名称在 title 中，旧标签仍可能存放在 content 中。 */
function activeCoreTags(db: Database.Database): Set<string> {
  return new Set(db.prepare(`
    SELECT COALESCE(title, content) FROM nodes
    WHERE is_tag = 1 AND heat > 0.01 AND is_superseded = 0 AND archived = 0
  `).pluck().all() as string[]);
}

/** 仅在模型返回后加写锁，复核去重条件与输入。结晶和证据边必须一起提交。 */
function saveTemporalCrystal(db: Database.Database, data: {
  result: TemporalInsight; content: string; fallbackTitle: string; tags: string[];
  topics: string[]; inputs: BrainNode[]; linkIds: string[]; alreadyExists: () => boolean;
}): boolean {
  const { result, content, fallbackTitle, tags, inputs, linkIds, alreadyExists } = data;
  return db.transaction(() => {
    if (alreadyExists() || !inputs.every(n => isCurrentModelInput(db, n))) return false;
    const currentTags = activeCoreTags(db);
    if (!data.topics.every(t => currentTags.has(t))) return false;
    const crystal = createNode(db, {
      type: 'fact', content,
      title: typeof result.title === 'string' && result.title.trim() ? result.title : fallbackTitle,
      heat: 1.0, refinement: 0.8, independence: 0.8,
      specificity: 0.2, subjectivity: 0.5, actuality: 0.8,
      is_crystal: 1, tags,
      source_tool: 'temporal-crystal',
    });
    for (const id of new Set(linkIds)) {
      const link = createLink(db, {
        from_id: crystal.id, to_id: id,
        relation: [{ type: 'summarizes', confidence: result.confidence }],
        strength: result.confidence, auto: true,
      });
      if (!link) throw new Error('时间结晶证据关联写入失败');
      updateConnectivity(db, id);
    }
    updateConnectivity(db, crystal.id);
    return true;
  }).immediate();
}

/**
 * 模式 1: 同主题时间链
 *
 * 找到核心标签（is_tag=1）下的节点，按时间排序，发现演变轨迹
 */
async function findTopicEvolution(db: Database.Database): Promise<{ analyzed: number; created: number }> {
  const maxTopics = getParam('temporal-crystal', 'max_topics', 3);
  const minNodesPerTopic = getParam('temporal-crystal', 'min_nodes_per_topic', 5);

  // 找核心标签（is_tag=1 的图节点）及其关联节点数
  // 原查询 `FROM nodes t JOIN nodes n` 无 ON 关联键,SQLite 先做笛卡尔积再
  // 用 EXISTS + json_each 过滤 —— 1k tag 节点 × 10k 普通节点 × 每个节点
  // json_each 扫一遍 tags,复杂度 O(|T| · |N| · k)。
  // 这里先用 CTE 预聚合 (node_id, tag) 对,再按 tag 分组 + 关联 tag 节点,
  // 复杂度降到 O(|N| · k_avg) + O(|T|) —— tag 侧不再参与笛卡尔积。
  //
  // tag 节点匹配必须 title 优先(COALESCE):tag-promote 产出的现代 tag 节点
  // title=标签名、content=LLM 定义句(或复用节点的原文),只按 content 匹配会
  // 让这类标签全部 JOIN 不上,整条 evolution 路径对其静默失效;title IS NULL
  // 的 legacy / integration 节点仍按 content 匹配。与 annotate / tag-promote
  // 的 title 优先约定对齐。GROUP BY 防同名新旧两个 tag 节点把同一 tag 翻倍
  // 占用 LIMIT 名额。
  const coreTags = db.prepare(`
    WITH node_tags AS (
      SELECT n.id AS node_id, je.value AS tag
      FROM nodes n, json_each(CASE WHEN json_valid(n.tags) THEN n.tags ELSE '[]' END) je
      WHERE n.heat > 0.01
        AND n.is_meta = 0
        AND n.is_tag = 0 AND n.is_crystal = 0
        AND typeof(je.key) = 'integer' AND je.type = 'text'
        AND n.is_superseded = 0
        AND n.archived = 0
        AND n.tags IS NOT NULL
    ),
    tag_counts AS (
      SELECT tag, COUNT(DISTINCT node_id) AS cnt
      FROM node_tags
      GROUP BY tag
      HAVING cnt >= ?
    )
    SELECT tc.tag AS tag, tc.cnt AS cnt
    FROM tag_counts tc
    JOIN nodes t ON COALESCE(t.title, t.content) = tc.tag
    WHERE t.is_tag = 1 AND t.heat > 0.01 AND t.is_superseded = 0 AND t.archived = 0
    GROUP BY tc.tag
    ORDER BY tc.cnt DESC
    LIMIT ?
  `).all(minNodesPerTopic, maxTopics) as Array<{ tag: string; cnt: number }>;

  let analyzed = 0;
  let created = 0;

  for (const topic of coreTags) {
    // 获取该标签下的时间线
    const nodes = db.prepare(`
      SELECT *
      FROM nodes
      WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(tags) THEN tags ELSE '[]' END) je WHERE je.value = ?)
        AND heat > 0.01 AND is_meta = 0 AND is_tag = 0 AND is_crystal = 0 AND is_superseded = 0 AND archived = 0
      ORDER BY created ASC
      LIMIT 20
    `).all(topic.tag) as BrainNode[];

    if (nodes.length < minNodesPerTopic) continue;
    analyzed++;

    // 检查是否已有该标签的时间结晶
    //
    // 修复 M13(2026-05-09):历史用 `content LIKE '%时间演变%'` 子串硬编码做
    // dedup,prompt 改写 / i18n / LLM 偶尔不严格遵守输出格式时会失效,导致
    // 同一组节点反复生成多份 crystal。改用结构化主键:
    //   - source_tool='temporal-crystal'(只看本任务产物)
    //   - tags 同时包含 '时间结晶' 和 topic.tag(用 json_each 精确匹配)
    // 与 content 字符串解耦,prompt/i18n 调整不影响 dedup 行为。
    // source_tool='temporal-crystal' 在 v0.2.35 引入,更早版本的 crystal
    // 节点 source_tool 可能为 NULL —— 兼容旧数据,IS NULL 也参与 dedup,
    // 避免老用户升级后同 topic 被重复结晶。
    const existingCrystal = db.prepare(`
      SELECT 1 FROM nodes
      WHERE is_crystal = 1
        AND (source_tool = 'temporal-crystal' OR source_tool IS NULL)
        AND is_superseded = 0
        AND archived = 0
        AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(tags) THEN tags ELSE '[]' END) je WHERE je.value = '时间结晶')
        AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(tags) THEN tags ELSE '[]' END) je WHERE je.value = ?)
      LIMIT 1
    `);
    const alreadyExists = () => !!existingCrystal.get(topic.tag);
    if (alreadyExists()) continue;

    try {
      const timelinePrompt = nodes.map((n, i) =>
        `[${i + 1}] ${n.created.slice(0, 10)} | ${n.content.slice(0, 150)}`,
      ).join('\n');
      const fallbackTcPrompt = `主题: ${topic.tag}\n\n按时间排列的记忆:\n${timelinePrompt}\n\n分析这个主题的知识演变轨迹。`;

      const response = await callLLM({
        prompt: renderUserPrompt('temporal-crystal', {
          topic: topic.tag,
          timeline: timelinePrompt,
        }, fallbackTcPrompt),
        system: getPrompt('temporal-crystal', FALLBACK_SYSTEM),
        ...getLLMOptions('temporal-crystal'),
        maxTokens: 500,
        operationName: 'temporal-crystal',
      });

      const result = parseInsight(response, 0.5);
      if (!result) continue;

      const keys = Array.isArray(result.key_node_ids)
        ? result.key_node_ids.filter(id => nodes.some(n => n.id === id))
        : [];
      if (saveTemporalCrystal(db, {
        result, content: `[时间演变] ${topic.tag}: ${result.insight}`,
        fallbackTitle: `[时间结晶] ${topic.tag}`, tags: ['时间结晶', topic.tag],
        topics: [topic.tag], inputs: nodes, linkIds: keys.length ? keys : nodes.slice(0, 5).map(n => n.id), alreadyExists,
      })) created++;
    } catch (err) {
      // LLMServiceError 必须抛出让 scheduler 熔断生效(否则 LLM 全挂时持续撞墙)。
      if (err instanceof LLMServiceError) throw err;
      log.warn(`时间结晶失败 tag=${topic.tag}: ${(err as Error).message}`);
    }
  }

  return { analyzed, created };
}

/**
 * 模式 2: 跨主题共振
 *
 * 在相近时间段（同一周）内，不同核心标签的节点之间是否有未被发现的关联
 */
async function findCrossTopicResonance(db: Database.Database): Promise<{ analyzed: number; created: number }> {
  const maxWeeks = getParam('temporal-crystal', 'max_resonance_weeks', 3);

  const coreTagSet = activeCoreTags(db);

  if (coreTagSet.size < 2) return { analyzed: 0, created: 0 };

  // 找最近几周有活跃节点的周
  // 坑:strftime('%Y-W%W', ...) 跨年会把元旦那一周和年末那一周拆成不同 week
  // bucket(例如 2024-W52 和 2025-W00),逻辑上的"同一周"被分开;而且 %Y-W%W
  // 还没有时区概念,created 若是带 Z 的 UTC 字符串再被 SQLite 按本地时区解析
  // 也会错分。改用 date(created, 'weekday 0', '-6 days') 把任何日期映射到
  // 所在自然周的周一,只比较 Y-M-D,既没有跨年断层,也不带时区偏差。
  // is_crystal = 0:resonance 自己产出的 crystal(heat=1.0)不能反哺进活跃度
  // 统计和下面的周节点池,否则上一轮结晶会挤占 LIMIT 名额、污染分析输入。
  // 与 evolution 路径的节点查询对齐。
  const weeks = db.prepare(`
    SELECT date(created, 'weekday 0', '-6 days') as week, COUNT(*) as node_count
    FROM nodes
    WHERE tags IS NOT NULL AND heat > 0.01 AND is_meta = 0 AND is_tag = 0 AND is_crystal = 0 AND is_superseded = 0 AND archived = 0
    GROUP BY week
    HAVING node_count >= 3
    ORDER BY week DESC
    LIMIT ?
  `).all(maxWeeks) as Array<{ week: string; node_count: number }>;

  let analyzed = 0;
  let created = 0;

  for (const week of weeks) {
    // 结构化 dedup(对齐 evolution 路径的 M13 模式):同一周在 maxWeeks 滑动窗口
    // 内会被连续 ~3 次运行反复分析,没有去重时 LLM 每次都可能再建一个共振结晶。
    // 主键:source_tool='temporal-crystal'(或 NULL,兼容旧数据)+ tags 同时含
    // '跨主题' 和 week 标识。旧版本结晶没有 week tag,用 content 前缀
    // '[跨主题共振] {week}:' 兜底(week 是 Y-M-D 日期,无 LIKE 特殊字符)。
    const existingResonance = db.prepare(`
      SELECT 1 FROM nodes
      WHERE is_crystal = 1
        AND (source_tool = 'temporal-crystal' OR source_tool IS NULL)
        AND is_superseded = 0
        AND archived = 0
        AND (
          (EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(tags) THEN tags ELSE '[]' END) je WHERE je.value = '跨主题')
           AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(tags) THEN tags ELSE '[]' END) je WHERE je.value = ?))
          OR content LIKE '[跨主题共振] ' || ? || ':%'
        )
      LIMIT 1
    `);
    const alreadyExists = () => !!existingResonance.get(`week-${week.week}`, week.week);
    if (alreadyExists()) continue;

    // 获取该周的节点(is_crystal = 0 见上面 weeks 查询的注释)
    const nodes = db.prepare(`
      SELECT *
      FROM nodes
      WHERE date(created, 'weekday 0', '-6 days') = ? AND tags IS NOT NULL AND heat > 0.01 AND is_meta = 0 AND is_tag = 0 AND is_crystal = 0 AND is_superseded = 0 AND archived = 0
      ORDER BY heat DESC
      LIMIT 15
    `).all(week.week) as BrainNode[];

    if (nodes.length < 3) continue;

    // 按核心标签分组
    // 用 parseTags 安全解析:直接 JSON.parse 碰到 legacy / migration glitch 的
    // 非 JSON 字符串会 throw,外层 try/catch 会吞掉整条节点,导致本批剩余节点
    // 也看不到。parseTags 返回 [] 兜底,单条坏数据不影响其他节点。
    const byTag = new Map<string, typeof nodes>();
    for (const n of nodes) {
      const tags = parseTags(n.tags);
      if (tags.length === 0 && n.tags) {
        log.warn(`解析节点 tags 失败 id=${n.id}`);
      }
      for (const tag of new Set(tags)) {
        if (!coreTagSet.has(tag)) continue;
        if (!byTag.has(tag)) byTag.set(tag, []);
        byTag.get(tag)!.push(n);
      }
    }
    if (byTag.size < 2) continue;
    analyzed++;

    try {
      const summaryPrompt = [...byTag.entries()].map(([tag, ns]) =>
        `主题 ${tag}:\n${ns.slice(0, 3).map(n => `  - ${n.content.slice(0, 100)}`).join('\n')}`,
      ).join('\n\n');
      const fallbackResonancePrompt = `时间段: ${week.week}\n\n同一时期的不同主题记忆:\n${summaryPrompt}\n\n这些不同主题在同一时期有什么交叉点或共振？`;

      // 修复 F10(2026-05-21): topic 字段在 resonance 路径上是"时间段标识",
      // 在 evolution 路径上是"主题",两条路径共用同一个 strategy 的 prompt,
      // LLM 容易混淆。临时方案:在 resonance 路径下,把 topic 值加 'week-' 前缀,
      // 让 LLM 一眼看出这是"时间段"而非主题。长期可拆成两个 strategy。
      const response = await callLLM({
        prompt: renderUserPrompt('temporal-crystal', {
          topic: `week-${week.week}`,
          timeline: summaryPrompt,
        }, fallbackResonancePrompt),
        system: getPrompt('temporal-crystal', FALLBACK_SYSTEM),
        ...getLLMOptions('temporal-crystal'),
        maxTokens: 500,
        operationName: 'temporal-crystal',
      });

      const result = parseInsight(response, 0.6);
      if (result?.pattern_type !== 'resonance') continue;

      // 证据只取真正送入模型的每组前三条。多标签节点仅关联一次。
      const shown = [...byTag.values()].flatMap(group => group.slice(0, 3));
      const inputs = [...new Map(shown.map(n => [n.id, n])).values()];
      if (saveTemporalCrystal(db, {
        result, content: `[跨主题共振] ${week.week}: ${result.insight}`,
        fallbackTitle: `[跨主题共振] ${week.week}`, tags: ['时间结晶', '跨主题', `week-${week.week}`],
        topics: [...byTag.keys()], inputs, linkIds: inputs.slice(0, 6).map(n => n.id), alreadyExists,
      })) created++;
    } catch (err) {
      if (err instanceof LLMServiceError) throw err;
      log.warn(`跨主题共振分析失败 week=${week.week}: ${(err as Error).message}`);
    }
  }

  return { analyzed, created };
}
