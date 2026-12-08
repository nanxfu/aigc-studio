/**
 * 精度档（variants）离线契约：自动路由、显式选择与公开精度选项。
 *
 * 只读 shared/variants.js、生成后的模型快照，并直接调用会话路由 handler；
 * 不启动 Host / Worker，也不产生任何网络请求。
 *
 * 运行：node test/check-variants.mjs
 */

import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { PRESETS } from '../shared/models.js'
import { PUBLIC_PRESETS } from '../shared/models.generated.js'
import { cfgGuidanceOf, stepModeOf, stepTierOf } from '../shared/models-guide.js'
import { localGpuAssetOf, localGpuAssetsForPreset } from '../shared/local-gpu-assets.js'
import { variantProfilesOf } from '../shared/runtime-plan-schema.js'
import {
  AUTO_VARIANT_ID,
  FULL_VARIANT_ID,
  activeQualityModeOf,
  effectivePresetForVariant,
  modeSwitchPatch,
  providerVariantPatch,
  generationSecondsOf,
  variantSelectPatch,
  precisionOptionsForMode,
  precisionOptionsOf,
  qualityModesOf,
  resolveVariant,
  variantLabelOf,
  variantModeAllowedForProvider,
  variantOf,
  variantRequestOf,
} from '../shared/variants.js'
import {
  buildGenerateBody,
  iteratePatch,
  rerollOverrides,
  retryOverrides,
} from '../web/logic/generate.js'
import { formSnapshotOf, formSectionChangesOf, isFormDirty } from '../web/logic/form.js'
import { buildOutpaintToolBody } from '../web/logic/imageTool.js'
import { JobQueue } from '../server/jobs/queue.js'
import { presetSelectPatch } from '../web/logic/preset.js'
import { createSessionRoutes } from '../server/routes/session.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const zImage = PRESETS.find((item) => item.id === 'z-image-turbo')
const zImagePublic = PUBLIC_PRESETS.find((item) => item.id === 'z-image-turbo')
const sdxl = PRESETS.find((item) => item.id === 'sdxl-lightning')

await check('Lustify 本机默认 DMD2 Q8 使用6步低CFG，云端支持 DMD2 极速与原版质量双档且跨算力不死锁', () => {
  const model = PRESETS.find(item => item.id === 'lustify-endgame-dmd2')
  const local = resolveVariant(model, 'full', 'local-gpu')
  assert.equal(local.steps, 6)
  assert.equal(local.cfg, 1.5)
  assert.equal(effectivePresetForVariant(model, 'full', 'local-gpu').steps, 6)
  assert.equal(resolveVariant(model, 'full', 'salad').steps, 25)
  assert.equal(resolveVariant(model, 'dmd2', 'vast').ok, true)
  assert.equal(resolveVariant(model, 'dmd2', 'vast').steps, 6)
  assert.equal(resolveVariant(model, 'dmd2', 'vast').cfg, 1.5)
  assert.equal(resolveVariant(model, 'quality', 'vast').ok, true)
  assert.equal(resolveVariant(model, 'quality', 'vast').steps, 25)
  assert.equal(resolveVariant(model, 'quality-q8', 'local-gpu').steps, 25)
  assert.equal(variantSelectPatch(model, 'full', { variantId: 'quality-q8', steps: 25, cfg: 5 }, 'local-gpu').cfg, 1.5)
  // 本机量化版切到 Vast 时自动映射到云端可用变体，不再残留本机专属 quality-q8
  const toVast = providerVariantPatch(model, { variantId: 'quality-q8' }, 'vast')
  assert.equal(toVast.variantId, 'quality')
  assert.equal(resolveVariant(model, toVast.variantId, 'vast').ok, true)
  const queue = new JobQueue({ ctx: {}, session: { snapshot: () => ({ state: 'absent' }) }, defaultPreset: model.id, options: { provider: 'local-gpu' } })
  queue.runNext = async () => {}
  assert.equal(queue.submit({ prompt: 'a mug', presetId: model.id, variantId: 'full', cfg: 5, steps: 6 }).ok, false, '云端 CFG 不能套在本机极速权重上')
  queue.dispose()
})

