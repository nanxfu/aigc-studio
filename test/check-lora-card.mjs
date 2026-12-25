// LoRA 读卡器第 1 层（文件头）纯逻辑测试。
//
// 运行：node test/check-lora-card.mjs

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  enrichLoraCardWithLlm,
  inspectLoraUrl,
  lookupLoraByHash,
  lookupLoraByPath,
} from '../server/local-gpu/lora-reader.js'
import { createLoraCardAiCache, createLoraLookupCache } from '../server/local-gpu/lora-cache.js'
import { createLoraRecipeStore } from '../server/local-gpu/lora-recipes.js'
import {
  applyLoraCard,
  civitaiVersionToCard,
  extractWeightRangeFromText,
  familiesCompatible,
  isLegacyUnverifiedCivitaiCard,
  isNonLoraAsset,
  loraWarnings,
  mapBaseModelFamily,
  mergeLoraCard,
  parseLoraUrl,
  pinLoraSuggestions,
  readLoraHeader,
  splitTriggerWords,
  styleLoraToActiveLoras,
  tagFrequencyOf,
} from '../shared/lora-card.js'
import {
  buildRecipeFromForm,
  buildRecipeFromInspirationResource,
  linkRecipeBaseModel,
  mergeRecipeTriggers,
  mergeTriggerPrefix,
  normalizeLoraRecipe,
  normalizeLoraSlot,
  recipeToFormPatch,
  setRecipeLoraScale,
} from '../shared/lora-recipes.js'
import { lintPrompt } from '../shared/prompt-linter.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

const sdxlHeader = {
  __metadata__: {
    ss_network_module: 'networks.lora',
    ss_network_dim: '32',
    ss_network_alpha: '16',
    ss_tag_frequency: JSON.stringify({
      '10_style': { my_style_v1: 120, soft_light: 40 },
      '1_general': { solo: 300 },
    }),
  },
  'lora_unet_down_blocks_0_attentions_0_to_q.lora_down.weight': {
    dtype: 'F16',
    shape: [32, 1280],
    data_offsets: [0, 2],
  },
  'lora_te1_text_model_encoder_layers_0_mlp_fc1.lora_up.weight': {
    dtype: 'F16',
    shape: [1280, 32],
    data_offsets: [2, 4],
  },
}

await check('读卡：SDXL 头部识别架构 / 维度 / 触发词（原词锁定）', () => {
  const card = readLoraHeader(sdxlHeader, { fileName: 'myStyle.safetensors' })
  assert.equal(card.ok, true)
  assert.equal(card.family, 'sdxl')
  assert.equal(card.dim, 32)
  assert.equal(card.alpha, 16)
  assert.equal(card.name, 'myStyle.safetensors')
  // 词频降序：solo(300) → my_style_v1(120) → soft_light(40)
  assert.deepEqual(card.triggers, ['solo', 'my_style_v1', 'soft_light'])
  assert.equal(card.trainedTags, 3)
  assert.equal(card.tensorCount, 2)
  assert.deepEqual(card.weightRange, { min: 0.5, max: 0.9 })
})

await check('读卡：FLUX / Wan / LTX 通过张量前缀区分', () => {
  const flux = readLoraHeader({
    'lora_unet_double_blocks_0_img_attn_proj.lora_down.weight': {
      dtype: 'F16',
      shape: [16, 16],
      data_offsets: [0, 1],
    },
  })
  assert.equal(flux.family, 'flux2')
  const wan = readLoraHeader({
    'diffusion_model.blocks.0.self_attn.q.lora_A.weight': {
      dtype: 'F16',
      shape: [16, 16],
      data_offsets: [0, 1],
    },
  })
  assert.equal(wan.family, 'wan')
  const ltx = readLoraHeader({
    'lora_unet_transformer.layers.0.attn1.to_q.lora_down.weight': {
      dtype: 'F16',
      shape: [16, 16],
      data_offsets: [0, 1],
    },
  })
  assert.equal(ltx.family, 'ltx')
})

await check('读卡：非法输入给出明确原因，且用户声明底座不会掩盖「非 LoRA」', () => {
  assert.equal(readLoraHeader('{not json').reason, 'invalid_header')
  assert.equal(readLoraHeader({ __metadata__: {} }).reason, 'no_tensors')
  assert.equal(
    readLoraHeader({ 'model.diffusion_model.input_blocks.0.weight': { dtype: 'F16' } }).reason,
    'not_lora',
  )
  const unknown = readLoraHeader(
    { 'some_prefix.foo.lora_down.weight': { dtype: 'F16', shape: [1], data_offsets: [0, 1] } },
    { declaredFamily: 'sdxl' },
  )
  assert.equal(unknown.ok, true)
  assert.equal(unknown.family, 'sdxl')
  assert.equal(
    readLoraHeader({ 'model.diffusion_model.lora_projection.weight': { dtype: 'F16' } }).reason,
    'not_lora',
  )
})

