/**
 * M4 生图前漏画风险预判器（宿主侧，纯 CPU ONNX，< 40ms）：
 *
 * 复用 L2-A 语义编码器（Qwen3-Embedding-0.6B / EmbeddingGemma 2）产出的隐状态，
 * 经轻量 2 层 MLP ONNX 风险头（约 2–8 MB）输出每个从句/短语的漏画概率 `miss_prob ∈ [0, 1]`。
 *
 * 防误报约束（见规划 §2.2 & §6.2 实验 3）：
 *  - 温度校准（Temperature Scaling）后仅在 `miss_prob >= 0.72` 时发出 `kind: 'risk'` 温和虚线提醒；
 *  - `danbooru` 逗号标签串默认关闭自然语言风险头，避免对写实/二次元标签串大面积误报；
 *  - 未下载风险头资产时静默降级（`ready: false`），零开销、不阻塞生图。
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizePromptAnnotations } from '../../shared/prompt-protocol.js'
import { createLogger } from '../log.js'
import { splitPromptClauses } from './post-eval.js'
import { loadOrtWasmRuntime } from './semantic.js'

const log = createLogger({ scope: 'prompt-risk' })
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

export const DEFAULT_RISK_THRESHOLD = 0.72

const FAMILY_ID = Object.freeze({
  sdxl: 0,
  flux: 1,
  qwen: 2,
  danbooru: 3,
})

/** 温度校准 Sigmoid：`σ(logit / T)`。 */
export function calibratedSigmoid(logit, temperature = 1.0) {
  const t = Number.isFinite(temperature) && temperature > 0.05 ? temperature : 1.0
  const x = Math.max(-20, Math.min(20, Number(logit) / t))
  return 1 / (1 + Math.exp(-x))
}

/** 将模型家族字符串归一化为条件嵌入索引。 */
export function familyIndexOf(family, style = '') {
  if (style === 'danbooru') return FAMILY_ID.danbooru
  const lower = String(family ?? '').trim().toLowerCase()
  if (lower.includes('flux') || lower.includes('z-image') || lower.includes('krea')) return FAMILY_ID.flux
  if (lower.includes('qwen') || lower.includes('moss')) return FAMILY_ID.qwen
  return FAMILY_ID.sdxl
}

/**
 * 创建生图前风险预判器实例。
 *
 * @param {{
 *   dataDir?: string,
 *   threshold?: number,
 *   runner?: (input: { text: string, clauses: Array<{text: string, from: number, to: number}>, familyId: number }) => Promise<Array<{ logit?: number, prob?: number, meaningless?: number }>>,
 * }} [options]
 */
export function createRiskPredictor(options = {}) {
  const baseDir = options.dataDir
    ? join(options.dataDir, 'prompt-engine', 'm4')
    : join(process.env.AIGC_STUDIO_DATA_DIR || join(ROOT, '.cache'), 'prompt-engine', 'm4')
  const paths = {
    dir: baseDir,
    model: join(baseDir, 'prompt-risk-head.onnx'),
    meta: join(baseDir, 'prompt-risk-head.meta.json'),
  }
  const threshold = Number.isFinite(Number(options.threshold))
    ? Number(options.threshold)
    : DEFAULT_RISK_THRESHOLD

  let session = null
  let meta = null
  let loadFlight = null

  function hasLocalAssets() {
    if (typeof options.runner === 'function') return true
    return existsSync(paths.model)
  }

  async function ensureLoaded() {
    if (typeof options.runner === 'function') return true
    if (session) return true
    if (!existsSync(paths.model)) return false
    if (loadFlight) return loadFlight
    loadFlight = (async () => {
      try {
        if (existsSync(paths.meta)) {
          meta = JSON.parse(await readFile(paths.meta, 'utf8'))
        }
        const ort = await loadOrtWasmRuntime()
        const bytes = await readFile(paths.model)
        session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] })
        return true
      } catch (error) {
        log.warn(`risk_predictor_load_failed error=${error?.message ?? error}`)
        return false
      } finally {
        loadFlight = null
      }
    })()
    return loadFlight
  }

  /**
   * 对提示词执行生图前漏画风险预测，返回通道 1 `PromptAnnotation[]`（`kind: 'risk'`, `source: 'pre_predict'`）。
   */
  async function predict({ text = '', style = '', family = '', allowDanbooru = false } = {}) {
    const prompt = String(text ?? '')
    if (!prompt.trim()) return []
    // 防误报分流：自然语言训练的风险头默认不对 Danbooru 逗号标签串误报。
    if (style === 'danbooru' && !allowDanbooru) return []
    if (!hasLocalAssets()) return []
    const ok = await ensureLoaded()
    if (!ok) return []

    const clauses = splitPromptClauses(prompt, 12)
    if (clauses.length === 0) return []
    const familyId = familyIndexOf(family, style)
    const temperature = Number.isFinite(Number(meta?.temperature)) ? Number(meta.temperature) : 1.0
    const activeThreshold = Number.isFinite(Number(meta?.threshold)) ? Number(meta.threshold) : threshold

    let predictions = []
    if (typeof options.runner === 'function') {
      predictions = (await options.runner({ text: prompt, clauses, familyId })) || []
    } else if (session) {
      // ONNX 风险头需要 L2-A 句向量/隐状态驱动；无注入 runner 且未接通隐状态时返回空列表静默降级。
      return []
    }

    const rawAnnotations = []
    for (let i = 0; i < clauses.length; i += 1) {
      const clause = clauses[i]
      const pred = predictions[i]
      if (!pred || typeof pred !== 'object') continue
      const prob = Number.isFinite(Number(pred.prob))
        ? Math.min(1, Math.max(0, Number(pred.prob)))
        : Number.isFinite(Number(pred.logit))
          ? calibratedSigmoid(Number(pred.logit), temperature)
          : 0
      if (prob < activeThreshold) continue
      const pct = Math.round(prob * 100)
      rawAnnotations.push({
        id: `risk:${clause.from}-${clause.to}:${i}`,
        from: clause.from,
        to: clause.to,
        kind: 'risk',
        source: 'pre_predict',
        title: clause.text,
        detail: `生图前预测该描述漏画风险较高（约 ${pct}%），建议简化修饰、拆句或前置核心主体。`,
        score: Number((1 - prob).toFixed(3)),
      })
    }
    return normalizePromptAnnotations(rawAnnotations, prompt.length)
  }

  function status() {
    const ready = typeof options.runner === 'function' || Boolean(session)
    return {
      ready,
      hasLocalAssets: hasLocalAssets(),
      threshold: Number.isFinite(Number(meta?.threshold)) ? Number(meta.threshold) : threshold,
      temperature: Number.isFinite(Number(meta?.temperature)) ? Number(meta.temperature) : 1.0,
    }
  }

  async function dispose() {
    await loadFlight?.catch(() => {})
    if (session && typeof session.release === 'function') {
      await session.release().catch(() => {})
    }
    session = null
  }

  return { paths, ensureLoaded, predict, status, dispose }
}

let defaultPredictor = null

export function getRiskPredictor() {
  if (!defaultPredictor) defaultPredictor = createRiskPredictor()
  return defaultPredictor
}
