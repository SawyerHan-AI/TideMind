import { assertSupportedDatabaseSchema } from './schema-compatibility.js';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CURRENT_SCHEMA_VERSION, ensureSchema } from './schema.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('db-migration');

function defaultRoutePath(dbPath: string): string {
  return path.join(path.dirname(path.dirname(dbPath)), 'config.toml');
}

/**
 * 自动备份数据库（迁移前调用）——正式回滚点（设计 §8：一致性 DB + 路由配置）。
 *
 * 用 SQLite 的 `VACUUM INTO` 在一个读事务内生成一致快照（包含 WAL 中已提交的数据），
 * 不再“checkpoint 后复制主文件”：后者在 checkpoint 与复制之间若有其他连接写入，会得到
 * 不一致的副本。同一时间戳另存 `config.toml`（模型路由等），回滚时两者配套恢复。
 * 保留最近 3 组。外部 Agent 宿主文件不随备份覆盖，恢复时按 ownership/CAS 另行处理。
 */
export function backupDbIfNeeded(dbPath: string, configPath = defaultRoutePath(dbPath), connection?: Database.Database): void {
  if (!fs.existsSync(dbPath)) return;

  const dir = path.dirname(dbPath);
  const timestamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const backupPath = path.join(dir, `brain.backup-${timestamp}.sqlite`);
  const configBackup = path.join(dir, `config.backup-${timestamp}.toml`);

  try {
    const beforeConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath) : null;
    const snapshotDb = connection ?? new Database(dbPath, { readonly: true });
    try {
      if (!connection) snapshotDb.pragma('busy_timeout = 10000');
      snapshotDb.prepare('VACUUM INTO ?').run(backupPath);
    } finally {
      if (!connection) snapshotDb.close();
    }
    fs.chmodSync(backupPath, 0o600);
    log.info(`数据库已备份: ${backupPath}`);

    const afterConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath) : null;
    if (beforeConfig === null ? afterConfig !== null : afterConfig === null || !beforeConfig.equals(afterConfig)) {
      throw new Error('模型路由配置在数据库备份期间发生变化');
    }
    if (beforeConfig !== null) {
      fs.copyFileSync(configPath, configBackup, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(configBackup, 0o600);
      if (!fs.readFileSync(configBackup).equals(beforeConfig)) throw new Error('模型路由配置在复制期间发生变化');
    }

    // 本次恢复点必须保留，即使时钟回拨或同毫秒内的随机后缀排在前面。
    // 按数据库成组清理，避免旧库无配置或删除失败时误删另一组的配置。
    const previous = fs.readdirSync(dir)
      .filter(name => name !== path.basename(backupPath) && name.startsWith('brain.backup-') && name.endsWith('.sqlite'))
      .sort()
      .reverse();
    for (const old of previous.slice(2)) {
      try {
        fs.unlinkSync(path.join(dir, old));
        const stamp = old.slice('brain.backup-'.length, -'.sqlite'.length);
        fs.rmSync(path.join(dir, `config.backup-${stamp}.toml`), { force: true });
        log.info(`已清理旧备份: ${old}`);
      } catch (unlinkErr) {
        log.warn(`清理旧备份失败 ${old}: ${(unlinkErr as Error).message}`);
      }
    }
  } catch (err) {
    // Do not leave an incomplete pair that a later retention pass could mistake
    // for a usable rollback point. Names belong exclusively to this attempt.
    for (const incomplete of [backupPath, configBackup]) {
      try { fs.rmSync(incomplete, { force: true }); } catch { /* retain the original error */ }
    }
    log.error(`数据库备份失败: ${(err as Error).message}`);
    throw new Error('迁移前备份失败，数据库未升级。请检查磁盘空间及目录权限后重试。', { cause: err });
  }
}


/**
 * Shared daemon/Electron preflight. SQLite itself owns the exclusion boundary,
 * including older clients that do not know any new process/lockfile protocol.
 * Switching WAL to DELETE rejects existing WAL users, including idle readers.
 * EXCLUSIVE locking mode retains the acquired file lock after COMMIT, allowing
 * VACUUM INTO and legacy v6 foreign_keys changes outside a transaction without
 * admitting other database users between backup and schema migration.
 */
export function migrateExistingDatabaseIfNeeded(dbPath: string, routeConfigPath = defaultRoutePath(dbPath)): void {
  if (!fs.existsSync(dbPath)) return;
  const probe = new Database(dbPath, { readonly: true, fileMustExist: true });
  try { assertSupportedDatabaseSchema(probe, CURRENT_SCHEMA_VERSION, true); }
  finally { probe.close(); }
  const db = new Database(dbPath, { fileMustExist: true });
  let restoreMode: string | null = null;
  let completed = false;
  let failure: unknown;
  const restoreJournal = (): void => {
    if (db.inTransaction) db.exec('ROLLBACK');
    if (restoreMode !== null) {
      const targetMode = completed ? 'wal' : restoreMode;
      if (db.pragma(`journal_mode = ${targetMode}`, { simple: true }) !== targetMode) {
        throw new Error('无法恢复数据库 journal 模式，请保留备份并重试');
      }
    }
  };
  try {
    const version = assertSupportedDatabaseSchema(db, CURRENT_SCHEMA_VERSION, true);
    if (Number.isFinite(version) && version >= CURRENT_SCHEMA_VERSION) return;
    db.pragma('busy_timeout = 1000');
    const originalMode = String(db.pragma('journal_mode', { simple: true })).toLowerCase();
    if (!['delete', 'truncate', 'persist', 'memory', 'wal', 'off'].includes(originalMode)) {
      throw new Error('无法识别数据库 journal 模式，升级已暂停');
    }
    try {
      if (db.pragma('locking_mode = EXCLUSIVE', { simple: true }) !== 'exclusive') {
        throw new Error('无法启用数据库排他锁，升级已暂停');
      }
      // DELETE transition requires all existing WAL users to release the DB.
      if (db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
        throw new Error('无法取得数据库排他访问，升级已暂停');
      }
      restoreMode = originalMode;
      db.exec('BEGIN EXCLUSIVE; COMMIT');
    } catch (error) {
      if (['SQLITE_BUSY', 'SQLITE_LOCKED'].includes((error as { code?: string }).code ?? '')) {
        throw new Error('数据库仍被其他连接使用，升级已暂停。请退出相关 Tide Mind、MCP/Hook 进程后重试。', { cause: error });
      }
      throw error;
    }
    // A competing upgrade may have completed before our exclusive acquisition.
    const lockedVersion = assertSupportedDatabaseSchema(db, CURRENT_SCHEMA_VERSION, true);
    if (!Number.isFinite(lockedVersion) || lockedVersion < CURRENT_SCHEMA_VERSION) {
      // The same connection must create the snapshot: another connection would
      // correctly be blocked by the retained exclusive lock.
      backupDbIfNeeded(dbPath, routeConfigPath, db);
      ensureSchema(db, lockedVersion === 41, routeConfigPath);
    }
    completed = true;
  } catch (error) {
    failure = error;
  } finally {
    try {
      restoreJournal();
    } catch (error) {
      failure = failure ? new AggregateError([failure, error], '数据库升级失败，且 journal 模式恢复失败') : error;
    } finally {
      db.close();
    }
  }
  if (failure) throw failure;
}
