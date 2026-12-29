import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupTestDb } from '../helpers/test-db.js'
import { getActivityState } from '../../client/electron/activity-state.js'
import { evaluateLocalRole, syncRoleWithServer } from '../../client/electron/cloud/primary-device.js'
import { CloudSyncClient } from '../../client/electron/cloud/sync-client.js'
import { applyCloudRows } from '../../client/electron/cloud/local-apply.js'

const { send, runAll, kick, pumpUplink, electron, updateCloudAuth, refresh } = vi.hoisted(() => {
  const send = vi.fn()
  return {
    send, runAll: vi.fn(), kick: vi.fn(), pumpUplink: vi.fn(async () => 0),
    updateCloudAuth: vi.fn(), refresh: vi.fn(async () => 'fixture-token'),
    electron: { BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }] } },
  }
})
vi.mock('electron', () => electron)
vi.mock('../../client/node_modules/electron/index.js', () => electron)
vi.mock('../../client/electron/cloud/auth-client.js', () => ({
  getCloudBaseUrl: () => 'https://example.invalid', refreshTokenIfNeeded: refresh, updateCloudAuth,
}))
vi.mock('../../client/electron/cloud/uplink.js', () => ({ pumpUplink, cancelActiveUplink: vi.fn() }))
vi.mock('../../client/electron/cloud/primary-device.js', () => ({
  evaluateLocalRole: vi.fn(), syncRoleWithServer: vi.fn(), syncRoleOutcome: vi.fn(),
}))
vi.mock('../../client/electron/cloud/reconciler.js', () => ({
  Reconciler: class { runAll = runAll },
}))
vi.mock('../../client/electron/cloud/vector-sync.js', () => ({
  DesktopVectorSync: class { kick = kick; dispose() {} },
}))
const sockets = vi.hoisted(() => vi.fn())
const socketMock = vi.hoisted(() => async () => {
  const { EventEmitter } = await import('node:events')
  return { default: class extends EventEmitter { constructor() { super(); sockets() } close() {} } }
})
vi.mock('ws', socketMock)
vi.mock('../../client/node_modules/ws/wrapper.mjs', socketMock)

let db: ReturnType<typeof setupTestDb>
let client: CloudSyncClient
const fetchMock = vi.fn<typeof fetch>()
const pull = (changes: unknown[] = [], has_more = false) => Response.json({ changes, has_more })
const change = (version: number) => ({
  table: 'nodes', action: 'upsert', sync_version: version,
  data: { id: 'fixture', content: 'synthetic', sync_version: version, edit_seq: 2, updated: '2026-01-02T00:00:00Z' },
})
const aligned = (downloaded = 0) => ['nodes', 'links'].map(table => ({
  table, downloaded: table === 'nodes' ? downloaded : 0, uploaded: 0, errors: [], conflicts: 0, skipped: 0,
}))
const setCursor = (version: number) => db.prepare(
  "INSERT INTO metadata(key,value) VALUES ('cloud_last_synced_version',?)",
).run(String(version))
const pending = () => {
  setCursor(3)
  db.prepare(`INSERT INTO cloud_sync_dead_letters(resource_table,resource_id,sync_version,payload,error_message)
    VALUES ('nodes','fixture',3,'{}','fixture')`).run()
}
const expectRefresh = () => expect(send).toHaveBeenCalledWith('data-changed', { scopes: ['cloud', 'nodes', 'links'] })

