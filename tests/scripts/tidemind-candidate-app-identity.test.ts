import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error local plain-ESM release helper has no declaration file
import {
  hashPhysicalAppBundle,
  TIDEMIND_RELEASE_BUNDLE_ID,
  TIDEMIND_RELEASE_TEAM_ID,
} from '../../scripts/tidemind-candidate-app-identity.mjs'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('physical Tide Mind candidate identity', () => {
  it('uses the repository-authoritative bundle and Developer ID Team', () => {
    expect(TIDEMIND_RELEASE_BUNDLE_ID).toBe('com.tidemind.app')
    expect(TIDEMIND_RELEASE_TEAM_ID).toBe('Z4U232GXH5')
  })

  it('preserves the physical digest format without loading entire binaries', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-candidate-format-'))
    roots.push(root)
    const data = Buffer.alloc(2 * 1024 * 1024 + 19, 0x8f)
    data.write('chunk tail', data.length - 10)
    const binary = path.join(fs.realpathSync(root), 'Contents/binary')
    fs.mkdirSync(path.join(root, 'Contents'))
    fs.writeFileSync(binary, data)
    fs.writeFileSync(path.join(root, 'Contents/empty'), '')
    fs.symlinkSync('Contents/binary', path.join(root, 'Current'))

    const expected = createHash('sha256')
    for (const [relative, type, bytes] of [
      ['Contents', 'directory', Buffer.alloc(0)],
      ['Contents/binary', 'file', data],
      ['Contents/empty', 'file', Buffer.alloc(0)],
      ['Current', 'symlink', Buffer.from('Contents/binary')],
    ] as const) {
      const mode = fs.lstatSync(path.join(root, relative)).mode & 0o777
      expected.update([relative, type, mode, bytes.length, ''].join('\0')).update(bytes).update('\0')
    }
    const read = vi.spyOn(fs, 'readFileSync')
    try {
      expect(hashPhysicalAppBundle(root)).toBe(expected.digest('hex'))
      expect(read.mock.calls.some(([file]) => file === binary)).toBe(false)
    } finally {
      read.mockRestore()
    }
  })

  it('hashes physical paths, modes, symlink targets, and file bytes deterministically', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-candidate-hash-'))
    roots.push(root)
    const app = path.join(root, 'Tide Mind.app')
    fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true })
    const executable = path.join(app, 'Contents', 'MacOS', 'Tide Mind')
    fs.writeFileSync(executable, 'candidate')
    fs.chmodSync(executable, 0o755)
    fs.symlinkSync('MacOS/Tide Mind', path.join(app, 'Contents', 'Current'))
    const first = hashPhysicalAppBundle(app)
    expect(hashPhysicalAppBundle(app)).toBe(first)
    fs.chmodSync(executable, 0o644)
    expect(hashPhysicalAppBundle(app)).not.toBe(first)
  })
})
