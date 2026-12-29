import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import protobuf from 'protobufjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setupTestDb } from '../../helpers/test-db.js';
import { digest } from '../../../src/tools/digest.js';
import { startAppleNotesSource, stopAppleNotesIntegration, triggerFullRescan } from '../../../src/integrations/apple-notes/index.js';
import { getNoteState, getAllNoteStates } from '../../../src/integrations/apple-notes/sync-state.js';
import { countNotes, detectSchemaVersion, preloadNoteTags } from '../../../src/integrations/apple-notes/database.js';
import { ATTACHMENT_UTIS } from '../../../src/integrations/apple-notes/types.js';

vi.mock('../../../src/tools/digest.js', () => ({
  digest: vi.fn(async (repo, input) => {
    const node = repo.nodes.createNode({ content: input.content, title: input.title, source_tool: input.source.tool });
    return { status: 'processed', created_nodes: [node] };
  }),
}));

// No system NoteStore or user data. Only the digest boundary is mocked.
const proto = protobuf.loadSync(path.resolve('data/proto/notestore.proto')).lookupType('NoteStoreProto');
let db: Database.Database;
let writer: Database.Database;
let dir: string;
let sourcePath: string;
const id = 'synthetic-source';
const start = () => startAppleNotesSource(db, id, sourcePath, 1);
const poll = () => vi.advanceTimersByTimeAsync(1000);
const state = (key: number) => getNoteState(db, 'note-' + key, id);
const current = () => db.prepare("SELECT content FROM nodes WHERE archived=0 AND is_superseded=0 ORDER BY content").pluck().all();

function save(key: number, revision: number, text: string, account = 7) {
  const data = proto.encode({ document: { version: 1, note: { noteText: text } } }).finish();
  writer.prepare('INSERT OR REPLACE INTO ZICNOTEDATA VALUES (?, ?)').run(key, data);
  writer.prepare(`INSERT OR REPLACE INTO ZICCLOUDSYNCINGOBJECT
    (Z_PK, ZIDENTIFIER, ZNOTEDATA, ZACCOUNT7, ZCREATIONDATE3, ZMODIFICATIONDATE1)
    VALUES (?, ?, ?, ?, 1, ?)`).run(key, 'note-' + key, key, account, revision);
}

beforeEach(() => {
  vi.mocked(digest).mockReset();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-apple-'));
  const file = path.join(dir, 'NoteStore.sqlite');
  sourcePath = file + '?accounts=7';
  db = setupTestDb();
  writer = new Database(file);
  writer.pragma('journal_mode=WAL');
  writer.pragma('wal_autocheckpoint=0');
  writer.exec(`
    CREATE TABLE ZICNOTEDATA (Z_PK INTEGER PRIMARY KEY, ZDATA BLOB);
    CREATE TABLE ZICCLOUDSYNCINGOBJECT (
      Z_PK INTEGER PRIMARY KEY, ZGENERATION, ZIDENTIFIER, ZNOTEDATA, ZACCOUNT7, ZCREATIONDATE3,
      ZMODIFICATIONDATE1, ZTITLE1, ZSNIPPET, ZFOLDER, ZISPASSWORDPROTECTED, ZMARKEDFORDELETION,
      ZCRYPTOTAG, ZTITLE2, ZPARENT, ZOWNER, ZSMARTFOLDERQUERYJSON, ZDISPLAYTEXT, ZNOTE, ZTYPEUTI1,
      ZTYPEUTI, ZOCRSUMMARY, ZADDITIONALINDEXABLETEXT
    );
  `);
  save(1, 100, 'Most recent note');
});

