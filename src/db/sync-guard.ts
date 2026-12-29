import type Database from 'better-sqlite3';

// The flag and all guarded writes belong to a single SQLite transaction.
// Other writers cannot see applying=1, even if the process exits mid-batch.
const applying = new WeakSet<Database.Database>();
const guards = new WeakMap<Database.Database, { present: Database.Statement; set?: Database.Statement }>();

export function withApplyGuard<T>(db: Database.Database, fn: () => T): T {
  if (applying.has(db)) return fn();
  return db.transaction(() => {
    let guard = guards.get(db);
    if (!guard) {
      guard = { present: db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_apply_guard' AND type='table'") };
      guards.set(db, guard);
    }
    if (!guard.present.get()) return fn(); // Pre-v30 databases have no dirty triggers.
    const set = guard.set ??= db.prepare('UPDATE sync_apply_guard SET applying = ? WHERE k = 0');
    if (!set.run(1).changes) throw new Error('Missing sync apply guard');
    applying.add(db);
    try {
      const result = fn();
      if (!set.run(0).changes) throw new Error('Missing sync apply guard');
      return result;
    } finally {
      applying.delete(db);
    }
  }).immediate();
}

/** A local recall can warm the current copy without publishing a new content revision. */
export function withRecallHeat(db: Database.Database, apply: (preserveUpdated: boolean) => void): void {
  db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM metadata WHERE key='cloud_last_synced_version'").get()) {
      apply(false);
      return;
    }
    withApplyGuard(db, () => apply(true));
  }).immediate();
}
