import assert from 'node:assert/strict'

import { LIMITS } from '../shared/contract.js'
import {
  GENERATION_RATIOS,
  applyRuntimeSizePolicy,
  generationRatioIdOf,
  generationSizeForRatio,
  generationSizePolicyOf,
  normalizeGenerationSize,
  tierGenerationSize,
  tierGenerationSizeForAspect,
} from '../shared/generation-size.js'
import { IMAGE_API_VENDORS, cloudPresetOf } from '../shared/image-providers.js'
import { PRESETS, PUBLIC_PRESETS } from '../shared/models.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

await check('每个本地模型公开尺寸执行范围与推荐面积', () => {
  assert.ok(PRESETS.length > 0)
  assert.equal(PUBLIC_PRESETS.length, PRESETS.length)
  for (const preset of PRESETS) {
    const range = preset.sizeRange
    assert.ok(range && typeof range === 'object', `${preset.id} 缺少 sizeRange`)
    assert.equal(range.step, preset.sizeStep, `${preset.id} 的 sizeRange.step 必须与 sizeStep 一致`)
    assert.ok(range.min > 0 && range.min <= range.max, `${preset.id} 的尺寸范围非法`)
    assert.ok(range.maxPixels > 0, `${preset.id} 缺少 maxPixels`)
    assert.ok(preset.recommendedMaxPixels > 0, `${preset.id} 缺少 recommendedMaxPixels`)
    assert.ok(preset.recommendedMaxPixels <= range.maxPixels, `${preset.id} 推荐面积超过硬上限`)
    const execution = preset.executionSizeRange
    assert.ok(execution && typeof execution === 'object', `${preset.id} 缺少 executionSizeRange`)
    assert.ok(execution.min >= range.min && execution.max <= range.max, `${preset.id} 可执行范围超出原生范围`)
    assert.ok(execution.step === range.step, `${preset.id} 可执行范围步长漂移`)
    assert.ok(execution.maxPixels > 0 && execution.maxPixels <= range.maxPixels, `${preset.id} 可执行面积超出原生范围`)
    const publicPreset = PUBLIC_PRESETS.find((item) => item.id === preset.id)
    assert.deepEqual(publicPreset.sizeRange, range, `${preset.id} 的公开尺寸范围必须与 Host 一致`)
    assert.deepEqual(publicPreset.executionSizeRange, execution, `${preset.id} 的公开可执行范围必须与 Host 一致`)
  }
})

await check('需要运行方案的模型按已登记方案收紧可执行尺寸', () => {
  const flux3 = PRESETS.find((item) => item.id === 'flux3-klein')
  assert.equal(flux3.sizeRange.max, 2048)
  assert.equal(flux3.executionSizeRange.max, 1280)
  assert.equal(generationSizePolicyOf(flux3).max, 1280)
  assert.equal(tierGenerationSize('1:1', '1.5k', flux3).available, false)

  const moss = PRESETS.find((item) => item.id === 'moss-image')
  assert.equal(moss.sizeRange.max, 2736)
  assert.equal(moss.executionSizeRange.max, 1536)
  assert.equal(generationSizePolicyOf(moss).max, 1536)
})

await check('尺寸策略同时受模型、全局与对齐步长约束', () => {
  const preset = {
    size: 1024,
    sizeStep: 16,
    sizeRange: { min: 512, max: 4096, maxPixels: 16_000_000, step: 16 },
  }
  const policy = generationSizePolicyOf(preset)
  assert.equal(policy.max, LIMITS.width.max)
  assert.equal(policy.maxPixels, LIMITS.size.maxPixels)
  const result = normalizeGenerationSize(4096, 2304, preset)
  assert.equal(result.width % 16, 0)
  assert.equal(result.height % 16, 0)
  assert.ok(result.width <= policy.max && result.height <= policy.max)
  assert.ok(result.width * result.height <= policy.maxPixels)
  assert.equal(generationRatioIdOf(result.width, result.height), '16:9')
})

