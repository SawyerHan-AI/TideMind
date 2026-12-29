import { act } from '../../client/node_modules/react/index.js'
import { createRoot } from '../../client/node_modules/react-dom/client.js'
import i18n from '../../client/node_modules/i18next/dist/esm/i18next.js'
import { initReactI18next } from '../../client/node_modules/react-i18next/dist/es/index.js'
import { MemoryRouter, useNavigate } from '../../client/node_modules/react-router-dom/dist/index.mjs'
import common from '../../client/src/locales/en/common.json'
import constants from '../../client/src/locales/en/constants.json'
import explorer from '../../client/src/locales/en/explorer.json'
import { TimelineExpanded } from '../../client/src/components/timeline/TimelineExpanded'
import { BrainExplorer } from '../../client/src/pages/BrainExplorer'
import { DataChangeProvider } from '../../client/src/contexts/DataChangeContext'

async function checkExplorer() {
  await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { common, constants, explorer } } })
  Object.assign(window, { IS_REACT_ACT_ENVIRONMENT: true })
  const failures: string[] = []
  const check = (ok: unknown, label: string) => { if (!ok) failures.push(label) }
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  const update = async (fn: () => void) => { await act(async () => { fn() }); await frame(); await frame() }
  const button = (label: string) => [...document.querySelectorAll('button')].find(el => el.textContent === label)!
  const select = (first: string) => [...document.querySelectorAll('select')].find(el => el.options[0].text === first)
  const choose = (first: string, value: string) => update(() => {
    const el = select(first)!
    el.value = value
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })

  const calls: Array<{ tags?: string; type?: string | null; offset: number }> = []
  const details: string[] = []
  let navigate!: ReturnType<typeof useNavigate>
  function App() { navigate = useNavigate(); return <BrainExplorer /> }
  const nodes = ['first', 'second', 'hidden'].map((id, i) => ({
    id, fx: 100 + i * 120, fy: 180, title: id, content: i === 1 ? '' : id,
    heat: 1, connectivity: [0.8, 0.4, 0][i], created: '2026-01-01T00:00:00Z',
  }))
  const links = [{ id: 'edge', from_id: 'first', to_id: 'second', relation: [], strength: 1 }]
  let publish!: (payload: { scopes: string[] }) => void
  let resolvePath!: (data: { path: string[] }) => void
  let graph = { nodes, links }
  let total = 31
  let invalidFilter = false
  Object.assign(window, { api: {
    onDataChanged: (fn: typeof publish) => { publish = fn; return () => {} },
    nodes: {
      tags: async () => [{ tag: 'core', count: 1, isCore: true }],
      list: async (filter: typeof calls[number]) => {
        calls.push(filter)
        return { nodes: filter.offset < total ? [nodes[0]] : [], total }
      },
      get: async (id: string) => { details.push(id); return null },
      graph: async () => invalidFilter ? { success: false, error: 'invalid_arguments' } : graph,
      structureHoles: async () => [{ nodeA: 'first', nodeB: 'hidden' }],
      path: () => new Promise(resolve => { resolvePath = resolve }),
    },
  } })
  const root = createRoot(document.getElementById('root')!)
  await update(() => root.render(<MemoryRouter initialEntries={['/knowledge?tag=legacy']}>
    <DataChangeProvider><App /></DataChangeProvider>
  </MemoryRouter>))
  check(select('All Tags')?.value === 'legacy', 'active non-core tag is hidden')
  await choose('All Types', 'record')
  await choose('All Types', '')
  check(calls.at(-1)?.type === undefined, 'clearing category passes invalid null to IPC')
  await choose('All Tags', 'core')
  await update(() => navigate('/knowledge'))
  check(!calls.at(-1)?.tags, 'removed URL tag still filters results')
  await update(() => document.querySelector<HTMLButtonElement>('button:has(.lucide-chevron-right)')!.click())
  check(calls.at(-1)?.offset === 30, 'second page unavailable')
  total = 30
  await update(() => publish({ scopes: ['nodes'] }))
  check(calls.at(-1)?.offset === 0, 'deleting last page strands user without pagination')
  await update(() => button('Graph').click())
  const before = calls.length
  await choose('All Types', 'record')
  check(calls.length === before, 'hidden list queried in graph mode')

  const canvas = document.querySelector('canvas')!
  const ctx = canvas.getContext('2d')!
  const arcs: number[] = [], labels: string[] = []
  let labelColor = ''
  let holeLines = 0
  const clearRect = ctx.clearRect.bind(ctx)
  ctx.clearRect = (...args) => { arcs.length = labels.length = holeLines = 0; clearRect(...args) }
  const arc = ctx.arc.bind(ctx)
  ctx.arc = (...args) => { arcs.push(args[2]); arc(...args) }
  const fillText = ctx.fillText.bind(ctx)
  ctx.fillText = (...args) => { labelColor = String(ctx.fillStyle); labels.push(args[0]); fillText(...args) }
  const stroke = ctx.stroke.bind(ctx)
  ctx.stroke = () => { if (ctx.getLineDash()[0] === 4) holeLines++; stroke() }
  const mouse = (type: string, x: number) => {
    const rect = canvas.getBoundingClientRect()
    canvas.dispatchEvent(new PointerEvent(type, {
      clientX: x + rect.left, clientY: 180 + rect.top, bubbles: true, view: window,
    }))
  }
  const click = (x: number) => update(() => { mouse('pointerdown', x); mouse('pointerup', x) })
  await click(100)
  check(details.at(-1) === 'first' && labels.includes('second'), 'empty-body tag has no label')
  document.documentElement.style.setProperty('--fg-primary', '#123456')
  await update(() => { document.documentElement.dataset.theme = 'light' })
  check(labelColor === '#123456', 'graph labels ignore the active theme')
  await update(() => button('1-hop').click())
  await update(() => button('Structure Holes').click())
  check(!arcs.includes(4) && !holeLines, 'hidden endpoint still draws recommendation')
  await click(340)
  check(!details.includes('hidden'), 'hidden node receives click')
  await click(100)
  graph = { nodes: [nodes[1]], links: [] }
  await update(() => publish({ scopes: ['nodes'] }))
  check(arcs.includes(4.8), 'out-of-view selection hides entire graph')
  graph = { nodes, links }
  await update(() => publish({ scopes: ['nodes'] }))
  await update(() => button('All').click())
  await update(() => button('Structure Holes').click())
  const slide = (value: string) => update(() => {
    const range = canvas.parentElement!.querySelector('input[type=range]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(range, value)
    range.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await slide('0.5')
  check(arcs.includes(5.6) && !arcs.includes(4.8), 'fractional connectivity filter ineffective')
  graph = { nodes: [nodes[2]], links: [] }
  await update(() => publish({ scopes: ['nodes'] }))
  check(arcs.includes(4), 'old threshold still hides every node after the slider is gone')
  graph = { nodes, links }
  await update(() => publish({ scopes: ['nodes'] }))
  await slide('0')
  await update(() => button('Path Discovery').click())
  await click(100)
  await click(220)
  await update(() => button('Path Discovery').click())
  await update(() => resolvePath({ path: ['first', 'second'] }))
  check(!arcs.includes(8.8), 'late path reappears after mode switched off')
  await update(() => { mouse('mousedown', 100); mouse('mousemove', 140); mouse('mouseup', 140) })
  check((canvas as any).__zoom.x === 0, 'dragging node pans graph')
  await update(() => { mouse('mousedown', 500); mouse('mousemove', 550); mouse('mouseup', 550) })
  check((canvas as any).__zoom.x === 50, 'background pan broken')
  invalidFilter = true
  await update(() => publish({ scopes: ['nodes'] }))
  check(document.body.textContent?.includes(common.errors.somethingWentWrong), 'invalid graph response crashes or remains loading')
  invalidFilter = false
  await update(() => publish({ scopes: ['nodes'] }))
  check(!document.body.textContent?.includes(common.errors.somethingWentWrong), 'graph cannot recover from invalid response')
  await update(() => root.render(<TimelineExpanded event={{
    id: 1, type: 'memory', subtype: 'digest', source: 'operation', actor: 'agent', important: 0,
    title: 'digest', detail: 'null', node_ids: '{"legacy":true}', created: nodes[0].created,
  }} onNodeClick={() => {}} />))
  await update(() => root.render(<TimelineExpanded event={{
    id: 2, type: 'output', subtype: 'reconsolidation', source: 'timeline', actor: 'brain', important: 0,
    title: 'summary', detail: '{"node_id":2,"content":{"legacy":true}}', node_ids: '[null,42]', created: nodes[0].created,
  }} onNodeClick={() => {}} />))
  await act(async () => root.unmount())
  return failures
}

Object.assign(window, { explorerFailures: checkExplorer().catch(error => [String(error.stack)]) })
