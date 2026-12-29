/** Verify paired synthetic measurements. No release gates are changed by this script. */
import assert from 'node:assert/strict'
import fs from 'node:fs'

if (!process.argv[2]) throw Error('Expected a comparison JSON file')
const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const timings = []
function compare(label, before, after) {
  assert.ok([before, after].every(n => Number.isFinite(n) && n > 0), label)
  timings.push({ label, beforeMs: +before.toFixed(3), afterMs: +after.toFixed(3), speedup: +(before / after).toFixed(2) })
}
function median(samples) {
  assert.ok(samples.length)
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const { graph, local, maintenance, freshTags, vectors, downlink } = data
const base = graph.before[0]
assert.match(base.hashes[0], /^[0-9a-f]{64}$/)
assert.equal(graph.before.length, graph.after.length)
for (const run of [...graph.before, ...graph.after]) {
  assert.deepEqual(run.fixture, base.fixture)
  assert.equal(run.electron, base.electron)
  assert.equal(run.samples.length, 5)
  assert.equal(run.hashes.length, run.samples.length)
  assert.equal(run.medianMs, median(run.samples.map(sample => sample.elapsedMs)))
  assert.ok(run.samples.every(sample => sample.drawnLines === 10))
  assert.ok(run.hashes.every(hash => hash === base.hashes[0]))
}
const graphTime = runs => median(runs.flatMap(run => run.samples.map(sample => sample.elapsedMs)))
compare('graph click to canvas', graphTime(graph.before), graphTime(graph.after))
const tied = data.tiedGraph
for (const run of [tied.interim, ...tied.after]) {
  for (const key of ['count', 'pairCount', 'limit', 'outputsSha256']) {
    assert.equal(run[key], tied.before[key], key)
  }
}
compare('tied graph computation', tied.before.elapsedMs, median(tied.after.map(run => run.elapsedMs)))
for (const pair of [local, maintenance, vectors]) {
  assert.deepEqual(pair.before.fixture, pair.after.fixture)
  assert.deepEqual(Object.keys(pair.before.results), Object.keys(pair.after.results))
  for (const [key, before] of Object.entries(pair.before.results)) {
    const after = pair.after.results[key]
    const { samplesMs, medianMs, ...outputs } = before
    const { samplesMs: newSamples, medianMs: newMedian, ...newOutputs } = after
    assert.ok(Object.keys(outputs).length > 0)
    assert.deepEqual(newOutputs, outputs, key)
    assert.equal(samplesMs.length, newSamples.length)
    assert.equal(median(samplesMs), medianMs)
    assert.equal(median(newSamples), newMedian)
    compare(key, medianMs, newMedian)
  }
}
assert.equal(local.before.decayHash, local.after.decayHash)
assert.equal(maintenance.before.linksSha256, maintenance.after.linksSha256)
assert.equal(freshTags.before.hash, freshTags.after.hash)
assert.deepEqual(freshTags.before.runs.map(x => x.result), freshTags.after.runs.map(x => x.result))
assert.equal(downlink.before.rowsSha256, downlink.after.rowsSha256)
for (const key of ['nodes', 'links', 'batch']) assert.equal(downlink.before[key], downlink.after[key])
for (const key of ['initial', 'replay']) {
  compare('downlink ' + key, median(downlink.before.samples[key]), median(downlink.after.samples[key]))
}
assert.deepEqual(data.ipcParity.errors, {})
const phases = data.databaseReopen.report
assert.deepEqual(phases.map(p => p.phase), ['baseline', 'current', 'baseline-reopen'])
for (const phase of phases) {
  assert.equal(phase.check, 'ok')
  assert.equal(phase.fk, 0)
  assert.equal(phase.version, phases[0].version)
  assert.equal(phase.aggregate, phases[0].aggregate)
  assert.deepEqual(phase.changed, [])
}
console.table(timings)
