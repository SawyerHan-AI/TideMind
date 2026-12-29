import { act, type ReactNode } from '../../client/node_modules/react/index.js'
import { createRoot } from '../../client/node_modules/react-dom/client.js'
import i18n from '../../client/node_modules/i18next/dist/esm/i18next.js'
import settings from '../../client/src/locales/en/settings.json'
import { ModelSelection } from '../../client/src/components/settings/ModelSelection'
import { ModelConnection } from '../../client/src/components/settings/ModelConnection'
import { InternalStrategy } from '../../client/src/components/settings/InternalStrategy'
import { DataManagement } from '../../client/src/components/settings/DataManagement'
import { CloudSyncSettings } from '../../client/src/components/settings/CloudSyncSettings'
import { NoteSync } from '../../client/src/components/settings/NoteSync'
import { useInitSession } from '../../client/src/components/settings/note-sync/useInitSession'
import { useAddNoteSourceConnection } from '../../client/src/components/settings/note-sync/useAddNoteSourceConnection'
import { NoteSourceDetailPanel } from '../../client/src/components/settings/note-sync/NoteSourceDetailPanel'
import { noteSourceInitPhases } from '../../client/src/components/settings/note-sync/types'
import { DataChangeProvider } from '../../client/src/contexts/DataChangeContext'
import { AccountSettings } from '../../client/src/components/settings/AccountSettings'
import { ProfileFieldsEditor } from '../../client/src/components/settings/internal-strategy/ProfileFieldsEditor'
import { EmbeddedStrategyPanel } from '../../client/src/components/settings/internal-strategy/EmbeddedStrategyPanel'
import { ExternalIntegration } from '../../client/src/components/settings/ExternalIntegration'
import { CliModelCatalogPanel } from '../../client/src/components/settings/CliModelCatalogPanel'
import { LLMHealthCard } from '../../client/src/components/settings/LLMHealthCard'
import { GeneralSettings } from '../../client/src/components/settings/GeneralSettings'
import { ModelUsage } from '../../client/src/components/settings/ModelUsage'
import common from '../../client/src/locales/en/common.json'

export async function withSettings(element: ReactNode, api: unknown, body: (container: HTMLElement) => Promise<void>) {
  i18n.addResourceBundle('en', 'settings', settings)
  const previous = window.api
  Object.assign(window, { api })
  const container = document.createElement('div')
  document.getElementById('root')!.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(element))
    await body(container)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    Object.assign(window, { api: previous })
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const click = (element: HTMLElement) => act(async () => element.click())
function button(container: ParentNode, label: string) {
  const found = Array.from(container.querySelectorAll('button')).find(el => el.textContent?.trim() === label)
  assert(found, 'Missing button ' + label)
  return found
}

