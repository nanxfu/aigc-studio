/**
 * 成图后白盒归因复盘与根因诊断（宿主侧）。
 *
 * 只消费真实白盒数据：
 *  - 热力图 sidecar（`<stem>.attr.json.gz`，来自 Diffusers DAAM / ConceptAttention）；
 *  - 单步因果差分 `Δε`（来自 Diffusers `/attribution_delta` 或本机 `sd-server` DGL 探针）。
 *
 * 无白盒数据时（例如商业 API 成图或未生成归因数据的旧图）直接返回 `unconfigured`，
 * 不再调用黑盒 VLM 猜测画面内容。
 *
 * @module server/prompt-engine/post-eval
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

import { normalizePromptAnnotations } from '../../shared/prompt-protocol.js'
import { normalizeTagKey } from '../../shared/tag-lexicon.js'
import { getActiveLocalGpuEndpoint } from '../providers/local-gpu.js'
import { readAffinity } from './affinity.js'
import { findSdCppProbeLatents, MAX_ABLATED_CLAUSES } from './causal-scorer.js'
import { MAX_PROMPT_CLAUSES, splitPromptClauses } from './clauses.js'
import { clipBudgetFor } from './lexicon.js'

export { splitPromptClauses }

/** 白盒响应分阈值：低于该值视为漏画（`miss`），介于该值与 0.72 之间视为弱响应（`partial`）。 */
export const CLAUSE_MISS_THRESHOLD = 0.45

/** 白盒归因根因类型。 */
export const CAUSES = Object.freeze({
  verifiedHit: 'verified_hit',
  unknown: 'unknown',
  positionDecay: 'position_decay',
  weakTag: 'weak_tag',
  underweighted: 'underweighted',
  attentionCompetition: 'attention_competition',
})

/** 响应偏低、需要向用户提示的两种状态。 */
const PROBLEM_STATUSES = new Set(['partial', 'miss'])

/** 根据成品图路径推导同目录 `<stem>.attr.json.gz` sidecar 路径。 */
export function sidecarPathFor(imageAbsolutePath) {
  const dir = dirname(imageAbsolutePath)
  const ext = extname(imageAbsolutePath)
  const stem = basename(imageAbsolutePath, ext)
  return join(dir, `${stem}.attr.json.gz`)
}

/** 读取并解压白盒热力图 sidecar；不存在或损坏时返回 null。 */
export async function readAttributionSidecar(imageAbsolutePath) {
  if (typeof imageAbsolutePath !== 'string' || !imageAbsolutePath) return null
  const sidecar = sidecarPathFor(imageAbsolutePath)
  if (!existsSync(sidecar)) return null
  try {
    const gz = await readFile(sidecar)
    const parsed = JSON.parse(gunzipSync(gz).toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tokens)) return null
    return parsed
  } catch {
    return null
  }
}

/** 将白盒归因 sidecar 压缩写入同目录 `<stem>.attr.json.gz`，供重启后离线秒开热力图。 */
export async function writeAttributionSidecar(imageAbsolutePath, sidecar) {
  if (typeof imageAbsolutePath !== 'string' || !imageAbsolutePath) return false
  if (!sidecar || typeof sidecar !== 'object' || !Array.isArray(sidecar.tokens) || sidecar.tokens.length === 0) {
    return false
  }
  const target = sidecarPathFor(imageAbsolutePath)
  const payload = gzipSync(Buffer.from(JSON.stringify(sidecar), 'utf8'))
  await writeFile(target, payload)
  return true
}

/** 根据因果差分结果合成可持久化的 sidecar 视图。 */
function buildCausalSidecar(enriched, prompt) {
  if (!Array.isArray(enriched) || enriched.length === 0) return null
  const tokens = []
  for (const item of enriched) {
    if (!item || typeof item.map !== 'string' || !item.map) continue
    tokens.push({
      text: item.text,
      from: item.from,
      to: item.to,
      peak:
        typeof item.score === 'number'
          ? item.score
          : typeof item.causalScore === 'number'
            ? item.causalScore
            : 0.5,
      ...(typeof item.causalScore === 'number' ? { causalScore: item.causalScore } : {}),
      map: item.map,
    })
  }
  if (tokens.length === 0) return null
  return {
    v: 1,
    method: 'causal_delta',
    grid: 64,
    width: 0,
    height: 0,
    stepsUsed: 1,
    prompt: String(prompt ?? ''),
    tokens,
  }
}