await check('Z-Image 满血档从 pipeline 回退读取下载体积', () => {
  const result = resolveVariant(zImage, undefined, 'salad')
  assert.equal(result.ok, true)
  assert.equal(result.id, FULL_VARIANT_ID)
  assert.equal(result.downloadGb, 30.64)
  assert.equal(result.pipeline.loader, 'zimage')
  assert.equal(result.quantizationScheme, null)
})

await check('显式 auto 在 Salad 上选择全精度，历史轻量档不得继续用于云端', () => {
  const result = resolveVariant(zImage, AUTO_VARIANT_ID, 'salad')
  assert.equal(result.ok, true)
  assert.equal(result.id, 'full')
  assert.equal(result.downloadGb, 30.64)
  assert.equal(result.quantizationScheme, null)
  assert.equal(result.pipeline.quantization, undefined)
})

await check('显式 auto 在非 Salad 来源保持满血，避免无实测时误降画质', () => {
  for (const provider of ['colab', 'private-worker', 'kaggle']) {
    const result = resolveVariant(zImage, AUTO_VARIANT_ID, provider)
    assert.equal(result.ok, true)
    assert.equal(result.id, FULL_VARIANT_ID)
  }
})

await check('显式精度档必须命中且 provider 允许（云端开放已声明的量化档）', () => {
  const compact = resolveVariant(zImage, 'compact-q4', 'colab')
  assert.equal(compact.ok, true)
  assert.equal(compact.id, 'compact-q4')
  assert.equal(compact.quantizationScheme, 'gguf')

  const compactVast = resolveVariant(zImage, 'compact-q4', 'vast')
  assert.equal(compactVast.ok, true)
  assert.equal(compactVast.id, 'compact-q4')

  const blocked = resolveVariant(zImage, 'compact-q4', 'kaggle')
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'invalid_request')
  assert.match(blocked.message, /不支持当前算力来源/)

  const unknown = resolveVariant(zImage, 'nope', 'salad')
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, 'invalid_request')
  assert.match(unknown.message, /未知精度档/)

  const badType = resolveVariant(zImage, 42, 'salad')
  assert.equal(badType.ok, false)
  assert.equal(badType.code, 'invalid_request')
})

await check('full 是保留值；没有 variants 的模型 auto 仍是满血', () => {
  const full = resolveVariant(zImage, FULL_VARIANT_ID, 'salad')
  assert.equal(full.ok, true)
  assert.equal(full.id, FULL_VARIANT_ID)

  const oldModel = resolveVariant(sdxl, 'auto', 'salad')
  assert.equal(oldModel.ok, true)
  assert.equal(oldModel.id, FULL_VARIANT_ID)
  assert.equal(oldModel.downloadGb, 6.78)
})

await check('公开快照只暴露 precisionOptions，不泄露 pipeline / variants', () => {
  assert.equal(Object.hasOwn(zImagePublic, 'pipeline'), false)
  assert.equal(Object.hasOwn(zImagePublic, 'variants'), false)
  const options = precisionOptionsOf(zImagePublic)
  assert.deepEqual(options.map((item) => item.id), ['full', 'compact-q4', 'local-q8'])
  assert.equal(options[0].precision, 'BF16')
  assert.equal(options[1].precision, 'GGUF Q4_K_M')
  assert.equal(options[1].downloadGb, 11.23)
  assert.equal(variantLabelOf(options[1], false), '轻量 Q4')
  assert.equal(variantLabelOf(options[1], true), 'Compact Q4')

  const plain = PUBLIC_PRESETS.find((item) => item.id === 'sdxl-lightning')
  assert.equal(Object.hasOwn(plain, 'precisionOptions'), false)
})

