// ============================================================
// 思考（关联）— 链接评估
//
// 统一处理：自动创建的链接的关系类型评估 + 待确认链接的有效性判断。
// 合并了旧的 refine-links 和 pending-links 两个任务。
// ============================================================

import type Database from 'better-sqlite3';
import type { BrainNode, RelationType, LinkRelation } from '../types.js';
import { getNode, isCurrentModelInput } from '../db/nodes.js';
import { updateLinkStatus, updateLinkRelation, deleteLink, isCurrentModelLink, type LinkSnapshot } from '../db/links.js';
import { isLlmConfigured } from '../config.js';
import { callLLM, LLMServiceError } from '../llm/client.js';
import { getParam, getPrompt, getLLMOptions, renderUserPrompt } from '../strategy/loader.js';
import { logTimelineEvent } from '../db/log.js';
import { createLogger } from '../utils/logger.js';
import { parseLLMJson } from '../llm/json-parse.js';

const log = createLogger('link-evaluate');

const VALID_RELATIONS = new Set<string>([
  'caused_by', 'continues', 'updates', 'supports', 'contradicts',
  'summarizes', 'part_of', 'analogous', 'tagged',
]);

const FALLBACK_SYSTEM = `你是关系评估器。判断多对记忆之间的关系是否成立，以及具体的关系类型。

判断原则：
- "有意义的关联"不是"有任何共同点"。两条记忆仅共享常见词汇或属于同一大领域，不算有意义。有意义意味着：了解其中一条后，对另一条的理解会改变。
- 关系类型描述的是 A 对 B 的关系方向。选择时想象一条从 A 指向 B 的箭头。
- 当多种关系类型都能成立时，选择最核心、最具信息量的那个。
- confidence 反映确定程度，应有区分度：显而易见的关系给高分，需要推理才能看出的给中等分，勉强成立的给低分。

关系类型（A 对 B 的关系）:
- caused_by: A 是因为 B 才产生的（B 是原因，A 是结果）
- continues: A 是 B 的延续或后续发展（B 在先，A 在后，同一条线上）
- updates: A 替代/修正了 B（B 是旧版本，A 是新版本）
- supports: A 为 B 提供证据或论据（A 是证据，B 是结论）
- contradicts: A 和 B 内容矛盾（无方向性）
- summarizes: A 是对 B 的概括或抽象（A 更抽象，B 更具体）
- part_of: A 是 B 的一部分或从属于 B（A 是局部，B 是整体）
- analogous: A 和 B 在不同领域有结构相似性（无方向性）
- tagged: A 和 B 属于同一分类或标签（无方向性，仅用于纯分类关系）

输出 JSON 数组:
[{ "index": 1, "valid": true, "relation": "...", "confidence": 0.0-1.0 }]

如果关联不成立:
[{ "index": 1, "valid": false }]

只输出 JSON 数组。`;

const BATCH_SIZE = 10;
const CONTENT_PER_LINK = 500;


export interface LinkEvaluateResult {
  evaluated: number;
  confirmed: number;
  deleted: number;
}

/**
 * 评估最近创建的链接
 *
 * 统一处理 auto-created 链接和 pending 链接：
 * - 判断关系是否成立
 * - 确定准确的关系类型
 * - 确认或删除
 */
