import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { ensureSchema } from '../src/db/schema.js'
import { DEFAULT_BRAIN_TOOL_DESCRIPTIONS } from '../src/mcp-tool-contracts.js'

interface McpResponse {
  id: number
  error?: unknown
  result?: { tools?: unknown[]; isError?: boolean; content?: { text: string }[] }
}

it('keeps MCP callable with malformed descriptions and initializes vectors only on the first valid authorized recall', { timeout: 30000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lazy-vec-'))
  const data = path.join(home, '.tidemind'); fs.mkdirSync(path.join(data, 'graph'), { recursive: true })
  fs.writeFileSync(path.join(data, 'config.toml'), `[general]\ndata_dir=${JSON.stringify(data)}\n[embedding]\nprovider="ollama"\nmodel="test"\ndimensions=4\n`)
  fs.writeFileSync(path.join(data, 'mcp-descriptions.json'), JSON.stringify({
    brain_prepare: 'Synthetic custom prepare', brain_recall: { invalid: true }, brain_digest: null,
  }))
  const dbPath = path.join(data, 'graph', 'brain.sqlite')
  const seed = new Database(dbPath); ensureSchema(seed)
  seed.prepare(`INSERT INTO nodes(id,type,content,created,updated,heat)
    VALUES ('vec-init-probe','fact','synthetic vector initialization probe','2026-01-01T02:30:00.000Z','2026-01-01T02:30:00.000Z',0.42)`).run()
  seed.close()
  const child = spawn(path.resolve('node_modules/.bin/tsx'), [path.resolve('src/index.ts')], {
    env: { ...process.env, HOME: home, EB_AGENT_ID: 'eb_1234abcd', EB_ACTIVITY_GENERATION_TOKEN: '', EB_HOST_VARIANT: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let diagnostics = ''; let sequence = 0
  const pending = new Map<number, (value: McpResponse) => void>()
  const unexpectedOutput: string[] = []
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const response: McpResponse = JSON.parse(line)
      pending.get(response.id)?.(response)
      pending.delete(response.id)
    } catch {
      unexpectedOutput.push(line)
    }
  })
  child.stderr.on('data', chunk => { diagnostics += String(chunk) })
  const request = (method: string, params: unknown) => new Promise<McpResponse>((resolve, reject) => {
    const id = ++sequence; const timer = setTimeout(() => reject(new Error(`MCP request timed out: ${diagnostics}`)), 15000)
    pending.set(id, value => { clearTimeout(timer); resolve(value) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const hasVectorTable = () => {
    const db = new Database(dbPath, { readonly: true })
    try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='nodes_vec'").get() } finally { db.close() }
  }
  try {
    const initialized = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'lazy-vector-test', version: '1' } })
    expect(initialized.error, diagnostics).toBeUndefined()
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    const listed = await request('tools/list', {})
    expect(listed.result?.tools, diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'brain_prepare', description: 'Synthetic custom prepare' }),
      expect.objectContaining({ name: 'brain_recall', description: DEFAULT_BRAIN_TOOL_DESCRIPTIONS.brain_recall }),
      expect.objectContaining({ name: 'brain_digest', description: DEFAULT_BRAIN_TOOL_DESCRIPTIONS.brain_digest }),
    ]))
    expect(hasVectorTable()).toBe(false)
    const callRecall = (args: object) => request('tools/call', { name: 'brain_recall', arguments: args })
    for (const empty of [
      { query: '' }, { context: 'context alone' }, { tags: [] }, { from_agents: ['  '] },
      { time: {} }, { node_id: ' ' }, { source_file: '' }, { index_ref: 'unknown:value' },
    ]) {
      const rejected = await callRecall(empty)
      expect(rejected.result?.isError, JSON.stringify(empty)).toBe(true)
      expect(rejected.result?.content?.[0].text).toContain('至少需要一个有效输入')
    }
    const after = '2026-01-01T10:00:00+08:00'
    const before = '2026-01-01T03:00:00Z'
    for (const reversed of [{ time: { after: before, before: after } }, { created_after: before, created_before: after }]) {
      const rejected = await callRecall(reversed)
      expect(rejected.result?.isError).toBe(true)
      expect(rejected.result?.content?.[0].text).toContain('time.after 不能晚于 time.before')
    }
    expect(hasVectorTable(), 'invalid calls must not trigger vector setup').toBe(false)
    const snapshot = new Database(dbPath, { readonly: true })
    try {
      expect(snapshot.prepare("SELECT heat FROM nodes WHERE id='vec-init-probe'").get()).toEqual({ heat: 0.42 })
      expect(snapshot.prepare("SELECT count(*) AS n FROM operation_log WHERE operation='recall'").get()).toEqual({ n: 0 })
    } finally { snapshot.close() }
    const response = await callRecall({ node_id: 'vec-init-probe' })
    expect(response.error, diagnostics).toBeUndefined()
    expect(response.result?.isError, diagnostics).not.toBe(true)
    expect(JSON.parse(response.result?.content?.[0].text ?? '{}').exact_matches).toMatchObject([{ id: 'vec-init-probe' }])
    expect(hasVectorTable(), diagnostics).toBe(true)
    for (const valid of [{ time: { after, before } }, { created_after: after, created_before: before }, { index_ref: 'node:vec-init-probe' }]) {
      const accepted = await callRecall(valid)
      expect(accepted.error, diagnostics).toBeUndefined()
      expect(accepted.result?.isError, diagnostics).not.toBe(true)
      expect(JSON.parse(accepted.result?.content?.[0].text ?? '{}').exact_matches).toMatchObject([{ id: 'vec-init-probe' }])
    }
    expect(unexpectedOutput).toEqual([])
  } finally {
    const closed = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => child.once('close', () => resolve()))
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 3000)
    await closed; clearTimeout(force)
    fs.rmSync(home, { recursive: true, force: true })
  }
})
