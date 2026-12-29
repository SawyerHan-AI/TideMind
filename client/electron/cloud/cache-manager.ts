import type Database from 'better-sqlite3';
import { noteUnauthorized } from './unauthorized.js';
import { createLogger } from '../../../src/utils/logger.js';
import {
  applyCloudLinkRow, applyCloudNodeRow, applyCloudRows, parseCloudSyncVersion, prepareDeadLetterAck, withApplyGuard,
} from './local-apply.js';

const log = createLogger('cloud-cache');

interface CloudChange {
  table: string;
  action: string;
  data: Record<string, unknown>;
  sync_version: number;
}

export class CacheManager {
  private applyNode?: Database.Transaction<typeof applyCloudNodeRow>;

  constructor(private db: Database.Database, private baseUrl: string) {}

  getLastSyncedVersion(): number {
    const row = this.db.prepare("SELECT value FROM metadata WHERE key = 'cloud_last_synced_version'").get() as { value: string } | undefined;
    return parseCloudSyncVersion(row?.value) ?? 0;
  }

  setLastSyncedVersion(version: number): void {
    this.db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('cloud_last_synced_version', ?)").run(String(version));
  }

  /**
   * 写入 cloud_sync_dead_letters 表。同 (table, id) 已在表里 → 更新 error/version。
   *
   * Why: applyChanges 单条失败原本让整组 sync_version 阻塞,导致 cursor 永不推进,
   * 下次 pull 仍拉到同一条坏数据 → 无限循环。改为坏数据入此表 + cursor 照常推进,
   * 故障数据被隔离,正常数据不受影响。
   */
  private recordDeadLetter(change: CloudChange, error: Error): void {
    const resourceId = String(change.data?.id ?? '<unknown>');
    try {
      this.db.prepare(`
        INSERT INTO cloud_sync_dead_letters (resource_table, resource_id, sync_version, payload, error_message)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(resource_table, resource_id) DO UPDATE SET
          sync_version = excluded.sync_version,
          payload = excluded.payload,
          error_message = excluded.error_message,
          created = datetime('now')
        WHERE excluded.sync_version >= cloud_sync_dead_letters.sync_version
      `).run(
        change.table,
        resourceId,
        change.sync_version,
        JSON.stringify(change.data),
        error.message,
      );
      log.warn(`dead-letter: ${change.table}#${resourceId} sync_version=${change.sync_version}: ${error.message}`);
    } catch (e) {
      // 没有持久化的重试记录就不能确认该页。回滚本批，下一轮使用原游标重拉。
      log.error(`failed to record dead-letter for ${change.table}#${resourceId}: ${(e as Error).message}`);
      throw e;
    }
  }

  async applyChanges(changes: CloudChange[], _token: string, advanceCursor = true): Promise<number> {
    if (!changes.length) return 0;
    const acknowledge = prepareDeadLetterAck(this.db);
    let applied = 0;
    let deadLettered = 0;
    const orderedChanges = [...changes].sort((a, b) => Number(a.sync_version) - Number(b.sync_version));
    // A node write may delete multiple vector segments. Only those multi-statement
    // operations need savepoints. Link changes are single, atomic SQL statements.
    const applyNode = this.applyNode ??= this.db.transaction(applyCloudNodeRow);
    withApplyGuard(this.db, () => {
      for (const change of orderedChanges) {
        const version = parseCloudSyncVersion(change.sync_version);
        if (version === null) throw new Error('Invalid sync row version');
        try {
          if (change.table === 'nodes') applyNode(this.db, change.data);
          else if (change.table === 'links') applyCloudLinkRow(this.db, change.data);
          else throw new Error(`unsupported table: ${change.table}`);
        } catch (e) {
          if (!this.db.inTransaction) throw e;
          this.recordDeadLetter(change, e as Error);
          deadLettered++;
          continue;
        }
        acknowledge?.run(change.table, String(change.data.id), version);
        applied++;
      }
      const last = orderedChanges[orderedChanges.length - 1].sync_version;
      if (advanceCursor) this.setLastSyncedVersion(Math.max(this.getLastSyncedVersion(), last));
    });
    if (deadLettered > 0) {
      log.warn(`applied ${applied}/${changes.length} changes (${deadLettered} dead-lettered)`);
    } else {
      log.info(`applied ${applied}/${changes.length} changes`);
    }
    return applied;
  }

  async fullSync(token: string): Promise<void> {
    log.info('starting full sync...');
    const get = async (url: URL) => {
      const response = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        noteUnauthorized(response.status);
        throw new Error(`Full sync failed for ${url.pathname}: ${response.status}`);
      }
      return response.json();
    };
    // Snapshot the lower bound BEFORE paging. A later version may include
    // concurrent edits to a page we have already read.
    const anchor = parseCloudSyncVersion((await get(new URL(`${this.baseUrl}/api/v1/sync/version`))).version);
    if (anchor === null) throw new Error('Invalid sync version');
    for (const table of ['nodes', 'links'] as const) {
      const seen = new Set<string>();
      let cursor: string | undefined;
      let total = 0;
      for (;;) {
        const url = new URL(`${this.baseUrl}/api/v1/sync/full`);
        url.searchParams.set('table', table);
        if (cursor) url.searchParams.set('cursor', cursor);
        url.searchParams.set('limit', '500');
        const data = await get(url);
        if (!Array.isArray(data?.rows) || typeof data.has_more !== 'boolean'
          || (data.has_more && (!data.rows.length || typeof data.next_cursor !== 'string'
            || !data.next_cursor || seen.has(data.next_cursor)))) throw new Error('Invalid full sync page');
        for (let offset = 0; offset < data.rows.length; offset += 25) {
          applyCloudRows(this.db, table, data.rows.slice(offset, offset + 25));
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        total += data.rows.length;
        if (!data.has_more) break;
        seen.add(data.next_cursor);
        cursor = data.next_cursor;
      }
      log.info(`full sync ${table}: ${total} rows`);
    }
    this.setLastSyncedVersion(anchor);
    log.info('full sync complete');
  }
}
