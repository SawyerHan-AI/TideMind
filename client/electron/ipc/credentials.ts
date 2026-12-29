import { ipcMain, dialog } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { clearClientCache } from '@server/llm/client.js'
import { writeFileAtomic } from './agent-plugins/fs-utils.js'
import { mainT } from '../i18n.js'
import { notifyMetabolismWorkerRuntimeMutation } from '../workers/metabolism-worker-runtime-mutations.js'

// 始终以 0600 创建临时文件再原子替换。写入失败时保留旧文件，旧模式不会沿用。
export function writeVertexCredentials(destPath: string, content: string | Buffer): void {
  writeFileAtomic(destPath, content, { mode: 0o600 })
}

/** 全局与具名连接使用同一选择和校验流程；凭证内容仅在主进程内使用。 */
export async function pickVertexCredentials(): Promise<
  { success: true; content: string; projectId?: string } | { success: false; error?: string }
> {
  const result = await dialog.showOpenDialog({
    title: mainT('dialog.pickServiceAccount'),
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile'],
  })
  const source = result.filePaths[0]
  if (result.canceled || !source) return { success: false }

  let content: string
  try {
    if (fs.statSync(source).size > 1_000_000) return { success: false, error: mainT('cred.tooLarge') }
    content = fs.readFileSync(source, 'utf8')
  } catch (error) {
    return { success: false, error: `${mainT('cred.accessFailed')}: ${(error as Error).message}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return { success: false, error: mainT('cred.notJson') }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { success: false, error: mainT('cred.notJson') }
  }
  const { type, project_id: projectId } = parsed as Record<string, unknown>
  if (type !== 'service_account' || (projectId !== undefined && typeof projectId !== 'string')) {
    return { success: false, error: mainT('cred.notServiceAccount') }
  }
  return { success: true, content, projectId }
}

export function registerCredentialHandlers(dataDir: string): void {
  // 通过系统文件选择器上传 Vertex AI Service Account 凭证
  ipcMain.handle('credentials:pick-vertex-file', async () => {
    try {
      const selected = await pickVertexCredentials()
      if (!selected.success) return selected
      writeVertexCredentials(path.join(dataDir, 'vertex-credentials.json'), selected.content)
      clearClientCache()
      notifyMetabolismWorkerRuntimeMutation('credential')

      // 记录到时间线
      try {
        const { getClientDb } = await import('../db.js')
        const db = getClientDb()
        db.prepare(`
          INSERT INTO timeline_events (type, subtype, title, detail, important, actor, created)
          VALUES ('config', 'settings_change', ?, ?, 0, 'user', datetime('now'))
        `).run(
          '上传了 Vertex AI 凭证',
          JSON.stringify({ section: 'credentials', action: 'upload', type: 'vertex_sa' }),
        )
      } catch { /* 时间线记录不影响已经保存的设置。 */ }

      return {
        success: true,
        projectId: selected.projectId ?? '',
      }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // 检查 Vertex 凭证文件状态
  ipcMain.handle('credentials:vertex-status', () => {
    const credPath = path.join(dataDir, 'vertex-credentials.json')
    if (!fs.existsSync(credPath)) {
      return { configured: false }
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(credPath, 'utf-8'))
      return {
        configured: true,
        projectId: parsed.project_id ?? '',
      }
    } catch {
      return { configured: false }
    }
  })
}