await check('旧 variants 已移除，公开精度选项由 runtimePlans / backends 单源派生', () => {
  for (const preset of PRESETS) {
    assert.equal(Object.hasOwn(preset, 'variants'), false, `${preset.id} still exposes legacy variants`)
    const profiles = variantProfilesOf(preset) ?? []
    const planIds = new Set(profiles.map((item) => item.id))
    const localIds = new Set(localGpuAssetsForPreset(preset.id)
      .filter((asset) => asset.available && asset.variantId)
      .map((asset) => asset.variantId))
    for (const profile of profiles) {
      const plan = preset.runtimePlans.find((item) => (
        item.presentation?.id === profile.id
      ))
      assert.ok(plan, `${preset.id}/${profile.id} has no owning runtime plan`)
      assert.ok(plan.compatibility.aliases.includes(profile.id), `${preset.id}/${profile.id} is not a compatibility alias`)
      for (const field of ['steps', 'cfg', 'stepRange', 'cfgRange']) {
        if (field in profile) assert.deepEqual(profile[field], plan.sampling[field], `${preset.id}/${profile.id}.${field} presentation drift`)
      }
    }
    for (const option of precisionOptionsOf(preset)) {
      if (option.id === FULL_VARIANT_ID) continue
      assert.ok(planIds.has(option.id) || localIds.has(option.id), `${preset.id}/${option.id} has no runtime plan or backend asset`)
    }
  }
})

await check('客户端请求体透传 variantId，空值不写字段', () => {
  const base = { presetId: 'z-image-turbo', prompt: 'a cat', width: 1024, height: 1024 }
  assert.equal(buildGenerateBody({ ...base, variantId: 'auto' }).variantId, 'auto')
  assert.equal(buildGenerateBody({ ...base, variantId: 'compact-q4' }).variantId, 'compact-q4')
  assert.equal(buildGenerateBody({ ...base, variantId: '  full  ' }).variantId, 'full')
  assert.equal(Object.hasOwn(buildGenerateBody({ ...base, variantId: '' }), 'variantId'), false)
})

await check('新客户端表单：有档位时空值/非法值回落 auto，无档位不下发', () => {
  assert.equal(variantRequestOf(zImagePublic, ''), 'auto')
  assert.equal(variantRequestOf(zImagePublic, 'nope'), 'auto')
  assert.equal(variantRequestOf(zImagePublic, 'compact-q4'), 'compact-q4')
  assert.equal(variantRequestOf(zImagePublic, 'full'), 'full')
  assert.equal(variantRequestOf(PUBLIC_PRESETS.find((item) => item.id === 'sdxl-lightning'), 'auto'), '')
})

await check('切换精度档保存到请求但不标脏', () => {
  const base = { prompt: 'cat', negative: '', presetId: 'z-image-turbo', seed: '42', width: 1024, height: 1024 }
  const baseline = formSnapshotOf({ ...base, variantId: 'auto' })
  assert.notEqual(
    formSnapshotOf({ ...base, variantId: 'compact-q4' }),
    baseline,
    '精度档仍要进请求快照',
  )
  assert.equal(
    isFormDirty({ ...base, variantId: 'compact-q4' }, baseline),
    false,
    '精度切换只是执行参数，不算创作改动，不新起草稿',
  )
})

await check('回填 / 变体 / 重试保留产物实际精度档', () => {
  const entry = {
    image: { path: 'outputs/a/01.png', width: 1024, height: 1024, seed: 42 },
    item: {
      presetId: 'z-image-turbo',
      variantId: 'compact-q4',
      params: { prompt: 'cat', width: 1024, height: 1024, steps: 9, cfg: 0, seed: 42 },
      images: [],
    },
  }
  const patch = iteratePatch(entry, {}, PUBLIC_PRESETS, [])
  assert.equal(patch.variantId, 'compact-q4')
  const reroll = rerollOverrides(entry, PUBLIC_PRESETS, [], null)
  assert.equal(reroll.variantId, 'compact-q4')
  const retry = retryOverrides({ presetId: 'z-image-turbo', variantId: 'compact-q4', params: { prompt: 'cat' } })
  assert.equal(retry.variantId, 'compact-q4')

  const oldEntry = { ...entry, item: { ...entry.item, variantId: null } }
  assert.equal(iteratePatch(oldEntry, {}, PUBLIC_PRESETS, []).variantId, 'full')
  assert.equal(rerollOverrides(oldEntry, PUBLIC_PRESETS, [], null).variantId, 'full')
  assert.equal(
    buildGenerateBody(
      { presetId: 'z-image-turbo', prompt: 'cat', variantId: 'full' },
      { overrides: { variantId: 'compact-q4' } },
    ).variantId,
    'compact-q4',
  )
})

