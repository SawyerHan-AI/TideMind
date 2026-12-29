import type Database from 'better-sqlite3'
import { getConfig } from '@server/config.js'
import { createLogger } from '@server/utils/logger.js'
import { currentSignInGeneration, getCloudAuth, isLoggedIn } from './auth-client.js'
import { refreshDesktopVectorRuntime } from './vector-runtime.js'
import { evaluateLocalRole } from './primary-device.js'
import { createCloudSyncClient, getCloudSyncClient } from './sync-client.js'

const log = createLogger('cloud-startup')
const roleAccount = new WeakMap<Database.Database, string>()

/** Embedding readiness is independent of authentication and basic memory sync. */
export async function startCloudSyncIfConfigured(
  db: Database.Database, options: { afterSignIn?: boolean } = {},
): Promise<void> {
  if (!db.open) return
  const generation = currentSignInGeneration()
  const current = () => db.open && generation === currentSignInGeneration()
  // 角色版本只在同一账号内可比。冷启动或明确是同一账号重登时，离线仍沿用上次的角色。
  const userId = getCloudAuth()?.userId
  const reset = options.afterSignIn && (!userId || roleAccount.get(db) !== userId)
  if (userId) roleAccount.set(db, userId)
  else roleAccount.delete(db)
  evaluateLocalRole(db, { reset })
  await refreshDesktopVectorRuntime(db, undefined, current)
  if (!current() || !isLoggedIn() || !getConfig().cloud?.sync_enabled || getCloudSyncClient()) return
  const client = createCloudSyncClient(db)
  void client.start().catch(error => log.warn(`sync start failed: ${(error as Error).message}`))
}
