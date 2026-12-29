import { ipcMain, dialog } from 'electron'
import { randomUUID } from 'node:crypto'
import { access, constants, lstat, open, realpath, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BrainNode, NodeVersion } from '@server/types.js'
import type Database from 'better-sqlite3'
import {
  type ExportScopeInput as ExportScope,
  parseExportScope,
  parseSaveFileArgs,
} from './_schemas.js'

interface ExportLink {
  from_id: string
  to_id: string
  relation: string
  strength: number
}

/** 是否为"全部"导出（无任何筛选条件） */
function isFullScope(scope: ExportScope): boolean {
  return !scope.tag && !scope.after && !scope.before
}

/** 构建 nodes 查询的 WHERE 子句 */
function buildNodeQuery(scope: ExportScope): { where: string; params: unknown[] } {
  if (isFullScope(scope)) {
    // 全量导出：不加任何过滤，含 archived、低热度节点
    return { where: '', params: [] }
  }

  const conditions: string[] = []
  const params: unknown[] = []

  if (scope.tag) {
    // 与标签列表一样按 JSON 数组成员匹配。LIKE 对大小写、引号和反斜线会误判。
    conditions.push(`EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(tags) THEN tags ELSE '[]' END)
      WHERE typeof(key) = 'integer' AND value = ?
    )`)
    params.push(scope.tag)
  }
  // 日期控件给出起止日，和仪表盘一样按 UTC 归日，包含结束日全天。
  // 带时间的 IPC 调用仍使用严格开区间，同时兼容旧 SQLite 时间和带偏移的 ISO 时间。
  const day = /^\d{4}-\d{2}-\d{2}$/
  if (scope.after) {
    conditions.push(day.test(scope.after) ? 'date(created) >= ?' : 'julianday(created) > julianday(?)')
    params.push(scope.after)
  }
  if (scope.before) {
    conditions.push(day.test(scope.before) ? 'date(created) <= ?' : 'julianday(created) < julianday(?)')
    params.push(scope.before)
  }

  return {
    where: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  }
}

function optionalRows(db: Database.Database, table: 'param_feedback' | 'param_adjustments'): unknown[] {
  // 兼容尚未建表的旧库。其他读取失败必须中断导出，不能伪装成空表。
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) return []
  return db.prepare(`SELECT * FROM ${table} ORDER BY created DESC`).all()
}

function readNodes(db: Database.Database, scope: ExportScope): BrainNode[] {
  const { where, params } = buildNodeQuery(scope)
  return db.prepare(`SELECT * FROM nodes ${where} ORDER BY created DESC`).all(...params) as BrainNode[]
}

/** JSON 沿用原批次和顺序。两端分属不同批次的链接按 id 去重。 */
function fetchLinksForNodes(db: Database.Database, nodeIds: string[]): unknown[] {
  const batch = 400
  const byId = new Map<string, unknown>()
  for (let i = 0; i < nodeIds.length; i += batch) {
    const chunk = nodeIds.slice(i, i + batch)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db.prepare(
      `SELECT * FROM links WHERE (from_id IN (${placeholders}) OR to_id IN (${placeholders})) AND deleted = 0`,
    ).all(...chunk, ...chunk) as Array<{ id: string }>
    for (const row of rows) byId.set(row.id, row)
  }
  return [...byId.values()]
}