await check('runtime size policy 可独立解锁，并在缺失时严格回退全局交集', () => {
  const preset = {
    id: 'provider-aware-fixture',
    size: 1024,
    sizeStep: 16,
    sizeRange: { min: 256, max: 2048, maxPixels: 4_194_304, step: 16 },
    executionSizeRange: { min: 256, max: 1536, maxPixels: 2_359_296, step: 16 },
    recommendedMaxPixels: 2_097_152,
  }
  assert.equal(applyRuntimeSizePolicy(preset, null), preset, 'preview 缺失时必须复用原预设对象')
  assert.equal(normalizeGenerationSize(2048, 2048, preset).width, 1536)
  assert.equal(tierGenerationSize('1:1', '2k', preset).available, false)

  const unlocked = applyRuntimeSizePolicy(preset, {
    min: 256,
    max: 2048,
    maxPixels: 4_194_304,
    step: 16,
    recommendedMaxPixels: 4_194_304,
  })
  const normalized = normalizeGenerationSize(2048, 2048, unlocked)
  assert.deepEqual([normalized.width, normalized.height], [2048, 2048])
  assert.equal(tierGenerationSize('1:1', '2k', unlocked).available, true)
  assert.deepEqual(preset.executionSizeRange, {
    min: 256,
    max: 1536,
    maxPixels: 2_359_296,
    step: 16,
  }, '应用策略不得修改原始预设')
})

await check('固定枚举云端模型在归一化阶段落到真实输出尺寸', () => {
  for (const vendor of Object.values(IMAGE_API_VENDORS)) {
    for (const model of vendor.models || []) {
      if (!Array.isArray(model.sizeVariants)) continue
      const preset = cloudPresetOf(vendor.id, model.id)
      for (const variant of preset.sizeVariants) {
        assert.ok(
          variant.width * variant.height <= preset.sizeRange.maxPixels,
          `${preset.id} 的 ${variant.width}×${variant.height} 超出声明面积`,
        )
      }
    }
  }
  const gptImage = cloudPresetOf('openai', 'gpt-image-1')
  assert.deepEqual(
    normalizeGenerationSize(1400, 800, gptImage),
    {
      width: 1536,
      height: 1024,
      changed: true,
      edgeLimited: false,
      pixelLimited: false,
      canonical: true,
      policy: generationSizePolicyOf(gptImage),
    },
  )
  assert.deepEqual(normalizeGenerationSize(700, 1200, gptImage), {
    width: 1024,
    height: 1536,
    changed: true,
    edgeLimited: false,
    pixelLimited: false,
    canonical: true,
    policy: generationSizePolicyOf(gptImage),
  })
  const qwen = cloudPresetOf('siliconflow', 'Qwen/Qwen-Image')
  assert.equal(qwen.sizeRange.max, 1664)
  assert.equal(qwen.sizeRange.maxPixels, 1328 * 1328)
  assert.deepEqual(
    [normalizeGenerationSize(1664, 928, qwen).width, normalizeGenerationSize(1664, 928, qwen).height],
    [1664, 928],
  )
})

