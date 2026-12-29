import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedNode, setupTestDb } from '../helpers/test-db.js'
import { getActivityState } from '../../client/electron/activity-state.js'
import { CloudSyncClient } from '../../client/electron/cloud/sync-client.js'

const fixture = vi.hoisted(() => ({
  electron: { BrowserWindow: { getAllWindows: () => [] } },
  sockets: [] as Array<import('node:events').EventEmitter & { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>,
  root: 'https://sync.invalid',
  user: 'user', token: 'initial', generation: 1, expires: 0,
  save: vi.fn(), plan: vi.fn(async (): Promise<string | null> => 'pro'),
  role: vi.fn(async () => ({ registration: 'registered', cloudNotUpgraded: false })),
  primary: vi.fn(), upload: vi.fn(), available: vi.fn(), watch: vi.fn(),
}))
vi.mock('electron', () => fixture.electron)
vi.mock('../../client/node_modules/electron/index.js', () => fixture.electron)
vi.mock('../../client/electron/cloud/auth-client.js', () => ({
  getCloudBaseUrl: () => fixture.root,
  getCloudAuth: () => ({ userId: fixture.user, accessToken: fixture.token, expiresAt: fixture.expires }),
  refreshTokenIfNeeded: async () => fixture.token, currentSignInGeneration: () => fixture.generation,
  updateCloudAuth: fixture.save, refreshPlanNow: fixture.plan,
}))
vi.mock('../../client/electron/cloud/primary-device.js', () => ({
  evaluateLocalRole: vi.fn(), syncRoleWithServer: vi.fn(), applyPrimaryState: fixture.primary, fetchDeviceList: fixture.role,
}))
vi.mock('../../client/electron/cloud/vector-sync.js', () => ({
  DesktopVectorSync: class {
    kick = fixture.upload
    notifyAvailable = fixture.available
    setAvailabilityWatch = fixture.watch
    dispose() {}
  },
}))
const socketMock = vi.hoisted(() => async () => {
  const { EventEmitter } = await import('node:events')
  return { default: class extends EventEmitter {
    send = vi.fn()
    close = vi.fn()
    constructor() { super(); fixture.sockets.push(this) }
  } }
})
vi.mock('ws', socketMock)
vi.mock('../../client/node_modules/ws/wrapper.mjs', socketMock)

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const activity = getActivityState()
const requests = vi.fn<typeof fetch>()
const calls = (name: string) => requests.mock.calls.filter(([input]) => new URL(String(input)).pathname.endsWith('/' + name))
const peer = () => fixture.sockets.at(-1)!
const message = (data: unknown) => peer().emit('message', JSON.stringify(data))
const anchor = { version: 0, decay_generation: 1, decay_base: 0.05, decay_damping: 0.8 }
const response = (body: unknown, source = 'process') => Response.json(body, { headers: { 'X-TideMind-Sync-Source': source } })
const empty = { changes: [], has_more: false }
const offer = (minutes = 15) => ({ version: 1, source: 'process', revision: 0, vectors: 0, plan: 0, minutes, expires_at: fixture.expires })
const pulse = (overrides?: Record<string, unknown>) => message({ type: 'sync_watch', revision: 0, vectors: 0, plan: 0, pending: false, ...overrides })
const change = (revision: number) => message({ type: 'changes_available', since_version: -1, watch_revision: revision })

let db: ReturnType<typeof setupTestDb>
let client: CloudSyncClient
let combined: boolean

async function start(minutes = 15) {
  await client.start()
  peer().emit('open')
  expect(JSON.parse(peer().send.mock.calls[0][0])).toMatchObject({ type: 'auth', token: 'initial', sync_watch: 1 })
  message({ type: 'auth_ok', user_id: 'user', sync_watch: offer(minutes) })
  await tick(1)
  expect(calls('pull')).toHaveLength(2)
  expect(calls('version')).toHaveLength(2)
  expect(fixture.role).toHaveBeenCalledOnce()
  expect(client.getStatus()).toBe('idle')
  requests.mockClear()
  vi.clearAllMocks()
}

async function advance(beats: number, overrides?: Record<string, unknown>) {
  for (let i = 0; i < beats; i++) {
    await tick(15_000)
    pulse(overrides)
    await tick(0)
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'))
  vi.clearAllMocks()
  activity.__resetForTests()
  fixture.sockets.length = 0
  fixture.root = 'https://sync.invalid'
  fixture.user = 'user'
  fixture.token = 'initial'
  fixture.generation = 1
  fixture.expires = Date.now() + 2 * 3600_000
  db = setupTestDb()
  const meta = db.prepare('INSERT INTO metadata(key,value) VALUES (?,?)')
  meta.run('cloud.last_reconcile_status', 'ok')
  for (const table of ['nodes','links']) meta.run('cloud.last_reconcile_at_' + table, new Date().toISOString())
  client = new CloudSyncClient(db)
  combined = true
  requests.mockReset().mockImplementation(async (input, init) => {
    switch (new URL(String(input)).pathname.split('/').pop()) {
      case 'pull': return response(combined && new Headers(init?.headers).get('X-TideMind-Sync-Anchor') === '1'
        ? { ...empty, anchor } : empty)
      case 'version': return response(anchor)
      case 'bulk-upsert': return response({ processed: 1, skipped: [] })
      default: throw new Error('unexpected HTTP request')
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

describe('idle checks only after a complete subscribed snapshot', () => {
  it.each([15, 30, 60])('checks the actual database every %i minutes without advancing time from pulses', async minutes => {
    await start(minutes)
    await advance(4 * minutes - 1)
    expect(requests).not.toHaveBeenCalled()
    expect(fixture.save).not.toHaveBeenCalled()
    await advance(1)
    expect(calls('pull')).toHaveLength(1)
    expect(calls('version')).toHaveLength(0)
    expect(fixture.save).toHaveBeenCalledOnce()
    await client.syncOnce()
    expect(calls('pull')).toHaveLength(2)
    expect(calls('version')).toHaveLength(1)
  })

  it('uses reauthentication instead of adding an early review when the token expires first', async () => {
    fixture.expires = Date.now() + 3_600_000
    await client.start()
    message({ type: 'auth_ok', user_id: 'user', sync_watch: { ...offer(60), review_in_ms: 61_000 } })
    await tick(1)
    requests.mockClear()
    await advance(10)
    expect(requests).not.toHaveBeenCalled()
    await advance(210)
    expect(calls('pull')).toHaveLength(1)
    expect(fixture.plan).toHaveBeenCalledOnce()
  })

  it('joins an existing review window and remains aligned after a change', async () => {
    await client.start()
    message({ type: 'auth_ok', user_id: 'user', sync_watch: { ...offer(), review_in_ms: 95_000 } })
    await tick(1)
    requests.mockClear()
    await advance(4)
    expect(calls('pull')).toHaveLength(0)
    await advance(2)
    expect(calls('pull')).toHaveLength(1)
    await advance(10)
    change(1)
    await tick(1)
    expect(calls('pull')).toHaveLength(2)
    await advance(49, { revision: 1 })
    expect(calls('pull')).toHaveLength(2)
    await advance(1, { revision: 1 })
    expect(calls('pull')).toHaveLength(3)
  })

  it.each([true, false])('checks every 30s with no negotiated watch (combined=%s)', async supported => {
    combined = supported
    await client.start()
    message({ type: 'auth_ok', user_id: 'user' })
    requests.mockClear()
    await tick(120_000)
    expect(calls('pull')).toHaveLength(4)
    expect(calls('version')).toHaveLength(supported ? 0 : 4)
  })

  it('falls back to /version on a malformed optional anchor and never applies it', async () => {
    await client.start()
    requests.mockClear()
    requests.mockResolvedValueOnce(response({ ...empty, anchor: { ...anchor, version: -1, decay_generation: 999 } }))
    await tick(30_000)
    expect(calls('version')).toHaveLength(1)
    expect(db.prepare("SELECT value FROM metadata WHERE key='cloud.decay_generation'").pluck().get()).toBe('1')
  })

  it('rejects a different process, including on the final version response', async () => {
    await start()
    requests.mockResolvedValueOnce(response(empty)).mockResolvedValueOnce(response(anchor, 'other'))
    await client.syncOnce()
    await advance(2)
    expect(calls('pull')).toHaveLength(2)
    expect(fixture.watch).toHaveBeenCalledWith(false)
  })

  it('never skips unfinished catch-up or a pending reconcile rescan', async () => {
    await start()
    requests.mockResolvedValueOnce(response(empty)).mockResolvedValueOnce(response({ ...anchor, version: 3 }))
    await client.syncOnce()
    expect(client.getStatus()).toBe('syncing')
    await advance(2)
    expect(calls('pull')).toHaveLength(2)
    expect(client.getStatus()).toBe('idle')
    client.notifyReconcileChanges()
    await advance(2)
    expect(calls('pull')).toHaveLength(3)
    expect(fixture.upload).toHaveBeenCalledWith(true)
  })

  it('does not delay local edits or mistake a credential failure for acknowledgement', async () => {
    await start()
    seedNode(db, { content: 'new' })
    await tick(3000)
    expect(calls('bulk-upsert')).toHaveLength(1)
    requests.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await client.syncOnce()
    expect(client.getStatus()).toBe('error')
    await advance(2)
    expect(calls('pull')).toHaveLength(2)
    expect(client.getStatus()).toBe('idle')
  })

  it('forces verification when the reconcile deadline arrives during idle', async () => {
    await start()
    db.prepare("UPDATE metadata SET value='2025-01-01' WHERE key='cloud.last_reconcile_at_links'").run()
    db.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES ('cloud.last_reconcile_attempt_at', ?)").run(new Date().toISOString())
    await advance(2)
    expect(calls('pull')).toHaveLength(1)
    expect(client.getStatus()).toBe('syncing')
  })
})

describe('watch signals and failure recovery', () => {
  it('on timeout restores active checks and an authenticated reconnect catches a blind interval', async () => {
    await start()
    const old = peer()
    await tick(25_001)
    expect(calls('pull')).toHaveLength(1)
    expect(old.close).toHaveBeenCalledOnce()
    await tick(2_000)
    expect(fixture.sockets).toHaveLength(2)
    message({ type: 'auth_ok', user_id: 'user' })
    await tick(1)
    expect(calls('pull')).toHaveLength(2)
    old.emit('message', JSON.stringify({ type: 'changes_available' }))
    await tick(1)
    expect(calls('pull')).toHaveLength(2)
  })

  it('does not let a 4s cold revocation lookup create a reconnect loop', async () => {
    await client.start()
    peer().emit('open')
    await tick(4000)
    expect(peer().close).not.toHaveBeenCalled()
    message({ type: 'auth_ok', user_id: 'user', sync_watch: offer() })
    await tick(11_001)
    expect(peer().close).not.toHaveBeenCalled()
    expect(fixture.sockets).toHaveLength(1)
  })

  it('detects missed frames, a generation change without rows, and independent plan and vector changes', async () => {
    await start()
    requests.mockResolvedValueOnce(response(empty)).mockResolvedValueOnce(response({ ...anchor, decay_generation: 4 }))
    pulse({ revision: 2, vectors: 3, plan: 1 })
    await tick(1)
    expect(calls('pull')).toHaveLength(1)
    expect(fixture.role).toHaveBeenCalledOnce()
    expect(fixture.plan).toHaveBeenCalledWith('verify')
    expect(fixture.available).toHaveBeenCalledOnce()
    expect(db.prepare("SELECT value FROM metadata WHERE key='cloud.decay_generation'").pluck().get()).toBe('4')
    pulse({ revision: 2, vectors: 4, plan: 1 })
    await tick(1)
    expect(calls('pull')).toHaveLength(1)
    expect(fixture.available).toHaveBeenCalledTimes(2)
  })

  it('checks account eligibility on schedule while the hard quota keeps the queue nonempty', async () => {
    await start()
    const original = requests.getMockImplementation()!
    requests.mockImplementation(async (input, init) => String(input).endsWith('/bulk-upsert')
      ? Response.json({ error: 'quota_exceeded', resource: 'cloud_memory' }, { status: 403 })
      : original(input, init))
    seedNode(db, { content: 'awaiting capacity' })
    await advance(59)
    expect(fixture.plan).not.toHaveBeenCalled()
    await advance(5)
    expect(calls('pull').length).toBeGreaterThan(15)
    expect(fixture.plan).toHaveBeenCalledOnce()
    expect(db.prepare('SELECT count(*) FROM cloud_dirty').pluck().get()).toBe(1)
  })

  it('rechecks a failed plan signal until authoritative and drops superseded replies', async () => {
    await start()
    fixture.plan.mockResolvedValueOnce(null)
    pulse({ plan: 1 })
    await advance(1, { plan: 1 })
    expect(fixture.plan).toHaveBeenCalledTimes(1)
    await advance(1, { plan: 1 })
    expect(fixture.plan).toHaveBeenCalledTimes(2)
    let finish!: (value: null) => void
    fixture.plan.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    pulse({ plan: 2 })
    pulse({ plan: 3 })
    finish(null)
    await advance(5, { plan: 3 })
    expect(fixture.plan).toHaveBeenCalledTimes(4)
    expect(requests).not.toHaveBeenCalled()
  })

  it('keeps checking a legacy version-only reply even when a watch was advertised', async () => {
    await start()
    requests.mockResolvedValueOnce(response(empty)).mockResolvedValueOnce(response({ version: 0 }))
    await client.syncOnce()
    await advance(4)
    expect(calls('pull')).toHaveLength(3)
    expect(fixture.watch).toHaveBeenCalledWith(false)
  })

  it('does not suppress a notification while hidden and coalesces changes during a pull', async () => {
    await start()
    activity.notifyHidden('hide')
    let finish!: (r: Response) => void
    requests.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
    change(1)
    await tick(1)
    change(2)
    change(3)
    change(4)
    expect(calls('pull')).toHaveLength(1)
    finish(response(empty))
    await tick(1)
    expect(calls('pull')).toHaveLength(2)
    expect(calls('version')).toHaveLength(2)
  })

  it.each(['user', 'generation', 'token', 'endpoint', 'expiry'] as const)('drops proof when %s changes', async key => {
    await start()
    if (key === 'user') fixture.user = 'other'
    if (key === 'generation') fixture.generation++
    if (key === 'token') fixture.token = 'rotated'
    if (key === 'endpoint') fixture.root = 'https://other.invalid'
    if (key === 'expiry') fixture.expires = Date.now() + 45_000
    await advance(2)
    expect(calls('pull').length).toBeGreaterThanOrEqual(1)
  })

  it('waits for the role snapshot before accepting vector hints for idle scheduling', async () => {
    let finish!: (role: { registration: string; cloudNotUpgraded: boolean }) => void
    fixture.role.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await start()
    await advance(2)
    expect(fixture.watch).not.toHaveBeenCalledWith(true)
    expect(calls('pull')).toHaveLength(1)
    finish({ registration: 'registered', cloudNotUpgraded: false })
    await tick(1)
    expect(fixture.watch).toHaveBeenCalledWith(true)
    await advance(2)
    expect(calls('pull')).toHaveLength(1)
  })

  it.each(['success', 'failure'] as const)('ignores a superseded role snapshot before the latest %s', async outcome => {
    type Role = { registration: string; cloudNotUpgraded: boolean }
    let first!: (value: Role) => void
    let second!: (value: Role) => void
    const ready = { registration: 'registered', cloudNotUpgraded: false }
    fixture.role.mockImplementationOnce(() => new Promise(resolve => { first = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { second = resolve }))
    await start()
    pulse({ revision: 1 })
    await tick(1)
    first(ready)
    await tick(1)
    expect(fixture.watch).not.toHaveBeenCalledWith(true)
    second({ ...ready, registration: outcome === 'success' ? 'registered' : 'unavailable' })
    await tick(1)
    if (outcome === 'success') expect(fixture.watch).toHaveBeenCalledWith(true)
    else {
      expect(fixture.watch).not.toHaveBeenCalledWith(true)
      await advance(2, { revision: 1 })
      expect(fixture.role).toHaveBeenCalledTimes(2)
      expect(fixture.watch).toHaveBeenCalledWith(true)
    }
  })

  it('cannot skip on an unconfirmed commit or on a malformed heartbeat', async () => {
    await start()
    pulse({ pending: true })
    await advance(2, { pending: true })
    expect(calls('pull')).toHaveLength(1)
    pulse({ revision: -1 })
    await advance(2)
    expect(calls('pull').length).toBeGreaterThanOrEqual(2)
  })

  it('does not run deferred work after stop, even if a pull completes late', async () => {
    await start()
    let finish!: (r: Response) => void
    requests.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
    change(1)
    await tick(1)
    change(2)
    client.stop()
    db.close()
    finish(response(empty))
    await tick(3600_000)
    expect(requests).toHaveBeenCalledOnce()
    expect(fixture.save).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
