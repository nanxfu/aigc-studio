import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { ROUTES } from '../shared/contract.js'
import { PRESETS } from '../shared/models.js'
import { LOCAL_GPU_ENGINE_MARKER, localGpuEngineOf } from '../shared/local-gpu-assets.js'
import { createRuntimeEnvironment, remoteRuntimeEnvironment } from '../server/runtime-environment.js'
import { previewHostRuntimePlan } from '../server/runtime-plans.js'
import { createRuntimePlanRoutes } from '../server/routes/runtime-plans.js'
import { JobQueue } from '../server/jobs/queue.js'
import { SessionManager } from '../server/session.js'
import { runtimePlanFilesOf, resolveRuntimePlan } from '../shared/runtime-plans.js'
import { stampRuntimePlans } from '../tools/runtime-plan-digest.mjs'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const realvis = PRESETS.find(model => model.id === 'realvisxl-lightning')
const klein = PRESETS.find(model => model.id === 'flux2-klein-4b')
const qwen = PRESETS.find(model => model.id === 'qwen-image-2.1')
const root = await mkdtemp(join(tmpdir(), 'aigc-runtime-env-'))
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes }); return { promise, resolve } }
const session = { snapshot: () => ({ state: 'absent', provider: 'local-gpu' }) }
const remote = { versions: { diffusers: '0.43.0' }, capabilities: { maintained_plans: true },
  hardware: { gpus: [{ name: 'T4', backend: 'cuda', free_mb: 14000, total_mb: 15000 }, { name: 'T4', backend: 'cuda', free_mb: 9000, total_mb: 15000 }] },
  resources: { ram_free_mb: 21000, cache_free_bytes: 100000000000 } }
