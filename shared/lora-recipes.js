/**
 * 自定义 LoRA 配方（Recipe / Stack）共享数据模型与校验逻辑。
 *
 * 对齐 PRD 2.2 & 2.3：
 *  - 组成：底座模型 + 1~N 个 LoRA（含各自权重与挂载阶段）+ 默认采样器/CFG/步数 + 固定正负向质量前后缀；
 *  - 原生支持 `single` 单文件 LoRA 与 `{ highNoise, lowNoise }` 双专家槽（兼容 Wan 2.2 A14B MoE 成对 LoRA）；
 *  - 纯函数零 Node 依赖，供 Host 持久化与前端表单一键保存/切换共用。
 */

import { buildCivitaiDownloadUrl, familiesCompatible, LORA_FAMILIES } from './lora-card.js'
import { loraFamilyOf } from './game-styles.js'

export const MAX_RECIPES = 60
export const MAX_LORAS_PER_RECIPE = 6
export const LORA_STAGES = Object.freeze(['both', 'high_noise', 'low_noise'])

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

function clampNumber(value, min, max) {
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  return Math.round(Math.max(min, Math.min(max, num)) * 100) / 100
}

function normalizeSingleLora(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = text(raw.id, 64) || 'custom'
  const downloadUrl = text(raw.downloadUrl, 512)
  const sourceRaw = text(raw.source, 16).toLowerCase()
  const source =
    sourceRaw === 'local'
      ? 'local'
      : sourceRaw === 'url' || sourceRaw === 'civitai'
        ? 'url'
        : downloadUrl && !text(raw.repo, 200)
          ? 'url'
          : 'hf'
  const repo = text(raw.repo, 200)
  const weight = text(raw.weight, 260)
  const assetId = text(raw.assetId, 64).toLowerCase()
  const name = text(raw.name, 160)
  const familyRaw = text(raw.family, 24).toLowerCase()
  const family = LORA_FAMILIES.includes(familyRaw) ? familyRaw : ''
  const scale = clampNumber(raw.scale, 0, 2) ?? 0.8
  const trigger = text(raw.trigger, 160)
  const stage = LORA_STAGES.includes(raw.stage) ? raw.stage : 'both'
  const url = text(raw.url, 512)
  const provider = text(raw.provider, 32)
  const sha256Raw = text(raw.sha256, 64).toLowerCase()
  const sha256 = /^[a-f0-9]{64}$/.test(sha256Raw) ? sha256Raw : ''
  const bytes = Number.isFinite(Number(raw.bytes)) && Number(raw.bytes) > 0
    ? Math.round(Number(raw.bytes))
    : 0
  const previewUrl = text(raw.previewUrl || raw.card?.previewUrl, 512)

  if (source === 'local' && !/^[a-f0-9]{64}$/.test(assetId)) return null
  if (source === 'url' && !/^https?:\/\//i.test(downloadUrl || url)) return null
  if (source === 'hf' && id === 'custom' && !repo && !weight) return null

  const weightRange =
    raw.weightRange &&
    Number.isFinite(Number(raw.weightRange.min)) &&
    Number.isFinite(Number(raw.weightRange.max))
      ? {
          min: clampNumber(raw.weightRange.min, 0, 2) ?? 0.5,
          max: clampNumber(raw.weightRange.max, 0, 2) ?? 0.9,
        }
      : undefined

  return {
    id,
    source,
    ...(repo ? { repo } : {}),
    ...(weight ? { weight } : {}),
    ...(assetId ? { assetId } : {}),
    ...(downloadUrl ? { downloadUrl } : {}),
    ...(url ? { url } : {}),
    ...(provider ? { provider } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(bytes > 0 ? { bytes } : {}),
    ...(name ? { name } : {}),
    ...(family ? { family } : {}),
    ...(previewUrl ? { previewUrl } : {}),
    scale,
    trigger,
    stage,
    ...(weightRange ? { weightRange } : {}),
    ...(raw.card && typeof raw.card === 'object' && raw.card.ok ? { card: raw.card } : {}),
  }
}

/**
 * 归一化单个 LoRA 槽位：支持 `single` 与 `dual`（`{ highNoise, lowNoise }` 双专家槽）。
 */
export function normalizeLoraSlot(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.mode === 'dual' || raw.highNoise || raw.lowNoise) {
    const highNoise = normalizeSingleLora(raw.highNoise)
    const lowNoise = normalizeSingleLora(raw.lowNoise)
    if (!highNoise && !lowNoise) return null
    return {
      mode: 'dual',
      name: text(raw.name, 160) || highNoise?.name || lowNoise?.name || 'Dual-Expert LoRA',
      family: highNoise?.family || lowNoise?.family || text(raw.family, 24).toLowerCase() || 'wan',
      ...(highNoise ? { highNoise: { ...highNoise, stage: 'high_noise' } } : {}),
      ...(lowNoise ? { lowNoise: { ...lowNoise, stage: 'low_noise' } } : {}),
    }
  }
  const single = normalizeSingleLora(raw)
  if (!single) return null
  return { mode: 'single', ...single }
}

function slotEntriesOf(slot) {
  if (!slot || typeof slot !== 'object') return []
  if (slot.mode === 'dual') {
    return [slot.highNoise, slot.lowNoise].filter((entry) => entry && typeof entry === 'object')
  }
  return [slot]
}

function parseTriggerTerms(raw, limit = 32) {
  if (typeof raw !== 'string' || !raw.trim()) return []
  const seen = new Set()
  const out = []
  for (const part of raw.split(/[,，\n]+/)) {
    const term = part.trim().slice(0, 120)
    if (!term) continue
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(term)
    if (out.length >= limit) break
  }
  return out
}

/** 汇总单个 LoRA 槽（含双专家子槽）的触发词（原词保留、大小写不敏感去重）。 */
export function collectLoraSlotTriggers(slot, limit = 24) {
  const terms = []
  for (const entry of slotEntriesOf(slot)) {
    terms.push(entry.trigger)
    const card = entry.card && typeof entry.card === 'object' ? entry.card : null
    if (card) {
      for (const raw of [
        ...(Array.isArray(card.requiredTriggers) ? card.requiredTriggers : []),
        ...(Array.isArray(card.triggers) ? card.triggers : []),
      ]) {
        terms.push(raw)
      }
    }
  }
  return mergeTriggerTerms(terms, limit)
}

function mergeTriggerTerms(rawList, limit = 24) {
  const seen = new Set()
  const out = []
  for (const raw of rawList) {
    if (typeof raw !== 'string') continue
    for (const term of parseTriggerTerms(raw, limit)) {
      const key = term.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(term)
      if (out.length >= limit) return out
    }
  }
  return out
}

/**
 * 多 LoRA 配方触发词自动合并 / 去重（按槽位顺序保留首次出现的原词写法）。
 *
 * @param {object | Array<object>} recipeOrLoras 配方对象或 LoRA 槽数组
 * @param {number} [limit=24]
 */
export function mergeRecipeTriggers(recipeOrLoras, limit = 24) {
  const explicit =
    !Array.isArray(recipeOrLoras) && Array.isArray(recipeOrLoras?.triggers)
      ? recipeOrLoras.triggers
      : []
  const loras = Array.isArray(recipeOrLoras)
    ? recipeOrLoras
    : Array.isArray(recipeOrLoras?.loras)
      ? recipeOrLoras.loras
      : []
  const out = []
  const seen = new Set()
  const push = (term) => {
    const key = term.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    out.push(term)
    return out.length >= limit
  }
  for (const raw of explicit) {
    if (typeof raw !== 'string') continue
    for (const term of parseTriggerTerms(raw, limit)) {
      if (push(term)) return out
    }
  }
  for (const slot of loras) {
    for (const term of collectLoraSlotTriggers(slot, limit)) {
      if (push(term)) return out
    }
  }
  return out
}

/** 将触发词合并进提示词前缀（大小写不敏感去重，保留已有前缀原文）。 */
export function mergeTriggerPrefix(prefix, triggers, limit = 24) {
  const merged = mergeTriggerTerms([prefix, ...(Array.isArray(triggers) ? triggers : [])], limit)
  return merged.join(', ')
}

/** 微调单个 LoRA 槽的权重：全局 0~2，存在推荐区间时钳制在区间内。 */
export function tuneLoraSlotScale(slot, scale) {
  if (!slot || typeof slot !== 'object') return null
  const next = clampNumber(scale, 0, 2)
  if (next === null) return null
  const range = slot.weightRange || slot.card?.weightRange
  if (
    range &&
    Number.isFinite(Number(range.min)) &&
    Number.isFinite(Number(range.max))
  ) {
    const a = clampNumber(range.min, 0, 2) ?? 0
    const b = clampNumber(range.max, 0, 2) ?? 2
    const lo = Math.min(a, b)
    const hi = Math.max(a, b)
    return Math.round(Math.max(lo, Math.min(hi, next)) * 100) / 100
  }
  return next
}

/**
 * 调整配方内指定 LoRA 槽的权重并返回重新归一化的配方。
 *
 * @param {object} recipe
 * @param {number | { index?: number, slot?: 'highNoise' | 'lowNoise' }} target
 * @param {number} scale
 */
export function setRecipeLoraScale(recipe, target, scale) {
  if (!recipe || typeof recipe !== 'object') return { ok: false, message: '配方格式无效' }
  const index = Number(target && typeof target === 'object' ? target.index : target)
  const subSlot = target && typeof target === 'object' ? text(target.slot, 16) : ''
  const loras = Array.isArray(recipe.loras) ? recipe.loras.map((item) => ({ ...item })) : []
  const slot = loras[index]
  if (!Number.isInteger(index) || index < 0 || !slot) {
    return { ok: false, message: '未找到要调权的 LoRA 槽位' }
  }
  if (slot.mode === 'dual') {
    let updated = false
    for (const key of ['highNoise', 'lowNoise']) {
      if (!slot[key]) continue
      if (subSlot && subSlot !== key) continue
      const nextScale = tuneLoraSlotScale(slot[key], scale)
      if (nextScale === null) return { ok: false, message: '权重必须为有限数字' }
      slot[key] = { ...slot[key], scale: nextScale }
      updated = true
    }
    if (!updated) return { ok: false, message: '请指定要调权的双专家子槽（highNoise / lowNoise）' }
  } else {
    const nextScale = tuneLoraSlotScale(slot, scale)
    if (nextScale === null) return { ok: false, message: '权重必须为有限数字' }
    slot.scale = nextScale
  }
  loras[index] = slot
  const norm = normalizeLoraRecipe({ ...recipe, loras })
  if (!norm.ok) return norm
  return { ok: true, value: norm.value, scale: Number(scale) }
}

/**
 * 配方与底座模型联动：同步 basePresetId / family 并检查各 LoRA 槽位是否兼容。
 */
export function linkRecipeBaseModel(recipe, preset = null) {
  if (!recipe || typeof recipe !== 'object') return { ok: false, message: '配方格式无效' }
  const basePresetId = text(preset?.id || recipe.basePresetId, 80)
  if (!basePresetId) return { ok: false, message: '配方缺少底座模型' }
  const derived = loraFamilyOf(preset || { loraFamily: recipe.family })
  const family = LORA_FAMILIES.includes(derived) ? derived : ''
  const incompatible = []
  for (const slot of Array.isArray(recipe.loras) ? recipe.loras : []) {
    for (const entry of slotEntriesOf(slot)) {
      const slotFamily = text(entry.family || entry.card?.family, 24).toLowerCase()
      if (slotFamily && family && !familiesCompatible(slotFamily, family)) {
        incompatible.push(text(entry.name || entry.id || entry.weight, 80) || 'LoRA')
      }
    }
  }
  const norm = normalizeLoraRecipe({
    ...recipe,
    basePresetId,
    family: family || recipe.family || '',
  })
  if (!norm.ok) return norm
  return {
    ok: true,
    value: norm.value,
    compatible: incompatible.length === 0,
    incompatible,
  }
}

/**
 * 校验并归一化整条自定义配方。
 *
 * @param {object} raw
 * @returns {{ ok: true, value: object } | { ok: false, message: string }}
 */
export function normalizeLoraRecipe(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: '配方格式无效' }
  }
  const name = text(raw.name, 60)
  if (!name) return { ok: false, message: '请填写配方名称' }

  const basePresetId = text(raw.basePresetId, 80)
  if (!basePresetId) return { ok: false, message: '配方缺少底座模型' }

  const familyRaw = text(raw.family, 24).toLowerCase()
  const family = LORA_FAMILIES.includes(familyRaw) ? familyRaw : ''

  const rawLoras = Array.isArray(raw.loras) ? raw.loras : []
  const loras = []
  for (const item of rawLoras) {
    const slot = normalizeLoraSlot(item)
    if (slot) loras.push(slot)
    if (loras.length >= MAX_LORAS_PER_RECIPE) break
  }
  const explicitTriggers = Array.isArray(raw.triggers) ? raw.triggers : []
  const triggers = mergeTriggerTerms([...explicitTriggers, ...mergeRecipeTriggers(loras)], 24)

  const rawParams = raw.params && typeof raw.params === 'object' ? raw.params : {}
  const steps = clampNumber(rawParams.steps, 1, 150)
  const cfg = clampNumber(rawParams.cfg, 0, 30)
  const sampler = text(rawParams.sampler, 40)
  const params = {
    ...(steps !== null ? { steps: Math.round(steps) } : {}),
    ...(cfg !== null ? { cfg } : {}),
    ...(sampler ? { sampler } : {}),
  }

  const idRaw = text(raw.id, 64).replace(/[^A-Za-z0-9_-]+/g, '')
  const id = idRaw || `rcp_${Date.now().toString(36)}`
  const updatedAt = text(raw.updatedAt, 40) || new Date().toISOString()

  return {
    ok: true,
    value: {
      id,
      name,
      basePresetId,
      family,
      loras,
      triggers,
      params,
      promptPrefix: text(raw.promptPrefix, 400),
      negativePrefix: text(raw.negativePrefix, 400),
      nsfw: Boolean(raw.nsfw || loras.some((slot) => slot.card?.nsfw || slot.highNoise?.card?.nsfw || slot.lowNoise?.card?.nsfw)),
      updatedAt,
    },
  }
}