afterEach(async () => {
  await stopAppleNotesIntegration();
  vi.useRealTimers();
  writer.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('imports delayed, equal-time, and backdated changes from WAL, retrying the failed one', async () => {
  save(2, 20, 'Older version');
  await start();
  await poll();
  expect(current()).toEqual(['Most recent note', 'Older version']);
  save(2, 25, 'Older version edited');
  save(3, 100, 'Same timestamp');
  save(4, 10, 'Arrived late');
  save(5, 200, 'Different account', 8);
  vi.mocked(digest).mockRejectedValueOnce(new Error('temporary fixture error'));
  await poll();
  expect(state(4)).toBeNull();
  expect(state(2)?.modification_date).toBe(25);
  expect(state(3)?.modification_date).toBe(100);
  await poll();
  expect(current()).toEqual(['Arrived late', 'Most recent note', 'Older version edited', 'Same timestamp']);
});

it('preserves a temporarily unavailable body and still archives a confirmed deletion', async () => {
  await start();
  const previous = state(1);
  expect(previous).not.toBeNull();
  writer.exec('UPDATE ZICNOTEDATA SET ZDATA=NULL WHERE Z_PK=1');
  await poll();
  expect(state(1)).toEqual(previous);
  expect(current()).toEqual(['Most recent note']);
  await triggerFullRescan(db, id, sourcePath);
  expect(state(1)).toEqual(previous);
  save(1, 100, 'Most recent note');
  await poll();
  expect(state(1)).toEqual(previous);
  writer.exec('UPDATE ZICCLOUDSYNCINGOBJECT SET ZMARKEDFORDELETION=1 WHERE Z_PK=1');
  await poll();
  expect(state(1)).toBeNull();
  expect(current()).toEqual([]);
});

it('keeps account selection, password protection and tags aligned on older schemas', async () => {
  save(2, 20, 'Password protected');
  writer.exec('UPDATE ZICCLOUDSYNCINGOBJECT SET ZISPASSWORDPROTECTED=1 WHERE Z_PK=2');
  writer.prepare("INSERT INTO ZICCLOUDSYNCINGOBJECT (ZNOTE, ZDISPLAYTEXT, ZTYPEUTI1) VALUES (1, '#sample', ?)").run(ATTACHMENT_UTIS.HASHTAG);
  await start();
  expect(current()).toEqual(['Most recent note']);
  expect(countNotes(writer, detectSchemaVersion(writer), [7])).toBe(1);
  expect(preloadNoteTags(writer, [1]).get(1)?.[0].displayText).toBe('#sample');
});

it('scopes legacy rescans to their own sync rows', async () => {
  await start();
  const previous = state(1);
  expect(previous).not.toBeNull();
  save(2, 10, 'Default account', 8);
  await triggerFullRescan(db, undefined, sourcePath.replace('=7', '=8'));
  expect(state(1)).toEqual(previous);
  expect([...getAllNoteStates(db, '').keys()]).toEqual(['note-2']);
  expect(current()).toEqual(['Default account', 'Most recent note']);
});

it('can recover changed text with its original modification time on a manual rescan', async () => {
  await start();
  save(1, 100, 'Restored from another device');
  await triggerFullRescan(db, id, sourcePath);
  expect(current()).toEqual(['Restored from another device']);
});


it('updates shortened notes and retires a cleared body without importing unrelated short notes', async () => {
  save(2, 80, 'new');
  await start();
  expect(state(2)).toBeNull();
  save(1, 101, '短记');
  await poll();
  expect(current()).toEqual(['短记']);
  expect(state(1)?.modification_date).toBe(101);
  save(1, 102, '');
  await poll();
  expect(current()).toEqual([]);
  expect(state(1)).toMatchObject({ modification_date: 102, node_ids: [] });
  save(1, 103, 'Complete text edited after clearance');
  await poll();
  expect(current()).toEqual(['Complete text edited after clearance']);
});

it('does not acknowledge a malformed body as the new revision', async () => {
  await start();
  const previous = state(1);
  save(1, 102, 'Replacement note after a partial write');
  writer.prepare('UPDATE ZICNOTEDATA SET ZDATA=? WHERE Z_PK=1').run(Buffer.from([0x1f, 0x8b, 0x00]));
  await poll();
  expect(state(1)).toEqual(previous);
  save(1, 102, 'Replacement note after a partial write');
  await poll();
  expect(current()).toEqual(['Replacement note after a partial write']);
});
