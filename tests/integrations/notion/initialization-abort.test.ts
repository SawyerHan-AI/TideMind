import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { seedLink, seedNode, setupTestDb } from '../../helpers/test-db.js';
import type { InitSessionContext } from '../../../src/integrations/shared/init-session.js';

const queueControl = vi.hoisted(() => ({
  abort: undefined as undefined | (() => void),
  shouldStopBeforeAbort: null as boolean | null,
  shouldStopAfterAbort: null as boolean | null,
}));

vi.mock('../../../src/integrations/notion/api-client.js', () => ({
  listAllPages: vi.fn(async function* () {
    yield {
      id: 'page-1',
      title: 'Abort Page',
      lastEditedTime: '2026-04-28T00:00:00.000Z',
      parentType: 'workspace',
      parentId: null,
      inTrash: false,
      icon: null,
      url: 'https://notion.so/page-1',
    };
  }),
}));

vi.mock('../../../src/integrations/notion/queue.js', () => ({
  resetProgress: vi.fn(),
  getImportProgress: vi.fn(),
  processNotionPages: vi.fn(async (...args: unknown[]) => {
    const shouldStop = args[5] as (() => boolean) | undefined;
    queueControl.shouldStopBeforeAbort = shouldStop?.() ?? null;
    queueControl.abort?.();
    queueControl.shouldStopAfterAbort = shouldStop?.() ?? null;
  }),
}));

vi.mock('../../../src/integrations/notion/sync-state.js', () => ({
  CLOCK_SKEW_SAFETY_MS: 60_000,
  recordScanCompleted: vi.fn(),
}));

vi.mock('../../../src/metabolism/annotate.js', () => ({ runAnnotation: vi.fn() }));
vi.mock('../../../src/metabolism/link-evaluate.js', () => ({ runLinkEvaluate: vi.fn() }));
vi.mock('../../../src/metabolism/divergent.js', () => ({
  runKeystoneIdentification: vi.fn(),
  runCrystalEmergence: vi.fn(),
}));
vi.mock('../../../src/metabolism/temporal-crystal.js', () => ({ runTemporalCrystal: vi.fn() }));
vi.mock('../../../src/metabolism/tag-promote.js', () => ({ promoteFrequentTags: vi.fn() }));
vi.mock('../../../src/integrations/shared/property-promote.js', () => ({ clearTagNodeCache: vi.fn() }));
vi.mock('../../../src/strategy/loader.js', () => ({
  getParam: (_strategy: string, _key: string, fallback: number) => fallback,
}));
vi.mock('../../../src/config.js', () => ({ isLlmConfigured: vi.fn(() => false) }));
vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

import { processNotionPages } from '../../../src/integrations/notion/queue.js';
import { listAllPages } from '../../../src/integrations/notion/api-client.js';
import { runCrystalEmergence } from '../../../src/metabolism/divergent.js';
import { runTemporalCrystal } from '../../../src/metabolism/temporal-crystal.js';
import { stopNotionIntegration } from '../../../src/integrations/notion/index.js';
import { recordScanCompleted } from '../../../src/integrations/notion/sync-state.js';
import { runInitialization } from '../../../src/integrations/notion/initialization.js';

let db: Database.Database;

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
  db = setupTestDb();
  queueControl.abort = undefined;
  queueControl.shouldStopBeforeAbort = null;
  queueControl.shouldStopAfterAbort = null;
});

afterEach(async () => {
  await stopNotionIntegration();
  vi.restoreAllMocks();
  db.close();
});