function parseWeightRange(raw) {
  if (!raw || typeof raw !== 'object') return null
  const min = Number(raw.min)
  const max = Number(raw.max)
  if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max > 2 || min > max) return null
  return { min: Math.round(min * 100) / 100, max: Math.round(max * 100) / 100 }
}

/**
 * 从灵感墙 LoRA 资源（海报微卡片 / 详情弹窗）构建可一键保存的 LoRA 配方。
 * 自动合并触发词、回填推荐权重与底座家族，并校验槽位与底座家族的兼容性。
 */
export function buildRecipeFromInspirationResource({
  name = '',
  resource = null,
  detail = null,
  inspected = null,
  preset = null,
  rating = 'sfw',
  promptPrefix = '',
  negativePrefix = '',
  lora = null,
} = {}) {
  const basePresetId = text(preset?.id, 80)
  if (!basePresetId) {
    return { ok: false, message: '请先选择或匹配一个底座模型，再保存为配方' }
  }
  const versionId = String(resource?.modelVersionId || detail?.modelVersionId || '').trim()
  const card = inspected?.card && inspected.card.ok ? inspected.card : null
  const targetFamily = text(
    card?.family || loraFamilyOf(preset) || resource?.family || lora?.family,
    24,
  ).toLowerCase()
  const triggers = mergeRecipeTriggers(
    [
      {
        trigger: [
          ...(Array.isArray(detail?.trainedWords) ? detail.trainedWords : []),
          ...(Array.isArray(resource?.triggers) ? resource.triggers : []),
        ].join(', '),
        ...(card ? { card } : {}),
      },
    ],
    24,
  )
  const range =
    parseWeightRange(inspected?.weightRange) ||
    parseWeightRange(card?.weightRange) ||
    parseWeightRange(lora?.weightRange)
  const rawWeight = Number(resource?.weight)
  const scale = Number.isFinite(rawWeight)
    ? clampNumber(rawWeight, 0, 2) ?? 0.8
    : range
      ? Math.round(((range.min + range.max) / 2) * 100) / 100
      : 0.8
  const downloadUrl = text(
    inspected?.downloadUrl ||
      lora?.downloadUrl ||
      (versionId ? buildCivitaiDownloadUrl(versionId, { nsfw: rating === 'nsfw' }) : ''),
    512,
  )
  const url = text(
    inspected?.url || lora?.url || resource?.url || detail?.pageUrl || '',
    512,
  )
  const cardSha = text(card?.sha256 || inspected?.sha256 || lora?.sha256, 64).toLowerCase()
  const cardBytes = Number(card?.bytes || inspected?.bytes || lora?.bytes)
  const slot = normalizeLoraSlot(
    lora || {
      id: 'custom',
      source: downloadUrl ? 'url' : 'hf',
      provider: inspected?.provider || lora?.provider || 'civitai',
      name: text(
        card?.name ||
          inspected?.name ||
          detail?.modelName ||
          resource?.modelName ||
          resource?.name ||
          'LoRA',
        160,
      ),
      family: targetFamily,
      ...(downloadUrl ? { downloadUrl } : {}),
      ...(url ? { url } : {}),
      ...(/^[a-f0-9]{64}$/.test(cardSha) ? { sha256: cardSha } : {}),
      ...(Number.isFinite(cardBytes) && cardBytes > 0 ? { bytes: cardBytes } : {}),
      scale,
      trigger: triggers[0] || '',
      ...(card?.previewUrl || inspected?.previewUrl || resource?.previewUrl
        ? { previewUrl: card?.previewUrl || inspected?.previewUrl || resource?.previewUrl }
        : {}),
      ...(range ? { weightRange: range } : {}),
      ...(card ? { card } : {}),
    },
  )
  if (!slot) return { ok: false, message: '无法从该灵感资源构建 LoRA 槽位' }
  const recipeName = text(
    name || card?.name || detail?.modelName || resource?.modelName || '灵感 LoRA 配方',
    60,
  )
  return normalizeLoraRecipe({
    name: recipeName,
    basePresetId,
    family: targetFamily,
    loras: [slot],
    triggers,
    promptPrefix: mergeTriggerPrefix(promptPrefix, triggers),
    negativePrefix,
    nsfw: Boolean(card?.nsfw || resource?.rating === 'nsfw' || detail?.nsfw),
  })
}

