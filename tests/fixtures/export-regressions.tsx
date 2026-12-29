import { act } from '../../client/node_modules/react/index.js'
import { DataManagement } from '../../client/src/components/settings/DataManagement'
import common from '../../client/src/locales/en/common.json'
import settings from '../../client/src/locales/en/settings.json'
import { withSettings } from './settings-regressions'

const labels = settings.data.export
const mount = (api: unknown, body: (container: HTMLElement) => Promise<void>) =>
  withSettings(<DataManagement />, {
    nodes: { tags: async () => [] },
    health: { storage: async () => null },
    export: api,
  }, body)

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function button(container: HTMLElement, text: string) {
  const match = Array.from(container.querySelectorAll('button')).find(el => el.textContent?.trim() === text)
  assert(match, 'missing button: ' + text)
  return match
}

const click = (target: HTMLElement) => act(async () => target.click())
const inputDate = (target: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(target, value)
  target.dispatchEvent(new Event('input', { bubbles: true }))
})

export const exportScenarios = {
  async exportFailuresNeverBecomeFiles() {
    await mount({
      markdown: async () => { throw new Error('read failed') },
      json: async () => ({ success: false, error: 'invalid_arguments', details: ['invalid scope'] }),
    }, async container => {
      for (const format of container.querySelectorAll<HTMLInputElement>('[name="export-format"]')) {
        await click(format)
        await click(button(container, common.actions.export))
        assert(container.querySelector('[role=alert]') && !container.querySelector('pre') &&
          !container.textContent?.includes(labels.saveToFile), 'export error offered as a valid file')
      }
    })
  },

  async exportDateAndFormatChangesInvalidatePreview() {
    const scopes: unknown[] = []
    await mount({
      markdown: async (scope: unknown) => { scopes.push(scope); return '# valid' },
    }, async container => {
      const run = button(container, common.actions.export)
      await click(run)
      assert(container.querySelector('pre'), 'missing export preview')
      await click(container.querySelectorAll<HTMLInputElement>('[name="export-scope"]')[2])
      assert(run.disabled && !container.querySelector('pre'), 'empty range exposed full export')
      const [from, to] = container.querySelectorAll<HTMLInputElement>('input[type=date]')
      await inputDate(from, '2026-12-29')
      assert(!run.disabled, 'one-sided date filter was rejected')
      await inputDate(to, '2026-12-28')
      assert(run.disabled, 'inverted date range accepted')
      await inputDate(to, '2026-12-29')
      await click(run)
      assert(JSON.stringify(scopes[1]) === '{"after":"2026-12-29","before":"2026-12-29"}', 'date filter lost')
      await click(container.querySelectorAll<HTMLInputElement>('[name="export-format"]')[1])
      assert(!container.querySelector('pre'), 'old Markdown retained under JSON format')
    })
  },

  async exportSaveCanRetryAfterFailure() {
    const writes: Array<{ content: string; name: string }> = []
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    await mount({
      json: async () => ({ version: 1, nodes: [], links: [] }),
      saveFile: async (content: string, name: string) => {
        writes.push({ content, name })
        if (writes.length === 1) throw new Error('ENOSPC')
        await pending
        return { saved: true }
      },
    }, async container => {
      await click(container.querySelectorAll<HTMLInputElement>('[name="export-format"]')[1])
      await click(button(container, common.actions.export))
      await click(button(container, labels.saveToFile))
      assert(container.querySelector('[role=alert]')?.textContent?.includes('ENOSPC'), 'write failure hidden')
      await click(button(container, labels.saveToFile))
      const [md, json] = container.querySelectorAll<HTMLInputElement>('[name="export-format"]')
      await click(md)
      assert(json.checked && button(container, common.actions.export).disabled, 'changed format during save')
      await act(async () => finish())
      assert(!container.querySelector('[role=alert]') && button(container, labels.saved), 'retry failed')
      assert(writes.length === 2 && writes[1].name.endsWith('.json') && writes[0].content === writes[1].content &&
        JSON.parse(writes[1].content).version === 1, 'wrong format or stale retry')
    })
  },
}