function readMarkdown(db: Database.Database, scope: ExportScope) {
  const nodes = readNodes(db, scope)
  const full = isFullScope(scope)
  const versions = full
    ? db.prepare('SELECT * FROM node_versions ORDER BY version DESC').all() as NodeVersion[]
    : []
  // 一次读出两端相关的边。按 rowid 排列，后续分出边、入边时保留各自原有顺序。
  const sql = 'SELECT from_id, to_id, strength, relation FROM links WHERE deleted = 0'
  const links = (full
    ? db.prepare(`${sql} ORDER BY rowid`).all()
    : db.prepare(`
        WITH selected AS MATERIALIZED (SELECT value FROM json_each(?))
        ${sql} AND (from_id IN selected OR to_id IN selected) ORDER BY rowid
      `).all(JSON.stringify(nodes.map(n => n.id)))) as ExportLink[]
  const previews = new Map(nodes.map(n => [n.id, n.content.slice(0, 60)]))
  if (!full) {
    // 过滤导出仍展示跨范围链接的对端预览，只补读未包含在节点列表中的内容。
    const missing = new Set<string>()
    for (const { from_id, to_id } of links) {
      if (!previews.has(from_id)) missing.add(from_id)
      if (!previews.has(to_id)) missing.add(to_id)
    }
    if (missing.size) {
      const rows = db.prepare(`
        SELECT id, substr(content, 1, 60) AS content FROM nodes WHERE id IN (SELECT value FROM json_each(?))
      `).all(JSON.stringify([...missing])) as Array<{ id: string; content: string }>
      for (const row of rows) previews.set(row.id, row.content.slice(0, 60))
    }
  }
  return { nodes, links, versions, previews }
}

function formatMarkdown({ nodes, links, versions, previews }: ReturnType<typeof readMarkdown>): string {
  const lines: string[] = ['# Tide Mind Export', '', `## Nodes (${nodes.length})`, '']
  const versionsMap = new Map<string, NodeVersion[]>()
  for (const v of versions) {
    const list = versionsMap.get(v.node_id) ?? []
    list.push(v)
    versionsMap.set(v.node_id, list)
  }

  // 每条边只解析一次。沿用原端点索引查询的出边、入边顺序，自环只出现一次。
  const byNode = new Map(nodes.map(n => [n.id, { out: [] as string[], incoming: [] as string[] }]))
  for (const link of links) {
    const { from_id, to_id, strength, relation } = link
    let label = relation
    try {
      const parsed = JSON.parse(relation)
      if (Array.isArray(parsed) && parsed.length) label = parsed[0].type
    } catch { /* 保留旧格式 relation 原文 */ }
    byNode.get(from_id)?.out.push(`- → [${label}] ${previews.get(to_id) ?? 'unknown'} (strength: ${strength})`)
    if (from_id !== to_id) {
      byNode.get(to_id)?.incoming.push(`- ← [${label}] ${previews.get(from_id) ?? 'unknown'} (strength: ${strength})`)
    }
  }

  for (const node of nodes) {
    const shortId = node.id.slice(0, 8)
    lines.push(`### [${node.type}] ${shortId}`, '', node.content, '')
    lines.push(`- Heat: ${node.heat}, Refinement: ${node.refinement}, Connectivity: ${node.connectivity}, Independence: ${node.independence}`)
    lines.push(`- Tags: ${node.tags ?? 'N/A'}, Created: ${node.created}`)
    if (node.archived) lines.push('- **Archived**')

    const { out, incoming } = byNode.get(node.id)!
    if (out.length || incoming.length) {
      lines.push('', '#### Links')
      for (const line of out) lines.push(line)
      for (const line of incoming) lines.push(line)
    }
    const history = versionsMap.get(node.id)
    if (history) {
      lines.push('', '#### History')
      for (const v of history) {
        lines.push(`- v${v.version} (${v.changed_at}): ${v.change_reason ?? ''}`)
        lines.push(`  ${v.content.slice(0, 120)}${v.content.length > 120 ? '...' : ''}`)
      }
    }
    lines.push('')
  }
  return lines.join('\n')
}

