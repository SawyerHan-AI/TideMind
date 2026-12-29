import { ipcMain, dialog } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { getClientDb } from '../db.js'
import { createNode } from '@server/db/nodes.js'
import { ConfigParseError, getConfigSourcePath, loadConfig, persistConfigPatch } from '@server/config.js'
import { createLogger } from '@server/utils/logger.js'
import { writeFileAtomic } from './agent-plugins/fs-utils.js'

const log = createLogger('ipc-config')
import {
  parseConfigContent,
  parseConfigFileName,
  parseConfigPatch,
  parseOptionalReason,
  parsePositiveVersion,
  parseStrategyParamArgs,
  parseStringRecord,
} from './_schemas.js'
import { getShimPath, getMcpServerScriptPath } from '../runtime/runtime-paths.js'
import { mainT } from '../i18n.js'
import { clearClientCache } from '@server/llm/client.js'
import { refreshDesktopVectorRuntime } from '../cloud/vector-runtime.js'
import { notifyMetabolismWorkerRuntimeMutation } from '../workers/metabolism-worker-runtime-mutations.js'

export function registerConfigHandlers(dataDir: string): void {
  const configPath = getConfigSourcePath()
  const strategiesDir = path.join(dataDir, 'strategies')
  const skillDir = path.join(dataDir, 'skill')
  const mcpDescPath = path.join(dataDir, 'mcp-descriptions.json')

  ipcMain.handle('config:mcp-command', () => {
    // 历史用 `command: 'node'` + `__dirname/../../../dist/index.js`,违反
    // plugin runtime 强约束 + packaged 模式路径根本不存在(asar 内 + 实际入口
    // 是 app.asar.unpacked/out/bin/mcp-server.cjs)。统一走 runtime-paths.ts。
    return { command: getShimPath(), args: [getMcpServerScriptPath()] }
  })

  ipcMain.handle('config:get', () => {
    try {
      return loadConfig(configPath, true)
    } catch {
      return {}
    }
  })

  ipcMain.handle('config:update', (_e, patch: unknown) => {
    const parsedPatch = parseConfigPatch(patch)
    if (!parsedPatch.ok) return parsedPatch.error

    try {
      persistConfigPatch(parsedPatch.data, configPath)
    } catch (err) {
      const error = err instanceof ConfigParseError ? 'config_parse_failed' : 'config_write_failed'
      log.error(`config:update failed: ${error}`)
      return { success: false, error, details: [(err as Error).message] }
    }

    // 清掉 LLM client 缓存:用户改 API key / Vertex project_id / 模型选择后,
    // 旧 SDK 实例会持续用旧凭证返 401。指纹 cacheKey 已能盖住大多数场景,
    // 但 settings 写入是确定性事件,主动 clear 一次最稳。
    clearClientCache()
    void refreshDesktopVectorRuntime(getClientDb()).catch(error => log.warn(`vector runtime refresh failed: ${String(error)}`))
    notifyMetabolismWorkerRuntimeMutation('config')

    // 记录到时间线
    try {
      const db = getClientDb()
      const sections = Object.keys(parsedPatch.data)
      db.prepare(`
        INSERT INTO timeline_events (type, subtype, title, detail, important, actor, created)
        VALUES ('config', 'settings_change', ?, ?, 0, 'user', datetime('now'))
      `).run(
        JSON.stringify({ key: 'settings_changed', params: { section: sections.join('/') } }),
        JSON.stringify({ section: sections.join('/'), changed_keys: Object.keys(parsedPatch.data) }),
      )
    } catch { /* 时间线记录不影响已经保存的设置。 */ }

    // 显式返回成功:契约统一为 {success, error?},让 renderer 能区分写入成功 /
    // 校验失败 / config.toml 损坏(后两者已分别返回 {success:false,...})。
    return { success: true }
  })

  // --- 策略文件 ---

  ipcMain.handle('config:strategies', () => {
    if (!fs.existsSync(strategiesDir)) return []
    return fs.readdirSync(strategiesDir)
      .filter(f => f.endsWith('.system.md'))
      .map(f => ({
        name: f.replace('.system.md', ''),
        path: path.join(strategiesDir, f),
      }))
  })

  ipcMain.handle('config:strategy', (_e, name: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error

    const filePath = path.join(strategiesDir, `${parsedName.data}.system.md`)
    if (!fs.existsSync(filePath)) return ''
    return fs.readFileSync(filePath, 'utf-8')
  })

  ipcMain.handle('config:strategy:update', (_e, name: unknown, content: unknown, reason?: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error
    const parsedContent = parseConfigContent(content)
    if (!parsedContent.ok) return parsedContent.error
    const parsedReason = parseOptionalReason(reason)
    if (!parsedReason.ok) return parsedReason.error

    const filePath = path.join(strategiesDir, `${parsedName.data}.system.md`)
    writeSettingFile(filePath, parsedContent.data)

    // 记录版本历史 + 创建 meta 节点
    recordStrategyVersion(parsedName.data, parsedContent.data, parsedReason.data ?? null, 'user')
    notifyMetabolismWorkerRuntimeMutation('strategy')

    // Silent push 到云端,让云代谢用用户自定义 prompt;未登录 / 未开同步 / 网络
    // 异常都是 no-op,不阻塞用户编辑流程。
  })

  // --- User Prompt（.user.md）读写 ---

  ipcMain.handle('config:strategy:user', (_e, name: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error

    const filePath = path.join(strategiesDir, `${parsedName.data}.user.md`)
    if (!fs.existsSync(filePath)) return ''
    return fs.readFileSync(filePath, 'utf-8')
  })

  ipcMain.handle('config:strategy:user:update', (_e, name: unknown, content: unknown, reason?: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error
    const parsedContent = parseConfigContent(content)
    if (!parsedContent.ok) return parsedContent.error
    const parsedReason = parseOptionalReason(reason)
    if (!parsedReason.ok) return parsedReason.error

    const filePath = path.join(strategiesDir, `${parsedName.data}.user.md`)
    writeSettingFile(filePath, parsedContent.data)
    recordStrategyVersion(`${parsedName.data}:user`, parsedContent.data, parsedReason.data ?? null, 'user')
    notifyMetabolismWorkerRuntimeMutation('strategy')
  })

  ipcMain.handle('config:strategy:user:versions', (_e, name: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error

    const db = getClientDb()
    return db.prepare(
      'SELECT version, content, change_reason, changed_by, created FROM strategy_versions WHERE strategy_name = ? ORDER BY version DESC LIMIT 50'
    ).all(`${parsedName.data}:user`)
  })

  ipcMain.handle('config:strategy:user:rollback', (_e, name: unknown, version: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error
    const parsedVersion = parsePositiveVersion(version)
    if (!parsedVersion.ok) return parsedVersion.error

    const db = getClientDb()
    const row = db.prepare(
      'SELECT content FROM strategy_versions WHERE strategy_name = ? AND version = ?'
    ).get(`${parsedName.data}:user`, parsedVersion.data) as { content: string } | undefined
    if (!row) throw new Error(`User prompt version ${parsedVersion.data} not found for strategy ${parsedName.data}`)

    const filePath = path.join(strategiesDir, `${parsedName.data}.user.md`)
    writeSettingFile(filePath, row.content)
    recordStrategyVersion(`${parsedName.data}:user`, row.content, `回滚至 v${parsedVersion.data}`, 'user')
    notifyMetabolismWorkerRuntimeMutation('strategy')
  })

  // --- 策略参数单独更新 ---

  ipcMain.handle('config:strategyParamUpdate', (_e, name: unknown, key: unknown, value: unknown) => {
    const parsed = parseStrategyParamArgs(name, key, value)
    if (!parsed.ok) return parsed.error

    const { name: strategy, key: param, value: next } = parsed.data
    for (const part of ['params', 'system']) {
      const filePath = path.join(strategiesDir, `${strategy}.${part}.md`)
      if (!fs.existsSync(filePath)) continue
      const content = updateParamInFile(filePath, param, next)
      if (content === null) continue
      // 与 strategy/loader 的文件监视器一致，独立的参数表不能进入系统提示词历史。
      recordStrategyVersion(part === 'params' ? `${strategy}.params` : strategy, content, `参数 ${param} 更新为 ${next}`, 'user')
      notifyMetabolismWorkerRuntimeMutation('strategy')
      return
    }
    throw new Error(`Param ${param} not found in strategy ${strategy}`)
  })

  // --- 策略版本历史 ---

  ipcMain.handle('config:strategy:versions', (_e, name: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error

    const isSystemVersion = systemVersionFilter(strategiesDir, parsedName.data)
    const rows = getClientDb().prepare(
      'SELECT version, content, change_reason, changed_by, created FROM strategy_versions WHERE strategy_name = ? ORDER BY version DESC'
    ).iterate(parsedName.data) as Iterable<StrategyVersion>
    const versions: StrategyVersion[] = []
    for (const row of rows) {
      if (isSystemVersion(row)) versions.push(row)
      if (versions.length === 50) break
    }
    return versions
  })

  ipcMain.handle('config:strategy:rollback', (_e, name: unknown, version: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error
    const parsedVersion = parsePositiveVersion(version)
    if (!parsedVersion.ok) return parsedVersion.error

    const db = getClientDb()
    const row = db.prepare(
      'SELECT content, change_reason, changed_by FROM strategy_versions WHERE strategy_name = ? AND version = ?'
    ).get(parsedName.data, parsedVersion.data) as StrategyVersion | undefined
    if (!row || !systemVersionFilter(strategiesDir, parsedName.data)(row)) {
      throw new Error(`Version ${parsedVersion.data} not found for strategy ${parsedName.data}`)
    }

    // 写入文件
    const filePath = path.join(strategiesDir, `${parsedName.data}.system.md`)
    writeSettingFile(filePath, row.content)

    // 记录回滚版本
    recordStrategyVersion(parsedName.data, row.content, `回滚至 v${parsedVersion.data}`, 'user')
    notifyMetabolismWorkerRuntimeMutation('strategy')

    // 回滚也是一次用户改 prompt,同样 silent push 让云端跟上
  })

  // --- 策略参数读取（只读） ---

  ipcMain.handle('config:strategyParams', (_e, name: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error

    const params: Record<string, number | string | boolean> = {}

    // 先读主文件中的参数（向后兼容）
    const mainPath = path.join(strategiesDir, `${parsedName.data}.system.md`)
    if (fs.existsSync(mainPath)) {
      Object.assign(params, parseParamsFromStrategy(fs.readFileSync(mainPath, 'utf-8')))
    }

    // 再读 .params.md 文件（覆盖主文件中的同名参数）
    const paramsPath = path.join(strategiesDir, `${parsedName.data}.params.md`)
    if (fs.existsSync(paramsPath)) {
      Object.assign(params, parseParamsFromStrategy(fs.readFileSync(paramsPath, 'utf-8')))
    }

    return params
  })

  // --- MCP 工具描述 ---

  function readDescriptions(): Record<string, string> {
    if (!fs.existsSync(mcpDescPath)) return {}
    const raw = JSON.parse(fs.readFileSync(mcpDescPath, 'utf-8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid MCP descriptions')
    return raw
  }

  ipcMain.handle('config:mcp-descriptions', () => {
    try { return readDescriptions() } catch { return {} }
  })

  ipcMain.handle('config:mcp-descriptions:update', (_e, descriptions: unknown, changedTool?: unknown) => {
    const parsedDescriptions = parseStringRecord(descriptions, 'descriptions')
    if (!parsedDescriptions.ok) return parsedDescriptions.error

    // 单个工具编辑器传来的其它字段可能已过时，始终与落盘的最新版合并。
    const previous = readDescriptions()
    let next = parsedDescriptions.data
    if (changedTool !== undefined) {
      const parsed = parseConfigFileName(changedTool, 'changedTool')
      if (!parsed.ok) return parsed.error
      if (!Object.hasOwn(next, parsed.data)) throw new Error('Missing changed tool description')
      next = { ...previous, [parsed.data]: next[parsed.data] }
    }
    writeSettingFile(mcpDescPath, JSON.stringify(next, null, 2))
    for (const [name, desc] of Object.entries(next)) {
      if (desc !== previous[name]) recordStrategyVersion(`mcp-desc:${name}`, desc, 'MCP 工具描述更新', 'user')
    }
  })

  ipcMain.handle('config:mcp-descriptions:versions', (_e, toolName: unknown) => {
    const parsedToolName = parseConfigFileName(toolName, 'toolName')
    if (!parsedToolName.ok) return parsedToolName.error

    const db = getClientDb()
    return db.prepare(
      'SELECT version, content, change_reason, changed_by, created FROM strategy_versions WHERE strategy_name = ? ORDER BY version DESC LIMIT 50'
    ).all(`mcp-desc:${parsedToolName.data}`)
  })

  ipcMain.handle('config:mcp-descriptions:rollback', (_e, toolName: unknown, version: unknown) => {
    const parsedToolName = parseConfigFileName(toolName, 'toolName')
    if (!parsedToolName.ok) return parsedToolName.error
    const parsedVersion = parsePositiveVersion(version)
    if (!parsedVersion.ok) return parsedVersion.error

    const db = getClientDb()
    const row = db.prepare(
      'SELECT content FROM strategy_versions WHERE strategy_name = ? AND version = ?'
    ).get(`mcp-desc:${parsedToolName.data}`, parsedVersion.data) as { content: string } | undefined
    if (!row) throw new Error(`Version ${parsedVersion.data} not found for mcp-desc:${parsedToolName.data}`)

    const descriptions = readDescriptions()
    descriptions[parsedToolName.data] = row.content
    writeSettingFile(mcpDescPath, JSON.stringify(descriptions, null, 2))
    recordStrategyVersion(`mcp-desc:${parsedToolName.data}`, row.content, `回滚至 v${parsedVersion.data}`, 'user')
  })

  // --- Skill 文件 ---

  ipcMain.handle('config:skills', () => {
    if (!fs.existsSync(skillDir)) return []
    return fs.readdirSync(skillDir)
      .filter(f => f.endsWith('.md'))
      .map(f => ({
        name: f.replace('.md', ''),
        path: path.join(skillDir, f),
      }))
  })

  ipcMain.handle('config:skill', (_e, name: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error

    const filePath = path.join(skillDir, `${parsedName.data}.md`)
    if (!fs.existsSync(filePath)) return ''
    return fs.readFileSync(filePath, 'utf-8')
  })

  ipcMain.handle('config:skill:update', (_e, name: unknown, content: unknown, reason?: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error
    const parsedContent = parseConfigContent(content)
    if (!parsedContent.ok) return parsedContent.error
    const parsedReason = parseOptionalReason(reason)
    if (!parsedReason.ok) return parsedReason.error

    const filePath = path.join(skillDir, `${parsedName.data}.md`)
    writeSettingFile(filePath, parsedContent.data)
    recordStrategyVersion(`skill:${parsedName.data}`, parsedContent.data, parsedReason.data ?? null, 'user')
  })

  // Skill 版本历史
  ipcMain.handle('config:skill:versions', (_e, name: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error

    const db = getClientDb()
    return db.prepare(
      'SELECT version, content, change_reason, changed_by, created FROM strategy_versions WHERE strategy_name = ? ORDER BY version DESC LIMIT 50'
    ).all(`skill:${parsedName.data}`)
  })

  ipcMain.handle('config:skill:rollback', (_e, name: unknown, version: unknown) => {
    const parsedName = parseConfigFileName(name)
    if (!parsedName.ok) return parsedName.error
    const parsedVersion = parsePositiveVersion(version)
    if (!parsedVersion.ok) return parsedVersion.error

    const db = getClientDb()
    const row = db.prepare(
      'SELECT content FROM strategy_versions WHERE strategy_name = ? AND version = ?'
    ).get(`skill:${parsedName.data}`, parsedVersion.data) as { content: string } | undefined
    if (!row) throw new Error(`Version ${parsedVersion.data} not found for skill ${parsedName.data}`)

    const filePath = path.join(skillDir, `${parsedName.data}.md`)
    writeSettingFile(filePath, row.content)
    recordStrategyVersion(`skill:${parsedName.data}`, row.content, `回滚至 v${parsedVersion.data}`, 'user')
  })

  // 文件夹选择器
  ipcMain.handle('config:selectFolder', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: mainT('dialog.pickNoteFolder'),
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })
}

