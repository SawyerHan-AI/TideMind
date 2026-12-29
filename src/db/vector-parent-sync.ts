import type Database from 'better-sqlite3';
import { nodeEmbeddingInputHash } from '../embedding/input-contract.js';
import { createLogger } from '../utils/logger.js';
import type { VectorRuntimeState } from './vector-cache-store.js';

type Scope = Pick<VectorRuntimeState, 'accountId' | 'endpointId'>;
type ParentWait = { inputHash: string; retryAfter: number; profileId?: string; checksum?: string; confirmedGeneration?: string };
type Row = Record<string, unknown>;
type ApplyParents = (rows: readonly Row[], skipped?: readonly { id: string; reason: string }[]) => void;

const log = createLogger('vector-parent-sync');
// Earlier than ordinary new work (0), and immediately due to older clients.
export const PARENT_CONFIRMED_READY = -1;
const warned = new WeakSet<Database.Database>();
function warnOnce(db: Database.Database): void {
  if (warned.has(db)) return;
  warned.add(db);
  log.warn('Vector parent hint unavailable. Keeping pending uploads for their scheduled retry.');
}

const backlog = new WeakMap<Database.Database, Database.Statement>();
function hasUntriedUpload(db: Database.Database, state: VectorRuntimeState, id: string): boolean {
  let read = backlog.get(db);
  if (!read) {
    read = db.prepare(`SELECT 1 FROM vector_upload_queue WHERE account_id=? AND endpoint_id=? AND node_id=?
      AND profile_id=? AND attempts=0 AND retry_after>=0`);
    backlog.set(db, read);
  }
  return !!read.get(state.accountId, state.endpointId ?? '', id, state.selection.id);
}

const readers = new WeakMap<Database.Database, Database.Statement>();
function metadata(db: Database.Database, key: string): string | undefined {
  let read = readers.get(db);
  if (!read) {
    read = db.prepare('SELECT value FROM metadata WHERE key=?').pluck();
    readers.set(db, read);
  }
  return read.get(key) as string | undefined;
}
function waitKey(scope: Scope, id: string): string {
  return `vector.parent_wait:${JSON.stringify([scope.endpointId ?? null, scope.accountId, id])}`;
}
function readWait(db: Database.Database, key: string): ParentWait | undefined {
  const raw = metadata(db, key);
  if (!raw) return;
  const value = JSON.parse(raw) as ParentWait;
  if (typeof value.inputHash !== 'string' || !Number.isSafeInteger(value.retryAfter)
    || (value.profileId != null) !== (value.checksum != null)) throw new Error('Invalid parent wait');
  return value;
}

/** A skipped parent is shared by all its projections. An upload failure applies to one snapshot. */
export function deferVectorParent(db: Database.Database, scope: Scope, id: string, wait: ParentWait): void {
  const key = waitKey(scope, id);
  if (wait.profileId) {
    let prior: ParentWait | undefined;
    try { prior = readWait(db, key); } catch { warnOnce(db); }
    if (prior?.inputHash === wait.inputHash) {
      if (!prior.profileId && prior.retryAfter > Date.now()) return;
      if (prior.profileId === wait.profileId && prior.checksum === wait.checksum) {
        wait.confirmedGeneration ??= prior.confirmedGeneration;
      }
    }
  }
  db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run(key, JSON.stringify(wait));
}

export function vectorParentWaitUntil(db: Database.Database, state: VectorRuntimeState, nodeId: string, inputHash: string, checksum?: string): number {
  let wait: ParentWait | undefined;
  try { wait = readWait(db, waitKey(state, nodeId)); } catch { warnOnce(db); return 0; }
  if (!wait || wait.inputHash !== inputHash) return 0;
  if (wait.profileId && (wait.profileId !== state.selection.id || wait.checksum !== checksum)) return 0;
  return wait.retryAfter;
}

function active(flag: unknown): boolean {
  return flag == null || flag === false || flag === 0 || flag === '0' || flag === 'false';
}

/**
 * Capture before sending a node batch. A parent response only affects when
 * to try the matching vector. It can never acknowledge vector bytes.
 */
export function captureVectorParentSync(db: Database.Database): ApplyParents | undefined {
  if (!db.open) return;
  let raw: string | undefined;
  let state: VectorRuntimeState;
  try {
    raw = metadata(db, 'vector.runtime.v1');
    if (!raw) return;
    state = JSON.parse(raw) as VectorRuntimeState;
    if (state.syncEnabled !== true || !state.accountId || !state.epoch || state.selection?.shareable !== true) return;
  } catch { warnOnce(db); return; }
  return (rows, skipped = []) => {
    if (!db.open) return;
    try {
      const rejected = new Set(skipped.map(item => item.id));
      const affected = rows.filter(row => typeof row.id === 'string' && typeof row.content === 'string'
        && (row.title == null || typeof row.title === 'string')
        && active(row.archived) && active(row.is_superseded)
        && (rejected.has(row.id) || metadata(db, waitKey(state, row.id)) || hasUntriedUpload(db, state, row.id)));
      if (!affected.length) return;
      // Inside an apply transaction this is a savepoint. A failed advisory
      // update rolls back independently of the primary node write.
      db.transaction(() => {
        if (metadata(db, 'vector.runtime.v1') !== raw) return;
        const current = db.prepare('SELECT content,title,edit_seq FROM nodes WHERE id=? AND archived=0 AND is_superseded=0');
        for (const row of affected) {
          const id = row.id as string;
          const local = current.get(id) as { content: string; title: string | null; edit_seq: number } | undefined;
          if (!local || (row.edit_seq != null && Number(row.edit_seq) !== local.edit_seq)) continue;
          const inputHash = nodeEmbeddingInputHash(row.content as string, typeof row.title === 'string' ? row.title : null);
          if (nodeEmbeddingInputHash(local.content, local.title) !== inputHash) continue;
          if (rejected.has(id)) {
            deferVectorParent(db, state, id, { inputHash, retryAfter: Date.now() + 6 * 60 * 60_000 });
            continue;
          }
          const key = waitKey(state, id);
          const wait = readWait(db, key);
          if (wait?.inputHash === inputHash && (!wait.profileId || wait.profileId === state.selection.id)) {
            // Replaying the same parent echo cannot undo another rejection.
            if (wait.confirmedGeneration && wait.confirmedGeneration === metadata(db, 'vector.proof_generation:' + id)) continue;
            db.prepare('DELETE FROM metadata WHERE key=?').run(key);
            db.prepare(`UPDATE vector_upload_queue SET retry_after=?
              WHERE account_id=? AND endpoint_id=? AND node_id=? AND input_hash=? AND retry_after>=0
                AND (? IS NULL OR (profile_id=? AND checksum=? AND retry_after=?))`)
              .run(PARENT_CONFIRMED_READY, state.accountId, state.endpointId ?? '', id, inputHash, wait.profileId ?? null, wait.profileId ?? null, wait.checksum ?? null, wait.retryAfter);
          } else {
            db.prepare(`UPDATE vector_upload_queue SET retry_after=? WHERE account_id=? AND endpoint_id=? AND node_id=?
              AND profile_id=? AND input_hash=? AND attempts=0 AND retry_after>=0`)
              .run(PARENT_CONFIRMED_READY, state.accountId, state.endpointId ?? '', id, state.selection.id, inputHash);
          }
        }
      })();
    } catch { warnOnce(db); }
  };
}
