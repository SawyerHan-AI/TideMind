import { vectorSpace } from '../embedding/vector-space.js';
import { EMBEDDING_RECALL_TIMEOUT_MS } from '../llm/embedding.js';
import type Database from 'better-sqlite3';
import type { RecallInput, RecallOutput, RecallNode, RecallNodeLink, RecallIndexItem, BrainNode, NodeType, Intent, RecallDiagnostics } from '../types.js';
import { withRecallHeat } from '../db/sync-guard.js';
import type { IRepository } from '../db/repository.js';
import { getParam } from '../strategy/loader.js';
import { parseTags } from '../db/nodes.js';
import { parseRelations } from '../db/links.js';
import { searchHybrid } from '../search/hybrid.js';
import { perceptualReadOnRecall } from '../metabolism/reconsolidate.js';
import { enqueueRecallFollowup } from '../db/recall-followups.js';
import { expandFromNode } from '../graph/expansion.js';
import { getGateStatus } from '../db/stats.js';
import { l2DistanceToSimilarity } from '../utils/similarity.js';
import { computeFreshness } from '../utils/freshness.js';
import { createLogger } from '../utils/logger.js';
import { pickDisplayTitle } from '../utils/display-title.js';
import { isLlmConfigured } from '../config.js';

const log = createLogger('recall');

/**
 * brain_recall — 按需获取信息
 *
 * 基础版：BM25 搜索 + 直接 ID 查询
 * Step 6 后加入混合搜索，Step 11 后加入读即写再巩固
 */
