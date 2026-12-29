import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { setupTestDb } from '../../helpers/test-db.js';
import type { InitSessionContext } from '../../../src/integrations/shared/init-session.js';

const queueControl = vi.hoisted(() => ({
  abort: undefined as undefined | (() => void),
  shouldStopBeforeAbort: null as boolean | null,
  shouldStopAfterAbort: null as boolean | null,
}));

vi.mock('../../../src/config.js', () => ({
  reloadConfig: vi.fn(),
  isLlmConfigured: vi.fn(() => false),
  getConfig: vi.fn(() => ({
    llm: { light_model: 'test', standard_model: 'test', heavy_model: 'test' },
  })),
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
  listNotes: vi.fn(() => [{
    zpk: 1,
    uuid: 'note-1',
    title: 'Abort Note',
    snippet: null,
    folderZpk: null,
    accountZpk: null,
    creationDate: 0,
    modificationDate: 1,
    isPasswordProtected: false,
    markedForDeletion: false,
    zdata: Buffer.from('note'),
  }]),
  countNotes: vi.fn(() => 1),
  parseAccountsFromPath: vi.fn((sourcePath: string) => ({ dbPath: sourcePath, accountZpks: undefined })),
  preloadNoteTags: vi.fn(() => new Map()),
  preloadNoteAttachmentTexts: vi.fn(() => new Map()),
}));

vi.mock('../../../src/integrations/apple-notes/protobuf.js', () => ({
  initProto: vi.fn(),
}));

vi.mock('../../../src/integrations/apple-notes/queue.js', () => ({
  processNoteQueue: vi.fn(async (...args: unknown[]) => {
    const shouldStop = args[7] as (() => boolean) | undefined;
    queueControl.shouldStopBeforeAbort = shouldStop?.() ?? null;
    queueControl.abort?.();
    queueControl.shouldStopAfterAbort = shouldStop?.() ?? null;
    return {
      nodeIdsCreated: [],
      linksCreated: 0,
      notesProcessed: 0,
      notesSkipped: 0,
      notesFailed: 0,
    };
  }),
}));

vi.mock('../../../src/metabolism/annotate.js', () => ({ runAnnotation: vi.fn() }));
vi.mock('../../../src/metabolism/link-evaluate.js', () => ({ runLinkEvaluate: vi.fn() }));
vi.mock('../../../src/metabolism/divergent.js', () => ({
  runKeystoneIdentification: vi.fn(),
  runCrystalEmergence: vi.fn(),
}));
vi.mock('../../../src/metabolism/temporal-crystal.js', () => ({ runTemporalCrystal: vi.fn() }));
vi.mock('../../../src/db/log.js', () => ({ logTimelineEvent: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

import { isLlmConfigured } from '../../../src/config.js';
import { logTimelineEvent } from '../../../src/db/log.js';
import { openNoteStoreDb } from '../../../src/integrations/apple-notes/database.js';
import { hasCompletedFullScan } from '../../../src/integrations/apple-notes/sync-state.js';
import { processNoteQueue } from '../../../src/integrations/apple-notes/queue.js';
import { runAnnotation } from '../../../src/metabolism/annotate.js';
import { runLinkEvaluate } from '../../../src/metabolism/link-evaluate.js';
import { runKeystoneIdentification, runCrystalEmergence } from '../../../src/metabolism/divergent.js';
import { runTemporalCrystal } from '../../../src/metabolism/temporal-crystal.js';
import { runInitialization } from '../../../src/integrations/apple-notes/initialization.js';

let db: Database.Database;
let tmpDir: string;
let noteStorePath: string;

function makeFakeCtx(sourceId: string): { ctx: InitSessionContext; controller: AbortController } {
  const controller = new AbortController();
  const ctx: InitSessionContext = {
    sourceId,
    signal: controller.signal,
    reportPhase: () => {},
    advance: () => {},
    setProgress: () => {},
    heartbeat: () => {},
  };
  return { ctx, controller };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isLlmConfigured).mockReturnValue(false);
  db = setupTestDb();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-apple-init-abort-'));
  noteStorePath = path.join(tmpDir, 'NoteStore.sqlite');
  fs.writeFileSync(noteStorePath, '');
  queueControl.abort = undefined;
  queueControl.shouldStopBeforeAbort = null;
  queueControl.shouldStopAfterAbort = null;
});

afterEach(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Apple Notes initialization abort', () => {
  it('passes the abort predicate into the ingest queue', async () => {
    const { ctx, controller } = makeFakeCtx('src-apple');
    queueControl.abort = () => controller.abort(new Error('初始化已中断'));

    await expect(runInitialization(db, ctx, noteStorePath)).rejects.toThrow(/初始化已中断/);

    expect(queueControl.shouldStopBeforeAbort).toBe(false);
    expect(queueControl.shouldStopAfterAbort).toBe(true);
  });
});