await check('读卡：低秩 / LyCORIS 网络给出更保守的权重区间', () => {
  const lowDim = readLoraHeader({
    __metadata__: { ss_network_dim: '4' },
    'lora_unet_down_blocks_0.attn.lora_down.weight': {
      dtype: 'F16',
      shape: [4, 4],
      data_offsets: [0, 1],
    },
  })
  assert.deepEqual(lowDim.weightRange, { min: 0.7, max: 1.0 })
  const lycoris = readLoraHeader({
    __metadata__: { ss_network_module: 'lycoris.kohya' },
    'lora_unet_down_blocks_0.attn.lora_down.weight': {
      dtype: 'F16',
      shape: [4, 4],
      data_offsets: [0, 1],
    },
  })
  assert.deepEqual(lycoris.weightRange, { min: 0.4, max: 0.8 })
})

await check('读卡：tag_frequency 容忍字符串 / 对象 / 脏数据', () => {
  assert.deepEqual(tagFrequencyOf('{"a":{"t1":2}}'), [['t1', 2]])
  assert.deepEqual(tagFrequencyOf({ a: { t1: 5 } }), [['t1', 5]])
  assert.deepEqual(tagFrequencyOf('not json'), [])
  assert.deepEqual(tagFrequencyOf({ a: { t1: 'x', t2: -1 } }), [])
})

await check('读卡：合并能力卡只补缺省值，不覆盖用户设置', () => {
  const card = readLoraHeader(sdxlHeader)
  const spec = { id: 'custom', scale: 0.7, trigger: '' }
  const merged = applyLoraCard(spec, card)
  assert.equal(merged.family, 'sdxl')
  assert.equal(merged.trigger, 'solo')
  assert.equal(merged.scale, 0.7)
  const kept = applyLoraCard({ trigger: 'my_own', family: 'sdxl', scale: 0.5 }, card)
  assert.equal(kept.trigger, 'my_own')
})

await check('读卡：底座兼容与权重区间告警', () => {
  assert.equal(familiesCompatible('sdxl', 'SDXL'), true)
  assert.equal(familiesCompatible('illustrious', 'sdxl'), true)
  assert.equal(familiesCompatible('pony', 'sdxl'), true)
  assert.equal(familiesCompatible('noobai', 'sdxl'), true)
  assert.equal(familiesCompatible('anima', 'sdxl'), false)
  assert.equal(familiesCompatible('anima', 'Anima'), true)
  assert.equal(familiesCompatible('flux1', 'flux2'), false)
  assert.equal(familiesCompatible('z-image', 'zimage'), true)
  assert.equal(familiesCompatible('wan22', 'wan'), true)
  assert.equal(familiesCompatible('sdxl', 'flux2'), false)
  const warnings = loraWarnings(
    { family: 'flux2', weightRange: { min: 0.4, max: 0.7 } },
    { family: 'SDXL' },
    0.9,
  )
  assert.deepEqual(
    warnings.map((item) => item.id),
    ['lora.family_mismatch', 'lora.weight_out_of_range'],
  )
  assert.deepEqual(loraWarnings({ family: 'sdxl' }, { family: 'SDXL' }, 0.6), [])
})

await check('URL 解析：Civitai / HuggingFace / ModelScope 与非法链接', () => {
  const civ = parseLoraUrl('https://civitai.com/models/12345/my-lora?modelVersionId=67890')
  assert.equal(civ.ok, true)
  assert.equal(civ.provider, 'civitai')
  assert.equal(civ.modelId, '12345')
  assert.equal(civ.versionId, '67890')

  const hf = parseLoraUrl(
    'https://huggingface.co/alice/pixel-lora/blob/main/weights/px.safetensors',
  )
  assert.equal(hf.ok, true)
  assert.equal(hf.provider, 'huggingface')
  assert.equal(hf.repo, 'alice/pixel-lora')
  assert.equal(hf.weight, 'weights/px.safetensors')
  assert.equal(
    hf.downloadUrl,
    'https://huggingface.co/alice/pixel-lora/resolve/main/weights/px.safetensors',
  )

  const ms = parseLoraUrl(
    'https://modelscope.cn/models/bob/wan-lora/file/view/master/act.safetensors',
  )
  assert.equal(ms.ok, true)
  assert.equal(ms.provider, 'modelscope')
  assert.equal(ms.repo, 'bob/wan-lora')
  assert.equal(ms.weight, 'act.safetensors')

  assert.equal(parseLoraUrl('https://example.com/foo.safetensors').ok, false)
  assert.equal(parseLoraUrl('ftp://huggingface.co/a/b').ok, false)
})