function input(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  return act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const connection = { id: 'a', provider_type: 'anthropic', name: 'Test', available_models: '["one","two","three"]', archived: 0 }
const config = {
  llm: { provider: 'anthropic', light_connection: 'a', light_model: 'one', heavy_connection: 'removed', heavy_model: 'keep' },
  embedding: { provider: 'ollama', connection: 'archived', model: 'old-embedding', dimensions: 1024 },
}

type ModelPatch = { llm: Record<string, string>; embedding?: unknown }
function modelsApi(update: (patch: ModelPatch) => Promise<unknown>) {
  return {
    connections: { list: async () => [connection] },
    config: { get: async () => config, update },
    embedding: { reembedStatus: async () => null },
  }
}

async function selectModel(container: HTMLElement, index: number, model: string) {
  await click(container.querySelectorAll<HTMLButtonElement>('[role=combobox]')[index])
  const option = Array.from(container.querySelectorAll<HTMLElement>('[role=option]')).find(el => el.textContent === model)
  assert(option, 'Missing model ' + model)
  await click(option)
}

export const settingsScenarios = {
  async settingsOnlySaveEditedRoutes() {
    const writes: ModelPatch[] = []
    await withSettings(<ModelSelection />, modelsApi(async patch => { writes.push(patch); return { success: true } }), async container => {
      assert(!writes.length, 'mount saved the default routes')
      await selectModel(container, 1, 'two')
      await selectModel(container, 3, 'three')
    })
    assert(writes.length === 1, 'switching tabs dropped or duplicated a model edit')
    const { llm, embedding } = writes[0]
    assert(!embedding && !('heavy_connection' in llm) && !('heavy_model' in llm) && !('provider' in llm), 'edited unrelated routes')
    assert(llm.light_model === 'two' && llm.standard_model === 'three' && llm.light_connection === 'a' &&
      llm.standard_provider === 'anthropic', 'missing edited route fields')
  },

  async settingsKeepNewerRouteDuringSave() {
    const writes: ModelPatch[] = []
    const firstWrite = deferred<{success: boolean}>()
    const api = modelsApi(async patch => {
      writes.push(patch)
      return writes.length === 1 ? firstWrite.promise : { success: false }
    })
    await withSettings(<ModelSelection />, api, async container => {
      await selectModel(container, 1, 'two')
      await act(async () => new Promise<void>(resolve => setTimeout(resolve, 350)))
      assert(writes.length === 1 && !writes[0].embedding, 'editing LLM rewrote embedding configuration')
      await selectModel(container, 1, 'three')
      await act(async () => firstWrite.resolve({ success: true }))
      assert(container.querySelectorAll('[role=combobox]')[1].textContent === 'three', 'stale config response overwrote newer model')
      assert(!container.textContent?.includes(settings.model.selection.saved), 'stale save reported as current')
      await act(async () => new Promise<void>(resolve => setTimeout(resolve, 350)))
      assert(writes[1]?.llm.light_model === 'three' && container.textContent?.includes(settings.model.selection.saveFailed),
        'a rejected save was silently lost')
      await click(button(container, settings.model.selection.retry))
      assert(writes[2]?.llm.light_model === 'three' && !writes[2].embedding, 'retry lost the pending patch')
    })
    assert(writes.length === 3, 'unmount replayed a failed save without an edit')
  },

  async settingsCredentialsNeedSuccessfulLoad() {
    let reads = 0
    const writes: unknown[] = []
    await withSettings(<ModelConnection />, {
      ...modelsApi(async () => ({})),
      llm: { onHealthChanged: () => () => {} },
      connections: {
        list: async () => [connection], providerCatalog: async () => [],
        getCredentials: async () => {
          if (++reads === 1) throw new Error('read failed')
          return { api_key: 'old', extra: 'retained' }
        },
        update: async (_id: string, patch: unknown) => { writes.push(patch) },
      },
    }, async container => {
      await click(container.querySelector<HTMLButtonElement>('[aria-controls="connection-detail-a"]')!)
      const save = () => button(container, settings.model.connection.save)
      assert(save().disabled && button(container, settings.model.connection.testConnection).disabled,
        'credentials read error enabled overwriting stored credentials with blanks')
      await click(button(container, common.errors.retry))
      const field = container.querySelector<HTMLInputElement>('input[type=password]')!
      assert(field.value === 'old' && !save().disabled, 'credential retry did not rehydrate')
      await input(field, '')
      await click(save())
      const saved = (writes[0] as { credentials: Record<string, string> })?.credentials
      assert(saved?.api_key === '' && saved?.extra === 'retained', 'intentional key removal must preserve unrelated credentials')
    })
  },

  async settingsStrategyPersistsOnlyUserInput() {
    const pending = deferred<unknown>()
    const writes: unknown[] = []
    await withSettings(<InternalStrategy />, {
      config: { get: () => pending.promise, update: async (patch: unknown) => { writes.push(patch); return { success: true } } },
      stats: { gates: async () => ({}) },
    }, async container => {
      await input(container.querySelector<HTMLInputElement>('input[type=number]')!, '0.86')
      await act(async () => pending.resolve({ metabolism: { background_enabled: false, landing_threshold: 0.72 }, gates: { vector_search: 90 } }))
      assert(container.querySelector<HTMLInputElement>('input[type=number]')!.value === '0.86', 'late config load clobbered the user edit')
    })
    assert(JSON.stringify(writes) === '[{"metabolism":{"landing_threshold":0.86}}]', 'strategy edit lost or unrelated sections rewritten')
  },

  async settingsArchiveWaitsForPageAndChecksResult() {
    const second = deferred<unknown>()
    const item = { type: 'fact', created: '2026-01-01T00:00:00Z', content: 'first', id: 'first' }
    const pages: number[] = []
    await withSettings(<DataManagement />, {
      nodes: { tags: async () => [] }, health: { storage: async () => null },
      write: {
        listArchived: async ({ offset }: { offset: number }) => {
          pages.push(offset)
          return offset === 20 ? second.promise : { total: 21, nodes: [item] }
        },
        unarchiveNode: async () => ({ success: false }),
      },
    }, async container => {
      await click(button(container, settings.data.subtabs.archive))
      await click(container.querySelector<HTMLButtonElement>('.lucide-chevron-right')!.closest('button')!)
      assert(pages.join() === '0,20', 'second page was clamped while loading: ' + pages.join())
      await act(async () => second.resolve({ total: 21, nodes: [{ ...item, content: 'second', id: 'second' }] }))
      assert(container.textContent?.includes('second'), 'second page did not render')
      await click(button(container, settings.data.archive.restore))
      assert(!container.textContent?.includes(settings.data.archive.restoredDesc) && container.querySelector('[role=alert]'),
        'failed restore was listed as successful')
    })
  },

  async settingsCloudDisableShowsFailure() {
    await withSettings(<CloudSyncSettings />, {
      cloud: {
        status: async () => ({ loggedIn: true, online: true, syncEnabled: true, outboxCount: 0 }),
        setSyncEnabled: async () => ({ success: false, error: 'sync_error', errorDetail: 'mock-config-failure' }),
      },
    }, async container => {
      await click(container.querySelector<HTMLButtonElement>('[role=switch]')!)
      await click(button(document, settings.cloud.dataSync.disableConfirm))
      assert(container.textContent?.includes('mock-config-failure'), 'disabling sync ignored the structured failure')
    })
  },

  async settingsTokenEditInvalidatesConnectionCheck() {
    let connection!: ReturnType<typeof useAddNoteSourceConnection>
    function Probe() {
      connection = useAddNoteSourceConnection(1)
      return null
    }
    const first = deferred<{ accessible: boolean }>()
    const calls: string[] = []
    await withSettings(<Probe />, {
      noteSources: { test: async (_type: string, token: string) => {
        calls.push(token)
        return calls.length === 1 ? first.promise : { accessible: true }
      } },
    }, async () => {
      await act(async () => connection.selectToolType('notion'))
      await act(async () => connection.setNotionToken('first'))
      await act(async () => { void connection.testNotionToken() })
      await act(async () => connection.setNotionToken('second'))
      await act(async () => first.resolve({ accessible: true }))
      assert(!connection.testing && !connection.canProceed, 'editing a token left the test locked or reused stale approval')
      await act(async () => connection.testNotionToken())
      assert(connection.canProceed && connection.buildFinalPath() === 'notion://second', 'new token was not checked')
    })
  },

  async settingsInitSnapshotDoesNotRewindPush() {
    let session!: ReturnType<typeof useInitSession>
    let push!: (value: unknown) => void
    let terminals = 0
    function Probe() {
      session = useInitSession('source', { pollIntervalMs: 0, onTerminal: () => { terminals++ } })
      return null
    }
    const initial = deferred<unknown>()
    const done = { sourceId: 'source', status: 'done', progress: { startedAt: 'start' }, report: {} }
    let reads = 0
    await withSettings(<Probe />, {
      noteSources: {
        initSnapshot: async () => ++reads === 1 ? initial.promise : reads === 2 ? done : Promise.reject(new Error('transient')),
        onSessionEvent: (listener: typeof push) => { push = listener; return () => {} },
      },
    }, async () => {
      await act(async () => push({ ...done, status: 'running' }))
      await act(async () => initial.resolve(null))
      assert(session.uiState === 'running', 'initial snapshot rewound pushed progress to idle')
      await act(async () => { await session.refresh() })
      assert(terminals === 1, 'manual refresh lost the terminal event')
      await act(async () => push(done))
      await act(async () => { await session.refresh() })
      assert(terminals === 1 && session.snapshot?.status === 'done', 'transport failure cleared a known terminal result')
    })
    assert(noteSourceInitPhases('apple-notes').join() === 'scan,digest,annotate,linkEval,keystone,emergence',
      'Apple Notes stages must follow the runner')
  },

  async settingsWizardRecoversWithoutCreatingAnotherSource() {
    let creations = 0
    let previews = 0
    let rollbacks = 0
    const note = settings.noteSync
    const api = {
      config: { selectFolder: async () => '/synthetic/vault' },
      noteSources: {
        list: async () => [], test: async () => ({ accessible: true, fileCount: 1 }),
        create: async () => ++creations === 1 ? { success: false } : { id: 'source' },
        initPreview: async () => ++previews === 1 ? { success: false } : { success: true, data: { totalFiles: 1 } },
        initSnapshot: async () => null, onSessionEvent: () => () => {},
        rollback: async () => { rollbacks++; return { success: false } },
        initStart: async () => new Promise(() => {}),
      },
    }
    await withSettings(<NoteSync />, api, async container => {
      await click(button(container, note.wizard.title))
      await click(button(container, note.wizard.nextStep))
      await click(button(container, note.wizard.selectFolder))
      await click(button(container, note.wizard.nextStep))
      assert(container.textContent?.includes(note.createFailed) && previews === 0, 'invalid create response still opened initialization')
      await click(button(container, note.wizard.nextStep))
      assert(!container.textContent?.includes(note.wizard.scanning), 'preview failure left a permanent spinner')
      await click(button(container, note.init.retry))
      assert(creations === 2 && Number(previews) === 2, 'preview retry created a duplicate source')
      const close = () => container.querySelector<HTMLElement>('.lucide-x')!.closest('button')!
      await click(close())
      assert(rollbacks === 1 && container.querySelector('[role=alert]'), 'failed rollback was silently accepted')
      await click(button(container, note.wizard.startInit))
      await click(close())
      assert(rollbacks === 1, 'close before the first progress push rolled back a started source')
    })
  },

  async settingsNoteDetailsDoNotLoseEdits() {
    const writes: Array<{ pollInterval?: number }> = []
    let refetches = 0
    const source = { id: 'source', name: 'Source', tool_type: 'obsidian', path: '/synthetic', poll_interval: 10,
      archived: 0, initialized: 1, created: '', last_synced: null }
    await withSettings(<NoteSourceDetailPanel source={source} onRefetch={() => refetches++} />, {
      config: { selectFolder: async () => '/synthetic/rejected' },
      noteSources: {
        update: async (_id: string, changes: { pollInterval?: number }) => { writes.push(changes); return { success: false } },
        triggerImport: async () => ({ success: false }),
      },
    }, async container => {
      await click(button(container, settings.noteSync.detail.changePath))
      assert(refetches === 0 && container.querySelector('[role=alert]'), 'rejected path update was treated as applied')
      await input(container.querySelector<HTMLInputElement>('input[type=number]')!, '30')
    })
    assert(writes.length === 2 && writes[1].pollInterval === 30, 'closing source details lost the interval change')
  },

  async settingsProfileDoesNotReplaceMalformedData() {
    let reads = 0
    const writes: Array<Array<{ name: string; extra?: number }>> = []
    await withSettings(<ProfileFieldsEditor strategyName="profile-synthesize" />, {
      config: {
        strategyParams: async () => ({ profile_fields: ++reads === 1 ? '[{"name":' : '[{"name":"old","extra":1}]' }),
        strategyParamUpdate: async (_name: string, _key: string, value: string) => { writes.push(JSON.parse(value)) },
      },
    }, async container => {
      assert(container.querySelector('[role=alert]') && !container.textContent?.includes(settings.strategy.nodes.profileSynthesize.addField),
        'malformed fields were presented as safe to overwrite')
      await click(button(container, common.errors.retry))
      await input(container.querySelector<HTMLInputElement>('input')!, 'new')
    })
    assert(writes.length === 1 && writes[0][0].extra === 1 && writes[0][0].name === 'new', 'profile field save lost existing metadata')
  },

  async settingsPromptChecksStructuredFailures() {
    await withSettings(<EmbeddedStrategyPanel name="example" type="user" />, {
      config: { userPromptContent: async () => 'original', userPromptVersions: async () => [], userPromptUpdate: async () => ({ success: false }) },
    }, async container => {
      await click(button(container, 'User Prompt: example'))
      await input(container.querySelector('textarea')!, '')
      assert(container.querySelector('textarea'), 'clearing the last character hid the entire prompt editor')
      await input(container.querySelector('textarea')!, 'changed')
      await click(button(container, settings.strategy.save))
      await click(button(container, settings.strategy.confirmSave))
      assert(container.textContent?.includes(settings.strategy.saveFailed) && container.querySelector('textarea')?.value === 'changed',
        'failed prompt edit was acknowledged as saved')
    })
  },

  async settingsToolEditorsRequireSuccessfulReadAndWrite() {
    const descriptions = deferred<unknown>()
    await withSettings(<ExternalIntegration initialSub="tools" />, {
      config: {
        skills: async () => [{ name: 'sample' }], mcpDescriptions: () => descriptions.promise,
        mcpDescriptionVersions: async () => [], mcpDescriptionsUpdate: async () => ({ success: false }),
        skillContent: async () => 'old', skillVersions: async () => [], skillUpdate: async () => ({ success: false }),
      },
    }, async container => {
      const field = () => container.querySelector('textarea')!
      assert(field()?.disabled || field()?.readOnly, 'MCP edits were enabled before reading sibling descriptions')
      await act(async () => descriptions.resolve({ brain_prepare: 'old', brain_recall: 'keep' }))
      await input(field(), 'new')
      await click(button(container, common.actions.save))
      assert(container.textContent?.includes(settings.external.saveFailed), 'MCP edit accepted a structured failure')
      await click(button(container, 'sample'))
      await input(field(), 'new')
      await click(button(container, common.actions.save))
      await click(button(container, settings.external.confirmSave))
      assert(container.textContent?.includes(settings.external.saveFailed), 'skill edit accepted a structured failure')
    })
  },

  async settingsAccountRefreshesOnlyWhenVisible() {
    const original = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let visible = true
    const originalNow = Date.now
    let now = originalNow()
    Date.now = () => now
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible ? 'visible' : 'hidden' })
    const plans: string[] = []
    const lists: string[] = []
    const oldList = deferred<unknown>()
    let push!: (event: unknown) => void
    const onVisibility = (next: boolean) => act(async () => {
      visible = next
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const list = (name: string) => ({ success: true, data: { devices: [{ id: name, name, online: true }] } })
    try {
      await withSettings(<DataChangeProvider><AccountSettings /></DataChangeProvider>, {
        onDataChanged: (callback: typeof push) => { push = callback; return () => {} },
        cloud: {
          status: async () => ({ loggedIn: true, email: 'fixture@example.invalid', plan: 'free', syncEnabled: true }),
          devices: async (source?: string) => {
            lists.push(source ?? 'open')
            return lists.length === 1 ? oldList.promise : list('current-device')
          },
          memoryUsage: async (source?: string) => { plans.push(source ?? 'open'); return { used: 5, limit: 500, plan: 'free' } },
          billingCheckoutUrl: async () => 'https://billing.example.invalid',
        },
        app: { openExternal: async () => {} },
        stats: { tokenUsageFiltered: async () => null },
      }, async container => {
        await onVisibility(false)
        now += 30_000
        await act(async () => push({ scopes: ['cloud', 'nodes'] }))
        await act(async () => push({ scopes: ['cloud'] }))
        assert(plans.join() === 'open' && lists.join() === 'open', 'hidden cloud heartbeat requested account data')
        await onVisibility(true)
        await act(async () => oldList.resolve(list('previous-device')))
        assert(container.textContent?.includes('current-device') && !container.textContent?.includes('previous-device'),
          'delayed device list replaced the resumed result')
        assert(plans.join() === 'open,resume' && lists.join() === 'open,resume', 'resume failed to refresh the account')
        now += 30_000
        await act(async () => push({ scopes: ['cloud'] }))
        assert(lists.join() === 'open,resume,automatic', 'visible heartbeat did not use automatic device refresh')
        await click(button(container, settings.account.upgradeAnnual))
        await act(async () => { window.dispatchEvent(new Event('focus')) })
        await act(async () => { window.dispatchEvent(new Event('focus')) })
        assert(plans.join() === 'open,resume,open,resume', 'return from checkout must start exactly one fresh plan read')
      })
    } finally {
      Date.now = originalNow
      if (original) Object.defineProperty(document, 'visibilityState', original)
      else Reflect.deleteProperty(document, 'visibilityState')
    }
  },

  async settingsAccountChangeInvalidatesPreviousDeviceDialog() {
    let account = 'first'
    let push!: (event: unknown) => void
    await withSettings(<DataChangeProvider><AccountSettings /></DataChangeProvider>, {
      onDataChanged: (callback: typeof push) => { push = callback; return () => {} },
      cloud: {
        status: async () => ({ loggedIn: true, online: true, email: account + '@example.test', syncEnabled: true }),
        devices: async () => ({ success: true, data: { devices: [{ id: account, name: account + '-device' }] } }),
        memoryUsage: async () => null,
      },
      stats: { tokenUsageFiltered: async () => ({ operationStats: [{ estimated_cost: 0, cnt: 2, unpriced_call_count: 2 }] }) },
    }, async container => {
      await click(button(container, settings.account.deviceList.makePrimary))
      account = 'second'
      await act(async () => push({ scopes: ['cloud'] }))
      assert(!document.querySelector('[role=dialog]') && !container.textContent?.includes('first-device') &&
        container.textContent?.includes('second-device'), 'a stale primary-device dialog survived account change')
      assert(container.textContent?.includes(settings.usage.unavailableEstimate) && !container.textContent?.includes('$0'),
        'unpriced calls were labeled as zero cost')
    })
  },

  async settingsHiddenModelsCannotBeTested() {
    let hidden = false
    const tests: string[][] = []
    await withSettings(<CliModelCatalogPanel connectionId="a" busy={false} refreshKey={0} onTest={models => tests.push(models)} />, {
      connections: {
        models: async () => ({
          inUse: [], observations: [], history: [],
          catalog: { items: [{ id: 'old', displayName: 'Old', hidden }, { id: 'new', displayName: 'New' }] },
        }),
        refreshModels: async () => { hidden = true; return {} },
      },
    }, async container => {
      await click(button(container, settings.model.selection.followDefault))
      await click(button(container, 'Old'))
      await click(button(container, settings.model.catalog.refresh))
      assert(button(container, settings.model.catalog.testSelected).disabled, 'hidden model still enabled a test')
      await click(button(container, 'New'))
      await click(button(container, settings.model.catalog.testSelected))
      assert(JSON.stringify(tests) === '[["new"]]', 'test submitted a model that was no longer visible')
    })
  },

  async settingsHealthPushSupersedesInitialRead() {
    const previous = deferred<unknown>()
    let push!: (snapshot: unknown) => void
    await withSettings(<LLMHealthCard />, {
      llm: {
        getHealth: () => previous.promise, onHealthChanged: (callback: typeof push) => { push = callback; return () => {} },
      },
    }, async container => {
      await act(async () => push({ lastSuccessAt: 0, errors: [{ connectionName: 'Current failure', occurredAt: 0 }] }))
      await act(async () => previous.resolve({ lastSuccessAt: 0, errors: [], circuitState: 'closed' }))
      assert(container.textContent?.includes('Current failure'), 'previous healthy response erased a pushed failure')
    })
  },

  async settingsPreventUnconfirmedChannelOrOnboardingChanges() {
    const channel = deferred<string>()
    await withSettings(<GeneralSettings />, {
      updater: { getChannel: () => channel.promise },
      config: { update: async () => ({ success: false }) },
    }, async container => {
      const stable = button(container, settings.general.updateChannelStable)
      assert(stable.disabled, 'enabled channel change before checking whether confirmation is needed')
      await act(async () => channel.resolve('beta'))
      assert(!stable.disabled, 'channel options never unlocked')
      await click(button(container, settings.general.rerunOnboarding))
      assert(container.querySelector('[role=alert]'), 'failed onboarding reset was ignored')
    })
  },

  async settingsUnpricedUsageIsUnavailable() {
    const row = { operation: 'digest', cnt: 3, input_tokens: 2, output_tokens: 3, estimated_cost: 0, unpriced_call_count: 3 }
    await withSettings(<ModelUsage />, {
      stats: {
        tokenUsage: async () => ({
          totals: { ...row, call_count: 3, is_partial: true }, dailyByModel: [], dailyByOperation: [],
          countByOperation: [], byConnectionAndSource: [],
        }),
        tokenUsageFiltered: async () => ({ operationStats: [row], recentLogs: [], totalLogs: 0 }),
      },
    }, async container => {
      const labels = container.textContent?.split(settings.usage.unavailableEstimate).length ?? 0
      assert(labels >= 3 && !container.textContent?.includes('$0'), 'unknown model prices showed a zero cost in totals or operations')
    })
  },
}
