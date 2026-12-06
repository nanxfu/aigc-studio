// LoRA 读卡器第 1 层（文件头）纯逻辑测试。
//
// 运行：node test/check-lora-card.mjs

import assert from 'node:assert/strict'

import {
  applyLoraCard,
  familiesCompatible,
  loraWarnings,
  readLoraHeader,
  tagFrequencyOf,
} from '../shared/lora-card.js'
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
  'lora_unet_down_blocks_0_attentions_0_to_q.lora_down.weight': { dtype: 'F16', shape: [32, 1280], data_offsets: [0, 2] },
  'lora_te1_text_model_encoder_layers_0_mlp_fc1.lora_up.weight': { dtype: 'F16', shape: [1280, 32], data_offsets: [2, 4] },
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
    'lora_unet_double_blocks_0_img_attn_proj.lora_down.weight': { dtype: 'F16', shape: [16, 16], data_offsets: [0, 1] },
  })
  assert.equal(flux.family, 'flux2')
  const wan = readLoraHeader({
    'diffusion_model.blocks.0.self_attn.q.lora_A.weight': { dtype: 'F16', shape: [16, 16], data_offsets: [0, 1] },
  })
  assert.equal(wan.family, 'wan')
  const ltx = readLoraHeader({
    'lora_unet_transformer.layers.0.attn1.to_q.lora_down.weight': { dtype: 'F16', shape: [16, 16], data_offsets: [0, 1] },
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
})

await check('读卡：低秩 / LyCORIS 网络给出更保守的权重区间', () => {
  const lowDim = readLoraHeader({
    __metadata__: { ss_network_dim: '4' },
    'lora_unet_down_blocks_0.attn.lora_down.weight': { dtype: 'F16', shape: [4, 4], data_offsets: [0, 1] },
  })
  assert.deepEqual(lowDim.weightRange, { min: 0.7, max: 1.0 })
  const lycoris = readLoraHeader({
    __metadata__: { ss_network_module: 'lycoris.kohya' },
    'lora_unet_down_blocks_0.attn.lora_down.weight': { dtype: 'F16', shape: [4, 4], data_offsets: [0, 1] },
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
  assert.equal(familiesCompatible('sdxl', 'flux2'), false)
  const warnings = loraWarnings(
    { family: 'flux2', weightRange: { min: 0.4, max: 0.7 } },
    { family: 'SDXL' },
    0.9,
  )
  assert.deepEqual(warnings.map((item) => item.id), ['lora.family_mismatch', 'lora.weight_out_of_range'])
  assert.deepEqual(loraWarnings({ family: 'sdxl' }, { family: 'SDXL' }, 0.6), [])
})

summary()