await check('第 2/3 层合并：Civitai 映射与原词锁定防 LLM 幻觉改写', async () => {
  assert.equal(mapBaseModelFamily('Illustrious'), 'sdxl')
  assert.equal(mapBaseModelFamily('Pony'), 'sdxl')
  assert.equal(mapBaseModelFamily('NoobAI'), 'sdxl')
  assert.equal(mapBaseModelFamily('Anima'), 'anima')
  assert.equal(mapBaseModelFamily('Anima Turbo v1.1'), 'anima')
  assert.equal(mapBaseModelFamily('Flux.1 D'), 'flux1')
  assert.equal(mapBaseModelFamily('Flux.2 D'), 'flux2')
  assert.equal(mapBaseModelFamily('Qwen-Image'), 'qwen')
  assert.equal(mapBaseModelFamily('Wan Video 14B'), 'wan')
  assert.equal(mapBaseModelFamily('LTXV 2.5'), 'ltx')

  const l1 = readLoraHeader(sdxlHeader, { fileName: 'myStyle.safetensors' })
  const l2 = civitaiVersionToCard({
    id: 999,
    modelId: 888,
    name: 'v2.0',
    baseModel: 'Pony',
    trainedWords: ['PX_STYLE, soft glow'],
    description: '<p>Use <b>PX_STYLE</b> at weight 0.6-0.85. Avoid 3d render.</p>',
    model: { id: 888, name: 'Pixel Glow', type: 'LORA', nsfw: true },
    files: [
      {
        name: 'pixel_glow.safetensors',
        type: 'Model',
        primary: true,
        sizeKB: 512,
        hashes: { SHA256: 'a'.repeat(64) },
      },
    ],
  })
  assert.equal(l2.ok, true)
  assert.equal(l2.assetType, 'lora')
  assert.equal(l2.bytes, 512 * 1024)
  assert.equal(l2.family, 'sdxl')
  assert.equal(l2.nsfw, true)
  assert.deepEqual(l2.triggers, ['PX_STYLE', 'soft glow'])

  const l3 = {
    ok: true,
    summary: '复古像素柔光画风',
    // 'pixel_synonym_hallucination' 不在原文或训练词中，必须被原词锁定红线过滤掉！
    requiredTriggers: ['PX_STYLE', 'pixel_synonym_hallucination'],
    optionalTriggers: ['soft glow'],
    weightRange: { min: 0.6, max: 0.85 },
    conflicts: ['3d'],
    strongTags: ['pixel art'],
  }
  const merged = mergeLoraCard(l1, l2, l3)
  assert.equal(merged.ok, true)
  assert.deepEqual(merged.layers, ['header', 'hash_lookup', 'ai_semantic'])
  assert.deepEqual(merged.requiredTriggers, ['PX_STYLE'])
  assert.deepEqual(merged.weightRange, { min: 0.6, max: 0.85 })
  assert.deepEqual(merged.conflicts, ['3d'])
  assert.equal(merged.summary, '复古像素柔光画风')
  assert.equal(merged.assetType, 'lora')

  const checkpoint = civitaiVersionToCard(
    {
      id: 3016374,
      modelId: 964011,
      baseModel: 'NoobAI',
      files: [
        { name: 'HomoSimile-NAIXL_v7.09.safetensors', type: 'Model', sizeKB: 6.46 * 1024 * 1024 },
      ],
    },
    { id: 964011, name: 'HomoSimile XL', type: 'Checkpoint' },
  )
  assert.deepEqual(checkpoint, { ok: false, reason: 'checkpoint', modelType: 'Checkpoint' })
  assert.equal(mergeLoraCard(null, checkpoint, null).ok, false)
  assert.equal(
    civitaiVersionToCard({ id: 1, files: [] }, { type: 'LORA' }).reason,
    'no_lora_weights',
  )

  const checkpointLookup = await lookupLoraByHash('b'.repeat(64), {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id: 3016374,
        modelId: 964011,
        files: [{ name: 'HomoSimile-NAIXL_v7.09.safetensors', type: 'Model' }],
      }),
    }),
  })
  assert.equal(checkpointLookup.ok, false)
  assert.equal(checkpointLookup.reason, 'unknown_model_type')
  assert.match(checkpointLookup.message, /无法确认它是 LoRA/)

  const inspectedCheckpoint = await inspectLoraUrl(
    'https://civitai.com/models/964011/homosimile-xl-pony-illustrious-noobai',
    {
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        json: async () => ({
          id: 964011,
          name: 'HomoSimile XL',
          type: 'Checkpoint',
          modelVersions: [{ id: 3016374, modelId: 964011, baseModel: 'NoobAI', files: [] }],
        }),
      }),
    },
  )
  assert.equal(inspectedCheckpoint.ok, false)
  assert.equal(inspectedCheckpoint.reason, 'checkpoint')
  assert.match(inspectedCheckpoint.message, /完整底座模型（Checkpoint）/)
})

await check('L1 Linter 联动：styleLoraToActiveLoras 触发缺触发词/越界/冲突且不误报自动前置', () => {
  const lora = {
    id: 'local',
    name: 'Pixel Glow',
    scale: 1.2,
    trigger: '',
    weightRange: { min: 0.6, max: 0.85 },
    card: {
      ok: true,
      requiredTriggers: ['PX_STYLE'],
      triggers: ['PX_STYLE'],
      conflicts: ['3d'],
    },
  }
  const activeLoras = styleLoraToActiveLoras(lora)
  const issues = lintPrompt({ text: '1girl, 3d, standing', style: 'danbooru', activeLoras })
  const ids = issues.map((item) => item.id)
  assert.ok(ids.includes('lora.missing_trigger'))
  assert.ok(ids.includes('lora.weight_out_of_range'))
  assert.ok(ids.includes('lora.style_conflict'))

  // 已填在 styleLora.trigger（Host 自动前置）时，不再重复报 missing_trigger
  const withAutoTrigger = styleLoraToActiveLoras({ ...lora, trigger: 'PX_STYLE', scale: 0.75 })
  const issues2 = lintPrompt({
    text: '1girl, standing',
    style: 'danbooru',
    activeLoras: withAutoTrigger,
  })
  assert.equal(
    issues2.some((item) => item.id === 'lora.missing_trigger'),
    false,
  )
  assert.equal(
    issues2.some((item) => item.id === 'lora.weight_out_of_range'),
    false,
  )
})