function writeSettingFile(filePath: string, content: string): void {
  const entry = fs.lstatSync(filePath, { throwIfNoEntry: false })
  const target = entry ? fs.realpathSync(filePath) : filePath
  writeFileAtomic(target, content, { mode: entry ? fs.statSync(target).mode & 0o777 : 0o600 })
}

type StrategyVersion = { content: string; change_reason: string | null; changed_by: string }

/** 旧记录没有目标文件列。只排除可识别的独立参数变更，保留内嵌参数的历史。 */
function systemVersionFilter(dir: string, name: string): (row: StrategyVersion) => boolean {
  const params = path.join(dir, `${name}.params.md`)
  if (!fs.existsSync(params)) return () => true
  const keys = parseParamsFromStrategy(fs.readFileSync(params, 'utf8'))
  return row => {
    const reason = row.change_reason ?? ''
    const key = row.changed_by === 'learning2'
      ? /^Learning II (?:参数调整|回滚): (\S+) /.exec(reason)?.[1]
      : /^参数 (\S+) 更新为 /.exec(reason)?.[1]
    if (!key || !Object.hasOwn(keys, key) || /^##\s+.*System\s*Prompt/im.test(row.content)) return true
    return !Object.hasOwn(parseParamsFromStrategy(row.content), key)
  }
}

function updateParamInFile(filePath: string, key: string, value: string): string | null {
  const lines = fs.readFileSync(filePath, 'utf-8').split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('|')) continue
    const parts = lines[i].split('|')
    if (parts.length < 3 || parts[1].trim() !== key) continue
    // JSON 字符串里的竖线会提前结束表格单元格。用 JSON 转义保留原字符。
    const cell = key === 'profile_fields' ? value.replaceAll('|', '\\u007c') : value
    parts[2] = parts[2].replace(parts[2].trim(), () => cell)
    lines[i] = parts.join('|')
    const content = lines.join('\n')
    writeSettingFile(filePath, content)
    return content
  }
  return null
}