beforeEach(() => {
  vi.clearAllMocks()
  getActivityState().__resetForTests()
  db = setupTestDb()
  client = new CloudSyncClient(db)
  fetchMock.mockReset().mockRejectedValue(new Error('unexpected request'))
  vi.stubGlobal('fetch', fetchMock)
  runAll.mockReset().mockResolvedValue(aligned())
})
afterEach(() => {
  client.stop()
  db.close()
  getActivityState().__resetForTests()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('downlink delivery and completion', () => {
  it('rejects repeated pages before stale changes can overwrite local rows', async () => {
    setCursor(3)
    fetchMock.mockResolvedValueOnce(pull([change(3)], true))
    await expect(client.pullChanges('fixture')).rejects.toThrow(/version/i)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(db.prepare('SELECT count(*) FROM nodes').pluck().get()).toBe(0)
  })

  it('rejects conflicting versions before writing the first row or advancing the cursor', async () => {
    const mismatch = { ...change(2), sync_version: 200 }
    fetchMock.mockResolvedValueOnce(pull([change(1), mismatch]))
    await expect(client.pullChanges('fixture')).rejects.toThrow(/version/i)
    expect(db.prepare('SELECT count(*) FROM nodes').pluck().get()).toBe(0)
    expect(db.prepare("SELECT value FROM metadata WHERE key='cloud_last_synced_version'").get()).toBeUndefined()
  })

  it('does not mark a stalled page complete', async () => {
    fetchMock.mockResolvedValueOnce(pull([], true))
    await client.syncOnce()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(client.getStatus()).toBe('error')
    expect(updateCloudAuth).not.toHaveBeenCalled()
  })

  it('does not consume or apply a recovery older than the pending version', async () => {
    pending()
    fetchMock.mockResolvedValueOnce(pull()).mockResolvedValueOnce(Response.json({ items: [change(2).data] }))
      .mockResolvedValueOnce(Response.json({ items: [change(2).data] })).mockResolvedValueOnce(Response.json({ version: 3 }))
    await client.syncOnce()
    expect(client.lastErrorMessage).toBe('1 sync rows await recovery')
    expect(db.prepare('SELECT sync_version FROM cloud_sync_dead_letters').pluck().get()).toBe(3)
    expect(db.prepare('SELECT count(*) FROM nodes').pluck().get()).toBe(0)
    expect(client.getStatus()).toBe('error')
    expect(updateCloudAuth).not.toHaveBeenCalled()
  })

  it('does not overwrite a newer reconcile which finished while recovery was in flight', async () => {
    pending()
    fetchMock.mockResolvedValueOnce(pull()).mockImplementationOnce(async () => {
      applyCloudRows(db, 'nodes', [{ ...change(4).data, content: 'latest' }])
      return Response.json({ items: [change(3).data] })
    }).mockResolvedValueOnce(Response.json({ version: 4 }))
    await client.syncOnce()
    expect(db.prepare('SELECT content FROM nodes').pluck().get()).toBe('latest')
    expect(db.prepare('SELECT count(*) FROM cloud_sync_dead_letters').pluck().get()).toBe(0)
  })

  it('refreshes the views after an earlier page commits even if the next request fails', async () => {
    fetchMock.mockResolvedValueOnce(pull([change(2)], true)).mockResolvedValueOnce(new Response(null, { status: 503 }))
    await client.syncOnce()
    expect(client.getStatus()).toBe('error')
    expect(db.prepare("SELECT value FROM metadata WHERE key='cloud_last_synced_version'").pluck().get()).toBe('2')
    expect(updateCloudAuth).not.toHaveBeenCalled()
    expectRefresh()
    expect(kick).not.toHaveBeenCalled()
    fetchMock.mockResolvedValueOnce(pull()).mockResolvedValueOnce(Response.json({ version: 2 }))
    await client.syncOnce()
    expect(kick).toHaveBeenCalledExactlyOnceWith(true)
  })

  it.each(['recovery', 'reconcile'])('invalidates views and vector scan after a %s-only download', async path => {
    fetchMock.mockResolvedValueOnce(pull())
    const row = change(3).data
    if (path === 'recovery') {
      pending()
      fetchMock.mockResolvedValueOnce(Response.json({ items: [row] }))
    } else {
      setCursor(3)
      runAll.mockImplementationOnce(async () => {
        applyCloudRows(db, 'nodes', [row])
        return aligned(1)
      })
    }
    fetchMock.mockResolvedValueOnce(Response.json({ version: 3 }))
    await client.syncOnce()
    expect(client.getStatus()).toBe('idle')
    expect(db.prepare('SELECT id FROM nodes').pluck().get()).toBe(row.id)
    expectRefresh()
    expect(kick).toHaveBeenCalledWith(true)
  })

  it('defers a manual reconcile rescan until completion and ignores stopped clients', async () => {
    client.notifyReconcileChanges()
    expectRefresh()
    expect(kick).not.toHaveBeenCalled()
    fetchMock.mockResolvedValueOnce(pull()).mockResolvedValueOnce(Response.json({ version: 0 }))
    await client.syncOnce()
    expect(kick).toHaveBeenCalledExactlyOnceWith(true)
    client.stop()
    send.mockClear()
    client.notifyReconcileChanges()
    expect(send).not.toHaveBeenCalled()
    expect(kick).toHaveBeenCalledTimes(1)
  })

  it('keeps identical sync anchors read-only and repairs a malformed previous generation', async () => {
    const now = new Date().toISOString()
    const set = db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)')
    for (const table of ['nodes', 'links']) set.run('cloud.last_reconcile_at_' + table, now)
    set.run('cloud.last_reconcile_status', 'ok')
    const count = () => db.prepare('SELECT total_changes()').pluck().get() as number
    const cycle = async (generation: number, damping: number) => {
      const before = count()
      fetchMock.mockResolvedValueOnce(pull()).mockResolvedValueOnce(Response.json({
        version: 0, decay_generation: generation, decay_base: 0.05, decay_damping: damping,
      }))
      await client.syncOnce()
      expect(client.getStatus()).toBe('idle')
      return count() - before
    }
    expect(await cycle(3, 0.8)).toBe(3)
    expect(await cycle(3, 0.8)).toBe(0)
    expect(await cycle(2, 0.8)).toBe(0)
    expect(await cycle(3, 0.7)).toBe(1)
    set.run('cloud.decay_generation', 'bad')
    expect(await cycle(4, 0.7)).toBe(1)
    expect(db.prepare("SELECT value FROM metadata WHERE key='cloud.decay_generation'").pluck().get()).toBe('4')
    expect(fetchMock).toHaveBeenCalledTimes(10)
  })

  it('preserves status-only refreshes for an empty successful cycle', async () => {
    fetchMock.mockResolvedValueOnce(pull()).mockResolvedValueOnce(Response.json({ version: 0 }))
    await client.syncOnce()
    expect(send).toHaveBeenCalledExactlyOnceWith('data-changed', { scopes: ['cloud'] })
    expect(kick).toHaveBeenCalledExactlyOnceWith(false)
  })
})

describe('startup and retry boundaries', () => {
  it('lets a pending role request detect its client was stopped', async () => {
    let cancelled: (() => boolean) | undefined
    vi.mocked(syncRoleWithServer).mockImplementationOnce(async (_db, options) => {
      cancelled = options?.cancelled
      client.stop()
      return null
    })
    await client.start()
    expect(cancelled?.()).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not start a late device registration after a synchronous stop', async () => {
    const started = client.start()
    client.stop()
    await started
    expect(evaluateLocalRole).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(sockets).not.toHaveBeenCalled()
  })

  it('also reports a delayed startup reconcile that ran outside a pull cycle', async () => {
    vi.useFakeTimers()
    refresh.mockRejectedValueOnce(new Error('initially offline'))
    runAll.mockImplementationOnce(async () => {
      applyCloudRows(db, 'nodes', [change(4).data])
      return aligned(1)
    })
    await client.start()
    await vi.advanceTimersByTimeAsync(10_001)
    expect(db.prepare('SELECT id FROM nodes').pluck().get()).toBe('fixture')
    expectRefresh()
    expect(kick).not.toHaveBeenCalled()
  })

  it.each(['active', 'idle'])('surfaces a refresh failure and retries once while %s', async state => {
    vi.useFakeTimers()
    if (state === 'idle') getActivityState().notifyHidden('hide')
    const meta = db.prepare('INSERT INTO metadata(key,value) VALUES (?,?)')
    meta.run('cloud.last_reconcile_status', 'ok')
    for (const table of ['nodes', 'links']) meta.run('cloud.last_reconcile_at_' + table, new Date().toISOString())
    refresh.mockRejectedValueOnce(new Error('offline fixture'))
    await client.start()
    expect(client.getStatus()).toBe('error')
    expect(client.lastErrorMessage).toBe('offline fixture')
    expect(send).toHaveBeenCalledWith('data-changed', { scopes: ['cloud'] })
    fetchMock.mockResolvedValueOnce(pull()).mockResolvedValueOnce(Response.json({ version: 0 }))
    await vi.advanceTimersByTimeAsync(30_001)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(client.getStatus()).toBe('idle')
  })

  it('keeps a rejected startup on slow retry through foreground changes, then resumes after a successful manual pull', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'cloud_not_available' }, { status: 403 }))
    await client.start()
    await vi.advanceTimersByTimeAsync(4_000)
    getActivityState().notifyHidden('hide')
    getActivityState().notifyVisible('show')
    await vi.advanceTimersByTimeAsync(40_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sockets).not.toHaveBeenCalled()
    expect(pumpUplink).toHaveBeenCalledTimes(1)
    expect(runAll).not.toHaveBeenCalled()
    fetchMock.mockResolvedValueOnce(pull()).mockResolvedValueOnce(Response.json({ version: 0 }))
    await client.syncOnce()
    await vi.advanceTimersByTimeAsync(3_001)
    expect(client.getStatus()).toBe('idle')
    expect(sockets).toHaveBeenCalledTimes(1)
    expect(pumpUplink).toHaveBeenCalledTimes(3)
  })

  it('runs the hourly probe even while hidden but defers polling until resume', async () => {
    vi.useFakeTimers()
    getActivityState().notifyHidden('hide')
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'cloud_not_available' }, { status: 403 }))
      .mockResolvedValueOnce(pull()).mockResolvedValueOnce(Response.json({ version: 0 }))
    await client.start()
    await vi.advanceTimersByTimeAsync(3_604_000)
    expect(client.getStatus()).toBe('idle')
    expect(pumpUplink).toHaveBeenCalledTimes(2)
    expect(sockets).toHaveBeenCalledTimes(1)
    getActivityState().notifyVisible('show')
    fetchMock.mockResolvedValueOnce(pull()).mockResolvedValueOnce(Response.json({ version: 0 }))
    await vi.advanceTimersByTimeAsync(5_001)
    expect(pumpUplink).toHaveBeenCalledTimes(4)
  })
})