await check('切模型时精度档跟随：有档位默认 auto，无档位清空', () => {
  const toZImage = presetSelectPatch(
    zImagePublic,
    { presetId: 'sdxl-lightning', width: 1024, height: 1024, variantId: '' },
    PUBLIC_PRESETS,
  )
  assert.equal(toZImage.variantId, 'auto')

  const keepCompact = presetSelectPatch(
    zImagePublic,
    { presetId: 'z-image-turbo', width: 1024, height: 1024, variantId: 'compact-q4' },
    PUBLIC_PRESETS,
  )
  assert.equal(keepCompact.variantId, 'compact-q4')

  const toPlain = presetSelectPatch(
    PUBLIC_PRESETS.find((item) => item.id === 'sdxl-lightning'),
    { presetId: 'z-image-turbo', width: 1024, height: 1024, variantId: 'compact-q4' },
    PUBLIC_PRESETS,
  )
  assert.equal(toPlain.variantId, '')
})

await check('会话启动路由透传 variantId；非法档位明确 400 且不启动实例', async () => {
  const calls = []
  const session = {
    async start(presetId, options) {
      calls.push({ presetId, options })
      if (options.variantId === 'nope') {
        const error = new Error('未知精度档：nope')
        error.code = 'invalid_request'
        throw error
      }
      return { state: 'provisioning' }
    },
  }
  const routes = createSessionRoutes({
    session,
    probes: { run: async () => ({}) },
    statePayload: () => ({ provider: 'salad' }),
    defaultPreset: 'z-image-turbo',
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  })
  const startRoute = routes.find((item) => item.name === 'session-start')
  const post = async (body) => {
    const res = {
      code: 0,
      body: '',
      writeHead(code) { this.code = code },
      end(chunk) { this.body = chunk ? Buffer.from(chunk).toString('utf8') : '' },
    }
    await startRoute.handler(Readable.from([Buffer.from(JSON.stringify(body))]), res)
    return { code: res.code, json: res.body ? JSON.parse(res.body) : null }
  }

  const auto = await post({ variantId: 'auto' })
  assert.equal(auto.code, 200)
  assert.deepEqual(calls[0], {
    presetId: 'z-image-turbo',
    options: { forceNew: false, replace: false, variantId: 'auto' },
  }, '手动唤醒要把 auto 原样交给 SessionManager 按 provider 收敛')

  const blank = await post({ variantId: '   ' })
  assert.equal(blank.code, 200)
  assert.equal(calls[1].options.variantId, '', '空档位归一成空串，保持旧端行为')

  const legacy = await post({})
  assert.equal(legacy.code, 200)
  assert.equal(calls[2].options.variantId, '', '旧客户端不传 variantId 时不新增语义')

  const invalid = await post({ variantId: 'nope' })
  assert.equal(invalid.code, 400)
  assert.equal(invalid.json.error.code, 'invalid_request')
  assert.equal(calls.at(-1).options.variantId, 'nope', '校验由 SessionManager 统一完成，路由只负责归一与报错')
})

