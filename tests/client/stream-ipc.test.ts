import { expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const { electron, handlers } = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const handle = (name: string, listener: (...args: unknown[]) => unknown) => handlers.set(name, listener)
  return { handlers, electron: { ipcMain: { handle } } }
})
vi.mock('electron', () => electron)
vi.mock('../../client/node_modules/electron/index.js', () => electron)

import { registerStreamHandlers } from '../../client/electron/ipc/stream.js'

it('lists readable daily streams in descending order and tolerates a removed file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-ipc-'))
  try {
    registerStreamHandlers(dir)
    const dates = handlers.get('stream:dates')!
    const read = handlers.get('stream:get')!
    expect(dates()).toEqual([])
    const file = (name: string) => path.join(dir, 'stream', name + '.md')
    fs.mkdirSync(file('2026-09-12'), { recursive: true })
    for (const day of ['2026-09-10', '2026-09-11', 'notes']) fs.writeFileSync(file(day), 'stream ' + day)
    expect(dates()).toEqual(['2026-09-11', '2026-09-10'])
    expect(read(null, '2026-09-10')).toBe('stream 2026-09-10')
    fs.unlinkSync(file('2026-09-10'))
    expect(read(null, '2026-09-10')).toBe('')
    expect(read(null, 'notes')).toBe('')
  } finally { fs.rmSync(dir, { force: true, recursive: true }) }
})