/** 从当前工作台表单一键构建自定义配方草稿。 */
export function buildRecipeFromForm({ name, activePreset, fields = {}, promptPrefix = '', negativePrefix = '' }) {
  const loras = []
  if (fields.styleLora && typeof fields.styleLora === 'object' && fields.styleLora.id !== 'none') {
    const slot = normalizeLoraSlot(fields.styleLora)
    if (slot) loras.push(slot)
  }
  const params = {}
  if (Number.isFinite(Number(fields.steps)) && Number(fields.steps) > 0) params.steps = Math.round(Number(fields.steps))
  if (Number.isFinite(Number(fields.cfg)) && Number(fields.cfg) >= 0) params.cfg = Number(fields.cfg)

  return normalizeLoraRecipe({
    name,
    basePresetId: activePreset?.id || fields.presetId || '',
    family: activePreset?.family || '',
    loras,
    params,
    promptPrefix,
    negativePrefix: negativePrefix || (typeof fields.negativePrompt === 'string' ? fields.negativePrompt.trim().slice(0, 400) : ''),
  })
}

/**
 * 将配方转换为前端表单 `patchForm` 补丁。
 * 若配方含多个 LoRA 槽，主槽写入 `styleLora`（当前单槽渲染链路），完整列表挂在 `recipeLoras` 供后续多槽/双专家 Worker 使用。
 */
