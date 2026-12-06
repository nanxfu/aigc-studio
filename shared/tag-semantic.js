/**
 * L2-A 多语语义检索纯逻辑：量化向量库（Int8）编解码、点积 Top-K 召回与 L1+L2+L3 混合融合。
 *
 * 二进制格式 `tag-vectors.v1.bin`（16 字节头 + count × dims Int8 单位向量）：
 *   [0..3]   ASCII "AGTV"
 *   [4..5]   uint16 LE version = 1
 *   [6..7]   uint16 LE dims (例如 multilingual-e5-small = 384)
 *   [8..11]  uint32 LE count (与 tag-lexicon.v1.json 行序一一对应)
 *   [12]     uint8 quantType = 1 (L2 单位向量 Int8 量化：round(clamp(v, -1, 1) * 127))
 *   [13..15] reserved = 0
 *
 * 30,199 × 384 × 1B ≈ 11.6 MB；4 路展开 TypedArray 点积在 V8 下单次 < 10ms，零原生依赖。
 */

import { expandLexiconRow, isCjkText, normalizeTagKey } from './tag-lexicon.js'

const MAGIC = [0x41, 0x47, 0x54, 0x56] // "AGTV"
const HEADER_BYTES = 16
const FORMAT_VERSION = 1
const QUANT_INT8_UNIT = 1
const INV_127_SQ = 1 / (127 * 127)

/** 混合融合权重（docs/plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md §4.1）。 */
export const HYBRID_WEIGHTS = Object.freeze({
  semantic: 0.45,
  lexical: 0.25,
  popularity: 0.15,
  affinity: 0.15,
})

/** L2 归一化，返回新的 Float32Array 单位向量。 */
export function l2Normalize(vec) {
  const len = vec.length
  const out = new Float32Array(len)
  let sumSq = 0
  for (let i = 0; i < len; i += 1) {
    const v = Number(vec[i]) || 0
    sumSq += v * v
  }
  if (sumSq <= 1e-12) return out
  const inv = 1 / Math.sqrt(sumSq)
  for (let i = 0; i < len; i += 1) out[i] = (Number(vec[i]) || 0) * inv
  return out
}

/** 把 Float32 向量先 L2 归一化再量化为 Int8（[-127, 127]）。 */
export function quantizeInt8(vec) {
  const unit = l2Normalize(vec)
  const out = new Int8Array(unit.length)
  for (let i = 0; i < unit.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, unit[i]))
    out[i] = Math.round(clamped * 127)
  }
  return out
}

/**
 * 序列化向量库为 `tag-vectors.v1.bin` 字节流。
 *
 * @param {{ dims: number, vectors: ArrayLike<ArrayLike<number>> | Int8Array, count?: number }} input
 * @returns {Uint8Array}
 */
export function serializeVectorIndex(input) {
  const dims = Number(input?.dims)
  if (!Number.isInteger(dims) || dims <= 0 || dims > 65535) {
    throw new Error(`invalid vector dims: ${dims}`)
  }
  const isFlat = input.vectors instanceof Int8Array
  const count = isFlat
    ? Number.isInteger(input.count)
      ? input.count
      : Math.floor(input.vectors.length / dims)
    : Array.isArray(input.vectors)
      ? input.vectors.length
      : 0

  const bytes = new Uint8Array(HEADER_BYTES + count * dims)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < 4; i += 1) bytes[i] = MAGIC[i]
  view.setUint16(4, FORMAT_VERSION, true)
  view.setUint16(6, dims, true)
  view.setUint32(8, count, true)
  bytes[12] = QUANT_INT8_UNIT

  const body = new Int8Array(bytes.buffer, bytes.byteOffset + HEADER_BYTES, count * dims)
  if (isFlat) {
    body.set(input.vectors.subarray(0, count * dims))
  } else {
    for (let row = 0; row < count; row += 1) {
      const q = quantizeInt8(input.vectors[row])
      if (q.length !== dims) {
        throw new Error(`vector row ${row} dims=${q.length} expected=${dims}`)
      }
      body.set(q, row * dims)
    }
  }
  return bytes
}

/**
 * 解析 `tag-vectors.v1.bin` 字节流（零拷贝视图）。
 *
 * @param {Uint8Array | ArrayBuffer} raw
 * @returns {{ version: number, dims: number, count: number, quant: number, data: Int8Array } | null}
 */