export async function runLinkEvaluate(
  db: Database.Database,
  opts?: { signal?: AbortSignal },
): Promise<LinkEvaluateResult> {
  if (!isLlmConfigured()) return { evaluated: 0, confirmed: 0, deleted: 0 };
  if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error('link-evaluate aborted');

  const lookbackHours = getParam('link-evaluate', 'lookback_hours', 48);
  const maxLinks = getParam('link-evaluate', 'max_links_per_run', 50);

  // 过期 pending 的清理由独立任务 pending-link-gc 负责（requiresLLM=false +
  // 健康度门控）。本函数只负责 LLM 评估，不再做任何"过期 GC"副作用 —
  // 历史上把 GC 嵌在 LLM 任务内部，曾在 LLM 长期失败时被半开探测周期性触发，
  // 一次性误删大量等待评估的 pending（2026-05-19 事故）。

  // 收集需要评估的链接（合并 auto 新链接 + pending 链接）。
  // 必须显式排除 rejected_by_user — 用户已经明确拒绝的链接不应该被反复重新 LLM 评估,
  // 否则每个 lookback 窗口都白烧一遍 token,LLM 看到的"已拒绝"上下文也丢失。
  //
  // 修复 F2(2026-05-21): created 列是 JS ISO 字符串 'YYYY-MM-DDTHH:MM:SS.sssZ'。
  // 原先用 `datetime('now', '-N hours')` 返回 'YYYY-MM-DD HH:MM:SS'（空格分隔无 Z），
  // 二者按字典序比较时 position 10 是 'T' (0x54) vs ' ' (0x20)，'T' > ' '，
  // 导致所有 ISO 字符串永远 ">" SQLite datetime → lookback 窗口边界一天内全部错判。
  // 改为在 JS 侧计算 cutoff 的 ISO 字符串再丢给 SQL，ISO 之间字典序 = 时间序。
  const lookbackCutoff = new Date(Date.now() - lookbackHours * 3600_000).toISOString();
  const recentAutoLinks = db.prepare(`
    SELECT * FROM links
    WHERE auto = 1
      AND status NOT IN ('confirmed', 'rejected_by_user')
      AND created > ?
      AND deleted = 0
      AND EXISTS (SELECT 1 FROM nodes WHERE id = links.from_id AND archived = 0 AND is_superseded = 0)
      AND EXISTS (SELECT 1 FROM nodes WHERE id = links.to_id AND archived = 0 AND is_superseded = 0)
    ORDER BY created DESC
    LIMIT ?
  `).all(lookbackCutoff, maxLinks) as LinkSnapshot[];

  const pendingLinks = db.prepare(`
    SELECT * FROM links
    WHERE status = 'pending'
      AND deleted = 0
      AND EXISTS (SELECT 1 FROM nodes WHERE id = links.from_id AND archived = 0 AND is_superseded = 0)
      AND EXISTS (SELECT 1 FROM nodes WHERE id = links.to_id AND archived = 0 AND is_superseded = 0)
    ORDER BY created ASC
    LIMIT ?
  `).all(maxLinks) as LinkSnapshot[];

  // 合并去重（pending 链接可能也在 recent auto 中）
  const seen = new Set<string>();
  const allLinks: LinkSnapshot[] = [];
  for (const link of [...recentAutoLinks, ...pendingLinks]) {
    if (!seen.has(link.id)) {
      seen.add(link.id);
      allLinks.push(link);
    }
  }

  if (allLinks.length === 0) return { evaluated: 0, confirmed: 0, deleted: 0 };

  let deleted = 0;
  const toEvaluate: LinkSnapshot[] = allLinks;

  // 预加载节点
  const nodeCache = new Map<string, BrainNode>();
  for (const link of toEvaluate) {
    for (const id of [link.from_id, link.to_id]) {
      if (!nodeCache.has(id)) {
        const n = getNode(db, id);
        if (n && !n.archived && !n.is_superseded) nodeCache.set(id, n);
      }
    }
  }

  // 过滤掉节点已不存在的链接
  const validLinks = toEvaluate.filter(l =>
    nodeCache.has(l.from_id) && nodeCache.has(l.to_id),
  );

  if (validLinks.length === 0) return { evaluated: 0, confirmed: 0, deleted };

  // 批量 LLM 评估
  let confirmed = 0;
  const batches = [];
  for (let i = 0; i < validLinks.length; i += BATCH_SIZE) {
    batches.push(validLinks.slice(i, i + BATCH_SIZE));
  }

  for (const batch of batches) {
    if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error('link-evaluate aborted');
    const result = await evaluateBatch(db, batch, nodeCache, opts?.signal);
    confirmed += result.confirmed;
    deleted += result.deleted;
  }

  const evaluated = validLinks.length;

  // gate 在 confirmed+deleted>0 而非 evaluated>0:evaluated 是 LLM 调用前的候选计数,
  // 批次 LLM 失败被 evaluateBatch 吞掉(line 247)后仍 >0,会写出"其实没成功"的
  // link_classify。该 subtype 在 llm-success-backfill 白名单里,冷启会据此把
  // llm_last_success_at 设成偏乐观的时刻。与 annotate(totalAnnotated>0)/
  // link-revalidate(updated||removed>0)一致:只在 LLM 真有产出时记事件。
  if (confirmed > 0 || deleted > 0) {
    log.info(`链接评估: 评估=${evaluated} 确认=${confirmed} 删除=${deleted}`);
    logTimelineEvent(db, {
      type: 'think_associate',
      subtype: 'link_classify',
      title: JSON.stringify({ key: 'links_evaluated', params: { count: evaluated } }),
      detail: { evaluated, confirmed, deleted },
    });
  }

  return { evaluated, confirmed, deleted };
}