export function recipeToFormPatch(recipe, currentForm = {}, options = {}) {
  if (!recipe || typeof recipe !== 'object') return {}
  const patch = {}
  if (recipe.basePresetId) patch.presetId = recipe.basePresetId

  const primary = Array.isArray(recipe.loras) ? recipe.loras[0] : null
  if (primary) {
    if (primary.mode === 'dual') {
      const lead = primary.highNoise || primary.lowNoise
      if (lead) patch.styleLora = { ...lead, dual: { highNoise: primary.highNoise || null, lowNoise: primary.lowNoise || null } }
    } else {
      const { mode: _mode, ...rest } = primary
      patch.styleLora = rest
    }
  } else {
    patch.styleLora = null
  }
  if (Array.isArray(recipe.loras) && recipe.loras.length > 0) {
    patch.recipeLoras = recipe.loras
  }

  if (recipe.params && typeof recipe.params === 'object') {
    if (Number.isFinite(recipe.params.steps)) patch.steps = recipe.params.steps
    if (Number.isFinite(recipe.params.cfg)) patch.cfg = recipe.params.cfg
  }

  if (options.mergeTriggers === true) {
    const mergedTriggers = mergeRecipeTriggers(recipe)
    if (mergedTriggers.length > 0) {
      patch.recipeTriggers = mergedTriggers
    }
  }
  const prefix = options.mergeTriggers === true
    ? mergeTriggerPrefix(recipe.promptPrefix || '', mergeRecipeTriggers(recipe))
    : recipe.promptPrefix

  if (prefix) {
    const current = typeof currentForm.prompt === 'string' ? currentForm.prompt.trim() : ''
    if (!current) {
      patch.prompt = prefix
    } else if (!current.toLowerCase().includes(prefix.toLowerCase())) {
      patch.prompt = `${prefix}, ${current}`
    }
  }

  if (recipe.negativePrefix) {
    const currentNeg = typeof currentForm.negativePrompt === 'string' ? currentForm.negativePrompt.trim() : ''
    if (!currentNeg) {
      patch.negativePrompt = recipe.negativePrefix
    } else if (!currentNeg.toLowerCase().includes(recipe.negativePrefix.toLowerCase())) {
      patch.negativePrompt = `${recipe.negativePrefix}, ${currentNeg}`
    }
  }

  return patch
}

