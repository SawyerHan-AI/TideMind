const { app, BrowserWindow, ipcMain } = require('electron')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const Database = require('better-sqlite3')
const { registerNodeHandlers } = require('client/electron/ipc/nodes.ts')

const db = new Database(__dirname + '/fixture.sqlite', { fileMustExist: true })
const hashes = []
let win

function finish(result) {
  fs.writeFileSync(__dirname + '/result.json', JSON.stringify({ ...result, electron: process.versions.electron, hashes }))
  db.close()
  app.exit(result.error ? 1 : 0)
}

app.setPath('userData', __dirname + '/data')
app.whenReady().then(async () => {
  app.dock?.hide()
  registerNodeHandlers(db)
  function recordPrevious() {
    const payload = db.prepare('SELECT payload FROM structure_holes_cache WHERE id=1').pluck().get()
    if (payload) hashes.push(createHash('sha256').update(payload).digest('hex'))
  }
  ipcMain.handle('lab-reset', () => {
    recordPrevious()
    db.exec('DELETE FROM structure_holes_cache')
  })
  ipcMain.on('lab-done', (_, result) => {
    recordPrevious()
    finish(result)
  })
  win = new BrowserWindow({
    show: false, width: 1100, height: 750,
    webPreferences: {
      preload: __dirname + '/preload.cjs', contextIsolation: true,
      nodeIntegration: false, sandbox: true, backgroundThrottling: false,
    },
  })
  win.webContents.on('render-process-gone', (_, details) => finish({ error: details.reason }))
  await win.loadFile(__dirname + '/index.html')
}).catch(error => finish({ error: String(error) }))