/** 计算两张 64×64 uint8 热力图高激活区域的 IoU（检测注意力竞争 / 属性串色）。 */
export function computeHeatmapIoU(bufA, bufB, threshold = 140) {
  if (!bufA || !bufB || bufA.length === 0 || bufA.length !== bufB.length) return 0
  let inter = 0
  let union = 0
  for (let i = 0; i < bufA.length; i += 1) {
    const a = bufA[i] >= threshold
    const b = bufB[i] >= threshold
    if (a && b) inter += 1
    if (a || b) union += 1
  }
  return union > 0 ? inter / union : 0
}

/** 把低响应从句移到句首（CLIP Chunk 1）的确定性补丁。 */
function moveClauseToFront(prompt, clause) {
  const value = String(prompt ?? '')
  const before = value.slice(0, clause.from).replace(/[\s,，]+$/, '')
  const after = value.slice(clause.to).replace(/^[\s,，]+/, '')
  const rest = [before, after].filter(Boolean).join(', ')
  return rest ? `${clause.text}, ${rest}` : clause.text
}

/** 括号权重 `(clause:1.15)` 仅对 CLIP 权重系模型（SDXL / SD1.5 等）有效；FLUX / Qwen / Sana 等自然语言编码器不吃括号语法。 */
const PAREN_WEIGHT_FAMILIES = new Set(['sdxl', 'sd15', 'sd1.5', 'pony', 'illustrious'])

export function supportsParenWeight(family) {
  const normalized = typeof family === 'string' ? family.trim().toLowerCase() : ''
  if (!normalized) return false
  return PAREN_WEIGHT_FAMILIES.has(normalized)
}

/** 给低响应从句快速提权 +0.15 的确定性补丁。 */
function boostClauseWeight(clauseText) {
  const trimmed = String(clauseText ?? '').trim()
  const wrapped = /^\(([^()]+?)\s*:\s*(-?\d+(?:\.\d+)?)\)$/.exec(trimmed)
  if (wrapped) {
    const next = Math.min(1.6, Math.round((Number(wrapped[2]) + 0.15) * 100) / 100)
    return `(${wrapped[1].trim()}:${next})`
  }
  return `(${trimmed}:1.15)`
}

/** 从 sidecar 里找覆盖该从句的热力图 token（用于注意力峰值与 IoU 竞争检测）。 */
function tokenForClause(sidecar, clause) {
  if (!Array.isArray(sidecar?.tokens)) return null
  return sidecar.tokens.find((t) => t && t.from <= clause.to && t.to >= clause.from) ?? null
}

/** 把注意力峰值/因果分统一成 0..1；缺值时返回 null。 */
function numericScore(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.min(1, Math.max(0, n))
}

/**
 * 白盒因果贡献。
 *
 * 优先用 Δε 的 `causalScore`（有真实单步差分时），否则退回注意力热力图的相对峰值。
 */
function causalOf(clause, { causalByIndex, sidecar, index }) {
  const direct = causalByIndex?.get(index)
  if (direct && Number.isFinite(Number(direct.causalScore))) {
    return { score: numericScore(direct.causalScore), source: 'delta', map: direct.map_b64 || '' }
  }
  const token = tokenForClause(sidecar, clause)
  if (token) {
    if (sidecar?.method === 'causal_delta' && Number.isFinite(Number(token.causalScore))) {
      return { score: numericScore(token.causalScore), source: 'delta', map: token.map || '' }
    }
    if (Number.isFinite(Number(token.peak))) {
      return {
        score: numericScore(token.peak),
        source: sidecar?.method === 'causal_delta' ? 'delta' : 'attention',
        map: token.map || '',
      }
    }
  }
  return { score: null, source: 'none', map: '' }
}