/**
 * 将已保存 LoRA 配方展开为提交参数（补全 basePresetId / steps / cfg / promptPrefix / negativePrefix / 主 LoRA）。
 * 用于 imagen_generate 与 imagen_batch 在队列层尚未直接支持 loraRecipeId 时的提交前展开。
 */
export function expandLoraRecipeRequest(args, recipe) {
  if (!recipe || typeof recipe !== 'object') {
    return { ok: false, message: '未找到匹配的 LoRA 配方' }
  }
  const next = { ...(args && typeof args === 'object' ? args : {}) }
  const patch = recipeToFormPatch(recipe, {
    prompt: typeof next.prompt === 'string' ? next.prompt : '',
    negativePrompt: typeof next.negativePrompt === 'string' ? next.negativePrompt : '',
  })
  if (!next.presetId && patch.presetId) next.presetId = patch.presetId
  if (next.steps === undefined && patch.steps !== undefined) next.steps = patch.steps
  if (next.cfg === undefined && patch.cfg !== undefined) next.cfg = patch.cfg
  if (patch.prompt !== undefined && typeof next.prompt === 'string') next.prompt = patch.prompt
  if (patch.negativePrompt !== undefined && typeof next.negativePrompt === 'string') {
    next.negativePrompt = patch.negativePrompt
  }
  if (Array.isArray(next.items)) {
    next.items = next.items.map((item) => {
      if (!item || typeof item !== 'object') return item
      const itemPatch = recipeToFormPatch(recipe, {
        prompt: typeof item.prompt === 'string' ? item.prompt : '',
        negativePrompt: typeof item.negativePrompt === 'string' ? item.negativePrompt : '',
      })
      return {
        ...item,
        ...(itemPatch.prompt !== undefined ? { prompt: itemPatch.prompt } : {}),
        ...(itemPatch.negativePrompt !== undefined ? { negativePrompt: itemPatch.negativePrompt } : {}),
      }
    })
  }
  if (!next.lora && patch.styleLora) {
    const clean = { ...patch.styleLora }
    delete clean.dual
    next.lora = clean
  }
  return {
    ok: true,
    args: next,
    extraLoras: Math.max(0, (Array.isArray(recipe.loras) ? recipe.loras.length : 0) - 1),
  }
}