/** 同目录写完并关闭后再替换，磁盘写满时保留上次完整导出。已有软链接保留入口。 */
async function saveExport(filePath: string, content: string): Promise<void> {
  const entry = await lstat(filePath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
    return null
  })
  const target = entry?.isSymbolicLink() ? await realpath(filePath) : filePath
  const existing = entry?.isSymbolicLink() ? await stat(target) : entry
  if (existing) {
    if (!existing.isFile()) throw new Error('Expected a regular file')
    await access(target, constants.W_OK)
  }
  const temporary = join(dirname(target), `.tidemind-export-${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', existing ? existing.mode & 0o777 : 0o600)
  try {
    try {
      await file.writeFile(content, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, target)
  } catch (err) {
    await unlink(temporary).catch(() => {})
    throw err
  }
}

export function registerExportHandlers(db: Database.Database, _dataDir: string): void {
  void _dataDir // 保留注册接口，保存目标仅由系统对话框决定。
  // MCP 和 daemon 可以在导出时继续写入；同一导出的所有查询共用一个快照。
  // Markdown 在事务结束后拼接，避免长期占着 SQLite 读快照。
  const markdown = db.transaction((scope: ExportScope) => readMarkdown(db, scope))
  ipcMain.handle('export:markdown', (_e, scope: unknown) => {
    const parsed = parseExportScope(scope)
    if (!parsed.ok) return parsed.error
    return formatMarkdown(markdown(parsed.data))
  })

  const json = db.transaction((scope: ExportScope) => {
    const nodes = readNodes(db, scope)
    const links = isFullScope(scope)
      ? db.prepare('SELECT * FROM links WHERE deleted = 0').all()
      : fetchLinksForNodes(db, nodes.map(n => n.id))

    const result: Record<string, unknown> = {
      version: 1,
      exportedAt: new Date().toISOString(),
      nodes,
      links,
    }

    // 全量模式：附带所有用户数据表
    if (isFullScope(scope)) {
      result.nodeVersions = db.prepare('SELECT * FROM node_versions ORDER BY node_id, version').all()
      result.agents = db.prepare('SELECT * FROM agents').all()
      result.noteSources = db.prepare('SELECT * FROM note_sources').all()

      // model_connections: credentials 脱敏
      const conns = db.prepare('SELECT * FROM model_connections').all() as Array<{ credentials: string | null }>
      result.modelConnections = conns.map(c => ({
        ...c,
        credentials: c.credentials ? '[REDACTED]' : null,
      }))

      result.timelineEvents = db.prepare('SELECT * FROM timeline_events ORDER BY created DESC').all()
      result.operationLog = db.prepare('SELECT * FROM operation_log ORDER BY created DESC').all()
      result.strategyFeedback = db.prepare('SELECT * FROM strategy_feedback ORDER BY created DESC').all()
      result.strategyVersions = db.prepare('SELECT * FROM strategy_versions ORDER BY created DESC').all()
      result.llmUsageLog = db.prepare('SELECT * FROM llm_usage_log ORDER BY created DESC').all()
      result.paramFeedback = optionalRows(db, 'param_feedback')
      result.paramAdjustments = optionalRows(db, 'param_adjustments')
    }

    return result
  })

  ipcMain.handle('export:json', (_e, scope: unknown) => {
    const parsed = parseExportScope(scope)
    if (!parsed.ok) return parsed.error
    return json(parsed.data)
  })

  // ── 保存到文件 ─────────────────────────────────────────────
  ipcMain.handle('export:save-file', async (_e, content: unknown, defaultName: unknown) => {
    const parsed = parseSaveFileArgs(content, defaultName)
    if (!parsed.ok) return parsed.error

    const ext = parsed.data.defaultName.endsWith('.json') ? 'json' : 'md'
    const { canceled, filePath } = await dialog.showSaveDialog({
      defaultPath: parsed.data.defaultName,
      filters: [
        ext === 'json'
          ? { name: 'JSON', extensions: ['json'] }
          : { name: 'Markdown', extensions: ['md'] },
      ],
    })

    if (canceled || !filePath) return { saved: false }

    await saveExport(filePath, parsed.data.content)
    return { saved: true, path: filePath }
  })
}
