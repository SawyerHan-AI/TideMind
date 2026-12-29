// This entry is bundled with the measured revision's actual GraphView and hooks.
import { createRoot } from 'react-dom/client'
import { GraphView } from 'client/src/components/explorer/GraphView'
import { DataChangeProvider } from 'client/src/contexts/DataChangeContext'
import { loadLocaleNamespaces } from 'client/src/lib/i18n'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function measure() {
  await loadLocaleNamespaces('en')
  const proto = CanvasRenderingContext2D.prototype
  const { stroke, setLineDash, restore } = proto
  let strokes = 0
  let drawingHoles = false
  let lines = 0
  let firstFrame = 0
  let started = 0
  let complete

  proto.setLineDash = function (dash) {
    drawingHoles = dash.length === 2 && dash[0] === 4 && dash[1] === 4 && this.lineWidth === 1.5
    return setLineDash.call(this, dash)
  }
  proto.stroke = function (...args) {
    strokes++
    if (drawingHoles && complete) lines++
    return stroke.apply(this, args)
  }
  proto.restore = function () {
    const result = restore.call(this)
    if (strokes > 100 && !firstFrame) firstFrame = performance.now()
    if (complete && lines) {
      complete({ elapsedMs: performance.now() - started, drawnLines: lines })
      complete = undefined
    }
    return result
  }
  const mounted = performance.now()
  createRoot(document.getElementById('root')).render(
    <DataChangeProvider>
      <GraphView filter={{ graphLimit: 500 }} selectedId={null} onSelect={() => {}} />
    </DataChangeProvider>,
  )
  while (!firstFrame) {
    if (performance.now() - mounted > 15000) throw Error('Graph did not draw')
    await wait(20)
  }
  const button = [...document.querySelectorAll('button')].find(el => el.textContent.includes('Structure Holes'))
  if (!button) throw Error('Structure Holes button missing')
  // Measure a click on an open graph after the initial layout, with no cached recommendations.
  await wait(5500)
  const samples = []
  for (let i = 0; i < window.api.runs; i++) {
    await window.api.reset()
    const sample = await new Promise(resolve => {
      complete = resolve
      lines = 0
      started = performance.now()
      button.click()
    })
    samples.push(sample)
    button.click()
    await wait(200)
  }
  window.api.finish({ firstGraphMs: firstFrame - mounted, samples })
}
measure().catch(error => window.api.finish({ error: String(error) }))
