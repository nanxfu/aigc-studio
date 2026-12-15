/**
 * 自定义 LoRA 配方（Recipe / Stack）共享数据模型与校验逻辑。
 *
 * 对齐 PRD 2.2 & 2.3：
 *  - 组成：底座模型 + 1~N 个 LoRA（含各自权重与挂载阶段）+ 默认采样器/CFG/步数 + 固定正负向质量前后缀；
 *  - 原生支持 `single` 单文件 LoRA 与 `{ highNoise, lowNoise }` 双专家槽（兼容 Wan 2.2 A14B MoE 成对 LoRA）；
 *  - 纯函数零 Node 依赖，供 Host 持久化与前端表单一键保存/切换共用。
 */

import { LORA_FAMILIES } from './lora-card.js'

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
  const source = raw.source === 'local' ? 'local' : 'hf'
  const repo = text(raw.repo, 200)
  const weight = text(raw.weight, 260)
  const assetId = text(raw.assetId, 64).toLowerCase()
  const name = text(raw.name, 160)
  const familyRaw = text(raw.family, 24).toLowerCase()
  const family = LORA_FAMILIES.includes(familyRaw) ? familyRaw : ''
  const scale = clampNumber(raw.scale, 0, 2) ?? 0.8
  const trigger = text(raw.trigger, 160)
  const stage = LORA_STAGES.includes(raw.stage) ? raw.stage : 'both'

  if (source === 'local' && !/^[a-f0-9]{64}$/.test(assetId)) return null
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
    ...(name ? { name } : {}),
    ...(family ? { family } : {}),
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
      params,
      promptPrefix: text(raw.promptPrefix, 400),
      negativePrefix: text(raw.negativePrefix, 400),
      nsfw: Boolean(raw.nsfw || loras.some((slot) => slot.card?.nsfw || slot.highNoise?.card?.nsfw || slot.lowNoise?.card?.nsfw)),
      updatedAt,
    },
  }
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
export function recipeToFormPatch(recipe, currentForm = {}) {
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

  if (recipe.params && typeof recipe.params === 'object') {
    if (Number.isFinite(recipe.params.steps)) patch.steps = recipe.params.steps
    if (Number.isFinite(recipe.params.cfg)) patch.cfg = recipe.params.cfg
  }

  if (recipe.promptPrefix) {
    const current = typeof currentForm.prompt === 'string' ? currentForm.prompt.trim() : ''
    if (!current) {
      patch.prompt = recipe.promptPrefix
    } else if (!current.toLowerCase().includes(recipe.promptPrefix.toLowerCase())) {
      patch.prompt = `${recipe.promptPrefix}, ${current}`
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