try {
  await writeFile(join(root, LOCAL_GPU_ENGINE_MARKER), localGpuEngineOf('vulkan').sha256)
  await check('本机只读采集受管引擎/实际设备，核显不伪造空闲显存或缓存', async () => {
    let calls = 0, time = 100
    const config = { serverPath: join(root, 'sd-server.exe'), engineBackend: 'vulkan', extraArgs: [], models: {},
      defaultPreset: realvis.id, paramsBackend: 'disk', vaeTiling: true, threads: 8 }
    const environment = createRuntimeEnvironment({ root, readConfig: () => ({ config }), modelsDir: () => root,
      probe: async () => { calls++; return { gpu: { name: 'AMD Radeon(TM) 880M Graphics', backend: 'vulkan', isIntegrated: true, vramMb: 16000, vramFreeMb: 12000 } } },
      diskInfo: async () => ({ bavail: 100000, bsize: 4096 }), now: () => time })
    const facts = await environment.inspect('local-gpu', realvis)
    assert.equal(facts.engine, 'sd-cpp')
    assert.equal(facts.engineVersion, 'master-1173-95bb623')
    assert.equal(facts.gpus[0].freeVramMb, null)
    assert.equal(facts.deviceClass, 'integrated:amd radeon(tm) 880m graphics')
    assert.equal(facts.freeDiskBytes, 409600000)
    assert.deepEqual(facts.readyAssetIds, [])
    await environment.inspect('local-gpu', realvis)
    assert.equal(calls, 1)
    time += 6000
    await environment.inspect('local-gpu', realvis)
    assert.equal(calls, 2, 'volatile device facts must expire')
    time += 16000
    assert.deepEqual(environment.snapshot('local-gpu'), { providerId: 'local-gpu' })
    await writeFile(join(root, LOCAL_GPU_ENGINE_MARKER), 'old')
    assert.equal((await environment.inspect('local-gpu', realvis)).engineVersion, null)
    await writeFile(join(root, LOCAL_GPU_ENGINE_MARKER), localGpuEngineOf('vulkan').sha256)
  })
  await check('云端逐卡空闲显存独立，旧/无信息保留未知，不借用本机硬件', async () => {
    const facts = remoteRuntimeEnvironment(remote)
    assert.deepEqual(facts.gpus.map(card => card.freeVramMb), [14000, 9000])
    assert.equal(facts.backend, 'cuda')
    assert.equal(facts.ramMb, 21000)
    assert.deepEqual(facts.readyAssetIds, [])
    assert.equal(remoteRuntimeEnvironment({ hardware: { count: 2, vram_total_mb: 16000, gpu_name: 'T4' } }).gpus.length, 0)
    let calls = 0
    const environment = createRuntimeEnvironment({ getSession: () => ({ snapshot: () => ({ state: 'ready', provider: 'kaggle' }), connection: () => ({ endpoint: 'test', token: 'secret' }) }),
      health: async () => { calls++; return remote } })
    assert.equal((await environment.inspect('colab', klein)).backend, undefined)
    assert.equal(calls, 0)
    assert.equal((await environment.inspect('kaggle', klein)).engineVersion, '0.43.0')
    assert.equal(calls, 1)
  })
  await check('会话在 health 返回前换代，旧设备事实不进入解析', async () => {
    const pending = deferred()
    let provider = 'kaggle'
    const environment = createRuntimeEnvironment({ getSession: () => ({ snapshot: () => ({ state: 'ready', provider }), connection: () => ({ endpoint: provider, token: 'secret' }) }),
      health: () => pending.promise })
    const inspecting = environment.inspect('kaggle', klein)
    provider = 'colab'; pending.resolve(remote)
    const facts = await inspecting
    assert.equal(facts.engine, undefined)
    assert.equal(facts.gpus, undefined)
  })
  await check('异步入队固定起始来源和请求，不随等待时的用户设置漂移', async () => {
    const pending = deferred(); let provider = 'kaggle'
    const queue = new JobQueue({ ctx: {}, session, defaultPreset: klein.id,
      options: { getProvider: () => provider, inspectRuntimeEnvironment: () => pending.promise } })
    queue.runNext = async () => {}
    const request = { prompt: 'original', generationTier: 'fast', variantId: 'full' }
    const submitting = queue.submitPrepared(request)
    provider = 'colab'; request.prompt = 'mutated'; pending.resolve({})
    const result = await submitting
    assert.equal(result.ok, true, result.message)
    assert.equal(result.job.provider, 'kaggle')
    assert.equal(result.job.params.prompt, 'original')
    queue.dispose()
  })
  await check('只读预检忽略客户端伪造环境；不创建任务、会话或文件准备', async () => {
    const inspected = []
    const route = createRuntimePlanRoutes({ defaultPreset: realvis.id, getProvider: () => 'local-gpu',
      environment: { inspect: async (provider, model) => { inspected.push([provider, model.id]); return { providerId: provider, observedAt: 123 } } } })[0]
    assert.equal(route.path, ROUTES.runtimePlanPreview.path)
    async function post(body) {
      const req = Readable.from([Buffer.from(JSON.stringify(body))])
      return new Promise((resolve, reject) => {
        const res = { writeHead(code) { this.code = code }, end(bytes) { resolve({ code: this.code, body: JSON.parse(bytes) }) } }
        route.handler(req, res).catch(reject)
      })
    }
    const result = await post({ presetId: realvis.id, generationTier: 'fast', variantId: 'full', environment: { freeDiskBytes: 1e20 } })
    assert.equal(result.code, 200)
    assert.equal(result.body.plan.status, 'unknown')
    assert.deepEqual(result.body.plan.actions, ['inspect-environment'])
    assert.equal(result.body.sizePolicy, null)
    assert.equal(result.body.runtimePlan.pipeline, undefined)
    assert.deepEqual(inspected, [['local-gpu', realvis.id]])
    assert.equal((await post({ provider: 'unknown' })).code, 400)
    assert.equal((await post({ presetId: 'missing' })).code, 400)
    assert.equal((await post({ presetId: realvis.id, generationTier: '' })).body.ok, false)
    assert.equal(inspected.length, 2)
  })
  await check('手动启动等待预检时关闭会话，迟到的探测不启动实例', async () => {
    const pending = deferred()
    const manager = new SessionManager({ ctx: {}, defaultPreset: klein.id,
      options: { provider: 'kaggle', inspectRuntimeEnvironment: () => pending.promise } })
    let provisioned = false
    manager.provision = async () => { provisioned = true; return manager.snapshot() }
    manager.clearPersistedSession = async () => {}
    const starting = manager.start(klein.id, { generationTier: 'fast', variantId: 'full' })
    await manager.stop(); pending.resolve({})
    await starting
    assert.equal(provisioned, false)
    assert.equal(manager.session.state, 'absent')
    manager.dispose()
  })
  await check('推荐证据限定加载配置，旧证据无法冒充新 digest', () => {
    const copy = structuredClone(realvis)
    const plan = copy.runtimePlans[0]
    plan.requirements.ramMb = 8000; plan.requirements.diskBytes = 1e9
    const stamped = stampRuntimePlans(copy)
    const fixed = stamped.runtimePlans[0]
    const policy = stamped.runtimePolicy[fixed.id]
    policy.autoRecommend = true; policy.validation.level = 'recommended'
    policy.validation.evidence = [{ record: 'test-fixture-only', planDigest: fixed.digest, deviceClass: 'test-gpu',
      runtimeVersion: fixed.runtime.version, backends: ['vulkan'], operations: ['generate'], sizes: [1024],
      maxReferences: 0, transparent: false, adapters: [], loading: { paramsBackend: 'disk', vaeTiling: true, threads: 8 },
      sampling: { steps: { min: fixed.sampling.steps, max: fixed.sampling.steps }, cfg: { min: fixed.sampling.cfg, max: fixed.sampling.cfg } },
    }]
    const facts = { providerId: 'local-gpu', engine: 'sd-cpp', engineVersion: fixed.runtime.version, backend: 'vulkan', deviceClass: 'test-gpu',
      gpus: [{ freeVramMb: 10000 }], ramMb: 20000, freeDiskBytes: 1e12, readyAssetIds: runtimePlanFilesOf(stamped, fixed).map(file => file.assetId),
      loading: { paramsBackend: 'disk', vaeTiling: true, threads: 8 } }
    assert.equal(resolveRuntimePlan(stamped, { generationTier: 'fast' }, facts).public.status, 'ready')
    assert.equal(resolveRuntimePlan(stamped, { generationTier: 'fast' }, { ...facts, loading: { ...facts.loading, vaeTiling: false } }).ok, false)
    assert.ok(PRESETS.every(model => Object.values(model.runtimePolicy ?? {}).every(policy => !policy.autoRecommend)))
  })
  await check('provider-aware sizePolicy 只按验收设备与尺寸解锁，T4/local 保持全局门控', () => {
    const fixture = (
      evidenceSizes = [1024, 1536, 2048],
      { includeMaxPixels = true, includeVram = true } = {},
    ) => {
      const copy = structuredClone(qwen)
      const plan = copy.runtimePlans.find(item => item.id === 'turbo-cloud')
      plan.requirements.gpu.perCardVramMb = includeVram ? 12000 : null
      plan.requirements.ramMb = 16000
      plan.requirements.diskBytes = 1
      plan.requirements.sizes = [768, 1024, 1536, 2048]
      plan.requirements.sizeRange = {
        min: 256,
        max: 2048,
        ...(includeMaxPixels ? { maxPixels: 2048 * 2048 } : {}),
        step: 16,
      }
      const stamped = stampRuntimePlans(copy)
      const fixed = stamped.runtimePlans.find(item => item.id === 'turbo-cloud')
      const policy = stamped.runtimePolicy[fixed.id]
      policy.autoRecommend = false
      policy.validation.level = 'product'
      policy.validation.evidence = [{
        record: 'test-fixture-only', planDigest: fixed.digest, runtimeVersion: fixed.runtime.version,
        deviceClass: 'discrete:nvidia l4', backends: ['cuda'], operations: ['generate', 'reference'],
        sizes: evidenceSizes, maxReferences: 1, transparent: false, adapters: [],
        sampling: {
          steps: { min: fixed.sampling.steps, max: fixed.sampling.steps },
          cfg: { min: fixed.sampling.cfg, max: fixed.sampling.cfg },
        },
      }]
      return stamped
    }
    const cloudFacts = (model, deviceClass, freeVramMb = 24000) => {
      const plan = model.runtimePlans.find(item => item.id === 'turbo-cloud')
      return {
        providerId: 'colab', engine: 'diffusers', engineVersion: plan.runtime.version,
        backend: 'cuda', deviceClass, gpus: [{ freeVramMb }], ramMb: 32000,
        freeDiskBytes: 1e12, readyAssetIds: runtimePlanFilesOf(model, plan).map(file => file.assetId),
        licenseAccepted: true,
      }
    }
    const request = { generationTier: 'default', operation: 'generate', width: 1024, height: 1024 }
    const model = fixture()
    const l4 = previewHostRuntimePlan(model, request, 'colab', cloudFacts(model, 'discrete:nvidia l4'))
    assert.deepEqual(l4.sizePolicy, {
      min: 256,
      max: 2048,
      maxPixels: 2048 * 2048,
      step: 16,
      recommendedMaxPixels: 2048 * 2048,
    })
    assert.equal(resolveRuntimePlan(
      model,
      { generationTier: 'default', operation: 'generate', width: 1024, height: 1024 },
      cloudFacts(model, 'discrete:nvidia l4'),
    ).ok, false, 'product preview 不得把 product 方案提升成执行默认')
    const unbudgeted = fixture([1024, 1536, 2048], { includeMaxPixels: false })
    assert.equal(previewHostRuntimePlan(
      unbudgeted,
      request,
      'colab',
      cloudFacts(unbudgeted, 'discrete:nvidia l4'),
    ).sizePolicy, null, '缺少显式 maxPixels 时不得从长边推断新面积')
    const unmeasuredVram = fixture([1024, 1536, 2048], { includeVram: false })
    assert.equal(previewHostRuntimePlan(
      unmeasuredVram,
      request,
      'colab',
      cloudFacts(unmeasuredVram, 'discrete:nvidia l4'),
    ).sizePolicy, null, '缺少实测 VRAM 下限时不得按设备名解锁')

    const partial = fixture([1024, 1536])
    const partialPolicy = previewHostRuntimePlan(partial, request, 'colab', cloudFacts(partial, 'discrete:nvidia l4')).sizePolicy
    assert.equal(partialPolicy.max, 1536)
    assert.equal(partialPolicy.maxPixels, 1536 * 1536)

    assert.equal(previewHostRuntimePlan(
      model,
      request,
      'colab',
      cloudFacts(model, 'discrete:tesla t4', 16000),
    ).sizePolicy, null)
    assert.equal(previewHostRuntimePlan(
      model,
      request,
      'colab',
      cloudFacts(model, 'discrete:nvidia l4', 8000),
    ).sizePolicy, null, '同一设备名也必须满足 plan 的实测 VRAM 下限')

    const localPlan = model.runtimePlans.find(item => item.providerIds.includes('local-gpu'))
    const local = previewHostRuntimePlan(model, request, 'local-gpu', {
      providerId: 'local-gpu',
      engine: 'sd-cpp',
      engineVersion: localPlan.runtime.version,
      backend: 'vulkan',
      deviceClass: 'discrete:test local gpu',
      gpus: [{ freeVramMb: 24000 }],
      ramMb: 32000,
      freeDiskBytes: 1e12,
      readyAssetIds: runtimePlanFilesOf(model, localPlan).map(file => file.assetId),
      licenseAccepted: true,
    })
    assert.equal(local.sizePolicy, null)
  })
  await check('取消发生在执行前复核中，不进入会话启动或生成', async () => {
    const pending = deferred()
    const queue = new JobQueue({ ctx: {}, session, defaultPreset: klein.id,
      options: { inspectRuntimeEnvironment: () => pending.promise } })
    queue.runNext = async () => {}
    const submitted = queue.submit({ prompt: 'cancel', generationTier: 'fast', variantId: 'full' })
    assert.equal(submitted.ok, true)
    const job = queue.jobs[0]
    job.runtimePlan.compatibilityOnly = false
    let generated = false
    queue.generate = async () => { generated = true; return { results: [] } }
    const running = queue.runJob(job)
    job.cancelRequested = true
    pending.resolve({})
    await running
    assert.equal(generated, false)
    assert.equal(job.status, 'cancelled')
    queue.dispose()
  })
} finally { await rm(root, { recursive: true, force: true }) }
summary()
