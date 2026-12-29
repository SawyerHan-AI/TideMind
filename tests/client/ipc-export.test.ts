import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { setupTestDb, seedNode, seedLink } from '../helpers/test-db.js'
import { updateNode } from '../../src/db/nodes.js'

const { handlers, electronMock, saveDialog, io } = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const saveDialog = vi.fn()
  return {
    handlers, saveDialog, io: { failWrite: false },
    electronMock: {
      ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler) },
      dialog: { showSaveDialog: saveDialog },
    },
  }
})
vi.mock('electron', () => electronMock)
vi.mock('../../client/node_modules/electron/index.js', () => electronMock)
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args)
      if (io.failWrite) file.writeFile = async () => {
        await file.write('partial')
        throw new Error('ENOSPC')
      }
      return file
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      if (!io.failWrite) return fs.writeFile(...args)
      await fs.writeFile(args[0], 'partial')
      throw new Error('ENOSPC')
    },
  }
})

const { registerExportHandlers } = await import('../../client/electron/ipc/export.js')
const invoke = (format: string, ...args: unknown[]) => handlers.get('export:' + format)!({}, ...args)
const markdown = (scope: object) => invoke('markdown', scope) as string
const json = (scope: object) => invoke('json', scope) as {
  nodes: Array<{ id: string }>
  links: unknown[]
  modelConnections?: unknown[]
  nodeVersions?: unknown[]
  paramAdjustments?: unknown[]
}

