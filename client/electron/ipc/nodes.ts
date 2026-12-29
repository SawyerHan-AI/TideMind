import { ipcMain, BrowserWindow } from 'electron'
import crypto from 'node:crypto'
import type Database from 'better-sqlite3'
import { deleteLink, parseRelations } from '@server/db/links.js'
import { parseTags } from '@server/db/nodes.js'
import { archiveNodeWithVectors } from '@server/db/node-lifecycle.js'
import {
  readStructureHolesCache,
  writeStructureHolesCache,
} from '@server/graph/structure-holes.js'
import { runStructureHolesInWorker } from '../workers/structure-holes-runner.js'
import { createLogger } from '@server/utils/logger.js'
import { now } from '@server/utils/time.js'
import { safeParseJsonArray } from '@server/utils/json-safe.js'
import { tokenizeQuery, buildFts5Query } from '@server/db/fts.js'
import { getLocalGeneration } from '@server/metabolism/generation-decay.js'
import {
  type NodesListFilterInput,
  parseNodeId,
  parseNodesListFilter,
  parsePathArgs,
  parseSearchLimit,
  parseSearchQuery,
  parseTagText,
} from './_schemas.js'

const log = createLogger('ipc-nodes')

/**
 * structureHoles 缓存缺失时的后台预热(2026-05-20 Audit E-1 / 2026-05-21 v0.2.74 CRITICAL #1)。
 *
 * 原 IPC handler 在 cache miss 时同步跑 O(E²/V) CTE,万节点级用户主进程秒到分钟级阻塞。
 * 之前用 setImmediate 把它挪到下一个 tick,但 better-sqlite3 是同步 API,主线程依然冻结。
 *
 * v0.2.74:改走 worker thread(runStructureHolesInWorker)——worker 在另一个线程跑同步
 * SQL,主线程 event loop 空闲,UI 不冻。worker 自带 single-flight 去重(跟 daemon tick 共享),
 * 不再需要本地 inflight flag。算完主线程做轻量单行 UPSERT 写缓存 + emit 'data-changed'。
 * worker 失败只 log + skip(IPC 这轮返回空,下次访问读旧缓存或再触发),不崩溃。
 */
const preheating = new WeakSet<Database.Database>()

function schedulePreheatStructureHoles(db: Database.Database): void {
  if (preheating.has(db)) return
  preheating.add(db)
  runStructureHolesInWorker(db)
    .then(holes => {
      if (!db.open) return
      writeStructureHolesCache(db, holes)
      log.info(`structure holes preheat done (${holes.length} holes)`)
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('data-changed', { scopes: ['structure-holes'] })
        }
      }
    })
    .catch(err => {
      log.warn(`structure holes preheat failed: ${(err as Error).message}`)
    })
    .finally(() => preheating.delete(db))
}

/** 派生分类 → 维度条件 SQL（维度化迁移后前端发送派生分类名） */
function applyTypeFilter(type: string, conditions: string[], params: unknown[]): void {
  // 派生分类筛选排除未标注节点（refinement=0 的"待分类"只在全部视图显示）
  const annotated = 'refinement > 0'
  switch (type) {
    case 'record':
      conditions.push(`${annotated} AND specificity > 0.5 AND subjectivity <= 0.5 AND actuality >= 0.4`); break
    case 'knowledge':
      conditions.push(`${annotated} AND specificity <= 0.5 AND subjectivity <= 0.5 AND actuality >= 0.4`); break
    case 'belief':
      conditions.push(`${annotated} AND subjectivity > 0.5 AND actuality >= 0.4`); break
    case 'hypothesis':
      conditions.push(`${annotated} AND subjectivity <= 0.5 AND actuality < 0.4`); break
    case 'intention':
      conditions.push(`${annotated} AND subjectivity > 0.5 AND actuality < 0.4`); break
    default:
      conditions.push('type = ?'); params.push(type)
  }
}

