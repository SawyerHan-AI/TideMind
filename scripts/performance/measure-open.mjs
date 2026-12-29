/** Pass a built baseline tree. Each timed upgrade uses a fresh copy of the same synthetic vault. */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { seedGraph } from './graph-fixture.mjs'

const current = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
if (!process.argv[2]) throw Error('Expected a built baseline tree as argument')
const baseline = fs.realpathSync(process.argv[2])
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-open-'))
const load = (root, name) => import(path.join(root, 'dist', name + '.js'))
const Database = createRequire(path.join(current, 'package.json'))('better-sqlite3')
const median = times => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]
try {
  process.env.HOME = dir
  process.env.CFFIXED_USER_HOME = dir
  process.env.EB_LOG_LEVEL = 'error'
  const file = path.join(dir, 'source.sqlite')
  const source = new Database(file)
  let fixture
  try {
    const { ensureSchema } = await load(baseline, 'db/schema')
    ensureSchema(source)
    fixture = seedGraph(source)
  } finally { source.close() }
  const results = {}
  for (const [name, root] of Object.entries({ baseline, current })) {
    const { loadConfig, getDataDir } = await load(root, 'config')
    const { getDb, closeDb } = await load(root, 'db/connection')
    const first = []
    const reopen = []
    let dbBytes
    for (let i = 0; i < 6; i++) {
      const home = fs.mkdtempSync(path.join(dir, 'copy-'))
      const copy = path.join(home, 'graph/brain.sqlite')
      fs.mkdirSync(path.dirname(copy))
      fs.copyFileSync(file, copy)
      const config = path.join(home, 'config.toml')
      fs.writeFileSync(config, '[general]\ndata_dir = ' + JSON.stringify(home) + '\n')
      loadConfig(config)
      assert.equal(getDataDir(), home)
      for (const samples of [first, reopen]) {
        const start = performance.now()
        const db = getDb()
        const elapsed = performance.now() - start
        try {
          assert.equal(db.name, copy)
          assert.equal(db.prepare('SELECT COUNT(*) FROM nodes').pluck().get(), fixture.notes + fixture.tags)
          assert.equal(db.prepare('SELECT COUNT(*) FROM links').pluck().get(), fixture.links)
          if (i) samples.push(elapsed)
        } finally { closeDb() }
      }
      dbBytes = fs.statSync(copy).size
      fs.rmSync(home, { recursive: true, force: true })
    }
    results[name] = { dbBytes, first, reopen, medianFirstMs: median(first), medianReopenMs: median(reopen) }
  }
  console.log(JSON.stringify({ fixture, results }, null, 2))
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
