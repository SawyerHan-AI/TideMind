import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupTestDb } from '../helpers/test-db.js'
import { getCloudBaseUrl, refreshTokenIfNeeded } from '../../client/electron/cloud/auth-client.js'
import { clearDeferredUploads, deferUpload } from '../../client/electron/cloud/upload-deferral.js'
import { cancelActiveUplink, clearUplinkBackoff, pumpUplink } from '../../client/electron/cloud/uplink.js'

vi.mock('../../client/electron/cloud/auth-client.js', () => ({
  getCloudBaseUrl: vi.fn(() => 'https://fixture.test'),
  refreshTokenIfNeeded: vi.fn(async () => 'fixture-token'),
}))

type Batch = { table: 'nodes' | 'links'; items: { id: string; content?: string }[]; is_initial_reconcile: boolean }
const start = Date.parse('2026-01-02T12:00:00Z')
let db: ReturnType<typeof setupTestDb>
let calls: Batch[]
const success = (batch: Batch) => Response.json({ processed: batch.items.length, skipped: [] })
const hardLimit = () => Response.json({
  error: 'quota_exceeded', resource: 'cloud_memory', limit: 500, current: 700,
  upgrade_url: 'https://fixture.test/pricing',
}, { status: 403 })

function serve(reply: (batch: Batch) => Response | Promise<Response>) {
  vi.stubGlobal('fetch', async (_input: unknown, init: RequestInit) => {
    const batch = JSON.parse(init.body as string) as Batch
    calls.push(batch)
    return reply(batch)
  })
}
function link(id: string) {
  db.prepare("INSERT INTO links(id, from_id, to_id, relation, created) VALUES (?, 'a', 'b', '[]', '2026-01-01')").run(id)
}
const pending = (table = 'nodes') => db.prepare('SELECT id FROM cloud_dirty WHERE tbl=? ORDER BY id').pluck().all(table)
const meta = (key: string) => db.prepare('SELECT value FROM metadata WHERE key=?').pluck().get(key)
const at = (ms: number) => { vi.setSystemTime(start + ms); return pumpUplink(db) }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  vi.mocked(getCloudBaseUrl).mockReturnValue('https://fixture.test')
  vi.mocked(refreshTokenIfNeeded).mockReset().mockResolvedValue('fixture-token')
  db = setupTestDb()
  db.exec(`INSERT INTO nodes(id,type,content,created) VALUES
    ('a','fact','already on server','2026-01-01'), ('b','fact','already on server','2026-01-01');
    DELETE FROM cloud_dirty;
    INSERT INTO nodes(id,type,content,created) VALUES ('n','fact','local','2026-01-01')`)
  calls = []
  serve(success)
})
afterEach(() => {
  cancelActiveUplink(db)
  clearDeferredUploads()
  if (db.open) db.close()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('real-time upload backoff', () => {
  it('a hard 403 leaves every node pending and still sends links throughout the node cooldown', async () => {
    db.exec(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<104)
      INSERT INTO nodes(id,type,content,created) SELECT 'z'||i,'fact','pending','2026-01-01' FROM ids`)
    link('l1')
    const before = pending()
    serve(batch => {
      if (batch.table === 'links') return success(batch)
      db.exec("UPDATE nodes SET content = 'newer edit' WHERE id = 'n'")
      return hardLimit()
    })
    expect(await at(0)).toBe(1)
    expect(calls.map(b => b.table)).toEqual(['nodes', 'links'])
    expect(pending()).toEqual(before)
    expect(pending('links')).toEqual([])
    expect(meta('cloud.quota_exhausted_at')).toBe(new Date(start).toISOString())
    link('l2')
    expect(await at(3000)).toBe(1)
    await at(29_999)
    expect(calls.map(b => b.table)).toEqual(['nodes', 'links', 'links'])
    await at(30_000)
    await at(89_999)
    expect(calls.map(b => b.table)).toEqual(['nodes', 'links', 'links', 'nodes'])
    serve(success)
    expect(await at(90_000)).toBe(before.length)
    expect(calls[4].items.find(item => item.id === 'n')?.content).toBe('newer edit')
    expect(pending()).toEqual([])
  })

  it('keeps the first-upload exemption while blocked and resumes after a plan refresh', async () => {
    db.exec(`UPDATE nodes SET source_tool='temporal-crystal', is_crystal=1 WHERE id='n';
      INSERT INTO metadata(key,value) VALUES
      ('cloud.first_registered_at','2026-01-02T11:00:00Z'),('cloud.upload_release_at','pending'),
      ('cloud.last_reconcile_at_nodes','2026-01-02T11:30:00Z')`)
    serve(hardLimit)
    await at(0)
    await at(3000)
    expect(meta('cloud.upload_release_at')).toBe('pending')
    expect(vi.mocked(refreshTokenIfNeeded)).toHaveBeenCalledTimes(1)
    serve(success)
    clearUplinkBackoff(db)
    expect(await pumpUplink(db)).toBe(1)
    expect(calls.map(b => b.is_initial_reconcile)).toEqual([true, true])
    expect(meta('cloud.upload_release_at')).toBeUndefined()
  })

  it.each([
    ['quota_exceeded', 'device'], ['cloud_not_available', 'cloud_memory'], ['forbidden', null],
  ])('does not treat an unrelated 403 as a memory cap (%s, %s)', async (error, resource) => {
    serve(() => Response.json({ error, resource }, { status: 403 }))
    await at(0)
    expect(meta('cloud.quota_exhausted_at')).toBeUndefined()
    expect(pending()).toEqual(['n'])
    serve(success)
    expect(await at(3000)).toBe(1)
  })

  it.each([
    [429, '12', 12_000], [429, new Date(start + 18_000).toUTCString(), 18_000],
    [429, 'not-a-date', 30_000], [503, '15', 15_000],
  ] as const)('respects HTTP %i Retry-After %s across both tables', async (status, value, wait) => {
    link('l1')
    serve(() => new Response('busy', { status, headers: { 'Retry-After': value } }))
    await at(0)
    serve(success)
    expect(await at(wait - 1)).toBe(0)
    expect(calls).toHaveLength(1)
    expect(pending()).toEqual(['n'])
    expect(pending('links')).toEqual(['l1'])
    expect(await at(wait)).toBe(2)
    expect(pending()).toEqual([])
    expect(pending('links')).toEqual([])
  })

  it.each(['batch_failed', 'network', 'refresh'])('retries %s after one tick, slows repeated failures and resets on success', async fault => {
    if (fault === 'refresh') {
      vi.mocked(refreshTokenIfNeeded).mockRejectedValue(new Error('refresh_token transient: HTTP 503'))
    } else {
      serve(() => {
        if (fault === 'network') throw new TypeError('fetch failed')
        return Response.json({ error: 'batch_failed', message: 'Batch failed and was rolled back.' }, { status: 500 })
      })
    }
    await at(0)
    await at(3000)
    await at(6000)
    expect(vi.mocked(refreshTokenIfNeeded)).toHaveBeenCalledTimes(2)
    expect(pending()).toEqual(['n'])
    vi.mocked(refreshTokenIfNeeded).mockResolvedValue('fixture-token')
    serve(success)
    expect(await at(9000)).toBe(1)
    db.exec("UPDATE nodes SET content = 'new' WHERE id = 'n'")
    serve(() => new Response('', { status: 502 }))
    await at(12_000)
    serve(success)
    expect(await at(15_000)).toBe(1)
  })

  it.each(['manual', 'stop', 'endpoint'])('clears old throttling on %s while retaining row-level deferrals', async action => {
    db.exec("UPDATE nodes SET content='later' WHERE id='b'")
    deferUpload('nodes', ['b'])
    serve(() => new Response('', { status: 429, headers: { 'Retry-After': '120' } }))
    await at(0)
    if (action === 'manual') clearUplinkBackoff(db)
    if (action === 'stop') cancelActiveUplink(db)
    if (action === 'endpoint') vi.mocked(getCloudBaseUrl).mockReturnValue('https://other.test')
    serve(success)
    expect(await at(1000)).toBe(1)
    expect(pending()).toEqual(['b'])
  })

  it('a cancelled 403 response cannot set a quota marker or delay the next session', async () => {
    let finish!: (value: Response) => void
    serve(() => new Promise(resolve => { finish = resolve }))
    const first = pumpUplink(db)
    await Promise.resolve()
    cancelActiveUplink(db)
    expect(pending()).toEqual(['n'])
    finish(hardLimit())
    await first
    expect(meta('cloud.quota_exhausted_at')).toBeUndefined()
    serve(success)
    expect(await pumpUplink(db)).toBe(1)
  })

  it('does not reinstate a cleared delay when an earlier request fails late', async () => {
    let finish!: (value: Response) => void
    serve(() => new Promise(resolve => { finish = resolve }))
    const pendingUpload = pumpUplink(db)
    await Promise.resolve()
    clearUplinkBackoff(db)
    finish(new Response('', { status: 429, headers: { 'Retry-After': '120' } }))
    await pendingUpload
    serve(success)
    expect(await pumpUplink(db)).toBe(1)
  })

  it.each([200, 429, 503])('retains the queue and backs off when HTTP %i is interrupted during the body', async status => {
    serve(() => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('connection interrupted')) },
    }), { status, headers: { 'Retry-After': '12' } }))
    await at(0)
    expect(pending()).toEqual(['n'])
    serve(success)
    const delay = status === 200 ? 3000 : 12_000
    expect(await at(delay - 1)).toBe(0)
    expect(await at(delay)).toBe(1)
    expect(calls).toHaveLength(2)
  })

  it('a temporary configuration read failure does not reject the background task or lose queue entries', async () => {
    vi.mocked(getCloudBaseUrl).mockImplementationOnce(() => { throw new Error('fixture configuration unavailable') })
    expect(await pumpUplink(db)).toBe(0)
    expect(pending()).toEqual(['n'])
    expect(await pumpUplink(db)).toBe(1)
  })

  it.each([403, 429, 500])('bounds HTTP %i retries over 300 polling ticks without losing a queued write', async status => {
    serve(() => status === 403 ? hardLimit() : new Response('', { status }))
    for (let i = 0; i < 300; i++) await at(i * 3000)
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.length).toBeLessThanOrEqual(10)
    expect(pending()).toEqual(['n'])
    serve(success)
    expect(await at(4_500_000)).toBe(1)
  })

  it('keeps ordinary 200 skips final and uploads the next fresh edit in three seconds', async () => {
    serve(() => Response.json({ processed: 0, skipped: [{ id: 'n', reason: 'quota_exhausted' }] }))
    await at(0)
    expect(pending()).toEqual([])
    db.exec("UPDATE nodes SET content='after quota skip' WHERE id='a'")
    serve(success)
    expect(await at(3000)).toBe(1)
    expect(calls[1].items.map(item => item.id)).toEqual(['a'])
  })
})
