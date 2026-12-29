/**
 * 实时上行(M6)测试:脏集触发器 + 回声抑制 guard + claimDirty 取删原子 + pumpUplink。
 */

import { describe, expect, it, vi } from 'vitest'
import { setupTestDb, seedNode } from '../helpers/test-db.js'
import { withApplyGuard } from '../../client/electron/cloud/local-apply.js'

vi.mock('../../client/electron/cloud/auth-client.js', () => ({
  getCloudBaseUrl: () => 'https://cloud.test',
  refreshTokenIfNeeded: vi.fn(async () => 'token'),
}))

import { refreshTokenIfNeeded } from '../../client/electron/cloud/auth-client.js'
import { setUnauthorizedHandler } from '../../client/electron/cloud/unauthorized.js'
import { cancelActiveUplink, claimDirty, pumpUplink } from '../../client/electron/cloud/uplink.js'
import { clearDeferredUploads, deferUpload, readUploadRelease } from '../../client/electron/cloud/upload-deferral.js'
import { excludeFromCloudSync } from '../../src/db/cloud-sync-exclusions.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function dirtyIds(db: any, table: 'nodes' | 'links'): string[] {
  return (db.prepare('SELECT id FROM cloud_dirty WHERE tbl = ? ORDER BY id').all(table) as Array<{ id: string }>).map((r) => r.id)
}

describe('M6 脏集触发器 + 回声抑制 guard', () => {
  it('本地新建 nodes → 记入 cloud_dirty', () => {
    const db = setupTestDb()
    const node = seedNode(db, { content: 'local write' })
    expect(dirtyIds(db, 'nodes')).toContain(node.id)
  })

  it('UPDATE nodes 也记脏集', () => {
    const db = setupTestDb()
    const node = seedNode(db, { content: 'x' })
    db.prepare('DELETE FROM cloud_dirty').run()
    db.prepare('UPDATE nodes SET content = ? WHERE id = ?').run('updated', node.id)
    expect(dirtyIds(db, 'nodes')).toContain(node.id)
  })

  it('withApplyGuard 内的写不记脏集(回声抑制)', () => {
    const db = setupTestDb()
    let id = ''
    withApplyGuard(db, () => {
      id = seedNode(db, { content: 'downlink apply' }).id
    })
    expect(dirtyIds(db, 'nodes')).not.toContain(id)
  })

  it('links 写也记脏集', () => {
    const db = setupTestDb()
    const a = seedNode(db, { content: 'A' })
    const b = seedNode(db, { content: 'B' })
    db.prepare('DELETE FROM cloud_dirty').run()
    db.prepare("INSERT INTO links (id, from_id, to_id, relation, created) VALUES ('l1', ?, ?, '[]', '2026-01-01')").run(a.id, b.id)
    expect(dirtyIds(db, 'links')).toContain('l1')
  })
})

describe('M6 claimDirty 取删原子', () => {
  it('取出脏集后从表删除,再取为空', () => {
    const db = setupTestDb()
    const node = seedNode(db, { content: 'x' })
    expect(claimDirty(db, 'nodes', 50)).toContain(node.id)
    expect(dirtyIds(db, 'nodes')).not.toContain(node.id)
    expect(claimDirty(db, 'nodes', 50)).toEqual([])
  })

  it('claim 后再改同 id → 触发器重新入脏集(TOCTOU 不丢)', () => {
    const db = setupTestDb()
    const node = seedNode(db, { content: 'v1' })
    claimDirty(db, 'nodes', 50) // 取删(模拟上行中)
    expect(dirtyIds(db, 'nodes')).not.toContain(node.id)
    db.prepare('UPDATE nodes SET content = ? WHERE id = ?').run('v2', node.id) // 期间用户再改
    expect(dirtyIds(db, 'nodes')).toContain(node.id) // 重新入脏集,下次 pump 上行 v2
  })
})