/** 转义 LIKE 的转义符和通配符。标签先按库内 JSON 字面量编码。 */
function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, '\\$&')}%`
}

/** 列表和图谱种子使用完全相同的筛选条件。 */
function nodeFilter(filter: NodesListFilterInput) {
  const conditions = filter.archived ? ['archived = 1'] : ['archived = 0', 'is_superseded = 0']
  const params: unknown[] = []
  if (filter.type) applyTypeFilter(filter.type, conditions, params)
  if (filter.search) {
    conditions.push("content LIKE ? ESCAPE '\\'")
    params.push(likeContains(filter.search))
  }
  if (filter.heatMin !== undefined) {
    conditions.push('heat >= ?')
    params.push(filter.heatMin)
  }
  if (filter.heatMax !== undefined) {
    conditions.push('heat <= ?')
    params.push(filter.heatMax)
  }
  if (filter.createdAfter) {
    conditions.push('created > ?')
    params.push(filter.createdAfter)
  }
  if (filter.createdBefore) {
    conditions.push('created < ?')
    params.push(filter.createdBefore)
  }
  for (const tag of filter.tags ?? []) {
    conditions.push("tags LIKE ? ESCAPE '\\'")
    params.push(likeContains(JSON.stringify(tag)))
  }
  return { where: `WHERE ${conditions.join(' AND ')}`, params }
}

// 图谱的一次查询可返回数万行。按同一模板将 SQLite 的数组还原成普通对象，
// 减少 V8 堆占用和 IPC 序列化开销。列名及顺序以查询为准，保留旧库的附加列。
function readGraphRows<Row extends object>(db: Database.Database, sql: string, ...params: unknown[]): Row[] {
  const stmt = db.prepare(sql).raw()
  const rows = stmt.all(...params) as unknown[][]
  if (!rows.length) return []
  const columns = stmt.columns().map(column => column.name)
  const template = Object.fromEntries(columns.map(name => [name, null]))
  return rows.map(values => {
    const row: Record<string, unknown> = { ...template }
    for (let i = 0; i < columns.length; i++) row[columns[i]] = values[i]
    return row as Row
  })
}

// 大量标签边的关系完全相同。每次 IPC 只缓存少量可浅拷贝的单条关系，
// 每条边仍有独立的数组和对象，扩展字段及旧记录沿用原解析方式。
function createRelationParser() {
  const singles = new Map<string, { type: string; confidence: number }>()
  return (raw: unknown): unknown => {
    if (typeof raw !== 'string') return raw
    const cached = singles.get(raw)
    if (cached) return [{ ...cached }]
    let value: unknown
    try { value = JSON.parse(raw) } catch { return raw }
    if (singles.size < 128 && Array.isArray(value) && value.length === 1) {
      const item = value[0]
      if (typeof item?.type === 'string' && typeof item.confidence === 'number' && Object.keys(item).length === 2) {
        singles.set(raw, item)
      }
    }
    return value
  }
}

export function registerNodeHandlers(db: Database.Database): void {
  ipcMain.handle('nodes:list', db.transaction((_e, rawFilter: unknown) => {
    const parsedFilter = parseNodesListFilter(rawFilter)
    if (!parsedFilter.ok) return parsedFilter.error
    const filter = parsedFilter.data
    const { where, params } = nodeFilter(filter)
    const VALID_SORT_COLS = new Set(['created', 'heat', 'refinement', 'connectivity', 'independence', 'maturity_score', 'id', 'type']);
    const VALID_SORT_DIRS = new Set(['ASC', 'DESC']);
    const safeSortBy = VALID_SORT_COLS.has(filter.sortBy!) ? filter.sortBy! : 'created';
    const safeSortDir = VALID_SORT_DIRS.has(filter.sortDir?.toUpperCase() ?? '') ? filter.sortDir!.toUpperCase() : 'DESC';
    // 默认列表若从热度索引取所有活跃节点再排序，每页都要读全库。按时间直接
    // 定位页面，时间相同时保留原 active_heat 索引的热度及 rowid 顺序。
    // 有日期边界或已做过 ANALYZE 的库走原计划，其同分顺序可能来自其他索引。
    const recent = safeSortBy === 'created' && !filter.archived && !filter.type && !filter.tags
      && !filter.search && !filter.createdAfter && !filter.createdBefore && db.prepare(`
        SELECT 1 FROM sqlite_schema WHERE name='idx_nodes_created'
          AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name='sqlite_stat1')
      `).get()
    const index = recent ? 'INDEXED BY idx_nodes_created' : ''
    const order = `${safeSortBy} ${safeSortDir}${recent ? ', heat DESC, rowid' : ''}`
    const limit = filter.limit ?? 30
    const offset = filter.offset ?? 0

    const total = (db.prepare(`SELECT COUNT(*) as cnt FROM nodes ${where}`).get(...params) as { cnt: number }).cnt
    const nodes = offset >= total ? [] : db.prepare(
      `SELECT * FROM nodes ${index} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`
    ).all(...params, limit, offset)

    return { nodes, total }
  }))

  ipcMain.handle('nodes:get', (_e, id: unknown) => {
    const parsedId = parseNodeId(id)
    if (!parsedId.ok) return parsedId.error
    const nodeId = parsedId.data
    const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId)
    if (!node) return null

    // 过滤掉用户已拒绝的 tagged 链接（rejected_by_user 状态保留在 DB 作反馈痕迹，但不再展示）
    const links = readGraphRows<Record<string, unknown> & { target_content_preview: string | null }>(db, `
      SELECT l.*, substr(t.content, 1, 80) AS target_content_preview, t.title AS target_title,
             COALESCE(t.type, '') AS target_type
      FROM links l
      LEFT JOIN nodes t ON t.id = CASE WHEN l.from_id = @id THEN l.to_id ELSE l.from_id END
      WHERE (l.from_id = @id OR l.to_id = @id) AND l.status != 'rejected_by_user' AND l.deleted = 0
    `, { id: nodeId })
    const versions = db.prepare('SELECT * FROM node_versions WHERE node_id = ? ORDER BY version DESC').all(nodeId)

    const parseRelation = createRelationParser()
    for (const link of links) {
      // SQLite substr 按码点，原 IPC 按 UTF-16 截取，保留后者的预览长度。
      link.target_content_preview = (link.target_content_preview ?? '').slice(0, 80)
      link.direction = link.from_id === nodeId ? 'outgoing' : 'incoming'
      link.relation = parseRelation(link.relation)
    }

    return { node, links, versions }
  })

  ipcMain.handle('nodes:search', (_e, query: unknown, limit: unknown) => {
    const parsedQuery = parseSearchQuery(query)
    if (!parsedQuery.ok) return parsedQuery.error
    const parsedLimit = parseSearchLimit(limit)
    if (!parsedLimit.ok) return parsedLimit.error
    const safeLimit = parsedLimit.data
    try {
      // FTS5 搜索。复用 @server/db/fts.js 的 tokenizeQuery + buildFts5Query(默认 OR),
      // 避免本地手搓 `"a" "b"` 的隐式 AND——多词必 0 召回(2026-05-22 事故,recall 路径
      // 已修,Brain Explorer 这条曾被遗漏)。注意只复用 query 构造器,不调 searchFTS:
      // searchFTS 只返回 {id,content,rank} 且额外过滤 heat>0.01,会破坏 ListView 字段。
      const ftsQuery = buildFts5Query(tokenizeQuery(parsedQuery.data, 'or'))
      if (!ftsQuery) return { nodes: [], total: 0 }
      const nodes = db.prepare(`
        SELECT nodes.* FROM nodes_fts
        JOIN nodes ON nodes.rowid = nodes_fts.rowid
        WHERE nodes_fts MATCH ? AND nodes.archived = 0 AND nodes.is_superseded = 0
        ORDER BY bm25(nodes_fts, 5.0, 1.0, 2.0)
        LIMIT ?
      `).all(ftsQuery, safeLimit)

      return { nodes, total: nodes.length, searchMode: 'fts5' }
    } catch (err) {
      // F9 (audit-8): fallback LIKE,但要告诉调用方走的是降级路径 + log 出 FTS5 失败原因。
      // 之前完全静默,UI 看到的搜索结果按 heat 排序(LIKE)和按 bm25 排序(FTS5)
      // 体验完全不同,但没有任何信号告诉运维"为什么排序怪",查起来全靠猜。
      log.warn(`nodes:search FTS5 失败,fallback LIKE: ${(err as Error).message}`)
      const nodes = db.prepare(
        "SELECT * FROM nodes WHERE content LIKE ? ESCAPE '\\' AND archived = 0 AND is_superseded = 0 ORDER BY heat DESC LIMIT ?"
      ).all(likeContains(parsedQuery.data), safeLimit)
      return { nodes, total: nodes.length, searchMode: 'like-fallback' }
    }
  })

  ipcMain.handle('nodes:tags', () => {
    // perf-optimization-2026-05-17 P1-2:改读 tag_usage 物化表(trigger 维护),
    // 替代原本全表 SELECT tags + JS JSON.parse 聚合。
    // tag_usage 物化表只由 daemon ensureSchema 建,daemon 延迟启动。全新安装首启
    // 窗口期该表还不存在,裸查会抛 "no such table" → IPC reject。缺表时降级返回空,
    // 其余错误照常抛出(不吞 BUSY / CORRUPT)。
    let tagRows: Array<{ tag: string; node_count: number }>
    try {
      tagRows = db.prepare(`
        SELECT tag, node_count
        FROM tag_usage
        WHERE node_count > 0
      `).all() as Array<{ tag: string; node_count: number }>
    } catch (err) {
      if (!/no such table/i.test((err as Error).message)) throw err
      tagRows = []
    }

    // 核心标签判定(is_tag=1 的节点):tag-promote 把标签名存 title,
    // content 是 LLM 生成的定义,兼容两种情况
    const coreTagRows = db.prepare(`
      SELECT COALESCE(NULLIF(title, ''), content) FROM nodes INDEXED BY idx_nodes_is_tag
      WHERE is_tag=1 AND heat>0.01 AND archived=0 AND is_superseded=0
    `).pluck().all() as string[]
    const coreTags = new Set(coreTagRows.map(tag => tag.trim()))

    const result = tagRows
      .map(r => ({ tag: r.tag, count: r.node_count, isCore: coreTags.has(r.tag) }))
      .sort((a, b) => b.count - a.count)

    return result
  })

  ipcMain.handle('nodes:promoteTag', (_e, rawTag: unknown) => {
    const parsedTag = parseTagText(rawTag)
    if (!parsedTag.ok) return parsedTag.error
    const tag = parsedTag.data
    function computeTagLinkStrength(nodeContent: string, tagText: string, nodeTags: string[]): number {
      const contentMention = nodeContent.toLowerCase().includes(tagText.toLowerCase()) ? 0.7 : 0.4
      const concentrationBonus = nodeTags.length === 1 ? 0.1 : 0
      return Math.min(0.8, contentMention + concentrationBonus)
    }

    // 生成 URL-safe 随机 ID(32 字符 hex)。client/ 未安装 nanoid,复用 node:crypto,
    // 语义与 tag-promote.ts 的 nanoid(21) 等价——唯一性足够且路径独立(不跨系统比较)。
    const genId = () => crypto.randomBytes(16).toString('hex')

    db.transaction(() => {
      if (db.prepare(`
        SELECT 1 FROM nodes INDEXED BY idx_nodes_is_tag
        WHERE is_tag=1 AND archived=0 AND is_superseded=0 AND COALESCE(NULLIF(title,''),content)=?
      `).get(tag)) return
      // 标签名存 title，content 留空（与 tag-promote.ts 一致）
      const tagNodeId = genId()
      // 与其余笔记和时间线一致使用 ISO UTC，避免同一天的空格分隔时间总是排在 T 之前。
      const timestamp = now()
      db.prepare(`
        INSERT INTO nodes (id, type, content, title, heat, refinement, connectivity, independence,
          specificity, subjectivity, actuality, is_tag, created, updated, version, archived, maturity_score, edit_seq, decay_gen)
        VALUES (?, 'fact', '', ?, 1.0, 0, 0, 0, 0.1, 0.1, 0.9, 1, ?, ?, 1, 0, 0, 1, ?)
      `).run(tagNodeId, tag, timestamp, timestamp, getLocalGeneration(db))

      // 链接方向：content_node → tag_node（与 tag-promote.ts 一致）
      // 修复(2026-05-20 Audit E-5):用 json_each(tags) 让 SQLite 在索引侧直接
      // 过滤出含本 tag 的节点,避免 JS 端拉所有非空 tags 行 + JSON.parse 全表
      // 扫描(万节点级用户每次 promoteTag 数百 ms 阻塞主线程)。
      // json_valid 防御:tag_usage trigger 已加同样的防御,这里再挡一层,损坏
      // JSON 的节点直接被 json_each 跳过(返回 0 行),不会抛错让整个 transaction
      // 中止。
      const rows = db.prepare(
        `SELECT n.id, n.content, n.tags
         FROM nodes n
         WHERE n.tags IS NOT NULL
           AND n.heat > 0.01
           AND n.is_tag = 0 AND n.archived = 0 AND n.is_superseded = 0
           AND json_valid(n.tags)
           AND EXISTS (
             SELECT 1 FROM json_each(n.tags) je WHERE je.value = ?
           )`
      ).all(tag) as Array<{ id: string; content: string; tags: string }>
      const insert = db.prepare(`
        INSERT INTO links (id, from_id, to_id, relation, strength, auto, status, created, updated)
        VALUES (?, ?, ?, ?, ?, 1, 'confirmed', ?, ?)
      `)
      const relation = JSON.stringify([{ type: 'tagged', confidence: 1.0 }])
      for (const row of rows) {
        const parsed = JSON.parse(row.tags)
        if (!Array.isArray(parsed)) continue
        insert.run(genId(), row.id, tagNodeId, relation, computeTagLinkStrength(row.content, tag, parsed), timestamp, timestamp)
      }

      // 从降级黑名单移除
      // F10 (audit-8): 走 safeParseJsonArray,损坏 JSON / 非数组都不静默跳过
      const raw = db.prepare("SELECT value FROM metadata WHERE key = 'demoted_tags'").get() as { value: string } | undefined
      if (raw) {
        const demoted: string[] = safeParseJsonArray<string>(raw.value, log, 'demoted_tags')
          .filter((t): t is string => typeof t === 'string')
          .filter(t => t !== tag)
        db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('demoted_tags', ?)").run(JSON.stringify(demoted))
      }
    })()
  })

  ipcMain.handle('nodes:demoteTag', (_e, rawTag: unknown) => {
    const parsedTag = parseTagText(rawTag)
    if (!parsedTag.ok) return parsedTag.error
    const tag = parsedTag.data
    db.transaction(() => {
      // 自动晋升会复用同名笔记。降级这些节点只去掉标签角色，保留正文、
      // 笔记源身份、向量和非分类关系。只有独立生成且未被用户编辑的标签可归档。
      const tags = db.prepare(`
        SELECT id, content, source_tool, source_stream, edit_seq, is_meta, is_crystal
        FROM nodes INDEXED BY idx_nodes_is_tag
        WHERE is_tag=1 AND archived=0 AND is_superseded=0 AND COALESCE(NULLIF(title,''),content)=?
      `).all(tag) as Array<{ id: string; content: string; source_tool: string | null; source_stream: string | null;
        edit_seq: number; is_meta: number; is_crystal: number }>
      if (!tags.length) return
      const demote = db.prepare('UPDATE nodes SET is_tag=0, edit_seq=edit_seq+1, updated=? WHERE id=?')
      const incoming = db.prepare(`
        SELECT id, relation FROM links WHERE to_id=? AND auto=1 AND status!='rejected_by_user' AND deleted=0
      `)
      for (const node of tags) {
        const standalone = !node.source_stream && !node.is_meta && !node.is_crystal && node.edit_seq <= 1
          && (node.source_tool === 'tag-promote' || (!node.source_tool && !node.content.trim()))
        if (standalone) {
          archiveNodeWithVectors(db, node.id)
          continue
        }
        demote.run(now(), node.id)
        for (const link of incoming.all(node.id) as Array<{ id: string; relation: string }>) {
          const relations = parseRelations(link.relation)
          if (relations.length && relations.every(r => r.type === 'tagged')) deleteLink(db, link.id)
        }
      }
      const raw = db.prepare("SELECT value FROM metadata WHERE key = 'demoted_tags'").get() as { value: string } | undefined
      const demoted = safeParseJsonArray<string>(raw?.value, log, 'demoted_tags')
        .filter((t): t is string => typeof t === 'string')
      if (!demoted.includes(tag)) {
        demoted.push(tag)
        db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('demoted_tags', ?)").run(JSON.stringify(demoted))
      }
    })()
  })

  // 选种子、扩一跳和取边必须看到同一份快照。
  ipcMain.handle('nodes:graph', db.transaction((_e, rawFilter: unknown) => {
    const parsedFilter = parseNodesListFilter(rawFilter)
    if (!parsedFilter.ok) return parsedFilter.error
    const filter = parsedFilter.data
    const { where, params } = nodeFilter(filter)
    // perf-optimization-2026-05-17 P2-2:graphLimit 由用户在 UI 选(默认 500),
    // 按 heat DESC 取 Top-N 而不是 PK 顺序。万节点 vault 防 d3 force O(n²) 锁死。
    const graphLimit = Math.min(filter.graphLimit ?? 500, 5000)
    const filteredNodes = readGraphRows<{ id: string }>(
      db, `SELECT * FROM nodes ${where} ORDER BY heat DESC LIMIT ?`, ...params, graphLimit,
    )

    // Collect all node IDs, then expand with 1-hop neighbors
    const nodeMap = new Map<string, { id: string }>()
    for (const n of filteredNodes) {
      nodeMap.set(n.id, n)
    }

    // 分批查询一跳邻居，保持旧版双向索引遍历顺序。
    const filteredIds = filteredNodes.map(n => n.id)
    // 单条 SQL 展开 2 × ids + 常量，保守 BATCH=400（留余量给 status 等）
    const BATCH = 400
    if (filteredIds.length > 0) {
      const neighborIdSet = new Set<string>()
      for (let i = 0; i < filteredIds.length; i += BATCH) {
        const slice = filteredIds.slice(i, i + BATCH)
        const placeholders = slice.map(() => '?').join(', ')
        // 同一批先取出边，再取入边。当前端点已在 nodeMap 中，只需读对端。
        const ids = db.prepare(`
          SELECT to_id FROM links
          WHERE from_id IN (${placeholders}) AND status != 'rejected_by_user' AND deleted = 0
          UNION ALL
          SELECT from_id FROM links
          WHERE to_id IN (${placeholders}) AND status != 'rejected_by_user' AND deleted = 0
        `).pluck().all(...slice, ...slice) as string[]
        for (const id of ids) if (!nodeMap.has(id)) neighborIdSet.add(id)
      }
      const neighborIds = Array.from(neighborIdSet)
      if (neighborIds.length > 0) {
        for (let i = 0; i < neighborIds.length; i += BATCH) {
          const slice = neighborIds.slice(i, i + BATCH)
          const nPlaceholders = slice.map(() => '?').join(', ')
          // 归档和被替代的节点仍保留链接，不能从一跳扩展回流进活跃图谱。
          const visibility = filter.archived === true ? '' : 'AND archived = 0 AND is_superseded = 0'
          const neighbors = readGraphRows<{ id: string }>(
            db, `SELECT * FROM nodes INDEXED BY sqlite_autoindex_nodes_1 WHERE id IN (${nPlaceholders}) ${visibility}`, ...slice,
          )
          for (const n of neighbors) {
            nodeMap.set(n.id, n)
          }
        }
      }
    }

    // 只传回两端都在图中的边。原来每批先查任一端命中再过滤，热门标签的
    // 数万条无关链接会被完整物化，跨批链接也会被重复读取。
    const nodes = Array.from(nodeMap.values())
    if (!nodes.length) return { nodes, links: [] }
    const ids = JSON.stringify(Array.from(nodeMap.keys()))
    // 按起点索引找边，再验证终点。热门标签有数千条入边，反过来查或用
    // 组合索引枚举两组 id 的笛卡尔积都慢得多。
    const rows = readGraphRows<{ from_id: string; to_id: string; relation: unknown }>(db, `
      WITH visible AS MATERIALIZED (SELECT value FROM json_each(?))
      SELECT * FROM links
      WHERE from_id IN visible AND +to_id IN visible AND status != 'rejected_by_user' AND deleted = 0
      ORDER BY rowid
    `, ids)
    if (!rows.length) return { nodes, links: [] }

    // 保持原分批双向索引的遍历顺序，避免 D3 因连线次序改变而重排。
    // 每批先读出边再读入边，两个端点都在图内时只取第一次出现。
    // 由 SQLite 排序，JS 默认 UTF-16 顺序和 BINARY 对非 BMP 字符并不一致。
    const ordered = db.prepare(`
      SELECT value FROM json_each(?) ORDER BY CAST(key / ? AS INTEGER), value COLLATE BINARY
    `).pluck().all(ids, BATCH) as string[]
    const ranks = new Map<string, number>()
    for (let i = 0; i < ordered.length; i++) ranks.set(ordered[i], i + Math.floor(i / BATCH) * BATCH)
    const buckets: typeof rows[] = []
    const parseRelation = createRelationParser()
    for (const link of rows) {
      link.relation = parseRelation(link.relation)
      const rank = Math.min(ranks.get(link.from_id)!, ranks.get(link.to_id)! + BATCH)
      ;(buckets[rank] ??= []).push(link)
    }
    return { nodes, links: buckets.flat() }
  }))

  ipcMain.handle('nodes:path', db.transaction((_e, rawFrom: unknown, rawTo: unknown) => {
    const parsed = parsePathArgs(rawFrom, rawTo)
    if (!parsed.ok) return parsed.error
    const { fromId, toId } = parsed.data
    const active = db.prepare('SELECT 1 FROM nodes WHERE id = ? AND archived = 0 AND is_superseded = 0')
    if (!active.get(fromId) || !active.get(toId)) return { path: [] }
    if (fromId === toId) return { path: [fromId] }

    // parent 同时记录已经访问过的节点，含起点。
    const parent = new Map<string, string | undefined>([[fromId, undefined]])
    let frontier: string[] = [fromId]
    const maxDepth = 10

    // 按层批量检查候选可见性，入队仍依原 BFS 的先后次序。终点在上面已确认活跃。
    const visibleCandidates = db.prepare(`
      SELECT id FROM nodes INDEXED BY sqlite_autoindex_nodes_1
      WHERE id IN (SELECT value FROM json_each(?)) AND archived=0 AND is_superseded=0
    `).pluck()
    const neighborsStmt = db.prepare(`
      SELECT CASE WHEN from_id=@id THEN to_id ELSE from_id END FROM links
      WHERE (from_id=@id OR to_id=@id) AND status!='rejected_by_user' AND deleted=0
    `).pluck()
    for (let depth = 1; frontier.length && depth <= maxDepth; depth++) {
      const next: string[] = []
      for (const current of frontier) {
        const neighbors = neighborsStmt.all({ id: current }) as string[]
        for (const neighbor of neighbors) {
          if (parent.has(neighbor)) continue
          parent.set(neighbor, current)
          if (neighbor === toId) {
            const path: string[] = []
            for (let id: string | undefined = toId; id !== undefined; id = parent.get(id)) path.unshift(id)
            return { path }
          }
          next.push(neighbor)
        }
      }
      if (!next.length || depth === maxDepth) break
      const visible = new Set(visibleCandidates.all(JSON.stringify(next)) as string[])
      frontier = next.filter(id => visible.has(id))
    }

    return { path: [] }
  }))

  ipcMain.handle('nodes:structureHoles', (_e, limit: unknown) => {
    const parsedLimit = parseSearchLimit(limit)
    if (!parsedLimit.ok) return parsedLimit.error
    const safeLimit = parsedLimit.data

    // perf-optimization-2026-05-17 P2-1 / 修复(2026-05-20 Audit E-1):
    // 缓存命中(常态):毫秒级返回 + slice 到用户请求 limit。
    // 缓存缺失(冷启首次 / cache 被手工清掉):
    //   原实现在 IPC handler 内同步跑 computeStructureHoles(O(E²/V) CTE,万节点
    //   级用户秒级到分钟级阻塞主线程 + 整个 UI 鼠标转圈)。改成"返回空 + 异步
    //   预热":fire-and-forget 触发后台计算,renderer 拿到空数组先渲染"暂无数据
    //   /计算中"状态,daemon 完成预计算后 emit 'data-changed' 让 renderer 刷新。
    const cache = readStructureHolesCache(db)
    if (!cache) {
      // 用全局 in-flight flag 避免短时间内多次 IPC 触发并发 compute
      void schedulePreheatStructureHoles(db)
      return []
    }
    // 缓存可能早于一次编辑或归档。列表使用现有排名，正文预览和可见性以当前值为准。
    if (!cache.holes.length) return []
    const ids = [...new Set(cache.holes.flatMap(h => [h.nodeA, h.nodeB]))]
    const rows = db.prepare(`
      SELECT id, substr(content, 1, 80) AS preview FROM nodes INDEXED BY sqlite_autoindex_nodes_1
      WHERE id IN (SELECT value FROM json_each(?)) AND archived=0 AND is_superseded=0
    `).all(JSON.stringify(ids)) as Array<{ id: string; preview: string }>
    const previews = new Map(rows.map(r => [r.id, r.preview.slice(0, 80)]))
    return cache.holes.filter(h => previews.has(h.nodeA) && previews.has(h.nodeB))
      .slice(0, safeLimit)
      .map(h => ({ ...h, nodeAPreview: previews.get(h.nodeA)!, nodeBPreview: previews.get(h.nodeB)! }))
  })

  // ────── 标签纠错（用户解除错误标签）──────
  //
  // 语义：不 DELETE 链接，而是改 status 作"用户拒绝"痕迹。tag-promote 感知该状态
  // 不再重建；annotate 过滤掉该标签避免 LLM 重新打上。同时同步清理 node.tags
  // JSON 中的标签名，保持 UI 一致（详情页元信息区的标签 pill 也应消失）。
  // timeline 事件仅记录，不进 recall/dashboard，只用于审计与撤销。

  ipcMain.handle('links:rejectTag', (_e, rawLinkId: unknown) => {
    const parsed = parseNodeId(rawLinkId, 'linkId')
    if (!parsed.ok) return parsed.error
    const linkId = parsed.data
    let resolvedTagName = ''
    let ok = false
    db.transaction(() => {
      const link = db.prepare(
        'SELECT id, from_id, to_id, strength, relation, status FROM links WHERE id = ? AND deleted = 0',
      ).get(linkId) as { id: string; from_id: string; to_id: string; strength: number; relation: string; status: string } | undefined
      if (!link) return
      // 已是 rejected 状态就不重复处理（也不重复写 timeline）
      if (link.status === 'rejected_by_user') { ok = true; return }
      // 详情显示后，后台可能已将同一链接重新分类。不能误拒绝新的语义关系。
      if (!parseRelations(link.relation).some(r => r.type === 'tagged')) return

      // 取标签名（title 优先、fallback content），用于同步清理 node.tags 和撤销时回填
      const tag = db.prepare(
        'SELECT title, content FROM nodes WHERE id = ?',
      ).get(link.to_id) as { title: string | null; content: string } | undefined
      const tagName = ((tag?.title && tag.title.trim().length > 0) ? tag.title : tag?.content ?? '').trim()
      resolvedTagName = tagName

      // 1) UPDATE link 状态与强度
      const timestamp = now()
      db.prepare(
        "UPDATE links SET status = 'rejected_by_user', strength = 0, updated = ?, edit_seq = edit_seq + 1 WHERE id = ?",
      ).run(timestamp, linkId)

      // 2) 从 node.tags JSON 里移除标签名（若存在），保持 UI 元信息区一致
      let tagRemovedFromNode = false
      if (tagName.length > 0) {
        const node = db.prepare('SELECT tags FROM nodes WHERE id = ?').get(link.from_id) as { tags: string | null } | undefined
        if (node?.tags) {
          const tags = parseTags(node.tags)
          if (tags.includes(tagName)) {
            const filtered = tags.filter(t => t !== tagName)
            // edit_seq 和 updated 一起参与云端仲裁。仅容忍旧 JSON，写入失败必须回滚整笔事务。
            db.prepare('UPDATE nodes SET tags = ?, edit_seq = edit_seq + 1, updated = ? WHERE id = ?')
              .run(JSON.stringify(filtered), timestamp, link.from_id)
            tagRemovedFromNode = true
          }
        }
      }

      // 3) timeline 事件（type='memory' subtype='tag_rejected'），detail 里记录 prev_strength 供撤销使用
      db.prepare(`
        INSERT INTO timeline_events (type, subtype, title, detail, node_ids, important, actor, created)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'memory',
        'tag_rejected',
        JSON.stringify({ key: 'tag_rejected', params: { tag: tagName } }),
        JSON.stringify({
          link_id: linkId,
          from_id: link.from_id,
          to_id: link.to_id,
          prev_strength: link.strength,
          prev_status: link.status,
          tag_name: tagName,
          tag_removed_from_node: tagRemovedFromNode,
        }),
        JSON.stringify([link.from_id, link.to_id]),
        0,
        'user',
        timestamp,
      )
      ok = true
    })()
    return { success: ok, tagName: resolvedTagName }
  })

  ipcMain.handle('links:undoRejectTag', (_e, rawLinkId: unknown) => {
    const parsed = parseNodeId(rawLinkId, 'linkId')
    if (!parsed.ok) return parsed.error
    const linkId = parsed.data
    let changed = false
    db.transaction(() => {
      const link = db.prepare(`
        SELECT from_id, to_id FROM links WHERE id=? AND status='rejected_by_user' AND deleted=0
      `).get(linkId) as { from_id: string; to_id: string } | undefined
      if (!link) return

      // 历史事件可能损坏，且两次拒绝可落在同一秒。只读取这条关系最新的有效记录。
      const event = db.prepare(`
        SELECT detail FROM timeline_events
        WHERE subtype='tag_rejected' AND json_valid(detail) AND json_extract(detail, '$.link_id')=?
        ORDER BY created DESC, id DESC LIMIT 1
      `).get(linkId) as { detail: string } | undefined
      const detail = event ? JSON.parse(event.detail) : {}
      const timestamp = now()
      if (detail.tag_removed_from_node === true && typeof detail.tag_name === 'string' && detail.tag_name
        && detail.from_id === link.from_id && (!detail.to_id || detail.to_id === link.to_id)) {
        const node = db.prepare('SELECT tags FROM nodes WHERE id=?').get(link.from_id) as { tags: string | null } | undefined
        if (!node) return
        // 不能把损坏的原标签当作空数组覆盖。无法恢复时维持整个拒绝状态。
        let tags: unknown
        try { tags = JSON.parse(node.tags ?? '[]') } catch { return }
        if (!Array.isArray(tags)) return
        if (!tags.includes(detail.tag_name)) {
          tags.push(detail.tag_name)
          db.prepare('UPDATE nodes SET tags = ?, edit_seq = edit_seq + 1, updated = ? WHERE id = ?')
            .run(JSON.stringify(tags), timestamp, link.from_id)
        }
      }
      // 旧版事件没有 prev_status，沿用原来的 confirmed 回退。
      const status = detail.prev_status === 'pending' ? 'pending' : 'confirmed'
      const strength = typeof detail.prev_strength === 'number' ? detail.prev_strength : 0.5
      db.prepare('UPDATE links SET status=?, strength=?, updated=?, edit_seq=edit_seq+1 WHERE id=?')
        .run(status, strength, timestamp, linkId)
      changed = true
    })()
    return { success: changed }
  })
}
