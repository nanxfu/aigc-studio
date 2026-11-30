/** Deterministic simulated 1s rendering; verify busy pointer updates never form an old-frame backlog. */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { createLatestPreviewQueue } from './latest-preview-queue.mjs'

class Clock {
  time = 0
  nextId = 0
  timers = new Map()
  now = () => this.time
  setTimeout = (callback, delay) => { const id = ++this.nextId; this.timers.set(id, { time: this.time + delay, callback }); return id }
  clearTimeout = id => this.timers.delete(id)
  async advance(target) {
    assert.ok(target >= this.time)
    for (;;) {
      const entry = [...this.timers].sort((a, b) => a[1].time - b[1].time || a[0] - b[0])[0]
      if (!entry || entry[1].time > target) break
      this.time = entry[1].time; this.timers.delete(entry[0]); entry[1].callback()
      for (let i = 0; i < 6; i++) await Promise.resolve()
    }
    this.time = target
    for (let i = 0; i < 6; i++) await Promise.resolve()
  }
}
const scenarios = []
function fixture() {
  const clock = new Clock(), started = [], published = [], errors = []
  let concurrent = 0, maximumConcurrent = 0, uiUpdates = 0
  const queue = createLatestPreviewQueue({ clock,
    render(value, context) {
      concurrent++; maximumConcurrent = Math.max(maximumConcurrent, concurrent)
      started.push({ value, context, at: clock.now() })
      return new Promise((resolve, reject) => clock.setTimeout(() => { concurrent--; value === 'failure' ? reject(new Error('expected failure')) : resolve(value) }, 1000))
    },
    publish(value, request) { published.push({ value, context: request.context, at: clock.now() }) },
    onError(error) { errors.push(error.message) },
  })
  return { clock, queue, started, published, errors, request(value, context) { uiUpdates++; queue.request(value, context) }, get updates() { return uiUpdates }, get maximumConcurrent() { return maximumConcurrent } }
}
{
  const f = fixture()
  for (let i = 0; i < 50; i++) { await f.clock.advance(i * 20); f.request(i, 'portrait') }
  f.queue.flush()
  await f.clock.advance(4000)
  assert.equal(f.updates, 50)
  assert.equal(f.maximumConcurrent, 1)
  assert.equal(f.started.length, 2)
  assert.deepEqual(f.published.map(p => p.value), [49])
  scenarios.push({ name: '50 fast inputs, 1s render', uiUpdates: f.updates, computeCalls: f.started.length, maximumConcurrent: f.maximumConcurrent, started: f.started, published: f.published, simulatedFinalInputToResultMs: f.published[0].at - 980 })
}
{
  const f = fixture()
  f.request(1, 'old-image'); f.queue.flush(); await f.clock.advance(0)
  await f.clock.advance(100); f.queue.cancel(); f.request(2, 'new-image'); f.queue.flush()
  await f.clock.advance(2500)
  assert.deepEqual(f.published.map(p => p.context), ['new-image'])
  assert.equal(f.maximumConcurrent, 1)
  scenarios.push({ name: 'switch source during rendering', started: f.started, published: f.published })
}
{
  const f = fixture()
  f.request('failure'); f.queue.flush(); await f.clock.advance(1100)
  f.request('recovered'); f.queue.flush(); await f.clock.advance(2300)
  assert.deepEqual(f.errors, ['expected failure'])
  assert.deepEqual(f.published.map(p => p.value), ['recovered'])
  f.request('disposed'); f.queue.dispose(); await f.clock.advance(5000)
  assert.equal(f.started.length, 2)
  scenarios.push({ name: 'error recovery and dispose', errors: f.errors, published: f.published })
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.join(root, '.tmp/relight-normal-diagnostics-2026-11-29')
await mkdir(out, { recursive: true })
await writeFile(path.join(out, 'queue-report.json'), JSON.stringify({ verified: true, clock: 'deterministic simulated time; no real GPU/UI latency claim', debounceMs: 250, minIntervalMs: 1000, maxWaitMs: 600, scenarios }, null, 2))
console.log(JSON.stringify({ verified: true, scenarios }))