describe('M6 pumpUplink', () => {
  it('does not touch credentials for an empty, excluded or deferred queue', async () => {
    const db = setupTestDb()
    const refresh = vi.mocked(refreshTokenIfNeeded).mockClear()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ processed: 1 }))
    try {
      for (let i = 0; i < 20; i++) await pumpUplink(db)
      const parked = seedNode(db, { content: 'parked' })
      excludeFromCloudSync(db, 'nodes', parked.id, 'device_not_registered')
      await pumpUplink(db)
      const blocked = Array.from({ length: 55 }, () => seedNode(db, { content: 'blocked' }).id)
      deferUpload('nodes', blocked)
      await pumpUplink(db)
      expect(refresh).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()
      db.prepare("INSERT INTO links (id, from_id, to_id, relation, created) VALUES ('pending', ?, ?, '[]', '2026-12-01')")
        .run(blocked[0], blocked[1])
      expect(await pumpUplink(db)).toBe(1)
      expect(refresh).toHaveBeenCalledOnce()
      expect(fetchSpy).toHaveBeenCalledOnce()
      expect(dirtyIds(db, 'links')).toEqual([])
      expect(dirtyIds(db, 'nodes')).toHaveLength(56)
    } finally { clearDeferredUploads(); fetchSpy.mockRestore(); db.close() }
  })

  it('settles an upload release even after all dirty IDs have already drained', async () => {
    const db = setupTestDb()
    vi.useFakeTimers()
    try {
      db.prepare("INSERT INTO metadata (key,value) VALUES ('cloud.upload_release_at', 'release')").run()
      vi.mocked(refreshTokenIfNeeded).mockRejectedValueOnce(new Error('transient failure'))
      await pumpUplink(db)
      expect(readUploadRelease(db)).toBe('release')
      await pumpUplink(db)
      expect(readUploadRelease(db)).toBe('release')
      await vi.advanceTimersByTimeAsync(3_000)
      await pumpUplink(db)
      expect(readUploadRelease(db)).toBeNull()
    } finally { vi.useRealTimers(); db.close() }
  })

  it('上行成功 → 删脏集', async () => {
    const db = setupTestDb()
    const node = seedNode(db, { content: 'x' })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fetchSpy = vi.spyOn(global, 'fetch' as any).mockResolvedValue({ ok: true, json: async () => ({ processed: 1 }), text: async () => '' } as any)
    await pumpUplink(db)
    expect(fetchSpy).toHaveBeenCalled()
    expect(dirtyIds(db, 'nodes')).not.toContain(node.id)
    fetchSpy.mockRestore()
  })

  it('上行失败(500) → 脏集保留(下次重试)', async () => {
    const db = setupTestDb()
    const node = seedNode(db, { content: 'x' })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fetchSpy = vi.spyOn(global, 'fetch' as any).mockResolvedValue({ ok: false, status: 500, text: async () => 'err' } as any)
    await pumpUplink(db)
    expect(dirtyIds(db, 'nodes')).toContain(node.id)
    fetchSpy.mockRestore()
  })
})

describe('M7 uplink 配额耗尽处理', () => {
  it('server 返回 quota_exhausted skip(200) → 脏集不 requeue、写 metadata 时间戳', async () => {
    const db = setupTestDb()
    const node = seedNode(db, { content: 'x' })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      processed: 0, skipped: [{ id: node.id, reason: 'quota_exhausted' }],
    }))
    const count = await pumpUplink(db)
    fetchSpy.mockRestore()
    expect(count).toBe(0)
    // claim 已删脏集,quota_exhausted 不 requeue(避免 3s 死循环),靠 reconcile 兜底
    expect(dirtyIds(db, 'nodes')).toEqual([])
    // metadata 时间戳已写(供 UI 提示用户升级)
    const ts = db.prepare("SELECT value FROM metadata WHERE key = 'cloud.quota_exhausted_at'").get() as { value?: string } | undefined
    expect(ts?.value).toBeTruthy()
  })

  it('非配额 skip(server_newer)→ 不 requeue 也不写 quota metadata', async () => {
    const db = setupTestDb()
    const node = seedNode(db, { content: 'x' })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      processed: 0, skipped: [{ id: node.id, reason: 'server_newer' }],
    }))
    const count = await pumpUplink(db)
    fetchSpy.mockRestore()
    expect(count).toBe(0)
    expect(dirtyIds(db, 'nodes')).toEqual([])
    const ts = db.prepare("SELECT value FROM metadata WHERE key = 'cloud.quota_exhausted_at'").get() as { value?: string } | undefined
    expect(ts).toBeUndefined() // 未写 quota 标记
  })
})


