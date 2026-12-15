/**
 * PR 3B：算力 × 模型 × 实验能力分层语义纯逻辑单测（纯 Node，无第三方构建依赖）。
 *
 * 运行：node test/model-picker-experimental.mjs
 */

import assert from 'node:assert/strict'
import { register } from 'node:module'

const webpHookSource = `
export async function load(url, context, nextLoad) {
  if (url.endsWith('.webp')) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    }
  }
  return nextLoad(url, context)
}
`
register(`data:text/javascript,${encodeURIComponent(webpHookSource)}`, import.meta.url)

const { PUBLIC_PRESETS } = await import('../shared/models.ui.generated.js')
const { MESH3D } = await import('../shared/contract.js')
const { zh } = await import('../web/dict/zh.js')
const { en } = await import('../web/dict/en.js')
const {
  POSTERS,
  isExperimentalPreset,
  partitionPickerItems,
  posterOf,
  splitExperimentalPresets,
} = await import('../web/studio/modelPicker/modelPickerLogic.js')

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`  PASS  ${name}`)
}

await test('1. isExperimentalPreset 精确识别 3 个实验模型，不误伤常规与 NSFW 模型', () => {
  const experimentalIds = PUBLIC_PRESETS.filter(isExperimentalPreset).map((item) => item.id).sort()
  assert.deepEqual(experimentalIds, ['flux3-klein', 'krea-2', 'moss-image'])

  for (const stableId of [
    'sdxl-lightning', 'realvisxl-lightning', 'biglust-v16', 'lustify-endgame-dmd2',
    'sana-sprint-1.6b', 'z-image-turbo', 'qwen-image-2.1', 'flux2-klein-4b',
    'flux2-klein-9b', 'chroma1-hd', 'anima-turbo-v1.1', 'wai-nsfw-illustrious',
  ]) {
    const preset = PUBLIC_PRESETS.find((item) => item.id === stableId)
    assert.ok(preset, `缺少预期模型：${stableId}`)
    assert.equal(isExperimentalPreset(preset), false, `${stableId} 不应被误判为实验模型`)
  }
})

await test('2. isExperimentalPreset 支持显式布尔标记、实测毕业与描述兜底', () => {
  assert.equal(isExperimentalPreset(null), false)
  assert.equal(isExperimentalPreset({ id: 'explicit-on', experimental: true }), true)
  assert.equal(isExperimentalPreset({ id: 'explicit-off', experimental: false, requiresRuntimePlan: true }), false)
  assert.equal(
    isExperimentalPreset({
      id: 'graduated',
      requiresRuntimePlan: true,
      steadySeconds: 12.5,
      description: { zh: '稳定模型', en: 'Stable model' },
    }),
    false,
  )
  assert.equal(isExperimentalPreset({ id: 'zh-desc', description: { zh: '实验接入模型' } }), true)
  assert.equal(isExperimentalPreset({ id: 'en-desc', description: { en: 'Model (experimental)' } }), true)
  const trellis2 = MESH3D.models.find((item) => item.id === 'trellis2-4b')
  assert.ok(trellis2)
  assert.equal(isExperimentalPreset(trellis2), true)
})

await test('3. splitExperimentalPresets 随 showExperimental 开关正确分流与合并', () => {
  const moss = PUBLIC_PRESETS.find((item) => item.id === 'moss-image')
  const flux2 = PUBLIC_PRESETS.find((item) => item.id === 'flux2-klein-4b')
  const krea = PUBLIC_PRESETS.find((item) => item.id === 'krea-2')
  const list = [flux2, moss, krea]

  const collapsed = splitExperimentalPresets(list, false)
  assert.deepEqual(collapsed.stableItems.map((i) => i.id), ['flux2-klein-4b'])
  assert.deepEqual(collapsed.experimentalItems.map((i) => i.id), ['moss-image', 'krea-2'])

  const expanded = splitExperimentalPresets(list, true)
  assert.deepEqual(expanded.stableItems.map((i) => i.id), ['flux2-klein-4b', 'moss-image', 'krea-2'])
  assert.deepEqual(expanded.experimentalItems, [])
})

await test('4. partitionPickerItems 在云端与本机下保持算力优先 × 实验正交分层', () => {
  const sdxl = PUBLIC_PRESETS.find((item) => item.id === 'sdxl-lightning')
  const moss = PUBLIC_PRESETS.find((item) => item.id === 'moss-image')
  const list = [sdxl, moss]

  const colabCollapsed = partitionPickerItems({
    visibleList: list,
    provider: 'colab',
    localGpu: null,
    activeTabId: 'all',
    hardware: null,
    modelStateOf: null,
    isCloudKeyMissing: () => false,
    showExperimental: false,
  })
  assert.deepEqual(colabCollapsed.currentItems.map((i) => i.id), ['sdxl-lightning'])
  assert.deepEqual(colabCollapsed.experimentalItems.map((i) => i.id), ['moss-image'])
  assert.deepEqual(colabCollapsed.otherProviderItems, [])

  const colabExpanded = partitionPickerItems({
    visibleList: list,
    provider: 'colab',
    localGpu: null,
    activeTabId: 'all',
    hardware: null,
    modelStateOf: null,
    isCloudKeyMissing: () => false,
    showExperimental: true,
  })
  assert.deepEqual(colabExpanded.currentItems.map((i) => i.id), ['sdxl-lightning', 'moss-image'])
  assert.deepEqual(colabExpanded.experimentalItems, [])

  // Kaggle 不可用的实验模型应优先落入 otherProviderItems，不进 experimentalItems
  const kaggle = partitionPickerItems({
    visibleList: list,
    provider: 'kaggle',
    localGpu: null,
    activeTabId: 'all',
    hardware: null,
    modelStateOf: null,
    isCloudKeyMissing: () => false,
    showExperimental: false,
  })
  assert.deepEqual(kaggle.currentItems.map((i) => i.id), ['sdxl-lightning'])
  assert.deepEqual(kaggle.experimentalItems, [])
  assert.deepEqual(kaggle.otherProviderItems.map((i) => i.id), ['moss-image'])
})

await test('5. 全部生图 PUBLIC_PRESETS 直接命中 POSTERS 且中英字典新增键严格同构', () => {
  const imagePresets = PUBLIC_PRESETS.filter((preset) => preset.mediaType !== 'video')
  assert.ok(imagePresets.length >= 15)
  for (const preset of imagePresets) {
    assert.ok(POSTERS[preset.id], `POSTERS 缺少生图模型直接映射：${preset.id}`)
    assert.ok(posterOf({ id: preset.id }), `posterOf 应命中：${preset.id}`)
  }
  for (const videoId of [
    'wan22-i2v-a14b',
    'wan22-rapid-aio-nsfw',
    'ltx-2.5',
    'ltx-2.5-nsfw',
    'minimax-h3-turbo',
  ]) {
    assert.ok(posterOf({ id: videoId }), `posterOf 应命中视频模型：${videoId}`)
  }
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(zhKeys, enKeys)
  for (const key of [
    'studio.preset.experimentalBadge',
    'studio.preset.experimentalHint',
    'studio.preset.experimentalGroup',
    'studio.preset.showExperimental',
  ]) {
    assert.ok(zh[key] && en[key], `缺少双语键：${key}`)
  }
})

console.log(`\n全部通过（${passed} 项）`)