await check('FLUX.2 Klein 4B 极速/质量挡位联动：auto 保持极速，quality 切换 Base 且步数防断层', () => {
  const flux = PRESETS.find((item) => item.id === 'flux2-klein-4b')
  const fluxPublic = PUBLIC_PRESETS.find((item) => item.id === 'flux2-klein-4b')

  // auto 绝不能把用户静默切到 32 步质量档
  for (const provider of ['kaggle', 'colab', 'salad', 'private-worker']) {
    const res = resolveVariant(flux, AUTO_VARIANT_ID, provider)
    assert.equal(res.ok, true)
    assert.equal(res.id, FULL_VARIANT_ID)
    assert.equal(res.mode, 'fast')
  }

  // 显式选择 quality：切到非蒸馏 Base 底座并覆盖步数/CFG/stepRange
  const quality = resolveVariant(flux, 'quality', 'colab')
  assert.equal(quality.ok, true)
  assert.equal(quality.mode, 'quality')
  assert.equal(quality.steps, 32)
  assert.equal(quality.cfg, 4.0)
  assert.equal(quality.pipeline.base, 'black-forest-labs/FLUX.2-klein-base-4B')

  const blockedLocal = resolveVariant(flux, 'quality', 'local-gpu')
  assert.equal(blockedLocal.ok, false)
  assert.equal(blockedLocal.code, 'invalid_request')
  assert.equal(variantModeAllowedForProvider(fluxPublic, 'quality', 'local-gpu'), true)
  assert.equal(variantModeAllowedForProvider(fluxPublic, 'quality', 'kaggle'), true)

  // 防断层步数联动：极速 locked(4步) ↔ 质量 range(20~50步)
  const modes = qualityModesOf(fluxPublic)
  assert.equal(modes.hasModes, true)
  assert.deepEqual(modes.modes, ['fast', 'quality'])
  assert.equal(precisionOptionsForMode(fluxPublic, 'fast').filter((item) => item.providers.includes('colab')).length, 1)
  assert.equal(precisionOptionsForMode(fluxPublic, 'quality').filter((item) => item.providers.includes('colab')).length, 1)
  assert.equal(resolveVariant(flux, 'auto', 'local-gpu').id, 'local-q4')
  assert.equal(resolveVariant(flux, 'quality-q8', 'local-gpu').pipeline.base, 'black-forest-labs/FLUX.2-klein-base-4B')
  assert.equal(resolveVariant(flux, 'quality-q8', 'salad').ok, false)

  assert.equal(stepModeOf(effectivePresetForVariant(fluxPublic, 'full')), 'fixed')
  const effectiveQuality = effectivePresetForVariant(fluxPublic, 'quality')
  assert.equal(stepModeOf(effectiveQuality), 'range')
  assert.equal(stepTierOf(effectiveQuality, 25), 'fast')
  assert.equal(stepTierOf(effectiveQuality, 32), 'balanced')
  assert.equal(stepTierOf(effectiveQuality, 50), 'fine')

  // 切换挡位与记忆质量步数
  const toQuality = modeSwitchPatch(fluxPublic, 'quality', { variantId: 'auto', steps: 4, cfg: 1 }, 'kaggle')
  assert.deepEqual(toQuality, { variantId: 'quality', steps: 32, cfg: 4 })

  const toFast = modeSwitchPatch(fluxPublic, 'fast', { variantId: 'quality', steps: 38, cfg: 3.5 }, 'kaggle')
  assert.deepEqual(toFast, { variantId: 'full', steps: 4, cfg: 1, qualitySteps: 38, qualityCfg: 3.5 })

  const backToQuality = modeSwitchPatch(
    fluxPublic,
    'quality',
    { variantId: 'full', steps: 4, cfg: 1, qualitySteps: 38, qualityCfg: 3.5 },
    'kaggle',
  )
  assert.deepEqual(backToQuality, { variantId: 'quality', steps: 38, cfg: 3.5 })
  assert.equal(activeQualityModeOf(fluxPublic, 'quality'), 'quality')
  assert.equal(activeQualityModeOf(fluxPublic, 'auto'), 'fast')

  // 按模型 / 挡位动态 CFG 推荐提示
  const zImgCfg = cfgGuidanceOf(zImagePublic)
  assert.equal(zImgCfg.kind, 'zero')
  const fastCfg = cfgGuidanceOf(effectivePresetForVariant(fluxPublic, 'full'))
  assert.deepEqual(fastCfg, { kind: 'sweetspot', cfg: 1, min: 1, max: 1 })
  const qualityCfg = cfgGuidanceOf(effectiveQuality)
  assert.deepEqual(qualityCfg, { kind: 'range', cfg: 4, min: 3, max: 5 })
  const sanaCfg = cfgGuidanceOf(PUBLIC_PRESETS.find((item) => item.id === 'sana-sprint-1.6b'))
  assert.deepEqual(sanaCfg, { kind: 'range', cfg: 4.5, min: 3.5, max: 5.5 })
})