describe('uplink stop boundaries', () => {
  it('stop during token refresh leaves dirty IDs unclaimed and sends no request', async () => {
    const db = setupTestDb()
    const node = seedNode(db, { content: 'synthetic pending node' })
    let resolveToken!: (token: string) => void
    vi.mocked(refreshTokenIfNeeded).mockImplementationOnce(() => new Promise(r => { resolveToken = r }))
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    let stopped = false
    try {
      const pending = pumpUplink(db, () => stopped)
      stopped = true
      resolveToken('token')
      expect(await pending).toBe(0)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(dirtyIds(db, 'nodes')).toEqual([node.id])
    } finally { fetchSpy.mockRestore(); db.close() }
  })

  it.each(['response', 'failure'] as const)('stop during %s returns claimed IDs without sending a second batch', async outcome => {
    const db = setupTestDb()
    for (let i = 0; i < 51; i++) seedNode(db, { content: `synthetic node ${i}` })
    const original = dirtyIds(db, 'nodes')
    let stopped = false
    let complete!: () => void
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise((resolve, reject) => {
      complete = () => outcome === 'failure' ? reject(new Error('synthetic failure')) : resolve(new Response(JSON.stringify({ processed: 0, skipped: [{ id: original[0], reason: 'quota_exhausted' }] })))
    }))
    try {
      const pending = pumpUplink(db, () => stopped)
      await Promise.resolve()
      expect(dirtyIds(db, 'nodes')).toHaveLength(1)
      // Edit an already claimed node before cancellation; cleanup must retain it.
      db.prepare('UPDATE nodes SET content = ? WHERE id = ?').run('synthetic fresh edit', original[0])
      stopped = true
      complete()
      expect(await pending).toBe(0)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(dirtyIds(db, 'nodes')).toEqual(original)
      expect(db.prepare("SELECT value FROM metadata WHERE key = 'cloud.quota_exhausted_at'").get()).toBeUndefined()
    } finally { fetchSpy.mockRestore(); db.close() }
  })
})


describe('uplink synchronous stop cleanup before DB close', () => {
  it.each(['response', 'failure'] as const)('returns claim before close and ignores late %s without DB access', async outcome => {
    const db = setupTestDb()
    for (let i = 0; i < 51; i++) seedNode(db, { content: `synthetic shutdown node ${i}` })
    const original = dirtyIds(db, 'nodes')
    let stopped = false
    let complete!: () => void
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise((resolve, reject) => {
      complete = () => outcome === 'failure' ? reject(new Error('synthetic failure')) : resolve(new Response(JSON.stringify({ processed: 50 })))
    }))
    try {
      const pending = pumpUplink(db, () => stopped)
      await Promise.resolve()
      expect(dirtyIds(db, 'nodes')).toHaveLength(1)
      stopped = true
      cancelActiveUplink(db)
      expect(dirtyIds(db, 'nodes')).toEqual(original)
      // Repeated stop is idempotent and does not queue another cleanup.
      cancelActiveUplink(db)
      const prepare = vi.spyOn(db, 'prepare')
      const transaction = vi.spyOn(db, 'transaction')
      db.close()
      complete()
      expect(await pending).toBe(0)
      expect(prepare).not.toHaveBeenCalled()
      expect(transaction).not.toHaveBeenCalled()
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    } finally { fetchSpy.mockRestore(); if (db.open) db.close() }
  })
})

it.each(['{', '{}', '{"processed":0}', '{"processed":0,"skipped":[{"id":"other","reason":"not_primary_device"}]}'])(
  '不能用无效的 2xx 回执清走待上传的编辑 (%s)', async body => {
    const db = setupTestDb()
    const node = seedNode(db, { content: 'unsent' })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body))
    try {
      expect(await pumpUplink(db)).toBe(0)
      expect(dirtyIds(db, 'nodes')).toEqual([node.id])
      expect(fetchSpy.mock.calls[0][1]?.signal).toBeDefined()
    } finally { fetchSpy.mockRestore(); db.close() }
  },
)

it('does not report an old login failure after the active upload was cancelled', async () => {
  const db = setupTestDb()
  const node = seedNode(db, { content: 'pending' })
  const unauthorized = vi.fn(async () => 'unchanged' as const)
  setUnauthorizedHandler(unauthorized)
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
    cancelActiveUplink(db)
    return new Response('', { status: 401 })
  })
  try {
    expect(await pumpUplink(db)).toBe(0)
    expect(unauthorized).not.toHaveBeenCalled()
    expect(dirtyIds(db, 'nodes')).toEqual([node.id])
  } finally { setUnauthorizedHandler(null); fetchSpy.mockRestore(); db.close() }
})

