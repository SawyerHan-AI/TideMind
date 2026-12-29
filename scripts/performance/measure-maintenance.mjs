/** File SQLite, actual maintenance entry points and no network/model work. */
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { seedGraph } from './graph-fixture.mjs'

const target = process.argv[2] ? fs.realpathSync(process.argv[2]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-maintenance-'))
const load = name => import(path.join(target, 'dist', name + '.js'))
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const results = {}

async function measure() {
  process.env.HOME = dir
  process.env.CFFIXED_USER_HOME = dir
  process.env.EB_LOG_LEVEL = 'error'
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.GEMINI_API_KEY
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS
  fs.mkdirSync(path.join(dir, 'graph'))
  const configFile = path.join(dir, 'config.toml')
  fs.writeFileSync(configFile, '[general]\ndata_dir = ' + JSON.stringify(dir) + '\n')
  const config = await load('config')
  config.loadConfig(configFile)
  if (config.getDataDir() !== dir || config.isLlmConfigured()) throw Error('Expected isolated, model-free configuration')
  const { getDb, closeDb } = await load('db/connection')
  const { invalidateGateCache } = await load('db/stats')
  const { runCrystalEmergence } = await load('metabolism/divergent')
  const { runLinkDiscover } = await load('metabolism/link-discover')
  const { runDuplicateLinkGc } = await load('metabolism/duplicate-link-gc')
  const { promoteFrequentTags } = await load('metabolism/tag-promote')
  const db = getDb()
  try {
    const fixture = seedGraph(db)
    // Preserve the full, ordered input of crystal selection for the parity check.
    // The fixture has two relation types, below the three-type threshold for a model call.
    const prepare = db.prepare.bind(db)
    let candidates
    db.prepare = sql => {
      const statement = prepare(sql)
      if (sql.includes('AS link_diversity') || sql.includes('as link_diversity')) {
        const all = statement.all.bind(statement)
        statement.all = (...args) => (candidates = all(...args))
      }
      return statement
    }
    async function sample(key, fn, count = 3) {
      const samplesMs = []
      const outputs = []
      for (let i = 0; i < count; i++) {
        invalidateGateCache()
        const t = performance.now()
        const result = await fn(db)
        samplesMs.push(performance.now() - t)
        outputs.push(digest(result))
      }
      results[key] = { samplesMs, medianMs: [...samplesMs].sort((a, b) => a - b)[Math.floor(count / 2)], outputs }
    }
    await sample('duplicateLinkGc', runDuplicateLinkGc)
    await sample('crystalSelection', runCrystalEmergence)
    if (candidates?.length !== 20) throw Error('Unexpected crystal candidate count')
    results.crystalSelection.candidatesSha256 = digest(candidates)
    await sample('sharedNeighbors', runLinkDiscover)
    await sample('tagUpdate', promoteFrequentTags, 1)
    await sample('tagNoChanges', promoteFrequentTags)
    const linksSha256 = digest(db.prepare(`
      SELECT from_id, to_id, strength, relation, status, deleted, edit_seq
      FROM links ORDER BY from_id, to_id, id
    `).raw().all())
    return { fixture, node: process.version, results, linksSha256 }
  } finally { closeDb() }
}

try {
  process.stdout.write(JSON.stringify(await measure(), null, 2) + '\n')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
