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

import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizePromptAnnotations } from '../../shared/prompt-protocol.js'
import { createLogger } from '../log.js'
import { splitPromptClauses } from './clauses.js'
import { getSemanticEngine, loadOrtWasmRuntime } from './semantic.js'

const log = createLogger({ scope: 'prompt-risk' })
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

export const DEFAULT_RISK_THRESHOLD = 0.72
export const DEFAULT_MAX_RISK_ANNOTATIONS = 2
export const DEFAULT_OOD_RISK_RATIO = 0.6

export const FAMILY_ID = Object.freeze({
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

/**
 * 判断输入文本本身是否属于逗号分隔的短标签串（即使模型预设的 promptStyle 声明为 natural）。
 * ONNX 风险头仅在 GenAI-Bench 完整英文长句上校准，在标签串上误报率高达 35%（danbooruFprAt072）。
 */
const TAG_MARKER_RE =
  /^(?:\d+\s*(?:girl|girls|boy|boys|male|males|female|females|man|men|woman|women|person|people)|nsfw|sfw|solo|masterpiece|best quality|high quality|absurdres|highres|raw\s+.*photo)$/i

function looksLikeTagList(prompt, clauses) {
  if (!Array.isArray(clauses) || clauses.length < 3) return false
  if (/[.!?。！？]/.test(String(prompt ?? ''))) return false
  let shortCount = 0
  let totalWords = 0
  let hasSingleWordOrTagMarker = false
  for (const clause of clauses) {
    const text = String(clause?.text ?? '').trim()
    const words = text.split(/\s+/).filter(Boolean).length
    totalWords += words
    if (words <= 3) shortCount += 1
    if (words === 1 || TAG_MARKER_RE.test(text)) hasSingleWordOrTagMarker = true
  }
  const avgWords = totalWords / clauses.length
  return hasSingleWordOrTagMarker && avgWords <= 3.2 && shortCount / clauses.length >= 0.6
}

/** 生产 ONNX 头下，仅含 1–3 个词且不含数量/空间关系修饰的原子短语直接豁免，避免误报「修饰较复杂」。 */
function isAtomicShortClause(clauseText) {
  const text = String(clauseText ?? '').trim()
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length > 3) return false
  return !/\b(?:without|instead|except|between|inside|holding|wearing|standing|sitting|three|four|five|six|seven|eight|nine|ten)\b/i.test(
    text,
  )
}

/**
 * 将已校准的模型家族字符串归一化为条件嵌入索引。
 *
 * 采用严格白名单：未校准或视频家族（如 LTX / Wan / MiniMax）返回 `-1`，
 * 绝不静默回退到 `sdxl`，避免拿静态图文分布去误报其他架构。
 */
export function familyIndexOf(family, style = '') {
  if (style === 'danbooru') return FAMILY_ID.danbooru
  const lower = String(family ?? '').trim().toLowerCase()
  if (!lower) return -1
  if (lower.includes('flux') || lower.includes('z-image') || lower.includes('krea')) return FAMILY_ID.flux
  if (lower.includes('qwen') || lower.includes('moss')) return FAMILY_ID.qwen
  if (
    lower.includes('sdxl') ||
    lower.includes('sd15') ||
    lower.includes('sd1.5') ||
    lower.includes('pony') ||
    lower.includes('illustrious') ||
    lower.includes('noob')
  ) {
    return FAMILY_ID.sdxl
  }
  return -1
}

/**
 * 创建生图前风险预判器实例。
 *
 * @param {{
 *   dataDir?: string,
 *   threshold?: number,
 *   semanticEngine?: object,
 *   runner?: (input: { text: string, clauses: Array<{text: string, from: number, to: number}>, familyId: number }) => Promise<Array<{ logit?: number, prob?: number, meaningless?: number }>>,
 * }} [options]
 */
export function createRiskPredictor(options = {}) {
  const baseDir = options.dataDir
    ? join(options.dataDir, 'prompt-engine', 'm4')
    : join(process.env.AIGC_STUDIO_DATA_DIR || join(ROOT, '.cache'), 'prompt-engine', 'm4')
  // 随包分发的默认风险头（0.77 MB）；用户缓存目录里存在更高优先级产物时覆盖它。
  const bundledDir = join(ROOT, 'server', 'assets', 'prompt-engine', 'm4')
  const resolveAsset = (name) => {
    const cached = join(baseDir, name)
    return existsSync(cached) ? cached : join(bundledDir, name)
  }
  const paths = {
    dir: baseDir,
    model: resolveAsset('prompt-risk-head.onnx'),
    meta: resolveAsset('prompt-risk-head.meta.json'),
  }
  const threshold = Number.isFinite(Number(options.threshold))
    ? Number(options.threshold)
    : DEFAULT_RISK_THRESHOLD
  const maxAnnotations =
    Number.isFinite(Number(options.maxAnnotations)) && Number(options.maxAnnotations) > 0
      ? Math.trunc(Number(options.maxAnnotations))
      : DEFAULT_MAX_RISK_ANNOTATIONS
  const oodRatio =
    Number.isFinite(Number(options.oodRatio)) && Number(options.oodRatio) > 0 && Number(options.oodRatio) <= 1
      ? Number(options.oodRatio)
      : DEFAULT_OOD_RISK_RATIO

  let session = null
  let meta = (() => {
    try {
      return existsSync(paths.meta) ? JSON.parse(readFileSync(paths.meta, 'utf8')) : null
    } catch {
      return null
    }
  })()
  let loadFlight = null
  let inferenceTail = Promise.resolve()
  const semanticEngine = options.semanticEngine ?? null

  async function exclusive(task) {
    const previous = inferenceTail
    let release
    inferenceTail = new Promise((resolve) => {
      release = resolve
    })
    await previous.catch(() => {})
    try {
      return await task()
    } finally {
      release()
    }
  }

  function semanticOf() {
    return semanticEngine || getSemanticEngine()
  }

  function isProfileCompatible(engine) {
    const modelProfile = typeof meta?.profile === 'string' ? meta.profile.trim() : ''
    const engineProfile = typeof engine?.status?.().profile === 'string' ? engine.status().profile.trim() : ''
    if (modelProfile && engineProfile && modelProfile !== engineProfile) return false
    const engineDims = Number(engine?.status?.().dims) || 0
    const modelDims = Number(meta?.dims) || 0
    if (engineDims && modelDims && engineDims !== modelDims) return false
    return true
  }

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
  async function predict({ text = '', style = '', family = '', mediaMode = '', allowDanbooru = false } = {}) {
    const prompt = String(text ?? '')
    if (!prompt.trim()) return []
    // 防误报分流：自然语言风险头基于静态图文（GenAI-Bench）训练，
    // 仅对已校准的静态图白名单家族激活；Danbooru 标签串、视频模式与未校准家族直接跳过。
    if (style === 'danbooru' && !allowDanbooru) return []
    if (mediaMode && mediaMode !== 'image') return []
    const familyId = familyIndexOf(family, style)
    if (familyId < 0) return []
    if (!hasLocalAssets()) return []
    const ok = await ensureLoaded()
    if (!ok) return []

    const clauses = splitPromptClauses(prompt, 12)
    if (clauses.length === 0) return []
    if (!allowDanbooru && looksLikeTagList(prompt, clauses)) return []
    const temperature = Number.isFinite(Number(meta?.temperature)) ? Number(meta.temperature) : 1.0
    const activeThreshold = Number.isFinite(Number(meta?.threshold)) ? Number(meta.threshold) : threshold

    let predictions = []
    if (typeof options.runner === 'function') {
      predictions = (await options.runner({ text: prompt, clauses, familyId })) || []
    } else if (session) {
      predictions = await predictWithSemanticEncoder({
        clauses,
        familyId,
        temperature,
      })
    }

    const flagged = []
    const isMockRunner = typeof options.runner === 'function'
    for (let i = 0; i < clauses.length; i += 1) {
      const clause = clauses[i]
      if (!isMockRunner && isAtomicShortClause(clause.text)) continue
      const pred = predictions[i]
      if (!pred || typeof pred !== 'object') continue
      const prob = Number.isFinite(Number(pred.prob))
        ? Math.min(1, Math.max(0, Number(pred.prob)))
        : Number.isFinite(Number(pred.logit))
          ? calibratedSigmoid(Number(pred.logit), temperature)
          : 0
      if (prob < activeThreshold) continue
      flagged.push({ clause, prob, index: i })
    }

    if (flagged.length === 0) return []
    // 全篇 OOD 熔断：当较长提示词（>= 4 段）中 >= 60% 从句同时越过阈值时，
    // 往往命中训练分布外语域（特殊题材/专业术语/剧本），静默降级，避免满屏虚线误报。
    if (clauses.length >= 4 && flagged.length / clauses.length >= oodRatio) {
      return []
    }

    // 告警预算：单条提示词只保留风险最高的 Top-K 段，再按正文偏移升序展示。
    const selected = flagged
      .sort((a, b) => b.prob - a.prob || a.clause.from - b.clause.from)
      .slice(0, maxAnnotations)
      .sort((a, b) => a.clause.from - b.clause.from)

    const rawAnnotations = selected.map(({ clause, prob, index }) => ({
      id: `risk:${clause.from}-${clause.to}:${index}`,
      from: clause.from,
      to: clause.to,
      kind: 'risk',
      source: 'pre_predict',
      title: clause.text,
      detail: '该描述修饰较复杂或偏抽象，生图时容易被模型忽略；建议精简修饰、拆短句或前置核心主体。',
      score: Number((1 - prob).toFixed(3)),
    }))
    return normalizePromptAnnotations(rawAnnotations, prompt.length)
  }

  /**
   * 生产推理：复用 L2-A 已经加载的编码器把每个从句编码为句向量，
   * 再把它喂给 ONNX 风险头。
   *
   * 训练脚本与运行时使用完全相同的特征：
   *  - Qwen3 / EmbeddingGemma / e5 的池化策略由 `semantic.js` 决定；
   *  - 向量与训练集一样在送入 MLP 前已 L2 归一化。
   */
  async function predictWithSemanticEncoder({ clauses, familyId, temperature }) {
    const engine = semanticOf()
    if (!engine || typeof engine.embedText !== 'function') return []
    // 风险头绑定训练时的编码器向量空间（如 Qwen3-0.6B 768 维）：
    // EmbeddingGemma 2 / e5-base 虽然同样是 768 维，但向量空间完全不同，必须拒绝混用。
    if (!isProfileCompatible(engine)) return []
    await engine.ensureLoaded?.().catch(() => false)
    const vectors = []
    for (const clause of clauses) {
      const vec = await engine.embedText(clause.text, { cache: false }).catch(() => null)
      if (!vec || vec.length === 0) return []
      vectors.push(vec)
    }
    const dims = Number(meta?.dims) || vectors[0]?.length || 0
    if (!dims) return []
    for (const vec of vectors) {
      if (vec.length < dims) return []
    }
    const ort = await loadOrtWasmRuntime()
    const outputs = []
    for (const vec of vectors) {
      const padded = new Float32Array(dims)
      padded.set(vec.subarray(0, dims))
      const tensor = new ort.Tensor('float32', padded, [1, dims])
      const familyTensor = new ort.Tensor('int64', BigInt64Array.from([BigInt(familyId)]), [1])
      const out = await exclusive(() => session.run({ hidden_state: tensor, family_id: familyTensor }))
      const logits = out.logits || Object.values(out)[0]
      // ONNX 头输出 `[miss_logit, meaningless_logit]` 两列；第 0 列才是漏画风险。
      const data = logits?.data
      const raw = data?.[0] ?? (data?.length ? data[0] : NaN)
      outputs.push({
        prob: Number.isFinite(Number(raw)) ? calibratedSigmoid(Number(raw), temperature) : 0,
      })
    }
    return outputs
  }

  function status() {
    const engine = typeof options.runner === 'function' ? null : semanticOf()
    const engineDims = Number(engine?.status?.().dims) || 0
    const engineProfile = typeof engine?.status?.().profile === 'string' ? engine.status().profile : ''
    const modelDims = Number(meta?.dims) || 0
    const modelProfile = typeof meta?.profile === 'string' ? meta.profile : ''
    // 风险头与当前 L2-A 档位（profile 与 dims）不一致时不能显示“已就绪”：
    // 否则 UI 会宣称生图前预测可用，但每一条推理都会被静默丢弃或落入错误向量空间。
    const compatible = typeof options.runner === 'function' || isProfileCompatible(engine)
    const ready = typeof options.runner === 'function' || (Boolean(session) && compatible)
    return {
      ready,
      hasLocalAssets: hasLocalAssets(),
      profile: modelProfile,
      engineProfile,
      dims: modelDims,
      engineDims,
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