await check('档位尺寸按比例换算并遵守模型安全边界', () => {
  const high = {
    size: 1024,
    sizeStep: 16,
    sizeRange: { min: 256, max: 2048, maxPixels: 4_194_304, step: 16 },
    recommendedMaxPixels: 2_097_152,
  }
  const square = tierGenerationSize('1:1', '1k', high)
  assert.equal(square.width, 1024)
  assert.equal(square.height, 1024)
  assert.equal(square.recommended, true)
  const recommendedSquare = tierGenerationSize('1:1', '1.5k', high)
  assert.ok(recommendedSquare.width * recommendedSquare.height <= high.recommendedMaxPixels)
  const customAspect = tierGenerationSizeForAspect(5 / 4, '1.5k', high)
  assert.equal(generationRatioIdOf(customAspect.width, customAspect.height), '', '5:4 不应被误标成契约比例')
  assert.ok(Math.abs((customAspect.width / customAspect.height) - 1.25) < 0.02, '自定义比例切换档位必须保持不变')
  const cinematic = tierGenerationSize('21:9', '1.5k', high)
  assert.ok(cinematic.width <= 2048 && cinematic.height <= 2048)
  assert.equal(generationRatioIdOf(cinematic.width, cinematic.height), '21:9')
  assert.equal(cinematic.available, true)
  assert.deepEqual(
    generationSizeForRatio('21:9', high, 1024, 1024),
    tierGenerationSize('21:9', '1k', high),
    '按比例重算时保留当前最接近的可用档位',
  )
  assert.equal(tierGenerationSize('1:1', '2k', high).available, false, '未回填 4MP 证据前 2K 不开放')
  assert.equal(
    tierGenerationSize('16:9', '2k', { ...high, recommendedMaxPixels: high.sizeRange.maxPixels }).available,
    true,
    '推荐面积放开后，非方形 2K 不应因长边封顶而被误判为不可用',
  )
  assert.equal(
    tierGenerationSize('21:9', '2k', { ...high, recommendedMaxPixels: high.sizeRange.maxPixels }).available,
    false,
    '与上一档实际落点相同的档位不应重复展示',
  )
  assert.equal(
    tierGenerationSize('16:9', '1.5k', {
      ...high,
      sizeRange: { ...high.sizeRange, max: 1024, maxPixels: 4_194_304 },
      recommendedMaxPixels: 4_194_304,
    }).available,
    false,
    '仅能输出 1K 的模型不得开启 1.5K',
  )
  const limited = tierGenerationSize('16:9', '2k', {
    ...high,
    sizeRange: { ...high.sizeRange, max: 1024, maxPixels: 1_048_576 },
  })
  assert.ok(limited.width <= 1024 && limited.height <= 1024)
  assert.ok(limited.width * limited.height <= 1_048_576)
})

await check('SDXL Lightning 开启 Hires Fix 后全部 8 种画幅均开放 1.5K 与 2K 精修', () => {
  const sdxl = PRESETS.find((item) => item.id === 'sdxl-lightning')
  assert.ok(sdxl)
  for (const ratioId of Object.keys(GENERATION_RATIOS)) {
    const t1k = tierGenerationSize(ratioId, '1k', sdxl, { allowHiresFix: true })
    const t15k = tierGenerationSize(ratioId, '1.5k', sdxl, { allowHiresFix: true })
    const t2k = tierGenerationSize(ratioId, '2k', sdxl, { allowHiresFix: true })
    assert.equal(t1k.available, true, `${ratioId} 1K 应可用`)
    assert.equal(t1k.hiresFixRequired, false, `${ratioId} 1K 不应启用精修`)
    assert.equal(t15k.available, true, `${ratioId} 1.5K 应可用`)
    assert.equal(t15k.hiresFixRequired, true, `${ratioId} 1.5K 应走精修`)
    assert.equal(t2k.available, true, `${ratioId} 2K 应可用`)
    assert.equal(t2k.hiresFixRequired, true, `${ratioId} 2K 应走精修`)
    assert.ok(Math.max(t2k.width, t2k.height) <= LIMITS.width.max, `${ratioId} 2K 不得超过全局长边上限`)
    assert.ok(t2k.width * t2k.height <= sdxl.hiresFixMaxPixels, `${ratioId} 2K 不得超过 hiresFixMaxPixels`)
    assert.ok(t2k.width * t2k.height > t15k.width * t15k.height * 1.05, `${ratioId} 2K 应明显大于 1.5K`)
    assert.equal(generationRatioIdOf(t2k.width, t2k.height), ratioId, `${ratioId} 2K 应保持目标画幅`)
  }
  const cappedHires = { ...sdxl, hiresFixMaxPixels: 2_097_152 }
  assert.equal(tierGenerationSize('3:4', '1.5k', cappedHires, { allowHiresFix: true }).available, true)
  assert.equal(tierGenerationSize('3:4', '2k', cappedHires, { allowHiresFix: true }).available, false)
})

summary()
