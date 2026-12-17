// LoRA 读卡器第 1 层（文件头）纯逻辑测试。
//
// 运行：node test/check-lora-card.mjs

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  enrichLoraCardWithLlm,
  inspectLoraUrl,
  lookupLoraByHash,
} from '../server/local-gpu/lora-reader.js'
import { createLoraRecipeStore } from '../server/local-gpu/lora-recipes.js'
import {
  applyLoraCard,
  civitaiVersionToCard,
  familiesCompatible,
  isLegacyUnverifiedCivitaiCard,
  isNonLoraAsset,
  loraWarnings,
  mapBaseModelFamily,
  mergeLoraCard,
  parseLoraUrl,
  pinLoraSuggestions,
  readLoraHeader,
  styleLoraToActiveLoras,
  tagFrequencyOf,
} from '../shared/lora-card.js'
import {
  buildRecipeFromForm,
  normalizeLoraRecipe,
  normalizeLoraSlot,
  recipeToFormPatch,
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

summary()
