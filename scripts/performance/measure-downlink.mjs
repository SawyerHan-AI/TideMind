/** Isolated desktop application of 25-row sync chunks. No credentials or network. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const runtime = path.resolve(here, '../..')
const target = process.argv[2] ? fs.realpathSync(process.argv[2]) : runtime
const require = createRequire(path.join(runtime, 'package.json'))
const { build } = require('esbuild')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-downlink-'))
const count = 2500
const stamp = '2026-01-01T00:00:00.000Z'
const row = (table, i, data) => ({
  table, action: 'upsert', sync_version: i + 1,
  data: { id: table + i, created: stamp, updated: stamp, edit_seq: 1, ...data },
})
const nodes = Array.from({ length: count }, (_, i) => row('nodes', i, {
  title: 'Note ' + i, type: 'fact', content: 'Local benchmark ' + i + ' word '.repeat(40), tags: ['test', 'g' + i % 100],
}))
const links = Array.from({ length: count * 4 }, (_, i) => row('links', count + i, {
  from_id: 'nodes' + (i % count), to_id: 'nodes' + ((i + 1 + Math.floor(i / count)) % count),
  relation: [{ type: 'supports', confidence: 0.9 }], strength: 0.8, status: 'confirmed',
}))
const changes = [...nodes, ...links]
const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
try {
  process.env.HOME = dir
  process.env.CFFIXED_USER_HOME = dir
  process.env.EB_LOG_LEVEL = 'error'
  const main = path.join(dir, 'cache-manager.cjs')
  await build({
    entryPoints: [path.join(target, 'client/electron/cloud/cache-manager.ts')],
    platform: 'node', format: 'cjs', bundle: true, outfile: main,
    alias: { '@server': path.join(target, 'src') },
  })
  const { CacheManager } = require(main)
  const { loadConfig, getDataDir } = await import(path.join(target, 'dist/config.js'))
  const { getDb, closeDb } = await import(path.join(target, 'dist/db/connection.js'))
  const samples = { initial: [], replay: [] }
  const hashes = new Set()
  for (let run = 0; run < 6; run++) {
    const testHome = path.join(dir, 'db-' + run)
    fs.mkdirSync(path.join(testHome, 'graph'), { recursive: true })
    const configFile = path.join(testHome, 'config.toml')
    fs.writeFileSync(configFile, '[general]\ndata_dir=' + JSON.stringify(testHome) + '\n')
    loadConfig(configFile)
    assert.equal(getDataDir(), testHome)
    const db = getDb()
    try {
      assert.equal(db.name, path.join(testHome, 'graph/brain.sqlite'))
      const cache = new CacheManager(db, 'https://example.invalid')
      for (const key of Object.keys(samples)) {
        const start = performance.now()
        for (let i = 0; i < changes.length; i += 25) {
          assert.equal(await cache.applyChanges(changes.slice(i, i + 25), '', false), 25)
        }
        const elapsed = performance.now() - start
        if (run) samples[key].push(elapsed)
        const hash = createHash('sha256')
        for (const table of ['nodes', 'links']) {
          const rows = db.prepare('SELECT * FROM ' + table + ' ORDER BY id').raw().all()
          assert.equal(rows.length, table === 'nodes' ? nodes.length : links.length)
          hash.update(JSON.stringify(rows))
        }
        hashes.add(hash.digest('hex'))
        assert.equal(db.prepare('SELECT count(*) FROM cloud_dirty').pluck().get(), 0)
        assert.equal(db.prepare('SELECT count(*) FROM cloud_sync_dead_letters').pluck().get(), 0)
      }
    } finally { closeDb() }
  }
  assert.equal(hashes.size, 1)
  console.log(JSON.stringify({
    nodes: nodes.length, links: links.length, batch: 25, rowsSha256: [...hashes][0],
    medianMs: { initial: median(samples.initial), replay: median(samples.replay) }, samples,
  }, null, 2))
} finally {
  fs.rmSync(dir, { force: true, recursive: true })
}