it('rejects an aborted session before opening the source', async () => {
  const { ctx, controller } = makeFakeCtx('src-apple');
  controller.abort(new Error('cancelled'));
  await expect(runInitialization(db, ctx, noteStorePath)).rejects.toThrow('cancelled');
  expect(openNoteStoreDb).not.toHaveBeenCalled();
});

it('leaves a partially failed import resumable, without running later phases', async () => {
  const { ctx } = makeFakeCtx('src-apple');
  vi.mocked(processNoteQueue).mockResolvedValueOnce({
    nodeIdsCreated: [], linksCreated: 0, notesProcessed: 0, notesSkipped: 0, notesFailed: 1,
  });
  await expect(runInitialization(db, ctx, noteStorePath)).rejects.toThrow(/1/);
  expect(runKeystoneIdentification).not.toHaveBeenCalled();
  expect(logTimelineEvent).not.toHaveBeenCalled();
  expect(hasCompletedFullScan(db, ctx.sourceId)).toBe(false);
});

it.each(['annotation', 'evaluation', 'crystal', 'temporal'])('stops after an abort during the final %s call', async stage => {
  const { ctx, controller } = makeFakeCtx('src-apple');
  vi.mocked(isLlmConfigured).mockReturnValue(true);
  const cancel = (at: string) => {
    if (stage === at) controller.abort(new Error('cancelled'));
  };
  vi.mocked(runAnnotation).mockImplementation(async () => {
    cancel('annotation');
    return { annotated: 0, skipped: 0 };
  });
  vi.mocked(runLinkEvaluate).mockImplementation(async () => {
    cancel('evaluation');
    return { evaluated: 0, confirmed: 0, deleted: 0 };
  });
  vi.mocked(runCrystalEmergence).mockImplementation(async () => {
    cancel('crystal');
    return [];
  });
  vi.mocked(runTemporalCrystal).mockImplementation(async () => {
    cancel('temporal');
    return { analyzed: 0, crystals_created: 0 };
  });
  await expect(runInitialization(db, ctx, noteStorePath)).rejects.toThrow('cancelled');
  if (stage === 'annotation') expect(runLinkEvaluate).not.toHaveBeenCalled();
  if (stage === 'evaluation') expect(runKeystoneIdentification).not.toHaveBeenCalled();
  if (stage === 'crystal') expect(runTemporalCrystal).not.toHaveBeenCalled();
  expect(logTimelineEvent).not.toHaveBeenCalled();
  expect(hasCompletedFullScan(db, ctx.sourceId)).toBe(false);
});

it('reports queue progress and commits completion together with the timeline', async () => {
  const { ctx } = makeFakeCtx('src-apple');
  ctx.advance = vi.fn();
  vi.mocked(processNoteQueue).mockImplementationOnce(async (_db, _notes, _folders, _tags, _attachments, _id, options) => {
    options?.onProgress?.(1);
    return { nodeIdsCreated: ['new-node'], linksCreated: 0, notesProcessed: 1, notesSkipped: 0, notesFailed: 0 };
  });
  vi.mocked(logTimelineEvent).mockImplementationOnce(() => { throw new Error('timeline unavailable'); });
  await expect(runInitialization(db, ctx, noteStorePath)).rejects.toThrow('timeline unavailable');
  expect(ctx.advance).toHaveBeenCalledWith(1);
  expect(hasCompletedFullScan(db, ctx.sourceId)).toBe(false);

  await expect(runInitialization(db, ctx, noteStorePath)).resolves.toMatchObject({ totalFiles: 1 });
  expect(hasCompletedFullScan(db, ctx.sourceId)).toBe(true);
});
