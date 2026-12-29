import { afterEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { ensureSchema } from '../../src/db/schema.js'
import { canonicalizeInstallationIdentity } from '../../client/electron/agent-integration/identity.js'
import { AgentIntegrationRepository } from '../../client/electron/agent-integration/repository.js'
import { AgentIntegrationService } from '../../client/electron/agent-integration/service.js'
import type { LocalDiscoveryReport } from '../../client/electron/agent-integration/discovery.js'

const now = '2026-01-01T00:00:00.000Z'
const empty: LocalDiscoveryReport = { installations: [], unresolved: [], diagnostics: [] }
const unavailable: LocalDiscoveryReport = {
  ...empty, unresolved: [{ catalogIds: ['claude-code-cli'], reason: 'probe_inaccessible', summary: 'busy', evidence: [] }],
}
let db: Database.Database
afterEach(() => db.close())

function fixture(count = 1, afterScan?: () => Promise<void>) {
  db = new Database(':memory:')
  ensureSchema(db)
  const repository = new AgentIntegrationRepository(db)
  const variants = [['claude-code-cli', 'claude-code'], ['gemini-cli', 'gemini'], ['qwen-code-cli', 'qwen-code']] as const
  const hosts = variants.slice(0, count).map(([catalogId, family], i) => {
    const configRoot = '/fixture/profile' + i
    const executablePath = '/fixture/bin/' + catalogId
    const identity = canonicalizeInstallationIdentity({
      runtimeRealm: 'local_macos', osUserIdentity: 'fixture-user', productFamilyId: family, hostVariant: catalogId, configRoot,
    })
    repository.upsertDiscoveredInstallation({
      id: catalogId, family, hostVariant: catalogId, installKey: identity.installKey,
      runtimeRealm: 'local_macos', osUserIdentity: 'fixture-user', configRoot, executablePath,
      displayName: catalogId, provenance: 'fixture', agentId: 'fixture' + i, lastDetectedAt: now,
    })
    repository.setInstallationIntent(catalogId, 'managed', now)
    return { catalogId, displayName: catalogId, configRoot, executablePath, identity, provenance: ['fixture'], evidence: [] }
  })
  const probe = vi.fn(async (_id: string, executable: string): Promise<LocalDiscoveryReport> => ({
    ...empty, installations: hosts.filter(host => host.executablePath === executable),
  }))
  const forbidden = async () => { throw new Error('unexpected host write') }
  const service = new AgentIntegrationService({
    repository, homeDir: '/fixture', scanner: { scan: async () => empty, probeRegisteredCli: probe },
    execution: { preview: forbidden, applyPrepared: forbidden }, afterScan,
    afterResume: async () => { await service.scan() },
  })
  const row = (index = 0) => repository.getInstallation(hosts[index].catalogId)!
  return { service, probe, row }
}

it('rotates two registered path checks per scan without declaring skipped members absent', async () => {
  const { service, probe, row } = fixture(3)
  service.pause(row(2).id)
  for (let round = 1; round <= 3; round++) {
    await service.scan()
    expect(probe).toHaveBeenCalledTimes(round * 2)
    for (let i = 0; i < 3; i++) expect(row(i).health_state).not.toBe('absent')
  }
  for (let i = 0; i < 3; i++) expect(probe.mock.calls.filter(([, path]) => path === row(i).executable_path)).toHaveLength(2)
  expect(row(2).desired_state).toBe('disabled')
})

it('retries after an unreadable or ambiguous path and recovers on exact evidence', async () => {
  const { service, probe, row } = fixture()
  probe.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(unavailable)
  for (let i = 0; i < 2; i++) {
    await service.scan()
    expect(row().health_state).toBe('inaccessible')
  }
  await service.scan()
  expect(row().health_state).toBe('discovered')
})

it('requires two consecutive confirmed misses, then stops probing the historical CLI', async () => {
  const { service, probe, row } = fixture()
  probe.mockResolvedValue(empty).mockResolvedValueOnce(empty).mockResolvedValueOnce(unavailable)
  for (let i = 0; i < 3; i++) {
    await service.scan()
    expect(row().health_state).toBe('inaccessible')
  }
  await service.scan()
  expect(row().status_reason).toBe('host_uninstalled')
  await service.scan()
  expect(probe).toHaveBeenCalledTimes(4)
})

it('rechecks a resumed member after an in-flight maintenance pass already skipped it', async () => {
  const seen: string[] = []
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { service, row } = fixture(1, async () => {
    seen.push(row().desired_state)
    entered.resolve()
    await release.promise
  })
  service.pause(row().id)
  const first = service.scan()
  await entered.promise
  const resuming = service.resume(row().id)
  release.resolve()
  await Promise.all([first, resuming])
  await vi.waitFor(() => expect(seen).toEqual(['disabled', 'managed']), { timeout: 500 })
})
