/**
 * 数据变更检测器
 *
 * 每 8 秒轮询 SQLite 关键表的最新状态,检测到变化时通过 IPC 推送
 * 'data-changed' 事件到渲染进程。覆盖所有写入源(MCP 独立进程 + Daemon 主进程)。
 *
 * 没有提交时跳过图表扫描。发生写入后，在一个只读快照内比较各表，
 * 用编辑序号补足相同时间戳或跨设备时钟偏差，用热度和强度捕获不改 updated 的代谢。
 * 每个窗口只在发送成功后推进自己的基线，避免系统先唤醒、窗口后显示时丢失刷新。
 *
 * operation_log 只看 MAX(id)(只增不改),变化归入 'timeline' 范围:时间线列表和
 * 首页的最近活动、召回统计都读这张表,而 brain_prepare 和没有结果的 brain_recall
 * 只写它、不动 nodes / links / timeline_events。
 *
 * 老版本只看 MAX(rowid),node archive、supersede、refinement 调整、link 删除
 * 等都不触发 UI 刷新,用户必须手动切换页面才能看到最新状态。
 *
 * 修复 M28(2026-05-09):用独立的 readonly 连接轮询,避免与主进程写连接共享
 * busy_timeout 队列。WAL 模式下 readonly 不阻塞写,但若 daemon 正在写大事务,
 * 同一连接读仍可能被 busy_timeout 上限(10s)阻塞 UI。专用 readonly 连接绕过
 * 整个写锁链。
 */

import { BrowserWindow } from 'electron'
import Database from 'better-sqlite3'
import { getActivityState } from './activity-state'
import { createLogger } from '@server/utils/logger.js'

const log = createLogger('data-watcher')

// perf-optimization-2026-05-17 P2-3:3s → 8s。
// 3s 在 daemon 跑大事务时即便 readonly 也要争 CPU;UI 数据变化的感知延迟
// 从 ~1.5s 变 ~4s,但仍快于人眼对"列表自动刷新"的关注阈值。代价是后台
// SQL 频率 ↓ ~60%。
const POLL_INTERVAL_MS = 8_000

interface Snapshot {
  revision: string
  timeline: string
  nodes: string
  links: string
}

const scopes = ['timeline', 'nodes', 'links'] as const
let stopCurrent: (() => void) | null = null

function snapshotTable(db: Database.Database, table: 'nodes' | 'links'): string {
  const metrics = table === 'nodes'
    ? 'TOTAL(heat), TOTAL(version), TOTAL(archived)'
    : 'TOTAL(strength), TOTAL(deleted)'
  // 单独取最大 rowid 和行数，SQLite 可直接定位末行并走快速计数。
  return db.prepare(`
    SELECT json_array(
      (SELECT MAX(rowid) FROM ${table}), MAX(updated), (SELECT COUNT(*) FROM ${table}),
      TOTAL(edit_seq), ${metrics}
    ) FROM ${table}
  `).pluck().get() as string
}

function readSnapshot(db: Database.Database, previous?: Snapshot): Snapshot {
  return db.transaction(() => {
    // data_version 跟踪其他连接，total_changes 覆盖降级到写连接时的本地写入。
    // 版本和数据须在同一事务内读取，避免把旧内容缓存到新版本。
    const revision = db.prepare(`
      SELECT total_changes() || ':' || data_version || ':' || schema_version
      FROM pragma_data_version, pragma_schema_version
    `).pluck().get() as string
    if (previous?.revision === revision) return previous
    const timeline = db.prepare(`
      SELECT json_array((SELECT MAX(id) FROM timeline_events), (SELECT MAX(id) FROM operation_log))
    `).pluck().get() as string
    return { revision, timeline, nodes: snapshotTable(db, 'nodes'), links: snapshotTable(db, 'links') }
  })()
}

export function startDataWatcher(db: Database.Database): void {
  if (stopCurrent) return // 降级连接在 idle 期间既没有独立连接也没有 timer，仍处于已启动状态。

  let pollDb: Database.Database
  try {
    pollDb = new Database(db.name, { readonly: true, fileMustExist: true })
  } catch {
    pollDb = db
  }

  let latest: Snapshot | undefined
  let readFailed = false
  const sent = new WeakMap<BrowserWindow, Snapshot>()
  const refresh = () => {
    // 不缓存写连接尚可回滚的内容。首次读失败也保留订阅，下轮成功时完整刷新。
    if (pollDb.inTransaction) return
    try {
      latest = readSnapshot(pollDb, latest)
      readFailed = false
    } catch (err) {
      if (!readFailed) log.warn(`data snapshot failed, will retry: ${(err as Error).message}`)
      readFailed = true
    }
  }
  refresh()
  const baseline = latest

  const poll = () => {
    refresh()
    const current = latest
    if (!current) return
    for (const win of BrowserWindow.getAllWindows()) {
      const previous = sent.get(win) ?? baseline
      if (previous === current) continue
      try {
        if (win.isDestroyed() || !win.isVisible()) continue
        const changed = scopes.filter(scope => previous?.[scope] !== current[scope])
        if (changed.length) win.webContents.send('data-changed', { scopes: changed })
        sent.set(win, current)
      } catch (err) {
        log.warn(`data-changed delivery failed, will retry: ${(err as Error).message}`)
      }
    }
  }

  let timer: ReturnType<typeof setInterval> | null = null
  const pause = () => {
    if (timer) clearInterval(timer)
    timer = null
  }
  const activity = getActivityState()
  if (activity.getState() === 'active') timer = setInterval(poll, POLL_INTERVAL_MS)
  const unsubscribe = activity.onChange((state) => {
    if (state === 'idle') {
      pause()
    } else {
      timer ??= setInterval(poll, POLL_INTERVAL_MS)
      poll()
    }
  })
  stopCurrent = () => {
    unsubscribe()
    pause()
    if (pollDb !== db) {
      try { pollDb.close() } catch (err) {
        log.warn(`watcherDb close failed: ${(err as Error).message}`)
      }
    }
  }
}

export function stopDataWatcher(): void {
  stopCurrent?.()
  stopCurrent = null
}