await check('服务端读卡器：隐私模式零外发 + 未配置 LLM 静默跳过 + HF Range 读头', async () => {
  let fetchCalls = 0
  const mockFetch = async () => {
    fetchCalls += 1
    throw new Error('should not be called')
  }
  const skipped = await lookupLoraByHash('a'.repeat(64), {
    allowRemoteLookup: false,
    fetchImpl: mockFetch,
  })
  assert.equal(skipped.ok, false)
  assert.equal(skipped.reason, 'privacy_disabled')
  assert.equal(fetchCalls, 0)

  const llmSkipped = await enrichLoraCardWithLlm({
    name: 'Test',
    description: 'Use foo_trigger at 0.7',
    ctx: {},
    hasConfiguredLlmImpl: () => false,
  })
  assert.equal(llmSkipped.ok, false)
  assert.equal(llmSkipped.reason, 'llm_unconfigured')

  // 构造一个迷你 safetensors 头，测试 HF URL 通过 HTTP Range 0 全量下载读头
  const headerJson = Buffer.from(JSON.stringify(sdxlHeader), 'utf8')
  const lenBuf = Buffer.alloc(8)
  lenBuf.writeBigUInt64LE(BigInt(headerJson.length), 0)
  const fakeBlob = Buffer.concat([lenBuf, headerJson, Buffer.alloc(16)])

  const hfFetch = async (url, init = {}) => {
    if (String(url).endsWith('README.md')) {
      return {
        ok: true,
        status: 200,
        text: async () => 'Recommended weight 0.6-0.8 with my_style_v1.',
      }
    }
    const range = String(init.headers?.Range || '')
    const match = range.match(/bytes=(\d+)-(\d+)/)
    if (!match) return { ok: false, status: 400, arrayBuffer: async () => new ArrayBuffer(0) }
    const slice = fakeBlob.subarray(Number(match[1]), Number(match[2]) + 1)
    return {
      ok: true,
      status: 206,
      arrayBuffer: async () =>
        slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
    }
  }

  const inspected = await inspectLoraUrl(
    'https://huggingface.co/alice/style/blob/main/myStyle.safetensors',
    {
      fetchImpl: hfFetch,
      ctx: { dummy: true },
      hasConfiguredLlmImpl: () => true,
      invokeLlmImpl: async () =>
        JSON.stringify({
          summary: 'SDXL 柔光风格',
          requiredTriggers: ['my_style_v1'],
          optionalTriggers: ['soft_light'],
          weightRange: { min: 0.6, max: 0.8 },
          conflicts: ['photorealistic'],
          strongTags: ['soft_light'],
        }),
    },
  )
  assert.equal(inspected.ok, true)
  assert.equal(inspected.repo, 'alice/style')
  assert.equal(inspected.weight, 'myStyle.safetensors')
  assert.equal(inspected.card.family, 'sdxl')
  assert.deepEqual(inspected.card.layers, ['header', 'hash_lookup', 'ai_semantic'])
  assert.equal(inspected.trigger, 'my_style_v1')
  assert.deepEqual(inspected.weightRange, { min: 0.6, max: 0.8 })
})

await check('L1 联想置顶：当前挂载 LoRA 的触发词置顶并带 LoRA 徽标，与词库去重', () => {
  const activeLoras = styleLoraToActiveLoras({
    id: 'local',
    name: 'Pixel Glow',
    scale: 0.8,
    trigger: 'px_style',
    card: {
      ok: true,
      requiredTriggers: ['px_style'],
      triggers: ['px_style', 'pixel_art'],
      strongTags: ['soft_glow'],
    },
  })
  const base = [
    { tag: 'pixel_art', zh: ['像素画'], cat: 'style', count: 50000 },
    { tag: 'pixel_city', zh: ['像素城市'], cat: 'scene', count: 12000 },
  ]
  const pinned = pinLoraSuggestions(activeLoras, 'px', base, 8)
  assert.equal(pinned[0].tag, 'px_style')
  assert.equal(pinned[0].source, 'lora')
  assert.equal(pinned[0].loraName, 'Pixel Glow')

  const pinnedPix = pinLoraSuggestions(activeLoras, 'pixel', base, 8)
  assert.equal(pinnedPix[0].tag, 'pixel_art')
  assert.equal(pinnedPix[0].source, 'lora')
  assert.equal(pinnedPix.filter((item) => item.tag === 'pixel_art').length, 1)
  assert.equal(pinnedPix[1].tag, 'pixel_city')
})

