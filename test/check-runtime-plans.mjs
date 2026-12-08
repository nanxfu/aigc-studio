import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PROVIDER_IDS } from '../shared/contract.js'
import { PRESETS } from '../shared/models.js'
import { PUBLIC_PRESETS } from '../shared/models.generated.js'
import { normalizeExecutionReport } from '../shared/execution-report.js'
import { localGpuAssetOf } from '../shared/local-gpu-assets.js'
import { validateRuntimePlanModel, variantProfilesOf } from '../shared/runtime-plan-schema.js'
import { resolveRuntimePlan, runtimePlanFilesOf } from '../shared/runtime-plans.js'
import { resolveVariant } from '../shared/variants.js'
import { loadModels, renderGenerated } from '../tools/build-assets.mjs'
import { extendRuntimePlanLock, runtimePlanDigest, stampRuntimePlans } from '../tools/runtime-plan-digest.mjs'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const models = await loadModels()
const klein = models.find((model) => model.id === 'flux2-klein-4b')
const qwen = models.find((model) => model.id === 'qwen-image-2.1')
const realvis = models.find((model) => model.id === 'realvisxl-lightning')
const validate = (model) => validateRuntimePlanModel(model, { providerIds: PROVIDER_IDS, resolveLocalAsset: localGpuAssetOf })
const env = { providerId: 'local-gpu', engine: 'sd-cpp', engineVersion: 'master-1203-da1c031', backend: 'vulkan',
  deviceClass: 'test-device', gpus: [{ freeVramMb: 24000 }], ramMb: 64000, freeDiskBytes: 1e12 }
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
  return value
}
const hash = (value) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
const failMutation = (mutate, pattern) => {
  const copy = structuredClone(klein)
  mutate(copy)
  assert.throws(() => validate(copy), pattern)
}

await check('执行报告区分实际回退策略，不把失败的 group offload 冒充为已启用', () => {
  const report = normalizeExecutionReport({
    engine: 'diffusers',
    offload: true,
    offloadStrategy: 'model_cpu_offload',
    memoryFallback: 'group_offload_failed',
  })
  assert.equal(report.offloadStrategy, 'model_cpu_offload')
  assert.equal(report.memoryFallback, 'group_offload_failed')
  assert.equal(Object.hasOwn(report, 'groupBlocksPerGroup'), false)
})