it('splits by serialized UTF-8 byte size even when all 50 contents fit the character limit', async () => {
  const db = setupTestDb()
  const text = '\u0001'.repeat(45_000)
  const insert = db.prepare("INSERT INTO nodes(id, type, content, created) VALUES (?, 'fact', ?, '2026-01-01')")
  db.transaction(() => { for (let i = 0; i < 50; i++) insert.run('large-' + i, text) })()
  const original = dirtyIds(db, 'nodes')
  const ids: string[] = []
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const body = init!.body as string
    if (Buffer.byteLength(body) > 10 * 1024 * 1024) return new Response('', { status: 413 })
    const { items } = JSON.parse(body)
    ids.push(...items.map((row: { id: string }) => row.id))
    return Response.json({ processed: items.length })
  })
  try {
    expect(await pumpUplink(db)).toBe(original.length)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(ids).toEqual(original)
    expect(dirtyIds(db, 'nodes')).toEqual([])
  } finally { fetchSpy.mockRestore(); db.close() }
}, 30_000)

it('emits a change count only for accepted or locally handled uploads', async () => {
  const db = setupTestDb()
  const stale = seedNode(db, { content: 'stale' })
  seedNode(db, { content: 'accepted' })
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    processed: 1, skipped: [{ id: stale.id, reason: 'server_newer' }],
  }))
  try {
    expect(await pumpUplink(db)).toBe(1)
    expect(dirtyIds(db, 'nodes')).toEqual([])
  } finally { fetchSpy.mockRestore(); db.close() }
})

it('collects earlier IDs created during a pass without re-sending edits of an already visited ID', async () => {
  const db = setupTestDb()
  const insert = db.prepare("INSERT INTO nodes(id, type, content, created) VALUES (?, 'fact', 'sample', '2026-01-01')")
  insert.run('m')
  const uploaded: string[] = []
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const { items } = JSON.parse(init!.body as string)
    if (uploaded.length === 0) {
      insert.run('a')
      insert.run('z')
      db.prepare("UPDATE nodes SET content = 'edited' WHERE id = 'm'").run()
    }
    uploaded.push(...items.map((row: { id: string }) => row.id))
    return Response.json({ processed: items.length })
  })
  try {
    expect(await pumpUplink(db)).toBe(3)
    expect(uploaded.sort()).toEqual(['a', 'm', 'z'])
    expect(dirtyIds(db, 'nodes')).toEqual(['m'])
  } finally { fetchSpy.mockRestore(); db.close() }
})

it('keeps work pending when the installation id cannot be persisted and sends it after recovery', async () => {
  const db = setupTestDb()
  const node = seedNode(db, { content: 'pending' })
  db.exec(`CREATE TRIGGER fail_installation_id BEFORE INSERT ON metadata WHEN NEW.key = 'cloud.installation_id'
    BEGIN SELECT RAISE(ABORT, 'installation write failure'); END`)
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ processed: 1 }))
  try {
    expect(await pumpUplink(db)).toBe(0)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(dirtyIds(db, 'nodes')).toEqual([node.id])
    db.exec('DROP TRIGGER fail_installation_id')
    expect(await pumpUplink(db)).toBe(1)
    expect(new Headers(fetchSpy.mock.calls[0][1]?.headers).get('X-TideMind-Installation-Id')).toBeTruthy()
    expect(dirtyIds(db, 'nodes')).toEqual([])
  } finally { fetchSpy.mockRestore(); db.close() }
})

it.each([false, true])('coordinates a second pump with an in-flight upload (previous cancelled=%s)', async cancelled => {
  const db = setupTestDb()
  seedNode(db, { content: 'pending' })
  let finish!: () => void
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = () => resolve(Response.json({ processed: 1 })) }))
    .mockImplementation(async () => Response.json({ processed: 1 }))
  try {
    const first = pumpUplink(db)
    await Promise.resolve()
    if (cancelled) cancelActiveUplink(db)
    const second = pumpUplink(db)
    await Promise.resolve()
    const callsBeforeOldResponse = fetchSpy.mock.calls.length
    finish()
    const results = await Promise.all([first, second])
    expect(callsBeforeOldResponse).toBe(cancelled ? 2 : 1)
    expect(results).toEqual([cancelled ? 0 : 1, 1])
    expect(dirtyIds(db, 'nodes')).toEqual([])
  } finally { fetchSpy.mockRestore(); db.close() }
})

it('synchronous cancellation during token refresh invalidates the request before it can claim work', async () => {
  const db = setupTestDb()
  const node = seedNode(db, { content: 'pending' })
  let finish!: (token: string) => void
  vi.mocked(refreshTokenIfNeeded).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ processed: 1 }))
  try {
    const pending = pumpUplink(db)
    cancelActiveUplink(db)
    finish('token')
    expect(await pending).toBe(0)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(dirtyIds(db, 'nodes')).toEqual([node.id])
  } finally { fetchSpy.mockRestore(); db.close() }
})
