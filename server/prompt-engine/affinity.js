/**
 * L3 模型词表雷达（客户端零算力）：读取 `models/<presetId>/tag-affinity.json`。
 *
 * 文件由离线探针 `tools/probe-model-tags.py` 生成，随安装包分发；没有文件的模型
 * 返回 null，检索与质检按无亲和度继续工作，不报错。
 *
 * 产物约束（见 docs/plans/... §5.2）：
 *   { presetId, probeMethod, strong: { "tag": 0..1 }, weak: ["tag"] }
 * `strong` 最多 4,000 条、`weak` 最多 2,000 条，非法项直接丢弃。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
export const MODELS_DIR = join(ROOT, 'models')

/** presetId 只允许目录名安全字符，防止路径穿越。 */
const PRESET_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

const cache = new Map()
const specCache = new Map()

/** 词条上限：与 tag-affinity 的 strong 上限一致，防止异常 spec 撑爆联想列表。 */
const MAX_SPEC_TRIGGERS = 64

/**
 * 读取预设 `spec.json` 中作者声明的官方触发词（`triggerWords`）。
 *
 * 这些词来自模型卡 / Civitai 原始说明，是「必须先写」的激活 token（如 LUSTIFY 的 `score_9`），
 * 不属于 Danbooru 词库，因此单独存放并由检索直接并入候选。
 *
 * @param {string} presetId
 * @param {{ modelsDir?: string, readFile?: typeof readFileSync, exists?: typeof existsSync }} [deps]
 * @returns {{ triggers: string[], prefix: string } | null}
 */
export function readSpecTriggers(presetId, deps = {}) {
  const id = typeof presetId === 'string' ? presetId.trim() : ''
  if (!PRESET_RE.test(id)) return null
  const modelsDir =
    typeof deps.modelsDir === 'string' && deps.modelsDir ? deps.modelsDir : MODELS_DIR
  const key = `${modelsDir}:${id}`
  if (specCache.has(key)) return specCache.get(key)
  const path = join(modelsDir, id, 'spec.json')
  const exists = typeof deps.exists === 'function' ? deps.exists : existsSync
  const read = typeof deps.readFile === 'function' ? deps.readFile : readFileSync
  let value = null
  if (exists(path)) {
    try {
      const spec = JSON.parse(read(path, 'utf8'))
      const raw = Array.isArray(spec?.triggerWords) ? spec.triggerWords : []
      const triggers = []
      const seen = new Set()
      for (const item of raw.slice(0, MAX_SPEC_TRIGGERS * 2)) {
        const text = typeof item === 'string' ? item.trim() : ''
        const norm = text.toLowerCase()
        if (!text || seen.has(norm)) continue
        seen.add(norm)
        triggers.push(text)
        if (triggers.length >= MAX_SPEC_TRIGGERS) break
      }
      const prefix = typeof spec?.triggerPrefix === 'string' ? spec.triggerPrefix.trim() : ''
      if (triggers.length > 0) value = { triggers, prefix }
    } catch {
      value = null
    }
  }
  specCache.set(key, value)
  return value
}

/**
 * 归一化亲和度文件：丢弃越界分数、非字符串标签与重复项。
 *
 * @param {unknown} raw
 * @param {string} presetId
 * @returns {{ presetId: string, probeMethod: string, strong: Record<string, number>,
 *   weak: string[] } | null}
 */
export function normalizeAffinity(raw, presetId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = typeof raw.presetId === 'string' ? raw.presetId.trim() : ''
  if (id && id !== presetId) return null
  const strong = {}
  let strongCount = 0
  if (raw.strong && typeof raw.strong === 'object' && !Array.isArray(raw.strong)) {
    for (const [tag, score] of Object.entries(raw.strong)) {
      if (strongCount >= 4000) break
      const key = typeof tag === 'string' ? tag.trim() : ''
      const value = Number(score)
      if (!key || !Number.isFinite(value)) continue
      strong[key] = Math.min(1, Math.max(0, value))
      strongCount += 1
    }
  }
  const weak = []
  if (Array.isArray(raw.weak)) {
    for (const tag of raw.weak) {
      if (weak.length >= 2000) break
      const key = typeof tag === 'string' ? tag.trim() : ''
      if (key && !weak.includes(key)) weak.push(key)
    }
  }
  if (strongCount === 0 && weak.length === 0) return null
  const probeMethod = typeof raw.probeMethod === 'string' ? raw.probeMethod.trim().slice(0, 80) : ''
  return {
    presetId,
    probeMethod,
    strong,
    weak,
  }
}

/**
 * 读取某个预设的亲和度；没有文件 / 文件损坏时返回 null（并缓存 miss）。
 *
 * @param {string} presetId
 * @param {{ modelsDir?: string, readFile?: typeof readFileSync, exists?: typeof existsSync }} [deps]
 */
export function readAffinity(presetId, deps = {}) {
  const id = typeof presetId === 'string' ? presetId.trim() : ''
  if (!PRESET_RE.test(id)) return null
  const modelsDir =
    typeof deps.modelsDir === 'string' && deps.modelsDir ? deps.modelsDir : MODELS_DIR
  const key = `${modelsDir}:${id}`
  if (cache.has(key)) return cache.get(key)
  const path = join(modelsDir, id, 'tag-affinity.json')
  const exists = typeof deps.exists === 'function' ? deps.exists : existsSync
  const read = typeof deps.readFile === 'function' ? deps.readFile : readFileSync
  let value = null
  if (exists(path)) {
    try {
      value = normalizeAffinity(JSON.parse(read(path, 'utf8')), id)
    } catch {
      value = null
    }
  }
  cache.set(key, value)
  return value
}

/** 列出随包分发的全部亲和度模型（供 `/api/tags/status` 展示覆盖率）。 */
export function affinityPresets(modelsDir = MODELS_DIR) {
  if (!existsSync(modelsDir)) return []
  const ids = []
  try {
    for (const entry of readdirSync(modelsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) continue
      if (existsSync(join(modelsDir, entry.name, 'tag-affinity.json'))) ids.push(entry.name)
    }
  } catch {
    return []
  }
  return ids.sort()
}