/**
 * 记录策略版本历史 + 创建 meta 节点进入知识图谱
 */
function recordStrategyVersion(
  name: string,
  content: string,
  reason: string | null,
  changedBy: string,
): void {
  if (!content) return; // 不记录空内容
  try {
    const db = getClientDb()

    // 获取下一个版本号
    const lastVersion = db.prepare(
      'SELECT MAX(version) as v FROM strategy_versions WHERE strategy_name = ?'
    ).get(name) as { v: number | null } | undefined
    const newVersion = (lastVersion?.v ?? 0) + 1

    // 插入版本记录
    db.prepare(
      'INSERT INTO strategy_versions (strategy_name, version, content, change_reason, changed_by, created) VALUES (?, ?, ?, ?, ?, datetime(\'now\'))'
    ).run(name, newVersion, content, reason, changedBy)

    // 创建 meta 节点进入知识图谱（一切都是知识）
    try {
      createNode(db, {
        type: 'meta',
        content: `策略 ${name} v${newVersion} 更新${reason ? ': ' + reason : ''}`,
        tags: ['strategy-evolution'],
        source_tool: 'client',
      })
    } catch {
      // meta 节点创建失败不影响版本记录
    }

    // 记录到时间线
    try {
      db.prepare(`
        INSERT INTO timeline_events (type, subtype, title, detail, important, actor, created)
        VALUES ('config', 'strategy_update', ?, ?, 0, ?, datetime('now'))
      `).run(
        JSON.stringify({ key: 'strategy_updated', params: { name } }),
        JSON.stringify({ strategy_name: name, version: newVersion, action: reason?.includes('回滚') ? 'rollback' : 'update' }),
        changedBy === 'learning2' ? 'brain' : 'user',
      )
    } catch { /* 时间线记录不影响已经保存的设置。 */ }
  } catch (err) {
    log.error(`策略版本记录失败: ${(err as Error).message}`)
  }
}