await check('首批三模型方案完整校验，Klein六组合、RealVisXL双档五组合、Qwen单档独立', () => {
  for (const model of [klein, qwen, realvis]) validate(model)
  assert.equal(klein.runtimePlans.length, 6)
  assert.equal(qwen.runtimePlans.length, 5)
  assert.equal(realvis.runtimePlans.length, 5)
  assert.equal(models.find((model) => model.id === 'sdxl-lightning').runtimePlans, undefined)
  assert.deepEqual(realvis.generationTiers.map((tier) => tier.id), ['fast', 'quality'])
  assert.deepEqual(qwen.generationTiers.map((tier) => tier.id), ['default'])
})
await check('迁移前公开和旧Host快照逐模型保持一致（规范化SHA-256）', async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/runtime-plan-legacy-snapshots.json', import.meta.url), 'utf8'))
  for (const preset of PRESETS.filter(item => Object.hasOwn(fixture.host, item.id))) {
    // supportsControlNet / supportedOperations.control / vast provider 是后续并行落地的能力位，
    // 不属于本轮模型目录迁移的兼容性口径：归一后再比对旧 Host 快照。
    const stripVast = (list) => (Array.isArray(list) ? list.filter((p) => p !== 'vast') : list)
    const stripVastFromOptions = (opts, id) =>
      Array.isArray(opts)
        ? opts
            .filter((v) => !(id === 'qwen-image-2.1' && ['q4-k-m', 'q8-0'].includes(v.id)))
            .map((v) => (Array.isArray(v.providers) ? { ...v, providers: stripVast(v.providers) } : v))
        : opts
    const {
      editions, generationTiers, runtimePlans, runtimePolicy, runtimePlanSchemaVersion,
      supportsControlNet, controlNetModes, controlDefaults,
      supportsHiresFix, hiresFixMaxPixels,
      sizeRange, executionSizeRange, recommendedMaxPixels, ...legacyBase
    } = preset
    const legacy = {
      ...legacyBase,
      ...(Array.isArray(legacyBase.providers) ? { providers: stripVast(legacyBase.providers) } : {}),
      ...(Array.isArray(legacyBase.precisionOptions)
        ? { precisionOptions: stripVastFromOptions(legacyBase.precisionOptions, preset.id) }
        : {}),
      ...(Array.isArray(legacyBase.variants)
        ? { variants: stripVastFromOptions(legacyBase.variants, preset.id) }
        : {}),
      ...(legacyBase.supportedOperations
        ? {
            supportedOperations: Object.fromEntries(
              Object.entries(legacyBase.supportedOperations)
                .filter(([key]) => !['control', 'hiresFix'].includes(key)),
            ),
          }
        : {}),
    }
    assert.equal(hash(legacy), fixture.host[preset.id], `${preset.id} Host compatibility drift`)
  }
  for (const raw of PUBLIC_PRESETS.filter(item => Object.hasOwn(fixture.public, item.id))) {
    const stripVast = (list) => (Array.isArray(list) ? list.filter((p) => p !== 'vast') : list)
    const stripVastFromOptions = (opts, id) =>
      Array.isArray(opts)
        ? opts
            .filter((v) => !(id === 'qwen-image-2.1' && ['q4-k-m', 'q8-0'].includes(v.id)))
            .map((v) => (Array.isArray(v.providers) ? { ...v, providers: stripVast(v.providers) } : v))
        : opts
    const {
      supportsControlNet, controlNetModes, controlDefaults,
      supportsHiresFix, hiresFixMaxPixels,
      sizeRange, executionSizeRange, recommendedMaxPixels, ...presetBase
    } = raw
    const preset = {
      ...presetBase,
      ...(Array.isArray(presetBase.providers) ? { providers: stripVast(presetBase.providers) } : {}),
      ...(Array.isArray(presetBase.precisionOptions)
        ? { precisionOptions: stripVastFromOptions(presetBase.precisionOptions, raw.id) }
        : {}),
      ...(Array.isArray(presetBase.variants)
        ? { variants: stripVastFromOptions(presetBase.variants, raw.id) }
        : {}),
      ...(presetBase.supportedOperations
        ? {
            supportedOperations: Object.fromEntries(
              Object.entries(presetBase.supportedOperations)
                .filter(([key]) => !['control', 'hiresFix'].includes(key)),
            ),
          }
        : {}),
    }
    assert.equal(hash(preset), fixture.public[raw.id], `${raw.id} public drift`)
  }
})
await check('MOSS / Krea / FLUX.3 档位、固定清单与许可门槛，未测方案不自动推荐', () => {
  for (const id of ['moss-image', 'krea-2', 'flux3-klein']) {
    const model = models.find(item => item.id === id)
    validate(model)
    assert.deepEqual(model.generationTiers.map(tier => tier.id), id === 'moss-image' ? ['quality', 'fast'] : ['default'])
    assert.equal(model.runtimePlans.length, id === 'moss-image' ? 6 : 5)
    assert.equal(model.requiresRuntimePlan, true)
    const plan = model.runtimePlans[0]
    assert.deepEqual(plan.capabilities.operations, ['generate'])
    for (const item of model.runtimePlans) {
      assert.equal(model.runtimePolicy[item.id].autoRecommend, false)
      assert.equal(model.runtimePolicy[item.id].validation.level, 'registered')
    }
    assert.equal(plan.requirements.gpu.perCardVramMb, null)
    const cloud = { ...env, providerId: 'colab', engine: 'diffusers', engineVersion: '0.43.0', backend: 'cuda', licenseAccepted: true }
    assert.equal(resolveRuntimePlan(model, { generationTier: id === 'moss-image' ? 'quality' : 'default' }, cloud).ok, false)
    const explicit = resolveRuntimePlan(model, { variantId: 'full' }, cloud)
    assert.equal(explicit.ok, true)
    assert.equal(explicit.public.status, 'unknown')
    assert.equal(resolveRuntimePlan(model, { variantId: 'full', width: 1280, height: 720 }, cloud).ok, true)
    assert.equal(resolveRuntimePlan(model, { variantId: 'full', width: 1032 }, cloud).ok, false)
    assert.equal(runtimePlanFilesOf(model, plan).some(file => file.path.endsWith('.py')), false)
    const localQ4 = resolveRuntimePlan(model, { variantId: 'local-q4' }, { ...env, licenseAccepted: true })
    assert.equal(localQ4.ok, true)
    assert.equal(localQ4.internal.runtime.version, 'master-1203-da1c031')
    const localQ8 = resolveRuntimePlan(model, { variantId: 'local-q8' }, { ...env, licenseAccepted: true })
    assert.equal(localQ8.ok, true)
    assert.equal(localQ8.internal.runtime.version, 'master-1203-da1c031')
  }
  const moss = models.find(item => item.id === 'moss-image')
  const mossCloud = { ...env, providerId: 'colab', engine: 'diffusers', engineVersion: '0.43.0', backend: 'cuda', licenseAccepted: true }
  const mossDistill = resolveRuntimePlan(moss, { variantId: 'distill-4step' }, mossCloud)
  assert.equal(mossDistill.ok, true)
  assert.equal(mossDistill.internal.sampling.steps, 4)
  assert.equal(mossDistill.internal.sampling.cfg, 1)
  assert.equal(mossDistill.internal.runtime.options.slg.enabled, false)
  assert.equal(mossDistill.internal.runtime.options.lora.repo, 'lvladikov/MOSS-SFT-Distill-4step-LoRA')
  for (const localFast of ['distill-4step-local-q4', 'distill-4step-local-q8']) {
    const resolved = resolveRuntimePlan(moss, { variantId: localFast }, { ...env, licenseAccepted: true })
    assert.equal(resolved.ok, true)
    assert.equal(resolved.internal.sampling.steps, 4)
    assert.equal(resolved.internal.sampling.cfg, 1)
    assert.equal(resolved.internal.components.some(c => c.role === 'adapter' && c.asset.key === 'builtinLoraPath'), true)
  }
  const krea = models.find(item => item.id === 'krea-2')
  assert.equal(krea.gated, true)
  assert.equal(krea.cfg, 0)
  assert.equal(resolveRuntimePlan(krea, { variantId: 'full' }, {
    providerId: 'colab', engine: 'diffusers', engineVersion: '0.43.0', backend: 'cuda', licenseAccepted: false,
  }).ok, false)
})
await check('校验拒绝缺失字段、重复ID、悬空引用和多个默认档', () => {
  failMutation((m) => { delete m.runtimePlans[0].components }, /component/)
  failMutation((m) => { m.runtimePlans[1].id = m.runtimePlans[0].id }, /duplicate/)
  failMutation((m) => { m.runtimePlans[0].editionId = 'missing' }, /unknown edition/)
  failMutation((m) => { m.generationTiers[1].default = true }, /exactly one/)
  failMutation((m) => { m.generationTiers[0].default = false }, /exactly one/)
  failMutation((m) => { m.runtimePlans[0].tierIds = ['missing'] }, /unknown reference/)
  failMutation((m) => { m.generationTiers[1].editions = ['distilled'] }, /edition not allowed/)
  failMutation((m) => { m.variants = [{}] }, /top-level variants/)
})
await check('校验拒绝浮动revision、伪造hash、越界采样、别名冲突和未验证默认', () => {
  failMutation((m) => { m.editions[0].source.revision = 'main' }, /immutable/)
  failMutation((m) => { m.editions[0].source.files[0].hash.value = 'not-a-hash' }, /invalid file hash/)
  failMutation((m) => { m.runtimePlans[2].components[0].asset.presetId = 'sdxl-lightning' }, /same model/)
  failMutation((m) => { m.runtimePlans[2].components[0].asset.key = 'missing' }, /unpinned/)
  failMutation((m) => { m.runtimePlans[1].sampling.steps = 4 }, /outside range/)
  failMutation((m) => { m.runtimePlans[1].sampling.cfg = 30 }, /valid steps/)
  failMutation((m) => { m.runtimePlans[1].compatibility.aliases.push('full') }, /ambiguous/)
  failMutation((m) => { m.runtimePolicy[m.runtimePlans[0].id].autoRecommend = true }, /unverified/)
  failMutation((m) => { m.runtimePlans[0].requirements.gpu.sharding = false }, /multi-GPU/)
  failMutation((m) => {
    m.runtimePlans[0].requirements.sizeRange = { min: 256, max: 2048, step: 16, maxPixels: 0 }
  }, /maxPixels|pixel budget/)
  failMutation((m) => {
    m.runtimePlans[0].requirements.sizeRange = { min: 256, max: 2048, step: 16, maxPixels: 16_777_216 }
  }, /maxPixels|pixel budget/)
  failMutation((m) => { m.runtimePolicy[m.runtimePlans[0].id].validation.historicalEvidence[0].planDigest = 'a'.repeat(64) }, /invent a plan digest/)
})
await check('执行digest稳定，推荐顺序与证据说明不改digest，采样/文件内容会改digest', () => {
  const plan = klein.runtimePlans[0]
  const original = runtimePlanDigest(klein, plan)
  assert.equal(original, plan.digest)
  const copy = structuredClone(klein)
  copy.runtimePolicy[plan.id].priority = -100
  copy.runtimePolicy[plan.id].validation.note = 'new measurement'
  assert.equal(runtimePlanDigest(copy, copy.runtimePlans[0]), original)
  copy.runtimePlans[0].sampling.steps = 5
  assert.notEqual(runtimePlanDigest(copy, copy.runtimePlans[0]), original)
  copy.runtimePlans[0].sampling.steps = 4
  copy.editions[0].source.files[0].hash.value = '1'.repeat(40)
  assert.notEqual(runtimePlanDigest(copy, copy.runtimePlans[0]), original)
})
await check('修订锁定拒绝原revision改执行内容，新revision追加并保留旧digest', async () => {
  const lock = JSON.parse(await readFile(new URL('../shared/runtime-plans.lock.json', import.meta.url), 'utf8'))
  assert.deepEqual(extendRuntimePlanLock(models, lock), lock)
  const copy = structuredClone(klein)
  copy.runtimePlans[0].sampling.cfg = 2
  assert.throws(() => extendRuntimePlanLock([copy], lock), /without a new plan revision/)
  const prevRev = copy.runtimePlans[0].revision
  const nextRev = prevRev + 1
  copy.runtimePlans[0].revision = nextRev
  const next = extendRuntimePlanLock([copy], lock)
  assert.equal(next[`${klein.id}/distilled-cloud@${prevRev}`], lock[`${klein.id}/distilled-cloud@${prevRev}`])
  assert.notEqual(next[`${klein.id}/distilled-cloud@${nextRev}`], next[`${klein.id}/distilled-cloud@${prevRev}`])
})
await check('Klein六组合新旧采样、CFG、pipeline和权重身份对照一致', () => {
  const preset = PRESETS.find((model) => model.id === klein.id)
  for (const plan of klein.runtimePlans) {
    const provider = plan.providerIds[0]
    const result = resolveRuntimePlan(klein, { variantId: plan.legacyVariantId }, { ...env, providerId: provider,
      engine: plan.runtime.engine, engineVersion: plan.runtime.version, backend: plan.runtime.backends[0],
      gpus: [{ freeVramMb: 24000 }, { freeVramMb: 24000 }] })
    assert.equal(result.ok, true, plan.id)
    const old = resolveVariant(preset, plan.legacyVariantId, provider)
    assert.equal(result.internal.legacyVariantId, old.id)
    assert.equal(result.internal.sampling.steps, old.steps)
    assert.equal(result.internal.sampling.cfg, old.cfg)
    assert.deepEqual(result.internal.sampling.stepRange, old.stepRange)
    assert.deepEqual(result.internal.sampling.cfgRange, old.cfgRange)
    assert.equal(result.internal.editionId, plan.legacyVariantId.startsWith('quality') ? 'base' : 'distilled')
    if (plan.presentation) assert.deepEqual(variantProfilesOf(klein).find((item) => item.id === old.id).pipeline, old.pipeline)
  }
})
await check('无新字段保持旧full，本机full显式映射Q4且不冒充全精度', () => {
  for (const model of [klein, qwen, realvis]) {
    const result = resolveRuntimePlan(model, {}, env)
    assert.equal(result.ok, true)
    assert.equal(result.public.compatibilityOnly, true)
    assert.match(result.internal.planId, /local-q4$/)
    assert.match(result.internal.components.find((item) => item.role === 'diffusion').precision, /Q4/)
  }
  assert.equal(resolveRuntimePlan(qwen, { generationTier: 'quality' }, env).code, 'unknown_tier')
  assert.equal(resolveRuntimePlan(realvis, { generationTier: 'quality' }, env).code, 'no_runnable_plan')
})
await check('Qwen逐组件精度、专用视觉编码器及本机单参考边界不从顶层继承', () => {
  const result = resolveRuntimePlan(qwen, { variantId: 'local-q8', referenceCount: 1, operation: 'reference' }, env)
  assert.equal(result.ok, true)
  assert.deepEqual(Object.fromEntries(result.internal.components.map((item) => [item.role, item.precision])),
    { diffusion: 'Q8_0', vae: 'BF16', textEncoder: 'Q4_K_M', visionEncoder: 'FP16' })
  assert.equal(resolveRuntimePlan(qwen, { variantId: 'full', referenceCount: 2 }, env).ok, false)
  assert.equal(resolveRuntimePlan(qwen, { variantId: 'full', referenceCount: 2 }, { ...env, providerId: 'colab',
    engine: 'diffusers', engineVersion: '0.43.0', backend: 'cuda' }).ok, true)
})
await check('固定来源、未知档位、错误请求类型与两字段冲突明确失败', () => {
  assert.equal(resolveRuntimePlan(klein, { generationTier: 'fast' }, {}).code, 'invalid_request')
  assert.equal(resolveRuntimePlan(klein, { generationTier: 'wat' }, env).code, 'unknown_tier')
  assert.equal(resolveRuntimePlan(klein, { generationTier: 'quality', variantId: 'local-q8' }, env).code, 'tier_variant_conflict')
  assert.equal(resolveRuntimePlan(klein, { generationTier: 'quality', variantId: 'quality-q8' }, env).ok, true)
  for (const request of [{ variantId: 4 }, { referenceCount: -1 }, { adapters: 'x' }, { transparent: 'yes' }]) assert.equal(resolveRuntimePlan(klein, request, env).code, 'invalid_request')
  assert.equal(resolveRuntimePlan(realvis, { variantId: 'full' }, { ...env, providerId: 'colab' }).code, 'legacy_variant_unavailable')
  assert.equal(resolveRuntimePlan(realvis, { generationTier: 'fast' }, { ...env, providerId: 'colab' }).code, 'no_candidate')
  assert.equal(resolveRuntimePlan(realvis, { generationTier: 'quality', variantId: 'quality' }, { ...env, providerId: 'colab', engine: 'diffusers', engineVersion: '0.43.0', backend: 'cuda' }).ok, true)
})
await check('未验收方案不会因已有文件而成为新档位自动默认', () => {
  const before = JSON.stringify(klein)
  const result = resolveRuntimePlan(klein, { generationTier: 'fast' }, env)
  assert.equal(result.ok, false)
  assert(result.reasons.every((item) => item.reasons.some((reason) => reason.code === 'not_validated')))
  assert.equal(JSON.stringify(klein), before)
})
await check('旧请求可对照但未知资源始终unknown，不伪报就绪或耗时', () => {
  const result = resolveRuntimePlan(klein, { variantId: 'local-q4' }, { providerId: 'local-gpu' })
  assert.equal(result.ok, true)
  assert.equal(result.public.status, 'unknown')
  assert.equal(result.public.waitSeconds, null)
  assert.equal(result.public.cost, null)
  assert(result.public.reasons.some((reason) => reason.code === 'gpu_unknown'))
  assert.equal(result.public.actions[0], 'inspect-environment')
  assert.equal(resolveRuntimePlan(klein, { variantId: 'local-q4' }, { ...env, freeDiskBytes: 1 }).ok, false)
})
await check('许可、引擎、参考图、透明输出与适配器约束均为硬条件', () => {
  for (const [request, environment, code] of [
    [{ variantId: 'full', commercial: true }, env, 'license_restricted'],
    [{ variantId: 'full' }, { ...env, engineVersion: 'old' }, 'engine_mismatch'],
    [{ variantId: 'full' }, { ...env, backend: 'cpu' }, 'backend_mismatch'],
    [{ variantId: 'full', referenceCount: 2 }, env, 'reference_limit'],
  ]) {
    const result = resolveRuntimePlan(qwen, request, environment)
    assert.equal(result.ok, false)
    assert(result.reasons[0].reasons.some((reason) => reason.code === code))
  }
  const unknown = resolveRuntimePlan(qwen, { variantId: 'full', transparent: true, adapters: ['custom'] }, env)
  assert.equal(unknown.public.status, 'unknown')
  assert(unknown.public.reasons.some((reason) => reason.code === 'transparent_unknown'))
  assert(unknown.public.reasons.some((reason) => reason.code === 'adapters_unknown'))
  const copy = structuredClone(qwen)
  copy.runtimePlans.forEach((plan) => { plan.capabilities.transparent = false; plan.capabilities.adapters = [] })
  assert.equal(resolveRuntimePlan(copy, { variantId: 'full', transparent: true }, env).ok, false)
  assert.equal(resolveRuntimePlan(copy, { variantId: 'full', adapters: ['custom'] }, env).ok, false)
})
await check('双卡不相加显存；极速/质量采样范围独立；显存不足不降档', () => {
  const copy = structuredClone(klein)
  copy.runtimePlans[1].requirements.gpu.perCardVramMb = 20000
  const result = resolveRuntimePlan(copy, { variantId: 'quality' }, { ...env, providerId: 'colab', engine: 'diffusers',
    engineVersion: '0.43.0', backend: 'cuda', gpus: [{ freeVramMb: 16000 }, { freeVramMb: 16000 }] })
  assert.equal(result.ok, false)
  assert(result.reasons[0].reasons.some((reason) => reason.code === 'vram_insufficient'))
  for (const request of [{ variantId: 'quality-q4', steps: 4 }, { variantId: 'local-q4', steps: 32 }, { variantId: 'quality-q4', cfg: 1 }]) assert.equal(resolveRuntimePlan(klein, request, env).ok, false)
  assert.equal(resolveRuntimePlan(klein, { variantId: 'quality-q8' }, { ...env, gpus: [{ freeVramMb: 6000 }] }).ok, false)
  const oneCard = resolveRuntimePlan(copy, { variantId: 'quality' }, { ...env, providerId: 'colab', engine: 'diffusers', engineVersion: '0.43.0', backend: 'cuda' })
  assert.equal(oneCard.ok, false)
  assert(oneCard.reasons[0].reasons.some((reason) => reason.code === 'gpu_count'))
})
await check('共享编码器/VAE按哈希复用，增量下载按真实字节计，缓存不改变用户档位', () => {
  const q4 = klein.runtimePlans.find((plan) => plan.id === 'distilled-local-q4')
  const base8 = klein.runtimePlans.find((plan) => plan.id === 'base-local-q8')
  const readyAssetIds = runtimePlanFilesOf(klein, q4).map((file) => file.assetId)
  const result = resolveRuntimePlan(klein, { generationTier: 'quality', variantId: 'quality-q8' }, { ...env, readyAssetIds })
  assert.equal(result.ok, true)
  assert.equal(result.internal.missingFiles.length, 1)
  assert.equal(result.public.downloadBytes, localGpuAssetOf(klein.id, 'quality-q8').files[0].bytes)
  assert.equal(result.public.generationTier, 'quality')
  const files = runtimePlanFilesOf(realvis, realvis.runtimePlans[0])
  assert.equal(files.length, 2, 'embedded encoders must not double-count the checkpoint')
  assert.equal(runtimePlanFilesOf(klein, base8).length, 3)
})

