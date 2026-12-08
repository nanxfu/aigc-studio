import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { JobQueue } from '../server/jobs/queue.js'
import { isTransientError, laneOf, pickNext } from '../server/jobs/scheduler.js'
import { createJobRoutes } from '../server/routes/jobs.js'
import { normalizeControl } from '../server/jobs/validator.js'
import { deflateSync } from 'node:zlib'
import { LIMITS } from '../shared/contract.js'
import { controlSourceOf, controlStateOf, isControlImageSource } from '../web/logic/control.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const root = await mkdtemp(join(tmpdir(), 'queue-upgrade-'))
const queues = []
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes }); return { promise, resolve } }
const tick = () => new Promise(resolve => setImmediate(resolve))
const waitUntil = async (predicate, label) => {
  const deadline = Date.now() + 1500
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(label)
}
function session(provider = 'kaggle') {
  return { snapshot: () => ({ state: 'ready', provider }), isReady: true,
    connection: () => ({ endpoint: 'http://127.0.0.1:1', token: 'test' }), start: async () => { throw Error('Unexpected session start') } }
}
function queue(options = {}, ctx = { get: () => ({ defaultDirectory: root }) }, engine = session()) {
  const value = new JobQueue({ ctx, session: engine, defaultPreset: 'sdxl-lightning', options: {
    retryDelaysMs: [5, 5], localWorkshop: { run: async () => ({ results: [] }) }, ...options,
  } })
  queues.push(value)
  return value
}
const submit = (q, prompt, extra = {}) => {
  const result = q.submit({ prompt, ...extra })
  assert.ok(result.ok, result.message)
  return result.job
}


function makePngBase64(width, height, colorType = 2) {
  function crc32(buf) {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
    return (c ^ 0xffffffff) >>> 0
  }
  function chunk(type, data) {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 4, 'ascii')
    data.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = colorType
  const channels = colorType === 6 ? 4 : 3
  const raw = Buffer.alloc((width * channels + 1) * height, 0)
  const idat = deflateSync(raw)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}
const PNG_128 = makePngBase64(128, 128)
const PNG_127x128 = makePngBase64(127, 128)
const PNG_128x127 = makePngBase64(128, 127)

await check('ControlNet 契约：depth 通过归一化，128px 下限、未知模式与非法 invert 被拒绝', async () => {
  // 结构控制有发版总闸；这一组断言的是「开启时」的归一化语义。
  const previousEnabled = LIMITS.controlEnabled
  LIMITS.controlEnabled = true
  try {
    const depth = normalizeControl({
      mode: 'depth',
      image: `data:image/png;base64,${PNG_128}`,
      strength: 0.65,
      end: 0.75,
      invert: false,
    })
    assert.equal(depth.ok, true, depth.message)
    assert.equal(depth.value.mode, 'depth')
    assert.equal(depth.value.strength, 0.65)
    assert.equal(depth.value.end, 0.75)
    assert.equal(depth.value.invert, false)

    const inverted = normalizeControl({
      mode: 'depth',
      image: `data:image/png;base64,${PNG_128}`,
      invert: true,
    })
    assert.equal(inverted.ok, true, inverted.message)
    assert.equal(inverted.value.invert, true)

    for (const tiny of [PNG, PNG_127x128, PNG_128x127]) {
      const rejected = normalizeControl({ mode: 'depth', image: `data:image/png;base64,${tiny}` })
      assert.equal(rejected.ok, false)
      assert.equal(rejected.code, 'invalid_request')
      assert.match(rejected.message, /128/)
    }

    const unknown = normalizeControl({ mode: 'openpose', image: `data:image/png;base64,${PNG_128}` })
    assert.equal(unknown.ok, false)
    assert.match(unknown.message, /depth/)

    const badInvert = normalizeControl({ mode: 'depth', image: `data:image/png;base64,${PNG_128}`, invert: 'yes' })
    assert.equal(badInvert.ok, false)
    assert.equal(badInvert.code, 'invalid_request')

    // 总闸关闭：任何来源携带 control 都在入队阶段被拒绝。
    LIMITS.controlEnabled = false
    const disabled = normalizeControl({
      mode: 'depth',
      image: `data:image/png;base64,${PNG_128}`,
    })
    assert.equal(disabled.ok, false)
    assert.equal(disabled.code, 'capability_missing')
  } finally {
    LIMITS.controlEnabled = previousEnabled
  }
})

