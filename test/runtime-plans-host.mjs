import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { PRESETS } from '../shared/models.js'
import { promptMaxCharsOf } from '../shared/models-guide.js'
import { buildGenerateBody } from '../web/logic/generate.js'
import { enhancePrompt } from '../server/enhance.js'
import { LOCAL_GPU_ENGINE_MARKER, localGpuEngineOf } from '../shared/local-gpu-assets.js'
import { resolveHostRuntimePlan, runtimePlanIdentity } from '../server/runtime-plans.js'
import { verifyLocalRuntimePlan } from '../server/local-gpu/plan.js'
import { JobQueue } from '../server/jobs/queue.js'
import { SessionManager } from '../server/session.js'
import { buildKernelConfig } from '../server/session/provisioner.js'
import { buildSessionRecord, writeSessionRecord, readSessionRecord } from '../server/session/persistence.js'
import { createLocalGpuRoutes } from '../server/routes/local-gpu.js'
import { saveJobOutput, scanHistory } from '../server/output.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const model = PRESETS.find(item => item.id === 'flux2-klein-4b')
const resolve = (request, provider = 'kaggle') => resolveHostRuntimePlan(model, request, provider)
const quality = resolve({ generationTier: 'quality', variantId: 'quality' })
const fast = resolve({ generationTier: 'fast', variantId: 'full' })
const root = await mkdtemp(join(tmpdir(), 'aigc-runtime-host-'))
const session = {
  snapshot: () => ({ state: 'absent', provider: 'kaggle' }),
  capabilities: () => ({ maintained_plans: true }),
}
function queueFixture() {
  const queue = new JobQueue({ ctx: {}, session, defaultPreset: model.id })
  queue.runNext = async () => {}
  return queue
}
try {
  await check('新增模型普通请求强制绑定固定快照，长提示词保留且许可门控生效', async () => {
    const moss = PRESETS.find(item => item.id === 'moss-image')
    const fixed = resolveHostRuntimePlan(moss, {}, 'colab')
    assert.equal(fixed.ok, true)
    assert.equal(fixed.binding.pipeline.maintainedPlan.revision, moss.editions[0].source.revision)
    assert.equal(fixed.binding.pipeline.slg.layer, 22)
    const config = buildKernelConfig({ presetId: moss.id, preload: fixed.binding.pipeline })
    assert(config.pip_constraints.includes('torch==2.9.1'))
    assert(config.pip_constraints.includes('torchvision==0.24.1'))
    assert(config.pip_constraints.includes('transformers==5.23.0'))
    const long = '版面文字与结构'.repeat(600)
    assert.equal(promptMaxCharsOf(moss.id), 16000)
    assert.equal(buildGenerateBody({ presetId: moss.id, prompt: long }).prompt, long)
    assert.equal(buildGenerateBody({ presetId: 'sdxl-lightning', prompt: long }).prompt.length, 2000)
    assert.equal((await enhancePrompt({}, long, { presetId: moss.id })).prompt, long)
    const queue = new JobQueue({ ctx: {}, session, defaultPreset: moss.id, options: { provider: 'colab' } })
    queue.runNext = async () => {}
    const submitted = queue.submit({ prompt: long })
    assert.equal(submitted.ok, true, submitted.message)
    assert.equal(queue.jobs[0].params.prompt, long)
    assert.equal(queue.jobs[0].runtimePlan.planId, 'sft-cloud')
    assert.equal(queue.submit({ prompt: long, presetId: 'sdxl-lightning' }).ok, false)
    assert.equal(queue.submit({ prompt: 'landscape', width: 1280, height: 720 }).ok, true)
    assert.equal(queue.submit({ prompt: 'test', presetId: 'krea-2' }).ok, false)
    queue.options.getHfToken = () => 'configured-test-token'
    const krea = queue.submit({ prompt: 'test', presetId: 'krea-2' })
    assert.equal(krea.ok, true, krea.message)
    assert.equal(queue.jobs[2].params.cfg, 0)
    queue.dispose()
  })
  await check('旧显式请求不伪造新方案，档位冲突/无证据/未知模型不入队', () => {
    assert.equal(resolve({ variantId: 'quality' }).binding, null)
    assert.equal(resolve({ generationTier: 'quality', variantId: 'full' }).ok, false)
    assert.equal(resolve({ generationTier: 'quality' }).ok, false)
    assert.equal(resolve({ generationTier: 4 }).ok, false)
    assert.equal(resolve({ generationTier: 'fast', variantId: 'full', transparent: true }).code, 'capability_missing')
    assert.equal(resolve({ generationTier: 'fast', variantId: 'full', adapters: ['unverified'] }).code, 'capability_missing')
    const queue = queueFixture()
    assert.equal(queue.submit({ prompt: 'test', generationTier: 'quality', presetId: 'missing' }).ok, false)
    assert.equal(queue.submit({ prompt: 'test', generationTier: 'quality' }).ok, false)
    assert.equal(queue.jobs.length, 0)
    queue.dispose()
  })
  await check('固定云端方案指定 Base、BF16、完整提交清单，未冒充资源已验证', () => {
    assert.equal(quality.ok, true)
    assert.equal(quality.binding.editionId, 'base')
    assert.equal(quality.binding.pipeline.dtype, 'bf16')
    assert.match(quality.binding.pipeline.base, /base/i)
    assert.equal(quality.binding.pipeline.maintainedPlan.revision.length, 40)
    assert.ok(quality.binding.pipeline.maintainedPlan.files.length > 10)
    assert.equal(quality.public.compatibilityOnly, true)
    assert.equal(quality.public.status, 'unknown')
    assert.ok(quality.binding.uncertainties.length > 0)
    const config = buildKernelConfig({ presetId: model.id, preload: quality.binding.pipeline })
    assert.deepEqual(config.preload, quality.binding.pipeline)
    assert(config.pip_constraints.includes('diffusers==0.43.0'))
    const conflicting = buildKernelConfig({ presetId: model.id, preload: quality.binding.pipeline, pipConstraints: ['Diffusers>=0.50', 'numpy<3'] })
    assert.deepEqual(conflicting.pip_constraints, ['numpy<3', 'diffusers==0.43.0'])
    assert.notEqual(config.preload.base, fast.binding.pipeline.base)
  })
  await check('历史精确复现拒绝旧修订缺失、digest、来源、模型、档位和精度冲突', () => {
    const identity = runtimePlanIdentity(quality.binding)
    assert.equal(resolve({ runtimePlan: identity }).binding.planDigest, quality.binding.planDigest)
    for (const patch of [{ planDigest: 'a'.repeat(64) }, { planRevision: 999 }, { providerId: 'colab' }, { modelId: 'other' }, { generationTier: 'fast' }]) {
      assert.equal(resolve({ runtimePlan: { ...identity, ...patch } }).ok, false)
    }
    assert.equal(resolve({ runtimePlan: identity, variantId: 'full' }).ok, false)
    assert.equal(resolve({ runtimePlan: identity, generationTier: 'fast' }).ok, false)
    assert.equal(resolve({ runtimePlan: {} }).ok, false)
  })
  await check('入队固定执行内容，配置/目录变化不改 payload；公开快照不含清单', () => {
    const queue = queueFixture()
    const submitted = queue.submit({ prompt: 'lake', generationTier: 'quality', variantId: 'quality' })
    assert.equal(submitted.ok, true, submitted.message)
    const job = queue.jobs[0]
    assert.equal(job.params.steps, 32)
    assert.equal(job.params.cfg, 4)
    const payload = queue.taskPayload(job, { ...model, pipeline: { base: 'WRONG/default' } }, 0)
    assert.equal(payload.pipeline.base, quality.binding.pipeline.base)
    assert.equal(payload.runtimePlan.planDigest, quality.binding.planDigest)
    assert.equal(payload.tasks[0].steps, 32)
    assert.equal(submitted.job.runtimePlan.pipeline, undefined)
    assert.equal(submitted.job.runtimePlan.components, undefined)
    submitted.job.runtimePlan.planDigest = 'wrong'
    assert.equal(job.runtimePlan.planDigest, quality.binding.planDigest)
    const identity = runtimePlanIdentity(job.runtimePlan)
    const replay = queue.submit({ prompt: 'again', runtimePlan: identity })
    identity.planDigest = 'mutated'
    assert.equal(replay.ok, true)
    assert.equal(queue.jobs[1].runtimePlan.planDigest, quality.binding.planDigest)
    queue.dispose()
  })
  await check('方案选定后才按该 plan sizeRange 归一化，无 runtimePlan 旧路径仍用全局交集', () => {
    const krea = PRESETS.find(item => item.id === 'krea-2')
    const plan = krea.runtimePlans.find(item => item.id === 'turbo-cloud')
    const originalRange = plan.requirements.sizeRange ? structuredClone(plan.requirements.sizeRange) : null
    plan.requirements.sizeRange = { min: 256, max: 2048, maxPixels: 2048 * 2048, step: 16 }
    const queue = new JobQueue({
      ctx: {},
      session: { snapshot: () => ({ state: 'ready', provider: 'colab' }) },
      defaultPreset: krea.id,
      options: {
        provider: 'colab',
        getHfToken: () => 'test-token',
        getRuntimeEnvironment: () => ({ licenseAccepted: true }),
      },
    })
    queue.runNext = async () => {}
    try {
      const planned = queue.submit({ presetId: krea.id, prompt: '2k', width: 2048, height: 2048 })
      assert.equal(planned.ok, true, planned.message)
      assert.equal(planned.job.params.width, 2048)
      assert.equal(planned.job.params.height, 2048)
      assert.equal(planned.job.runtimePlan.planId, 'turbo-cloud')
      const sdxl = PRESETS.find(item => item.id === 'sdxl-lightning')
      const legacy = queue.submit({ presetId: sdxl.id, prompt: 'legacy', width: 2048, height: 2048 })
      assert.equal(legacy.ok, true, legacy.message)
      assert.equal(Boolean(legacy.job.runtimePlan), false)
      assert.ok(legacy.job.params.width <= sdxl.executionSizeRange.max)
      assert.ok(legacy.job.params.width < 2048, '无 plan 时仍必须被全局范围钳制')
    } finally {
      if (originalRange) plan.requirements.sizeRange = originalRange
      else delete plan.requirements.sizeRange
      queue.dispose()
    }
  })
  await check('会话启动固定 preload 与快照；另一活跃方案不能被手动覆盖', async () => {
    const manager = new SessionManager({ ctx: {}, defaultPreset: model.id, options: { provider: 'kaggle' } })
    let captured
    manager.provision = async (_id, _epoch, options) => { captured = options; return {} }
    await manager.start(model.id, { generationTier: 'quality', variantId: 'quality' })
    assert.equal(captured.runtimePlanBinding.planDigest, quality.binding.planDigest)
    assert.equal(captured.variantId, 'quality')
    manager.session = { ...manager.session, state: 'ready', runtimePlan: runtimePlanIdentity(fast.binding) }
    await assert.rejects(manager.start(model.id, { generationTier: 'quality', variantId: 'quality' }), e => e.code === 'session_in_use')
    const snapshot = manager.snapshot()
    snapshot.runtimePlan.planDigest = 'wrong'
    assert.equal(manager.session.runtimePlan.planDigest, fast.binding.planDigest)
    manager.dispose()
  })
  await check('本机准备/查询使用同一固定精度，返回可复现身份，冲突不下载', async () => {
    const calls = []
    const setup = { busy: () => false, start: async key => { calls.push(key); return { phase: 'ready' } }, snapshot: async key => ({ presetId: key }) }
    const route = createLocalGpuRoutes({ setup }).find(item => item.name === 'local-gpu-setup')
    async function request(body, method = 'POST', url = '/') {
      const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
      req.method = method; req.url = url
      return new Promise((resolve, reject) => {
        const res = { writeHead(status) { this.status = status }, end(bytes) { resolve({ status: this.status, body: JSON.parse(bytes) }) } }
        route.handler(req, res).catch(reject)
      })
    }
    const body = { action: 'start', presetId: model.id, generationTier: 'quality', variantId: 'quality-q8' }
    const prepared = await request(body)
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body))
    assert.deepEqual(calls, [`${model.id}::quality-q8`])
    assert.equal(prepared.body.runtimePlan.planId, 'base-local-q8')
    const state = await request(null, 'GET', `/?presetId=${model.id}&generationTier=quality&variantId=quality-q8`)
    assert.deepEqual(state.body.runtimePlan, prepared.body.runtimePlan)
    assert.equal((await request({ ...body, generationTier: 'fast' })).status, 400)
    assert.equal(calls.length, 1)
  })
  await check('会话落盘/恢复保留方案身份，不丢弃旧记录', async () => {
    const ctx = { get: name => name === 'workingDirectory' ? { defaultDirectory: root } : undefined }
    const identity = runtimePlanIdentity(quality.binding)
    const record = buildSessionRecord({ state: 'ready', presetId: model.id, runtimePlan: identity, kernelId: 'test/kernel' }, { token: 'fixture', topic: 'fixture' })
    await writeSessionRecord(ctx, record)
    assert.deepEqual((await readSessionRecord(ctx)).runtimePlan, identity)
    const old = { ...record }; delete old.runtimePlan
    await writeSessionRecord(ctx, old)
    assert.equal((await readSessionRecord(ctx)).runtimePlan, undefined)
  })
  await check('新请求的旧 Worker 被拒绝，不下发生成请求；Salad不先租机', async () => {
    const queue = queueFixture()
    queue.remoteCapabilities = () => ({})
    queue.session.connection = () => ({ endpoint: 'http://127.0.0.1:1', token: 'test' })
    queue.resolveReferencePayload = async () => null
    queue.resolveReferenceImagesPayload = async () => null
    queue.remoteBinaryEnabled = () => false
    const submitted = queue.submit({ prompt: 'test', generationTier: 'fast', variantId: 'full' })
    assert.equal(submitted.ok, true)
    await assert.rejects(queue.generate(queue.jobs[0]), e => e.code === 'capability_missing')
    assert.equal(resolve({ generationTier: 'fast', variantId: 'full' }, 'salad').code, 'capability_missing')
    queue.dispose()
  })
  await check('完成和取消的产物保留方案身份与组件；旧历史不补写方案', async () => {
    const ctx = { get: name => name === 'workingDirectory' ? { defaultDirectory: root } : undefined }
    const queue = queueFixture()
    queue.submit({ prompt: 'test', generationTier: 'quality', variantId: 'quality' })
    const job = queue.jobs[0]
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6vnUAAAAASUVORK5CYII='
    const output = await saveJobOutput(ctx, job, [{ image_b64: png, width: 1, height: 1, seed: 42 }])
    const meta = JSON.parse(await readFile(join(root, output.dir, 'meta.json'), 'utf8'))
    assert.equal(meta.runtimePlan.planDigest, quality.binding.planDigest)
    assert.ok(meta.execution.components.length > 1)
    const history = await scanHistory(ctx, { limit: 10 })
    assert.equal(history.items[0].runtimePlan.planDigest, quality.binding.planDigest)
    const cancelled = { ...job, id: 'cancelled', status: 'running' }
    queue.ctx = ctx
    await queue.finalizeCancelled(cancelled, { results: [{ image_b64: png, width: 1, height: 1 }] })
    assert.equal(cancelled.status, 'cancelled')
    const cancelledMeta = JSON.parse(await readFile(join(root, cancelled.output.metaFile), 'utf8'))
    assert.equal(cancelledMeta.runtimePlan.planDigest, quality.binding.planDigest)
    const oldJob = { ...job, id: 'legacy', runtimePlan: null }
    await saveJobOutput(ctx, oldJob, [{ image_b64: png, width: 1, height: 1 }])
    const all = await scanHistory(ctx, { limit: 10 })
    assert.equal(all.items.find(item => item.jobId === 'legacy').runtimePlan, undefined)
    queue.dispose()
  })
  await check('本机引擎/逐组件校验，修改文件和额外引擎参数不能绕过', async () => {
    const dir = join(root, 'local')
    await mkdir(dir)
    const path = join(dir, 'model.gguf'), data = Buffer.from('model-one')
    await writeFile(path, data)
    const engine = localGpuEngineOf('vulkan')
    await writeFile(join(dir, LOCAL_GPU_ENGINE_MARKER), engine.sha256)
    const config = { serverPath: join(dir, 'sd-server.exe'), engineBackend: 'vulkan', extraArgs: [] }
    const binding = { runtime: { engine: 'sd-cpp', version: 'master-1173-95bb623', backends: ['vulkan'], options: { splitDiffusion: false } },
      components: [{ asset: { key: 'modelPath' } }], files: [{ key: 'modelPath', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }] }
    await verifyLocalRuntimePlan(binding, config, { modelPath: path })
    await writeFile(path, Buffer.from('model-two'))
    await assert.rejects(verifyLocalRuntimePlan(binding, config, { modelPath: path }), /哈希校验失败/)
    await assert.rejects(verifyLocalRuntimePlan(binding, { ...config, extraArgs: ['--offload-to-cpu'] }, { modelPath: path }), /extraArgs/)
    await writeFile(join(dir, LOCAL_GPU_ENGINE_MARKER), 'old-engine')
    await assert.rejects(verifyLocalRuntimePlan(binding, config, { modelPath: path }), /引擎版本/)
  })
} finally { await rm(root, { recursive: true, force: true }) }
summary()
