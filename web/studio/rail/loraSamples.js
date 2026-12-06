/**
 * 风格 LoRA 样图映射、触发词工作台与 URL 嗅探辅助（纯前端模块，无副作用）。
 */

export const LORA_SAMPLE_IMAGES = Object.freeze({
  none: '/lora-samples/none.webp',
  'pixel-art': '/lora-samples/pixel-art.webp',
  'old-gods': '/lora-samples/old-gods.webp',
  'spritesheet-2x2': '/lora-samples/spritesheet-2x2.webp',
  'realism-detail': '/lora-samples/realism-detail.webp',
  'sdxl-dmd2-4step': '/lora-samples/sdxl-dmd2-4step.webp',
})

export const LORA_BUILTIN_WEIGHT_RANGES = Object.freeze({
  'pixel-art': Object.freeze({ min: 0.7, max: 1.1 }),
  'old-gods': Object.freeze({ min: 0.6, max: 1.0 }),
  'spritesheet-2x2': Object.freeze({ min: 0.9, max: 1.25 }),
  'realism-detail': Object.freeze({ min: 0.45, max: 0.75 }),
  'sdxl-dmd2-4step': Object.freeze({ min: 0.8, max: 1.1 }),
})

export function builtinSampleUrl(id) {
  const key = typeof id === 'string' ? id.trim() : ''
  return LORA_SAMPLE_IMAGES[key] || ''
}

export function resolveLoraPreviewUrl(loraOrCard) {
  if (!loraOrCard || typeof loraOrCard !== 'object') return LORA_SAMPLE_IMAGES.none
  const builtin = builtinSampleUrl(loraOrCard.id)
  if (builtin) return builtin
  const direct = typeof loraOrCard.previewUrl === 'string' ? loraOrCard.previewUrl.trim() : ''
  if (/^https?:\/\//i.test(direct)) return direct
  const nested =
    typeof loraOrCard.card?.previewUrl === 'string' ? loraOrCard.card.previewUrl.trim() : ''
  if (/^https?:\/\//i.test(nested)) return nested
  return ''
}

export function resolveLoraWeightRange(loraOrCard) {
  if (!loraOrCard || typeof loraOrCard !== 'object') return null
  const range = loraOrCard.weightRange || loraOrCard.card?.weightRange
  if (range && Number.isFinite(Number(range.min)) && Number.isFinite(Number(range.max))) {
    return { min: Number(range.min), max: Number(range.max) }
  }
  const key = typeof loraOrCard.id === 'string' ? loraOrCard.id.trim() : ''
  return LORA_BUILTIN_WEIGHT_RANGES[key] || null
}

/** 将逗号分隔的触发词串解析为规范化列表（原词保留，只去首尾空白）。 */
export function parseTriggerList(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return []
  const seen = new Set()
  const out = []
  for (const part of raw.split(/[,，\n]+/)) {
    const token = part.trim()
    if (!token) continue
    const key = token.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(token)
  }
  return out
}

export function hasTriggerToken(currentRaw, token) {
  const target = String(token || '')
    .trim()
    .toLowerCase()
  if (!target) return false
  return parseTriggerList(currentRaw).some((item) => item.toLowerCase() === target)
}

export function toggleTriggerToken(currentRaw, token) {
  const clean = String(token || '').trim()
  if (!clean) return String(currentRaw || '')
  const list = parseTriggerList(currentRaw)
  const target = clean.toLowerCase()
  const exists = list.some((item) => item.toLowerCase() === target)
  const next = exists ? list.filter((item) => item.toLowerCase() !== target) : [...list, clean]
  return next.join(', ')
}

export function mergeTriggerTokens(currentRaw, tokens) {
  const base = parseTriggerList(currentRaw)
  const seen = new Set(base.map((item) => item.toLowerCase()))
  const next = [...base]
  for (const raw of Array.isArray(tokens) ? tokens : []) {
    const clean = String(raw || '').trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    next.push(clean)
  }
  return next.join(', ')
}

export function detectLoraUrlSource(rawUrl) {
  const raw = String(rawUrl || '').trim()
  if (!raw) return ''
  try {
    const host = new URL(raw).hostname.toLowerCase()
    if (host === 'civitai.com' || host.endsWith('.civitai.com')) return 'civitai'
    if (
      host === 'huggingface.co' ||
      host.endsWith('.huggingface.co') ||
      host === 'hf-mirror.com' ||
      host.endsWith('.hf-mirror.com')
    ) {
      return 'huggingface'
    }
    if (host === 'modelscope.cn' || host.endsWith('.modelscope.cn')) return 'modelscope'
    return ''
  } catch {
    return ''
  }
}

export function formatLoraBytes(bytes) {
  const num = Number(bytes)
  if (!Number.isFinite(num) || num <= 0) return ''
  if (num >= 1024 ** 3) return `${(num / 1024 ** 3).toFixed(2)} GB`
  if (num >= 1024 ** 2) return `${Math.round(num / 1024 ** 2)} MB`
  if (num >= 1024) return `${Math.round(num / 1024)} KB`
  return `${num} B`
}