export async function recall(repo: IRepository, input: RecallInput): Promise<RecallOutput> {
  const startTime = Date.now();
  const recallModeHint = input.mode ?? 'detail';
  const defaultLimit = recallModeHint === 'index'
    ? getParam('recall-search', 'index_max_results', 30)
    : getParam('recall-search', 'detail_max_results', 8);
  const limit = input.limit ?? defaultLimit;
  let nodes: BrainNode[] = [];
  let usedHybridSearch = false;
  let searchScores: Map<string, number> | undefined;
  /** Fallback chain：标记哪些 nodes 是 fallback step 补进来的 (related)，
   *  没标记的视为 exact_matches。设计 doc §6。*/
  const relatedNodeIds = new Set<string>();
  const fallbackSteps: string[] = [];

  const vaultFile = input.vault_file || input.source_file;
  const wantTags = input.tags?.length ? input.tags : input.scope ? [input.scope.replace(/^(project|tag):/, '')] : undefined;
  const mode = input.node_id ? 'node_id' : input.from_node ? 'from_node' : vaultFile ? 'source_file' : input.index_ref ? 'index_ref' : input.query ? 'query' : 'browse';
  log.info(`mode=${mode}${input.query ? ` query="${input.query.slice(0, 60)}"` : ''}${input.node_id ? ` id=${input.node_id}` : ''} limit=${limit}`);

  // 是否需要排除 meta 节点（用户显式查 meta 时不排除）
  const excludeMeta = input.type !== 'meta';

  // 浏览和热度兜底共用范围，必须在截取前排除元节点，否则会挤掉正常结果。
  const scope = {
    archived: false,
    is_meta: excludeMeta ? false : undefined,
    type: input.type as NodeType | undefined,
    tags: wantTags,
    fromAgents: input.from_agents,
    createdBefore: input.created_before,
  };

  // 所有查询、加热和后续任务都必须落在同一个库，不能隐式打开另一个用户库。
  const db = repo.rawDb;

  // --- 按 ID 直接获取 ---
  if (input.node_id) {
    const node = repo.nodes.getNode(input.node_id);
    // archive 节点 heat=0.02 仍 > 0.01 阈值,必须显式滤 archived
    // 防止 brain_recall 把已归档记忆当活跃返回。
    // is_superseded 同样显式滤(2026-06-18 审计):退休节点 heat 应为 0.01 被上面挡住,但
    // 存量未清洗 / 刚 supersede 未及落地板的 superseded 行 heat 可能仍 >0.01,直取分支若放它
    // 进结果集,会经下方 bumpHeat 把退休节点加热顶回去(绕过防线1+runbook)。靠 flag 而非 heat 挡。
    if (node && node.heat > 0.01 && !node.archived && !node.is_superseded) {
      nodes = [node];
    }
  }
  // --- 图遍历（支持 query 组合 rerank） ---
  else if (input.from_node) {
    const from = input.from_node;
    // 指定关系仅匹配起点的直接邻居。关系和 meta 过滤都要在截断之前执行。
    const readNeighbors = () => expandFromNode(db, from, {
      depth: input.relation ? 1 : (input.depth ?? 1),
      maxNodes: limit,
      minStrength: 0.3,
      relation: input.relation,
      excludeMeta,
      intent: input.intent as Intent | undefined,
    });
    nodes = readNeighbors();
    if (input.query && nodes.length > 1) {
      log.debug(`rerank ${nodes.length} nodes by query`);
      nodes = await rerankByQuery(repo, readNeighbors, input.query);
    }
  }
  // --- 按来源文件查询（vault_file / 兼容 source_file）---
  // 语义:"来自 vault 内这个文件的记忆"。关键约束:节点的 source_stream 列存的是
  // stream 锚点(`stream/<file>#<anchor>`)而非 vault 路径,所以不能用
  // `source_stream = vault_path` 匹配——那样对任何笔记节点恒返回 0 行(历史 HIGH bug)。
  // vault 路径 → node_ids 的映射存在笔记源同步表(logseq_sync / obsidian_sync)的
  // file_path 列里(相对路径、正斜杠),从那里反查节点。
  else if (vaultFile) {
    const nodeIds = lookupNodeIdsByVaultPath(db, vaultFile);
    if (nodeIds.length > 0) {
      const conditions = ['id IN (SELECT value FROM json_each(?))', 'heat > 0.01', 'is_superseded = 0', 'archived = 0'];
      const params: unknown[] = [JSON.stringify(nodeIds)];
      if (excludeMeta) { conditions.push("is_meta = 0"); }
      if (input.created_after) { conditions.push("created >= ?"); params.push(input.created_after); }
      if (input.created_before) { conditions.push("created <= ?"); params.push(input.created_before); }
      nodes = db.prepare(
        `SELECT * FROM nodes WHERE ${conditions.join(' AND ')} ORDER BY created DESC LIMIT ?`,
      ).all(...params, limit) as BrainNode[];
    }
  }
  // --- 按索引条目获取 ---
  else if (input.index_ref) {
    // index_ref format: "tag:xxx" or "node:xxx" (legacy "project:xxx" treated as tag)
    const colonIdx = input.index_ref.indexOf(':');
    const refType = colonIdx >= 0 ? input.index_ref.slice(0, colonIdx) : '';
    const refValue = colonIdx >= 0 ? input.index_ref.slice(colonIdx + 1) : '';
    if (!refValue) {
      // 无效的 index_ref 格式，返回空结果
    } else if (refType === 'tag' || refType === 'project') {
      // 旧调用方也走相同的 JSON 标签匹配，按热度降序时地板节点只会出现在末尾。
      nodes = repo.nodes.listNodes({
        ...scope,
        tags: [refValue],
        createdAfter: input.created_after,
        orderBy: 'heat DESC',
        limit,
      }).filter(n => n.heat > 0.01);
    } else if (refType === 'node') {
      const node = repo.nodes.getNode(refValue)
      // 同 node_id 直取分支:显式滤 archived + is_superseded,防退休节点经 bumpHeat 被顶回去。
      if (node && node.heat > 0.01 && !node.archived && !node.is_superseded) nodes = [node]
    }
  }
  // --- 语义搜索（混合：BM25 + 向量） ---
  else if (input.query) {
    usedHybridSearch = true;
    const results = await searchHybrid(repo, input.query, {
      limit,
      type: input.type,
      tags: wantTags,
      fromAgents: input.from_agents,
      sort: input.sort,
      intent: input.intent as Intent | undefined,   // PR-3: input.intent 现为 unknown (deprecated)；PR-4 砍掉透传
      context: input.context,
      createdAfter: input.created_after,
      createdBefore: input.created_before,
      excludeMeta,
      // match=all → 严格全词必含（hybrid 内部走 FTS AND + 跳过向量/邻居）。原来恒 OR。
      matchMode: input.match === 'all' ? 'and' : 'or',
    });
    nodes = results.map(r => r.node);
    searchScores = new Map(results.map(r => [r.node.id, r.score]));
  }
  // --- 默认:返回最近的活跃节点 ---
  else {
    // 无 query 默认按创建时间展示，显式 relevance 沿用热度排序。
    const browseOrderBy = input.sort === 'relevance' ? 'heat DESC' : 'created DESC';
    nodes = repo.nodes.listNodes({
      ...scope,
      limit,
      orderBy: browseOrderBy,
      createdAfter: input.created_after,
    });
  }

  // ── Fallback chain (设计 doc §6) ──
  // 只在搜索路径（usedHybridSearch=true）且 exact < min(5, limit) 时触发。
  // 当前实现最关键的 Step 5 (heat 兜底)：兑现"永不空返"承诺。
  // Step 1-4 (semantic 阈值放宽 / match all→any / time 扩档 / tags AND→OR)
  // 留作 follow-up 增量（complexity 较高，需 vector.ts minSimilarity 支持等）。
  const TRIGGER_THRESHOLD = Math.min(5, limit);
  const STOP_THRESHOLD = Math.min(10, limit);
  const exactCountBeforeFallback = nodes.length;
  if (usedHybridSearch && nodes.length < TRIGGER_THRESHOLD) {
    // Step 5: heat 兜底
    // - agent 未传 time → 用 recent_month 默认窗口
    // - 已有的 nodes 排除
    const needMore = STOP_THRESHOLD - nodes.length;
    if (needMore > 0) {
      // 计算 fallback 时间窗：agent 给了就用，没给就 recent_month
      let fallbackAfter = input.created_after;
      if (!fallbackAfter && !input.created_before && !input.time?.preset) {
        const oneMonthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        fallbackAfter = oneMonthAgo.toISOString();
      }
      const existingIds = new Set(nodes.map(n => n.id));
      const heatCandidates = repo.nodes.listNodes({
        ...scope,
        limit: STOP_THRESHOLD, // 包含最多 exactCount 个待去重的已有命中
        orderBy: 'heat DESC',
        createdAfter: fallbackAfter,
      });
      let added = 0;
      for (const cand of heatCandidates) {
        if (existingIds.has(cand.id)) continue;
        nodes.push(cand);
        relatedNodeIds.add(cand.id);
        added++;
        if (added >= needMore) break;
      }
      if (added > 0) {
        fallbackSteps.push(`heat_fallback=${added}`);
        log.debug(`fallback Step 5: heat 兜底 +${added} 条`);
      }
    }
  }

  // 自动扩展仅用于直接取节点和无过滤浏览。文件、范围及指定起点的遍历结果
  // 已经限定了可返回的集合，再从首条展开会越界并给无关记忆加热。
  const autoExpand = mode === 'node_id' || (mode === 'browse' && !input.type && !wantTags &&
    !input.from_agents?.length && !input.created_after && !input.created_before);
  if (autoExpand && nodes.length > 0 && nodes.length < limit && nodes[0].maturity_score > 0.1
      && getGateStatus(db).features.graph_expansion) {
    const preExpandCount = nodes.length;
    const expanded = expandFromNode(db, nodes[0].id, {
      depth: input.depth ?? 1,
      maxNodes: limit - nodes.length,
      excludeMeta,
      intent: input.intent as Intent | undefined,   // PR-3: input.intent 现为 unknown (deprecated)；PR-4 砍掉透传
    });
    const existingIds = new Set(nodes.map(n => n.id));
    for (const expNode of expanded) {
      if (!existingIds.has(expNode.id) && !(excludeMeta && expNode.is_meta)) {
        nodes.push(expNode);
      }
    }
    if (nodes.length > preExpandCount) {
      log.debug(`图扩展: +${nodes.length - preExpandCount} nodes`);
    }
  }

  // 读即写：给命中节点加热（按排名衰减）
  // 副作用分级处理 (设计 doc §7.4)：
  // - exact_matches: ranked decay (i/exact.length)
  // - related_matches: 固定 +0.02 (related 是工具补的，agent 不一定真读)
  const isRankedResult = usedHybridSearch || (input.from_node != null);
  const exactNodes = nodes.filter(n => !relatedNodeIds.has(n.id));
  const exactCount = exactNodes.length;
  let awakenedCount = 0;
  withRecallHeat(db, preserveUpdated => {
    let exactIdx = 0;
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].heat < 0.1) awakenedCount++;
      let delta: number;
      if (relatedNodeIds.has(nodes[i].id)) {
        // related: 固定 +0.02 (设计 doc §7.4)
        delta = 0.02;
      } else if (isRankedResult && exactCount > 1) {
        // exact 且为 ranked 搜索路径：按 exact 内部排名衰减
        delta = Math.max(0.01, 0.1 * (1 - exactIdx / exactCount));
        exactIdx++;
      } else {
        delta = 0.1;
        exactIdx++;
      }
      repo.nodes.bumpHeat(nodes[i].id, delta, preserveUpdated);
    }
  });
  if (awakenedCount > 0) {
    repo.log.logParamFeedback({
      strategy_name: 'metabolism-params',
      signal_type: 'node_awakening',
      signal_value: -1.0 * (awakenedCount / nodes.length), // 唤醒比例越高 → 衰减可能太快
      context: JSON.stringify({ awakened: awakenedCount, total: nodes.length }),
    });
  }

  // 再巩固(感知读 + 深度读判定) — 仅对 exact_matches 触发 (设计 doc §7.4)
  // related 是降级召回，不算"真命中"，不该触发再巩固。
  let avgScore: number | undefined = undefined;
  if (searchScores) {
    const filteredScores = exactNodes
      .map(n => searchScores!.get(n.id) ?? 0)
      .filter(s => s > 0);
    avgScore = filteredScores.length > 0
      ? filteredScores.reduce((a, b) => a + b, 0) / filteredScores.length
      : undefined;
  }
  // 感知读是尽力而为的增强逻辑,失败不应影响 recall 的主要返回。
  try {
    perceptualReadOnRecall(db, exactNodes, avgScore);
  } catch (err) {
    log.error(`perceptualReadOnRecall failed (recall continues): ${(err as Error).message}`);
  }
  // 深度再巩固需要模型调用:只记录意图,由调度器任务在长驻进程里消费。
  // 不检查 LLM 是否已配置——未配置时消费侧走非模型降级。
  if (exactNodes.length > 0) {
    try {
      enqueueRecallFollowup(db, { kind: 'reconsolidate', nodeIds: exactNodes.map(n => n.id), context: input.context });
    } catch (err) {
      log.warn(`再巩固入队失败 (recall continues): ${(err as Error).message}`);
    }
  }

  // 轻量发散：找一个与结果集语义相关但不在结果中的节点
  let surprises: RecallOutput['surprises'] = undefined
  if (input.include_surprise && nodes.length >= 2) {
    // Find nodes that share neighbors with result nodes but aren't in results
    const resultIds = new Set(nodes.map(n => n.id))
    const candidateIds = new Set<string>()
    for (const node of nodes.slice(0, 3)) {
      const links = repo.links.getLinksForNode(node.id)
      for (const link of links) {
        const targetId = link.from_id === node.id ? link.to_id : link.from_id
        if (!resultIds.has(targetId)) candidateIds.add(targetId)
      }
    }
    // Pick the hottest non-result neighbor as a "surprise"
    if (candidateIds.size > 0) {
      const candidateMap = repo.nodes.getNodesByIds([...candidateIds].slice(0, 5));
      const candidates = [...candidateMap.values()].filter(n => n.heat > 0.01 && !n.archived && !n.is_superseded);
      candidates.sort((a, b) => b.heat - a.heat)
      if (candidates.length > 0) {
        surprises = [{
          insight: `与搜索结果相关但不在结果中的记忆`,
          node_a_id: nodes[0].id,
          node_b_id: candidates[0].id,
          confidence: 0.5,
        }]
      }
    }
  }

  // 构建返回结果（区分 index / detail 模式）
  const recallMode = input.mode ?? 'detail';
  const maxLinksPerNode = Math.max(0, Math.trunc(getParam('recall-search', 'detail_max_links_per_node', 5)));
  const snippetLength = getParam('recall-search', 'index_snippet_length', 80);

  let resultNodes: RecallNode[] | RecallIndexItem[];

  if (recallMode === 'index') {
    // 索引模式：轻量返回,只给标题+ID+snippet
    resultNodes = nodes.map(node => {
      const parsedTags = parseTags(node.tags);
      return {
        id: node.id,
        type: node.type,
        title: pickDisplayTitle(node.title, node.content),
        snippet: node.content.slice(0, snippetLength).replace(/\n/g, ' ').trim(),
        tags: parsedTags,
        heat: node.heat,
        created: node.created,
      } satisfies RecallIndexItem;
    });
  } else {
    // 详情只读取可展示的前几条关联，避免先解析全部链接再逐条读目标。
    // 与 getLinksForNode 一样保留 pending，排除用户拒绝和软删除的链接。
    const readLinks = db.prepare<{ id: string; cap: number }, {
      id: string; type: NodeType; title: string | null; content: string;
      relation: string; strength: number; note: string | null;
    }>(`
      SELECT n.id, n.type, n.title, n.content, l.relation, l.strength, l.note
      FROM links l CROSS JOIN nodes n
        ON n.id = CASE WHEN l.from_id = @id THEN l.to_id ELSE l.from_id END
      WHERE (l.from_id = @id OR l.to_id = @id) AND l.deleted = 0 AND l.status != 'rejected_by_user'
        AND n.archived = 0 AND n.is_superseded = 0 AND n.heat > 0.01
      LIMIT @cap
    `);
    resultNodes = nodes.map(node => {
      const recallLinks: RecallNodeLink[] = readLinks.all({ id: node.id, cap: maxLinksPerNode }).map(row => ({
        to_id: row.id,
        to_title: pickDisplayTitle(row.title, row.content),
        to_type: row.type,
        relation: parseRelations(row.relation),
        strength: row.strength,
        note: row.note ?? undefined,
      }));

      const parsedTags = parseTags(node.tags);
      const tags = parsedTags.length > 0 ? parsedTags : undefined;

      const freshness = computeFreshness(node, recallLinks);

      return {
        id: node.id,
        type: node.type,
        title: pickDisplayTitle(node.title, node.content),
        content: node.content,
        maturity: {
          heat: node.heat,
          refinement: node.refinement,
          connectivity: node.connectivity,
          independence: node.independence,
        },
        links: recallLinks,
        source_ref: node.source_stream ?? undefined,
        tags,
        freshness,
      } satisfies RecallNode;
    });
  }

  // 记录操作（v0.2.77 设计 doc §7.5: 加 4 个 diagnostics 字段）
  const opId = repo.log.logOperation({
    operation: 'recall',
    input_summary: input.query ?? input.node_id ?? input.from_node ?? input.vault_file ?? 'browse',
    context: input.context,
    output_node_ids: nodes.map(n => n.id),
    tool: input.source_tool,
    agent_id: input.agent_id,
    exact_count: exactNodes.length,
    related_count: relatedNodeIds.size,
    fallback_chain: fallbackSteps.length > 0
      ? `exact=${exactCountBeforeFallback} → ${fallbackSteps.join(' → ')}`
      : undefined,
    vector_unavailable: false,  // PR-2/4 已加 timeout，但暂未实施 vector 失败信号上报
  });

  // 策略反馈记录 — was_used 用 exactCount（设计 doc §7.4）
  // 否则 related 凑数会假提升 strategy 学习信号
  repo.log.logStrategyFeedback({
    strategy_name: 'recall-search',
    operation_id: opId,
    was_used: exactCount > 0,
    feedback_signal: exactCount > 0
      ? Math.min(exactCount / limit, 1.0) * 0.5
      : -0.3,
  });

  // 拆 resultNodes 成 exact_matches / related_matches (设计 doc §7)
  const exactMatches: typeof resultNodes = [];
  const relatedMatches: typeof resultNodes = [];
  for (let i = 0; i < nodes.length; i++) {
    if (relatedNodeIds.has(nodes[i].id)) {
      relatedMatches.push(resultNodes[i] as RecallNode & RecallIndexItem);
    } else {
      exactMatches.push(resultNodes[i] as RecallNode & RecallIndexItem);
    }
  }

  // 生成模板摘要（detail 模式才有意义）— legacy 字段
  const summary = recallMode === 'detail'
    ? generateRecallSummary(resultNodes as RecallNode[])
    : `找到 ${resultNodes.length} 条相关记忆（${exactMatches.length} exact + ${relatedMatches.length} related）`;

  // Diagnostics (设计 doc §7)
  const diagnostics: RecallDiagnostics = {
    exact_count: exactMatches.length,
    related_count: relatedMatches.length,
    fallback_chain: fallbackSteps.length > 0
      ? `exact=${exactCountBeforeFallback} → ${fallbackSteps.join(' → ')}`
      : undefined,
    hint: exactMatches.length === 0 && relatedMatches.length === 0
      ? '未找到任何相关记忆。可尝试简化 query（去掉多余关键词）或扩大 time 窗。'
      : (exactMatches.length < TRIGGER_THRESHOLD && fallbackSteps.length > 0
        ? `exact 偏少（${exactMatches.length} 条），已用 fallback chain 补充 related 结果。`
        : undefined),
  };

  log.info(`返回 ${resultNodes.length} 条结果 (exact=${exactMatches.length}/related=${relatedMatches.length}) mode=${recallMode} 耗时=${Date.now() - startTime}ms`);

  // 链接重新验证 — 仅搜索路径 + exact 非空 + 有 query (设计 doc §7.4)
  // related 是工具补的，agent 不一定真读，不该触发链接 revalidate。
  // 只记录意图:模型调用由调度器任务在长驻进程里完成,MCP 进程不直接调模型。
  if (exactMatches.length > 0 && input.query && usedHybridSearch && isLlmConfigured()) {
    try {
      enqueueRecallFollowup(db, { kind: 'link_revalidate', nodeIds: exactNodes.map(n => n.id), query: input.query });
    } catch (err) {
      log.warn(`链接重新验证入队失败 (recall continues): ${(err as Error).message}`);
    }
  }

  return {
    // ── 新版核心字段（设计 doc §7）──
    exact_matches: exactMatches,
    related_matches: relatedMatches,
    diagnostics,
    // ── 旧字段（兼容期保留：nodes 保留旧语义=exact_matches，不混 related，
    //    避免旧调用方看到"质量退化"。新调用方应该读 exact_matches/related_matches）──
    nodes: exactMatches as RecallNode[] | RecallIndexItem[],
    mode: recallMode,
    summary,
    surprises,
  };
}

