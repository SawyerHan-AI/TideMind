import type Database from 'better-sqlite3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => {
  const handlers = new Map<string, () => Promise<unknown>>()
  const send = vi.fn()
  const electron = {
    ipcMain: { handle: (name: string, fn: () => Promise<unknown>) => handlers.set(name, fn) },
    BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }] },
  }
  return {
    electron, handlers, send, generation: vi.fn(), loggedIn: vi.fn(), client: vi.fn(), runAll: vi.fn(),
  }
})
vi.mock('electron', () => fixture.electron)
vi.mock('../../client/node_modules/electron/index.js', () => fixture.electron)
vi.mock('../../client/electron/cloud/auth-client.js', () => ({
  isLoggedIn: fixture.loggedIn, currentSignInGeneration: fixture.generation,
}))
vi.mock('../../client/electron/cloud/sync-client.js', () => ({ getCloudSyncClient: fixture.client }))
vi.mock('../../client/electron/cloud/reconciler.js', () => ({
  Reconciler: class { runAll = fixture.runAll },
}))
vi.mock('../../client/electron/cloud/initial-sync-state.js', () => ({ isInitialSyncState: () => true }))
vi.mock('../../client/electron/cloud/vector-runtime.js', () => ({ refreshDesktopVectorRuntime: vi.fn() }))

import { registerCloudHandlers } from '../../client/electron/ipc/cloud.js'

const notifyReconcileChanges = vi.fn()
const force = () => fixture.handlers.get('cloud:force-reconcile')!()
const changed = [{ table: 'nodes', uploaded: 0, downloaded: 1 }, { table: 'links', uploaded: 0, downloaded: 0 }]

describe('manual cloud reconciliation', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    fixture.loggedIn.mockReturnValue(true)
    fixture.generation.mockReturnValue(1)
    fixture.client.mockReturnValue({ notifyReconcileChanges })
    fixture.runAll.mockResolvedValue(changed)
    registerCloudHandlers({ open: true } as Database.Database)
  })

  it('does not begin on another session after loading the reconciler', async () => {
    fixture.generation.mockReturnValueOnce(1).mockReturnValue(2)
    await expect(force()).resolves.toMatchObject({ success: false })
    expect(fixture.runAll).not.toHaveBeenCalled()
  })

  it.each(['account', 'client'])('ignores the old result when the %s changes during manual sync', async mode => {
    fixture.runAll.mockImplementationOnce(async () => {
      if (mode === 'account') fixture.generation.mockReturnValue(2)
      else fixture.client.mockReturnValue(null)
      return changed
    })
    await expect(force()).resolves.toMatchObject({ success: false })
    expect(notifyReconcileChanges).not.toHaveBeenCalled()
    expect(fixture.send).not.toHaveBeenCalled()
  })

  it('reports actual changes to the active client, but skips rescans for an empty result', async () => {
    await expect(force()).resolves.toEqual({ success: true, results: changed })
    expect(notifyReconcileChanges).toHaveBeenCalledTimes(1)
    fixture.runAll.mockResolvedValueOnce([{ table: 'nodes', uploaded: 0, downloaded: 0 }, changed[1]])
    await expect(force()).resolves.toMatchObject({ success: true })
    expect(notifyReconcileChanges).toHaveBeenCalledTimes(1)
    expect(fixture.send).toHaveBeenCalledWith('data-changed', { scopes: ['cloud'] })
  })

  it('refreshes the graph even when automatic sync has no client', async () => {
    fixture.client.mockReturnValue(null)
    await expect(force()).resolves.toMatchObject({ success: true })
    expect(fixture.send).toHaveBeenCalledWith('data-changed', { scopes: ['cloud', 'nodes', 'links'] })
  })
})
