/** 内存库覆盖写连接降级路径，独立 WAL 临时库覆盖实际只读轮询和其他连接的提交。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import { setupTestDb, seedNode, seedLink } from '../helpers/test-db.js'
import { logOperation, logTimelineEvent } from '../../src/db/log.js'

const { electronMock, sent, win, windows } = vi.hoisted(() => {
  const sent: Array<{ channel: string; payload: { scopes: string[] } }> = []
  const win = {
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: { send: (channel: string, payload: { scopes: string[] }) => { sent.push({ channel, payload }) } },
  }
  const windows = [win]
  return { sent, win, windows, electronMock: { BrowserWindow: { getAllWindows: () => windows } } }
})
vi.mock('electron', () => electronMock)
vi.mock('../../client/node_modules/electron/index.js', () => electronMock)
vi.mock('../../client/node_modules/better-sqlite3/lib/index.js', async () => {
  const { createRequire } = await import('node:module')
  return { default: createRequire(import.meta.url)('better-sqlite3') }
})

const { startDataWatcher, stopDataWatcher } = await import('../../client/electron/data-watcher.js')
const { getActivityState } = await import('../../client/electron/activity-state.js')

const POLL_MS = 8_000

describe('data-watcher', { timeout: 30_000 }, () => {
  let db: Database.Database

  beforeEach(() => {
    vi.useFakeTimers()
    getActivityState().__resetForTests()
    sent.length = 0
    db = setupTestDb()
    seedNode(db, { content: '星海科技季度复盘' })
    logTimelineEvent(db, { type: 'digest', subtype: 'created', title: '初始事件' })
    logOperation(db, { operation: 'digest', input_summary: '初始操作' })
    startDataWatcher(db)
  })

  afterEach(() => {
    stopDataWatcher()
    windows.splice(0, windows.length, win)
    vi.restoreAllMocks()
    getActivityState().__resetForTests()
    vi.useRealTimers()
    db.close()
  })

  it('没有任何变化时不推送', () => {
    vi.advanceTimersByTime(POLL_MS * 3)
    expect(sent).toEqual([])
  })

  it('只有 operation_log 新增一行时,按 timeline 范围推送', () => {
    logOperation(db, { operation: 'prepare', input_summary: 'DataPilot 会话开始' })
    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toEqual([{ channel: 'data-changed', payload: { scopes: ['timeline'] } }])

    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toHaveLength(1)
  })

  it('timeline_events 与 operation_log 同时变化时 timeline 只出现一次', () => {
    logTimelineEvent(db, { type: 'digest', subtype: 'created', title: '新事件' })
    logOperation(db, { operation: 'recall', input_summary: '没有结果的检索' })
    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toEqual([{ channel: 'data-changed', payload: { scopes: ['timeline'] } }])
  })

  it('nodes 变化仍按 nodes 范围推送', () => {
    seedNode(db, { content: 'DataPilot 上线计划' })
    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toHaveLength(1)
    expect(sent[0].payload.scopes).toContain('nodes')
    expect(sent[0].payload.scopes).not.toContain('timeline')
  })

  it('无写入时跳过图表扫描，只有无关表变化时不误报', () => {
    const prepare = vi.spyOn(db, 'prepare')
    vi.advanceTimersByTime(POLL_MS * 3)
    expect(prepare.mock.calls.some(([sql]) => /FROM (nodes|links)\b/i.test(String(sql)))).toBe(false)
    db.exec("INSERT INTO metadata VALUES ('unrelated', 'value')")
    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toEqual([])
  })

  it('同一时间戳的内容改写和链接软删除均会刷新', () => {
    const left = seedNode(db)
    const right = seedNode(db)
    const link = seedLink(db, left.id, right.id)!
    vi.advanceTimersByTime(POLL_MS)
    sent.length = 0
    db.prepare('UPDATE nodes SET content = ?, edit_seq = edit_seq + 1 WHERE id = ?').run('新内容', left.id)
    db.prepare('UPDATE links SET deleted = 1, edit_seq = edit_seq + 1 WHERE id = ?').run(link.id)
    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toEqual([{ channel: 'data-changed', payload: { scopes: ['nodes', 'links'] } }])
  })

  it('不改变 updated 的衰减与强度同步也会刷新', () => {
    const link = seedLink(db, seedNode(db).id, seedNode(db).id)!
    vi.advanceTimersByTime(POLL_MS)
    sent.length = 0
    db.prepare('UPDATE nodes SET heat = 0.14 WHERE id = ?').run(link.from_id)
    db.prepare('UPDATE links SET strength = 0.21 WHERE id = ?').run(link.id)
    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toEqual([{ channel: 'data-changed', payload: { scopes: ['nodes', 'links'] } }])
  })

  it('系统恢复早于窗口显示时不丢失刷新', () => {
    const visible = vi.spyOn(win, 'isVisible').mockReturnValue(false)
    getActivityState().notifySuspend()
    seedNode(db)
    getActivityState().notifyResume('resume')
    logOperation(db, { operation: 'prepare', input_summary: '仍在后台' })
    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toEqual([])
    visible.mockReturnValue(true)
    getActivityState().notifyVisible('show')
    vi.advanceTimersByTime(POLL_MS * 2)
    expect(sent).toEqual([{ channel: 'data-changed', payload: { scopes: ['timeline', 'nodes'] } }])
  })

  it('一个窗口发送异常不妨碍其他窗口，失败窗口单独补发', () => {
    const send = vi.fn().mockImplementationOnce(() => { throw new Error('renderer unavailable') })
    windows.unshift({ ...win, webContents: { send } })
    seedNode(db)
    vi.advanceTimersByTime(POLL_MS * 3)
    expect(sent).toEqual([{ channel: 'data-changed', payload: { scopes: ['nodes'] } }])
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith('data-changed', { scopes: ['nodes'] })
  })

  it('降级连接在 idle 时重复启动只订阅一次，停止后不能被唤醒', () => {
    getActivityState().notifyHidden('hide')
    startDataWatcher(db)
    expect(getActivityState().listenerCount('change')).toBe(1)
    stopDataWatcher()
    expect(getActivityState().listenerCount('change')).toBe(0)
    seedNode(db)
    getActivityState().notifyVisible('show')
    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toEqual([])
    expect(db.open).toBe(true)
  })

  it('首次读取失败仍能在下次轮询恢复，不遗漏失败期间的变化', () => {
    stopDataWatcher()
    vi.spyOn(db, 'prepare').mockImplementationOnce(() => { throw new Error('database is locked') })
    startDataWatcher(db)
    seedNode(db)
    vi.advanceTimersByTime(POLL_MS * 2)
    expect(sent).toHaveLength(1)
    expect(sent[0].payload.scopes).toContain('nodes')
  })

  it('读取中途失败不缓存新版本，未再写入也会重试', () => {
    seedNode(db)
    const prepare = db.prepare.bind(db)
    let fail = true
    vi.spyOn(db, 'prepare').mockImplementation(sql => {
      if (fail && /FROM links/.test(sql)) {
        fail = false
        throw new Error('database is locked')
      }
      return prepare(sql)
    })
    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toEqual([])
    vi.advanceTimersByTime(POLL_MS * 2)
    expect(sent).toEqual([{ channel: 'data-changed', payload: { scopes: ['nodes'] } }])
  })

  it('降级连接忽略未提交和回滚的变更', () => {
    db.exec('BEGIN')
    seedNode(db)
    vi.advanceTimersByTime(POLL_MS)
    db.exec('ROLLBACK')
    vi.advanceTimersByTime(POLL_MS)
    expect(sent).toEqual([])
  })

  it('独立只读连接能观察其他连接提交，停止时只关闭自己的连接', () => {
    stopDataWatcher()
    const dir = mkdtempSync(join(tmpdir(), 'watcher-wal-'))
    const file = join(dir, 'test.sqlite')
    writeFileSync(file, db.serialize())
    const client = new Database(file, { timeout: 100 })
    client.pragma('journal_mode = WAL')
    const writer = new Database(file)
    try {
      const prepare = vi.spyOn(client, 'prepare')
      startDataWatcher(client)
      writer.exec('BEGIN')
      seedNode(writer)
      vi.advanceTimersByTime(POLL_MS)
      expect(sent).toEqual([])
      writer.exec('COMMIT')
      vi.advanceTimersByTime(POLL_MS * 2)
      expect(sent).toEqual([{ channel: 'data-changed', payload: { scopes: ['nodes'] } }])
      expect(prepare).not.toHaveBeenCalled()
      stopDataWatcher()
      writer.close()
      expect(client.pragma('journal_mode = DELETE', { simple: true })).toBe('delete')
    } finally {
      stopDataWatcher()
      if (writer.open) writer.close()
      client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
