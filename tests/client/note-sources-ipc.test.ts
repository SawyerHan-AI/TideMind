import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureSchema } from '@server/db/schema.js'
import { initSessionManager, type InitSessionContext, type ToolType } from '@server/integrations/shared/init-session.js'
import {
  archiveNoteSource, createNoteSource, deleteNoteSource, getNoteSource, markInitialized,
  noteSourceRuntime, startAllNoteSources, stopAllNoteSourcesAsync, unarchiveNoteSource, updateNoteSource,
} from '@server/integrations/shared/note-sources.js'
import { registerNoteSourceHandlers } from '../../client/electron/ipc/note-sources.js'

type Runner = (db: Database.Database, ctx: InitSessionContext, path: string) => Promise<{ nodesCreated: number; totalPages?: number }>
type Handler = (event: unknown, ...args: unknown[]) => unknown
const { handlers, electron, dbRef, runtime, appleDb } = vi.hoisted(() => {
  const handlers = new Map<string, Handler>()
  const makeRuntime = () => ({
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), stopAll: vi.fn(async () => {}),
    preview: vi.fn(async () => ({ totalPages: 3 })), progress: vi.fn(() => ({ phase: 'processing' })),
    rescan: vi.fn(async () => {}), run: vi.fn<Runner>(async () => ({ nodesCreated: 3 })),
  })
  return {
    handlers,
    electron: {
      ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler) },
      BrowserWindow: { getAllWindows: () => [] },
    },
    dbRef: {} as { db: Database.Database },
    runtime: { logseq: makeRuntime(), obsidian: makeRuntime(), 'apple-notes': makeRuntime(), notion: makeRuntime() },
    appleDb: { open: vi.fn(), close: vi.fn(), count: vi.fn() },
  }
})

vi.mock('electron', () => electron)
vi.mock('../../client/node_modules/electron/index.js', () => electron)
vi.mock('../../client/electron/db.js', () => ({ getClientDb: () => dbRef.db }))
vi.mock('../../client/electron/i18n.js', () => ({ mainT: (key: string) => key }))
vi.mock('@server/db/connection.js', () => ({ getDb: () => dbRef.db, getExistingDb: () => dbRef.db }))
vi.mock('@server/integrations/apple-notes/database.js', async importOriginal => ({
  ...await importOriginal<typeof import('@server/integrations/apple-notes/database.js')>(),
  openNoteStoreDb: appleDb.open,
  detectSchemaVersion: () => 'fixture',
  countNotes: appleDb.count,
}))
vi.mock('@server/integrations/logseq/index.js', () => ({
  startLogseqSource: runtime.logseq.start, stopLogseqSource: runtime.logseq.stop,
  stopLogseqIntegration: runtime.logseq.stopAll, triggerFullRescan: runtime.logseq.rescan,
}))
vi.mock('@server/integrations/obsidian/index.js', () => ({
  startObsidianSource: runtime.obsidian.start, stopObsidianSource: runtime.obsidian.stop,
  stopObsidianIntegration: runtime.obsidian.stopAll, triggerFullRescan: runtime.obsidian.rescan,
}))
vi.mock('@server/integrations/apple-notes/index.js', () => ({
  startAppleNotesSource: runtime['apple-notes'].start, stopAppleNotesSource: runtime['apple-notes'].stop,
  stopAppleNotesIntegration: runtime['apple-notes'].stopAll, triggerFullRescan: runtime['apple-notes'].rescan,
  getImportProgress: runtime['apple-notes'].progress,
}))
vi.mock('@server/integrations/notion/api-client.js', () => ({
  validateToken: vi.fn(), listAllPages: vi.fn(), getPageProperties: vi.fn(),
}))
vi.mock('@server/integrations/notion/index.js', () => ({
  startNotionSource: runtime.notion.start, stopNotionSource: runtime.notion.stop,
  stopNotionIntegration: runtime.notion.stopAll, triggerFullRescan: runtime.notion.rescan,
}))
vi.mock('@server/integrations/logseq/initialization.js', () => ({ runInitialization: runtime.logseq.run }))
vi.mock('@server/integrations/obsidian/initialization.js', () => ({ runInitialization: runtime.obsidian.run }))
vi.mock('@server/integrations/apple-notes/initialization.js', () => ({ runInitialization: runtime['apple-notes'].run }))
vi.mock('@server/integrations/notion/initialization.js', () => ({
  runInitialization: runtime.notion.run, previewInit: runtime.notion.preview,
}))
vi.mock('@server/integrations/logseq/queue.js', () => ({ getImportProgress: runtime.logseq.progress }))
vi.mock('@server/integrations/obsidian/queue.js', () => ({ getImportProgress: runtime.obsidian.progress }))
vi.mock('@server/integrations/notion/queue.js', () => ({ getImportProgress: runtime.notion.progress }))

