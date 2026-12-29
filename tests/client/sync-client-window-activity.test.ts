import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { seedNode, setupTestDb } from '../helpers/test-db.js'
import { getActivityState } from '../../client/electron/activity-state.js'
import { CloudSyncClient } from '../../client/electron/cloud/sync-client.js'

const { electron, sockets, refresh } = vi.hoisted(() => ({
  electron: { BrowserWindow: { getAllWindows: () => [] } },
  sockets: [] as import('node:events').EventEmitter[],
  refresh: vi.fn(async () => 'fixture-token'),
}))
vi.mock('electron', () => electron)
vi.mock('../../client/node_modules/electron/index.js', () => electron)
vi.mock('../../client/electron/cloud/auth-client.js', () => ({
  getCloudBaseUrl: () => 'https://example.invalid', refreshTokenIfNeeded: refresh, updateCloudAuth: vi.fn(),
}))
vi.mock('../../client/electron/cloud/primary-device.js', () => ({
  evaluateLocalRole: vi.fn(), syncRoleWithServer: vi.fn(),
}))
vi.mock('../../client/electron/cloud/vector-sync.js', () => ({
  DesktopVectorSync: class { kick() {} dispose() {} },
}))
const socketMock = vi.hoisted(() => async () => {
  const { EventEmitter } = await import('node:events')
  return { default: class extends EventEmitter { constructor() { super(); sockets.push(this) } close() {} } }
})
vi.mock('ws', socketMock)
vi.mock('../../client/node_modules/ws/wrapper.mjs', socketMock)

const activity = getActivityState()
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
let db: ReturnType<typeof setupTestDb>
let client: CloudSyncClient
const requests = vi.fn<typeof fetch>()
const calls = (path: string) => requests.mock.calls.filter(([input]) => new URL(String(input)).pathname.endsWith('/' + path))