/**
 * 白盒根因诊断：
 *  - 优先检查热力图空间重叠（IoU > 0.5）：若存在注意力竞争/串色，绝不建议提权；
 *  - 否则结合 CLIP 分块位置与模型词表亲和度区分位置衰减、弱响应词与权重不足。
 */
export function diagnose({ clause, prompt, family = '', causal, visualStatus, affinity, sidecar, clipBoundaries }) {
  if (visualStatus === 'unknown' || causal.score === null) {
    return { cause: CAUSES.unknown, detail: '' }
  }
  const competition = causal.score >= 0.15 ? findCompetition(clause, sidecar) : null
  const key = normalizeTagKey(clause.text)
  const weakSet = new Set(
    affinity && Array.isArray(affinity.weak) ? affinity.weak.map((v) => normalizeTagKey(v)).filter(Boolean) : [],
  )
  const firstBoundary = Array.isArray(clipBoundaries) && clipBoundaries.length > 0 ? clipBoundaries[0] : null
  const inLateChunk = firstBoundary !== null && clause.from >= firstBoundary
  const causalScore = causal.score
  const metricLabel = causal.source === 'delta' ? '因果差分' : '注意力峰值'

  if (PROBLEM_STATUSES.has(visualStatus)) {
    const scopeHint =
      causal.source === 'delta'
        ? '白盒边际因果差分偏低（若画面已画出，通常表示该词与上下文其他词语义重叠）'
        : `白盒${metricLabel}偏低`
    if (competition) {
      return {
        cause: CAUSES.attentionCompetition,
        detail: `${scopeHint}（${fmt(causalScore)}），且与「${competition.text}」的热力区域高度重叠（IoU ${competition.iou.toFixed(2)}），存在注意力竞争/串色。提权只会加剧竞争，建议拆分描写或局部重绘。`,
      }
    }

    if (inLateChunk) {
      const moved = moveClauseToFront(prompt, clause)
      return {
        cause: CAUSES.positionDecay,
        detail: `${scopeHint}（${fmt(causalScore)}），且该从句位于 CLIP 第 2/3 块，存在位置衰减；建议移至句首。`,
        fix:
          moved !== prompt
            ? { label: '移至句首', replaceFrom: 0, replaceTo: String(prompt ?? '').length, replacement: moved }
            : undefined,
      }
    }

    if (weakSet.has(key)) {
      return {
        cause: CAUSES.weakTag,
        detail: `${scopeHint}（${fmt(causalScore)}），且「${clause.text}」在当前模型词表雷达中为弱响应词，建议替换为同类强响应词。`,
      }
    }

    if (!supportsParenWeight(family)) {
      const moved = moveClauseToFront(prompt, clause)
      return {
        cause: CAUSES.underweighted,
        detail: `${scopeHint}（${fmt(causalScore)}）；当前模型家族不支持括号权重语法，若该元素确实缺失，建议前置描写或补充更具体的视觉细节。`,
        fix:
          moved !== prompt
            ? { label: '移至句首', replaceFrom: 0, replaceTo: String(prompt ?? '').length, replacement: moved }
            : undefined,
      }
    }

    const boosted = boostClauseWeight(clause.text)
    return {
      cause: CAUSES.underweighted,
      detail: `${scopeHint}（${fmt(causalScore)}）；若该元素确实缺失，可轻微提权或前置描写。`,
      fix:
        boosted !== clause.text
          ? { label: '提权 +0.15', replaceFrom: clause.from, replaceTo: clause.to, replacement: boosted }
          : undefined,
    }
  }

  return { cause: CAUSES.verifiedHit, detail: '' }
}

function fmt(value) {
  return value === null ? 'n/a' : value.toFixed(2)
}