const call = (name: string, ...args: unknown[]) => handlers.get('note-sources:' + name)!(null, ...args)
const tools: ToolType[] = ['logseq', 'obsidian', 'apple-notes', 'notion']
const pathFor = (tool: ToolType) => ({
  logseq: '/Volumes/fixture/graph', obsidian: '/Volumes/fixture/notes',
  'apple-notes': '/fixture/NoteStore.sqlite?accounts=1,3', notion: 'notion://fixture-token',
})[tool]

function source(toolType: ToolType, initialized = true) {
  const row = createNoteSource(dbRef.db, { name: 'fixture', toolType, path: pathFor(toolType) })
  if (initialized) markInitialized(dbRef.db, row.id)
  return row.id
}

function gate() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  return { waiting, release }
}

beforeEach(async () => {
  vi.resetAllMocks()
  dbRef.db = new Database(':memory:')
  ensureSchema(dbRef.db)
  await startAllNoteSources(dbRef.db)
  registerNoteSourceHandlers()
})

afterEach(() => {
  for (const id of dbRef.db.prepare('SELECT id FROM note_sources').pluck().all() as string[]) {
    initSessionManager.discard(id)
  }
  dbRef.db.close()
})

describe.each(tools)('%s 笔记源 IPC', tool => {
  const adapter = runtime[tool]

  it('发布 done 前已完成监听交接，并且 initialized 已可读取', async () => {
    const id = source(tool, false)
    const atDone: number[] = []
    const off = initSessionManager.on('transition', snap => {
      if (snap.sourceId === id && snap.status === 'done') atDone.push(getNoteSource(dbRef.db, id)!.initialized)
    })
    try {
      expect(await call('init-start', id)).toMatchObject({ success: true, data: { nodesCreated: 3 } })
      expect(adapter.run).toHaveBeenCalledWith(dbRef.db, expect.objectContaining({ sourceId: id }), pathFor(tool).replace(/^notion:\/\//, ''))
      expect(adapter.start).toHaveBeenCalledWith(dbRef.db, id, pathFor(tool), 60)
      expect(atDone).toEqual([1])
    } finally { off() }
  })

  it('归档中止正在进行的初始化，恢复未完成来源时不启动全量导入', async () => {
    const id = source(tool, false)
    const ready = gate()
    const pause = gate()
    adapter.run.mockImplementationOnce(async (_db, ctx) => {
      ready.release()
      ctx.signal.addEventListener('abort', pause.release)
      await pause.waiting
      return { nodesCreated: 3 }
    })
    const started = call('init-start', id)
    await ready.waiting
    try {
      await call('archive', id)
      expect(adapter.run.mock.calls[0][1].signal.aborted).toBe(true)
      expect(await started).toMatchObject({ success: false })
      expect(await call('init-start', id)).toMatchObject({ success: false })
      await call('unarchive', id)
      expect(getNoteSource(dbRef.db, id)).toMatchObject({ initialized: 0, archived: 0 })
      expect(adapter.start).not.toHaveBeenCalled()
    } finally {
      pause.release()
      await started
    }
  })

  it('统计和导入状态都读取对应来源的进度', async () => {
    const id = source(tool)
    expect(await call('import-status', id)).toMatchObject({ phase: 'processing' })
    expect(await call('stats', id)).toMatchObject({ syncing: true })
    expect(adapter.progress).toHaveBeenCalledWith(id)
  })

  it('更改轮询间隔刷新实例，重命名不重启实例', async () => {
    const id = source(tool)
    await call('update', id, { pollInterval: 180 })
    await call('update', id, { name: 'renamed' })
    expect(adapter.start).toHaveBeenCalledExactlyOnceWith(dbRef.db, id, pathFor(tool), 180)
  })

  it('重扫和恢复操作排到归档之后时不得重新拉起监听或写入', async () => {
    const id = source(tool)
    archiveNoteSource(dbRef.db, id)
    const resume = call('unarchive', id)
    expect(getNoteSource(dbRef.db, id)?.archived).toEqual(0)
    archiveNoteSource(dbRef.db, id)
    await resume
    expect(adapter.start).not.toHaveBeenCalled()

    unarchiveNoteSource(dbRef.db, id)
    const scan = call('trigger-import', id)
    archiveNoteSource(dbRef.db, id)
    expect(await scan).toMatchObject({ success: false })
    expect(adapter.rescan).not.toHaveBeenCalled()
    await call('archive', id)
    expect(adapter.stop).toHaveBeenCalledWith(id)
  })

  it('回退前等待同步任务排空，阻止并发启动和重扫', async () => {
    const id = source(tool)
    const pause = gate()
    adapter.stop.mockImplementationOnce(() => pause.waiting)
    const removed = call('rollback', id)
    try {
      await vi.dynamicImportSettled()
      expect(adapter.stop).toHaveBeenCalledWith(id)
      expect(getNoteSource(dbRef.db, id)).not.toBeNull()
      expect(await call('init-start', id)).toMatchObject({ success: false })
      expect(await call('trigger-import', id)).toMatchObject({ success: false })
    } finally {
      pause.release()
      await removed
    }
    expect(await removed).toEqual({ success: true })
    expect(getNoteSource(dbRef.db, id)).toBeNull()
    expect(adapter.run).not.toHaveBeenCalled()
    expect(adapter.rescan).not.toHaveBeenCalled()
  })
})

it('冷启动排队期间归档、删除和改路径的其他来源均按新状态处理', async () => {
  const first = source('obsidian')
  const archived = source('apple-notes')
  const removed = source('notion')
  const edited = source('logseq')
  runtime.obsidian.start.mockImplementationOnce(async () => {
    archiveNoteSource(dbRef.db, archived)
    deleteNoteSource(dbRef.db, removed)
    updateNoteSource(dbRef.db, edited, { path: '/Volumes/fixture/moved', pollInterval: 120 })
  })
  await startAllNoteSources(dbRef.db)
  expect(runtime.obsidian.start).toHaveBeenCalledWith(dbRef.db, first, pathFor('obsidian'), 60)
  expect(runtime['apple-notes'].start).not.toHaveBeenCalled()
  expect(runtime.notion.start).not.toHaveBeenCalled()
  expect(runtime.logseq.start).toHaveBeenCalledWith(dbRef.db, edited, '/Volumes/fixture/moved', 120)
})

it('回退等待期间切换数据库，不会删除另一数据库中同 id 的来源', async () => {
  const id = source('obsidian')
  const original = dbRef.db
  const removed = call('rollback', id)
  const replacement = new Database(':memory:')
  try {
    ensureSchema(replacement)
    replacement.prepare(`INSERT INTO note_sources(id, name, tool_type, path, created)
      SELECT ?, 'replacement', 'obsidian', 'replaced', 'today'`).run(id)
    dbRef.db = replacement
    expect(await removed).toMatchObject({ success: false })
    expect(getNoteSource(original, id)).not.toBeNull()
    expect(getNoteSource(replacement, id)).not.toBeNull()
  } finally {
    dbRef.db = original
    replacement.close()
  }
})

it('停止失败时拒绝回退并保留记录，允许随后重试', async () => {
  const id = source('notion')
  runtime.notion.stop.mockRejectedValueOnce(new Error('drain failed'))
  expect(await call('rollback', id)).toMatchObject({ success: false, error: 'drain failed' })
  expect(getNoteSource(dbRef.db, id)).not.toBeNull()
  expect(await call('rollback', id)).toEqual({ success: true })
})

it('Apple Notes 连接测试按原始数据库路径和所选账户计数，失败也关闭连接', async () => {
  const store = { close: appleDb.close }
  appleDb.open.mockReturnValue(store)
  appleDb.count.mockReturnValueOnce(7).mockImplementationOnce(() => { throw new Error('unavailable') })
  const path = '/fixture/苹果 笔记/NoteStore.sqlite?accounts=1,3'
  expect(await call('test', 'apple-notes', path)).toMatchObject({ accessible: true, fileCount: 7 })
  expect(appleDb.open).toHaveBeenCalledWith('/fixture/苹果 笔记/NoteStore.sqlite')
  expect(appleDb.count).toHaveBeenCalledWith(store, 'fixture', [1, 3])
  expect(await call('test', 'apple-notes', path)).toMatchObject({ accessible: false, fileCount: 0 })
  expect(appleDb.close).toHaveBeenCalledTimes(2)
})

it('守护进程停止时等待初始化中断，不能在停止之后恢复监听', async () => {
  const id = source('logseq', false)
  const ready = gate()
  const pause = gate()
  runtime.logseq.run.mockImplementationOnce(async (_db, ctx) => {
    ready.release()
    ctx.signal.addEventListener('abort', pause.release)
    await pause.waiting
    return { nodesCreated: 3 }
  })
  const started = call('init-start', id)
  await ready.waiting
  try {
    await stopAllNoteSourcesAsync()
    expect(initSessionManager.snapshot(id)).toMatchObject({ status: 'aborted', abortReason: 'shutdown' })
    expect(runtime.logseq.start).not.toHaveBeenCalled()
    for (const adapter of Object.values(runtime)) expect(adapter.stopAll).toHaveBeenCalledTimes(1)
  } finally {
    pause.release()
    await started
  }
})

it('冷启动不能重新启动等待回退的来源', async () => {
  const id = source('logseq')
  const pause = gate()
  runtime.logseq.stop.mockImplementationOnce(() => pause.waiting)
  const removed = call('rollback', id)
  try {
    await vi.dynamicImportSettled()
    expect(runtime.logseq.stop).toHaveBeenCalledWith(id)
    await startAllNoteSources(dbRef.db)
    expect(runtime.logseq.start).not.toHaveBeenCalled()
  } finally {
    pause.release()
    await removed
  }
})

it('关闭进程时失效的恢复请求不再启动监听，下一次启动仍能读取该来源', async () => {
  const id = source('logseq')
  archiveNoteSource(dbRef.db, id)
  const pause = gate()
  const adapter = noteSourceRuntime.adapter('logseq')
  const loaded = await adapter.load()
  const load = vi.spyOn(adapter, 'load').mockImplementationOnce(async () => {
    await pause.waiting
    return loaded
  })
  const pending = call('unarchive', id)
  try {
    await stopAllNoteSourcesAsync()
    expect(runtime.logseq.start).not.toHaveBeenCalled()
    await startAllNoteSources(dbRef.db)
  } finally {
    pause.release()
    load.mockRestore()
    await pending
  }
  expect(runtime.logseq.start).toHaveBeenCalledExactlyOnceWith(dbRef.db, id, pathFor('logseq'), 60)
})

it('交接监听失败时不发布 done，允许重新初始化', async () => {
  const id = source('notion', false)
  runtime.notion.start.mockRejectedValueOnce(new Error('not available'))
  expect(await call('init-start', id)).toMatchObject({ success: false, error: 'not available' })
  expect(initSessionManager.snapshot(id)).toMatchObject({ status: 'error', canStart: true })
  expect(getNoteSource(dbRef.db, id)?.initialized).toBe(0)
  expect(await call('init-start', id)).toMatchObject({ success: true })
})

it('恢复监听失败后来源保持归档，可再次恢复', async () => {
  const id = source('notion')
  archiveNoteSource(dbRef.db, id)
  runtime.notion.start.mockRejectedValueOnce(new Error('not available'))
  await expect(call('unarchive', id)).rejects.toThrow('not available')
  expect(getNoteSource(dbRef.db, id)?.archived).toBe(1)
  await call('unarchive', id)
  expect(getNoteSource(dbRef.db, id)?.archived).toBe(0)
})

it('编辑账户后，先前排队的手动同步不会向旧账户发起请求', async () => {
  const id = source('notion')
  const pending = call('trigger-import', id)
  updateNoteSource(dbRef.db, id, { path: 'notion://replacement' })
  expect(await pending).toMatchObject({ success: false })
  expect(runtime.notion.rescan).not.toHaveBeenCalled()
  expect(await call('trigger-import', id)).toMatchObject({ success: true })
  expect(runtime.notion.rescan).toHaveBeenCalledWith(dbRef.db, id, 'notion://replacement')
})

it('等待交接时中断，必须等待同一停止操作排空，不能启动第二次停止冒充排空', async () => {
  const id = source('logseq', false)
  const cancelled = gate()
  const drain = gate()
  runtime.logseq.start.mockImplementationOnce(() => cancelled.waiting)
  runtime.logseq.stop.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    cancelled.release()
    await drain.waiting
  })
  const started = call('init-start', id)
  await vi.dynamicImportSettled()
  expect(runtime.logseq.start).toHaveBeenCalledTimes(1)
  const aborted = call('init-abort', id)
  try {
    await new Promise(setImmediate)
    expect(initSessionManager.snapshot(id)?.status).toBe('aborting')
    expect(runtime.logseq.stop).toHaveBeenCalledTimes(2)
  } finally {
    drain.release()
    await aborted
    await started
  }
  expect(initSessionManager.snapshot(id)?.status).toBe('aborted')
  expect(getNoteSource(dbRef.db, id)?.initialized).toBe(0)
})