/**
 * 从策略 .md 文件中解析参数表（与 server 端 loader.ts 的 parseParams 同逻辑）
 */
function parseParamsFromStrategy(content: string): Record<string, number | string | boolean> {
  const params: Record<string, number | string | boolean> = {}
  const lines = content.split('\n')
  for (const line of lines) {
    let key: string | null = null
    let val: string | null = null

    // 格式 1: 表格 | key | value | description |
    if (line.startsWith('|') && !line.match(/^\|\s*-+/)) {
      const cells = line.split('|').map(c => c.trim()).filter(Boolean)
      if (cells.length >= 2) {
        key = cells[0]
        val = cells[1]
        if (key === '参数' || key === 'param' || key === 'key') continue
      }
    }
    // 格式 2: 列表 - key: value
    else if (line.match(/^\s*-\s+\w[\w_]*\s*:/)) {
      const m = line.match(/^\s*-\s+([\w_]+)\s*:\s*(.+)$/)
      if (m) {
        key = m[1]
        val = m[2].trim()
      }
    }

    if (!key || val === null) continue

    // 类型推断
    if (val === 'true' || val === 'false') {
      params[key] = val === 'true'
    } else if (!isNaN(Number(val)) && val !== '') {
      params[key] = Number(val)
    } else {
      params[key] = val
    }
  }
  return params
}