export function parseVectorIndex(raw) {
  const bytes =
    raw instanceof Uint8Array
      ? raw
      : raw instanceof ArrayBuffer
        ? new Uint8Array(raw)
        : null
  if (!bytes || bytes.byteLength < HEADER_BYTES) return null
  for (let i = 0; i < 4; i += 1) {
    if (bytes[i] !== MAGIC[i]) return null
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getUint16(4, true)
  const dims = view.getUint16(6, true)
  const count = view.getUint32(8, true)
  const quant = bytes[12]
  if (version !== FORMAT_VERSION || quant !== QUANT_INT8_UNIT || dims <= 0) return null
  const expected = HEADER_BYTES + count * dims
  if (bytes.byteLength < expected) return null
  const data = new Int8Array(bytes.buffer, bytes.byteOffset + HEADER_BYTES, count * dims)
  return { version, dims, count, quant, data }
}

/**
 * 在 Int8 向量库上执行 Top-K 余弦相似度检索（4 路循环展开）。
 *
 * @param {{ dims: number, count: number, data: Int8Array }} index
 * @param {ArrayLike<number>} queryVector
 * @param {{ limit?: number, minScore?: number }} [opts]
 * @returns {Array<{ rowIndex: number, score: number }>}
 */
export function searchVectorIndex(index, queryVector, opts = {}) {
  if (!index || !index.data || !queryVector || queryVector.length !== index.dims) return []
  const limit = Math.max(1, Math.min(200, Number(opts.limit) || 24))
  const minScore = Number.isFinite(opts.minScore) ? opts.minScore : 0.25
  const q = queryVector instanceof Int8Array ? queryVector : quantizeInt8(queryVector)
  const dims = index.dims
  const dims4 = dims & ~3
  const count = index.count
  const data = index.data

  const topIndices = new Int32Array(limit)
  const topScores = new Float32Array(limit)
  let size = 0
  let threshold = minScore

  for (let row = 0; row < count; row += 1) {
    const offset = row * dims
    let dot = 0
    let d = 0
    for (; d < dims4; d += 4) {
      dot +=
        q[d] * data[offset + d] +
        q[d + 1] * data[offset + d + 1] +
        q[d + 2] * data[offset + d + 2] +
        q[d + 3] * data[offset + d + 3]
    }
    for (; d < dims; d += 1) {
      dot += q[d] * data[offset + d]
    }
    const score = dot * INV_127_SQ
    if (score < threshold) continue

    let pos = size
    if (size < limit) {
      size += 1
    } else {
      pos = limit - 1
    }
    while (pos > 0 && score > topScores[pos - 1]) {
      topScores[pos] = topScores[pos - 1]
      topIndices[pos] = topIndices[pos - 1]
      pos -= 1
    }
    topScores[pos] = score
    topIndices[pos] = row
    if (size === limit && topScores[limit - 1] > threshold) {
      threshold = topScores[limit - 1]
    }
  }

  const hits = new Array(size)
  for (let i = 0; i < size; i += 1) {
    hits[i] = {
      rowIndex: topIndices[i],
      score: Math.max(0, Math.min(1, topScores[i])),
    }
  }
  return hits
}

/**
 * 判断本次查询是否需要触发 L2-A 语义检索。
 * - 若 L1 已有精确命中（`exact` / `zhExact`）且候选充足（>=3），跳过 ONNX 保持 <5ms；
 * - 否则对中文短语、多词英文自然描述或字面命中稀少（<3）触发语义召回。
 *
 * @param {string} query
 * @param {Array<Record<string, any>>} [lexicalItems]
 */
export function shouldTriggerSemantic(query, lexicalItems = []) {
  const text = String(query ?? '').trim()
  if (text.length < 2) return false
  const list = Array.isArray(lexicalItems) ? lexicalItems : []
  const hasExactHit = list.some((item) => item?.match === 'exact' || item?.match === 'zhExact')
  if (hasExactHit && list.length >= 3) return false
  if (isCjkText(text) && text.length >= 2) return true
  if (/\s/.test(text) && text.length >= 4) return true
  return list.length < 3
}

function popularityScore(count) {
  if (!Number.isFinite(count) || count <= 0) return 0
  return Math.min(1, Math.log10(count + 1) / 7)
}

/**
 * 混合召回融合：
 *   `score = 0.45 * semantic + 0.25 * lexical + 0.15 * popularity + 0.15 * model_affinity`
 *
 * 对 L1 精确命中（`exact` / `zhExact`）保留锚定加分，避免被纯语义近邻反超；
 * 当 `semanticHits` 为空时直接退回 L1+L3 原序，保证离线/下载中无缝降级。
 *
 * @param {{
 *   lexicalItems?: Array<Record<string, any>>,
 *   semanticHits?: Array<{ rowIndex: number, score: number }>,
 *   rows?: Array<unknown[]>,
 *   affinity?: { strong?: Record<string, number>, weak?: string[] } | null,
 *   limit?: number,
 *   style?: string,
 * }} [input]
 */
export function fuseHybridResults({
  lexicalItems = [],
  semanticHits = [],
  rows = [],
  affinity = null,
  limit = 12,
  style = '',
} = {}) {
  const cap = Math.max(1, Math.min(50, Number(limit) || 12))
  if (!Array.isArray(semanticHits) || semanticHits.length === 0) {
    return Array.isArray(lexicalItems) ? lexicalItems.slice(0, cap) : []
  }

  const strongMap = new Map()
  if (affinity && affinity.strong && typeof affinity.strong === 'object') {
    for (const [k, v] of Object.entries(affinity.strong)) {
      const key = normalizeTagKey(k)
      const val = Number(v)
      if (key && Number.isFinite(val)) strongMap.set(key, Math.max(0, Math.min(1, val)))
    }
  }
  const weakSet = new Set(
    affinity && Array.isArray(affinity.weak)
      ? affinity.weak.map((k) => normalizeTagKey(k)).filter(Boolean)
      : [],
  )

  const merged = new Map()
  const lexList = Array.isArray(lexicalItems) ? lexicalItems : []
  const lexMax = Math.max(1, lexList.length)
  for (let i = 0; i < lexList.length; i += 1) {
    const item = lexList[i]
    if (!item || typeof item.tag !== 'string') continue
    const key = normalizeTagKey(item.tag)
    if (!key) continue
    const lexScore = Math.max(0.35, 1 - (i / lexMax) * 0.65)
    const exactBoost = item.match === 'exact' || item.match === 'zhExact' ? 0.3 : 0
    merged.set(key, {
      item: { ...item },
      lexical: lexScore,
      exactBoost,
      semantic: 0,
      count: Number(item.count) || 0,
      anchor: item.anchor || '',
    })
  }

  for (const hit of semanticHits) {
    const rawRow = rows[hit.rowIndex]
    const entry = expandLexiconRow(rawRow)
    if (!entry) continue
    const key = entry.tag
    const existing = merged.get(key)
    if (existing) {
      existing.semantic = Math.max(existing.semantic, hit.score)
      existing.item.semantic = Number(existing.semantic.toFixed(4))
    } else {
      merged.set(key, {
        item: {
          tag: entry.tag,
          cat: entry.cat,
          count: entry.count,
          zh: entry.zh,
          anchor: entry.anchor,
          source: 'semantic',
          semantic: Number(hit.score.toFixed(4)),
        },
        lexical: 0,
        exactBoost: 0,
        semantic: hit.score,
        count: entry.count,
        anchor: entry.anchor,
      })
    }
  }

  const scored = []
  for (const [key, entry] of merged) {
    const pop = popularityScore(entry.count)
    const isWeak = weakSet.has(key)
    const affScore = strongMap.has(key) ? strongMap.get(key) : isWeak ? 0 : 0.5
    let total =
      HYBRID_WEIGHTS.semantic * entry.semantic +
      HYBRID_WEIGHTS.lexical * entry.lexical +
      HYBRID_WEIGHTS.popularity * pop +
      HYBRID_WEIGHTS.affinity * affScore +
      entry.exactBoost
    if (isWeak) total *= 0.6
    if (style === 'natural' && entry.anchor === 'photo') total += 0.04

    const out = { ...entry.item }
    if (strongMap.has(key)) out.affinity = strongMap.get(key)
    if (isWeak) out.weak = true
    out.hybridScore = Number(total.toFixed(4))
    scored.push({ total, out })
  }

  scored.sort((a, b) => b.total - a.total || (b.out.count || 0) - (a.out.count || 0))
  return scored.slice(0, cap).map((x) => x.out)
}
