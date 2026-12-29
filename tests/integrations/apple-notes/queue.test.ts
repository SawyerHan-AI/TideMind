import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { setupTestDb, seedLink, seedNode } from '../../helpers/test-db.js';

const appleState = vi.hoisted(() => ({ text: '', digestCreatesNode: true }));

vi.mock('../../../src/tools/digest.js', () => ({
  digest: vi.fn(async (repo, input, context) => {
    if (!appleState.digestCreatesNode) {
      return { status: 'rejected', reject_reason: 'mock digest failure' };
    }
    const node = repo.nodes.createNode({
      content: input.content,
      title: input.title,
      source_tool: input.source?.tool,
      is_tag: context?.isTag ? 1 : 0,
      created: input.created,
    });
    return { status: 'processed', created_nodes: [node] };
  }),
}));

vi.mock('../../../src/integrations/apple-notes/protobuf.js', () => ({
  decodeNoteData: vi.fn(() => ({ noteText: appleState.text, attributeRuns: [] })),
  buildCleanText: vi.fn(() => appleState.text),
  buildCleanTextWithMap: vi.fn(() => ({
    cleanText: appleState.text,
    // 恒等映射：mock 文本不做变换，offset 原样透传
    offsetMap: new Int32Array(appleState.text.length + 1).map((_v, i) => i),
  })),
  extractHeadingPositions: vi.fn(() => []),
  mapHeadingOffsets: vi.fn((headings: Array<{ offset: number; styleType: number }>) => headings),
}));

vi.mock('../../../src/strategy/loader.js', () => ({
  getParam: (_s: string, _p: string, fallback: number) => fallback,
  getPrompt: () => '',
  loadStrategies: () => {},
  getStrategy: () => null,
}));

vi.mock('../../../src/config.js', () => ({
  getConfig: () => ({
    general: { data_dir: '/tmp/test-eb', user_name: 'tester' },
    search: { alpha: 0.4, beta: 0.3, gamma: 0.2, delta: 0.1 },
  }),
}));

import { processNoteQueue, resetProgress, getImportProgress } from '../../../src/integrations/apple-notes/queue.js';
import { computeContentHash, ensureSyncSchema, getNoteState } from '../../../src/integrations/apple-notes/sync-state.js';
import { digest } from '../../../src/tools/digest.js';
import * as version from '../../../src/integrations/shared/version.js';
import { getNode } from '../../../src/db/nodes.js';
import { getLinksFrom } from '../../../src/db/links.js';
import type { AppleNote } from '../../../src/integrations/apple-notes/types.js';

let db: Database.Database;

function paragraph(label: string): string {
  return `${label}: ${Array(130).fill('architecture stabilization paragraph content').join(' ')}.`;
}

function makeText(count: number): string {
  return Array.from({ length: count }, (_, index) => paragraph(`Section ${index + 1}`)).join('\n\n');
}

function makeNote(modificationDate: number): AppleNote {
  return {
    zpk: 1,
    uuid: 'note-1',
    title: 'Segmented Apple Note',
    snippet: null,
    folderZpk: null,
    accountZpk: null,
    creationDate: 0,
    modificationDate,
    isPasswordProtected: false,
    markedForDeletion: false,
    zdata: Buffer.from('mock-note-data'),
  };
}

beforeEach(() => {
  db = setupTestDb();
  ensureSyncSchema(db);
  resetProgress('src-apple');
  appleState.text = '';
  appleState.digestCreatesNode = true;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  db.close();
});

