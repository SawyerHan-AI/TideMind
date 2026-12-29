import { ipcMain } from 'electron'
import type Database from 'better-sqlite3'
import { parseTags } from '@server/db/nodes.js'

interface CountRow {
  cnt: number
}

interface TokenUsageTotals {
  input_tokens: number
  output_tokens: number
  thinking_tokens: number
  estimated_cost: number
  call_count: number
  unpriced_call_count: number | null
  is_partial?: boolean
}

/**
 * tag_usage 物化表 + 维护它的 trigger 只由 daemon ensureSchema 建,daemon 延迟启动。
 * 全新安装首启窗口期(client 先建库、daemon 未跑)tag_usage 还不存在,裸查会抛
 * "no such table" → IPC reject。这里对"缺表"降级返回 fallback,其余错误照常抛出
 * (不吞 SQLITE_BUSY / CORRUPT)。最小方案:只读路径降级,不在 client 复制 daemon
 * 全量 schema(复制表却没 trigger 会得到永远空的物化表,反而更糟)。
 */
function queryTolerateMissingTable<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch (err) {
    if (/no such table/i.test((err as Error).message)) return fallback
    throw err
  }
}

// 每个 handler 只保留上一次已提交的结果。与 data-watcher 一样，用同一快照
// 检查本连接写入、其他连接提交和 DDL。按 UTC 日失效，避免七日窗口跨天过期。
function statsSnapshot<T>(db: Database.Database, read: (today: string) => T): () => T {
  let cached: { revision: string; today: string; value: T } | undefined
  const query = db.transaction((cacheable: boolean) => {
    const [revision, today] = db.prepare(`
      SELECT total_changes() || ':' || data_version || ':' || schema_version, date('now')
      FROM pragma_data_version, pragma_schema_version
    `).raw().get() as [string, string]
    if (cacheable && cached?.revision === revision && cached.today === today) return cached
    return { revision, today, value: read(today) }
  })
  return () => {
    // 外层事务可能回滚，且回滚不会复原 total_changes。
    const cacheable = !db.inTransaction
    const result = query(cacheable)
    if (cacheable) cached = result
    return result.value
  }
}

