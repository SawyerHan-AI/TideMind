import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Handle = (_event: unknown, arg?: string) => Promise<unknown>
const state = vi.hoisted(() => {
  const handlers = new Map<string, Handle>()
  const electron = {
    ipcMain: { handle: (name: string, handle: Handle) => handlers.set(name, handle) },
    BrowserWindow: { getAllWindows: () => [] },
    safeStorage: {}, app: { getVersion: () => 'test' },
  }
  return { handlers, electron, base: '', http: vi.fn(), save: vi.fn() }
})
vi.mock('electron', () => state.electron)
vi.mock('../../client/node_modules/electron/index.js', () => state.electron)
vi.mock('../../client/electron/cloud/secure-store.js', () => ({
  secureStore: {
    isUsingNative: () => false, isAvailable: () => true, delete: vi.fn(), set: state.save,
    get: () => Buffer.from(JSON.stringify({
      userId: 'user', email: 'user@example.invalid', accessToken: 'old', refreshToken: 'initial',
      plan: 'free', expiresAt: Date.now() + 3_600_000, lastSyncedAt: null,
    })),
  },
}))
vi.mock('@server/config.js', () => ({
  getConfig: () => ({ cloud: { server_url: state.base, sync_enabled: true } }),
}))
vi.mock('../../client/electron/cloud/vector-runtime.js', () => ({ refreshDesktopVectorRuntime: vi.fn() }))
vi.mock('../../client/electron/cloud/upload-deferral.js', () => ({
  clearDeferredUploads: vi.fn(), releaseParkedUploads: () => 0,
}))
vi.mock('node:os', async importActual => {
  const real = await importActual<typeof import('node:os')>()
  return { ...real, default: { ...real, hostname: () => 'test-machine', release: () => 'fixture' } }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}
const invoke = (name: string, arg?: string) => state.handlers.get('cloud:' + name)!(null, arg)
const plan = (value: string) => Response.json({ user: { plan: value } })
const tokens = () => Response.json({ access_token: 'new', refresh_token: 'rotated', expires_in: 3600 })
const devices = (id = 'x') => Response.json({
  devices: [{ id, name: id, is_primary: true, online: true }], primary_device_id: id, primary_device_revision: 2,
})
let auth: typeof import('../../client/electron/cloud/auth-client.js')
let db: Database.Database

beforeEach(async () => {
  vi.resetModules()
  state.base = 'https://one.example.invalid'
  state.handlers.clear()
  state.http.mockReset()
  state.save.mockClear()
  vi.stubGlobal('fetch', state.http)
  db = new Database(':memory:')
  db.exec("CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE nodes(archived INTEGER); INSERT INTO nodes VALUES (0), (1)")
  auth = await import('../../client/electron/cloud/auth-client.js')
  auth.initAuth()
  const { registerCloudHandlers } = await import('../../client/electron/ipc/cloud.js')
  registerCloudHandlers(db)
})
afterEach(() => {
  db.close()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('account plan reads', () => {
  it('shares overlapping reads through token rotation but never caches a completed plan', async () => {
    auth.updateCloudAuth({ expiresAt: 0 })
    const changed = vi.fn()
    auth.setPlanChangedListener(changed)
    state.http.mockImplementation(async (url: string) => url.endsWith('/auth/token') ? tokens() : plan('pro'))
    const plans = await Promise.all(Array.from({ length: 12 }, () => auth.refreshPlanNow()))
    expect(plans).toEqual(Array(12).fill('pro'))
    expect(state.http).toHaveBeenCalledTimes(2)
    expect(changed).toHaveBeenCalledTimes(1)
    state.http.mockResolvedValueOnce(plan('free'))
    expect(await invoke('memory-usage')).toEqual({ plan: 'free', used: 1, limit: 500 })
    expect(state.http).toHaveBeenCalledTimes(3)
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('requires a current /me response to confirm a plan notice, including an unchanged plan', async () => {
    state.http.mockResolvedValueOnce(new Response(null, { status: 503 }))
    expect(await auth.refreshPlanNow('verify')).toBeNull()
    state.http.mockResolvedValueOnce(Response.json({ user: {} }))
    expect(await auth.refreshPlanNow('verify')).toBeNull()
    expect(auth.getCloudAuth()?.plan).toBe('free')
    state.http.mockResolvedValueOnce(plan('free'))
    expect(await auth.refreshPlanNow('verify')).toBe('free')
    const previous = deferred<Response>()
    state.http.mockImplementationOnce(() => previous.promise)
    const first = auth.refreshPlanNow('verify')
    await vi.waitFor(() => expect(state.http).toHaveBeenCalledTimes(4))
    state.http.mockResolvedValueOnce(plan('pro'))
    expect(await auth.refreshPlanNow('verify')).toBe('pro')
    previous.resolve(plan('free'))
    expect(await first).toBeNull()
    expect(auth.getCloudAuth()?.plan).toBe('pro')
  })

  it('allows immediate recovery from a failed shared /me without mutating the plan', async () => {
    state.http.mockRejectedValue(new Error('offline'))
    expect(await Promise.all([auth.refreshPlanNow(), auth.refreshPlanNow()])).toEqual(['free', 'free'])
    expect(state.http).toHaveBeenCalledTimes(1)
    state.http.mockResolvedValueOnce(plan('pro'))
    expect(await auth.refreshPlanNow()).toBe('pro')
    expect(state.http).toHaveBeenCalledTimes(2)
  })

  it.each(['token', 'endpoint', 'resume'])('ignores a delayed body after changing context (%s)', async mode => {
    const decoding = deferred<void>()
    const old = deferred<unknown>()
    state.http.mockResolvedValueOnce({ ok: true, json: () => { decoding.resolve(); return old.promise } })
    const pending = auth.refreshPlanNow()
    await decoding.promise
    if (mode === 'token') {
      state.http.mockResolvedValueOnce(tokens())
      await auth.reportUnauthorized()
    }
    if (mode === 'endpoint') state.base = 'https://two.example.invalid'
    state.http.mockResolvedValueOnce(plan('pro'))
    expect(await invoke('memory-usage', mode === 'resume' ? 'resume' : undefined)).toMatchObject({ plan: 'pro' })
    old.resolve({ user: { plan: 'team' } })
    await pending
    expect(auth.getCloudAuth()?.plan).toBe('pro')
    expect(JSON.parse(state.save.mock.lastCall![2].toString()).plan).toBe('pro')
  })

  it('a late result cannot clear the next login’s shared read, even if the token text repeats', async () => {
    const old = deferred<Response>()
    const fresh = deferred<Response>()
    const oldSent = deferred<void>()
    const freshSent = deferred<void>()
    state.http.mockImplementationOnce(() => { oldSent.resolve(); return old.promise })
      .mockResolvedValueOnce(Response.json({ access_token: 'old', refresh_token: 'next', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ user: { id: 'second', plan: 'free' } }))
      .mockImplementationOnce(() => { freshSent.resolve(); return fresh.promise })
    const earlier = auth.refreshPlanNow()
    await oldSent.promise
    await auth.login('second@example.invalid', 'fixture')
    const later = auth.refreshPlanNow()
    await freshSent.promise
    old.resolve(plan('team'))
    expect(await earlier).toBeNull()
    expect(auth.getCloudAuth()).toMatchObject({ userId: 'second', plan: 'free' })
    const concurrent = auth.refreshPlanNow()
    await new Promise<void>(resolve => setImmediate(resolve))
    fresh.resolve(plan('pro'))
    expect(await Promise.all([later, concurrent])).toEqual(['pro', 'pro'])
    expect(state.http).toHaveBeenCalledTimes(4)
  })

  it('a late 401 for a replaced token cannot trigger a refresh for the current one', async () => {
    const sent = deferred<void>()
    const old = deferred<Response>()
    state.http.mockImplementationOnce(() => { sent.resolve(); return old.promise })
    const pending = auth.refreshPlanNow()
    await sent.promise
    auth.updateCloudAuth({ accessToken: 'new' })
    old.resolve(new Response(null, { status: 401 }))
    await pending
    expect(state.http).toHaveBeenCalledTimes(1)
  })
})

describe('device list reads', () => {
  it('shares one live list per session and does not reuse a list after changing the primary device', async () => {
    const sent = deferred<void>()
    const old = deferred<Response>()
    let reads = 0
    state.http.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') return Response.json({ id: 'x' })
      if (init.method === 'PUT') return Response.json({ primary_device_id: 'y', primary_device_revision: 2 })
      if (++reads === 1) { sent.resolve(); return old.promise }
      return devices('y')
    })
    const first = Promise.all(Array.from({ length: 12 }, () => invoke('devices')))
    await sent.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(reads).toBe(1)
    expect(await invoke('set-primary-device', 'y')).toEqual({ success: true })
    expect(await invoke('devices')).toMatchObject({ success: true, data: { primaryDeviceId: 'y' } })
    old.resolve(devices())
    await first
    expect(await invoke('devices')).toMatchObject({ success: true, data: { primaryDeviceId: 'y' } })
    expect(reads).toBe(3)
  })

  it('a pending automatic check cannot absorb an explicit retry after the user quota window opens', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const sent = deferred<void>()
    const old = deferred<Response>()
    state.http.mockResolvedValueOnce(Response.json({ error: 'quota_exceeded', resource: 'device', limit: 2 }, { status: 403 }))
      .mockResolvedValueOnce(devices())
      .mockImplementationOnce(() => { sent.resolve(); return old.promise })
      .mockResolvedValueOnce(Response.json({ id: 'x', primary_device_id: 'x', is_primary: true, primary_device_revision: 2 }))
      .mockResolvedValueOnce(devices())
    await invoke('devices')
    vi.setSystemTime(Date.now() + 30_000)
    const automatic = invoke('devices', 'automatic')
    await sent.promise
    expect(await invoke('devices')).toMatchObject({ success: true, data: { registration: 'registered' } })
    old.resolve(devices())
    expect(await automatic).toMatchObject({ success: false })
    expect(state.http).toHaveBeenCalledTimes(5)
  })

  it('keeps online state fresh but reserves 30-second quota retries for explicit reads', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    auth.updateCloudAuth({ expiresAt: Date.now() + 7_200_000 })
    let registrations = 0
    let lists = 0
    state.http.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        registrations++
        return Response.json({ error: 'quota_exceeded', resource: 'device', limit: 2 }, { status: 403 })
      }
      lists++
      return devices()
    })
    expect(await invoke('devices')).toMatchObject({ success: true, data: { registration: 'device_limit' } })
    for (let i = 0; i < 120; i++) {
      vi.setSystemTime(Date.now() + 30_000)
      await invoke('devices', i === 0 ? 'resume' : 'automatic')
    }
    expect(lists).toBe(121)
    expect(registrations).toBe(7)
    vi.setSystemTime(Date.now() + 30_000)
    await invoke('devices')
    expect(registrations).toBe(8)
  })
})

