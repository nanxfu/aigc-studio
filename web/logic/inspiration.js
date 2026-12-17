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
  { pattern: /\b(anima|illustrious|pony|noobai|anime)\b/i, ids: ['anima-turbo-v1.1'], nsfwIds: ['wai-nsfw-illustrious', 'anima-turbo-v1.1'], families: ['anima'] },
  { pattern: /\bflux\b/i, ids: ['flux2-klein-9b', 'flux2-klein-4b'], families: ['flux'] },
  { pattern: /\bsdxl\b/i, ids: ['realvisxl-lightning', 'sdxl-lightning'], families: ['sdxl'], preferRealvis: true },
]

const VIDEO_MODEL_MATCH_RULES = [
  { pattern: /\b(minimax|hailuo)\b/i, ids: ['MiniMaxAI/MiniMax-H3'], nsfwIds: ['minimax-h3-10eros-nsfw', 'MiniMaxAI/MiniMax-H3'], families: ['minimax'] },
  { pattern: /\bwan\b/i, ids: ['wan22-i2v-a14b', 'wan22-t2v', 'wan22-i2v', 'Wan-AI/Wan2.2-T2V-A14B'], nsfwIds: ['wan22-rapid-aio-nsfw', 'wan22-i2v-a14b', 'wan22-t2v', 'wan22-i2v', 'Wan-AI/Wan2.2-T2V-A14B'], families: ['wan'] },
  { pattern: /\bseedance\b/i, ids: [], families: ['seedance'] },
  { pattern: /\bveo\b/i, ids: [], families: ['veo'] },
  { pattern: /\bkling\b/i, ids: [], families: ['kling'] },
  { pattern: /\b(sora|openai)\b/i, ids: [], families: ['sora', 'openai'] },
  { pattern: /\bltx(?:v|[-_\s]?\d)?\b/i, ids: ['ltx-2.5'], nsfwIds: ['ltx-2.5-nsfw', 'ltx-2.5'], families: ['ltx'] },
  { pattern: /\bhunyuan\b/i, ids: [], families: ['hunyuan'] },
]

/**
 * 按第三方作品的 baseModel / modelName 匹配当前算力下可用的内置预设（图文隔离）。
 * 找不到匹配或模型在当前算力下不可用时返回 null（调用方保留当前模型）。
 */
export function matchPresetForInspiration({ baseModel = '', modelName = '', mediaType = 'image', rating = 'sfw' } = {}, presets = [], provider = '') {
  const list = Array.isArray(presets) ? presets : []
  if (list.length === 0) return null

  const isVideo = mediaType === 'video'
  const isNsfw = rating === 'nsfw'
  const candidates = list.filter((preset) => (
    preset
    && preset.id
    && (isVideo ? preset.mediaType === 'video' : preset.mediaType !== 'video')
    && !inpaintOnlyOf(preset)
    && (!provider || presetAvailableForProvider(preset, provider))
  ))
  if (candidates.length === 0) return null

  const combined = `${String(baseModel || '').trim()} ${String(modelName || '').trim()}`.trim()
  if (!combined) return null

  const rules = isVideo ? VIDEO_MODEL_MATCH_RULES : MODEL_MATCH_RULES
  for (const rule of rules) {
    if (!rule.pattern.test(combined)) continue

    let candidateIds = isNsfw && Array.isArray(rule.nsfwIds) ? rule.nsfwIds : rule.ids
    if (!isVideo && rule.preferRealvis && !/\b(real|photo|realistic|portrait|film)\b/i.test(combined)) {
      candidateIds = ['sdxl-lightning', 'realvisxl-lightning']
    }

    for (const id of candidateIds) {
      const exact = candidates.find((preset) => preset.id === id)
      if (exact) return exact
    }
    const byFamily = candidates.find((preset) => (
      typeof preset.family === 'string'
      && rule.families.includes(preset.family.toLowerCase())
    ))
    if (byFamily) return byFamily
  }

  return null
}

function parseRatioId(id) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(String(id || ''))
  if (!match) return null
  const w = Number(match[1])
  const h = Number(match[2])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return w / h
}

/**
 * 将原图或视频宽高映射到软件内最接近的标准画幅比例 id（如 '3:4', '16:9'）。
 * 传入 allowedRatios（如视频预设支持的 ratios 列表）时，只在允许范围内挑最接近的比例。
 */
export function matchRatioIdForDimensions(width, height, allowedRatios = null) {
  const w = Number(width)
  const h = Number(height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return ''
  const targetRatio = w / h

  const pool = Array.isArray(allowedRatios) && allowedRatios.length > 0
    ? allowedRatios
        .map((id) => ({ id: String(id), value: parseRatioId(id) }))
        .filter((entry) => entry.value !== null)
    : DEFAULT_RATIOS.map((ratio) => ({ id: ratio.id, value: ratio.width / ratio.height }))

  let bestId = ''
  let bestDiff = Number.POSITIVE_INFINITY
  for (const ratio of pool) {
    const diff = Math.abs(Math.log(targetRatio / ratio.value))
    if (diff < bestDiff) {
      bestDiff = diff
      bestId = ratio.id
    }
  }
  return bestId
}

/**
 * 从当前灵感流条目中启发式提炼高频标签，排除已选中的包含/屏蔽词。
 */
export function extractSuggestedTags(items = [], { include = [], exclude = [], limit = 14 } = {}) {
  const list = Array.isArray(items) ? items : []
  const taken = new Set(
    [...(Array.isArray(include) ? include : []), ...(Array.isArray(exclude) ? exclude : [])]
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  )
  const counts = new Map()
  for (const item of list) {
    const tags = Array.isArray(item?.tags) ? item.tags : []
    const perItem = new Set()
    for (const raw of tags) {
      const tag = String(raw || '').trim().toLowerCase()
      if (!tag || tag.length < 2 || /^\d+$/.test(tag) || taken.has(tag) || perItem.has(tag)) continue
      perItem.add(tag)
      counts.set(tag, (counts.get(tag) || 0) + 1)
    }
  }
  return [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, limit))
    .map(([tag, count]) => ({ tag, count }))
}

function escapeFilterRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function textMatchesFilterTerm(text, term) {
  const source = typeof text === 'string' ? text.toLowerCase() : ''
  if (!source || !term) return false
  if (/^[a-z0-9 _-]+$/i.test(term)) {
    return new RegExp(`(?:^|[^a-z0-9])${escapeFilterRegExp(term)}(?:$|[^a-z0-9])`, 'i').test(source)
  }
  return source.includes(term)
}

function itemMatchesFilterTerm(item, term) {
  const tags = Array.isArray(item?.tags) ? item.tags : []
  if (tags.some((tag) => String(tag || '').toLowerCase() === term || textMatchesFilterTerm(tag, term))) {
    return true
  }
  return textMatchesFilterTerm(item?.prompt, term)
}

/**
 * 本地灵感过滤（用于收藏视图即时按包含/屏蔽词筛选，与服务端逻辑对齐）。
 */
export function matchesInspirationFilterTerms(item, { include = [], exclude = [] } = {}) {
  const exc = Array.isArray(exclude) ? exclude : []
  const inc = Array.isArray(include) ? include : []
  if (exc.length > 0 && exc.some((term) => itemMatchesFilterTerm(item, term))) {
    return false
  }
  if (inc.length > 0 && !inc.some((term) => itemMatchesFilterTerm(item, term))) {
    return false
  }
  return true
}