describe('Apple Notes queue segment reduction', () => {
  it('supersedes removed segments and migrates links to the remaining tail segment', async () => {
    appleState.text = makeText(7);
    await processNoteQueue(db, [makeNote(1)], new Map(), new Map(), new Map(), 'src-apple', {
      batchSize: 1,
      concurrency: 1,
      delayBetweenBatches: 0,
    });

    const firstState = getNoteState(db, 'note-1', 'src-apple');
    expect(firstState).not.toBeNull();
    expect(firstState!.node_ids.length).toBeGreaterThan(2);

    const removedNodeId = firstState!.node_ids[firstState!.node_ids.length - 1];
    const target = seedNode(db, { content: 'external target linked from removed apple note segment' });
    seedLink(db, removedNodeId, target.id, { strength: 0.84 });

    appleState.text = makeText(5);
    await processNoteQueue(db, [makeNote(2)], new Map(), new Map(), new Map(), 'src-apple', {
      batchSize: 1,
      concurrency: 1,
      delayBetweenBatches: 0,
    });

    const secondState = getNoteState(db, 'note-1', 'src-apple');
    expect(secondState).not.toBeNull();
    expect(secondState!.node_ids.length).toBeGreaterThan(0);
    expect(secondState!.node_ids.length).toBeLessThan(firstState!.node_ids.length);

    const removedNode = getNode(db, removedNodeId);
    expect(removedNode?.is_superseded).toBe(1);

    const targetNewNodeId = secondState!.node_ids[secondState!.node_ids.length - 1];
    const migratedLinks = getLinksFrom(db, targetNewNodeId);
    const migratedLink = migratedLinks.find(link => link.to_id === target.id);
    expect(migratedLink).toBeDefined();
    expect(migratedLink!.strength).toBeCloseTo(0.84);
  });

  it('keeps old nodes and sync state when every digest segment fails', async () => {
    appleState.text = makeText(3);
    await processNoteQueue(db, [makeNote(1)], new Map(), new Map(), new Map(), 'src-apple', {
      batchSize: 1,
      concurrency: 1,
      delayBetweenBatches: 0,
    });

    const firstState = getNoteState(db, 'note-1', 'src-apple');
    expect(firstState).not.toBeNull();
    const oldNodeIds = firstState!.node_ids;
    const oldNodeId = oldNodeIds[0];
    const target = seedNode(db, { content: 'external target linked before digest failure' });
    seedLink(db, oldNodeId, target.id, { strength: 0.82 });

    appleState.text = makeText(2);
    appleState.digestCreatesNode = false;
    await processNoteQueue(db, [makeNote(2)], new Map(), new Map(), new Map(), 'src-apple', {
      batchSize: 1,
      concurrency: 1,
      delayBetweenBatches: 0,
    });

    const secondState = getNoteState(db, 'note-1', 'src-apple');
    expect(secondState?.node_ids).toEqual(oldNodeIds);
    expect(getNode(db, oldNodeId)?.is_superseded).toBe(0);
    expect(getLinksFrom(db, oldNodeId).some(link => link.to_id === target.id)).toBe(true);
  });
});

it.each(['rejected', 'exception', 'checkpoint'])('Apple Notes 整篇失败可恢复且不会重复 (%s)', async failure => {
  const sync = (date: number) => processNoteQueue(db, [makeNote(date)], new Map(), new Map(), new Map(), 'src-apple', { delayBetweenBatches: 0 });
  const current = () => db.prepare("SELECT id FROM nodes WHERE source_tool='apple-notes' AND is_superseded=0 AND archived=0").pluck().all();
  appleState.text = makeText(7);
  await sync(1);
  const old = getNoteState(db, 'note-1', 'src-apple')!;
  expect(old.node_ids.length).toBeGreaterThan(1);
  if (failure === 'checkpoint') {
    db.exec("CREATE TRIGGER fail_sync BEFORE INSERT ON apple_notes_sync BEGIN SELECT RAISE(ABORT,'fixture'); END");
  } else {
    const mock = vi.mocked(digest);
    mock.mockImplementationOnce(mock.getMockImplementation()!);
    if (failure === 'exception') mock.mockRejectedValueOnce(new Error('fixture'));
    else mock.mockResolvedValueOnce({ status: 'rejected', reject_reason: 'fixture', trace_id: 'fixture' });
  }
  appleState.text = makeText(7).replaceAll('architecture', 'updated');
  const failed = await sync(2);
  expect(failed.notesFailed).toBe(1);
  expect(failed.nodeIdsCreated).toEqual([]);
  expect(getNoteState(db, 'note-1', 'src-apple')).toEqual(old);
  expect(current()).toEqual(old.node_ids);
  db.exec('DROP TRIGGER IF EXISTS fail_sync');
  const retry = await sync(2);
  expect(retry.notesProcessed).toBe(1);
  expect(current()).toEqual(getNoteState(db, 'note-1', 'src-apple')!.node_ids);
});

it('reports the last interrupted group as idle and retires the uncommitted segment', async () => {
  appleState.text = 'A first and only note with enough content to save';
  const mock = vi.mocked(digest);
  const save = mock.getMockImplementation()!;
  let stopped = false;
  mock.mockImplementationOnce(async (...args) => {
    const result = await save(...args);
    stopped = true;
    return result;
  });

  const result = await processNoteQueue(db, [makeNote(1)], new Map(), new Map(), new Map(), 'src-apple', {}, () => stopped);
  expect(result.nodeIdsCreated).toEqual([]);
  expect(getNoteState(db, 'note-1', 'src-apple')).toBeNull();
  expect(db.prepare('SELECT COUNT(*) FROM nodes WHERE is_superseded=0 AND archived=0').pluck().get()).toBe(0);
  expect(getImportProgress('src-apple').phase).toBe('idle');
});