/** 在 sidecar 里找与该从句热力图 IoU > 0.5 的其它有效从句（过滤近似全零底噪）。 */
function findCompetition(clause, sidecar) {
  const mine = tokenForClause(sidecar, clause)
  if (!mine?.map || !Array.isArray(sidecar?.tokens)) return null
  const bufA = Buffer.from(mine.map, 'base64')
  if (bufA.length === 0) return null
  for (const other of sidecar.tokens) {
    if (!other || other === mine || !other.map) continue
    if (Number.isFinite(Number(other.peak)) && Number(other.peak) < 0.15) continue
    const iou = computeHeatmapIoU(bufA, Buffer.from(other.map, 'base64'))
    if (iou > 0.5) return { text: other.text, iou }
  }
  return null
}

/**
 * 常见画质/元标签起手词识别：本机预算有限时把测试名额留给真正有画面的主体/动作词。
 */
const BOILERPLATE_CLAUSE_RE =
  /^(?:score_[0-9_a-z]+|masterpiece|best quality|high quality|ultra[- ]?detailed|extremely detailed|absurdres|highres|8k|4k|uhd|hdr|photorealistic|hyperrealistic|sfw|nsfw|(?:raw|candid|cinematic|realistic|nsfw|sfw)(?:\s+(?:nsfw|sfw|raw|photo|photography|image|shot))+)$/i

function prioritizeClausesForBudget(clauses, limit) {
  const indexed = clauses.map((clause, index) => ({ ...clause, index }))
  const content = []
  const boilerplate = []
  for (const item of indexed) {
    if (BOILERPLATE_CLAUSE_RE.test(String(item.text ?? '').trim())) {
      boilerplate.push(item)
    } else {
      content.push(item)
    }
  }
  return [...content, ...boilerplate].slice(0, limit)
}

/**
 * 多从句下 `Δε` 原始比值会被分母（整句总引导向量）摊薄：
 * 当 >= 3 条从句均有分且最高分 < 0.65 时，用有界相对标尺映射回 [0, 1]，
 * 避免全员被静态 0.45/0.72 阈值打成 miss；极弱底噪（< 0.22 基准）仍保持低分。
 */
function deltaScaleOf(rawEntries, sidecar) {
  const deltaScores = rawEntries
    .filter((entry) => entry.score !== null && (entry.source === 'delta' || sidecar?.method === 'causal_delta'))
    .map((entry) => entry.score)
  if (deltaScores.length < 3) return 1
  const maxScore = Math.max(...deltaScores)
  if (!(maxScore > 1e-6) || maxScore >= 0.65) return 1
  return Math.min(3.5, 0.85 / Math.max(0.22, maxScore))
}

/** 把白盒注意力峰值 / 因果分映射成视觉状态。 */
function statusFromScore(score) {
  if (score >= 0.72) return 'hit'
  if (score >= CLAUSE_MISS_THRESHOLD) return 'partial'
  return 'miss'
}

/**
 * 成图后白盒归因复盘主入口。
 *
 * @param {{
 *   imagePath: string,
 *   prompt?: string,
 *   family?: string,
 *   presetId?: string,
 *   modelsDir?: string,
 *   causalScorer?: (input: { imagePath: string, clauses: Array, allClauses: Array, signal?: AbortSignal }) => Promise<Array<{ index: number, causalScore: number, map_b64?: string }> | null>,
 *   signal?: AbortSignal,
 * }} input
 */
