import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { seedNode, setupTestDb } from '../helpers/test-db.js'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  Notification: {
    isSupported: () => false,
  },
  app: { getVersion: () => '0.0.0-test' },
}))

const roleEnv = vi.hoisted(() => ({ registration: { id: 'dev-2', isPrimary: false, primaryDeviceId: 'dev-1', revision: 3, cloudNotUpgraded: false } as Record<string, unknown> | null }))
vi.mock('../../client/electron/cloud/primary-device.js', () => ({
  syncRoleOutcome: vi.fn(async () => roleEnv.registration
    ? { status: 'registered', registration: roleEnv.registration }
    : { status: 'transient', detail: 'offline' }),
}))

vi.mock('../../client/electron/cloud/auth-client.js', () => ({
  getCloudBaseUrl: () => 'https://cloud.test.example',
  refreshTokenIfNeeded: vi.fn(async () => 'token'),
}))

import { refreshTokenIfNeeded } from '../../client/electron/cloud/auth-client.js'
import { excludeFromCloudSync } from '../../src/db/cloud-sync-exclusions.js'
import { setUnauthorizedHandler } from '../../client/electron/cloud/unauthorized.js'
import { syncRoleOutcome } from '../../client/electron/cloud/primary-device.js'
import { runExclusive, abortActiveReconcile } from '../../client/electron/cloud/reconcile-lock.js'
import { Reconciler } from '../../client/electron/cloud/reconciler.js'

function readMeta(db: Database.Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value ?? null
}

function manifestResponse(): Response {
  return new Response(JSON.stringify({ items: [], has_more: false, next_cursor: null }), { status: 200 })
}

