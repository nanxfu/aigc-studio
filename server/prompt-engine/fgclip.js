/**
 * FG-CLIP2 本地黑盒提示词复盘（M3 轨道 B）。
 *
 * 使用 `nanxfu/fg-clip2-base-onnx-int8`（转自 `pigzhou/fg-clip2-base-immich`）的 INT8 ONNX 双塔：
 *  - 文本塔：`text` int32 (1, 64) → `embedding` (1, 768)（283 MB）
 *  - 视觉塔：`image` float32 (1, 3, 512, 512) → `embedding` (1, 768)（97 MB）
 *
 * 这类双塔的余弦分通常落在 0.18–0.36 的窄区间；直接拿原始余弦当“命中率”
 * 会让所有从句看起来都差不多。因此这里只负责产出**校准后的 0..1 分**，
 * 校准曲线是显式常量，便于后续用真实样张重新标定。
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import { decodeImageRgb } from '../local-gpu/mask.js'
import { createLogger } from '../log.js'
import { loadOrtWasmRuntime, loadTokenizerFromJson } from './semantic.js'

const log = createLogger({ scope: 'prompt-fgclip' })

export const FGCLIP_TEXT_MODEL = 'fg-clip2-text-int8'
export const FGCLIP_VISION_MODEL = 'fg-clip2-vision-int8'
export const FGCLIP_TOKENIZER = 'fg-clip2-tokenizer'

export const FGCLIP_CONTEXT_LENGTH = 64
export const FGCLIP_IMAGE_SIZE = 512
export const FGCLIP_EMBEDDING_DIM = 768

/**
 * 余弦分 → 0..1 的校准曲线。
 *
 * 中心值 0.27 来自 FG-CLIP2 官方模型卡与 Immich 智能搜索场景的典型相似度区间；
 * 斜率 0.06 让 0.21–0.33 覆盖“明显未命中 → 明显命中”，两端自然饱和。
 */
export const FGCLIP_CALIBRATION = Object.freeze({ center: 0.27, scale: 0.06 })

export function calibrateFgClipScore(cosine) {
  const value = Number(cosine)
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, 1 / (1 + Math.exp(-(value - FGCLIP_CALIBRATION.center) / FGCLIP_CALIBRATION.scale))))
}

/** 读取并缓存模型路径；模型未下载时返回 null（绝不自动下载 1.5 GB 资产）。 */
async function resolveModels(localModels) {
  if (!localModels || typeof localModels.listModels !== 'function') return null
  const listing = await localModels.listModels().catch(() => null)
  if (!listing || !Array.isArray(listing.models)) return null
  const byId = new Map(listing.models.map((item) => [item.id, item]))
  const text = byId.get(FGCLIP_TEXT_MODEL)
  const vision = byId.get(FGCLIP_VISION_MODEL)
  const tokenizer = byId.get(FGCLIP_TOKENIZER)
  if (!text?.path || !vision?.path || !tokenizer?.path) return null
  if (text.status !== 'ready' || vision.status !== 'ready' || tokenizer.status !== 'ready') return null
  return { text: text.path, vision: vision.path, tokenizer: tokenizer.path, dir: listing.dir }
}

function l2Normalize(values) {
  const out = new Float32Array(values.length)
  let sum = 0
  for (let i = 0; i < values.length; i += 1) {
    const v = Number(values[i]) || 0
    out[i] = v
    sum += v * v
  }
  const length = Math.sqrt(sum)
  if (!Number.isFinite(length) || length <= 1e-8) return out
  for (let i = 0; i < out.length; i += 1) out[i] /= length
  return out
}

function dot(a, b) {
  let sum = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i += 1) sum += a[i] * b[i]
  return sum
}

/** 双三次重采样（Catmull-Rom）到目标尺寸。 */
function cubicWeight(t) {
  const x = Math.abs(t)
  if (x <= 1) return 1.5 * x ** 3 - 2.5 * x ** 2 + 1
  if (x < 2) return -0.5 * x ** 3 + 2.5 * x ** 2 - 4 * x + 2
  return 0
}

