/** Local-only IPC, retrieval and maintenance measurements, using the same seed as measure-graph. */
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { seedGraph } from './graph-fixture.mjs'

const runtime = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const root = process.argv[2] ? fs.realpathSync(process.argv[2]) : runtime
const require = createRequire(path.join(runtime, 'package.json'))
const { build } = require('esbuild')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-measure-local-'))
const load = name => import(path.join(root, 'dist', name + '.js'))
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

async function handlersFor(db) {
  const output = path.join(dir, 'handlers.cjs')
  await build({
    stdin: {
      contents: `
        import { registerNodeHandlers } from './client/electron/ipc/nodes.ts'
        import { registerStatsHandlers } from './client/electron/ipc/stats.ts'
        import { registerTimelineHandlers } from './client/electron/ipc/timeline.ts'
        import { handlers } from 'electron'
        export function collect(db) {
          registerNodeHandlers(db)
          registerStatsHandlers(db)
          registerTimelineHandlers(db)
          return handlers
        }
      `,
      resolveDir: root,
    },
    platform: 'node', format: 'cjs', target: 'node22', bundle: true, outfile: output,
    plugins: [{ name: 'isolated-ipc', setup(api) {
      api.onResolve({ filter: /^@server\// }, ({ path: name }) => ({
        path: path.join(root, 'dist', name.slice(8)), external: true,
      }))
      api.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'lab' }))
      api.onLoad({ filter: /.*/, namespace: 'lab' }, () => ({
        contents: `export const handlers = new Map(), app = {}, BrowserWindow = {}
          export const ipcMain = {handle: (id, fn) => handlers.set(id, fn)}`,
      }))
    } }],
  })
  return require(output).collect(db)
}

async function measure() {
  fs.mkdirSync(path.join(dir, 'graph'))
  process.env.HOME = dir
  process.env.CFFIXED_USER_HOME = dir
  process.env.EB_LOG_LEVEL = 'error'
  for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS']) {
    delete process.env[key]
  }
  const configFile = path.join(dir, 'config.toml')
  fs.writeFileSync(configFile, '[general]\ndata_dir = ' + JSON.stringify(dir) + '\n')
  const config = await load('config')
  config.loadConfig(configFile)
  if (config.getDataDir() !== dir) throw Error('Expected isolated configuration')
  const { getDb, closeDb } = await load('db/connection')
  const { SqliteRepository } = await load('db/sqlite-repository')
  const { prepare } = await load('tools/prepare')
  const { recall } = await load('tools/recall')
  const { getGraphVocabulary, invalidateGateCache } = await load('db/stats')
  const { runSynapticScalingCooperatively } = await load('metabolism/synaptic')
  const { segmentForEmbedding } = await load('embedding/input-contract')
  const db = getDb()
  try {
    if (db.name !== path.join(dir, 'graph/brain.sqlite')) throw Error('Expected isolated SQLite')
    const start = performance.now()
    const fixture = seedGraph(db)
    const seedMs = performance.now() - start
    const repo = new SqliteRepository(db)
    const handlers = await handlersFor(db)
    const ipc = (key, ...args) => () => handlers.get(key)(null, ...args)
    const results = {}
    async function sample(name, fn, repeats = 7) {
      const times = []
      let hash
      for (let i = 0; i <= repeats; i++) {
        const t = performance.now()
        const result = await fn()
        const ms = performance.now() - t
        if (result?.success === false) throw Error('Failed measurement: ' + name)
        if (i) times.push(ms)
        else hash = sha(result)
      }
      results[name] = { medianMs: median(times), samplesMs: times, firstResultSha256: hash }
    }
    for (const key of ['nodes:list', 'nodes:tags', 'stats:overview', 'stats:gates', 'stats:dashboard-activity',
      'stats:dashboard-tags', 'stats:dashboard-metrics', 'stats:usage', 'timeline:list']) {
      await sample(key, ipc(key, {}))
    }
    await sample('nodes:search', ipc('nodes:search', 'engineering', 50))
    await sample('nodes:get hub', ipc('nodes:get', 'tag-0000'))
    for (const graphLimit of [500, 5000]) {
      await sample('nodes:graph ' + graphLimit, ipc('nodes:graph', { graphLimit }))
    }
    await sample('nodes:path near', ipc('nodes:path', 'note-000001', 'note-000002'))
    await sample('nodes:path missing target', ipc('nodes:path', 'note-000009', 'not-a-node'))
    await sample('prepare', async () => {
      invalidateGateCache()
      const result = await prepare(repo, { tool: 'test' }, { readOnly: true })
      // Only the fallback profile timestamp is generated at read time.
      delete result.profile.generated_at
      return result
    })
    await sample('vocabulary', () => { invalidateGateCache(); return getGraphVocabulary(db) })
    await sample('recall:query', () => recall(repo, { query: 'project', limit: 8 }))
    await sample('recall:graph', () => recall(repo, { from_node: 'tag-0000', depth: 2, limit: 20 }))
    await sample('recall:node', () => recall(repo, { node_id: 'note-000110' }))
    await sample('recall:tag', () => recall(repo, { index_ref: 'tag:Category 0', limit: 8 }))
    const longInput = 'x'.repeat(50_000)
    await sample('segment:50k', () => segmentForEmbedding(longInput))
    for (const mode of ['background', 'foreground']) {
      await sample('decay:' + mode, () => runSynapticScalingCooperatively(db, undefined,
        { shouldPauseForFairness: () => mode === 'foreground' }), 3)
    }
    // Indexes, cursor and dirty rows are exercised on a file DB. Ignore only wall-clock timestamps.
    const decayHash = sha([
      db.prepare('SELECT id,heat,maturity_score,archived FROM nodes ORDER BY id').raw().all(),
      db.prepare('SELECT id,strength,edit_seq,deleted FROM links ORDER BY id').raw().all(),
      db.prepare('SELECT tbl,id FROM cloud_dirty ORDER BY tbl,id').raw().all(),
    ])
    return { fixture, node: process.version, seedMs, results, decayHash }
  } finally { closeDb() }
}

try {
  process.stdout.write(JSON.stringify(await measure(), null, 2) + '\n')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
