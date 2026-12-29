import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sqliteVec from 'sqlite-vec';
import { activateVectorRuntime, commitVectorBundle, localEmbeddingInstanceId, readVectorRuntime } from '../../src/db/vector-cache-store.js';
import { closeDb, getDb, initVec, isReembedNeeded, isVecLoaded } from '../../src/db/connection.js';
import { createVectorBundle } from '../../src/embedding/bundle-contract.js';
import { selectEmbeddingProfile } from '../../src/embedding/profile.js';
import { getConfig } from '../../src/config.js';
import { generateNodeVectorBundle } from '../../src/embedding/generate-node.js';
import { getEmbedding } from '../../src/llm/embedding.js';
import * as worker from '../../src/metabolism/worker-runtime-context.js';

const sync = vi.hoisted(() => ({ enabled: false }));
vi.mock('../../src/llm/embedding.js', () => ({
  getEmbedding: vi.fn(async () => new Float32Array([1, 0, 0, 0])),
  getEmbeddingCredentialSignal: () => 'fixture',
  clearEmbeddingTokenCache: () => {},
}));
vi.mock('better-sqlite3', async importOriginal => {
  const { default: Database } = await importOriginal<{ default: typeof import('better-sqlite3') }>();
  return { default: function MemoryDatabase() { return new Database(':memory:'); } };
});
vi.mock('../../src/db/pre-migration.js', () => ({ migrateExistingDatabaseIfNeeded() {} }));
vi.mock('../../src/config.js', () => ({
  getDataDir: () => '/synthetic',
  getLoadedConfigSourcePath: () => null,
  getConfig: () => ({
    embedding: { provider: 'gemini', dimensions: 4 },
    cloud: { sync_enabled: sync.enabled, server_url: 'https://synthetic.invalid' }, metabolism: { background_enabled: true },
  }),
}));

function seedOldProjection(dimensions = 3) {
  const db = getDb();
  db.loadExtension(sqliteVec.getLoadablePath());
  const oldConfig = getConfig();
  oldConfig.embedding.dimensions = dimensions;
  const state = activateVectorRuntime(db, {
    selection: selectEmbeddingProfile(oldConfig, localEmbeddingInstanceId(db)),
    accountId: null, syncEnabled: false, backgroundBuilder: true,
  });
  const node = { id: 'example', content: 'synthetic' };
  db.exec("INSERT INTO nodes(id,type,content,created,updated) VALUES ('example','fact','synthetic',datetime('now'),datetime('now'))");
  const vector = new Float32Array(dimensions);
  vector[0] = 1;
  commitVectorBundle(db, createVectorBundle(node, state.selection.profile, [vector]), state, false);
  return { db, state, vector };
}

afterEach(() => { sync.enabled = false; vi.restoreAllMocks(); closeDb(); });

describe('sqlite-vec projection ownership during initialization', () => {
  it('rolls back a failed dimension switch and permits a clean retry', async () => {
    const { db, state, vector } = seedOldProjection();
    db.exec("CREATE TRIGGER fail_runtime BEFORE INSERT ON metadata WHEN NEW.key='vector.runtime.v1' BEGIN SELECT RAISE(ABORT,'fixture abort'); END");
    expect(await initVec()).toBe('unavailable');
    expect(isVecLoaded()).toBe(false);
    expect(readVectorRuntime(db)).toEqual(state);
    expect(db.prepare('SELECT embedding FROM nodes_vec').pluck().get()).toEqual(Buffer.from(vector.buffer));
    expect(db.prepare("SELECT value FROM metadata WHERE key='vector_dimensions'").pluck().get()).toBe('3');
    expect(db.prepare('SELECT count(*) FROM vector_legacy_archive').pluck().get()).toBe(0);
    expect(isReembedNeeded()).toBe(false);
    db.exec('DROP TRIGGER fail_runtime');
    expect(await initVec()).toBe('ready');
    expect(readVectorRuntime(db)?.selection.profile.dimensions).toBe(4);
    expect(db.prepare('SELECT embedding FROM vector_legacy_archive').pluck().get()).toEqual(Buffer.from(vector.buffer));
    expect(db.prepare('SELECT count(*) FROM nodes_vec').pluck().get()).toBe(0);
    expect(isReembedNeeded()).toBe(true);
  });

  it('waits for the desktop cache when sync is enabled over a previously offline profile', async () => {
    const { db } = seedOldProjection(4);
    db.exec("UPDATE nodes SET content='changed while offline'");
    sync.enabled = true;
    expect(await initVec()).toBe('ready');
    expect(await generateNodeVectorBundle(db, 'example', getConfig())).toBe(0);
    expect(getEmbedding).not.toHaveBeenCalled();
    expect(readVectorRuntime(db)?.awaitingDesktopAuth).toBe(true);
  });

  it('accepts an already initialized compatible Worker projection without writing', async () => {
    const { db, state } = seedOldProjection(4);
    db.exec("INSERT INTO metadata(key,value) VALUES ('metabolism_worker_runtime_revision','7')");
    vi.spyOn(worker, 'getMetabolismWorkerRuntimeContext').mockReturnValue({ runtimeRevision: 7 } as never);
    const changes = db.prepare('SELECT total_changes()').pluck();
    const before = changes.get();
    expect(await initVec()).toBe('ready');
    expect(changes.get()).toBe(before);
    expect(readVectorRuntime(db)).toEqual(state);
  });

  it('does not replace a desktop projection from an incompatible Worker snapshot', async () => {
    const { db, state, vector } = seedOldProjection();
    db.exec("INSERT INTO metadata(key,value) VALUES ('metabolism_worker_runtime_revision','7')");
    vi.spyOn(worker, 'getMetabolismWorkerRuntimeContext').mockReturnValue({ runtimeRevision: 7 } as never);
    expect(await initVec()).toBe('unavailable');
    expect(isVecLoaded()).toBe(false);
    expect(readVectorRuntime(db)).toEqual(state);
    expect(db.prepare('SELECT embedding FROM nodes_vec').pluck().get()).toEqual(Buffer.from(vector.buffer));
    expect(db.prepare('SELECT count(*) FROM vector_legacy_archive').pluck().get()).toBe(0);
  });
});