export function registerStatsHandlers(db: Database.Database): void {
  ipcMain.handle('stats:overview', statsSnapshot(db, today => {
    const byType = db.prepare(
      'SELECT type, COUNT(*) as cnt FROM nodes WHERE heat > 0.01 GROUP BY type'
    ).all() as Array<{ type: string; cnt: number }>
    const totalNodes = byType.reduce((sum, row) => sum + row.cnt, 0)
    // Top tags(perf-optimization-2026-05-17 P1-2):原本 SELECT tags FROM
    // nodes WHERE heat > 0.01 + JS JSON.parse 全表聚合,万节点下数百 ms。
    // 改读 tag_usage 物化表(由 trigger 实时维护),毫秒级。
    const byTag = queryTolerateMissingTable(() => db.prepare(`
      SELECT tag, node_count AS cnt
      FROM tag_usage
      WHERE node_count > 0
      ORDER BY node_count DESC
      LIMIT 10
    `).all(), [] as unknown[])
    const recallCount = (db.prepare("SELECT COUNT(*) as cnt FROM operation_log WHERE operation = 'recall'").get() as CountRow).cnt

    // 最近 7 天节点增长
    const recentCounts = db.prepare(`
      SELECT date(created) as date, COUNT(*) as count
      FROM nodes
      WHERE created > date(?, '-7 days')
      GROUP BY date(created)
      ORDER BY date
    `).all(today)

    // 链接按主要 relation 类型分布（relation 是 JSON 数组，提取第一个元素的 type）
    const linksByRelation = db.prepare(`
      SELECT CASE WHEN json_valid(raw) THEN json_extract(raw, '$[0].type') END AS relation, SUM(n) AS cnt
      FROM (
        SELECT relation AS raw, COUNT(*) AS n FROM links NOT INDEXED
        WHERE status='confirmed' AND deleted=0 GROUP BY relation
      )
      GROUP BY 1 ORDER BY cnt DESC
    `).all() as Array<{ relation: unknown; cnt: number }>
    // 分组也包含 relation 缺失或损坏的链接，不必再次扫描全部已确认链接。
    const linkCount = linksByRelation.reduce((sum, row) => sum + row.cnt, 0)

    // 链接按状态分布
    const pending = (db.prepare("SELECT COUNT(*) as cnt FROM links WHERE status = 'pending' AND deleted = 0").get() as CountRow).cnt
    const linksByStatus = { confirmed: linkCount, pending }

    // 再巩固统计
    const reconsolidateCount = (db.prepare(
      "SELECT COUNT(*) as cnt FROM node_versions WHERE change_reason LIKE '%reconsolidat%'"
    ).get() as CountRow).cnt
    const avgVersionRow = db.prepare(
      'SELECT AVG(version) as avg FROM nodes NOT INDEXED WHERE heat > 0.01'
    ).get() as { avg: number | null }
    const avgVersion = Math.round((avgVersionRow?.avg ?? 1) * 100) / 100

    return { totalNodes, byType, byTag, linkCount, recallCount, recentCounts, linksByRelation, linksByStatus, reconsolidateCount, avgVersion }
  }))

  ipcMain.handle('stats:gates', () => {
    const nodeCount = (db.prepare('SELECT COUNT(*) as cnt FROM nodes WHERE heat > 0.01').get() as CountRow).cnt
    const linkCount = (db.prepare("SELECT COUNT(*) as cnt FROM links WHERE status = 'confirmed' AND deleted = 0").get() as CountRow).cnt
    const recallCount = (db.prepare("SELECT COUNT(*) as cnt FROM operation_log WHERE operation = 'recall'").get() as CountRow).cnt

    return {
      node_count: nodeCount,
      link_count: linkCount,
      recall_count: recallCount,
      features: {
        basic_digest: true,
        bm25_search: true,
        vector_search: nodeCount >= 50,
        graph_expansion: nodeCount >= 100 && linkCount >= 50,
        crystal_generation: nodeCount >= 200,
        divergent_scan: nodeCount >= 500,
      }
    }
  })

  ipcMain.handle('stats:maintenance', () => {
    // 对齐 scheduler.ts 统一 key: `last_task_{id}`,毫秒数字字符串
    // (不再读旧的 last_{daily|weekly}_maintenance —— 后者自 2026-04-21 起
    //  无人写入, claimMaintenance / needsWeeklyMaintenance 已删除)。
    //
    // 旧 daily 概念 → synaptic-decay (每日衰减,24h interval)
    // 旧 weekly 概念 → divergent-scan (每周发散扫描,7d interval,最具代表性)
    //
    // API 形状保持为 ISO 字符串以兼容 preload 类型,存储的毫秒值在这里转换。
    const toIso = (row: { value: string } | undefined): string | null => {
      if (!row?.value) return null
      // 毫秒数字字符串 → ISO (新格式)
      if (/^\d+$/.test(row.value)) {
        const ms = Number(row.value)
        return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
      }
      // 兼容旧 ISO 字符串(历史 learning2/3 若还是旧格式,不强制迁移)
      return row.value
    }
    const daily = db.prepare("SELECT value FROM metadata WHERE key = 'last_task_synaptic-decay'").get() as { value: string } | undefined
    const weekly = db.prepare("SELECT value FROM metadata WHERE key = 'last_task_divergent-scan'").get() as { value: string } | undefined
    const l2 = db.prepare("SELECT value FROM metadata WHERE key = 'last_task_learning2'").get() as { value: string } | undefined
    const l3 = db.prepare("SELECT value FROM metadata WHERE key = 'last_task_learning3'").get() as { value: string } | undefined
    const l3Report = db.prepare("SELECT value FROM metadata WHERE key = 'last_learning3_report'").get() as { value: string } | undefined
    return {
      lastDaily: toIso(daily),
      lastWeekly: toIso(weekly),
      lastLearning2: toIso(l2),
      lastLearning3: toIso(l3),
      lastL3ReportId: l3Report?.value ?? null,
    }
  })

  ipcMain.handle('stats:evolution', () => {
    // 获取进化相关的统计
    const nodeCount = (db.prepare('SELECT COUNT(*) as cnt FROM nodes WHERE heat > 0.01').get() as CountRow).cnt
    const recallCount = (db.prepare("SELECT COUNT(*) as cnt FROM operation_log WHERE operation = 'recall'").get() as CountRow).cnt
    const feedbackCount = (db.prepare('SELECT COUNT(*) as cnt FROM strategy_feedback').get() as CountRow).cnt

    // 按策略分组的反馈
    const feedbackByStrategy = db.prepare(`
      SELECT strategy_name as strategy, AVG(feedback_signal) as avg_signal, COUNT(*) as cnt
      FROM strategy_feedback GROUP BY strategy_name ORDER BY cnt DESC
    `).all()

    // A/B 测试状态
    const variants = db.prepare(
      "SELECT key, value FROM metadata WHERE key LIKE 'learning2:variant:%'"
    ).all() as Array<{ key: string; value: string }>

    const activeTests = variants.map(v => {
      try {
        const data = JSON.parse(v.value)
        return {
          strategy: v.key.replace('learning2:variant:', ''),
          status: data.status,
          variant_id: data.variant_id,
          testing_operations: data.testing_operations ?? 0,
        }
      } catch { return null }
    }).filter(Boolean)

    return {
      learning2_ready: nodeCount >= 500 && recallCount >= 200,
      learning3_ready: false, // 需要 L2 运行 3+ 月
      nodeCount,
      recallCount,
      feedbackCount,
      feedbackByStrategy,
      activeTests,
    }
  })

  // 共用:补全 7 天空隙的辅助
  const fillDays = (today: string, sparse: Array<{ date: string; count: number }>): Array<{ date: string; count: number }> => {
    const map = new Map(sparse.map(d => [d.date, d.count]))
    const result: Array<{ date: string; count: number }> = []
    for (let i = 6; i >= 0; i--) {
      const d = new Date(today)
      d.setUTCDate(d.getUTCDate() - i)
      const key = d.toISOString().slice(0, 10)
      result.push({ date: key, count: map.get(key) ?? 0 })
    }
    return result
  }

  // perf-optimization-2026-05-17 P1-3:Dashboard 切片化。
  // 原 stats:dashboard 一个 handler 串行做 8+ 条 SQL,Dashboard 必须等
  // 全部结果才能渲染首屏(其中 recentTags 全表 JSON.parse 在万节点下
  // 500-1000ms,堵住整个 IPC)。
  //
  // 切成 3 个独立 handler,renderer 并发拉、各自 loading 状态:
  // - dashboard-metrics:复用七天统计中的当日计数
  // - dashboard-activity:timeline UNION(10-100ms)
  // - dashboard-tags:按标签汇总使用次数和最近创建时间

  ipcMain.handle('stats:dashboard-metrics', db.transaction(() => {
    const totalMemories = (db.prepare('SELECT COUNT(*) as cnt FROM nodes WHERE heat > 0.01').get() as CountRow).cnt
    // SQLite 的 date() 按 UTC 归日。当日已包含在趋势中，无需再把每条历史
    // 时间戳转换一遍。四组查询共用一个快照和日期，跨午夜也保持一致。
    const today = db.prepare("SELECT date('now')").pluck().get() as string
    // The heat condition rejects almost no rows. Prefer the short created range.
    const memoryTrendRaw = db.prepare(`
      SELECT date(created) as date, COUNT(*) as count
      FROM nodes WHERE +heat > 0.01 AND created > date(?, '-7 days')
      GROUP BY date(created) ORDER BY date
    `).all(today) as Array<{ date: string; count: number }>

    const digestTrendRaw = db.prepare(`
      SELECT date(created) as date, COUNT(*) as count
      FROM operation_log WHERE operation = 'digest' AND created > date(?, '-7 days')
      GROUP BY date(created) ORDER BY date
    `).all(today) as Array<{ date: string; count: number }>

    const linkTrendRaw = db.prepare(`
      SELECT date(created) as date, COUNT(*) as count
      FROM links WHERE status = 'confirmed' AND deleted = 0 AND created > date(?, '-7 days')
      GROUP BY date(created) ORDER BY date
    `).all(today) as Array<{ date: string; count: number }>

    const recallTrendRaw = db.prepare(`
      SELECT date(created) as date, COUNT(*) as count
      FROM operation_log WHERE operation = 'recall' AND created > date(?, '-7 days')
      GROUP BY date(created) ORDER BY date
    `).all(today) as Array<{ date: string; count: number }>

    const memoryTrend = fillDays(today, memoryTrendRaw)
    const digestTrend = fillDays(today, digestTrendRaw)
    const linkTrend = fillDays(today, linkTrendRaw)
    const recallTrend = fillDays(today, recallTrendRaw)
    return {
      totalMemories,
      todayDigests: digestTrend.at(-1)!.count,
      todayNewLinks: linkTrend.at(-1)!.count,
      todayRecalls: recallTrend.at(-1)!.count,
      memoryTrend,
      digestTrend,
      linkTrend,
      recallTrend,
    }
  }))

  ipcMain.handle('stats:dashboard-activity', () => {
    return db.prepare(`
      SELECT * FROM (
        SELECT id,
          CASE type
            WHEN 'input' THEN 'memory'
            WHEN 'metabolism' THEN
              CASE subtype
                WHEN 'pending_link_review' THEN 'think_associate'
                WHEN 'conflict_detection' THEN 'think_associate'
                WHEN 'refine_links' THEN 'think_associate'
                WHEN 'link_classify' THEN 'think_associate'
                WHEN 'divergent_scan' THEN 'think_emerge'
                WHEN 'crystal_update' THEN 'think_emerge'
                WHEN 'keystone_identification' THEN 'think_emerge'
                WHEN 'split_merge' THEN 'think_emerge'
                WHEN 'tag_promote' THEN 'think_emerge'
                WHEN 'reconsolidation' THEN 'output'
                ELSE 'memory'
              END
            WHEN 'deep_processing' THEN 'think_emerge'
            ELSE type
          END as type,
          subtype, title, node_ids, created
        FROM (SELECT * FROM timeline_events WHERE type != 'config' ORDER BY created DESC, id LIMIT 20)
        UNION ALL
        SELECT id,
          CASE operation
            WHEN 'recall' THEN 'output'
            WHEN 'prepare' THEN 'output'
            ELSE 'memory'
          END as type,
          operation as subtype,
          CASE operation
            WHEN 'digest' THEN '{"key":"digest"}'
            WHEN 'recall' THEN '{"key":"recall"}'
            WHEN 'prepare' THEN '{"key":"prepare"}'
            ELSE operation
          END as title,
          output_node_ids as node_ids,
          created
        FROM (SELECT * FROM operation_log ORDER BY created DESC, id LIMIT 20)
        UNION ALL
        SELECT nv.id, 'output' as type, 'reconsolidation' as subtype,
          '{"key":"reconsolidation"}' as title,
          json_array(nv.node_id) as node_ids,
          nv.changed_at as created
        FROM (SELECT id, node_id, changed_at FROM node_versions ORDER BY changed_at DESC, id LIMIT 20) nv
      ) AS combined
      WHERE type != 'config'
      ORDER BY created DESC LIMIT 20
    `).all()
  })

  ipcMain.handle('stats:dashboard-tags', statsSnapshot(db, () => {
    type TagActivity = { tag: string; count: number; lastActivity: string }
    const tagAgg = new Map<string, TagActivity>()
    // 分批跨过 SQLite/JS 边界，避免逐行迭代开销和一次性载入所有标签。
    // 首批包含负 rowid；后续用完整 64 位游标继续同一个读快照。
    const batchSize = 1024
    const tags = db.prepare(`
      SELECT rowid, tags, created FROM nodes WHERE rowid > ? AND tags IS NOT NULL
        AND COALESCE(archived, 0) = 0 AND COALESCE(is_superseded, 0) = 0
      ORDER BY rowid LIMIT ?
    `).raw().safeIntegers()
    let cursor: number | bigint = -Infinity
    for (;;) {
      const rows = tags.all(cursor, batchSize) as Array<[bigint, string, string]>
      for (const [, raw, created] of rows) {
        for (const tag of parseTags(raw)) {
          if (typeof tag !== 'string' || !tag.length) continue
          const previous = tagAgg.get(tag)
          if (previous) {
            previous.count++
            if (created > previous.lastActivity) previous.lastActivity = created
          } else {
            tagAgg.set(tag, { tag, count: 1, lastActivity: created })
          }
        }
      }
      if (rows.length < batchSize) break
      cursor = rows.at(-1)![0]
    }

    const coreTagRows = db.prepare(`
      SELECT COALESCE(NULLIF(title, ''), content) FROM nodes INDEXED BY idx_nodes_is_tag
      WHERE is_tag=1 AND heat>0.01 AND archived=0 AND is_superseded=0
    `).pluck().all() as string[]
    const coreTagSet = new Set(coreTagRows.map(tag => tag.trim()))

    // 同分时核心在前，同组沿用 SQLite BINARY 顺序。每个标签只编码一次，
    // 非核心只维护前 10 名，避免为大量同分长尾标签反复编码、全量排序。
    type RankedTag = { row: TagActivity; isCore: boolean; key: Buffer }
    const compare = (a: RankedTag, b: RankedTag) =>
      b.row.count - a.row.count || Number(b.isCore) - Number(a.isCore) || a.key.compare(b.key)
    const core: RankedTag[] = []
    const top: RankedTag[] = []
    const limit = 10
    for (const row of tagAgg.values()) {
      const item = { row, isCore: coreTagSet.has(row.tag), key: Buffer.from(row.tag) }
      if (item.isCore) core.push(item)
      else if (top.length < limit || compare(item, top[limit - 1]) < 0) {
        top.push(item)
        top.sort(compare)
        if (top.length > limit) top.pop()
      }
    }
    return [...core, ...top].sort(compare).map(({ row, isCore }) => ({ ...row, isCore }))
  }))

  ipcMain.handle('stats:usage', () => {
    const operationsByType = db.prepare(
      'SELECT operation, COUNT(*) as cnt FROM operation_log GROUP BY operation'
    ).all()

    const dailyCounts = db.prepare(`
      SELECT date(created) as date, operation, COUNT(*) as cnt
      FROM operation_log
      WHERE created > date('now', '-30 days')
      GROUP BY date(created), operation
    `).all()

    return { operationsByType, dailyCounts }
  })

  ipcMain.handle('stats:token-usage', () => {
    try {
      // 全局汇总（不限时间范围）
      const totals = db.prepare(`
        SELECT
          COALESCE(SUM(input_tokens), 0) as input_tokens,
          COALESCE(SUM(output_tokens), 0) as output_tokens,
          COALESCE(SUM(thinking_tokens), 0) as thinking_tokens,
          COALESCE(SUM(estimated_cost), 0) as estimated_cost,
          COUNT(*) as call_count,
          SUM(CASE
            WHEN estimated_cost IS NULL
             AND COALESCE(estimated_cost_kind, 'unavailable') != 'not_applicable'
            THEN 1 ELSE 0 END
          ) as unpriced_call_count
        FROM llm_usage_log
      `).get() as TokenUsageTotals
      totals.is_partial = Number(totals.unpriced_call_count ?? 0) > 0

      // 按操作分组的调用次数（用于汇总卡片 hover）
      const countByOperation = db.prepare(`
        SELECT operation, COUNT(*) as cnt, COALESCE(SUM(estimated_cost), 0) as cost
        FROM llm_usage_log
        GROUP BY operation
      `).all()

      // 最近10天按模型聚合（趋势图）
      const dailyByModel = db.prepare(`
        SELECT date(created) as date, model,
          SUM(input_tokens) as input_tokens,
          SUM(output_tokens) as output_tokens,
          SUM(thinking_tokens) as thinking_tokens,
          COALESCE(SUM(estimated_cost), 0) as estimated_cost
        FROM llm_usage_log
        WHERE created > date('now', '-10 days')
        GROUP BY date(created), model
        ORDER BY date(created)
      `).all()

      // 最近10天按操作聚合（趋势图）
      const dailyByOperation = db.prepare(`
        SELECT date(created) as date, operation,
          SUM(input_tokens) as input_tokens,
          SUM(output_tokens) as output_tokens,
          SUM(thinking_tokens) as thinking_tokens,
          COALESCE(SUM(estimated_cost), 0) as estimated_cost
        FROM llm_usage_log
        WHERE created > date('now', '-10 days')
        GROUP BY date(created), operation
        ORDER BY date(created)
      `).all()

      const byConnectionAndSource = db.prepare(`
        SELECT
          connection_id,
          COALESCE(connection_name_snapshot, '—') as connection_name,
          COALESCE(source_type, 'unknown') as source_type,
          COUNT(*) as call_count,
          COALESCE(SUM(
            input_tokens + output_tokens
          ), 0) as total_tokens,
          SUM(estimated_cost) as estimated_cost,
          SUM(CASE
            WHEN estimated_cost IS NULL
             AND COALESCE(estimated_cost_kind, 'unavailable') != 'not_applicable'
            THEN 1 ELSE 0 END
          ) as unpriced_call_count
        FROM llm_usage_log
        GROUP BY connection_id, connection_name_snapshot, source_type
        ORDER BY call_count DESC, connection_name ASC
      `).all()

      return { totals, countByOperation, dailyByModel, dailyByOperation, byConnectionAndSource }
    } catch {
      return {
        totals: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, estimated_cost: 0, call_count: 0 },
        countByOperation: [],
        dailyByModel: [],
        dailyByOperation: [],
      }
    }
  })

  // 带日期筛选的操作统计 + 明细（支持分页）
  ipcMain.handle('stats:token-usage-filtered', (_event, filter: { after?: string; before?: string; limit?: number; offset?: number }) => {
    try {
      const conditions: string[] = []
      const params: string[] = []

      if (filter.after) {
        conditions.push('created >= ?')
        params.push(filter.after)
      }
      if (filter.before) {
        conditions.push('created < ?')
        params.push(filter.before)
      }

      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

      // 按操作分组统计
      const operationStats = db.prepare(`
        SELECT operation, COUNT(*) as cnt,
          SUM(input_tokens) as input_tokens,
          SUM(output_tokens) as output_tokens,
          SUM(thinking_tokens) as thinking_tokens,
          COALESCE(SUM(estimated_cost), 0) as estimated_cost,
          SUM(CASE
            WHEN estimated_cost IS NULL
             AND COALESCE(estimated_cost_kind, 'unavailable') != 'not_applicable'
            THEN 1 ELSE 0 END
          ) as unpriced_call_count
        FROM llm_usage_log
        ${where}
        GROUP BY operation
        ORDER BY cnt DESC
      `).all(...params)

      // 明细总数
      const totalRow = db.prepare(`
        SELECT COUNT(*) as cnt FROM llm_usage_log ${where}
      `).get(...params) as { cnt: number }
      const totalLogs = totalRow.cnt

      // 明细日志（分页）
      const limit = filter.limit ?? 100
      const offset = filter.offset ?? 0
      const recentLogs = db.prepare(`
        SELECT id, model, operation, input_tokens, output_tokens, thinking_tokens,
          cached_input_tokens, reasoning_tokens, estimated_cost,
          provider_type, connection_id, connection_name_snapshot as connection_name,
          source_type, billing_mode, estimated_cost_kind, pricing_table_version,
          invocation_outcome, created
        FROM llm_usage_log
        ${where}
        ORDER BY created DESC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset)

      return { operationStats, recentLogs, totalLogs }
    } catch {
      return { operationStats: [], recentLogs: [], totalLogs: 0 }
    }
  })
}
