// ============================================================
// 标签涌现：高频标签自动提升为图节点
//
// 当一个标签被 N 个以上节点引用时，自动创建 tag 类型节点
// 并与所有引用它的节点建立 'tagged' 链接。
// 由 daemon 每日任务触发。
// ============================================================

import type Database from 'better-sqlite3';
import { createNode, updateNode, parseTags, getNode, isCurrentModelInput } from '../db/nodes.js';
import { createLink, parseRelations, deleteLink } from '../db/links.js';
import { getParam, getPrompt, getLLMOptions, renderUserPrompt } from '../strategy/loader.js';
import { callLLM, LLMServiceError } from '../llm/client.js';
import { isLlmConfigured } from '../config.js';
import { TAG_DEFINE_SYSTEM } from '../llm/prompts.js';
import { logTimelineEvent } from '../db/log.js';
import { createLogger } from '../utils/logger.js';
import { now } from '../utils/time.js';
import { safeParseJsonArray } from '../utils/json-safe.js';

const log = createLogger('tag-promote');

const DEFAULT_PROMOTE_THRESHOLD = 25;

/**
 * 归一化 tag / title 用于复用匹配。
 *
 * 现象：用户从 Logseq 等笔记里导入的概念节点常带首 emoji（"🎯 项目规划"），
 * 但 tag 字符串通常不含 emoji（"项目规划"）。原先 SQL 精确等值会判定为不同概念，
 * 导致同义概念被拆成两个节点（一个内容节点 + 一个新建 tag）。
 *
 * 规则：剥离开头的第一个 emoji 字符 + 紧随的空白；后续比较以 trim 形态进行。
 * 严格保守：只剥 emoji 前缀，不做大小写折叠、不剥末尾 emoji（避免把
 * "🎯 项目规划 🚀" 这种带语义的字符误并）。
 */
export function normalizeTagForMatch(value: string | null | undefined): string {
  if (!value) return '';
  // \p{Extended_Pictographic} 覆盖 emoji 及大多数表情符号；常见 emoji 还可能带
  // ️ variation selector 后缀，一并吃掉，再吃掉紧随的空白字符。
  return value.replace(/^\p{Extended_Pictographic}️?\s*/u, '').trim();
}

type SourceId = string | null;

interface TagSource {
  content: string;
  tagCount: number;
}

/**
 * 计算 tagged 链接的启发式强度
 *
 * 两个信号：
 * - 内容提及度：节点 content 是否显式包含标签文本 → 命中 0.7，未命中 0.4
 * - 标签集中度：该标签是节点的唯一标签则 +0.1
 * 最终范围 0.4-0.8
 */
function computeTagLinkStrength(node: TagSource, lowerTag: string): number {
  const contentMention = node.content.toLowerCase().includes(lowerTag) ? 0.7 : 0.4;
  const concentrationBonus = node.tagCount === 1 ? 0.1 : 0;
  return Math.min(0.8, contentMention + concentrationBonus);
}

/**
 * 扫描高频标签，将达到阈值的标签提升为 tag 节点
 *
 * 链接创建采用启发式分级：根据内容提及度和标签集中度计算 strength，
 * 低于 tag_link_min_strength 的不创建。存量链接会被重新评估 strength。
 */
