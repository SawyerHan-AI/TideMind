import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { setupTestDb, seedNode } from '../../helpers/test-db.js';

const appleDbMock = vi.hoisted(() => ({
  listNotes: vi.fn(),
  modified: vi.fn(),
  queue: vi.fn(),
}));

vi.mock('../../../src/integrations/apple-notes/database.js', () => ({
  openNoteStoreDb: vi.fn(() => ({ close: vi.fn() })),
  detectSchemaVersion: vi.fn(() => ({
    version: '15',
    accountFK: 'ZACCOUNT7',
    creationDateCol: 'ZCREATIONDATE3',
    modificationDateCol: 'ZMODIFICATIONDATE1',
    hasHashtags: true,
    hasSmartFolders: true,
  })),
  listFolders: vi.fn(() => []),
  buildFolderPathMap: vi.fn(() => new Map()),
  listNotes: appleDbMock.listNotes,
  listNotesModifiedSince: appleDbMock.modified,
  listAllNoteUuids: vi.fn(() => new Set()),
  parseAccountsFromPath: vi.fn((sourcePath: string) => ({ dbPath: sourcePath, accountZpks: undefined })),
  preloadNoteTags: vi.fn(() => new Map()),
  preloadNoteAttachmentTexts: vi.fn(() => new Map()),
}));

vi.mock('../../../src/integrations/apple-notes/protobuf.js', () => ({
  initProto: vi.fn(),
}));

