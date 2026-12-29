import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ensureSchema } from '../../src/db/schema.js'
import { seedLink, seedNode } from '../helpers/test-db.js'

const { handlers, electron } = vi.hoisted(() => {
  const handlers = new Map<string, () => unknown>()
  return { handlers, electron: { ipcMain: { handle: (key: string, fn: () => unknown) => handlers.set(key, fn) } } }
})
vi.mock('electron', () => electron)
vi.mock('../../client/node_modules/electron/index.js', () => electron)
import { registerStatsHandlers } from '../../client/electron/ipc/stats.js'

let dir: string
let db: Database.Database
let writer: Database.Database
const overview = () => handlers.get('stats:overview')!()
const tags = () => handlers.get('stats:dashboard-tags')!()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stats-snapshot-'))
  db = new Database(join(dir, 'test.sqlite'))
  ensureSchema(db)
  writer = new Database(db.name)
  registerStatsHandlers(db)
})
afterEach(() => {
  writer.close()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

it('一次概览只读同一个快照，下一次可见其他连接在聚合期间提交的变更', () => {
  const a = seedNode(db)
  const b = seedNode(db)
  seedLink(db, a.id, b.id)
  const valid = writer.prepare('SELECT json_valid(?)').pluck()
  let reads = 0
  db.function('json_valid', (raw: string) => {
    if (++reads === 1) writer.exec("UPDATE links SET status='pending'")
    return valid.get(raw)
  })
  expect(overview()).toMatchObject({ linkCount: 1, linksByStatus: { confirmed: 1, pending: 0 } })
  expect(overview()).toMatchObject({ linkCount: 0, linksByStatus: { confirmed: 0, pending: 1 } })
  db.exec("UPDATE links SET status='confirmed'")
  const refreshed = overview()
  expect(refreshed).toMatchObject({ linkCount: 1 })
  const scans = reads
  expect(overview()).toEqual(refreshed)
  expect(reads).toBe(scans)
})

it('跨 UTC 日或表结构变化时即使没有写入行也重新统计', () => {
  let today = '2026-01-08'
  const date = writer.prepare('SELECT date(?, ?)').pluck()
  db.function('date', { varargs: true }, (value: string, modifier = '+0 days') =>
    date.get(value === 'now' ? today : value, modifier))
  seedNode(db, { tags: ['only'] })
  db.exec("UPDATE nodes SET created='2026-01-01T03:00:00Z'")
  expect(overview()).toMatchObject({ recentCounts: [{ date: '2026-01-01', count: 1 }], byTag: [{ tag: 'only' }] })
  today = '2026-01-09'
  expect(overview()).toMatchObject({ recentCounts: [] })
  db.exec('ALTER TABLE tag_usage RENAME TO old_usage')
  expect(overview()).toMatchObject({ byTag: [] })
  db.exec('ALTER TABLE old_usage RENAME TO tag_usage')
  expect(overview()).toMatchObject({ byTag: [{ tag: 'only' }] })
})

it('标签统计遵循本地和跨连接提交，未提交的标签不能在回滚后复用', () => {
  seedNode(db, { tags: ['local'] })
  expect(tags()).toMatchObject([{ tag: 'local' }])
  writer.exec(`UPDATE nodes SET tags='["external","external"]'`)
  const visible = tags()
  expect(visible).toMatchObject([{ tag: 'external', count: 2 }])
  db.exec(`BEGIN; UPDATE nodes SET tags='["temporary"]'`)
  expect(tags()).toMatchObject([{ tag: 'temporary' }])
  db.exec('ROLLBACK')
  expect(tags()).toEqual(visible)
  db.exec('UPDATE nodes SET archived=1')
  expect(tags()).toEqual([])
})

it('分批聚合保留 64 位 rowid、最新活动、全部核心标签和二进制同分次序', () => {
  const core = Array.from({ length: 12 }, (_, i) => 'core-' + String(i).padStart(2, '0'))
  for (const tag of core) seedNode(db, { content: tag })
  db.exec(`
    UPDATE nodes SET is_tag=1;
    INSERT INTO nodes(rowid,id,type,content,tags,created)
      VALUES(-9223372036854775808,'first','fact','x','["many"]','2026-01-09');
    WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<1021)
      INSERT INTO nodes(id,type,content,tags,created) SELECT 'n'||i,'fact','x','["many"]','2026-01-01' FROM n;
    INSERT INTO nodes(rowid,id,type,content,tags,created) VALUES
      (9007199254740993,'penultimate','fact','x','["many"]','2026-01-02'),
      (9007199254740994,'last','fact','x','["many"]','2026-01-03');
  `)
  const extra = [...'abcdefg', '\ue000', '😀']
  db.prepare('UPDATE nodes SET tags=? WHERE id=?').run(JSON.stringify(['many', ...extra.reverse(), ...core, 'late', 'late']), 'last')
  const result = tags() as Array<{ tag: string }>
  expect(result[0]).toEqual({ tag: 'many', count: 1025, lastActivity: '2026-01-09', isCore: false })
  expect(result.map(r => r.tag)).toEqual(['many', 'late', ...core, ...'abcdefg', '\ue000'])
})
