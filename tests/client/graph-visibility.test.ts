import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { setupTestDb, seedNode, seedLink } from '../helpers/test-db.js'
import { writeStructureHolesCache, readStructureHolesCache } from '../../src/graph/structure-holes.js'

type Handler = (_event: unknown, ...args: unknown[]) => unknown
const { handlers, electron, worker, send } = vi.hoisted(() => {
  const handlers = new Map<string, Handler>()
  const send = vi.fn()
  return {
    handlers, send, worker: vi.fn(),
    electron: {
      ipcMain: { handle: (key: string, fn: Handler) => handlers.set(key, fn) },
      BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }] },
    },
  }
})
vi.mock('electron', () => electron)
vi.mock('../../client/node_modules/electron/index.js', () => electron)
vi.mock('../../client/electron/workers/structure-holes-runner.js', () => ({ runStructureHolesInWorker: worker }))

import { registerNodeHandlers } from '../../client/electron/ipc/nodes.js'
import { registerStatsHandlers } from '../../client/electron/ipc/stats.js'
import { registerTimelineHandlers } from '../../client/electron/ipc/timeline.js'

describe('图谱和统计 IPC', () => {
  let db: Database.Database
  const call = (name: string, ...args: unknown[]) => handlers.get(name)!(null, ...args)
  beforeEach(() => {
    vi.clearAllMocks()
    db = setupTestDb()
    registerNodeHandlers(db)
    registerStatsHandlers(db)
    registerTimelineHandlers(db)
  })
  afterEach(() => db.close())

  it('uses the UTC day of each operation and counts only confirmed live links in the dashboard', () => {
    const a = seedNode(db)
    const b = seedNode(db)
    const l = seedLink(db, a.id, b.id)!
    seedLink(db, b.id, a.id, { status: 'pending' })
    db.prepare("UPDATE links SET created=date('now') || 'T08:30:00+08:00' WHERE id=?").run(l.id)
    db.exec(`
      INSERT INTO operation_log(operation, tool, created) VALUES
        ('digest', 'agent', date('now') || 'T00:30:00+08:00'),
        ('digest', 'agent', date('now','+1 day') || 'T00:30:00+08:00'),
        ('recall', 'agent', datetime('now')),
        ('recall', 'agent', datetime('now','-10 days'))
    `)
    const today = db.prepare("SELECT date('now')").pluck().get()
    const stats = call('stats:dashboard-metrics') as { digestTrend: Array<{date: string; count: number}> }
    expect(stats).toMatchObject({ todayNewLinks: 1, todayDigests: 1, todayRecalls: 1 })
    expect(stats.digestTrend).toHaveLength(7)
    expect(stats.digestTrend.at(-1)).toEqual({ date: today, count: 1 })
    expect(stats.digestTrend.at(-2)?.count).toBe(1)
    db.prepare('UPDATE links SET deleted=1 WHERE id=?').run(l.id)
    expect(call('stats:dashboard-metrics')).toMatchObject({ todayNewLinks: 0 })
  })

  it.each(['archived', 'is_superseded'])('活跃图谱、最短路及旧缓存都排除 %s 节点', column => {
    const a = seedNode(db, { content: 'start', heat: 1 })
    const b = seedNode(db, { content: 'bridge', heat: 0.4 })
    const c = seedNode(db, { content: 'destination', heat: 0.5 })
    seedLink(db, a.id, b.id)
    seedLink(db, c.id, b.id)
    expect(call('nodes:path', a.id, c.id)).toEqual({ path: [a.id, b.id, c.id] })
    writeStructureHolesCache(db, [{ nodeA: a.id, nodeB: b.id, nodeAPreview: 'old', nodeBPreview: 'old', sharedCount: 2 }])
    expect(call('nodes:structureHoles', 5)).toMatchObject([{ nodeAPreview: 'start', nodeBPreview: 'bridge' }])
    db.prepare(`UPDATE nodes SET ${column}=1 WHERE id=?`).run(b.id)
    expect(call('nodes:structureHoles', 5)).toEqual([])
    expect(call('nodes:path', a.id, c.id)).toEqual({ path: [] })
    expect(call('nodes:graph', { graphLimit: 1 })).toMatchObject({ nodes: [{ id: a.id }], links: [] })
  })

  it('跨 400 节点边界不漏边、不重复，保留反向边及详情中的 UTF-16 截断', () => {
    const ids = Array.from({ length: 402 }, (_, i) => seedNode(db, { content: '😀'.repeat(80), heat: 1 - i / 1000 }).id)
    const before = seedLink(db, ids[0], ids[401])!
    const after = seedLink(db, ids[400], ids[1])!
    const other = seedLink(db, ids[1], ids[2])!
    db.prepare('UPDATE links SET deleted=1 WHERE id=?').run(other.id)
    const graph = call('nodes:graph', { graphLimit: 402 }) as { links: Array<{id: string}> }
    expect(graph.links.map(l => l.id)).toEqual([before.id, after.id])
    expect(call('nodes:get', ids[0])).toMatchObject({ links: [{ direction: 'outgoing', target_content_preview: '😀'.repeat(40) }] })
  }, 30_000)

  it('keeps legacy link fields and the SQLite BINARY order for non-BMP IDs', () => {
    db.exec('ALTER TABLE links ADD COLUMN refined INTEGER DEFAULT 0')
    const insert = db.prepare("INSERT INTO nodes(id,type,content,heat,created) VALUES (?,'fact',?,?,datetime('now'))")
    insert.run('root', 'root', 1)
    insert.run('😀', 'emoji', 0.25)
    insert.run('\ue000', 'other', 0.25)
    const first = seedLink(db, '😀', 'root')!
    const second = seedLink(db, '\ue000', 'root')!
    db.prepare('UPDATE links SET refined=1 WHERE id=?').run(first.id)
    const graph = call('nodes:graph', { graphLimit: 3 }) as { links: Array<{ id: string; refined: number }> }
    expect(graph.links).toMatchObject([{ id: second.id, refined: 0 }, { id: first.id, refined: 1 }])
    expect(call('nodes:graph', { graphLimit: 1 })).toMatchObject({
      nodes: [{ id: 'root' }, { id: '\ue000' }, { id: '😀' }],
      links: [{ id: second.id }, { id: first.id }],
    })
  })

  it('图谱和详情保留重复关系、扩展字段和旧文本，各条边的关系互相独立', () => {
    db.exec("ALTER TABLE nodes ADD COLUMN legacy_label TEXT DEFAULT '旧字段'")
    const hub = seedNode(db, { heat: 1, content: '图谱😀'.repeat(100) })
    const single = [{ confidence: 0.75, type: 'supports' }]
    const extended = [{ ...single[0], extra: { text: '原文' } }]
    const update = db.prepare('UPDATE links SET relation=? WHERE id=?')
    for (const value of [single, single, extended, extended, 'legacy']) {
      const target = seedNode(db, { heat: 0.2 })
      const link = seedLink(db, hub.id, target.id)!
      update.run(typeof value === 'string' ? value : JSON.stringify(value), link.id)
    }

    const graph = call('nodes:graph', { graphLimit: 1 }) as { nodes: unknown[] }
    expect(graph.nodes[0]).toEqual(db.prepare('SELECT * FROM nodes WHERE id=?').get(hub.id))
    for (const result of [graph, call('nodes:get', hub.id)]) {
      const { links } = result as { links: Array<{ relation: unknown }> }
      const relations = links.map(l => l.relation)
      expect(relations).toEqual([single, single, extended, extended, 'legacy'])
      expect(relations[0]).not.toBe(relations[1])
      expect((relations[0] as typeof single)[0]).not.toBe((relations[1] as typeof single)[0])
      expect((relations[2] as typeof extended)[0].extra).not.toBe((relations[3] as typeof extended)[0].extra)
    }
  })

  it('缓存载荷结构损坏时只触发一次重算和通知', async () => {
    db.exec("INSERT INTO structure_holes_cache (id,computed_at,payload) VALUES(1,datetime('now'),'{}')")
    expect(readStructureHolesCache(db)).toBeNull()
    worker.mockResolvedValueOnce([])
    expect(call('nodes:structureHoles', 10)).toEqual([])
    expect(call('nodes:structureHoles', 10)).toEqual([])
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(worker).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledOnce()
    expect(readStructureHolesCache(db)?.holes).toEqual([])
  })

  it('历史异常 JSON 不阻断仪表盘', () => {
    const a = seedNode(db, { content: 'one', tags: ['intact'] })
    const b = seedNode(db, { content: 'two' })
    const link = seedLink(db, a.id, b.id)!
    db.prepare("UPDATE nodes SET tags='bad data' WHERE id=?").run(b.id)
    db.prepare("UPDATE links SET relation='bad data' WHERE id=?").run(link.id)
    expect(call('stats:dashboard-tags')).toMatchObject([{ tag: 'intact', count: 1 }])
    expect(call('stats:overview')).toMatchObject({ linkCount: 1, linksByRelation: [{ relation: null, cnt: 1 }] })
  })

  it('时间线按原顺序合并三种来源，筛选、跨页和总数一致', () => {
    const node = seedNode(db, { content: 'current' })
    const created = '2026-06-01T02:03:04.000Z'
    db.prepare("INSERT INTO timeline_events(type,subtype,title,created) VALUES ('input','note','one',?)").run(created)
    db.prepare("INSERT INTO timeline_events(type,subtype,title,created) VALUES ('config','config','two',?)").run(created)
    const log = db.prepare("INSERT INTO operation_log(operation,tool,created) VALUES ('recall','client',?)")
    log.run(created)
    log.run(created)
    db.prepare("INSERT INTO node_versions(node_id,version,content,changed_at) VALUES (?,1,'first',?)").run(node.id, created)
    const all = call('timeline:list', { limit: 2, offset: 2 })
    expect(all).toMatchObject({ total: 5, events: [{ source: 'operation', id: 1 }, { source: 'operation', id: 2 }] })
    expect(call('timeline:list', { types: ['output'], actors: ['brain'], before: '2027', after: '2025' }))
      .toMatchObject({ total: 1, events: [{ source: 'version' }] })
    expect(call('timeline:list', { types: ['memory'] })).toMatchObject({ total: 1, events: [{ source: 'timeline' }] })
    expect(call('stats:dashboard-activity')).toMatchObject([
      { subtype: 'note' }, { subtype: 'recall' }, { subtype: 'recall' }, { subtype: 'reconsolidation' },
    ])
  })

  it('仪表盘保留重复标签计数和同分次序，降级标签不再标为核心', () => {
    const n = seedNode(db, { content: 'data', tags: ['B', 'B', 'a', '😀'] })
    call('nodes:promoteTag', 'a')
    call('nodes:promoteTag', 'a')
    expect(db.prepare('SELECT COUNT(*) FROM nodes WHERE is_tag=1').pluck().get()).toBe(1)
    expect(call('stats:dashboard-tags')).toMatchObject([
      { tag: 'B', count: 2, lastActivity: n.created }, { tag: 'a', isCore: true }, { tag: '😀', isCore: false },
    ])
    call('nodes:demoteTag', 'a')
    expect(db.prepare('SELECT archived FROM nodes WHERE is_tag=1').pluck().get()).toBe(1)
    expect(call('nodes:tags')).toContainEqual({ tag: 'a', count: 1, isCore: false })
  })

  it('降级复用的笔记只撤去标签角色，其他关系照旧', () => {
    const note = seedNode(db, { title: 'topic', content: 'source note', source_tool: 'obsidian' })
    const other = seedNode(db, { content: 'other' })
    db.prepare('UPDATE nodes SET is_tag=1 WHERE id=?').run(note.id)
    const tag = seedLink(db, other.id, note.id, { relation: [{ type: 'tagged', confidence: 1 }] })!
    const semantic = seedLink(db, note.id, other.id)!
    call('nodes:demoteTag', 'topic')
    expect(db.prepare('SELECT content, archived, is_tag, edit_seq FROM nodes WHERE id=?').get(note.id))
      .toEqual({ content: 'source note', archived: 0, is_tag: 0, edit_seq: 2 })
    const deleted = db.prepare('SELECT deleted FROM links WHERE id=?').pluck()
    expect(deleted.get(tag.id)).toBe(1)
    expect(deleted.get(semantic.id)).toBe(0)
  })

  it.each(['nodes:list', 'nodes:graph'])('%s 将反斜线、通配符和含引号的标签视为原文', channel => {
    const search = 'C:\\report_50%'
    const tag = 'team "R&D" \\ 50%_'
    const match = seedNode(db, { content: search, tags: [tag, 'extra'] })
    seedNode(db, { content: 'C:report_50%', tags: ['extra'] })
    seedNode(db, { content: 'C:\\reportA500', tags: [tag, 'extra'] })
    seedNode(db, { content: search, tags: [tag] })
    expect(call(channel, { search, tags: [tag, 'extra'] })).toMatchObject({ nodes: [{ id: match.id }] })
  })

  it('取消待确认标签后撤销，恢复原状态和强度，同时忽略无效的历史事件', () => {
    const a = seedNode(db, { tags: ['topic', 'other'] })
    const b = seedNode(db, { title: 'topic' })
    db.prepare('UPDATE nodes SET is_tag=1 WHERE id=?').run(b.id)
    const link = seedLink(db, a.id, b.id, { status: 'pending', strength: 0.6, relation: [{ type: 'tagged', confidence: 1 }] })!
    const tags = db.prepare('SELECT tags FROM nodes WHERE id=?').pluck()
    db.exec("INSERT INTO timeline_events(type,subtype,title,detail,created) VALUES ('memory','tag_rejected','x','bad','2025')")
    expect(call('links:rejectTag', link.id)).toMatchObject({ success: true })
    expect(JSON.parse(tags.get(a.id) as string)).toEqual(['other'])
    expect(call('links:undoRejectTag', link.id)).toEqual({ success: true })
    expect(db.prepare('SELECT status,strength FROM links WHERE id=?').get(link.id))
      .toEqual({ status: 'pending', strength: 0.6 })
    expect(JSON.parse(tags.get(a.id) as string)).toEqual(['other', 'topic'])
  })

  it('标签写入失败时整笔回滚，不单独拒绝链接', () => {
    const a = seedNode(db, { tags: ['topic'] })
    const b = seedNode(db, { title: 'topic' })
    db.prepare('UPDATE nodes SET is_tag=1 WHERE id=?').run(b.id)
    const link = seedLink(db, a.id, b.id, { relation: [{ type: 'tagged', confidence: 1 }] })!
    db.exec("CREATE TRIGGER block_tag_update BEFORE UPDATE OF tags ON nodes BEGIN SELECT RAISE(ABORT, 'blocked update'); END")
    expect(() => call('links:rejectTag', link.id)).toThrow('blocked update')
    expect(db.prepare('SELECT status FROM links WHERE id=?').pluck().get(link.id)).toBe('confirmed')
    expect(db.prepare('SELECT COUNT(*) FROM timeline_events').pluck().get()).toBe(0)
  })

  it('撤销不应变更已经被删除的链接，也不应覆盖源节点损坏的标签记录', () => {
    const a = seedNode(db, { tags: ['topic'] })
    const b = seedNode(db, { title: 'topic' })
    db.prepare('UPDATE nodes SET is_tag=1 WHERE id=?').run(b.id)
    const link = seedLink(db, a.id, b.id, { relation: [{ type: 'tagged', confidence: 1 }] })!
    call('links:rejectTag', link.id)
    db.prepare('UPDATE links SET deleted=1 WHERE id=?').run(link.id)
    expect(call('links:undoRejectTag', link.id)).toEqual({ success: false })
    db.prepare('UPDATE links SET deleted=0 WHERE id=?').run(link.id)
    db.prepare("UPDATE nodes SET tags='bad data' WHERE id=?").run(a.id)
    expect(call('links:undoRejectTag', link.id)).toEqual({ success: false })
    expect(db.prepare('SELECT tags FROM nodes WHERE id=?').pluck().get(a.id)).toBe('bad data')
    expect(db.prepare('SELECT status FROM links WHERE id=?').pluck().get(link.id)).toBe('rejected_by_user')
  })

  it('默认列表在同一时间按热度和写入顺序稳定翻页', () => {
    const ids = [0.3, 0.8, 0.5, 0.8, 0.1].map(heat => seedNode(db, { heat }).id)
    db.exec("UPDATE nodes SET created='2026-01-01T00:00:00Z'")
    const query = { heatMin: 0.2, limit: 2 }
    expect(call('nodes:list', query)).toMatchObject({ total: 4, nodes: [{ id: ids[1] }, { id: ids[3] }] })
    expect(call('nodes:list', { ...query, offset: 2 })).toMatchObject({ total: 4, nodes: [{ id: ids[2] }, { id: ids[0] }] })
    expect(call('nodes:list', { ...query, offset: 4 })).toEqual({ total: 4, nodes: [] })
  })

  it('最短路按原方向顺序打破平局，并保留十跳边界', () => {
    const ids = Array.from({ length: 12 }, () => seedNode(db).id)
    for (let i = 1; i < ids.length; i++) seedLink(db, ids[i - 1], ids[i])
    const alternative = seedNode(db)
    seedLink(db, alternative.id, ids[0])
    seedLink(db, alternative.id, ids[2])
    expect(call('nodes:path', ids[0], ids[10])).toEqual({ path: ids.slice(0, 11) })
    expect(call('nodes:path', ids[0], ids[11])).toEqual({ path: [] })
    db.prepare('UPDATE nodes SET archived=1 WHERE id=?').run(ids[1])
    expect(call('nodes:path', ids[0], ids[2])).toEqual({ path: [ids[0], alternative.id, ids[2]] })
  })

  it('时间线翻页只为本页生成完整正文，操作详情兼容超出 SQLite 变量上限的节点集合', () => {
    const a = seedNode(db, { title: '', content: '😀'.repeat(50) + '\nnext' })
    const b = seedNode(db, { title: 'full title', content: 'original' })
    const largeIds = JSON.stringify([...Array(33000).fill(a.id), b.id])
    db.prepare("INSERT INTO operation_log(operation,output_node_ids,created) VALUES ('digest',?,'2026')").run(largeIds)
    db.prepare("INSERT INTO node_versions(node_id,version,content,changed_at) VALUES (?,1,?,'2025')").run(a.id, '正文'.repeat(2000))
    let projections = 0
    db.function('json_object', { varargs: true }, (...fields) => {
      projections++
      const value: Record<string, unknown> = {}
      for (let i = 0; i < fields.length; i += 2) value[String(fields[i])] = fields[i + 1]
      return JSON.stringify(value)
    })
    const result = call('timeline:list', { offset: 1, limit: 1 }) as { total: number; events: Array<{ detail: string }> }
    expect(result.total).toBe(2)
    expect(projections).toBe(1)
    expect(JSON.parse(result.events[0].detail).content).toBe('正文'.repeat(2000))
    expect(call('timeline:resolve-nodes', [a.id, b.id])).toMatchObject({
      [a.id]: { title: '😀'.repeat(30) }, [b.id]: { title: 'full title' },
    })
    const detail = call('timeline:get', 1, 'operation') as { nodes: Array<{id: string}> }
    expect(detail.nodes.map(n => n.id).sort()).toEqual([a.id, b.id].sort())
    db.exec("UPDATE operation_log SET output_node_ids='legacy'")
    expect(call('timeline:get', 1, 'operation')).toMatchObject({ nodes: [] })
  })

  it('空标题的历史核心标签与晋升和降级使用相同名称', () => {
    const tag = seedNode(db, { title: '', content: 'legacy' })
    db.prepare('UPDATE nodes SET is_tag=1 WHERE id=?').run(tag.id)
    seedNode(db, { tags: ['legacy'] })
    expect(call('nodes:tags')).toContainEqual({ tag: 'legacy', count: 1, isCore: true })
    expect(call('stats:dashboard-tags')).toMatchObject([{ tag: 'legacy', isCore: true }])
  })

  it('手动晋升和解除标签沿用笔记的 ISO UTC 时间，可与同日操作按时间排序', () => {
    const note = seedNode(db, { tags: ['topic'], heat: 0.5 })
    db.prepare("UPDATE nodes SET created=date('now') || 'T00:00:00.000Z' WHERE id=?").run(note.id)
    call('nodes:promoteTag', 'topic')
    const tag = db.prepare('SELECT id,created FROM nodes WHERE is_tag=1').get() as { id: string; created: string }
    expect(tag.created).toMatch(/T\d\d:\d\d:\d\d\.\d{3}Z$/)
    expect(call('nodes:list', { limit: 1 })).toMatchObject({ nodes: [{ id: tag.id }] })
    const link = db.prepare('SELECT id FROM links WHERE to_id=?').pluck().get(tag.id)
    call('links:rejectTag', link)
    expect(db.prepare('SELECT created FROM timeline_events').pluck().get()).toMatch(/T\d\d:\d\d:\d\d\.\d{3}Z$/)
  })

  it('旧详情里的标签链接已被重新分类时，不应拒绝现在的语义关系', () => {
    const note = seedNode(db, { tags: ['topic'] })
    const target = seedNode(db, { title: 'topic' })
    const link = seedLink(db, note.id, target.id)!
    expect(call('links:rejectTag', link.id)).toMatchObject({ success: false })
    expect(db.prepare('SELECT status FROM links WHERE id=?').pluck().get(link.id)).toBe('confirmed')
    expect(db.prepare('SELECT tags FROM nodes WHERE id=?').pluck().get(note.id)).toBe('["topic"]')
  })
})
