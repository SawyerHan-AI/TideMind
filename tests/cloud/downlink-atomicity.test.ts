import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { describe, it, expect, vi } from 'vitest'
import { ensureSchema } from '../../src/db/schema.js'
import { CacheManager } from '../../client/electron/cloud/cache-manager.js'
import { applyCloudNodeRow, withApplyGuard } from '../../client/electron/cloud/local-apply.js'
import { setupTestDb } from '../helpers/test-db.js'

const change = (id: string, seq: number, type = 'fact') => ({
  table: 'nodes', action: 'upsert', sync_version: seq, data: { id, type, content: 'v' + seq, edit_seq: seq },
})

describe('local sync transactions', () => {
  it('never exposes the echo guard to a different connection and restores it after nested calls', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-guard-'))
    const file = path.join(dir, 'local.sqlite')
    const writer = new Database(file)
    ensureSchema(writer)
    const observer = new Database(file, { timeout: 0 })
    try {
      withApplyGuard(writer, () => {
        expect(observer.prepare('SELECT applying FROM sync_apply_guard').pluck().get()).toBe(0)
        expect(() => applyCloudNodeRow(observer, change('local', 1).data)).toThrow(/locked/)
        withApplyGuard(writer, () => applyCloudNodeRow(writer, change('remote', 1).data))
        applyCloudNodeRow(writer, change('remote-2', 1).data)
      })
      applyCloudNodeRow(observer, change('local', 1).data)
      expect(writer.prepare('SELECT id FROM cloud_dirty').pluck().all()).toEqual(['local'])
      expect(() => withApplyGuard(writer, () => {
        applyCloudNodeRow(writer, change('partial', 1).data)
        throw new Error('interrupt')
      })).toThrow('interrupt')
      expect(observer.prepare("SELECT id FROM nodes WHERE id='partial'").get()).toBeUndefined()
      expect(observer.prepare('SELECT applying FROM sync_apply_guard').pluck().get()).toBe(0)
    } finally {
      observer.close()
      writer.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('repairs a guard left enabled by an interrupted older client', () => {
    const db = setupTestDb()
    db.exec('UPDATE sync_apply_guard SET applying = 1')
    ensureSchema(db)
    applyCloudNodeRow(db, change('local', 1).data)
    expect(db.prepare('SELECT id FROM cloud_dirty').pluck().get()).toBe('local')
    db.close()
  })

  it('does not advance the cursor when even the dead letter cannot be recorded', async () => {
    const db = setupTestDb()
    const cache = new CacheManager(db, 'https://example.invalid')
    cache.setLastSyncedVersion(4)
    db.exec("CREATE TRIGGER unavailable BEFORE INSERT ON cloud_sync_dead_letters BEGIN SELECT RAISE(ABORT,'disk error'); END")
    await expect(cache.applyChanges([change('a', 5), change('b', 6, 'bad-type')], '')).rejects.toThrow('disk error')
    expect(cache.getLastSyncedVersion()).toBe(4)
    expect(db.prepare('SELECT id FROM nodes').all()).toHaveLength(0)
    expect(db.prepare('SELECT applying FROM sync_apply_guard').pluck().get()).toBe(0)
    db.close()
  })

  it('rolls back old vector removal when the incoming replacement is rejected', async () => {
    const db = setupTestDb()
    const cache = new CacheManager(db, 'https://example.invalid')
    await cache.applyChanges([change('a', 1)], '')
    db.exec("INSERT INTO node_segments(segment_id,node_id,segment_index) VALUES ('a#0','a',0)")
    expect(await cache.applyChanges([change('a', 2, 'bad-type'), change('b', 3)], '')).toBe(1)
    expect(db.prepare("SELECT content FROM nodes WHERE id='a'").pluck().get()).toBe('v1')
    expect(db.prepare("SELECT segment_id FROM node_segments WHERE node_id='a'").pluck().get()).toBe('a#0')
    expect(db.prepare('SELECT resource_id FROM cloud_sync_dead_letters').pluck().get()).toBe('a')
    expect(cache.getLastSyncedVersion()).toBe(3)
    db.close()
  })

  it('matches the upload policy for older, equal and newer archive decisions', () => {
    const db = setupTestDb()
    const read = () => db.prepare("SELECT content, archived, edit_seq FROM nodes WHERE id='a'").get()
    applyCloudNodeRow(db, { ...change('a', 5).data, updated: '2026-01-02T00:00:00Z' })
    applyCloudNodeRow(db, { ...change('a', 3).data, archived: true, updated: '2026-02-01T00:00:00Z' })
    expect(read()).toEqual({ content: 'v5', archived: 0, edit_seq: 5 })
    applyCloudNodeRow(db, { ...change('a', 6).data, archived: true, updated: '2026-01-01T00:00:00Z' })
    expect(read()).toEqual({ content: 'v5', archived: 1, edit_seq: 6 })
    applyCloudNodeRow(db, { ...change('a', 6).data, updated: '2026-03-01T00:00:00Z' })
    expect(read()).toEqual({ content: 'v5', archived: 1, edit_seq: 6 })
    applyCloudNodeRow(db, { ...change('a', 7).data, updated: '2026-04-01T00:00:00Z' })
    expect(read()).toEqual({ content: 'v7', archived: 0, edit_seq: 7 })
    db.close()
  })

  it('orders legacy SQLite timestamps as UTC in any time zone', () => {
    const db = setupTestDb()
    try {
      for (const zone of ['Asia/Shanghai', 'America/Los_Angeles']) {
        vi.stubEnv('TZ', zone)
        applyCloudNodeRow(db, { id: zone, content: 'local', updated: '2026-01-01 12:00:00' })
        applyCloudNodeRow(db, { id: zone, content: 'early', updated: '2026-01-01T11:00:00Z' })
        expect(db.prepare('SELECT content FROM nodes WHERE id=?').pluck().get(zone)).toBe('local')
        applyCloudNodeRow(db, { id: zone, content: 'late', updated: '2026-01-01T13:00:00Z' })
        expect(db.prepare('SELECT content FROM nodes WHERE id=?').pluck().get(zone)).toBe('late')
      }
    } finally { vi.unstubAllEnvs(); db.close() }
  })
})

describe('full download cursor', () => {
  it('uses the boundary observed before the first page and does not echo downloaded rows', async () => {
    const db = setupTestDb()
    const cache = new CacheManager(db, 'https://example.invalid')
    let current = 2
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input)
      if (url.pathname.endsWith('/version')) return Response.json({ version: current })
      current = 3 // An earlier page was edited while the late page was being read.
      const rows = url.searchParams.get('table') === 'nodes' ? [change('a', 2).data] : []
      return Response.json({ rows, has_more: false })
    }))
    try {
      await cache.fullSync('fixture')
      expect(cache.getLastSyncedVersion()).toBe(2)
      expect(db.prepare('SELECT id FROM cloud_dirty').all()).toEqual([])
    } finally { vi.unstubAllGlobals(); db.close() }
  })

  it('stops on a repeated cursor without marking the sync as complete', async () => {
    const db = setupTestDb()
    const cache = new CacheManager(db, 'https://example.invalid')
    cache.setLastSyncedVersion(1)
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (new URL(input).pathname.endsWith('/version')) return Response.json({ version: 4 })
      if (++calls > 2) throw new Error('too many requests')
      return Response.json({ rows: [change('a', 2).data], has_more: true, next_cursor: 'a' })
    }))
    try {
      await expect(cache.fullSync('fixture')).rejects.toThrow('Invalid full sync page')
      expect(cache.getLastSyncedVersion()).toBe(1)
      expect(calls).toBe(2)
    } finally { vi.unstubAllGlobals(); db.close() }
  })
})
