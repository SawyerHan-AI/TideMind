/** Deterministic, locally generated unit vectors. No model or remote service. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const runtime = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const target = process.argv[2] ? fs.realpathSync(process.argv[2]) : runtime
const require = createRequire(path.join(runtime, 'package.json'))
const Database = require('better-sqlite3')
const load = name => import(path.join(target, 'dist', name + '.js'))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-vectors-'))
const dimensions = 768
const nodes = 10_000
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
let state = 42
function unitVector() {
  const vector = Float32Array.from({ length: dimensions }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000 - 0.5
  })
  const norm = Math.hypot(...vector)
  return vector.map(n => n / norm)
}
const db = new Database(':memory:')
try {
  process.env.HOME = dir
  process.env.CFFIXED_USER_HOME = dir
  process.env.EB_LOG_LEVEL = 'error'
  const { activateVectorRuntime, commitVectorBundle, localEmbeddingInstanceId } = await load('db/vector-cache-store')
  const { selectEmbeddingProfile } = await load('embedding/profile')
  const { createVectorBundle } = await load('embedding/bundle-contract')
  const { getVectorReadiness } = await load('db/vector-readiness')
  const { ensureSchema } = await load('db/schema')
  const { hasVectors, searchVectors, getVectorForNode } = await load('db/vectors')
  const { stampVector } = await load('embedding/vector-space')
  db.loadExtension(require('sqlite-vec').getLoadablePath())
  ensureSchema(db)
  const config = {
    embedding: { provider: 'gemini', model: 'gemini-embedding-001', dimensions },
    gemini: { api_key: 'fixture' }, vertex: { project_id: 'fixture', region: 'us-central1' },
  }
  const active = activateVectorRuntime(db, {
    selection: selectEmbeddingProfile(config, localEmbeddingInstanceId(db)), accountId: 'user',
    endpointId: 'a'.repeat(64), syncEnabled: true, backgroundBuilder: false,
  })
  const insert = db.prepare("INSERT INTO nodes(id,type,title,content,heat,created,updated) VALUES (?,'fact',?,?,1,datetime('now'),datetime('now'))")
  db.transaction(() => {
    for (let i = 0; i < nodes; i++) {
      const node = { id: 'node-' + i, content: 'Synthetic content ' + i + ' example.'.repeat(21), title: 'Title ' + i }
      insert.run(node.id, node.title, node.content)
      const bundle = createVectorBundle(node, active.selection.profile, [unitVector()])
      assert.ok(commitVectorBundle(db, bundle, active, true))
    }
  })()
  const results = {}
  const queries = Array.from({ length: 8 }, () => stampVector(unitVector(), active))
  function sample(name, fn, before) {
    const times = []
    const digests = []
    for (let i = 0; i < queries.length; i++) {
      before?.(i)
      const t = performance.now()
      const value = fn(i)
      const elapsed = performance.now() - t
      assert.ok(value)
      if (Array.isArray(value)) assert.equal(value.length, 10)
      if (i) times.push(elapsed)
      digests.push(hash(value))
    }
    results[name] = { medianMs: [...times].sort((a, b) => a - b)[3], samplesMs: times, outputsSha256: hash(digests) }
  }
  sample('hasVectors', () => hasVectors(db))
  sample('readOne', i => getVectorForNode(db, 'node-' + i))
  sample('search', i => searchVectors(db, queries[i], 10))
  sample('searchAfterWrite', i => searchVectors(db, queries[i], 10), i => {
    db.prepare('UPDATE nodes SET heat=? WHERE id=?').run(0.9, 'node-' + i)
  })
  sample('steady', () => getVectorReadiness(db))
  sample('changed', () => getVectorReadiness(db), i => {
    db.prepare("UPDATE nodes SET content=content||' changed' WHERE id=?").run('node-' + i)
  })
  // Remove the nearest hits and verify the next eligible neighbors still fill the request.
  const nearest = searchVectors(db, queries[0], 50)
  assert.equal(nearest.length, 50)
  const disable = db.prepare('UPDATE nodes SET archived=1 WHERE id=?')
  for (const row of nearest) disable.run(row.id)
  sample('hiddenNearest', () => searchVectors(db, queries[0], 10))
  console.log(JSON.stringify({ fixture: { nodes, dimensions, seed: 42 }, results }, null, 2))
} finally {
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
