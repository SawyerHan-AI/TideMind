import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_RUNTIME_BUNDLES } from '../../scripts/verify-mac-release-assets.mjs'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function isolatedBuild() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-bin-'))
  roots.push(root)
  const client = path.join(root, 'client')
  const script = path.join(client, 'scripts/build-bin.mjs')
  const out = path.join(client, 'out/bin')
  fs.mkdirSync(path.dirname(script), { recursive: true })
  fs.copyFileSync('client/scripts/build-bin.mjs', script)
  fs.copyFileSync('package.json', path.join(root, 'package.json'))
  for (const source of ['src', 'client/electron', 'client/node_modules']) {
    fs.symlinkSync(path.resolve(source), path.join(root, source), 'dir')
  }
  const build = (cwd: string) => execFileSync(process.execPath, [script], {
    cwd, stdio: 'pipe', timeout: 30_000,
    env: { ...process.env, TIDEMIND_SOURCE_COMMIT: 'a'.repeat(40) },
  })
  const digests = () => Object.fromEntries(fs.readdirSync(out).map(name => [
    name, createHash('sha256').update(fs.readFileSync(path.join(out, name))).digest('hex'),
  ]))
  return { root, client, out, build, digests }
}

describe('standalone runtime bundles', () => {
  it('builds identical bytes from the repository and client directories and verifies every entry', () => {
    const { root, client, out, build, digests } = isolatedBuild()
    build(client)
    const fromClient = digests()
    expect(JSON.parse(fs.readFileSync(path.join(out, 'build-provenance.json'), 'utf8'))).toEqual({
      schemaVersion: 1, appVersion: JSON.parse(fs.readFileSync('package.json', 'utf8')).version, sourceCommit: 'a'.repeat(40),
    })
    build(root)
    expect(digests()).toEqual(fromClient)
    expect(Object.keys(fromClient).sort()).toEqual([...AGENT_RUNTIME_BUNDLES, 'build-provenance.json'].sort())
  }, 75_000)

  it('leaves no source receipt for a partial rebuild', () => {
    const { root, client, out, build } = isolatedBuild()
    fs.mkdirSync(out, { recursive: true })
    const receipt = path.join(out, 'build-provenance.json')
    fs.writeFileSync(receipt, '{"sourceCommit":"stale"}')
    fs.unlinkSync(path.join(client, 'electron'))
    expect(() => build(root)).toThrow(/host-target-metadata-export\.ts/u)
    expect(fs.existsSync(receipt)).toBe(false)
  }, 35_000)
})
