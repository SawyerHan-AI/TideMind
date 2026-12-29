import type Database from 'better-sqlite3';
import type { BrainNode } from '../types.js';

const timestamp = '(CASE WHEN last_reconsolidated > created THEN last_reconsolidated ELSE created END)';
const visible = 'archived = 0 AND is_superseded = 0 AND is_meta = 0';

// Keep the timestamp predicate in the partial index. Only this lookup should
// use it: changing a different query's scan order may change ties at LIMIT.
// Heat changes frequently and must not rewrite the index on every recall.
export const RECENT_ACTIVITY_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_nodes_recent_activity ON nodes(${timestamp} DESC)
  WHERE ${visible} AND ${timestamp} IS NOT NULL;
`;

type RecentRow = Pick<BrainNode, 'id' | 'title' | 'content' | 'type'> & { latest_activity: string };

export function listRecentlyActive(db: Database.Database, cutoff: string, limit: number): RecentRow[] {
  // On standard databases the former plan broke time ties by heat then rowid.
  // Legacy databases and ANALYZE can use other tie orders, so retain their plan.
  const indexed = db.prepare(`
    SELECT 1 FROM sqlite_schema WHERE name = 'idx_nodes_recent_activity'
      AND EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'idx_nodes_active_heat')
      AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1')
  `).get();
  const timeFilter = indexed
    ? `${timestamp} IS NOT NULL AND ${timestamp} > @cutoff`
    : '(created > @cutoff OR last_reconsolidated > @cutoff)';
  const order = indexed ? 'latest_activity DESC, activity_heat DESC, node_rowid' : 'latest_activity DESC';
  return db.prepare(`
    WITH recent AS (
      SELECT rowid AS node_rowid, heat AS activity_heat, ${timestamp} AS latest_activity
      FROM nodes ${indexed ? 'INDEXED BY idx_nodes_recent_activity' : ''}
      WHERE ${visible} AND heat > 0.01 AND ${timeFilter}
      ORDER BY ${order} LIMIT @limit
    )
    SELECT n.id, n.title, n.content, n.type, recent.latest_activity
    FROM recent JOIN nodes n ON n.rowid = recent.node_rowid
    ORDER BY ${order}
  `).all({ cutoff, limit }) as RecentRow[];
}