await check('ControlNet 前端控制源清洗：过滤 workshop:* 非图片 URL 并回落到 image', async () => {
  const dataUrl = `data:image/png;base64,${PNG_128}`
  assert.equal(isControlImageSource('workshop:depth'), false)
  assert.equal(isControlImageSource('workshop:demo.png'), false)
  assert.equal(isControlImageSource(dataUrl), true)
  const cleaned = controlStateOf({ mode: 'depth', image: dataUrl, source: 'workshop:depth' })
  assert.equal(cleaned.source, '')
  assert.equal(controlSourceOf({ mode: 'depth', image: dataUrl, source: 'workshop:depth' }), dataUrl)
  const valid = controlStateOf({ mode: 'depth', image: dataUrl, source: dataUrl })
  assert.equal(valid.source, dataUrl)
})

try {
  await check('pause preserves running, resume dispatches and reorder validates queued only', async () => {
    const q = queue(), gate = deferred(), order = []
    q.runJob = async job => { order.push(job.params.prompt); job.status = 'running'; if (order.length === 1) await gate.promise; job.status = 'done' }
    const a = submit(q, 'A')
    q.control({ action: 'pause' })
    const b = submit(q, 'B'), c = submit(q, 'C'), d = submit(q, 'D')
    assert.equal(q.get(a.id).status, 'running')
    assert.equal(q.reorder({ id: a.id, action: 'top' }).ok, false)
    assert.ok(q.reorder({ id: d.id, action: 'top' }).ok)
    assert.ok(q.reorder({ id: c.id, action: 'move', beforeId: b.id }).ok)
    assert.deepEqual(q.pending.map(job => job.id), [d.id, c.id, b.id])
    gate.resolve(); await q.waitFor(a.id, 1); await tick()
    assert.deepEqual(order, ['A'])
    q.control({ action: 'resume' }); await q.waitFor(b.id, 1)
    assert.deepEqual(order, ['A', 'D', 'C', 'B'])
    q.dispose()
  })

  await check('retry copies immutable snapshot, count 4 kept 2 becomes count 2 seed +2', async () => {
    const q = queue(); q.control({ action: 'pause' })
    const original = submit(q, 'four', { count: 4, seed: 42, saveTo: 'deliver/four.png' })
    const job = q.jobs[0]; job.status = 'failed'; job.output = { images: [{ path: 'a' }, { path: 'b' }] }; q.dropFromPending(job)
    const result = q.retry(original.id)
    assert.ok(result.ok, result.message)
    assert.equal(result.job.params.count, 2); assert.equal(result.job.params.seed, 44)
    assert.equal(result.job.retryOf, original.id); assert.notEqual(result.job.id, original.id)
    q.jobs[1].params.prompt = 'mutated'
    assert.equal(job.params.prompt, 'four')
    assert.equal(q.retry(original.id, { remainingOnly: false }).job.params.count, 4)
    q.dispose()
  })

  await check('transient retry wakes waiters only at terminal, exhaustion and exclusions', async () => {
    const telemetry = []
    const q = queue({
      retryDelaysMs: [80, 5],
      onJobTelemetry: (event, payload) => telemetry.push({ event, ...payload }),
    })
    let attempts = 0
    q.runJob = async job => { attempts++; if (attempts === 1) throw Object.assign(Error('network error'), { code: 'ECONNRESET' }); job.status = 'done' }
    const a = submit(q, 'retry')
    await waitUntil(() => attempts === 1 && q.jobs[0].status === 'queued', '首轮失败后任务应进入待重试状态')
    assert.equal(q.jobs[0].error, null, '重试分支必须清空上一次错误')
    assert.equal(q.jobs[0].attempt, 2)
    assert.equal(telemetry.filter(item => item.event === 'generate_fail').length, 0, '待重试不能上报 generate_fail')
    const final = await q.waitFor(a.id, 1)
    assert.equal(final.status, 'done'); assert.equal(final.attempt, 2); assert.equal(attempts, 2)
    assert.equal(telemetry.filter(item => item.event === 'generate_fail').length, 0, '重试成功后仍不应上报失败')
    q.runJob = async () => { throw Object.assign(Error('HTTP 503'), { status: 503 }) }
    const b = submit(q, 'exhaust')
    const exhausted = await q.waitFor(b.id, 1)
    assert.equal(exhausted.status, 'failed'); assert.equal(q.get(b.id).attempt, 2)
    assert.ok(q.get(b.id).error, '重试耗尽后应保留最终错误')
    assert.equal(telemetry.filter(item => item.event === 'generate_fail').length, 1, '只有最终失败上报一次 generate_fail')
    for (const code of ['oom', 'stopped', 'cancelled', 'invalid_request', 'auth_required', 'image_api_unauthorized']) assert.equal(isTransientError({ code, message: 'HTTP 503' }), false)
    assert.equal(isTransientError({ code: 'image_api_failed', status: 429 }), true)
    q.dispose()
  })

  await check('generation timeout uses the job-specific budget', async () => {
    const q = queue()
    const job = {
      id: 'j_timeout', status: 'running', stage: '生成中', tool: 'upscale',
      provider: 'local-gpu', variantId: 'quality-q8', params: { count: 1 },
      reference: { imageB64: PNG }, attempt: 1, cancelRequested: false,
    }
    q.retainedResults = async () => []
    q.resolveReferencePayload = async () => ({ image_b64: PNG })
    q.resolveReferenceImagesPayload = async () => null
    q.remoteBinaryEnabled = () => false
    q.generationBudgetMs = value => (value === job ? 0 : 50_000)
    await assert.rejects(
      () => q.generate(job),
      error => error?.code === 'generate_timeout' && /超过 0 秒/.test(error.message),
      '超时文案必须使用传入 job 的预算',
    )
    q.dispose()
  })

  await check('four independent lanes enforce 1/1/2/3 concurrency while remote waits', async () => {
    const q = queue(); q.control({ action: 'pause' })
    const gate = deferred(), current = {}, peak = {}, started = []
    q.runJob = async job => {
      const lane = laneOf(job); current[lane] = (current[lane] ?? 0) + 1; peak[lane] = Math.max(peak[lane] ?? 0, current[lane])
      job.status = lane === 'remote-gpu' ? 'waiting-session' : 'running'; started.push(lane)
      await gate.promise; current[lane]--; job.status = 'done'
    }
    const jobs = Array.from({ length: 12 }, (_, i) => submit(q, `lane${i}`))
    q.jobs.forEach((job, i) => {
      if (i >= 1 && i <= 4) job.provider = 'cloud-api'
      if (i >= 5 && i <= 7) { job.tool = 'remove-bg'; job.execution = 'local' }
      if (i >= 8 && i <= 10) job.provider = 'local-gpu'
    })
    q.control({ action: 'resume' }); await tick()
    assert.deepEqual(peak, { 'remote-gpu': 1, 'local-gpu': 1, 'local-workshop': 2, 'cloud-api': 3 })
    assert.equal(started.length, 7)
    assert.equal(q.queueStats().lanes['cloud-api'].running.length, 3)
    gate.resolve(); await Promise.all(jobs.map(job => q.waitFor(job.id, 1)))
    assert.ok(q.jobs.every(job => job.status === 'done')); q.dispose()
  })

  await check('affinity picks A A B, explicit top priority picks A B A', async () => {
    for (const top of [false, true]) {
      const q = queue(); q.control({ action: 'pause' }); const order = []
      q.runJob = async job => { order.push(job.presetId); job.status = 'done' }
      const a = submit(q, 'A'), b = submit(q, 'B'), c = submit(q, 'A again')
      q.jobs[0].presetId = 'A'; q.jobs[1].presetId = 'B'; q.jobs[2].presetId = 'A'
      q.previousByLane.set('remote-gpu', { provider: 'kaggle', presetId: 'A' })
      q.primarySession.snapshot = () => ({ state: 'absent' })
      if (top) q.reorder({ id: b.id, action: 'top' })
      q.control({ action: 'resume' }); await Promise.all([a, b, c].map(job => q.waitFor(job.id, 1)))
      assert.deepEqual(order, top ? ['B', 'A', 'A'] : ['A', 'A', 'B']); q.dispose()
    }
    assert.equal(pickNext([], 'remote-gpu', { jobs: [] }), null)
    const controlJob = { id: 'c1', provider: 'local-gpu', presetId: 'sdxl', variantId: 'q8', status: 'queued', control: { mode: 'canny' }, params: { width: 1024, height: 1024 } }
    const plainJob = { id: 'p1', provider: 'local-gpu', presetId: 'sdxl', variantId: 'q8', status: 'queued', control: null, params: { width: 1024, height: 1024 } }
    assert.equal(
      pickNext([controlJob, plainJob], 'local-gpu', {
        jobs: [controlJob, plainJob],
        previous: { provider: 'local-gpu', presetId: 'sdxl', variantId: 'q8', hasControl: false, highResolution: false },
      })?.id,
      'p1',
    )
  })

  await check('snapshot restores image and mask paused, no session call until recovery resume', async () => {
    const directory = join(root, 'restart'); await mkdir(directory)
    const ctx = { get: () => ({ defaultDirectory: directory }) }
    const q = queue({ persistence: true }, ctx); q.control({ action: 'pause' })
    const a = submit(q, 'reference', { reference: { image: PNG, mask: PNG, strength: .8 } })
    q.dispose()
    const raw = await readFile(join(directory, '.aigc/queue-state.json'), 'utf8')
    assert.ok(!raw.includes(PNG)); assert.ok(raw.includes('queueBlob'))
    const snapshotEntries = await readdir(join(directory, '.aigc'))
    assert.deepEqual(
      snapshotEntries.filter(name => name.startsWith('queue-state.json.tmp-')),
      [],
      '原子快照不得残留临时文件',
    )
    let calls = 0
    const restored = queue({ persistence: true }, ctx)
    restored.runJob = async job => { calls++; assert.equal(job.reference.imageB64, PNG); assert.equal(job.reference.maskB64, PNG); job.status = 'done' }
    await restored.runNext(); assert.equal(calls, 0)
    assert.equal(restored.paused, true); assert.equal(restored.queueStats().recoverableCount, 1)
    assert.equal(restored.control({ action: 'resume' }).ok, false)
    restored.recovery({ action: 'resume' }); assert.equal((await restored.waitFor(a.id, 1)).status, 'done')
    restored.dispose()
    assert.deepEqual(await readdir(join(directory, '.aigc/queue-blobs')), [])
  })

  await check('discard removes blobs and workspace switching isolates snapshots', async () => {
    const first = join(root, 'first'), second = join(root, 'second')
    await mkdir(first); await mkdir(second)
    let directory = first
    const ctx = { get: () => ({ defaultDirectory: directory }) }
    const q = queue({ persistence: true }, ctx); q.control({ action: 'pause' }); const a = submit(q, 'first', { reference: { image: PNG } }); q.dispose()
    const restored = queue({ persistence: true }, ctx)
    restored.recovery({ action: 'discard' }); assert.equal(restored.get(a.id).status, 'cancelled')
    assert.deepEqual(await readdir(join(first, '.aigc/queue-blobs')), [])
    directory = second; restored.switchWorkspace(); assert.equal(restored.jobs.length, 0)
    restored.control({ action: 'pause' }); const b = submit(restored, 'second'); restored.cancel(b.id)
    directory = first; restored.switchWorkspace(); assert.ok(restored.get(a.id)); assert.equal(restored.get(b.id), null); restored.dispose()
  })

  await check('batch validates atomically, rejects cycles and resolves forward dependencies', async () => {
    const q = queue(); q.control({ action: 'pause' })
    assert.equal((await q.submitBatch({ items: [{ prompt: 'valid' }, { prompt: '' }] })).ok, false)
    assert.equal(q.jobs.length, 0)
    assert.equal((await q.submitBatch({ items: [{ prompt: 'a', dependsOnIndex: [1] }, { prompt: 'b', dependsOnIndex: [0] }] })).ok, false)
    assert.equal(q.jobs.length, 0)
    const result = await q.submitBatch({ groupLabel: 'forward', items: [{ prompt: 'later', dependsOnIndex: [1] }, { prompt: 'first' }] })
    assert.ok(result.ok, result.message); assert.equal(result.jobs[0].dependsOn[0], result.jobs[1].id)
    assert.equal(new Set(result.jobs.map(job => job.groupId)).size, 1); q.dispose()
  })

  await check('cross lane A→B→C binds output images and wakes cancelled downstream waiters', async () => {
    for (const fail of [false, true, 'cancel']) {
      const q = queue(); q.control({ action: 'pause' }); const order = [], gate = deferred()
      const result = await q.submitBatch({ groupLabel: 'pipeline', items: [
        { prompt: 'A' },
        { tool: 'remove-bg', execution: 'local', dependsOnIndex: [0], inputBinding: { referenceFromIndex: 0 } },
        { prompt: 'C', dependsOnIndex: [1], inputBinding: { referenceFromIndex: 1 } },
      ] })
      // Enable a fake workshop engine for admission, as production requires one.
      if (!result.ok) throw Error(result.message)
      q.jobs[0].provider = 'cloud-api'; q.jobs[1].execution = 'local'; q.jobs[1].provider = 'local-gpu'
      q.runJob = async job => {
        order.push(job.id)
        if (job.id === result.jobs[0].id) {
          if (fail === true) throw Object.assign(Error('bad parameters'), { code: 'invalid_request' })
          if (fail === 'cancel') { job.status = 'waiting-session'; await gate.promise; return }
        } else assert.equal(job.reference.path, `outputs/${job.dependsOn[0]}/01.png`)
        job.output = { images: [{ path: `outputs/${job.id}/01.png` }] }; job.status = 'done'
      }
      const waits = result.jobs.map(job => q.waitFor(job.id, 1))
      q.control({ action: 'resume' })
      if (fail === 'cancel') { q.cancel(result.jobs[0].id); gate.resolve() }
      const final = await Promise.all(waits)
      if (fail) {
        assert.equal(final[1].status, 'cancelled'); assert.equal(final[2].status, 'cancelled')
        assert.equal(final[2].upstreamError, fail === true ? 'upstream_failed' : 'upstream_cancelled')
        assert.equal(order.length, 1)
      } else { assert.ok(final.every(job => job.status === 'done')); assert.equal(order.length, 3) }
      q.dispose()
    }
  })

  await check('routes reject non-queued reorder with HTTP 400 and expose native retry', async () => {
    const q = queue(); q.control({ action: 'pause' })
    const a = submit(q, 'route'); q.jobs[0].status = 'done'; q.pending = []
    const routes = createJobRoutes({ queue: q, ctx: {}, log: {} })
    const req = (await import('node:stream')).Readable.from([Buffer.from(JSON.stringify({ id: a.id, action: 'top' }))]); req.headers = {}
    let body
    const res = { writeHead(code) { this.status = code }, end(value) { body = JSON.parse(value) } }
    await routes.find(route => route.name === 'job-reorder').handler(req, res)
    assert.equal(res.status, 400); assert.equal(body.error.code, 'invalid_request')
    q.dispose()
  })

  await check('execution contexts preserve separate GPU session connections across awaits', async () => {
    const remote = session('kaggle'), local = session('local-gpu'), gate = deferred(), seen = []
    remote.connection = () => ({ endpoint: 'remote', token: 'remote-secret' })
    local.connection = () => ({ endpoint: 'local', token: 'local-secret' })
    const q = queue({ getSessionForLane: lane => lane === 'local-gpu' ? local : remote, getLocalGpuPresets: () => ['sdxl-lightning'] }, undefined, remote)
    q.runJob = async job => {
      job.status = 'running'; const connection = q.session.connection().endpoint
      await gate.promise; assert.equal(q.session.connection().endpoint, connection)
      seen.push([job.provider, connection]); job.status = 'done'
    }
    const a = submit(q, 'remote'), b = submit(q, 'local', { provider: 'local-gpu' })
    await tick(); assert.equal(q.queueStats().lanes['local-gpu'].running.length, 1)
    gate.resolve(); await Promise.all([a, b].map(job => q.waitFor(job.id, 1)))
    assert.deepEqual(seen, [['kaggle', 'remote'], ['local-gpu', 'local']]); q.dispose()
  })

  await check('real generation retry keeps first two images and requests only remaining seeds', async () => {
    const q = queue(), seeds = []
    let failed = false
    q.runRemoteImage = async (_job, payload) => {
      const seed = payload.tasks[0].seed; seeds.push(seed)
      if (seed === 102 && !failed) { failed = true; throw Object.assign(Error('socket hang up'), { code: 'ECONNRESET' }) }
      return { results: [{ image_b64: PNG, seed, width: 1, height: 1 }], model_id: 'test' }
    }
    const a = submit(q, 'partial automatic retry', { count: 4, seed: 100 })
    const result = await q.waitFor(a.id, 2)
    assert.equal(result.status, 'done', JSON.stringify(result.error)); assert.equal(result.attempt, 2)
    assert.deepEqual(seeds, [100, 101, 102, 102, 103]); assert.equal(result.output.images.length, 4)
    assert.equal(result.error, null)
    for (const image of result.output.images) assert.ok((await readFile(join(root, image.path))).length)
    q.dispose()
  })

  await check('batch cancellation does not dispatch sibling queued tasks and cancel-pending preserves running', async () => {
    const q = queue(); q.control({ action: 'pause' }); let runs = 0
    q.runJob = async job => { runs++; job.status = 'done' }
    const result = await q.submitBatch({ items: [{ prompt: 'a' }, { prompt: 'b' }] })
    q.paused = false
    q.groupAction({ groupId: result.groupId, action: 'cancel' }); await tick()
    assert.equal(runs, 0); assert.ok(result.jobs.every(job => q.get(job.id).status === 'cancelled'))
    const gate = deferred()
    q.runJob = async job => { job.status = 'running'; await gate.promise; job.status = 'done' }
    const running = submit(q, 'running'); const pending = submit(q, 'pending')
    q.control({ action: 'cancel-pending' })
    assert.equal(q.get(running.id).status, 'running'); assert.equal(q.get(pending.id).status, 'cancelled')
    gate.resolve(); await q.waitFor(running.id, 1); q.dispose()
  })

  await check('recent list keeps complete batch membership when more than ten siblings finish', async () => {
    const q = queue(); q.control({ action: 'pause' })
    const result = await q.submitBatch({ items: Array.from({ length: 15 }, (_, i) => ({ prompt: `batch ${i}` })) })
    assert.ok(result.ok)
    for (const job of q.jobs.slice(0, 14)) { job.status = 'done'; q.dropFromPending(job) }
    assert.equal(q.list(10).length, 15)
    q.dispose()
  })

  await check('legacy bridge without seed records each submitted seed, preserving explicit zero', async () => {
    const q = queue(); let count = 0
    q.runRemoteImage = async () => ({ results: [{ image_b64: PNG, width: 1, height: 1,
      ...(count++ === 1 ? { seed: 0 } : {}) }], model_id: 'legacy-bridge' })
    const job = submit(q, 'legacy seed fallback', { count: 3, seed: 701 })
    const done = await q.waitFor(job.id, 2)
    assert.equal(done.status, 'done')
    assert.deepEqual(done.output.images.map(image => image.seed), [701, 0, 703])
    const meta = JSON.parse(await readFile(join(root, done.output.metaFile), 'utf8'))
    assert.deepEqual(meta.images.map(image => image.seed), [701, 0, 703]); q.dispose()
  })

  await check('cancelling the last recovered job clears auto-pause unless manually paused', async () => {
    const autoDir = join(root, 'recover-auto')
    await mkdir(autoDir)
    const autoCtx = { get: () => ({ defaultDirectory: autoDir }) }
    const q1 = queue({ persistence: true }, autoCtx)
    const gate = deferred()
    q1.runJob = async job => { job.status = 'running'; await gate.promise; job.status = 'done' }
    const a = submit(q1, 'in flight')
    const b = submit(q1, 'queued before restart')
    await tick()
    q1.dispose()
    gate.resolve()

    const restored1 = queue({ persistence: true }, autoCtx)
    assert.equal(restored1.paused, true)
    assert.equal(restored1.queueStats().recoverableCount, 2)
    restored1.cancel(a.id)
    assert.equal(restored1.queueStats().recoverableCount, 1)
    assert.equal(restored1.paused, true)
    restored1.cancel(b.id)
    assert.equal(restored1.queueStats().recoverableCount, 0)
    assert.equal(restored1.paused, false)
    let nextRuns = 0
    restored1.runJob = async job => { nextRuns++; job.status = 'done' }
    const c = submit(restored1, 'runs immediately after recovery cancelled')
    assert.equal((await restored1.waitFor(c.id, 1)).status, 'done')
    assert.equal(nextRuns, 1)
    restored1.dispose()

    const manualDir = join(root, 'recover-manual')
    await mkdir(manualDir)
    const manualCtx = { get: () => ({ defaultDirectory: manualDir }) }
    const q2 = queue({ persistence: true }, manualCtx)
    q2.control({ action: 'pause' })
    const m = submit(q2, 'manually paused before restart')
    q2.dispose()

    const restored2 = queue({ persistence: true }, manualCtx)
    assert.equal(restored2.paused, true)
    assert.equal(restored2.queueStats().recoverableCount, 1)
    restored2.cancel(m.id)
    assert.equal(restored2.queueStats().recoverableCount, 0)
    assert.equal(restored2.paused, true)
    restored2.dispose()
  })

  await check('video job preserves vastSelection across submission, snapshot restore, and dispatch', async () => {
    const videoDir = join(root, 'video-vast-selection')
    await mkdir(videoDir)
    const videoCtx = { get: () => ({ defaultDirectory: videoDir }) }
    let startedOpts = null
    const engine = {
      snapshot: () => ({ state: 'absent', provider: 'vast' }),
      isReady: false,
      connection: () => ({ endpoint: 'http://127.0.0.1:1', token: 'test' }),
      start: async (_presetId, opts) => {
        startedOpts = opts
        throw new Error('stop after capturing opts')
      },
    }
    const q1 = queue({ persistence: true }, videoCtx, engine)
    q1.control({ action: 'pause' })
    const res = await q1.submitPrepared({
      tool: 'video',
      provider: 'vast',
      presetId: 'ltx-2.5-nsfw',
      prompt: 'waves on a sunlit beach',
      videoMode: 'fast',
      duration: 5,
      resolution: '480p',
      ratio: '16:9',
      vastSelection: {
        offerIds: [202, 101],
        strict: false,
        candidates: [
          { offerId: 101, hostId: '11', gpuName: 'RTX 4090', vramGb: 24, dphTotal: 0.35 },
          { offerId: 202, hostId: '22', gpuName: 'RTX 5090', vramGb: 32, dphTotal: 0.45 },
        ],
      },
    })
    assert.ok(res.ok, res.message)
    assert.deepEqual(q1.jobs.find(item => item.id === res.job.id)?.vastSelection?.offerIds, [202, 101])
    q1.dispose()

    const restored = queue({ persistence: true }, videoCtx, engine)
    assert.deepEqual(restored.jobs.find(item => item.id === res.job.id)?.vastSelection?.offerIds, [202, 101])
    restored.recovery({ action: 'resume' })
    const finished = await restored.waitFor(res.job.id, 1)
    assert.equal(finished.status, 'failed')
    assert.deepEqual(startedOpts?.vastSelection?.offerIds, [202, 101])
    restored.dispose()
  })

  await check('all job tools preserve common scheduling fields across submit and persistence', async () => {
    const allDir = join(root, 'all-tools-common')
    await mkdir(allDir)
    const allCtx = { get: () => ({ defaultDirectory: allDir }) }
    const q = queue({ persistence: true }, allCtx)
    q.control({ action: 'pause' })
    const vastSelection = {
      offerIds: [303],
      strict: true,
      candidates: [{ offerId: 303, hostId: '33', gpuName: 'RTX 5090', vramGb: 32, dphTotal: 0.4 }],
    }
    const png256Rgba = makePngBase64(256, 256, 6)
    const requests = [
      { prompt: 'img job', provider: 'vast', autoStart: false, vastSelection },
      { tool: 'video', provider: 'vast', presetId: 'ltx-2.5-nsfw', prompt: 'vid job', videoMode: 'fast', duration: 5, resolution: '480p', ratio: '16:9', autoStart: false, vastSelection },
      { tool: 'mesh3d', provider: 'vast', reference: { image: png256Rgba }, autoStart: false, vastSelection },
      { tool: 'remove-bg', provider: 'vast', reference: { image: png256Rgba }, autoStart: false, vastSelection },
    ]
    const ids = []
    for (const req of requests) {
      const res = await q.submitPrepared(req, { source: 'mcp' })
      assert.ok(res.ok, res.message)
      ids.push(res.job.id)
      const internal = q.jobs.find(item => item.id === res.job.id)
      assert.equal(internal.source, 'mcp')
      assert.equal(internal.autoStart, false)
      assert.deepEqual(internal.vastSelection?.offerIds, [303])
    }
    q.dispose()

    const restored = queue({ persistence: true }, allCtx)
    for (const id of ids) {
      const internal = restored.jobs.find(item => item.id === id)
      assert.equal(internal.source, 'mcp')
      assert.equal(internal.autoStart, false)
      assert.deepEqual(internal.vastSelection?.offerIds, [303])
    }
    restored.dispose()
  })
} finally {
  for (const q of queues) q.dispose()
  await rm(root, { recursive: true, force: true })
}
summary()