describe('Notion initialization abort', () => {
  it('passes the abort predicate into page processing', async () => {
    const { ctx, controller } = makeFakeCtx('src-notion');
    queueControl.abort = () => controller.abort(new Error('初始化已中断'));

    await expect(runInitialization(db, ctx, 'token')).rejects.toThrow(/初始化已中断/);

    expect(queueControl.shouldStopBeforeAbort).toBe(false);
    expect(queueControl.shouldStopAfterAbort).toBe(true);
  });
  it('without sqlite-vec, skips landing and excludes unrelated existing nodes and links from the import report', async () => {
    const { ctx } = makeFakeCtx('src-notion');
    const previous = seedNode(db, { source_tool: 'notion' });
    seedLink(db, previous.id, seedNode(db).id);
    await expect(runInitialization(db, ctx, 'fixture')).resolves.toMatchObject({
      totalPages: 1, nodesCreated: 0, linksCreated: 0,
    });
    expect(recordScanCompleted).toHaveBeenCalledOnce();
  });

  it('reports committed page nodes and their new links once, counting neither unrelated nor historical links', async () => {
    const { ctx } = makeFakeCtx('src-notion');
    const existing = seedNode(db, { source_tool: 'notion' });
    const other = seedNode(db);
    seedLink(db, existing.id, other.id);
    vi.mocked(processNotionPages).mockImplementationOnce(async (_, _token, _pages, _sourceId, done) => {
      const a = seedNode(db, { source_tool: 'notion' });
      const b = seedNode(db, { source_tool: 'notion' });
      seedLink(db, a.id, b.id);
      seedLink(db, existing.id, a.id);
      seedLink(db, other.id, seedNode(db).id);
      done?.([a.id, b.id]);
    });
    await expect(runInitialization(db, ctx, 'fixture')).resolves.toMatchObject({
      nodesCreated: 2, linksCreated: 2,
    });
  });

  it('still joins vector segment IDs to nodes and runs landing when the capability is available', async () => {
    const { ctx } = makeFakeCtx('src-notion');
    const vectors = await import('../../../src/db/vectors.js');
    const landing = await import('../../../src/graph/landing.js');
    const n = seedNode(db, { source_tool: 'notion', heat: 0.9 });
    db.exec('CREATE TABLE nodes_vec(id TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO nodes_vec(id) VALUES(?)').run(n.id + '#0');
    db.prepare('INSERT INTO node_segments(segment_id,node_id,segment_index) VALUES(?,?,0)').run(n.id + '#0', n.id);
    const embedding = new Float32Array([1, 0]);
    vi.spyOn(vectors, 'hasVectors').mockReturnValue(true);
    vi.spyOn(vectors, 'getVectorForNode').mockReturnValue(embedding);
    const connect = vi.spyOn(landing, 'findLandingConnections').mockReturnValue({
      action: 'new', confirmedLinks: [], pendingLinks: [],
    });
    await runInitialization(db, ctx, 'fixture');
    expect(connect).toHaveBeenCalledWith(db, n.id, embedding, { skipDedupMerge: true });
  });

  it('already cancelled before startup does not search', async () => {
    const { ctx, controller } = makeFakeCtx('src-notion');
    controller.abort(new Error('cancelled'));
    await expect(runInitialization(db, ctx, 'fixture')).rejects.toThrow('cancelled');
    expect(listAllPages).not.toHaveBeenCalled();
  });

  it.each(['crystal', 'temporal'])('cancellation during %s does not checkpoint a completed scan', async stage => {
    const { ctx, controller } = makeFakeCtx('src-notion');
    const cancel = () => { controller.abort(new Error('cancelled')); };
    if (stage === 'crystal') vi.mocked(runCrystalEmergence).mockImplementationOnce(async () => { cancel(); return []; });
    else vi.mocked(runTemporalCrystal).mockImplementationOnce(async () => { cancel(); return { analyzed: 0, crystals_created: 0 }; });
    await expect(runInitialization(db, ctx, 'fixture')).rejects.toThrow('cancelled');
    if (stage === 'crystal') expect(runTemporalCrystal).not.toHaveBeenCalled();
    expect(recordScanCompleted).not.toHaveBeenCalled();
  });

  it('integration stop cancels and drains the active initialization even without a polling timer', async () => {
    const { ctx } = makeFakeCtx('src-notion');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const scanning = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(listAllPages).mockImplementationOnce(async function* () {
      entered();
      await gate;
      yield* [];
    });
    const result = runInitialization(db, ctx, 'fixture').catch(error => error);
    await scanning;
    let drained = false;
    const stop = Promise.resolve(stopNotionIntegration()).then(() => { drained = true; });
    await Promise.resolve();
    const early = drained;
    release();
    await stop;
    expect(early).toBe(false);
    expect(vi.mocked(listAllPages).mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(await result).toMatchObject({ name: 'InitAbortError' });
    expect(recordScanCompleted).not.toHaveBeenCalled();
  });
});