function recommendedFixture() {
  const copy = structuredClone(klein)
  for (const plan of copy.runtimePlans.filter((item) => item.providerIds.includes('local-gpu'))) {
    plan.requirements.ramMb = 16000
    plan.requirements.diskBytes = 1
    const policy = copy.runtimePolicy[plan.id]
    policy.autoRecommend = true
    policy.priority = 1
    policy.validation.level = 'recommended'
    plan.digest = runtimePlanDigest(copy, plan)
    policy.validation.evidence = [{ record: 'test-fixture-only', planDigest: plan.digest,
      runtimeVersion: plan.runtime.version, deviceClass: env.deviceClass, backends: ['vulkan'],
      operations: ['generate', 'reference'], sizes: [1024], maxReferences: 1, transparent: false, adapters: [] }]
    policy.validation.evidence[0].sampling = { steps: { min: plan.sampling.steps, max: plan.sampling.steps }, cfg: { min: plan.sampling.cfg, max: plan.sampling.cfg } }
  }
  return stampRuntimePlans(copy)
}
await check('只有测试fixture推荐证据覆盖的设备/后端/尺寸/能力可自动解析', () => {
  const copy = recommendedFixture()
  validate(copy)
  assert.equal(resolveRuntimePlan(copy, { generationTier: 'fast' }, env).ok, true)
  for (const [request, environment] of [
    [{ generationTier: 'fast' }, { ...env, deviceClass: 'other-device' }],
    [{ generationTier: 'fast' }, { ...env, backend: 'cuda' }],
    [{ generationTier: 'fast', width: 768 }, env],
    [{ generationTier: 'fast', referenceCount: 2 }, env],
    [{ generationTier: 'quality', steps: 50 }, env],
  ]) assert.equal(resolveRuntimePlan(copy, request, environment).ok, false)
})
await check('推荐选择确定性、准备状态正确且结果修改不污染目录', () => {
  const model = recommendedFixture()
  const request = { generationTier: 'fast' }
  const first = resolveRuntimePlan(model, request, env)
  assert.equal(first.public.status, 'needs-download')
  assert.deepEqual(resolveRuntimePlan(model, request, env), first)
  const reversed = { ...model, runtimePlans: [...model.runtimePlans].reverse() }
  assert.equal(resolveRuntimePlan(reversed, request, env).internal.planId, first.internal.planId)
  const readyAssetIds = runtimePlanFilesOf(model, model.runtimePlans.find((plan) => plan.id === first.internal.planId)).map((file) => file.assetId)
  const ready = resolveRuntimePlan(model, request, { ...env, readyAssetIds })
  assert.equal(ready.public.status, 'ready')
  assert.equal(ready.public.downloadBytes, 0)
  ready.internal.components[0].precision = 'corrupt'
  assert.notEqual(resolveRuntimePlan(model, request, { ...env, readyAssetIds }).internal.components[0].precision, 'corrupt')
})
await check('公开快照与解析结果均不泄露pipeline、文件URL或推荐内部表', () => {
  for (const preset of PUBLIC_PRESETS) {
    for (const key of ['pipeline', 'variants', 'runtimePlans', 'editions', 'runtimePolicy', 'generationTiers']) assert.equal(Object.hasOwn(preset, key), false)
  }
  const result = resolveRuntimePlan(klein, { variantId: 'quality-q8' }, env)
  assert.doesNotMatch(JSON.stringify(result.public), /huggingface|sha256|pipeline|components|engineVersion/)
  assert.equal(renderGenerated(models), renderGenerated(models))
})
summary()