describe('桌面数据导出', () => {
  let db: Database.Database
  beforeEach(() => {
    db = setupTestDb()
    registerExportHandlers(db, '')
  })
  afterEach(() => {
    io.failWrite = false
    saveDialog.mockReset()
    vi.restoreAllMocks()
    db.close()
  })

  it('纯日期按 UTC 包含首尾全天，精确时间保留开区间', () => {
    const insert = db.prepare("INSERT INTO nodes (id, type, content, created) VALUES (?, 'fact', ?, ?)")
    insert.run('prev', 'previous', '2026-12-28T23:59:59.999Z')
    insert.run('start', 'midnight', '2026-12-29T00:00:00.000Z')
    insert.run('middle', 'noon', '2026-12-29 12:00:00')
    insert.run('end', 'last second', '2026-12-29T23:59:59.999Z')
    insert.run('offset', 'with offset', '2026-12-30T01:45:00+02:00')
    insert.run('next', 'following', '2026-12-30T00:00:00.000Z')
    const sameDay = { after: '2026-12-29', before: '2026-12-29' }
    expect(json(sameDay).nodes.map(node => node.id).sort())
      .toEqual(['end', 'middle', 'offset', 'start'])
    const md = markdown(sameDay)
    expect(md).toContain('## Nodes (4)')
    expect(md).toContain('last second')
    expect(md).not.toContain('following')
    expect(json({ before: '2026-12-29T00:00:00.000Z' }).nodes.map(n => n.id))
      .toEqual(['prev'])
  })

  it('标签按 JSON 数组成员精确匹配，保留引号、反斜线和通配符', () => {
    const tag = 'Demo"\\x_%'
    const node = seedNode(db, { content: '匹配', tags: [tag, 'AI'] })
    seedNode(db, { content: '同名小写', tags: [tag.toLowerCase(), 'ai'] })
    db.exec(`INSERT INTO nodes (id, type, content, created, tags) VALUES
      ('legacy','fact','旧格式','2026-12-29','{invalid'),
      ('object','fact','对象','2026-12-29','{"key":"AI"}')`)
    for (const selected of [tag, 'AI']) {
      expect(json({ tag: selected }).nodes).toMatchObject([{ id: node.id }])
      expect(markdown({ tag: selected })).toContain('## Nodes (1)')
    }
  })

  it.each(['json', 'markdown'])('%s 的各表读在同一事务内，不逐条查询相邻节点', format => {
    const root = seedNode(db, { content: 'hub', tags: ['hub'] })
    for (let i = 0; i < 24; i++) seedLink(db, root.id, seedNode(db, { content: 'neighbor ' + i }).id)
    const prepare = db.prepare.bind(db)
    const reads: boolean[] = []
    vi.spyOn(db, 'prepare').mockImplementation(sql => {
      if (/^\s*SELECT/i.test(sql)) reads.push(db.inTransaction)
      return prepare(sql)
    })
    for (const scope of [{}, { tag: 'hub' }]) {
      reads.length = 0
      if (format === 'markdown') {
        const result = markdown(scope)
        expect(result).toContain('→ [supports] neighbor 23')
        if (!scope.tag) expect(result).toContain('← [supports] hub')
      } else {
        expect(json(scope).links).toHaveLength(24)
      }
      expect(reads.length).toBeGreaterThan(0)
      expect(reads.every(Boolean)).toBe(true)
      expect(reads.length).toBeLessThan(20)
      expect(db.inTransaction).toBe(false)
    }
  })

  it.each(['json', 'markdown'])('%s 读取节点与链接之间发生其他连接提交时仍返回同一快照', format => {
    const dir = mkdtempSync(join(tmpdir(), 'export-wal-'))
    const file = join(dir, 'test.sqlite')
    const root = seedNode(db, { content: 'earlier' })
    writeFileSync(file, db.serialize())
    const reader = new Database(file)
    reader.pragma('journal_mode = WAL')
    const writer = new Database(file)
    try {
      registerExportHandlers(reader, '')
      const prepare = reader.prepare.bind(reader)
      let committed = false
      vi.spyOn(reader, 'prepare').mockImplementation(sql => {
        if (!committed && /FROM (links|node_versions)\b/.test(sql)) {
          writer.transaction(() => {
            updateNode(writer, root.id, { content: 'later' })
            seedLink(writer, root.id, seedNode(writer, { content: 'neighbor' }).id)
          })()
          committed = true
        }
        return prepare(sql)
      })
      if (format === 'json') {
        expect(json({})).toMatchObject({ nodes: [{ content: 'earlier' }], links: [], nodeVersions: [] })
      } else {
        const text = markdown({})
        expect(text).toContain('earlier')
        expect(text).not.toMatch(/#### History|#### Links|neighbor/)
      }
      expect(committed).toBe(true)
      expect(json({}).links).toHaveLength(1)
    } finally {
      reader.close()
      writer.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('全量保留归档、历史和已脱敏的连接，过滤保留两端重叠和跨范围的有效边', () => {
    const first = seedNode(db, { content: 'before', tags: ['group'] })
    const outside = seedNode(db, { content: 'external' })
    const last = seedNode(db, { content: 'last', tags: ['group'] })
    updateNode(db, first.id, { content: 'after', archived: 1 })
    seedLink(db, outside.id, first.id)
    seedLink(db, first.id, last.id)
    const deleted = seedLink(db, last.id, outside.id)!
    db.prepare('UPDATE links SET deleted = 1 WHERE id = ?').run(deleted.id)
    db.exec(`INSERT INTO model_connections (id, name, provider_type, credentials, created)
      VALUES ('testing', 'Test', 'test', 'mock-secret', '2026-12-29')`)
    const full = json({})
    expect(full.nodes).toHaveLength(3)
    expect(full.links).toHaveLength(2)
    expect(full.nodeVersions).toMatchObject([{ content: 'before' }])
    expect(full.modelConnections).toContainEqual(expect.objectContaining({ credentials: '[REDACTED]' }))
    expect(JSON.stringify(full)).not.toContain('mock-secret')
    const filtered = json({ tag: 'group' })
    expect(filtered.nodes).toHaveLength(2)
    expect(filtered.links).toHaveLength(2)
    expect(filtered.nodeVersions).toBeUndefined()
    const md = markdown({})
    expect(md).toContain('#### History')
    expect(md).toContain('- **Archived**')
    expect(md.match(/\[supports\]/g)).toHaveLength(4)
    expect(markdown({ tag: 'group' })).not.toContain('#### History')
  })

  it('大范围筛选只导出一次跨批次链接，Markdown 保持出入边顺序和自环语义', () => {
    db.exec(`
      WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<405)
      INSERT INTO nodes(id, type, content, created, tags)
      SELECT printf('item-%03d', i), 'fact', printf('node-%03d', i), datetime('2026-12-01', i || ' seconds'), '["large"]' FROM seq;
      INSERT INTO links(id, from_id, to_id, relation, created) VALUES
        ('a', 'item-000', 'item-405', 'first', '2026-12-29'),
        ('b', 'item-405', 'item-000', 'incoming', '2026-12-29'),
        ('c', 'item-000', 'item-000', 'self', '2026-12-29')
    `)
    const scope = { tag: 'large' }
    expect(json(scope).links).toHaveLength(3)
    for (const filter of [{}, scope]) {
      const md = markdown(filter)
      expect(md.match(/\[self\]/g)).toHaveLength(1)
      expect(md).toContain([
        '- → [first] node-405 (strength: 0.5)',
        '- → [self] node-000 (strength: 0.5)',
        '- ← [incoming] node-405 (strength: 0.5)',
      ].join('\n'))
    }
  })

  it('仅缺少旧版可选表时返回空表，读取异常不能伪装成完整导出', () => {
    db.exec('DROP TABLE param_adjustments')
    expect(json({}).paramAdjustments).toEqual([])
    db.exec('ALTER TABLE param_feedback RENAME COLUMN created TO invalid_column')
    expect(() => json({})).toThrow(/created/)
    expect(db.inTransaction).toBe(false)
  })

  it('保存取消不写文件，空间不足时保留旧文件，重试成功保持软链接', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'export-test-'))
    const file = join(dir, 'memory.json')
    const link = join(dir, 'link.json')
    try {
      writeFileSync(file, 'old')
      symlinkSync(file, link)
      saveDialog.mockResolvedValue({ filePath: link, canceled: false })
        .mockResolvedValueOnce({ filePath: link, canceled: true })
      const save = () => invoke('save-file', '新导出', 'memory.json')
      expect(await save()).toEqual({ saved: false })
      expect(readFileSync(file, 'utf8')).toBe('old')
      io.failWrite = true
      await expect(save()).rejects.toThrow('ENOSPC')
      expect(readFileSync(file, 'utf8')).toBe('old')
      expect(readdirSync(dir).sort()).toEqual(['link.json', 'memory.json'])
      io.failWrite = false
      expect(await save()).toEqual({ saved: true, path: link })
      expect(lstatSync(link).isSymbolicLink()).toBe(true)
      expect(readFileSync(file, 'utf8')).toBe('新导出')
      const fresh = join(dir, 'new.json')
      saveDialog.mockResolvedValueOnce({ filePath: fresh, canceled: false })
      expect(await save()).toEqual({ saved: true, path: fresh })
      expect(readFileSync(fresh, 'utf8')).toBe('新导出')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
