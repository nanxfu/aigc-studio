/**
 * 灵感提示词的纯逻辑：第三方 baseModel → 内置图像模型智能匹配、以及宽高比匹配。
 */

import { DEFAULT_RATIOS } from '../studio/presets.js'
import { inpaintOnlyOf, presetAvailableForProvider } from './preset.js'

const MODEL_MATCH_RULES = [
  { pattern: /\bkrea\b/i, ids: ['krea-2'], families: ['krea'] },
  { pattern: /\bqwen\b/i, ids: ['qwen-image-2.1'], families: ['qwen'] },
  { pattern: /\bz[-_\s]?image\b/i, ids: ['z-image-turbo'], families: ['z-image'] },
  { pattern: /\bmoss\b/i, ids: ['moss-image'], families: ['moss'] },
  { pattern: /\bsana\b/i, ids: ['sana-sprint-1.6b'], families: ['sana'] },
  { pattern: /\b(anima|illustrious|pony|noobai|anime)\b/i, ids: ['anima-turbo-v1.1'], families: ['anima'] },
  { pattern: /\bflux\b/i, ids: ['flux2-klein-9b', 'flux2-klein-4b'], families: ['flux'] },
  { pattern: /\bsdxl\b/i, ids: ['realvisxl-lightning', 'sdxl-lightning'], families: ['sdxl'], preferRealvis: true },
]

/**
 * 按第三方作品的 baseModel / modelName 匹配当前算力下可用的内置图像预设。
 * 找不到匹配或模型在当前算力下不可用时返回 null（调用方保留当前模型）。
 */
export function matchPresetForInspiration({ baseModel = '', modelName = '' } = {}, presets = [], provider = '') {
  const list = Array.isArray(presets) ? presets : []
  if (list.length === 0) return null

  const imagePresets = list.filter((preset) => (
    preset
    && preset.id
    && preset.mediaType !== 'video'
    && !inpaintOnlyOf(preset)
    && (!provider || presetAvailableForProvider(preset, provider))
  ))
  if (imagePresets.length === 0) return null

  const combined = `${String(baseModel || '').trim()} ${String(modelName || '').trim()}`.trim()
  if (!combined) return null

  for (const rule of MODEL_MATCH_RULES) {
    if (!rule.pattern.test(combined)) continue

    let candidateIds = rule.ids
    if (rule.preferRealvis && !/\b(real|photo|realistic|portrait|film)\b/i.test(combined)) {
      candidateIds = ['sdxl-lightning', 'realvisxl-lightning']
    }

    for (const id of candidateIds) {
      const exact = imagePresets.find((preset) => preset.id === id)
      if (exact) return exact
    }
    const byFamily = imagePresets.find((preset) => (
      typeof preset.family === 'string'
      && rule.families.includes(preset.family.toLowerCase())
    ))
    if (byFamily) return byFamily
  }

  return null
}

/**
 * 将原图宽高映射到软件内最接近的标准画幅比例 id（如 '3:4', '16:9'）。
 */
export function matchRatioIdForDimensions(width, height) {
  const w = Number(width)
  const h = Number(height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return ''
  const targetRatio = w / h
  let bestId = ''
  let bestDiff = Number.POSITIVE_INFINITY
  for (const ratio of DEFAULT_RATIOS) {
    const candidate = ratio.width / ratio.height
    const diff = Math.abs(Math.log(targetRatio / candidate))
    if (diff < bestDiff) {
      bestDiff = diff
      bestId = ratio.id
    }
  }
  return bestId
}
