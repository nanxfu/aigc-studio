import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

import { createLocalGpuSetup } from '../server/local-gpu/setup.js'
import { createLocalGpuBridge } from '../server/local-gpu/bridge.js'
import { createJobRoutes } from '../server/routes/jobs.js'
import { createTestPng } from './helpers/image-fixture.mjs'
import { JobQueue } from '../server/jobs/queue.js'
import { LOCAL_GPU_ENGINE, LOCAL_GPU_ENGINE_MARKER } from '../shared/local-gpu-assets.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const tick = () => new Promise(done => setImmediate(done))
async function until(predicate) {
  for (let n = 0; n < 300; n++) { if (await predicate()) return; await new Promise(done => setTimeout(done, 5)) }
  throw new Error('test condition did not settle')
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'aigc-model-preparation-'))
  const engine = join(root, 'engine'), models = join(root, 'models')
  await mkdir(engine); await mkdir(models)
  for (const file of ['sd-server.exe', 'ggml-base.dll', 'ggml-vulkan.dll', 'ggml.dll', 'stable-diffusion.dll', 'stable-diffusion.cpp.txt']) await writeFile(join(engine, file), 'engine')
  await writeFile(join(engine, LOCAL_GPU_ENGINE_MARKER), LOCAL_GPU_ENGINE.sha256)
  const assets = Object.fromEntries(['biglust-v16', 'lustify-endgame-dmd2', 'lustify-endgame-dmd2::quality-q8'].map(id => {
    const text = `fixture:${id}`, bytes = Buffer.byteLength(text)
    return [id, { id, available: true, bytes, files: [{ key: 'modelPath', file: id.replace('::', '-') + '.gguf', bytes,
      sha256: createHash('sha256').update(text).digest('hex'), url: `https://example.invalid/${encodeURIComponent(id)}`, text }] }]
  }))
  const downloads = [], generated = [], sessions = [], queues = []
  let downloadHook = async () => {}
  const setup = createLocalGpuSetup({ appConfig: { root }, localModels: { effectiveDir: () => models },
    env: { AIGC_STUDIO_BUNDLED_SD_DIR: engine }, platform: 'win32', arch: 'x64', modelAssets: assets,
    detectNvidia: async () => false, diskInfo: async () => ({ bavail: 1000000, bsize: 4096 }),
    listDevices: async () => ({ ok: true, devices: [{ id: 'Vulkan0', name: 'fixture', backend: 'vulkan' }] }),
    download: async (_ctx, url, options) => {
      const file = Object.values(assets).flatMap(asset => asset.files).find(file => file.url === url)
      downloads.push(file.file)
      await downloadHook(file)
      await writeFile(options.destPath, file.text)
      options.onProgress?.(file.bytes)
      return { bytes: file.bytes, sha256: file.sha256 }
    },
  })
  const session = { isReady: true, stoppedByUser: false,
    snapshot: () => ({ state: 'ready', provider: 'local-gpu', device: 'fixture' }),
    connection: () => ({ endpoint: 'http://127.0.0.1:1', token: 'fixture' }),
    start: async (...args) => { sessions.push(args) },
  }
  function makeQueue({ persistence = false, isLocalGpuModelReady } = {}) {
    const queue = new JobQueue({ ctx: { get: name => name === 'workingDirectory' ? { defaultDirectory: root } : null }, session, defaultPreset: 'biglust-v16', options: {
      provider: 'local-gpu', persistence, maxAttempts: 1,
      ...(typeof isLocalGpuModelReady === 'function' ? { isLocalGpuModelReady } : {}),
      prepareLocalGpuModel: (...args) => setup.ensure(...args),
    } })
    queue.generate = async job => { generated.push({ id: job.id, prompt: job.params.prompt, presetId: job.presetId, variantId: job.variantId }); return { results: [], modelId: job.presetId } }
    queue.persistResult = async job => { job.status = 'done'; job.finishedAt = new Date().toISOString() }
    queue.cleanupArtifacts = async () => {}
    queues.push(queue)
    return queue
  }
  return { root, setup, downloads, generated, sessions, makeQueue, setDownloadHook: fn => { downloadHook = fn }, async close() {
    for (const queue of queues) queue.dispose()
    await setup.dispose()
    const target = resolve(root)
    assert.ok(target.startsWith(resolve(tmpdir()) + sep) && target.includes('aigc-model-preparation-'))
    await rm(target, { recursive: true, force: true })
  } }
}