/**
 * 模板生成 recall 摘要（不依赖 LLM，避免阻塞）
 */
/**
 * 按 vault 相对路径反查节点 ID。
 *
 * 笔记源(logseq/obsidian)同步表的 file_path 列存的是 vault 内相对路径(正斜杠),
 * node_ids 列是该文件消化出的节点 ID JSON 数组。节点表的 source_stream 列存的
 * 是 stream 锚点而非 vault 路径,所以 vault_file 查询必须走这两张同步表。
 *
 * 防御:同步表由笔记源集成懒创建,可能不存在;路径分隔符统一成正斜杠以匹配存储
 * 形式;跨表/跨实例的同一文件 node_ids 去重合并。
 */
function lookupNodeIdsByVaultPath(db: Database.Database, vaultPath: string): string[] {
  const normalized = vaultPath.replace(/\\/g, '/');
  const ids = new Set<string>();
  for (const table of ['logseq_sync', 'obsidian_sync']) {
    try {
      const rows = db.prepare(
        `SELECT node_ids FROM ${table} WHERE file_path = ?`,
      ).all(normalized) as Array<{ node_ids: string | null }>;
      for (const row of rows) {
        if (!row.node_ids) continue;
        try {
          const parsed = JSON.parse(row.node_ids) as unknown;
          if (Array.isArray(parsed)) {
            for (const id of parsed) if (typeof id === 'string') ids.add(id);
          }
        } catch { /* 损坏 JSON,跳过 */ }
      }
    } catch { /* 该同步表不存在(对应笔记源未启用),跳过 */ }
  }
  return [...ids];
}

