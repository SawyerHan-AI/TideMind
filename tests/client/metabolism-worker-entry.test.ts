import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  closePort: vi.fn(),
  closeDb: vi.fn(),
  fingerprint: vi.fn(() => 'a'.repeat(64)),
  run: vi.fn<(db: unknown, tasks: unknown, options: { observer: (event: unknown) => void }) => Promise<void>>().mockResolvedValue(undefined),
  shutdown: vi.fn(async () => {}),
}))

vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    parentPort: Object.assign(new EventEmitter(), { postMessage: mocks.send, close: mocks.closePort }),
    threadId: 1,
    workerData: {
      protocolVersion: 1, lifecycleGeneration: 1, runtimeRevision: 1, expectedSchemaVersion: 1,
      startupAuthority: { controllerReceiptId: 'test', controllerGeneration: 1, dataScopeFingerprint: 'a'.repeat(64) },
      databaseIdentity: { canonicalRealPath: '/fixture/db', deviceId: '1', inodeId: '2', identityCommitment: 'b'.repeat(64) },
      authorizedRoots: { dataDir: '/fixture' }, vecCapability: 'unavailable',
      strategySourceFingerprint: 'a'.repeat(64), externalRuntimeSourceFingerprint: 'a'.repeat(64),
      runtimeConfigSnapshot: {}, runtimeConnectionSnapshot: {}, strategySnapshot: {}, credentialSnapshot: {},
    },
  }
})
vi.mock('../../src/db/worker-initialized-database.js', () => ({
  openInitializedDatabase: async () => ({ db: {}, close: mocks.closeDb }),
}))
vi.mock('../../src/utils/logger.js', () => ({ enableFileLogging: vi.fn() }))
vi.mock('../../src/metabolism/worker-runtime-context.js', () => ({
  installMetabolismWorkerRuntimeContext: vi.fn(), clearMetabolismWorkerRuntimeContext: vi.fn(),
}))
vi.mock('../../client/electron/workers/metabolism-worker-runtime-mutations.js', () => ({
  fingerprintMetabolismWorkerExternalRuntimeSources: mocks.fingerprint,
}))
vi.mock('../../src/metabolism/scheduler.js', () => ({
  runSchedulerTick: mocks.run, setLLMFailureHook: vi.fn(), setHealthChangeListener: vi.fn(),
}))
vi.mock('../../src/metabolism/tasks.js', () => ({ ALL_TASKS: [] }))
vi.mock('../../src/graph/structure-holes.js', () => ({ setStructureHolesRunner: vi.fn() }))
vi.mock('../../src/llm/client.js', () => ({
  setLLMSuccessHook: vi.fn(), shutdownLLMClient: mocks.shutdown, LLM_SHUTDOWN_GRACE_MS: 120_000,
}))
vi.mock('../../src/llm/embedding.js', () => ({ setEmbeddingSuccessHook: vi.fn(), setEmbeddingFailureHook: vi.fn() }))
vi.mock('../../src/llm/invocation-context.js', () => ({ setActiveLLMTaskListener: vi.fn() }))
vi.mock('../../src/llm/connection-health.js', () => ({ setConnectionHealthChangeListener: vi.fn() }))

const { parentPort } = await import('node:worker_threads')
function deliver(message: Record<string, unknown>): void {
  parentPort!.emit('message', { protocolVersion: 1, lifecycleGeneration: 1, ...message })
}

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.stubGlobal('process', Object.create(process, { exitCode: { value: 0, writable: true } }))
  mocks.fingerprint.mockReturnValue('a'.repeat(64))
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  await import('../../client/electron/workers/metabolism-worker-entry.js')
  deliver({ kind: 'set_schedule_context', mode: 'background', cadence: 'active', revision: 1 })
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ready' })))
})

afterEach(() => {
  parentPort!.removeAllListeners()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('rejects queued, explicit and timer ticks once learning has invalidated the active runtime', async () => {
  mocks.run.mockImplementationOnce(async (_db, _tasks, options) => {
    await Promise.resolve()
    deliver({ kind: 'trigger', reason: 'resume' })
    mocks.fingerprint.mockReturnValue('c'.repeat(64))
    options.observer({ type: 'task_finished', taskId: 'learning2' })
  })
  deliver({ kind: 'trigger', reason: 'initial' })
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'runtime_snapshot_invalidated' })))
  deliver({ kind: 'trigger', reason: 'immediate' })
  await vi.advanceTimersByTimeAsync(60_000)
  deliver({ kind: 'drain_for_restart' })
  await vi.waitFor(() => expect(mocks.closePort).toHaveBeenCalledOnce())
  expect(mocks.run).toHaveBeenCalledTimes(1)
  expect(mocks.closeDb).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not report stopped when application shutdown fails during a restart drain', async () => {
  let release!: () => void
  mocks.run.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve }))
  mocks.shutdown.mockRejectedValueOnce(new Error('provider teardown failed'))
  deliver({ kind: 'trigger', reason: 'initial' })
  deliver({ kind: 'drain_for_restart' })
  deliver({ kind: 'shutdown' })
  await new Promise(resolve => setImmediate(resolve))
  expect(mocks.shutdown).toHaveBeenCalledOnce()
  expect(mocks.closeDb).not.toHaveBeenCalled()
  release()
  await vi.waitFor(() => expect(mocks.closePort).toHaveBeenCalledOnce())
  expect(mocks.send).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'stopped' }))
  expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'fatal' }))
  expect(process.exitCode).toBe(1)
})