function resizeRgbBicubic(rgb, source, target) {
  const out = Buffer.alloc(target.width * target.height * 3)
  const scaleX = source.width / target.width
  const scaleY = source.height / target.height
  for (let ty = 0; ty < target.height; ty += 1) {
    const sy = (ty + 0.5) * scaleY - 0.5
    const y0 = Math.floor(sy)
    const fy = sy - y0
    const yWeights = [cubicWeight(1 + fy), cubicWeight(fy), cubicWeight(1 - fy), cubicWeight(2 - fy)]
    for (let tx = 0; tx < target.width; tx += 1) {
      const sx = (tx + 0.5) * scaleX - 0.5
      const x0 = Math.floor(sx)
      const fx = sx - x0
      const xWeights = [cubicWeight(1 + fx), cubicWeight(fx), cubicWeight(1 - fx), cubicWeight(2 - fx)]
      let r = 0
      let g = 0
      let b = 0
      let weightSum = 0
      for (let ky = 0; ky < 4; ky += 1) {
        const y = Math.max(0, Math.min(source.height - 1, y0 + ky - 1))
        const wy = yWeights[ky]
        if (wy === 0) continue
        for (let kx = 0; kx < 4; kx += 1) {
          const x = Math.max(0, Math.min(source.width - 1, x0 + kx - 1))
          const w = wy * xWeights[kx]
          if (w === 0) continue
          const offset = (y * source.width + x) * 3
          r += rgb[offset] * w
          g += rgb[offset + 1] * w
          b += rgb[offset + 2] * w
          weightSum += w
        }
      }
      const dst = (ty * target.width + tx) * 3
      if (weightSum > 1e-9) {
        out[dst] = Math.max(0, Math.min(255, Math.round(r / weightSum)))
        out[dst + 1] = Math.max(0, Math.min(255, Math.round(g / weightSum)))
        out[dst + 2] = Math.max(0, Math.min(255, Math.round(b / weightSum)))
      }
    }
  }
  return out
}

/**
 * FG-CLIP 官方预处理：短边 512 双三次 → 中心裁剪 512×512 → `(x - 0.5) / 0.5`。
 * 返回 NCHW float32。
 */
export function fgclipImageTensor(decoded) {
  if (!decoded?.rgb || !decoded.width || !decoded.height) return null
  const size = FGCLIP_IMAGE_SIZE
  const scale = size / Math.min(decoded.width, decoded.height)
  const resizedWidth = Math.max(size, Math.round(decoded.width * scale))
  const resizedHeight = Math.max(size, Math.round(decoded.height * scale))
  const resized = resizeRgbBicubic(decoded.rgb, decoded, { width: resizedWidth, height: resizedHeight })
  const left = Math.floor((resizedWidth - size) / 2)
  const top = Math.floor((resizedHeight - size) / 2)
  const plane = size * size
  const tensor = new Float32Array(plane * 3)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const src = ((top + y) * resizedWidth + (left + x)) * 3
      const dst = y * size + x
      tensor[dst] = (resized[src] / 255 - 0.5) / 0.5
      tensor[plane + dst] = (resized[src + 1] / 255 - 0.5) / 0.5
      tensor[plane * 2 + dst] = (resized[src + 2] / 255 - 0.5) / 0.5
    }
  }
  return tensor
}

/** 文本塔输入：BOS + tokens + EOS + pad 到 64；返回 int32 与 int64 两套 id。 */
export function fgclipTextIds(tokenizer, text) {
  const { inputIds } = tokenizer.encode(text, FGCLIP_CONTEXT_LENGTH)
  const ids = inputIds.slice(0, FGCLIP_CONTEXT_LENGTH)
  while (ids.length < FGCLIP_CONTEXT_LENGTH) ids.push(0)
  const int32 = Int32Array.from(ids)
  const int64 = BigInt64Array.from(ids, BigInt)
  return { int32, int64 }
}

/**
 * 创建 FG-CLIP 本地打分器。
 *
 * @param {{ localModels: object, log?: object }} options
 * @returns {(input: { imagePath: string, prompt: string, clauses: Array<{ text: string }> }) => Promise<number[] | null>}
 */