await check('重复选档不改参数，Q8跨模式/来源往返保留，精度修改不产生创作改动点', () => {
  const flux = PUBLIC_PRESETS.find((p) => p.id === 'flux2-klein-4b')
  const localGpu = { modelStates: Object.fromEntries(['local-q8', 'quality-q4', 'quality-q8'].map(id => [`${flux.id}::${id}`, { ready: true }])) }
  const quality = { variantId: 'quality-q8', steps: 43, cfg: 4.5 }
  assert.deepEqual(modeSwitchPatch(flux, 'quality', quality, 'local-gpu', localGpu), {})
  const fast = { ...quality, ...modeSwitchPatch(flux, 'fast', quality, 'local-gpu', localGpu) }
  assert.equal(fast.variantId, 'local-q8')
  const restored = { ...fast, ...modeSwitchPatch(flux, 'quality', fast, 'local-gpu', localGpu) }
  assert.equal(restored.variantId, 'quality-q8')
  assert.equal(restored.steps, 43)
  assert.equal(restored.cfg, 4.5)
  const cloud = { ...restored, ...providerVariantPatch(flux, restored, 'kaggle', localGpu) }
  assert.equal(cloud.variantId, 'quality')
  assert.equal(cloud.precisionPreference, 'q8')
  assert.equal(providerVariantPatch(flux, cloud, 'local-gpu', localGpu).variantId, 'quality-q8')
  const q4 = { ...restored, ...variantSelectPatch(flux, 'quality-q4', restored, 'local-gpu', localGpu) }
  assert.equal(q4.precisionPreference, 'q4')
  assert.equal(formSectionChangesOf(q4, formSnapshotOf(restored)).advanced, false, '精度是执行参数，不是创作改动点')
  assert.equal(isFormDirty(q4, formSnapshotOf(restored)), false)
  assert.equal(presetSelectPatch(flux, quality, [flux]).steps, 32)
})

await check('旧作品复用不借用当前质量档，质量非法步数入队前拒绝', () => {
  const flux = PUBLIC_PRESETS.find((p) => p.id === 'flux2-klein-4b')
  const form = { presetId: flux.id, variantId: 'quality', prompt: 'portrait', width: 1024, height: 1024, steps: 32, cfg: 4 }
  const image = { path: 'outputs/legacy/01.png', width: 1024, height: 1024 }
  const entry = { image, item: { presetId: flux.id, prompt: 'legacy', params: { prompt: 'legacy', steps: 4, cfg: 1 }, images: [image] } }
  const patch = iteratePatch(entry, form, [flux])
  assert.equal(patch.variantId, 'full')
  const body = buildGenerateBody(form, { overrides: rerollOverrides(entry, [flux]) })
  assert.equal(body.variantId, 'full')
  assert.equal(body.steps, 4)
  assert.equal(retryOverrides(entry.item).variantId, 'full')
  const queue = new JobQueue({ ctx: {}, session: { snapshot: () => ({ state: 'ready' }) }, defaultPreset: flux.id, options: { getProvider: () => 'kaggle' } })
  queue.runNext = async () => {}
  for (const steps of [4, 19, 51, 32.5]) assert.equal(queue.submit({ ...form, steps }).ok, false)
  assert.equal(queue.jobs.length, 0)
  for (const steps of [20, 32, 50]) assert.equal(queue.submit({ ...form, steps }).ok, true)
  const missing = queue.submit({ ...form, steps: null, cfg: '' })
  assert.equal(missing.job.params.steps, 32)
  assert.equal(missing.job.params.cfg, 4)
  assert.equal(queue.submit({ ...form, variantId: 'full', steps: 32 }).ok, false)
  assert.equal(queue.submit(body).ok, true)
})