describe('Reconciler metadata semantics', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('honors an abort requested before the reconciler instance was registered', async () => {
    const db = setupTestDb()
    vi.mocked(fetch).mockImplementation(async () => manifestResponse())
    await runExclusive(async register => {
      expect(abortActiveReconcile()).toBe(true)
      const reconciler = new Reconciler(db)
      register(reconciler)
      return reconciler.runAll(false)
    })
    expect(fetch).not.toHaveBeenCalled()
    expect(readMeta(db, 'cloud.last_reconcile_status')).toBeNull()
    db.close()
  })

  it.each(['manifest', 'bulk-upsert', 'bulk-fetch'])('discards a late %s 401 after cancellation', async stage => {
    const db = setupTestDb()
    const reconciler = new Reconciler(db)
    const unauthorized = vi.fn(async () => 'unchanged' as const)
    setUnauthorizedHandler(unauthorized)
    seedNode(db, { content: 'local' })
    vi.mocked(fetch).mockImplementation(async input => {
      const url = String(input)
      if (url.includes('/' + stage)) {
        reconciler.abort()
        return new Response('', { status: 401 })
      }
      if (url.includes('/manifest')) {
        return Response.json({ items: [{ id: 'remote', sync_version: 1, updated: '2026-01-01' }], has_more: false })
      }
      return Response.json({ processed: 1 })
    })
    try {
      const [result] = await reconciler.runAll(true)
      expect(result.errors).toEqual(['aborted'])
      expect(unauthorized).not.toHaveBeenCalled()
      expect(readMeta(db, 'cloud.last_reconcile_status')).toBeNull()
    } finally { setUnauthorizedHandler(null); db.close() }
  })

  it('aborting during primary-device verification keeps the rejected node and pending upload intact', async () => {
    const db = setupTestDb()
    const crystal = seedNode(db, { type: 'crystal', source_tool: 'temporal-crystal', content: 'pending' })
    const reconciler = new Reconciler(db)
    vi.mocked(fetch).mockImplementation(async input => String(input).includes('/manifest') ? manifestResponse()
      : Response.json({ processed: 0, skipped: [{ id: crystal.id, reason: 'not_primary_device' }] }))
    vi.mocked(syncRoleOutcome).mockImplementationOnce(async () => {
      reconciler.abort()
      return { status: 'registered', registration: { id: 'dev-2', isPrimary: false, primaryDeviceId: 'dev-1', revision: 3, cloudNotUpgraded: false } }
    })
    const [result] = await reconciler.runAll(false)
    expect(result.errors).toContain('aborted')
    expect(db.prepare('SELECT archived FROM nodes WHERE id = ?').get(crystal.id)).toEqual({ archived: 0 })
    expect(db.prepare("SELECT id FROM cloud_dirty WHERE tbl = 'nodes'").all()).toEqual([{ id: crystal.id }])
    expect(readMeta(db, 'cloud.last_reconcile_status')).toBeNull()
    db.close()
  })

  it('uploads full transport pages in the original order while keeping local chunks small', async () => {
    const db = setupTestDb()
    const ids = Array.from({ length: 401 }, (_, i) => 'id-' + String(400 - i).padStart(3, '0'))
    const insert = db.prepare("INSERT INTO nodes(id, type, content, created) VALUES (?, 'fact', 'sample', '2026-01-01')")
    db.transaction(() => { for (const id of ids) insert.run(id) })()
    const pages: string[][] = []
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).includes('/manifest')) return manifestResponse()
      const { items } = JSON.parse(init!.body as string)
      pages.push(items.map((row: { id: string }) => row.id))
      return Response.json({ processed: items.length })
    })
    const [result] = await new Reconciler(db).runAll(true)
    expect(result.uploaded).toBe(ids.length)
    expect(pages.map(page => page.length)).toEqual([200, 200, 1])
    // Preserve the order previously returned by SQLite for each 25-ID lookup.
    expect(pages.flat()).toEqual(Array.from({ length: 17 }, (_, i) => ids.slice(i * 25, i * 25 + 25).sort()).flat())
    db.close()
  })

  it('rechecks upload exclusions added after the manifest diff, even during token refresh', async () => {
    const db = setupTestDb()
    const crystal = seedNode(db, { type: 'crystal', source_tool: 'temporal-crystal', content: 'parked result' })
    vi.mocked(refreshTokenIfNeeded).mockResolvedValueOnce('token').mockImplementationOnce(async () => {
      excludeFromCloudSync(db, 'nodes', crystal.id, 'device_not_registered')
      return 'token'
    })
    vi.mocked(fetch).mockImplementation(async input => String(input).includes('/manifest')
      ? manifestResponse() : Response.json({ processed: 1 }))
    const [result] = await new Reconciler(db).runAll(false)
    expect(result).toMatchObject({ uploaded: 0, skipped: 0, errors: [] })
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/bulk-upsert'))).toBe(false)
    expect(readMeta(db, 'cloud.last_reconcile_status')).toBe('ok')
    db.close()
  })

  it('retains confirmed counts when a later page fails without marking the table complete', async () => {
    const db = setupTestDb()
    seedNode(db, { content: 'local' })
    const rows = Array.from({ length: 201 }, (_, i) => ({
      id: 'remote-' + i, content: 'remote', updated: '2026-01-02T00:00:00Z', sync_version: i + 1,
    }))
    let downloads = 0
    vi.mocked(fetch).mockImplementation(async input => {
      const url = String(input)
      if (url.includes('table=links')) return manifestResponse()
      if (url.includes('/manifest')) return Response.json({ items: rows, has_more: false })
      if (url.includes('/bulk-upsert')) return Response.json({ processed: 1 })
      if (url.includes('/bulk-fetch') && ++downloads === 1) return Response.json({ items: rows.slice(0, 200) })
      return new Response('', { status: 503 })
    })
    const [result] = await new Reconciler(db).runAll(true)
    expect(result.errors).toEqual(['bulk-fetch 503'])
    expect(result).toMatchObject({ uploaded: 1, downloaded: 200 })
    expect(db.prepare('SELECT count(*) AS n FROM nodes').get()).toEqual({ n: 201 })
    expect(readMeta(db, 'cloud.last_reconcile_at_nodes')).toBeNull()
    expect(readMeta(db, 'cloud.last_reconcile_status')).toBe('partial')
    db.close()
  })

  it.each(['manifest', 'bulk-fetch'])('validates the final %s version before writing even the first chunk', async stage => {
    const db = setupTestDb()
    const rows = Array.from({ length: 26 }, (_, i) => ({
      id: 'row-' + i, content: 'remote', updated: '2026-01-02T00:00:00Z', sync_version: i + 1,
    }))
    vi.mocked(fetch).mockImplementation(async input => {
      const url = String(input)
      if (url.includes('table=links')) return manifestResponse()
      const items = url.includes('/' + stage) ? [...rows.slice(0, 25), { ...rows[25], sync_version: false }] : rows
      return Response.json({ items, has_more: false })
    })
    const [result] = await new Reconciler(db).runAll(true)
    expect(result.errors[0]).toContain(stage)
    expect(result.downloaded).toBe(0)
    expect(db.prepare('SELECT count(*) AS n FROM nodes').get()).toEqual({ n: 0 })
    expect(readMeta(db, 'cloud.last_reconcile_at_nodes')).toBeNull()
    db.close()
  })

  it('marks table-level failure after a successful table as partial and retries the failed table later', async () => {
    const db = setupTestDb()
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/manifest') && url.includes('table=nodes')) return manifestResponse()
      if (url.includes('/manifest') && url.includes('table=links')) {
        return new Response('links unavailable', { status: 500 })
      }
      throw new Error(`unexpected fetch ${url}`)
    })

    const results = await new Reconciler(db).runAll(false)

    expect(results.map(result => ({ table: result.table, errors: result.errors.length }))).toEqual([
      { table: 'nodes', errors: 0 },
      { table: 'links', errors: 1 },
    ])
    expect(readMeta(db, 'cloud.last_reconcile_status')).toBe('partial')
    expect(readMeta(db, 'cloud.last_reconcile_at_nodes')).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(readMeta(db, 'cloud.last_reconcile_at_links')).toBeNull()
    expect(readMeta(db, 'cloud.last_reconcile_error')).toContain('manifest 500')
  })

  it.each(['no-page-flag', 'no-cursor', 'duplicate-id', 'missing-id', 'missing-row', 'foreign-row', 'duplicate-row'])(
    'does not apply or mark incomplete server data as reconciled (%s)', async fault => {
      const db = setupTestDb()
      const row = { id: 'a', content: 'test', updated: '2026-01-02T00:00:00Z', sync_version: 2 }
      vi.mocked(fetch).mockImplementation(async input => {
        const url = String(input)
        if (url.includes('table=links')) return manifestResponse()
        if (url.includes('/manifest')) {
          const items = fault === 'missing-id' ? [{ updated: row.updated }] : fault === 'duplicate-id' ? [row, row] : [row]
          return Response.json({ items, has_more: fault === 'no-page-flag' ? undefined : fault === 'no-cursor' })
        }
        if (url.includes('/bulk-fetch')) {
          const items = fault === 'foreign-row' ? [{ ...row, id: 'b' }] : fault === 'duplicate-row' ? [row, row] : fault === 'missing-row' ? [] : [row]
          return Response.json({ items })
        }
        throw new Error('unexpected request')
      })
      const [result] = await new Reconciler(db).runAll(true)
      expect(result.errors[0]).toMatch(/manifest|bulk-fetch/)
      expect(readMeta(db, 'cloud.last_reconcile_at_nodes')).toBeNull()
      expect(readMeta(db, 'cloud.last_reconcile_status')).toBe('partial')
      expect(db.prepare('SELECT id FROM nodes').all()).toHaveLength(0)
      db.close()
    },
  )

  it('clears stale reconcile errors after a clean run', async () => {
    const db = setupTestDb()
    db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run('cloud.last_reconcile_error', 'old failure')
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/manifest')) return manifestResponse()
      throw new Error(`unexpected fetch ${url}`)
    })

    const results = await new Reconciler(db).runAll(false)

    expect(results.every(result => result.errors.length === 0)).toBe(true)
    expect(readMeta(db, 'cloud.last_reconcile_status')).toBe('ok')
    expect(readMeta(db, 'cloud.last_reconcile_error')).toBe('')
  })

  it('primary-device rejections are handled, excluded from later uploads, and do not leave the reconcile unfinished', async () => {
    const { seedNode } = await import('../helpers/test-db.js')
    const db = setupTestDb()
    const memory = seedNode(db, { content: '用户记忆' })
    const crystal = seedNode(db, { content: '周结晶' })
    db.prepare("UPDATE nodes SET is_crystal = 1, source_tool = 'temporal-crystal' WHERE id = ?").run(crystal.id)
    const uploads: Array<{ ids: string[]; header?: string; initial: boolean }> = []
    vi.mocked(fetch).mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/manifest')) return manifestResponse()
      if (url.includes('/bulk-upsert')) {
        const body = JSON.parse(init!.body as string)
        const ids = body.items.map((i: { id: string }) => i.id) as string[]
        uploads.push({ ids, header: (init!.headers as Record<string, string>)['X-TideMind-Installation-Id'], initial: body.is_initial_reconcile })
        const skipped = ids.includes(crystal.id) ? [{ id: crystal.id, reason: 'not_primary_device' }] : []
        return new Response(JSON.stringify({ processed: ids.length - skipped.length, skipped }), { status: 200 })
      }
      throw new Error(`unexpected fetch ${url}`)
    })

    const first = await new Reconciler(db).runAll(false)
    expect(first.map(r => r.skipped)).toEqual([0, 0])
    expect(uploads[0].ids.sort()).toEqual([crystal.id, memory.id].sort())
    expect(uploads[0].header).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    expect(readMeta(db, 'cloud.last_reconcile_status')).toBe('ok')
    expect(readMeta(db, 'cloud.last_reconcile_at_nodes')).toMatch(/^\d{4}-/)
    expect(db.prepare('SELECT archived FROM nodes WHERE id = ?').get(crystal.id)).toEqual({ archived: 1 })

    uploads.length = 0
    await new Reconciler(db).runAll(false)
    expect(uploads.flatMap(u => u.ids)).not.toContain(crystal.id)
  })

  it('other skip reasons still leave the reconcile unfinished', async () => {
    const { seedNode } = await import('../helpers/test-db.js')
    const db = setupTestDb()
    const memory = seedNode(db, { content: '用户记忆' })
    vi.mocked(fetch).mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/manifest')) return manifestResponse()
      if (url.includes('/bulk-upsert')) return new Response(JSON.stringify({ processed: 0, skipped: [{ id: memory.id, reason: 'quota_exhausted' }] }), { status: 200 })
      throw new Error(`unexpected fetch ${url}`)
    })
    await new Reconciler(db).runAll(false)
    expect(readMeta(db, 'cloud.last_reconcile_at_nodes')).toBeNull()
    expect(readMeta(db, 'cloud.last_reconcile_status')).toBe('partial')
  })
})
