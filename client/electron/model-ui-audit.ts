import fs from 'node:fs'
import path from 'node:path'
import { ipcMain } from 'electron'
import type Database from 'better-sqlite3'
import { parse, stringify } from 'smol-toml'
import { buildConnectionModelsView, type RouteConfigLike } from '@server/llm/model-catalog-view.js'

/** Only called after the unpackaged, canonical audit HOME/root guard succeeds.
 * Exercises real preload/renderer/read-model with synthetic DB rows. No CLI,
 * credential, network or provider-generation handler is registered here.
 */
export function registerModelCatalogUiAuditHandlers(db: Database.Database, dataDir: string): void {
  const configPath = path.join(dataDir, 'config.toml')
  ipcMain.handle('connections:list', () => db.prepare('SELECT * FROM model_connections').all())
  ipcMain.handle('connections:models', (_event, id: unknown) => {
    if (typeof id !== 'string' || !id.startsWith('mc_ui_audit_')) throw new Error('fixture connection required')
    const connection = db.prepare('SELECT id, provider_type, status FROM model_connections WHERE id = ?').get(id) as {
      id: string; provider_type: string; status: string
    } | undefined
    if (!connection) throw new Error('fixture connection missing')
    return buildConnectionModelsView(db, connection, parse(fs.readFileSync(configPath, 'utf8')) as unknown as RouteConfigLike)
  })
  ipcMain.handle('embedding:reembed-status', () => ({ needed: false, canRebuild: false, running: false, done: 0, total: 0, coverage: {mode: 'ready', eligible:0,ready:0,missing:0,failed:0,queued:0,uploadFailed:0} }))
  ipcMain.handle('config:update', (_event, patch: unknown) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('invalid fixture config')
    const parts = patch as Record<string, unknown>
    if (Object.keys(parts).some(key => !['llm', 'embedding'].includes(key))) throw new Error('only fixture model routes may be edited')
    const patchLlm = parts.llm
    if (!patchLlm || typeof patchLlm !== 'object' || Array.isArray(patchLlm)
      || Object.values(patchLlm).some(value => typeof value !== 'string')) throw new Error('invalid fixture routes')
    // The renderer sends a patch for one tier. Validate the entire resulting
    // configuration, including routes that were intentionally left untouched.
    const current = parse(fs.readFileSync(configPath, 'utf8'))
    const llm = { ...(current.llm as Record<string, unknown>), ...patchLlm }
    for (const tier of ['light', 'standard', 'heavy']) {
      if (llm[`${tier}_connection`] !== 'mc_ui_audit_codex') throw new Error('only the fixture connection may be selected')
    }
    const original = current.embedding as Record<string, unknown>
    if (parts.embedding !== undefined) {
      if (!parts.embedding || typeof parts.embedding !== 'object' || Array.isArray(parts.embedding)
        || Object.entries(parts.embedding).some(([key, value]) => value !== original[key])) {
        throw new Error('generation model selection unexpectedly changed embedding')
      }
    }
    const next = { ...current, llm }
    fs.writeFileSync(configPath, stringify(next), { mode: 0o600 })
    return { success: true }
  })
}