await check('自定义配方：single 与 Wan 2.2 dual 双专家槽、表单互转与本机持久化 CRUD', () => {
  const dualSlot = normalizeLoraSlot({
    mode: 'dual',
    name: 'Wan Action Pair',
    highNoise: {
      source: 'hf',
      repo: 'org/wan-act',
      weight: 'high.safetensors',
      scale: 0.9,
      trigger: 'fast_spin',
    },
    lowNoise: {
      source: 'hf',
      repo: 'org/wan-act',
      weight: 'low.safetensors',
      scale: 0.6,
      trigger: 'skin_detail',
    },
  })
  assert.equal(dualSlot.mode, 'dual')
  assert.equal(dualSlot.highNoise.stage, 'high_noise')
  assert.equal(dualSlot.lowNoise.stage, 'low_noise')

  const built = buildRecipeFromForm({
    name: '复古像素主力',
    activePreset: { id: 'flux2-klein-4b', family: 'flux2' },
    fields: {
      steps: 8,
      cfg: 3.5,
      negativePrompt: 'blurry',
      styleLora: {
        id: 'custom',
        source: 'hf',
        repo: 'alice/px',
        weight: 'px.safetensors',
        scale: 0.75,
        trigger: 'PXART',
      },
    },
    promptPrefix: 'masterpiece',
  })
  assert.equal(built.ok, true)
  const patch = recipeToFormPatch(built.value, { prompt: '1girl', negativePrompt: '' })
  assert.equal(patch.presetId, 'flux2-klein-4b')
  assert.equal(patch.styleLora.trigger, 'PXART')
  assert.equal(patch.steps, 8)
  assert.equal(patch.prompt, 'masterpiece, 1girl')
  assert.equal(patch.negativePrompt, 'blurry')

  const dir = mkdtempSync(join(tmpdir(), 'aigc-lora-recipes-'))
  try {
    const store = createLoraRecipeStore({ root: dir })
    assert.deepEqual(store.list(), [])
    const s1 = store.save(built.value)
    assert.equal(s1.ok, true)
    assert.equal(store.list().length, 1)
    const dualRecipe = normalizeLoraRecipe({
      name: 'Wan 双专家动作',
      basePresetId: 'wan-2.2-i2v',
      family: 'wan',
      loras: [dualSlot],
      nsfw: true,
    })
    assert.equal(dualRecipe.ok, true)
    assert.equal(store.save(dualRecipe.value).ok, true)
    assert.equal(store.list().length, 2)
    assert.equal(store.remove(s1.recipe.id).ok, true)
    assert.equal(store.list().length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('第 2 层：Civitai 哈希反查 .com→.red 双域回退并回填完整元数据', async () => {
  assert.deepEqual(extractWeightRangeFromText('Recommended weight: 0.6-0.85 for best look'), {
    min: 0.6,
    max: 0.85,
  })
  assert.deepEqual(extractWeightRangeFromText('推荐权重：0.55~0.8'), { min: 0.55, max: 0.8 })
  assert.equal(extractWeightRangeFromText('great style no numbers'), null)

  const calls = []
  const payload = {
    id: 202,
    modelId: 101,
    name: 'v2.0',
    baseModel: 'Illustrious',
    trainedWords: ['PX_STYLE, soft glow'],
    description: '<p>Use PX_STYLE. Recommended weight: 0.6-0.85.</p>',
    model: { id: 101, name: 'Pixel Glow', type: 'LORA', nsfw: true },
    files: [
      {
        name: 'pixel_glow.safetensors',
        type: 'Model',
        primary: true,
        sizeKB: 1024,
        hashes: { SHA256: 'c'.repeat(64) },
      },
    ],
    images: [{ url: 'https://img.example/pixel-glow.png' }],
  }
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url.startsWith('https://civitai.com/')) {
      return { ok: false, status: 404, headers: { get: () => '' }, json: async () => ({}) }
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => '' },
      json: async () => payload,
    }
  }
  const res = await lookupLoraByHash('c'.repeat(64), {
    fetchImpl,
    cache: createLoraLookupCache(),
  })
  assert.equal(res.ok, true)
  assert.equal(res.name, 'Pixel Glow (v2.0)')
  assert.equal(res.family, 'sdxl')
  assert.deepEqual(res.triggers, ['PX_STYLE', 'soft glow'])
  assert.deepEqual(res.weightRange, { min: 0.6, max: 0.85 })
  assert.equal(res.previewUrl, 'https://img.example/pixel-glow.png')
  assert.equal(res.sha256, 'c'.repeat(64))
  assert.ok(calls[0].startsWith('https://civitai.com/api/v1/model-versions/by-hash/'))
  assert.ok(calls[1].startsWith('https://civitai.red/api/v1/model-versions/by-hash/'))
})

await check('第 2 层：按 (inode, mtime, size) 缓存命中 / 持久化 / 文件变化失效 / 离线降级', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aigc-lora-l2-cache-'))
  try {
    const file = join(dir, 'style.safetensors')
    writeFileSync(file, Buffer.from('fake-safetensors-payload-1'))
    const cacheFile = join(dir, 'cache', 'lookup.json')
    let fetchCalls = 0
    const payload = {
      id: 303,
      modelId: 404,
      name: 'v1',
      baseModel: 'SDXL',
      trainedWords: ['cache_style'],
      model: { id: 404, name: 'Cache Style', type: 'LORA' },
      files: [{ name: 'cache.safetensors', type: 'Model', primary: true, sizeKB: 512 }],
    }
    const fetchImpl = async () => {
      fetchCalls += 1
      return { ok: true, status: 200, headers: { get: () => '' }, json: async () => payload }
    }
    const cache = createLoraLookupCache({ file: cacheFile })
    const first = await lookupLoraByPath(file, { fetchImpl, cache })
    assert.equal(first.ok, true)
    assert.equal(fetchCalls, 1)

    // 同进程命中：不重复算哈希 / 不联网
    const hit = await lookupLoraByPath(file, { fetchImpl, cache })
    assert.equal(hit.ok, true)
    assert.equal(hit.cached, true)
    assert.equal(fetchCalls, 1)

    // 新实例从磁盘缓存恢复后仍命中
    const diskCache = createLoraLookupCache({ file: cacheFile })
    const diskHit = await lookupLoraByPath(file, { fetchImpl, cache: diskCache })
    assert.equal(diskHit.ok, true)
    assert.equal(diskHit.cached, true)
    assert.equal(fetchCalls, 1)

    // mtime 变化使 (inode, mtime, size) 失效并重新反查
    const later = new Date(Date.now() + 5000)
    utimesSync(file, later, later)
    const refreshed = await lookupLoraByPath(file, { fetchImpl, cache })
    assert.equal(refreshed.ok, true)
    assert.equal(fetchCalls, 2)

    // 隐私模式零外发
    const skipped = await lookupLoraByPath(file, {
      allowRemoteLookup: false,
      fetchImpl,
      cache,
    })
    assert.equal(skipped.reason, 'privacy_disabled')
    assert.equal(fetchCalls, 2)

    // 离线 / 断网不得抛出，返回明确失败原因供上层回退第 1 层
    const offline = await lookupLoraByPath(file, {
      fetchImpl: async () => {
        throw new Error('offline')
      },
      cache: createLoraLookupCache(),
    })
    assert.equal(offline.ok, false)
    assert.equal(offline.reason, 'network_error')
    const missing = await lookupLoraByPath(join(dir, 'missing.safetensors'), { fetchImpl, cache })
    assert.equal(missing.ok, false)
    assert.equal(missing.reason, 'file_missing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('第 3 层：模拟 LLM 读卡生成中文标签/摘要/权重并落盘缓存，原词锁定过滤幻觉', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aigc-lora-l3-cache-'))
  try {
    const cacheFile = join(dir, 'cache', 'ai.json')
    let calls = 0
    const invoke = async () => {
      calls += 1
      return JSON.stringify({
        summary: '柔光像素风格',
        zhTags: ['柔光', '像素风', '柔光'],
        requiredTriggers: ['PX_STYLE', 'hallucinated_synonym'],
        optionalTriggers: ['soft glow'],
        weightRange: { min: 0.55, max: 0.85 },
        conflicts: ['3d'],
        strongTags: ['pixel art'],
      })
    }
    const args = {
      name: 'Pixel Glow',
      family: 'sdxl',
      triggers: ['PX_STYLE'],
      description: 'Stack PX_STYLE and soft glow at recommended weight 0.55-0.85.',
      ctx: { dummy: true },
      hasConfiguredLlmImpl: () => true,
      invokeLlmImpl: invoke,
    }
    const cache = createLoraCardAiCache({ file: cacheFile })
    const first = await enrichLoraCardWithLlm({
      ...args,
      cache,
      cacheKey: 'e'.repeat(64),
    })
    assert.equal(first.ok, true)
    assert.equal(first.summary, '柔光像素风格')
    assert.deepEqual(first.zhTags, ['柔光', '像素风'])
    assert.deepEqual(first.weightRange, { min: 0.55, max: 0.85 })
    assert.equal(calls, 1)

    // 落盘缓存：新实例从磁盘恢复，缓存命中不再调用 LLM
    const reloaded = createLoraCardAiCache({ file: cacheFile })
    const second = await enrichLoraCardWithLlm({
      ...args,
      cache: reloaded,
      cacheKey: 'e'.repeat(64),
    })
    assert.equal(second.ok, true)
    assert.equal(second.cached, true)
    assert.equal(calls, 1)

    // 前两层已有触发词与中文标签时静默跳过（already_complete）
    const complete = await enrichLoraCardWithLlm({
      ...args,
      zhTags: ['柔光'],
      cache: reloaded,
      cacheKey: 'f'.repeat(64),
    })
    assert.equal(complete.ok, false)
    assert.equal(complete.reason, 'already_complete')
    assert.equal(calls, 1)

    // 合并时仍执行原词锁定：LLM 编造的 requiredTrigger 不在原文 / 已知触发词中，被过滤
    const l1 = readLoraHeader(sdxlHeader, { fileName: 'myStyle.safetensors' })
    const l2 = civitaiVersionToCard({
      id: 1,
      modelId: 2,
      name: 'v1',
      baseModel: 'Illustrious',
      trainedWords: ['PX_STYLE'],
      description: 'Stack PX_STYLE and soft glow at recommended weight 0.55-0.85.',
      model: { id: 2, name: 'Pixel Glow', type: 'LORA' },
      files: [{ name: 'px.safetensors', type: 'Model', primary: true, sizeKB: 100 }],
    })
    const merged = mergeLoraCard(l1, l2, first)
    assert.deepEqual(merged.requiredTriggers, ['PX_STYLE'])
    assert.deepEqual(merged.zhTags, ['柔光', '像素风'])
    assert.deepEqual(merged.weightRange, { min: 0.55, max: 0.85 })
    assert.equal(merged.summary, '柔光像素风格')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('注入式 AI 读卡缓存：enrichLoraCardWithLlm 通过 cacheFile 落盘复用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aigc-lora-l3-file-'))
  try {
    const cacheFile = join(dir, 'ai-cache.json')
    let calls = 0
    const invokeLlmImpl = async () => {
      calls += 1
      return JSON.stringify({
        summary: '厚涂插画',
        zhTags: ['厚涂'],
        requiredTriggers: [],
        optionalTriggers: [],
        weightRange: null,
        conflicts: [],
        strongTags: [],
      })
    }
    const opts = {
      name: 'Paint',
      description: 'Thick painterly brush strokes.',
      ctx: { dummy: true },
      hasConfiguredLlmImpl: () => true,
      invokeLlmImpl,
      cacheFile,
    }
    const a = await enrichLoraCardWithLlm(opts)
    const b = await enrichLoraCardWithLlm({ ...opts, cacheFile })
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.equal(b.cached, true)
    assert.equal(calls, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('多 LoRA 配方：触发词自动合并去重、权重微调钳制、底模联动与灵感资源一键建配方', () => {
  const built = normalizeLoraRecipe({
    name: '多风格配方',
    basePresetId: 'flux2-klein-4b',
    family: 'flux2',
    loras: [
      {
        id: 'a',
        source: 'url',
        downloadUrl: 'https://civitai.com/api/download/models/1',
        name: 'Style A',
        family: 'flux2',
        scale: 0.8,
        trigger: 'TAG_A, shared_tag',
        weightRange: { min: 0.5, max: 0.9 },
        card: { ok: true, requiredTriggers: ['need_a'], triggers: ['need_a', 'extra_a'] },
      },
      {
        id: 'b',
        source: 'url',
        downloadUrl: 'https://civitai.com/api/download/models/2',
        name: 'Style B',
        family: 'flux2',
        scale: 0.7,
        trigger: 'SHARED_TAG, tag_b',
      },
    ],
    promptPrefix: 'masterpiece',
  })
  assert.equal(built.ok, true)
  assert.equal(built.value.loras.length, 2)
  assert.equal(built.value.loras[0].source, 'url')
  assert.deepEqual(mergeRecipeTriggers(built.value), [
    'TAG_A',
    'shared_tag',
    'need_a',
    'extra_a',
    'tag_b',
  ])
  assert.deepEqual(built.value.triggers, ['TAG_A', 'shared_tag', 'need_a', 'extra_a', 'tag_b'])
  assert.equal(
    mergeTriggerPrefix('shared_tag', ['TAG_A', 'shared_tag', 'need_a']),
    'shared_tag, TAG_A, need_a',
  )

  const clampedHigh = setRecipeLoraScale(built.value, 0, 1.5)
  assert.equal(clampedHigh.ok, true)
  assert.equal(clampedHigh.value.loras[0].scale, 0.9)
  const tunedLow = setRecipeLoraScale(clampedHigh.value, 1, 0.1)
  assert.equal(tunedLow.ok, true)
  assert.equal(tunedLow.value.loras[1].scale, 0.1)

  const linkedSame = linkRecipeBaseModel(tunedLow.value, {
    id: 'flux2-klein-4b',
    pipeline: { loader: 'flux2' },
  })
  assert.equal(linkedSame.ok, true)
  assert.equal(linkedSame.compatible, true)
  assert.deepEqual(linkedSame.incompatible, [])
  const linkedMismatch = linkRecipeBaseModel(tunedLow.value, {
    id: 'sdxl-lightning',
    pipeline: { loader: 'sdxl' },
  })
  assert.equal(linkedMismatch.ok, true)
  assert.equal(linkedMismatch.value.basePresetId, 'sdxl-lightning')
  assert.equal(linkedMismatch.value.family, 'sdxl')
  assert.equal(linkedMismatch.compatible, false)
  assert.deepEqual(linkedMismatch.incompatible, ['Style A', 'Style B'])

  const patch = recipeToFormPatch(built.value, { prompt: '1girl' }, { mergeTriggers: true })
  assert.match(patch.prompt, /masterpiece/)
  assert.match(patch.prompt, /TAG_A/)
  assert.match(patch.prompt, /tag_b/)
  assert.equal(patch.recipeLoras.length, 2)

  const fromInspiration = buildRecipeFromInspirationResource({
    resource: { modelVersionId: 555, modelName: 'Inspiration Pixel', weight: 0.75 },
    detail: { trainedWords: ['PXART, neon ink'] },
    preset: { id: 'flux2-klein-4b', pipeline: { loader: 'flux2' } },
    rating: 'sfw',
  })
  assert.equal(fromInspiration.ok, true)
  assert.equal(fromInspiration.value.basePresetId, 'flux2-klein-4b')
  assert.equal(fromInspiration.value.loras[0].downloadUrl, 'https://civitai.com/api/download/models/555')
  assert.equal(fromInspiration.value.loras[0].trigger, 'PXART')
  assert.equal(fromInspiration.value.loras[0].scale, 0.75)
  assert.equal(fromInspiration.value.promptPrefix, 'PXART, neon ink')
  assert.deepEqual(fromInspiration.value.triggers, ['PXART', 'neon ink'])
})

await check('只收纳 LoRA：拒绝非 LoRA 资产并拦截 HF 底座文件头', async () => {
  assert.equal(isNonLoraAsset({ provider: 'civitai', card: { assetType: 'lora' } }), false)
  assert.equal(isNonLoraAsset({ provider: 'civitai', card: { modelType: 'LORA' } }), false)
  assert.equal(isNonLoraAsset({ provider: 'civitai', card: { modelType: 'Checkpoint' } }), true)
  assert.equal(isNonLoraAsset({ provider: 'civitai', card: { modelType: 'VAE' } }), true)
  assert.equal(isLegacyUnverifiedCivitaiCard({ provider: 'civitai', card: { ok: true } }), true)
  assert.equal(
    isLegacyUnverifiedCivitaiCard({ provider: 'civitai', card: { assetType: 'lora' } }),
    false,
  )
  assert.equal(isLegacyUnverifiedCivitaiCard({ source: 'local', assetId: 'a'.repeat(64) }), false)

  // HF 链接指向非 LoRA（Checkpoint）safetensors 时，inspectLoraUrl 必须返回 ok: false
  const ckptHeader = Buffer.from(
    JSON.stringify({
      'model.diffusion_model.input_blocks.0.0.weight': {
        dtype: 'F16',
        shape: [320, 4, 3, 3],
        data_offsets: [0, 16],
      },
    }),
    'utf8',
  )
  const lenBuf = Buffer.alloc(8)
  lenBuf.writeBigUInt64LE(BigInt(ckptHeader.length), 0)
  const fakeCkptBlob = Buffer.concat([lenBuf, ckptHeader, Buffer.alloc(16)])
  const rejected = await inspectLoraUrl(
    'https://huggingface.co/alice/base-ckpt/blob/main/base.safetensors',
    {
      allowLlm: false,
      fetchImpl: async (url, init = {}) => {
        if (String(url).endsWith('README.md')) {
          return { ok: false, status: 404, text: async () => '' }
        }
        const match = String(init.headers?.Range || '').match(/bytes=(\d+)-(\d+)/)
        const slice = fakeCkptBlob.subarray(Number(match[1]), Number(match[2]) + 1)
        return {
          ok: true,
          status: 206,
          arrayBuffer: async () =>
            slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
        }
      },
    },
  )
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'not_lora')
})

await check('splitTriggerWords：仅在括号层级为 0 时拆逗号，避免拆碎模板备选词', () => {
  assert.deepEqual(
    splitTriggerWords([
      'Medium Pectoral Muscles.',
      'Large Pectoral Muscle. Big Pectoral Muscles.',
      'His chest size is (AVGMALECHST, MALECHEST-AVERAGE, AVERAGEMALECHESTPECTORALSIZE)',
      'His Chest Size is (Medium Chest Pectorals, MEDMALECHST, MALECHEST-MEDIUM, MEDIUMMALECHESTPECTORALSIZE)',
      'His chest size is (Oversized, OVRSZDMLECHST, EXTRA)',
    ]),
    [
      'Medium Pectoral Muscles.',
      'Large Pectoral Muscle. Big Pectoral Muscles.',
      'His chest size is (AVGMALECHST, MALECHEST-AVERAGE, AVERAGEMALECHESTPECTORALSIZE)',
      'His Chest Size is (Medium Chest Pectorals, MEDMALECHST, MALECHEST-MEDIUM, MEDIUMMALECHESTPECTORALSIZE)',
      'His chest size is (Oversized, OVRSZDMLECHST, EXTRA)',
    ],
  )
  // 顶层英文/中文逗号正常拆分，嵌套 () / [] / {} / （） 内逗号保留
  assert.deepEqual(
    splitTriggerWords(['alpha, beta，(gamma, delta), [eps, zeta], {eta, theta}，（中, 括）']),
    ['alpha', 'beta', '(gamma, delta)', '[eps, zeta]', '{eta, theta}', '（中, 括）'],
  )
  // 未闭合左括号后不误拆；孤立右括号不破坏后续顶层拆分
  assert.deepEqual(
    splitTriggerWords(['one, (two, three', 'four), five']),
    ['one', '(two, three', 'four)', 'five'],
  )
  // 大小写不敏感去重并保留首次大小写、过滤非字符串、尊重 limit
  assert.deepEqual(
    splitTriggerWords([null, '  TAG_A , tag_a , TAG_B , TAG_C '], 2),
    ['TAG_A', 'TAG_B'],
  )
})

summary()