export async function promoteFrequentTags(db: Database.Database): Promise<{
  promoted: number;
  linksCreated: number;
  linksUpdated: number;
  linksRemoved: number;
}> {
  const threshold = getParam('metabolism-params', 'tag_promote_threshold', DEFAULT_PROMOTE_THRESHOLD);
  const minStrength = getParam('metabolism-params', 'tag_link_min_strength', 0.3);

  // 1. 统计所有标签及其引用的节点
  // 扫描前记下本连接写入、其他连接提交和 DDL 的版本。外层事务可能回滚，
  // 不能跨批次复用其未提交的快照。
  const revision = db.prepare<[], string>(`
    SELECT data_version || ':' || schema_version
    FROM pragma_data_version, pragma_schema_version
  `).pluck();
  // run().changes 始终是 number，读计数时也保持相同类型。
  const totalChanges = db.prepare<[], number>('SELECT total_changes()').pluck().safeIntegers(false);
  let snapshotRevision = db.inTransaction ? undefined : revision.get();
  let expectedChanges = totalChanges.get()!;
  const rows = db.prepare(`
    SELECT id, tags, content, created FROM nodes
    WHERE tags IS NOT NULL AND heat > 0.01 AND is_tag = 0 AND is_superseded = 0 AND archived = 0
  `).raw().all() as Array<[SourceId, string, string, string]>;

  const nodeCache = new Map<SourceId, TagSource>();
  const earliest = new Map<string, string>();
  const tagToNodes = new Map<string, SourceId[]>();
  for (const [id, rawTags, content, created] of rows) {
    const tags = parseTags(rawTags);
    nodeCache.set(id, { content, tagCount: tags.length });
    for (const tag of new Set(tags)) {
      if (typeof tag !== 'string' || !tag.trim()) continue;
      const previous = earliest.get(tag);
      if (!previous || created < previous) earliest.set(tag, created);
      if (!tagToNodes.has(tag)) tagToNodes.set(tag, []);
      tagToNodes.get(tag)!.push(id);
    }
  }

  // 2. 找到已存在的 tag 节点（优先用 title 匹配，兼容旧数据用 content 匹配）
  // 两遍填充：先放 title=null 的节点（用 content 作 key），再用 title 覆盖同名项，
  // 保证带 title 的版本胜出——否则单遍 `title ?? content` 会因 Map 迭代顺序
  // 让同名的两个节点（一个有 title，一个只有 content）互相覆盖成随机结果。
  // 与 annotate.ts linkToExistingTagNodes 的两遍逻辑对齐。
  const existingTagNodes = new Map<string, string>();
  const tagNodes = db.prepare(
    "SELECT id, title, content FROM nodes INDEXED BY idx_nodes_is_tag WHERE is_tag = 1 AND heat > 0.01 AND is_superseded = 0 AND archived = 0",
  ).all() as Array<{ id: string; title: string | null; content: string }>;
  for (const tn of tagNodes) {
    if (!tn.title) existingTagNodes.set(tn.content, tn.id);
  }
  for (const tn of tagNodes) {
    if (tn.title) existingTagNodes.set(tn.title, tn.id);
  }

  // 2.5 加载手动降级黑名单（被用户降级的标签不再自动晋升）
  // F10 (audit-8): 用 safeParseJsonArray 处理损坏 JSON + 非数组场景
  const demotedRaw = db.prepare("SELECT value FROM metadata WHERE key = 'demoted_tags'").get() as { value: string } | undefined;
  const demotedTags = new Set<string>(
    safeParseJsonArray<string>(demotedRaw?.value, log, 'demoted_tags').filter((t): t is string => typeof t === 'string'),
  );

  let promoted = 0;
  let linksCreated = 0;
  let linksUpdated = 0;
  let linksRemoved = 0;

  // 只按来源找目标标签的正向边。按热门标签的入边逐个查，或为每个匹配项读取
  // 来源的所有相邻边，都会随图谱增大急剧变慢。拒绝记录也要读，用于阻止重建。
  const pair = db.prepare(`
    SELECT id, relation, status, strength FROM links INDEXED BY idx_links_from
    WHERE from_id=? AND to_id=? AND deleted=0
  `).raw();
  const updateStrength = db.prepare('UPDATE links SET strength=?, updated=? WHERE id=?');
  const source = db.prepare(`
    SELECT content, tags FROM nodes WHERE id=? AND archived=0 AND is_superseded=0 AND heat>0.01
  `).raw();
  function readSource(id: string, tag: string): TagSource | undefined {
    const row = source.get(id) as [string, string | null] | undefined;
    if (!row) return;
    const tags = parseTags(row[1]);
    if (tags.includes(tag)) return { content: row[0], tagCount: tags.length };
  }
  const activeTag = db.prepare(`
    SELECT 1 FROM nodes WHERE id=? AND is_tag=1 AND archived=0 AND is_superseded=0
      AND COALESCE(NULLIF(title, ''), content)=?
  `);
  // 同一种自动标签关系往往重复数千次，只复用上一次通过完整解析的原文。
  let knownTagged: string | undefined;
  const applyLinks = db.transaction((tagId: string, tag: string, ids: SourceId[]) => {
    if (!activeTag.get(tagId, tag)) return;
    // 在写锁内核实扫描结果。其他连接提交、模型等待期间的编辑等都会使
    // 快照失效，剩余引用逐项重读。边始终读当前值。
    if (snapshotRevision && (revision.get() !== snapshotRevision || totalChanges.get() !== expectedChanges)) {
      snapshotRevision = undefined;
    }
    const lowerTag = tag.toLowerCase();
    for (const nodeId of ids) {
      // SQLite 的 TEXT PRIMARY KEY 允许旧行存在 NULL，原有 WHERE id=? 不会匹配它。
      if (nodeId === null || nodeId === tagId) continue;
      const node = snapshotRevision ? nodeCache.get(nodeId) : readSource(nodeId, tag);
      if (!node) continue;
      const strength = computeTagLinkStrength(node, lowerTag);
      const links = pair.all(nodeId, tagId) as Array<[string, string, string, number]>;
      if (!links.length && strength >= minStrength) {
        snapshotRevision = undefined;
        const created = createLink(db, {
          from_id: nodeId, to_id: tagId,
          relation: [{ type: 'tagged', confidence: 0.9 }],
          strength, auto: true, status: 'confirmed',
        });
        if (created) linksCreated++;
      }
      for (const [id, relation, status, stored] of links) {
        if (status === 'rejected_by_user') continue;
        const remove = strength < minStrength;
        const update = Math.abs(stored - strength) > 0.05;
        if (!remove && !update) continue;
        if (relation !== knownTagged) {
          if (parseRelations(relation)[0]?.type !== 'tagged') continue;
          knownTagged = relation;
        }
        if (remove) {
          snapshotRevision = undefined;
          deleteLink(db, id);
          linksRemoved++;
        } else {
          // 只扣除本句直接更新的边。触发器等任何额外写入都使快照失效。
          expectedChanges += updateStrength.run(strength, now(), id).changes;
          if (snapshotRevision && totalChanges.get() !== expectedChanges) snapshotRevision = undefined;
          linksUpdated++;
        }
      }
    }
  });

  // tagToNodes 的 Map 迭代顺序取决于插入顺序,而插入顺序又依赖上面 SELECT
  // 的行顺序(没有 ORDER BY,SQLite rowid 扫描顺序不稳定 —— 不同启动、
  // VACUUM 后或 WAL checkpoint 后可能变)。当一个节点刚好同时匹配多个
  // 待提升 tag 的 canonical content 时,"谁先调用 updateNode(is_tag=1)"
  // 决定了 canonical 节点归属,结果在不同 run 下可能不同。
  // 按 tag 名升序迭代,消除此非确定性。
  const sortedEntries = [...tagToNodes.entries()].sort(([a], [b]) => a.localeCompare(b));
  // 同名笔记只扫描一次。原来每个新标签都做一次前后模糊查找，而且前
  // 200 个仅包含关键词的结果会把真正同名的笔记挤出去。
  const missing = new Set(sortedEntries.filter(([tag, ids]) =>
    ids.length >= threshold && !demotedTags.has(tag) && !existingTagNodes.has(tag),
  ).map(([tag]) => normalizeTagForMatch(tag)));
  const reusable = new Map<string, string[]>();
  if (missing.size) {
    const candidates = db.prepare(`
      SELECT id, COALESCE(title,content) FROM nodes
      WHERE is_tag=0 AND archived=0 AND is_superseded=0 AND heat>0.01
      ORDER BY heat DESC, rowid
    `).raw().iterate() as Iterable<[string, string]>;
    for (const [id, text] of candidates) {
      const key = normalizeTagForMatch(text);
      if (!missing.has(key)) continue;
      const ids = reusable.get(key) ?? [];
      ids.push(id);
      reusable.set(key, ids);
    }
  }

  for (const [tag, nodeIds] of sortedEntries) {
    if (nodeIds.length < threshold) continue;
    if (demotedTags.has(tag)) continue;

    // 检查是否已有 tag 节点
    let tagNodeId = existingTagNodes.get(tag);

    if (!tagNodeId) {
      const key = normalizeTagForMatch(tag);
      // 之前的模型请求可能让出过事件循环，写入前重新核实候选的内容和角色。
      tagNodeId = db.transaction(() => {
        for (const id of reusable.get(key) ?? []) {
          const current = getNode(db, id);
          if (!current || current.is_tag || current.archived || current.is_superseded || current.heat <= 0.01
            || normalizeTagForMatch(current.title ?? current.content) !== key) continue;
          updateNode(db, id, { is_tag: 1, title: tag }, undefined, { skipEditSeqBump: true });
          log.info(`复用已有内容节点 ${id} 作为标签「${tag}」`);
          return id;
        }
        // 创建新 tag 节点：标签名作为 title，content 由 LLM 补充定义
        const tagNode = createNode(db, {
          is_tag: 1,
          source_tool: 'tag-promote',
          title: tag,
          content: '',
          heat: 1.0,
          specificity: 0.1,
          subjectivity: 0.1,
          actuality: 0.9,
          created: earliest.get(tag),
        });
        return tagNode.id;
      }).immediate();
      promoted++;
    }

    // LLM 生成定义性描述 — 对任何 content 为空的 tag 节点尝试,不限新建:
    // 新建后定义生成失败(LLMServiceError 中断 / 返回空 / 当时未配置 LLM)时
    // 节点已落库,若只在新建分支里补定义,下次运行命中 existingTagNodes 直接
    // 跳过,content 将永久为空。复用的内容节点 content 非空,自然跳过。
    const tagSnapshot = getNode(db, tagNodeId);
    if (!tagSnapshot || !tagSnapshot.is_tag || tagSnapshot.archived || tagSnapshot.is_superseded) continue;
    if (isLlmConfigured() && !tagSnapshot.content.trim()) {
      try {
        const contextNodes = nodeIds.slice(0, 10).map(id => nodeCache.get(id)!.content.slice(0, 300));

        const fallbackPrompt = `标签: ${tag}\n\n引用该标签的记忆:\n${contextNodes.map((c, i) => `${i + 1}. ${c}`).join('\n')}`;
        const definition = await callLLM({
          prompt: renderUserPrompt('tag-define', {
            tag,
            context_nodes: contextNodes.map((c, i) => `${i + 1}. ${c}`).join('\n'),
          }, fallbackPrompt),
          system: getPrompt('tag-define', TAG_DEFINE_SYSTEM),
          ...getLLMOptions('tag-define'),
          maxTokens: 200,
          operationName: 'tag-define',
        });

        if (definition && definition.trim()) {
          db.transaction(() => {
            if (isCurrentModelInput(db, tagSnapshot) && activeTag.get(tagSnapshot.id, tag)) {
              updateNode(db, tagSnapshot.id, { content: definition.trim() }, undefined, { skipEditSeqBump: true });
            }
          }).immediate();
        }
      } catch (err) {
        // LLM 全挂时必须抛 LLMServiceError 让 scheduler 熔断,否则每条 tag 都
        // 撞一次墙(几十条 tag 就是几十次重试)继续烧 token。
        if (err instanceof LLMServiceError) throw err;
        log.warn(`标签 "${tag}" 定义生成失败: ${(err as Error).message}`);
      }
    }

    // 不在网络等待期间持写锁。大标签每批提交，允许其他连接在批间写入。
    const batchSize = 200;
    for (let i = 0; i < nodeIds.length; i += batchSize) {
      applyLinks.immediate(tagNodeId, tag, nodeIds.slice(i, i + batchSize));
      if (i + batchSize < nodeIds.length) await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  if (promoted > 0 || linksCreated > 0 || linksUpdated > 0 || linksRemoved > 0) {
    log.info(`标签涌现: 新提升 ${promoted} 个, 新建链接 ${linksCreated}, 更新 ${linksUpdated}, 移除 ${linksRemoved}`);
  }

  if (promoted > 0) {
    logTimelineEvent(db, {
      type: 'think_emerge',
      subtype: 'tag_promote',
      title: JSON.stringify({ key: 'tags_promoted', params: { count: promoted } }),
      detail: { promoted, links_created: linksCreated, links_updated: linksUpdated, links_removed: linksRemoved },
      important: 1,
    });
  }

  return { promoted, linksCreated, linksUpdated, linksRemoved };
}