export async function evaluatePostGeneration({
  imagePath,
  prompt = '',
  family = '',
  presetId = '',
  modelsDir,
  causalScorer = null,
  signal = null,
  force = false,
} = {}) {
  if (signal?.aborted) {
    return { mode: 'unconfigured', guidance: true, clauses: [], annotations: [], sidecar: null }
  }
  const text = String(prompt ?? '')
  const clauses = splitPromptClauses(text, MAX_PROMPT_CLAUSES)
  const sidecar = imagePath ? await readAttributionSidecar(imagePath) : null
  const clip = clipBudgetFor({ text, family })
  const clipBoundaries = clip.enabled && Array.isArray(clip.budget?.boundaries) ? clip.budget.boundaries : []
  const affinity = presetId ? readAffinity(presetId, { modelsDir }) : null

  if (clauses.length === 0) {
    return { mode: 'unconfigured', guidance: true, clauses: [], annotations: [], sidecar: null }
  }

  const hasCachedCausalSidecar =
    !force &&
    sidecar?.method === 'causal_delta' &&
    sidecar.prompt === text &&
    Array.isArray(sidecar.tokens) &&
    sidecar.tokens.length > 0

  let causalByIndex = null
  if (!hasCachedCausalSidecar && typeof causalScorer === 'function' && imagePath) {
    // 因果差分单次上限为 MAX_ABLATED_CLAUSES（8 段），优先挑出实义从句而非纯画质起手词。
    const indexed = prioritizeClausesForBudget(clauses, MAX_ABLATED_CLAUSES)
    const list = await causalScorer({ imagePath, clauses: indexed, allClauses: clauses, signal }).catch(() => null)
    if (signal?.aborted) {
      return { mode: 'unconfigured', guidance: true, clauses: [], annotations: [], sidecar: null }
    }
    if (Array.isArray(list)) {
      causalByIndex = new Map(
        list
          .filter((item) => item && Number.isFinite(Number(item.index)))
          .map((item) => [Number(item.index), item]),
      )
    }
  }

  const hasWhitebox = Boolean(sidecar) || Boolean(causalByIndex)
  if (!hasWhitebox) {
    let reason = ''
    if (imagePath && !getActiveLocalGpuEndpoint()) {
      const latents = await findSdCppProbeLatents(imagePath).catch(() => [])
      if (latents.length > 0) reason = 'local_gpu_offline'
    }
    return {
      mode: 'unconfigured',
      ...(reason ? { reason } : {}),
      guidance: true,
      clauses: [],
      annotations: [],
      sidecar: null,
    }
  }

  const rawCausal = clauses.map((clause, index) => causalOf(clause, { causalByIndex, sidecar, index }))
  const deltaScale = deltaScaleOf(rawCausal, sidecar)

  const enriched = clauses.map((clause, index) => {
    const raw = rawCausal[index]
    const rawScore = raw.score
    const isDelta = raw.source === 'delta' || sidecar?.method === 'causal_delta'
    const score =
      rawScore === null
        ? null
        : isDelta && deltaScale !== 1
          ? Math.min(1, Math.round(rawScore * deltaScale * 10000) / 10000)
          : rawScore
    const causal = { ...raw, score }
    const visualStatus = score === null ? 'unknown' : statusFromScore(score)
    const diag = diagnose({
      clause,
      prompt: text,
      family,
      causal,
      visualStatus,
      affinity,
      sidecar,
      clipBoundaries,
    })
    return {
      ...clause,
      visualStatus,
      score,
      ...(rawScore !== null ? { causalScore: rawScore, causalSource: raw.source } : {}),
      ...(raw.map ? { map: raw.map } : {}),
      cause: diag.cause,
      ...(diag.detail ? { detail: diag.detail } : {}),
      ...(diag.fix ? { fix: diag.fix } : {}),
    }
  })

  const annotations = normalizePromptAnnotations(
    enriched
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => PROBLEM_STATUSES.has(item.visualStatus))
      .map(({ item, idx }) => ({
        id: `post:${item.cause}:${item.from}-${item.to}:${idx}`,
        from: item.from,
        to: item.to,
        kind: 'clause_miss',
        source: 'post_attn',
        title: item.text,
        detail: item.detail,
        score: item.score,
        ...(item.fix ? { fix: item.fix } : {}),
      })),
    text.length,
  )

  let resolvedSidecar = sidecar
  if (!resolvedSidecar) {
    resolvedSidecar = buildCausalSidecar(enriched, text)
    if (resolvedSidecar && imagePath) {
      await writeAttributionSidecar(imagePath, resolvedSidecar).catch(() => {})
    }
  }

  return {
    mode: 'whitebox_only',
    guidance: false,
    clauses: enriched,
    annotations,
    sidecar: resolvedSidecar ?? null,
  }
}
