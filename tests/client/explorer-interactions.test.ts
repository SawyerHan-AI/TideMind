import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

// Real React, Chromium canvas, d3 and router. The fixture has no connection to the application or a vault.
it.skipIf(process.platform !== 'darwin' && !process.env.DISPLAY)(
  'keeps explorer filters, canvas interaction and the selected detail in sync', async () => {
    const root = path.resolve(import.meta.dirname, '../..')
    const temp = await mkdtemp(path.join(os.tmpdir(), 'explorer-interactions-'))
    const electron = createRequire(path.join(root, 'client/package.json'))('electron') as string
    try {
      await build({
        absWorkingDir: root, entryPoints: ['tests/fixtures/explorer-interactions.tsx'],
        outfile: path.join(temp, 'fixture.js'), bundle: true, jsx: 'automatic',
        jsxImportSource: path.join(root, 'client/node_modules/react'),
        define: { 'process.env.NODE_ENV': '"development"' },
        plugins: [{ name: 'test-locale', setup(api) {
          api.onLoad({ filter: /client\/src\/lib\/i18n\.ts$/ }, () => ({
            contents: 'import i18n from "i18next"; export default i18n',
            resolveDir: path.join(root, 'client/src/lib'),
          }))
        } }],
      })
      await writeFile(path.join(temp, 'index.html'),
        '<!doctype html><style>div:has(> canvas){width:600px;height:400px}</style><div id="root"></div><script src="fixture.js"></script>')
      await writeFile(path.join(temp, 'main.cjs'), `
        const { app, BrowserWindow } = require('electron')
        app.whenReady().then(async () => {
          const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
          await win.loadFile(require('node:path').join(__dirname, 'index.html'))
          const failures = await win.webContents.executeJavaScript('window.explorerFailures')
          if (!Array.isArray(failures) || failures.length) throw Error(JSON.stringify(failures))
          app.exit(0)
        }).catch(err => { process.stderr.write(err.stack + '\\n'); app.exit(1) })
      `)
      const result = spawnSync(electron, [
        '--use-mock-keychain', '--user-data-dir=' + path.join(temp, 'profile'), path.join(temp, 'main.cjs'),
      ], {
        encoding: 'utf8', timeout: 30_000,
        env: {
          ...process.env, HOME: temp, CFFIXED_USER_HOME: temp, ELECTRON_RUN_AS_NODE: undefined,
          TIDEMIND_SKIP_PROTOCOL_REGISTRATION: '1', TIDEMIND_USE_LEGACY_KEYCHAIN: '1', TIDEMIND_AGENT_INTEGRATION_WRITES: '0',
        },
      })
      expect(result.status, result.stderr || result.error?.message).toBe(0)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }, 45_000,
)