await check('缺模型立即得到任务ID，下载校验后续跑原始快照，同版本批次不重复下载', async () => {
  const f = await fixture(), gate = deferred()
  try {
    f.setDownloadHook(() => gate.promise)
    const queue = f.makeQueue()
    const request = { prompt: 'original mountain lake', presetId: 'biglust-v16', count: 1 }
    const first = queue.submit(request), second = queue.submit({ ...request, prompt: 'second photo' })
    assert.equal(first.ok, true); assert.ok(first.job.id)
    request.prompt = 'changed form'; request.presetId = 'lustify-endgame-dmd2'
    await until(() => f.downloads.length === 1)
    assert.equal(queue.get(first.job.id).stageCode, 'preparing-model')
    assert.equal(f.generated.length, 0)
    assert.equal(queue.get(second.job.id).status, 'queued')
    gate.resolve()
    await until(() => queue.get(second.job.id).status === 'done')
    assert.equal(f.downloads.length, 1)
    assert.deepEqual(f.generated.map(job => job.prompt), ['original mountain lake', 'second photo'])
    assert.ok(f.generated.every(job => job.presetId === 'biglust-v16'))
    assert.equal(new Set(f.generated.map(job => job.id)).size, 2)
  } finally { gate.resolve(); await f.close() }
})

await check('取消等待模型的任务立即释放位置，共享下载继续，取消任务绝不迟到生成', async () => {
  const f = await fixture(), gate = deferred()
  try {
    f.setDownloadHook(() => gate.promise)
    const queue = f.makeQueue()
    const first = queue.submit({ prompt: 'cancel this', presetId: 'biglust-v16' })
    await until(() => f.downloads.length === 1)
    const next = queue.submit({ prompt: 'keep this', presetId: 'biglust-v16' })
    assert.equal(queue.cancel(first.job.id).job.status, 'cancelled')
    gate.resolve()
    await until(() => queue.get(next.job.id).status === 'done')
    assert.deepEqual(f.generated.map(job => job.id), [next.job.id])
    assert.equal(f.downloads.length, 1)
  } finally { gate.resolve(); await f.close() }
})

await check('质量Q8已下载仍准备独立极速Q8；等待另一模型下载后自动继续', async () => {
  const f = await fixture(), gate = deferred()
  try {
    await f.setup.ensure('lustify-endgame-dmd2', 'quality-q8')
    f.setDownloadHook(file => file.file.startsWith('biglust') ? gate.promise : Promise.resolve())
    await f.setup.start('biglust-v16')
    await until(() => f.downloads.length === 2)
    const queue = f.makeQueue()
    const submitted = queue.submit({ prompt: 'a ceramic mug', presetId: 'lustify-endgame-dmd2', variantId: 'full', steps: 6, cfg: 1.5 })
    await until(() => queue.get(submitted.job.id).modelPreparation?.phase === 'waiting')
    assert.equal(f.generated.length, 0)
    gate.resolve()
    await until(() => queue.get(submitted.job.id).status === 'done')
    assert.equal(f.downloads.length, 3)
    assert.equal(f.generated[0].variantId, 'full')
  } finally { gate.resolve(); await f.close() }
})

await check('下载失败保留失败任务，重试按原参数准备且仅生成一次', async () => {
  const f = await fixture()
  try {
    f.setDownloadHook(async () => { throw new Error('fixture download interrupted') })
    const queue = f.makeQueue()
    const first = queue.submit({ prompt: 'retry original photo', presetId: 'biglust-v16' })
    await until(() => queue.get(first.job.id).status === 'failed')
    assert.equal(queue.get(first.job.id).error.code, 'local_model_prepare_failed')
    f.setDownloadHook(async () => {})
    const retry = queue.retry(first.job.id)
    await until(() => queue.get(retry.job.id).status === 'done')
    assert.deepEqual(f.generated.map(job => job.prompt), ['retry original photo'])
  } finally { await f.close() }
})

await check('重启后恢复等待模型的请求快照，确认恢复后按原版本继续', async () => {
  const f = await fixture(), gate = deferred()
  try {
    f.setDownloadHook(() => gate.promise)
    const firstQueue = f.makeQueue({ persistence: true })
    const first = firstQueue.submit({ prompt: 'survive restart', presetId: 'biglust-v16' })
    await until(() => f.downloads.length === 1)
    firstQueue.dispose()
    const restored = f.makeQueue({ persistence: true })
    assert.equal(restored.get(first.job.id).status, 'queued')
    assert.equal(restored.queueStats().recoverableCount, 1)
    assert.equal(restored.queueStats().paused, true)
    gate.resolve()
    assert.equal(restored.recovery({ action: 'resume' }).ok, true)
    await until(() => restored.get(first.job.id).status === 'done')
    assert.deepEqual(f.generated.map(job => job.prompt), ['survive restart'])
  } finally { gate.resolve(); await f.close() }
})