describe('plan changes during device registration', () => {
  const limit = () => Response.json({ error: 'quota_exceeded', resource: 'device', limit: 2 }, { status: 403 })
  const registered = () => Response.json({ id: 'x', primary_device_id: 'x', is_primary: true, primary_device_revision: 2 })

  it('rechecks once after the old request finishes instead of caching a pre-upgrade denial', async () => {
    const device = await import('../../client/electron/cloud/device.js')
    const role = await import('../../client/electron/cloud/primary-device.js')
    const sent = deferred<void>()
    const old = deferred<Response>()
    const roleChanged = vi.fn()
    role.setLocalRoleChangeListener(roleChanged)
    let afterPlan: ReturnType<typeof role.syncRoleOutcome> | undefined
    state.http.mockImplementationOnce(() => { sent.resolve(); return old.promise })
      .mockResolvedValueOnce(plan('pro'))
      .mockResolvedValueOnce(registered())
    auth.setPlanChangedListener(() => {
      device.clearDeviceLimit()
      afterPlan = role.syncRoleOutcome(db, { force: true })
    })
    const initial = role.syncRoleOutcome(db, { force: true })
    await sent.promise
    expect(await auth.refreshPlanNow()).toBe('pro')
    const concurrent = role.syncRoleOutcome(db, { userInitiated: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(state.http).toHaveBeenCalledTimes(2)
    old.resolve(limit())
    const results = await Promise.all([initial, afterPlan, concurrent])
    expect(results.map(result => result?.status)).toEqual(['registered', 'registered', 'registered'])
    expect(state.http.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/api/v1/sync/devices', '/auth/me', '/api/v1/sync/devices',
    ])
    expect(device.getDeviceId()).toBe('x')
    expect(device.getLastRegistrationOutcome()?.status).toBe('registered')
    expect(roleChanged).toHaveBeenCalledTimes(1)
  })

  it('ignores stale success, coalesces multiple plan changes and throttles only a fresh denial', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const device = await import('../../client/electron/cloud/device.js')
    const role = await import('../../client/electron/cloud/primary-device.js')
    const body = deferred<unknown>()
    const decoding = deferred<void>()
    state.http.mockResolvedValueOnce({ ok: true, json: () => { decoding.resolve(); return body.promise } })
      .mockResolvedValueOnce(limit()).mockResolvedValueOnce(registered())
    const first = role.syncRoleOutcome(db, { force: true })
    await decoding.promise
    device.clearDeviceLimit()
    const second = role.syncRoleOutcome(db, { force: true })
    device.clearDeviceLimit()
    const latest = role.syncRoleOutcome(db, { force: true })
    body.resolve(await registered().json())
    await Promise.all([first, second, latest])
    expect(device.getFirstRegisteredAt(db)).toBeNull()
    expect(device.getDeviceId()).toBeNull()
    expect(device.getLastRegistrationOutcome()?.status).toBe('device_limit')
    vi.setSystemTime(Date.now() + 30_000)
    expect((await role.syncRoleOutcome(db, { force: true })).status).toBe('device_limit')
    expect(state.http).toHaveBeenCalledTimes(2)
    expect((await role.syncRoleOutcome(db, { userInitiated: true })).status).toBe('registered')
    expect(state.http).toHaveBeenCalledTimes(3)
  })

  it('does not return a cached denial to an upload check after a plan change invalidated it', async () => {
    const device = await import('../../client/electron/cloud/device.js')
    const role = await import('../../client/electron/cloud/primary-device.js')
    state.http.mockResolvedValueOnce(limit()).mockResolvedValueOnce(registered())
    expect((await role.syncRoleOutcome(db, { force: true })).status).toBe('device_limit')
    const uploadCheck = role.syncRoleOutcome(db, { force: true })
    device.clearDeviceLimit()
    const afterPlan = role.syncRoleOutcome(db, { force: true })
    expect((await uploadCheck).status).toBe('registered')
    expect((await afterPlan).status).toBe('registered')
    expect(state.http).toHaveBeenCalledTimes(2)
  })

  it.each(['sign-out', 'cancel', 'database close'])('does not start the follow-up after %s', async mode => {
    const device = await import('../../client/electron/cloud/device.js')
    const role = await import('../../client/electron/cloud/primary-device.js')
    const old = deferred<Response>()
    const sent = deferred<void>()
    state.http.mockImplementationOnce(() => { sent.resolve(); return old.promise })
    let cancelled = false
    const options = { force: true, cancelled: () => cancelled }
    const first = role.syncRoleOutcome(db, options)
    await sent.promise
    device.clearDeviceLimit()
    const retry = role.syncRoleOutcome(db, options)
    if (mode === 'sign-out') device.resetDeviceRegistration()
    else if (mode === 'database close') db.close()
    else cancelled = true
    old.resolve(limit())
    await Promise.all([first, retry])
    expect(state.http).toHaveBeenCalledTimes(1)
    expect(device.getLastRegistrationOutcome()).toBeNull()
  })
})
