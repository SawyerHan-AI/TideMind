import type Database from 'better-sqlite3';
import { readVectorRuntime, vectorSnapshotRevision } from './vector-cache-store.js';
import { nodeEmbeddingInput, nodeEmbeddingInputHash, segmentForEmbedding } from '../embedding/input-contract.js';

export interface VectorReadiness {
  mode: 'ready' | 'waiting_sync' | 'waiting_generation' | 'error' | 'initializing';
  eligible: number;
  ready: number;
  missing: number;
  failed: number;
  queued: number;
  uploadFailed: number;
}

const coverageCache = new WeakMap<Database.Database, { revision: string; value: VectorReadiness }>();

// Scan vec0 once for IDs only. Group on the existing (node_id, segment_index)
// index, without a virtual-table join or copying each mapping into JavaScript.
function projectionCounts(db: Database.Database): Map<string, number> {
  const physical = new Set(db.prepare('SELECT id FROM nodes_vec').pluck().all() as string[]);
  // Unique nonnegative integer indices with max = count - 1 cover exactly
  // 0..count-1. Count malformed rows too so extras invalidate the whole node.
  const mappings = db.prepare(`
    SELECT node_id, COUNT(*) FROM node_segments GROUP BY node_id
    HAVING MAX(segment_index)=COUNT(*)-1
      AND COUNT(*) FILTER (WHERE typeof(segment_index)='integer' AND segment_index>=0
        AND segment_id=node_id || '#' || segment_index)=COUNT(*)
  `).raw().all() as Array<[string, number]>;
  const counts = new Map<string, number>();
  for (const [id, count] of mappings) {
    let i = 0;
    while (i < count && physical.has(`${id}#${i}`)) i++;
    if (i === count) counts.set(id, count);
  }
  return counts;
}

/** Read-only coverage of the current model space. Never opens or migrates a DB. */
export function getVectorReadiness(db: Database.Database): VectorReadiness {
  const result: VectorReadiness = {mode:'initializing',eligible:0,ready:0,missing:0,failed:0,queued:0,uploadFailed:0};
  if (!db.open) return result;
  try {
    // data_version covers commits from other connections. total_changes covers
    // this connection, including trigger writes. DDL can replace a projection
    // without changing either counter. Never reuse or publish a caller's
    // uncommitted snapshot (a later rollback need not change total_changes).
    const nested = db.inTransaction;
    let revision: string | undefined;
    const value = db.transaction(() => {
      if (!nested) {
        revision = vectorSnapshotRevision(db);
        const previous = coverageCache.get(db);
        if (previous?.revision === revision) return previous.value;
      }
      const runtime = readVectorRuntime(db);
      const error = db.prepare("SELECT value FROM metadata WHERE key='vector.runtime_error'").get();
      if (error || !runtime) {
        const nodes = db.prepare(`
          SELECT content, title FROM nodes NOT INDEXED
          WHERE archived=0 AND is_superseded=0 AND heat>0.01
        `).raw().iterate() as Iterable<[string, string | null]>;
        for (const [content, title] of nodes) if (content.trim() || title?.trim()) result.eligible++;
        result.missing = result.eligible;
        if (error) result.mode = 'error';
        return result;
      }

      // Check stamps at their indexed keys. Never copy the whole metadata table,
      // bundle JSON or vector bytes into JS.
      const profile = runtime.selection.id;
      const account = runtime.syncEnabled && runtime.selection.shareable && runtime.accountId ? runtime.accountId : null;
      const inputs = db.prepare(`
        SELECT n.id, n.content, n.title,
          CASE WHEN p.value=b.profile_id AND h.value=b.input_hash AND c.value=b.checksum
            THEN b.input_hash END AS projected, q.input_hash, q.attempts
        FROM nodes n NOT INDEXED
        LEFT JOIN vector_bundles b ON b.node_id=n.id AND b.profile_id=?
        LEFT JOIN metadata p ON p.key='vector.profile:' || b.node_id
        LEFT JOIN metadata h ON h.key='vector.input:' || b.node_id
        LEFT JOIN metadata c ON c.key='vector.projection_checksum:' || b.node_id
        LEFT JOIN vector_upload_queue q ON q.account_id=? AND q.endpoint_id=?
          AND q.node_id=n.id AND q.profile_id=?
        WHERE n.archived=0 AND n.is_superseded=0 AND n.heat>0.01
      `).raw().all(profile, account, runtime.endpointId ?? '', profile) as Array<
        [string, string, string | null, string | null, string | null, number | null]
      >;
      const eligible = inputs.filter(([, content, title]) => content.trim() || title?.trim());
      result.eligible = eligible.length;
      const retries = new Map(db.prepare("SELECT key, value FROM metadata WHERE key GLOB 'vector.generate_retry:*'")
        .raw().all() as Array<[string, string]>);
      const parts = projectionCounts(db);
      for (const [id, content, title, projected, queued, attempts] of eligible) {
        const count = projected ? parts.get(id) ?? 0 : 0;
        if (count <= 0 && !queued && !retries.size) continue;
        const hash = nodeEmbeddingInputHash(content, title);
        if (queued === hash) {
          result.queued++;
          if ((attempts ?? 0) > 0) result.uploadFailed++;
        }
        if (count > 0 && projected === hash
          && count === segmentForEmbedding(nodeEmbeddingInput(content, title)).length) {
          result.ready++;
          continue;
        }
        if (!retries.size) continue;
        const retry = retries.get(`vector.generate_retry:${JSON.stringify([
          runtime.endpointId ?? null, runtime.accountId, profile, id,
        ])}`);
        if (retry) {
          try { if (JSON.parse(retry).inputHash === hash) result.failed++; }
          catch { /* Advisory state only. */ }
        }
      }
      result.missing = result.eligible - result.ready;
      const waitingForSync = runtime.selection.shareable
        && (runtime.awaitingDesktopAuth || (runtime.syncEnabled && !runtime.backgroundBuilder));
      if (result.failed || result.uploadFailed) result.mode = 'error';
      else if (result.missing) result.mode = waitingForSync ? 'waiting_sync' : 'waiting_generation';
      else result.mode = result.queued ? 'waiting_sync' : 'ready';
      return result;
    })();
    if (revision && value.mode !== 'initializing') coverageCache.set(db, { revision, value });
    return { ...value };
  } catch {
    return { ...result, mode: 'initializing', ready: 0, missing: result.eligible };
  }
}
