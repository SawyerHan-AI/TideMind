import { cloudEndpointIdentity } from '../utils/cloud-endpoint.js';
import { readLocalOrganizerRole } from '../metabolism/local-role.js';
import { activateVectorRuntime, localEmbeddingInstanceId, readVectorRuntime, vectorProjectionMatches } from './vector-cache-store.js';
import { captureEmbeddingConnection } from '../embedding/connection-config.js';
import { selectEmbeddingProfile } from '../embedding/profile.js';
import { getMetabolismWorkerRuntimeContext } from '../metabolism/worker-runtime-context.js';
import { isDiagnosticRequested } from '../agent-diagnostic-contract.js';
import Database from 'better-sqlite3';
import path from 'node:path';
import { getConfig, getDataDir, getLoadedConfigSourcePath } from '../config.js';
import { ensureSchema } from './schema.js';
import { clearUsageDb, setUsageDb } from '../llm/client.js';
import { createLogger } from '../utils/logger.js';
export { backupDbIfNeeded } from './pre-migration.js';
import { migrateExistingDatabaseIfNeeded } from './pre-migration.js';
import { resolveSqliteVecLoadablePath } from './sqlite-vec-path.js';

const log = createLogger('db');

let db: Database.Database | null = null;
let vecLoaded = false;
let reembedNeeded = false;
let vecInitPromise: Promise<VecCapability> | null = null;

export type VecCapability = 'ready' | 'unavailable';


/** Read-only access for provider probes; never opens or migrates a personal database. */
export function getExistingDb(): Database.Database | null { return db?.open ? db : null; }

export function getDb(): Database.Database {
  if (db?.open) return db;
  if (db) closeDb();

  const dbPath = path.join(getDataDir(), 'graph', 'brain.sqlite');

  migrateExistingDatabaseIfNeeded(dbPath, getLoadedConfigSourcePath() ?? undefined);

  const opened = new Database(dbPath);
  try {
    opened.pragma('busy_timeout = 10000');
    ensureSchema(opened);
    // 只在全新连接上设置，避免清除调用方的临时表。主数据库及 WAL 的持久性不变。
    opened.pragma('temp_store = MEMORY');
  } catch (error) {
    opened.close();
    throw error;
  }
  db = opened;
  setUsageDb(db);
  log.info(`数据库已连接: ${dbPath}`);

  return db;
}

/** 异步加载 sqlite-vec 扩展，应在 getDb() 之后调用一次 */
export async function initVec(): Promise<VecCapability> {
  if (isDiagnosticRequested()) return 'unavailable';
  if (!db?.open) return 'unavailable';
  if (vecLoaded) return 'ready';
  if (vecInitPromise) return vecInitPromise;
  const pending = doInitVec(db);
  vecInitPromise = pending;
  try {
    return await pending;
  } finally {
    if (vecInitPromise === pending) vecInitPromise = null;
  }
}

async function doInitVec(connection: Database.Database): Promise<VecCapability> {
  try {
    const sqliteVec = await import('sqlite-vec');
    // closeDb() can run while the module loads. Never initialize its replacement.
    if (db !== connection || !connection.open) return 'unavailable';
    const loadablePath = resolveSqliteVecLoadablePath(sqliteVec.getLoadablePath());
    connection.loadExtension(loadablePath);
  } catch (err) {
    log.error(`sqlite-vec 加载失败，向量搜索不可用: ${(err as Error).message}`);
    return 'unavailable';
  }

  try {
    const config = getConfig();
    const worker = getMetabolismWorkerRuntimeContext();
    const initialize = connection.transaction(() => {
      const previous = readVectorRuntime(connection);
      const effective = captureEmbeddingConnection(connection, config).config;
      // Only the configuration owner can create an instance ID or change the
      // projection. A Worker can consume its existing compatible snapshot.
      if (worker) {
        const metadata = connection.prepare('SELECT value FROM metadata WHERE key=?').pluck();
        const instance = metadata.get('vector.local_instance') as string | undefined;
        if (!instance || !previous || metadata.get('metabolism_worker_runtime_revision') !== String(worker.runtimeRevision)
          || previous.selection.id !== selectEmbeddingProfile(effective, instance).id
          || (previous.bindingId ?? null) !== (effective.embedding.connection ?? null)
          || !vectorProjectionMatches(connection, effective.embedding.dimensions)) {
          throw new Error('Worker vector runtime is unavailable');
        }
        return false;
      }

      const selection = selectEmbeddingProfile(effective, localEmbeddingInstanceId(connection));
      const requestedSync = effective.cloud?.sync_enabled === true;
      const syncEnabled = requestedSync && previous?.syncEnabled === true;
      const normalized = connection.prepare("SELECT 1 FROM metadata WHERE key='embedding_normalization_version'").get();
      const legacyRows = !normalized
        && connection.prepare("SELECT 1 FROM sqlite_master WHERE name='nodes_vec'").get()
        && connection.prepare('SELECT 1 FROM nodes_vec LIMIT 1').get();

      // Activation owns the archive, DDL, segment mappings and runtime epoch.
      // Publish flags only after this entire transaction has committed.
      activateVectorRuntime(connection, {
        selection,
        bindingId: effective.embedding.connection ?? null,
        endpointId: requestedSync && selection.shareable ? cloudEndpointIdentity(effective.cloud?.server_url).id : null,
        accountId: previous?.accountId ?? null,
        syncEnabled,
        backgroundBuilder: readLocalOrganizerRole(connection, effective.metabolism.background_enabled !== false),
        // Enabling sync after local-only use also needs a desktop cache check.
        awaitingDesktopAuth: requestedSync && selection.shareable && (!syncEnabled || !!previous?.awaitingDesktopAuth),
      });
      if (!normalized && !legacyRows) {
        connection.prepare("INSERT INTO metadata(key,value) VALUES ('embedding_normalization_version','1')").run();
      }
      return !!legacyRows || (!connection.prepare('SELECT 1 FROM nodes_vec LIMIT 1').get()
        && !!connection.prepare('SELECT 1 FROM nodes WHERE heat>0.01 AND archived=0 AND is_superseded=0 LIMIT 1').get());
    });
    reembedNeeded = worker ? initialize.deferred() : initialize.immediate();

    // 全部成功才标记 vec 可用
    vecLoaded = true;
    return 'ready';
  } catch (err) {
    log.error(`向量表初始化失败: ${(err as Error).message}`);
    return 'unavailable';
  }
}

export function isReembedNeeded(): boolean {
  return reembedNeeded;
}

export function clearReembedFlag(): void {
  reembedNeeded = false;
}

export function isVecLoaded(): boolean {
  return vecLoaded && !!db?.open;
}

export function closeDb(): void {
  if (!db) return;
  if (db.open) db.close();
  clearUsageDb(db);
  db = null;
  vecLoaded = false;
  reembedNeeded = false;
  vecInitPromise = null;
}

/**
 * 用于测试：使用内存数据库
 */
export function createTestDb(): Database.Database {
  const testDb = new Database(':memory:');
  ensureSchema(testDb);
  return testDb;
}