async function evaluateBatch(
  db: Database.Database,
  links: LinkSnapshot[],
  nodeCache: Map<string, BrainNode>,
  signal?: AbortSignal,
): Promise<{ confirmed: number; deleted: number }> {
  try {
    // 构建 prompt
    const parts: string[] = [];
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      const from = nodeCache.get(link.from_id);
      const to = nodeCache.get(link.to_id);
      if (!from || !to) continue;
      parts.push(`--- 对 ${i + 1} ---`);
      parts.push(`A [${from.type}]: ${from.content.slice(0, CONTENT_PER_LINK)}`);
      parts.push(`B [${to.type}]: ${to.content.slice(0, CONTENT_PER_LINK)}`);
      parts.push('');
    }

    const fallbackPrompt = parts.join('\n');
    const response = await callLLM({
      prompt: renderUserPrompt('link-evaluate', {
        link_pairs: fallbackPrompt,
      }, fallbackPrompt),
      system: getPrompt('link-evaluate', FALLBACK_SYSTEM),
      ...getLLMOptions('link-evaluate'),
      maxTokens: 2048,
      operationName: 'link-evaluate',
      signal,
    });

    if (signal?.aborted) throw signal.reason ?? new Error('link-evaluate aborted');
    const results = new Map(parseBatchResults(response).map(item => [item.index, item]));
    if (!results.size) return { confirmed: 0, deleted: 0 };
    return db.transaction(() => {
      let confirmed = 0;
      let deleted = 0;
      for (const [index, link] of links.entries()) {
        const result = results.get(index + 1);
        if (!result || !isCurrentModelLink(db, link)
          || !isCurrentModelInput(db, nodeCache.get(link.from_id)!)
          || !isCurrentModelInput(db, nodeCache.get(link.to_id)!)) continue;
        if (!result.valid) {
          deleteLink(db, link.id);
          deleted++;
        } else if (result.relation && VALID_RELATIONS.has(result.relation)) {
          const confidence = result.confidence ?? 0.7;
          const newRelation: LinkRelation[] = [{ type: result.relation as RelationType, confidence }];
          updateLinkRelation(db, link.id, newRelation);
          if (link.status === 'pending') updateLinkStatus(db, link.id, 'confirmed');
          confirmed++;
        }
      }
      return { confirmed, deleted };
    }).immediate();
  } catch (err) {
    // 与 annotate.ts 同处理:LLMServiceError 必须抛出让 scheduler 熔断生效。
    if (signal?.aborted || err instanceof LLMServiceError) throw err;
    // 程序员错误(TypeError / ReferenceError / SyntaxError)也必须向上抛,
    // 否则代码 bug 被静默吞掉,问题不可见。冒到 scheduler 后由 'programmer bug'
    // 分支统一 log.error 标记,daemon 不中断。
    if (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError) {
      log.error(`programmer bug in link-evaluate: ${(err as Error).stack ?? (err as Error).message}`);
      throw err;
    }
    log.warn(`链接评估批次失败: ${(err as Error).message}`);
  }

  return { confirmed: 0, deleted: 0 };
}

function parseBatchResults(response: string): Array<{
  index: number;
  valid: boolean;
  relation?: string;
  confidence?: number;
}> {
  const parsed = parseLLMJson<Array<Record<string, unknown>>>(response);
  if (!Array.isArray(parsed)) return [];

  return parsed
    .filter(item => item && Number.isInteger(item.index) && typeof item.valid === 'boolean')
    .map(item => ({
      index: item.index as number,
      valid: item.valid as boolean,
      relation: typeof item.relation === 'string' ? item.relation : undefined,
      confidence: typeof item.confidence === 'number' && item.confidence >= 0 && item.confidence <= 1 ? item.confidence : undefined,
    }));
}
