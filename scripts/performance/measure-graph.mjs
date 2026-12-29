/**
 * Run after npm run build and npm --prefix client run build:bin.
 * Optional argument: a second local source tree with its own dist and Worker.
 * Both variants use the same installed Electron, native ABI and measurement code.
 */
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { seedGraph } from './graph-fixture.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const runtime = path.resolve(here, '../..')
const target = process.argv[2] ? fs.realpathSync(process.argv[2]) : runtime
const client = path.join(target, 'client')
const nodeRequire = createRequire(path.join(runtime, 'package.json'))
const clientRequire = createRequire(path.join(runtime, 'client/package.json'))
const { build } = clientRequire('esbuild')
const Database = nodeRequire('better-sqlite3')
const runs = 5
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-graph-measure-'))
const write = (file, data) => fs.writeFileSync(path.join(dir, file), data)
try {
  process.env.HOME = dir
  process.env.CFFIXED_USER_HOME = dir
  const { ensureSchema } = await import(path.join(target, 'dist/db/schema.js'))
  const db = new Database(path.join(dir, 'fixture.sqlite'))
  let fixture
  try {
    ensureSchema(db)
    fixture = seedGraph(db)
  } finally { db.close() }
  fs.mkdirSync(path.join(dir, 'out/bin'), { recursive: true })
  fs.symlinkSync(path.join(runtime, 'client/node_modules'), path.join(dir, 'node_modules'), 'dir')
  fs.copyFileSync(path.join(client, 'out/bin/structure-holes-worker.cjs'), path.join(dir, 'out/bin/structure-holes-worker.cjs'))
  write('package.json', JSON.stringify({ name: 'tidemind-graph-measure', version: '0.0.0', main: 'main.cjs' }))
  write('index.html', `<!doctype html><meta charset="utf-8"><style>
    html,body,#root,#root>div{width:1100px;height:730px;margin:0}canvas{width:100%;height:660px}
    </style><div id="root"></div><script src="./renderer.js"></script>`)
  write('preload.cjs', `
    const {ipcRenderer,contextBridge} = require('electron')
    contextBridge.exposeInMainWorld('api', {
      nodes: {
        graph: filter => ipcRenderer.invoke('nodes:graph', filter),
        structureHoles: limit => ipcRenderer.invoke('nodes:structureHoles', limit)
      },
      onDataChanged: fn => {
        const notify = (_, e) => fn(e)
        ipcRenderer.on('data-changed', notify)
        return () => ipcRenderer.off('data-changed', notify)
      },
      runs: ${runs},
      reset: () => ipcRenderer.invoke('lab-reset'),
      finish: result => ipcRenderer.send('lab-done', result)
    })
  `)
  await build({
    entryPoints: [path.join(here, 'graph-renderer.jsx')], outfile: path.join(dir, 'renderer.js'),
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', minify: true,
    alias: { client }, nodePaths: [path.join(client, 'node_modules')], define: { 'process.env.NODE_ENV': '"production"' },
    // Same local English resources as the Vite glob. No dev server.
    plugins: [{ name: 'locales', setup(api) {
      api.onLoad({ filter: /lib\/i18n\.ts$/ }, ({ path: file }) => {
        const loaders = fs.readdirSync(path.join(client, 'src/locales/en')).filter(f => f.endsWith('.json'))
          .map(f => JSON.stringify('../locales/en/' + f))
          .map(key => `${key}: () => import(${key})`)
        const contents = fs.readFileSync(file, 'utf8').replace(/^const localeModules = .+$/m, 'const localeModules = {' + loaders.join(',') + '}')
        return { loader: 'ts', contents, resolveDir: path.dirname(file) }
      })
    } }],
  })
  await build({
    entryPoints: [path.join(here, 'graph-main.cjs')], outfile: path.join(dir, 'main.cjs'),
    platform: 'node', format: 'cjs', bundle: true, alias: { client, '@server': path.join(target, 'src') },
    external: ['electron', 'better-sqlite3', 'sqlite-vec'],
    define: { 'import.meta.url': '__bundleUrl' },
    banner: { js: "const __bundleUrl = require('node:url').pathToFileURL(__filename).href" },
  })
  const env = {
    HOME: dir, CFFIXED_USER_HOME: dir, PATH: process.env.PATH, TMPDIR: dir,
    TIDEMIND_SKIP_PROTOCOL_REGISTRATION: '1', TIDEMIND_USE_LEGACY_KEYCHAIN: '1',
    TIDEMIND_AGENT_INTEGRATION_WRITES: '0',
  }
  const child = spawnSync(clientRequire('electron'), ['--user-data-dir=' + path.join(dir, 'data'), '--use-mock-keychain', dir],
    { cwd: dir, env, timeout: 300_000, encoding: 'utf8' })
  if (child.error) throw child.error
  if (child.status !== 0) throw Error(child.stderr || 'Electron benchmark failed')
  const result = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'))
  if (result.samples.length !== runs || result.samples.some(s => s.drawnLines !== 10)
    || result.hashes.length !== runs || new Set(result.hashes).size !== 1) throw Error('Inconsistent graph result')
  result.medianMs = result.samples.map(s => s.elapsedMs).sort((a, b) => a - b)[Math.floor(runs / 2)]
  process.stdout.write(JSON.stringify({ fixture, ...result }, null, 2) + '\n')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