export function createFgClipScorer({ localModels, logger = log, createSession, loadRuntime } = {}) {
  const imageCache = new Map()
  let runtimePromise = null
  // 分时单塔驻留：WASM32 线性内存上限 2–4 GB，绝不让 1.13 GB 文本塔与 374 MB 视觉塔
  // 同时常驻内存；切换塔时先 release 旧会话再加载新会话。
  let activeTower = null
  let activeSession = null
  let activePath = ''
  let tokenizer = null
  let tokenizerPath = ''
  let inferenceTail = Promise.resolve()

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

  async function releaseActiveSession() {
    if (activeSession && typeof activeSession.release === 'function') {
      await activeSession.release().catch(() => {})
    }
    activeSession = null
    activeTower = null
    activePath = ''
  }

  async function ensureTowerLocked(tower) {
    const models = await resolveModels(localModels)
    if (!models) return null
    const modelPath = tower === 'vision' ? models.vision : models.text
    runtimePromise = runtimePromise || (loadRuntime ? loadRuntime() : loadOrtWasmRuntime())
    const ort = await runtimePromise
    if (tower === 'text' && (!tokenizer || tokenizerPath !== models.tokenizer)) {
      const tokenizerJson = await readFile(models.tokenizer, 'utf8')
      tokenizer = loadTokenizerFromJson(JSON.parse(tokenizerJson))
      tokenizerPath = models.tokenizer
    }
    if (activeTower === tower && activeSession && activePath === modelPath) {
      return { ort, session: activeSession, tokenizer }
    }
    await releaseActiveSession()
    const bytes = await readFile(modelPath)
    const next = createSession
      ? await createSession(bytes, ort, tower)
      : await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] })
    activeTower = tower
    activeSession = next
    activePath = modelPath
    return { ort, session: activeSession, tokenizer }
  }

  async function encodeText(text) {
    return exclusive(async () => {
      const ready = await ensureTowerLocked('text')
      if (!ready?.tokenizer) return null
      const { ort, session } = ready
      const { int32, int64 } = fgclipTextIds(ready.tokenizer, text)
      // 官方导出是 int32；不同 ORT 版本可能要求 int64，失败时自动重试一次。
      let output = null
      try {
        const feeds = { text: new ort.Tensor('int32', int32, [1, FGCLIP_CONTEXT_LENGTH]) }
        output = await session.run(feeds)
      } catch {
        const feeds = { text: new ort.Tensor('int64', int64, [1, FGCLIP_CONTEXT_LENGTH]) }
        output = await session.run(feeds)
      }
      const value = output?.embedding || Object.values(output || {})[0]
      if (!value?.data || value.data.length < FGCLIP_EMBEDDING_DIM) return null
      return l2Normalize(value.data.slice(0, FGCLIP_EMBEDDING_DIM))
    })
  }

  /** 供单元测试直接复用文本塔编码器（避免再下载一份 1.1 GB 权重）。 */
  async function encodeTextForTest(text) {
    return encodeText(text)
  }

  async function encodeImageForTest(imagePath) {
    return encodeImage(imagePath)
  }

  async function encodeImage(imagePath) {
    const info = await readFile(imagePath).catch(() => null)
    if (!info) return null
    const digest = createHash('sha256').update(info).digest('hex')
    if (imageCache.has(digest)) return imageCache.get(digest)
    const decoded = await decodeImageRgb(info)
    if (!decoded.ok) {
      logger?.warn?.(`fgclip_image_unsupported path=${imagePath} reason=${decoded.message || 'not png'}`)
      return null
    }
    const tensor = fgclipImageTensor(decoded)
    if (!tensor) return null
    const vec = await exclusive(async () => {
      const ready = await ensureTowerLocked('vision')
      if (!ready) return null
      const { ort, session } = ready
      const feeds = {
        image: new ort.Tensor('float32', tensor, [1, 3, FGCLIP_IMAGE_SIZE, FGCLIP_IMAGE_SIZE]),
      }
      const output = await session.run(feeds)
      const value = output?.embedding || Object.values(output || {})[0]
      if (!value?.data || value.data.length < FGCLIP_EMBEDDING_DIM) return null
      return l2Normalize(value.data.slice(0, FGCLIP_EMBEDDING_DIM))
    })
    if (!vec) return null
    imageCache.set(digest, vec)
    while (imageCache.size > 8) imageCache.delete(imageCache.keys().next().value)
    return vec
  }

  async function scoreClauses({ imagePath, clauses = [] } = {}) {
    if (!imagePath || !Array.isArray(clauses) || clauses.length === 0) return null
    // 1. 先跑视觉塔拿到 768 维图向量（或命中缓存）；随后编码文本时会自动释放视觉塔。
    const imageVec = await encodeImage(imagePath).catch((error) => {
      logger?.warn?.(`fgclip_image_failed error=${error?.message ?? error}`)
      return null
    })
    if (!imageVec) return null
    const scores = []
    for (const clause of clauses) {
      const text = String(clause?.text ?? '').trim()
      if (!text) {
        scores.push(0)
        continue
      }
      const textVec = await encodeText(text).catch((error) => {
        logger?.warn?.(`fgclip_text_failed error=${error?.message ?? error}`)
        return null
      })
      if (!textVec) return null
      scores.push(calibrateFgClipScore(dot(imageVec, textVec)))
    }
    return scores
  }

  async function isAvailable() {
    return Boolean(await resolveModels(localModels))
  }

  async function dispose() {
    await exclusive(async () => {
      await releaseActiveSession()
      tokenizer = null
      tokenizerPath = ''
    })
  }

  scoreClauses.encodeText = encodeTextForTest
  scoreClauses.encodeImage = encodeImageForTest
  scoreClauses.isAvailable = isAvailable
  scoreClauses.dispose = dispose
  return scoreClauses
}