it('Notion 预览返回前切换账户，不能将旧账户的结果作为新账户预览', async () => {
  const id = source('notion', false)
  const previewing = gate()
  const pause = gate()
  runtime.notion.preview.mockImplementationOnce(async () => {
    previewing.release()
    await pause.waiting
    return { totalPages: 7 }
  })
  const preview = call('init-preview', id)
  await previewing.waiting
  updateNoteSource(dbRef.db, id, { path: 'notion://replacement' })
  pause.release()
  expect(await preview).toMatchObject({ success: false })
  expect(await call('init-preview', id)).toMatchObject({ success: true, data: { totalPages: 3, totalFiles: 3 } })
  expect(runtime.notion.preview).toHaveBeenLastCalledWith('replacement')
  runtime.notion.run.mockResolvedValueOnce({ totalPages: 3, nodesCreated: 2 })
  expect(await call('init-start', id)).toMatchObject({ success: true, data: { totalPages: 3, totalFiles: 3 } })
})

it('强制标记中止不能让回退删掉仍在写入的来源，也不能让关闭流程提前成功', async () => {
  const id = source('logseq', false)
  const pause = gate()
  vi.useFakeTimers()
  try {
    initSessionManager.start({
      sourceId: id, toolType: 'logseq',
      runner: async () => { await pause.waiting; return {} },
    })
    const aborted = call('init-abort', id)
    await vi.advanceTimersByTimeAsync(10_001)
    expect(await aborted).toMatchObject({ snapshot: { status: 'aborted', canDiscard: false } })
    expect(await call('rollback', id)).toMatchObject({ success: false })
    expect(getNoteSource(dbRef.db, id)).not.toBeNull()
    await expect(stopAllNoteSourcesAsync()).rejects.toThrow('failed to stop')
  } finally {
    pause.release()
    await vi.advanceTimersByTimeAsync(0)
    vi.useRealTimers()
  }
  await stopAllNoteSourcesAsync()
  await startAllNoteSources(dbRef.db)
  expect(await call('rollback', id)).toEqual({ success: true })
})

it('单个来源停止失败仍等待其余来源停止，向调用方抛出汇总失败', async () => {
  const error = new Error('stop failed')
  runtime['apple-notes'].stopAll.mockRejectedValueOnce(error)
  await expect(stopAllNoteSourcesAsync()).rejects.toMatchObject({ errors: [error] })
  for (const adapter of Object.values(runtime)) expect(adapter.stopAll).toHaveBeenCalledTimes(1)
})

it('停止过程中同一行改成其他账户，旧回退不能删除新账户的来源', async () => {
  const id = source('notion')
  runtime.notion.stop.mockImplementationOnce(async () => {
    updateNoteSource(dbRef.db, id, { path: 'notion://replacement' })
  })
  expect(await call('rollback', id)).toMatchObject({ success: false })
  expect(getNoteSource(dbRef.db, id)?.path).toBe('notion://replacement')
})