it('waits for siblings before surfacing a failed compensation', async () => {
  appleState.text = 'Fixture with a failing compensation and a sibling still saving';
  const mock = vi.mocked(digest);
  const save = mock.getMockImplementation()!;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  mock.mockImplementationOnce(async (...args) => {
    await pending;
    return save(...args);
  }).mockRejectedValueOnce(new Error('fixture'));
  vi.spyOn(version, 'discardSourceSegments').mockImplementationOnce(() => { throw new Error('cleanup failed'); });
  const notes = [makeNote(1), { ...makeNote(1), zpk: 2, uuid: 'note-2' }];
  const rejected = vi.fn();
  const work = processNoteQueue(db, notes, new Map(), new Map(), new Map(), 'src-apple').catch(rejected);
  await new Promise<void>(resolve => setImmediate(resolve));
  const premature = rejected.mock.calls.length;
  release();
  await work;
  expect(premature).toBe(0);
  expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ message: 'cleanup failed' }));
  expect(getImportProgress('src-apple').phase).toBe('idle');
  expect(getNoteState(db, 'note-1', 'src-apple')).not.toBeNull();
});

it('yields on unchanged batches without delaying each by a second, preserving digest pacing', async () => {
  appleState.text = 'An ordinary synthetic note with enough content for one segment';
  const notes = Array.from({ length: 1000 }, (_, i) => ({ ...makeNote(1), zpk: i + 1, uuid: 'n-' + i }));
  const insert = db.prepare(`INSERT INTO apple_notes_sync
    (note_uuid, source_id, modification_date, content_hash, last_synced, node_ids)
    VALUES (?, 'src-apple', 1, ?, '2026-01-01', '[]')`);
  const hash = computeContentHash(appleState.text);
  for (const note of notes) insert.run(note.uuid, hash);
  vi.useFakeTimers();
  const before = Date.now();
  let progress = 0;
  const unchanged = processNoteQueue(db, notes, new Map(), new Map(), new Map(), 'src-apple', {
    onProgress: delta => { progress += delta; },
  });
  await vi.runAllTimersAsync();
  expect((await unchanged).notesSkipped).toBe(1000);
  expect(progress).toBe(1000);
  expect(Date.now() - before).toBeLessThan(1000);

  db.exec('DELETE FROM apple_notes_sync');
  const next = Date.now();
  const changed = processNoteQueue(db, notes.slice(0, 11), new Map(), new Map(), new Map(), 'src-apple');
  await vi.runAllTimersAsync();
  expect((await changed).notesProcessed).toBe(11);
  expect(Date.now() - next).toBe(1000);
});

it('does not leak a child tag through its existing parent when a checkpoint fails', async () => {
  appleState.text = 'A fixture note in a new folder under a shared one';
  const shared = seedNode(db, { content: 'Shared' });
  db.prepare('UPDATE nodes SET is_tag=1 WHERE id=?').run(shared.id);
  db.exec("CREATE TRIGGER fail_folder BEFORE INSERT ON apple_notes_sync BEGIN SELECT RAISE(ABORT,'fixture'); END");
  const note = { ...makeNote(1), folderZpk: 7 };
  const sync = () => processNoteQueue(db, [note], new Map([[7, 'Shared/Child']]), new Map(), new Map(), 'src-apple');
  const activeTags = () => db.prepare('SELECT content FROM nodes WHERE is_tag=1 AND is_superseded=0 AND archived=0 ORDER BY content').pluck().all();
  expect((await sync()).notesFailed).toBe(1);
  expect(activeTags()).toEqual(['Shared']);
  expect(db.prepare('SELECT COUNT(*) FROM links WHERE deleted=0').pluck().get()).toBe(0);
  db.exec('DROP TRIGGER fail_folder');
  expect((await sync()).notesProcessed).toBe(1);
  expect(activeTags()).toEqual(['Child', 'Shared']);
  expect(db.prepare('SELECT COUNT(*) FROM links WHERE deleted=0').pluck().get()).toBe(2);
});
