/** Extreme, intentionally uniform graph. Old self-join needs extensive temporary storage. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const runtime = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const target = process.argv[2] ? fs.realpathSync(process.argv[2]) : runtime
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-graph-tie-'))
const Database = createRequire(path.join(runtime, 'package.json'))('better-sqlite3')
const db = new Database(path.join(dir, 'tied.sqlite'))
const count = 10_000
const limit = 50
try {
  process.env.HOME = dir
  process.env.CFFIXED_USER_HOME = dir
  process.env.EB_LOG_LEVEL = 'error'
  const { ensureSchema } = await import(path.join(target, 'dist/db/schema.js'))
  const { computeStructureHoles } = await import(path.join(target, 'dist/graph/structure-holes.js'))
  ensureSchema(db)
  const add = db.prepare("INSERT INTO nodes(id,content,type,is_tag,created) VALUES (?,?, 'fact',?,'2026-01-01')")
  const link = db.prepare("INSERT INTO links(id,from_id,to_id,relation,status,created) VALUES (?,?,?,?,'confirmed','2026-01-01')")
  const tags = ['tag0', 'tag1']
  const note = i => 'note' + String(i).padStart(6, '0')
  db.transaction(() => {
    for (const tag of tags) add.run(tag, tag, 1)
    for (let i = 0; i < count; i++) {
      const id = note(i)
      add.run(id, id, 0)
      for (const tag of tags) link.run(id + tag, id, tag, '[{"type":"tagged","confidence":1}]')
    }
  })()
  const start = performance.now()
  const result = computeStructureHoles(db, limit)
  const elapsedMs = performance.now() - start
  const expected = [[...tags, count], ...Array.from({ length: limit - 1 }, (_, i) => [note(0), note(i + 1), 2])]
  assert.deepEqual(result.map(row => [row.nodeA, row.nodeB, row.sharedCount]), expected)
  console.log(JSON.stringify({
    count, limit, pairCount: count * (count - 1) / 2, elapsedMs,
    outputsSha256: createHash('sha256').update(JSON.stringify(result)).digest('hex'),
  }, null, 2))
} finally {
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
