import { ipcMain } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { safeReadVaultTextFileSync } from '@server/utils/safe-fs.js'

export function registerStreamHandlers(dataDir: string): void {
  const streamDir = path.join(dataDir, 'stream')

  ipcMain.handle('stream:dates', () => {
    try {
      if (!fs.lstatSync(streamDir).isDirectory()) return []
      return fs.readdirSync(streamDir, { withFileTypes: true })
        .filter(entry => entry.isFile() && /^\d{4}-\d{2}-\d{2}\.md$/.test(entry.name))
        .map(entry => entry.name.slice(0, -3))
        .sort()
        .reverse()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  })

  ipcMain.handle('stream:get', (_e, date: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return ''
    const filePath = path.join(streamDir, `${date}.md`)
    const read = safeReadVaultTextFileSync(filePath, streamDir)
    return read.ok ? read.content : ''
  })
}