beforeEach(() => {
  vi.useFakeTimers()
  activity.__resetForTests()
  sockets.length = 0
  db = setupTestDb()
  const meta = db.prepare('INSERT INTO metadata(key,value) VALUES (?,?)')
  meta.run('cloud.last_reconcile_status', 'ok')
  for (const table of ['nodes', 'links']) meta.run('cloud.last_reconcile_at_' + table, new Date().toISOString())
  client = new CloudSyncClient(db)
  requests.mockReset().mockImplementation(async input => {
    switch (new URL(String(input)).pathname.split('/').pop()) {
      case 'pull': return Response.json({ changes: [], has_more: false })
      case 'version': return Response.json({ version: 0 })
      case 'bulk-upsert': return Response.json({ processed: 1, skipped: [] })
      default: throw new Error('unexpected fixture request')
    }
  })
  vi.stubGlobal('fetch', requests)
})
afterEach(() => {
  client.stop()
  if (db.open) db.close()
  activity.__resetForTests()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each([['hide', 'show'], ['minimize', 'restore'], ['hide', 'focus']] as const)(
  'does one hidden wake catch-up, keeps uploads and WS, resumes polling on %s → %s', async (hide, show) => {
    await client.start()
    sockets[0].emit('message', '{"type":"auth_ok"}')
    requests.mockClear()
    activity.notifyHidden(hide)
    seedNode(db, { content: 'before wake' })
    await tick(31_000)
    expect(requests).not.toHaveBeenCalled()

    activity.notifySuspend()
    activity.notifyResume('resume')
    activity.notifyResume('unlock-screen')
    await tick(1_999)
    expect(requests).not.toHaveBeenCalled()
    await tick(1)
    expect(calls('pull')).toHaveLength(1)
    expect(calls('bulk-upsert')).toHaveLength(1)
    seedNode(db, { content: 'after wake' })
    await tick(3_000)
    expect(calls('bulk-upsert')).toHaveLength(2)
    expect(db.prepare('SELECT COUNT(*) FROM cloud_dirty').pluck().get()).toBe(0)
    await tick(90_000)
    expect(calls('pull')).toHaveLength(1)

    sockets[0].emit('message', '{"type":"changes_available","since_version":0}')
    await tick(1)
    expect(calls('pull')).toHaveLength(2)
    activity.notifyVisible(show)
    activity.notifyVisible('focus')
    await tick(2_000)
    expect(calls('pull')).toHaveLength(3)
    await tick(30_000)
    expect(calls('pull')).toHaveLength(4)
    activity.notifyBlur()
    await tick(30_000)
    expect(calls('pull')).toHaveLength(5)
    await tick(30_001)
    requests.mockClear()
    await tick(60_000)
    expect(requests).not.toHaveBeenCalled()
  },
)

it('uses the observed hidden window even if its hide event was missed', async () => {
  await client.start()
  requests.mockClear()
  activity.notifySuspend()
  activity.notifyResume('resume', true)
  await tick(65_000)
  expect(calls('pull')).toHaveLength(1)
  activity.notifyVisible('show')
  await tick(2_000)
  expect(calls('pull')).toHaveLength(2)
})

it.each(['error', 'syncing'] as const)('continues a hidden wake in %s until completion', async status => {
  await client.start()
  requests.mockClear()
  activity.notifyHidden('hide')
  activity.notifyResume('unlock-screen')
  if (status === 'error') requests.mockResolvedValueOnce(new Response(null, { status: 503 }))
  else requests.mockResolvedValueOnce(Response.json({ changes: [], has_more: false }))
    .mockResolvedValueOnce(Response.json({ version: 1 }))
  await tick(2_000)
  expect(client.getStatus()).toBe(status)
  if (status === 'syncing') {
    const data = { id: 'fixture', content: 'delayed row', sync_version: 1, updated: '2026-01-01T00:00:00Z' }
    requests.mockResolvedValueOnce(Response.json({
      changes: [{ table: 'nodes', action: 'upsert', data, sync_version: 1 }], has_more: false,
    })).mockResolvedValueOnce(Response.json({ version: 1 }))
  }
  await tick(30_001)
  expect(client.getStatus()).toBe('idle')
  if (status === 'syncing') expect(db.prepare('SELECT content FROM nodes').pluck().get()).toBe('delayed row')
  await tick(60_000)
  expect(calls('pull')).toHaveLength(2)
})

it('does not revive polling after shutdown during a pending wake', async () => {
  await client.start()
  activity.notifyHidden('minimize')
  activity.notifyResume('resume')
  client.stop()
  db.close()
  requests.mockClear()
  activity.notifyVisible('restore')
  await tick(90_000)
  expect(requests).not.toHaveBeenCalled()
})

it('still fires a pending initial retry when hidden wake polling has become quiet', async () => {
  activity.notifyHidden('hide')
  refresh.mockRejectedValueOnce(new Error('fixture offline'))
  await client.start()
  expect(client.getStatus()).toBe('error')
  activity.notifyResume('resume')
  await tick(2_000)
  expect(client.getStatus()).toBe('idle')
  expect(calls('pull')).toHaveLength(1)
  await tick(28_000)
  expect(calls('pull')).toHaveLength(2)
  await tick(65_000)
  expect(calls('pull')).toHaveLength(2)
})

it('coalesces wake and show, then completes an independent reconcile in the background', async () => {
  await client.start()
  requests.mockClear()
  activity.notifyHidden('hide')
  activity.notifyResume('resume')
  await tick(1_000)
  activity.notifyVisible('show')
  await tick(1_000)
  expect(calls('pull')).toHaveLength(1)
  await tick(1_000)
  expect(calls('pull')).toHaveLength(1)
  activity.notifyHidden('minimize')
  activity.notifyResume('unlock-screen')
  await tick(2_000)
  client.notifyReconcileChanges()
  await tick(30_000)
  expect(calls('pull')).toHaveLength(3)
  await tick(30_000)
  expect(calls('pull')).toHaveLength(3)
})

it('does not let power events override the hourly retry, including after manual recovery', async () => {
  requests.mockResolvedValueOnce(Response.json({ error: 'cloud_not_available' }, { status: 403 }))
  await client.start()
  activity.notifyHidden('hide')
  activity.notifyResume('resume')
  await tick(61_000)
  expect(calls('pull')).toHaveLength(1)
  expect(sockets).toHaveLength(0)
  await client.syncOnce()
  await tick(61_000)
  expect(sockets).toHaveLength(1)
  expect(calls('pull')).toHaveLength(2)
})