function generateRecallSummary(nodes: RecallNode[]): string {
  if (nodes.length === 0) return '未找到相关记忆';

  // 统计节点类型
  const typeCounts = new Map<string, number>();
  for (const node of nodes) {
    typeCounts.set(node.type, (typeCounts.get(node.type) ?? 0) + 1);
  }
  const typeDesc = [...typeCounts.entries()]
    .map(([type, count]) => `${count} ${type}`)
    .join(', ');

  // 提取唯一标签
  const allTags = [...new Set(nodes.flatMap(n => n.tags ?? []))];
  const tagDesc = allTags.length > 0 ? `，涉及标签 ${allTags.slice(0, 5).join('、')}` : '';

  // 取前 3 个节点的标题或内容作为主题提示
  const topicHints = nodes.slice(0, 3)
    .map(n => n.title ?? n.content.slice(0, 20).replace(/\n/g, ' ').trim())
    .filter(Boolean);
  const topicDesc = topicHints.length > 0 ? `，主题包括 ${topicHints.join('、')}` : '';

  return `找到 ${nodes.length} 条相关记忆（${typeDesc}）${tagDesc}${topicDesc}`;
}

/**
 * 用 query 的向量相似度对候选节点 rerank
 * 用于 from_node + query 组合路径
 */
async function rerankByQuery(repo: IRepository, readNeighbors: () => BrainNode[], query: string): Promise<BrainNode[]> {
  // 之前 getEmbedding 抛错会直接冒到 recall() 的外层 catch（没有）或者把整个
  // MCP tool call 打回 isError。embedding 故障是尽力而为的 rerank 的前提，
  // 失败时回退到原序而不是让整个 recall 废掉。
  let queryEmbedding: Float32Array | null = null;
  try {
    queryEmbedding = await repo.vectors.embedQuery(query, { timeoutMs: EMBEDDING_RECALL_TIMEOUT_MS });
  } catch (err) {
    log.warn(`rerankByQuery getEmbedding 失败，回退到原序: ${err instanceof Error ? err.message : String(err)}`);
  }
  // 即使重排降级，等待期间归档、退休或删除的节点也不能返回或加热。
  const nodes = readNeighbors();
  if (!queryEmbedding || !repo.vectors.isQueryCurrent(queryEmbedding)) return nodes; // embedding 不可用，保持原序

  const scored: Array<{ node: BrainNode; similarity: number }> = [];
  for (const node of nodes) {
    const nodeEmbedding = repo.vectors.getVectorForNode(node.id,vectorSpace(queryEmbedding));
    if (!nodeEmbedding) {
      // 没有 embedding 的节点放到末尾，给一个低分
      scored.push({ node, similarity: -1 });
      continue;
    }
    // 计算 L2 距离然后转余弦相似度
    if (queryEmbedding.length !== nodeEmbedding.length) {
      scored.push({ node, similarity: -1 });
      continue;
    }
    let sumSq = 0;
    for (let i = 0; i < queryEmbedding.length; i++) {
      const diff = queryEmbedding[i] - nodeEmbedding[i];
      sumSq += diff * diff;
    }
    scored.push({ node, similarity: l2DistanceToSimilarity(Math.sqrt(sumSq)) });
  }

  if(!repo.vectors.isQueryCurrent(queryEmbedding))return nodes;
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.map(s => s.node);
}