await check('真实HTTP生成入口→下载校验→本机协议桥→PNG落盘，参数与版本一致', async () => {
  const f = await fixture(), sampling = []
  const png = createTestPng(64, 64).toString('base64')
  const runtime = {
    info: () => ({}), health: async () => ({ ok: true, phase: 'ready' }),
    submit: async request => { sampling.push(request.sample_params); return { id: 'sd-fixture' } },
    job: async () => ({ status: 'completed', result: { images: [{ b64_json: png }] } }),
  }
  const bridge = createLocalGpuBridge({ runtime, config: {}, token: 'model-preparation-test',
    resolveModel: () => ({ presetId: 'lustify-endgame-dmd2', modelPath: join(f.root, 'models', 'lustify-endgame-dmd2.gguf') }),
  })
  let server, queue
  try {
    const endpoint = await bridge.start()
    const ctx = { get: name => name === 'workingDirectory' ? { defaultDirectory: f.root } : null }
    const session = { isReady: true, snapshot: () => ({ state: 'ready', provider: 'local-gpu' }), connection: () => ({ endpoint, token: 'model-preparation-test' }) }
    queue = new JobQueue({ ctx, session, defaultPreset: 'lustify-endgame-dmd2', options: {
      provider: 'local-gpu', pollMs: 5, prepareLocalGpuModel: (...args) => f.setup.ensure(...args),
    } })
    const route = createJobRoutes({ ctx, queue }).find(route => route.name === 'generate')
    server = createServer((req, res) => route.handler(req, res))
    await new Promise(done => server.listen(0, '127.0.0.1', done))
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      prompt: 'a ceramic mug', presetId: 'lustify-endgame-dmd2', variantId: 'full', count: 1, width: 512, height: 512, steps: 6, cfg: 1.5,
    }) })
    assert.equal(response.status, 200)
    const submitted = await response.json()
    const result = await queue.waitFor(submitted.id, 5)
    assert.equal(result.status, 'done', JSON.stringify(result.error))
    assert.equal(f.downloads.length, 1)
    assert.equal(sampling.length, 1)
    assert.equal(sampling[0].sample_method, 'lcm')
    assert.equal(sampling[0].sample_steps, 6)
    assert.equal(sampling[0].guidance.txt_cfg, 1.5)
    assert.equal(result.variantId, 'full')
    assert.equal(result.output.images.length, 1)
  } finally {
    queue?.dispose()
    if (server) await new Promise(done => server.close(done))
    await bridge.stop()
    await f.close()
  }
})

await check('磁盘已有完整校验文件但未登记进 local-gpu.json 时，直接登记放行且不阻塞也不打断其他模型的下载', async () => {
  const f = await fixture(), gate = deferred()
  try {
    // 模拟磁盘上早就存在完整校验通过的 lustify 极速文件，但 local-gpu.json 尚未登记它
    const text = 'fixture:lustify-endgame-dmd2'
    await writeFile(join(f.root, 'models', 'lustify-endgame-dmd2.gguf'), text)
    f.setDownloadHook(file => file.file.startsWith('biglust') ? gate.promise : Promise.resolve())
    await f.setup.start('biglust-v16')
    await until(() => f.downloads.length === 1)
    const queue = f.makeQueue()
    const submitted = queue.submit({ prompt: 'disk ready fast', presetId: 'lustify-endgame-dmd2', variantId: 'full', steps: 6, cfg: 1.5 })
    await until(() => queue.get(submitted.job.id).status === 'done')
    assert.equal(f.downloads.length, 1, '不应触发重复下载')
    assert.equal(f.generated.length, 1)
    assert.equal(f.generated[0].variantId, 'full')
    assert.equal(f.setup.busy(), true, '另一个模型的下载应继续保持进行中')
    gate.resolve()
    await until(() => !f.setup.busy())
  } finally { gate.resolve(); await f.close() }
})

await check('下载未就绪模型时提交已就绪模型任务，不等待下载完成直接先出图', async () => {
  const f = await fixture(), gate = deferred()
  try {
    await f.setup.ensure('lustify-endgame-dmd2', 'full')
    const readyPresets = new Set(['lustify-endgame-dmd2'])
    f.setDownloadHook(file => file.file.startsWith('biglust') ? gate.promise : Promise.resolve())
    const queue = f.makeQueue({ isLocalGpuModelReady: presetId => readyPresets.has(presetId) })
    const downloadingJob = queue.submit({ prompt: 'waiting download', presetId: 'biglust-v16' })
    await until(() => queue.get(downloadingJob.job.id).stageCode === 'preparing-model')
    const readyJob = queue.submit({ prompt: 'already downloaded', presetId: 'lustify-endgame-dmd2', variantId: 'full' })
    await until(() => queue.get(readyJob.job.id).status === 'done')
    assert.equal(queue.get(downloadingJob.job.id).stageCode, 'preparing-model')
    assert.deepEqual(f.generated.map(job => job.id), [readyJob.job.id])
    gate.resolve()
    readyPresets.add('biglust-v16')
    await until(() => queue.get(downloadingJob.job.id).status === 'done')
    assert.deepEqual(f.generated.map(job => job.id), [readyJob.job.id, downloadingJob.job.id])
  } finally { gate.resolve(); await f.close() }
})

summary()
