// Run after building both trees. Each sample starts the actual source on a
// synthetic NoteStore and a matching SQLite graph, using the default queue.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const target = fs.realpathSync(process.argv[2] ?? fileURLToPath(new URL('../..', import.meta.url)))
const count = Number(process.argv[3] ?? 1000)
const repeats = Number(process.argv[4] ?? 3)
assert(Number.isInteger(count) && count > 0 && Number.isInteger(repeats) && repeats > 0)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-scan-'))
process.env.HOME = process.env.CFFIXED_USER_HOME = root
for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS']) delete process.env[key]
const require = createRequire(path.join(target, 'package.json'))
const Database = require('better-sqlite3')
const proto = require('protobufjs').loadSync(path.join(target, 'data/proto/notestore.proto')).lookupType('NoteStoreProto')
const load = name => import(pathToFileURL(path.join(target, 'dist', name + '.js')).href)
const { ensureSchema } = await load('db/schema')
const entry = await load('integrations/apple-notes/index')
const sync = await load('integrations/apple-notes/sync-state')
const file = path.join(root, 'NoteStore.sqlite')
const sourceId = 'fixture'
const graph = new Database(path.join(root, 'graph.sqlite'))
const store = new Database(file)
const results = []
try {
  ensureSchema(graph)
  sync.ensureSyncSchema(graph)
  graph.prepare("INSERT INTO note_sources(id,name,tool_type,path,initialized,created) VALUES(?,?,'apple-notes',?,1,?)")
    .run(sourceId, 'fixture', file, new Date(0).toISOString())
  store.pragma('journal_mode = WAL')
  store.exec(`
    CREATE TABLE ZICNOTEDATA (Z_PK INTEGER PRIMARY KEY, ZDATA BLOB);
    CREATE TABLE ZICCLOUDSYNCINGOBJECT (
      Z_PK INTEGER PRIMARY KEY, ZGENERATION, ZIDENTIFIER, ZNOTEDATA, ZACCOUNT7, ZCREATIONDATE3,
      ZMODIFICATIONDATE1, ZTITLE1, ZSNIPPET, ZFOLDER, ZISPASSWORDPROTECTED, ZMARKEDFORDELETION,
      ZCRYPTOTAG, ZTITLE2, ZPARENT, ZOWNER, ZSMARTFOLDERQUERYJSON, ZDISPLAYTEXT, ZNOTE, ZNOTE1, ZTYPEUTI1,
      ZTYPEUTI, ZOCRSUMMARY, ZADDITIONALINDEXABLETEXT
    );
  `)
  const note = store.prepare(`INSERT INTO ZICCLOUDSYNCINGOBJECT
    (Z_PK,ZIDENTIFIER,ZNOTEDATA,ZACCOUNT7,ZCREATIONDATE3,ZMODIFICATIONDATE1,ZTITLE1) VALUES(?,?,?,7,1,?,?)`)
  const body = store.prepare('INSERT INTO ZICNOTEDATA VALUES (?,?)')
  const node = graph.prepare("INSERT INTO nodes(id,type,content,title,source_tool,created) VALUES(?,'fact',?,?,'apple-notes',?)")
  const seed = () => {
    for (let i = 1; i <= count; i++) {
      const id = 'fixture-' + i
      const text = 'A fictional source paragraph ' + i + '. ' + 'Sample content. '.repeat(8).trim()
      body.run(i, gzipSync(proto.encode({ document: { version: 1, note: { noteText: text } } }).finish()))
      note.run(i, id, i, 100 + i, id)
      node.run(id, text, id, new Date(0).toISOString())
      sync.setNoteState(graph, { note_uuid: id, source_id: sourceId, modification_date: 100 + i,
        content_hash: sync.computeContentHash(text), last_synced: new Date(0).toISOString(), node_ids: [id] })
    }
  }
  graph.transaction(store.transaction(seed))()
  sync.markFullScanCompleted(graph, sourceId)
  const checksum = () => {
    const hash = createHash('sha256')
    for (const query of ['SELECT id,content,title,archived,is_superseded FROM nodes ORDER BY id',
      'SELECT note_uuid,node_ids,content_hash FROM apple_notes_sync ORDER BY note_uuid', 'SELECT * FROM links ORDER BY id']) {
      for (const row of graph.prepare(query).iterate()) hash.update(JSON.stringify(row))
    }
    return hash.digest('hex')
  }
  const expected = checksum()
  for (let run = 0; run < repeats; run++) {
    const start = performance.now()
    await entry.startAppleNotesSource(graph, sourceId, file + '?accounts=7', 600)
    const ms = performance.now() - start
    const progress = entry.getImportProgress(sourceId)
    assert.equal(progress.totalNotes, count)
    assert.equal(progress.skippedNotes, count)
    assert.equal(progress.failedNotes, 0)
    assert.equal(progress.processedNotes, 0)
    await entry.stopAppleNotesSource(sourceId)
    assert.equal(checksum(), expected)
    results.push(ms)
    process.stderr.write(`Verified run ${run + 1}: ${ms.toFixed(2)} ms\n`)
  }
  const sorted = [...results].sort((a,b) => a-b)
  process.stdout.write(JSON.stringify({ count, runsMs: results, medianMs: sorted[Math.floor(repeats/2)], checksum: expected }) + '\n')
} finally {
  await entry.stopAppleNotesIntegration()
  store.close()
  graph.close()
  fs.rmSync(root, { recursive: true, force: true })
}