vi.mock('../../../src/integrations/apple-notes/queue.js', () => ({
  processNoteQueue: appleDbMock.queue,
  getImportProgress: vi.fn(() => ({
    processedNotes: 0,
    skippedNotes: 0,
    failedNotes: 0,
  })),
  resetProgress: vi.fn(),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

import { startAppleNotesSource, stopAppleNotesSource, stopAppleNotesIntegration, triggerFullRescan } from '../../../src/integrations/apple-notes/index.js';
import { initProto } from '../../../src/integrations/apple-notes/protobuf.js';
import { getNode } from '../../../src/db/nodes.js';
import { ensureSyncSchema, getNoteState, setNoteState, hasCompletedFullScan } from '../../../src/integrations/apple-notes/sync-state.js';

let db: Database.Database;

beforeEach(() => {
  db = setupTestDb();
  ensureSyncSchema(db);
  appleDbMock.listNotes.mockReset().mockReturnValue([]);
  appleDbMock.modified.mockReset().mockReturnValue([]);
  appleDbMock.queue.mockReset().mockResolvedValue({ notesFailed: 0 });
  vi.mocked(initProto).mockReset();
});

afterEach(async () => {
  await stopAppleNotesIntegration();
  db.close();
});

describe('Apple Notes transient read failures', () => {
  it('does not stale-archive existing notes when NoteStore is locked', async () => {
    const node = seedNode(db, { source_tool: 'apple-notes', content: 'kept after locked NoteStore' });
    setNoteState(db, {
      note_uuid: 'note-locked',
      modification_date: 1,
      content_hash: 'hash',
      last_synced: '2026-04-28T00:00:00.000Z',
      node_ids: [node.id],
      source_id: 'src-apple',
    });
    appleDbMock.listNotes.mockImplementation(() => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });

    await triggerFullRescan(db, 'src-apple', '/tmp/NoteStore.sqlite');

    expect(getNoteState(db, 'note-locked', 'src-apple')).not.toBeNull();
    expect(getNode(db, node.id)?.archived).toBe(0);
  });
});

it.each(['wal', 'failure'])('正常轮询能恢复 WAL 或上轮失败的记录（%s）', async scenario => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-wal-'));
  const file = path.join(dir, 'store.sqlite');
  const writer = new Database(file);
  writer.pragma('journal_mode=WAL');
  writer.pragma('wal_autocheckpoint=0');
  writer.exec('CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES(1)');
  db.prepare("INSERT INTO note_sources(id,name,tool_type,path,created) VALUES('src-apple','fixture','apple-notes',?,'2026-01-01')").run(file);
  const changed = { uuid: 'unread', zpk: 1, modificationDate: 10 };
  appleDbMock.listNotes.mockReturnValue(scenario === 'failure' ? [changed] : []);
  appleDbMock.modified.mockReset().mockReturnValue(scenario === 'failure' ? [changed] : []);
  appleDbMock.queue.mockReset().mockResolvedValue({ notesFailed: 0 });
  if (scenario === 'failure') appleDbMock.queue.mockResolvedValueOnce({ notesFailed: 1 }).mockResolvedValueOnce({ notesFailed: 1 });
  vi.useFakeTimers();
  try {
    await startAppleNotesSource(db, 'src-apple', file, 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(appleDbMock.modified).toHaveBeenCalledTimes(1);
    if (scenario === 'wal') {
      const before = fs.statSync(file);
      const size = fs.statSync(file + '-wal').size;
      writer.exec('INSERT INTO fixture VALUES(2)');
      expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
      expect(fs.statSync(file + '-wal').size).toBeGreaterThan(size);
    } else {
      expect(appleDbMock.modified.mock.calls[0][2]).toBe(0);
      expect(db.prepare("SELECT last_synced FROM note_sources WHERE id='src-apple'").pluck().get()).toBeNull();
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(appleDbMock.modified).toHaveBeenCalledTimes(2);
    if (scenario === 'failure') expect(appleDbMock.modified.mock.calls[1][2]).toBe(0);
    expect(hasCompletedFullScan(db, 'src-apple')).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(appleDbMock.modified).toHaveBeenCalledTimes(2);
  } finally {
    await stopAppleNotesSource('src-apple');
    vi.useRealTimers();
    writer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Apple Notes source lifecycle', () => {
  let dir: string;
  let file: string;
  let release: () => void;
  let pending: Promise<void>;
  const id = 'source-lifecycle';
  const start = (interval = 1) => startAppleNotesSource(db, id, file, interval);
  const blockQueue = () => appleDbMock.queue.mockImplementationOnce(async () => {
    await pending;
    return { notesFailed: 0 };
  });

  beforeEach(() => {
    vi.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-lifetime-'));
    file = path.join(dir, 'store.sqlite');
    fs.writeFileSync(file, '');
    pending = new Promise<void>(resolve => { release = resolve; });
  });

  afterEach(async () => {
    release();
    await stopAppleNotesIntegration();
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(['proto', 'queue'])('stops and drains a source before timer registration (%s)', async stage => {
    if (stage === 'proto') vi.mocked(initProto).mockReturnValueOnce(pending);
    else blockQueue();
    const started = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(initProto).toHaveBeenCalledTimes(1);
    const stopped = vi.fn();
    const drain = Promise.resolve(stopAppleNotesIntegration()).then(stopped);
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).not.toHaveBeenCalled();
    if (stage === 'queue') expect(appleDbMock.queue.mock.calls[0][7]()).toBe(true);
    release();
    await Promise.all([started, drain]);
    expect(appleDbMock.queue).toHaveBeenCalledTimes(stage === 'proto' ? 0 : 1);
    expect(hasCompletedFullScan(db, id)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('deduplicates concurrent and repeated starts and releases the only timer synchronously', async () => {
    await Promise.all([start(), start()]);
    await start();
    expect(appleDbMock.listNotes).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    const drain = stopAppleNotesSource(id);
    expect(vi.getTimerCount()).toBe(0);
    await drain;
  });

  it('keeps the old poll cancelled while a replacement waits for it to drain', async () => {
    await start();
    appleDbMock.modified.mockReturnValue([{ uuid: 'u', zpk: 1, modificationDate: 42 }]);
    blockQueue();
    await vi.advanceTimersByTimeAsync(1000);
    const oldStopped = appleDbMock.queue.mock.calls[1][7];
    const rescan = triggerFullRescan(db, id, file);
    const stop = stopAppleNotesSource(id);
    const restarted = start(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(oldStopped()).toBe(true);
    expect(appleDbMock.listNotes).toHaveBeenCalledTimes(1);
    expect(hasCompletedFullScan(db, id)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    release();
    await Promise.all([rescan, stop, restarted]);
    expect(oldStopped()).toBe(true);
    expect(appleDbMock.listNotes).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(appleDbMock.modified.mock.calls[1][2]).toBe(0);
  });

  it('queues a manual rescan behind an active poll without resetting its progress early', async () => {
    await start();
    appleDbMock.modified.mockReturnValue([{ uuid: 'u', zpk: 1, modificationDate: 42 }]);
    blockQueue();
    await vi.advanceTimersByTimeAsync(1000);
    const rescan = triggerFullRescan(db, id, file);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasCompletedFullScan(db, id)).toBe(true);
    release();
    await rescan;
    expect(appleDbMock.listNotes).toHaveBeenCalledTimes(2);
    expect(hasCompletedFullScan(db, id)).toBe(true);
  });

  it('retires the old timer on a configuration change and retries failed setup', async () => {
    await start();
    vi.mocked(initProto).mockRejectedValueOnce(new Error('proto failed'));
    await expect(start(3)).rejects.toThrow('proto failed');
    expect(vi.getTimerCount()).toBe(0);
    await start(3);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2999);
    expect(appleDbMock.modified).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(appleDbMock.modified).toHaveBeenCalledTimes(1);
  });

  it('propagates a failed cleanup during shutdown instead of reporting success', async () => {
    appleDbMock.queue.mockImplementationOnce(async () => {
      await pending;
      throw new Error('failed compensation');
    });
    const started = start();
    await vi.advanceTimersByTimeAsync(0);
    const drain = stopAppleNotesIntegration();
    release();
    const [setup, stop] = await Promise.allSettled([started, drain]);
    expect(setup.status).toBe('rejected');
    expect(stop).toMatchObject({ status: 'rejected', reason: expect.any(AggregateError) });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a stale rescan for a previous path', async () => {
    await start();
    await expect(triggerFullRescan(db, id, file + '.old')).rejects.toThrow();
    expect(appleDbMock.listNotes).toHaveBeenCalledTimes(1);
    expect(hasCompletedFullScan(db, id)).toBe(true);
  });

  it('prepares a standalone rescan and cancels it on global shutdown', async () => {
    blockQueue();
    const rescan = triggerFullRescan(db, 'standalone', file);
    await vi.advanceTimersByTimeAsync(0);
    const drain = stopAppleNotesIntegration();
    release();
    await Promise.all([rescan, drain]);
    expect(initProto).toHaveBeenCalledOnce();
    expect(hasCompletedFullScan(db, 'standalone')).toBe(false);
  });
});