await check('回看带 referenceSources 的作品时恢复首帧/参考图槽，纯文生作品回看清空槽位', () => {
  const ltx = PUBLIC_PRESETS.find((p) => p.id === 'ltx-2.5')
  const firstFrame = { path: 'outputs/frames/first.png', width: 1280, height: 720, file: 'first.png' }
  const video = { path: 'outputs/videos/clip.mp4', mediaType: 'video', width: 864, height: 480 }
  const i2vEntry = {
    image: video,
    item: {
      presetId: ltx.id,
      mediaType: 'video',
      prompt: 'camera pushes in',
      referenceSources: [firstFrame.path],
      params: { prompt: 'camera pushes in', duration: 5, resolution: '480p' },
      images: [video],
    },
  }
  const patch = iteratePatch(i2vEntry, { presetId: ltx.id }, PUBLIC_PRESETS, [{ images: [firstFrame] }])
  assert.equal(patch.references.length, 1)
  assert.equal(patch.references[0].path, firstFrame.path)
  assert.equal(patch.references[0].width, 1280)
  assert.equal(patch.references[0].height, 720)

  const t2vEntry = {
    image: video,
    item: {
      presetId: ltx.id,
      mediaType: 'video',
      prompt: 'ocean waves',
      params: { prompt: 'ocean waves', duration: 5, resolution: '480p' },
      images: [video],
    },
  }
  const t2vPatch = iteratePatch(t2vEntry, { presetId: ltx.id, references: patch.references }, PUBLIC_PRESETS, [])
  assert.deepEqual(t2vPatch.references, [])
})

await check('扩图使用专用极速配方，质量和本机不展示基础极速耗时', () => {
  const flux = PUBLIC_PRESETS.find((p) => p.id === 'flux2-klein-4b')
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const body = buildOutpaintToolBody({ preset: flux, variantId: 'quality', targetPath: 'outputs/source/01.png', canvas: { image: png, width: 1024, height: 1024, content: { x: 128, y: 128, width: 768, height: 768 } } })
  assert.equal(body.variantId, 'full')
  assert.equal(body.steps, 4)
  assert.equal(body.cfg, 1)
  const queue = new JobQueue({ ctx: {}, session: { snapshot: () => ({ state: 'ready' }) }, defaultPreset: flux.id, options: { getProvider: () => 'kaggle' } })
  queue.runNext = async () => {}
  assert.equal(queue.submit(body).ok, true)
  assert.equal(queue.submit({ ...body, variantId: 'quality', steps: 32, cfg: 4 }).ok, false)
  assert.equal(generationSecondsOf(flux, 'quality', 'kaggle'), null)
  assert.equal(generationSecondsOf(flux, 'quality-q8', 'local-gpu'), null)
  assert.equal(generationSecondsOf(flux, 'full', 'kaggle'), flux.steadySeconds)
  assert.equal(generationSecondsOf(flux, 'full', 'kaggle', { steps: 32 }), null)
})

await check('云端始终使用全精度，本机五款模型提供Q4/Q8且跨端保留精度偏好', () => {
  const ids = ['realvisxl-lightning', 'z-image-turbo', 'flux2-klein-4b', 'flux2-klein-9b', 'qwen-image-2.1']
  for (const id of ids) {
    const preset = PRESETS.find(item => item.id === id)
    const publicPreset = PUBLIC_PRESETS.find(item => item.id === id)
    assert.ok(preset.providers.includes('local-gpu'), id)
    const assets = localGpuAssetsForPreset(id)
    assert.ok(assets.some(asset => asset.precisionTier === 'q4'), id)
    assert.ok(assets.some(asset => asset.precisionTier === 'q8'), id)
    const q8 = resolveVariant(preset, 'local-q8', 'local-gpu')
    assert.equal(q8.ok, true, id)
    assert.match(q8.precision, /Q8/)
    assert.ok(Math.abs(q8.downloadGb - localGpuAssetOf(id, 'local-q8').bytes / 1024 ** 3) < 0.01, id)
    if (id === 'realvisxl-lightning') continue // 仅本机模型没有云端映射。
    const form = { variantId: 'local-q8', steps: preset.steps, cfg: preset.cfg }
    const cloud = { ...form, ...providerVariantPatch(publicPreset, form, 'colab') }
    assert.equal(cloud.variantId, 'full')
    assert.equal(cloud.precisionPreference, 'q8')
    assert.equal(providerVariantPatch(publicPreset, cloud, 'local-gpu').variantId, 'local-q8')
    if (id !== 'realvisxl-lightning') {
      for (const provider of preset.providers.filter(value => value !== 'local-gpu')) {
        const result = resolveVariant(preset, 'auto', provider)
        assert.equal(result.id, 'full', `${id}/${provider}`)
        assert.equal(result.quantizationScheme, null)
        assert.equal(resolveVariant(preset, 'local-q8', provider).ok, false)
      }
    }
  }
})

await check('固定步数模型收到过期步数请求时由校验拒绝或队列对齐到锁定步数', () => {
  const realvis = PUBLIC_PRESETS.find((p) => p.id === 'realvisxl-lightning')
  const localQueue = new JobQueue({
    ctx: {},
    session: { snapshot: () => ({ state: 'ready' }) },
    defaultPreset: realvis.id,
    options: { getProvider: () => 'local-gpu', getLocalGpuPresets: () => [realvis.id] },
  })
  localQueue.runNext = async () => {}
  assert.equal(
    localQueue.submit({ prompt: 'portrait', presetId: realvis.id, variantId: 'local-q8', width: 1024, height: 1024, steps: 4, cfg: 1.5, count: 1 }).ok,
    false,
    '双模式极速档收到过期步数（4≠5）时由校验明确拒绝',
  )
  const missing = localQueue.submit({ prompt: 'portrait', presetId: realvis.id, variantId: 'local-q8', width: 1024, height: 1024, steps: null, cfg: '', count: 1 })
  assert.equal(missing.ok, true)
  assert.equal(missing.job.params.steps, realvis.steps, '留空时自动套用当前锁定步数（5）')
  assert.equal(missing.job.params.cfg, realvis.cfg, '留空时自动套用当前推荐 CFG（1.5）')
  const quality = localQueue.submit({ prompt: 'portrait', presetId: realvis.id, variantId: 'quality-q8', width: 1024, height: 1024, steps: 28, cfg: 5.5, count: 1 })
  assert.equal(quality.ok, true)
  assert.equal(quality.job.params.steps, 28, '质量档声明了 stepRange，仍保留用户自定义步数')
})

await check('preset 为空时 variantProfilesOf / variantOf / activeQualityModeOf 安全兜底不抛错', () => {
  assert.equal(variantProfilesOf(null), undefined)
  assert.equal(variantProfilesOf(undefined), undefined)
  assert.equal(variantOf(null, 'local-q4'), null)
  assert.equal(variantOf(undefined, 'compact-q4'), null)
  assert.equal(activeQualityModeOf(null, 'local-q4'), 'fast')
  assert.equal(activeQualityModeOf(undefined, 'quality'), 'fast')
})

await check('显式选择本机 FP16 变体（如 quality-fp16）清除旧 Q8 偏好且不被 providerVariantPatch 覆盖', () => {
  const lustify = PUBLIC_PRESETS.find((p) => p.id === 'lustify-endgame-dmd2')
  const prev = { presetId: lustify.id, variantId: 'quality-q8', precisionPreference: 'q8', steps: 25, cfg: 5 }
  const selected = { ...prev, ...variantSelectPatch(lustify, 'quality-fp16', prev, 'local-gpu') }
  assert.equal(selected.variantId, 'quality-fp16')
  assert.equal(selected.precisionPreference, '')
  const reconciled = providerVariantPatch(lustify, selected, 'local-gpu')
  assert.deepEqual(reconciled, {})
  // 即使残留旧 precisionPreference，显式 FP16 变体也不应被覆盖回 Q8
  const stale = providerVariantPatch(lustify, { ...prev, variantId: 'quality-fp16' }, 'local-gpu')
  assert.deepEqual(stale, {})
})

summary()
