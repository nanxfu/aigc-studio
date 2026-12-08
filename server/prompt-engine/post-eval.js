/**
 * M3 成图后双轨复盘与白盒/黑盒交叉根因诊断（宿主侧）：
 *
 *  - 轨道 A（白盒）：读取 Diffusers Worker 落盘的 `<stem>.attr.json.gz`（64×64 uint8 热力图）；
 *  - 轨道 B（黑盒）：去外部商业 VLM 依赖，仅保留本地无审查 `localScorer`（FG-CLIP）与白盒
 *    `whitebox_only` 两条路径，未就绪时返回轻量引导，绝不阻塞生图；
 *  - 交叉归因：将命中率 < 0.45 的漏画从句结合热力图峰值、CLIP 75-Token 分块与 L3 弱词判定根因，
 *    并转为通道 1 `PromptAnnotation`（`kind: 'clause_miss'`）直接回流 `<PromptEditor />`。
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'

import { normalizePromptAnnotations } from '../../shared/prompt-protocol.js'
import { normalizeTagKey } from '../../shared/tag-lexicon.js'
import { readAffinity } from './affinity.js'
import { clipBudgetFor } from './lexicon.js'

export const CLAUSE_MISS_THRESHOLD = 0.45

/** 根据成品图路径推导同目录 `<stem>.attr.json.gz` sidecar 路径。 */
export function sidecarPathFor(imageAbsolutePath) {
  const dir = dirname(imageAbsolutePath)
  const ext = extname(imageAbsolutePath)
  const stem = basename(imageAbsolutePath, ext)
  return join(dir, `${stem}.attr.json.gz`)
}

/** 读取并解压白盒/黑盒热力图 sidecar；不存在或损坏时返回 null。 */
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

/** 将提示词拆分为 1~8 条原子从句，并保留精确 UTF-16 起止偏移。 */
export function splitPromptClauses(prompt, maxClauses = 8) {
  const text = String(prompt ?? '')
  if (!text.trim()) return []
  const clauses = []
  let start = 0
  for (let i = 0; i <= text.length; i += 1) {
    const ch = i < text.length ? text[i] : ','
    if (ch !== ',' && ch !== '\n' && ch !== '，' && ch !== '.' && ch !== ';') continue
    const raw = text.slice(start, i)
    const lead = raw.length - raw.trimStart().length
    const trail = raw.length - raw.trimEnd().length
    const from = start + lead
    const to = Math.max(from, i - trail)
    start = i + 1
    if (to <= from) continue
    clauses.push({ text: text.slice(from, to), from, to })
    if (clauses.length >= maxClauses) break
  }
  return clauses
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

/** 把漏画从句移到句首（CLIP Chunk 1）的确定性补丁。 */
function moveClauseToFront(prompt, clause) {
  const value = String(prompt ?? '')
  const before = value.slice(0, clause.from).replace(/[\s,，]+$/, '')
  const after = value.slice(clause.to).replace(/^[\s,，]+/, '')
  const rest = [before, after].filter(Boolean).join(', ')
  return rest ? `${clause.text}, ${rest}` : clause.text
}

/** 给漏画从句快速提权 +0.15 的确定性补丁。 */
function boostClauseWeight(clauseText) {
  const trimmed = String(clauseText ?? '').trim()
  const wrapped = /^\(([^()]+?)\s*:\s*(-?\d+(?:\.\d+)?)\)$/.exec(trimmed)
  if (wrapped) {
    const next = Math.min(1.6, Math.round((Number(wrapped[2]) + 0.15) * 100) / 100)
    return `(${wrapped[1].trim()}:${next})`
  }
  return `(${trimmed}:1.15)`
}

/**
 * 白盒 + 黑盒交叉根因诊断（对应规划 §3.3 四类根因矩阵）。
 */
export function diagnoseClauseRootCause(
  clause,
  { prompt, sidecar = null, clipBoundaries = [], affinity = null } = {},
) {
  const tokenMap = Array.isArray(sidecar?.tokens)
    ? sidecar.tokens.find((t) => t && t.from <= clause.to && t.to >= clause.from)
    : null
  const peak = tokenMap && Number.isFinite(Number(tokenMap.peak)) ? Number(tokenMap.peak) : null
  const firstBoundary = Array.isArray(clipBoundaries) && clipBoundaries.length > 0 ? clipBoundaries[0] : null
  const inLateChunk = firstBoundary !== null && clause.from >= firstBoundary
  const key = normalizeTagKey(clause.text)
  const weakSet = new Set(
    affinity && Array.isArray(affinity.weak)
      ? affinity.weak.map((v) => normalizeTagKey(v)).filter(Boolean)
      : [],
  )

  if (peak !== null && peak < 0.25 && inLateChunk) {
    const moved = moveClauseToFront(prompt, clause)
    return {
      cause: 'position_decay',
      detail: '热力图峰值极低且位于 CLIP 第 2/3 块，存在位置衰减；建议移至句首。',
      fix:
        moved !== prompt
          ? { label: '移至句首', replaceFrom: 0, replaceTo: String(prompt ?? '').length, replacement: moved }
          : undefined,
    }
  }

  if (peak !== null && peak < 0.25 && weakSet.has(key)) {
    return {
      cause: 'weak_tag',
      detail: `热力图响应极低，且「${clause.text}」在当前模型词表雷达中为弱响应词，建议替换为同类强响应词。`,
    }
  }

  if (peak !== null && peak >= 0.5 && tokenMap?.map && Array.isArray(sidecar?.tokens)) {
    const bufA = Buffer.from(tokenMap.map, 'base64')
    for (const other of sidecar.tokens) {
      if (!other || other === tokenMap || !other.map) continue
      const bufB = Buffer.from(other.map, 'base64')
      const iou = computeHeatmapIoU(bufA, bufB)
      if (iou > 0.5) {
        return {
          cause: 'attention_competition',
          detail: `与「${other.text}」热力区域高度重叠（IoU ${iou.toFixed(2)}），存在注意力竞争或属性串色；建议拆分描写或局部重绘。`,
        }
      }
    }
  }

  const boosted = boostClauseWeight(clause.text)
  return {
    cause: 'clause_miss',
    detail: '成图复盘显示该从句未充分体现，可尝试轻微提权或前置描写。',
    fix:
      boosted !== clause.text
        ? {
            label: '提权 +0.15',
            replaceFrom: clause.from,
            replaceTo: clause.to,
            replacement: boosted,
          }
        : undefined,
  }
}

/**
 * 成图后生效度复盘主入口。
 */
export async function evaluatePostGeneration({
  imagePath,
  prompt = '',
  family = '',
  presetId = '',
  modelsDir,
  localScorer = null,
} = {}) {
  const text = String(prompt ?? '')
  const clauses = splitPromptClauses(text, 8)
  const sidecar = imagePath ? await readAttributionSidecar(imagePath) : null
  const clip = clipBudgetFor({ text, family })
  const clipBoundaries = clip.enabled && Array.isArray(clip.budget?.boundaries) ? clip.budget.boundaries : []
  const affinity = presetId ? readAffinity(presetId, { modelsDir }) : null

  let mode = 'unconfigured'
  let scoredClauses = []

  // 黑盒分是「是否漏画」的主判据；白盒 sidecar 用于根因交叉（§3.3）。
  // FG-CLIP 未下载时打分器会立即返回 null（不加载 1.5 GB 权重），
  // 此时才回退到纯白盒复盘。
  if (typeof localScorer === 'function' && clauses.length > 0) {
    // 本地打分器可能因模型未下载 / 图片解码失败返回 null；此时必须回退到白盒，
    // 不能把“不可用”当成 0.5 分，否则会把真实漏画全部盖掉。
    const scores = await localScorer({ imagePath, prompt: text, clauses }).catch(() => null)
    if (Array.isArray(scores) && scores.length === clauses.length) {
      mode = 'local_scorer'
      scoredClauses = clauses.map((c, idx) => ({
        ...c,
        score: Math.min(1, Math.max(0, Number(scores[idx]))),
      }))
    }
  }

  if (mode === 'unconfigured' && sidecar && Array.isArray(sidecar.tokens) && clauses.length > 0) {
    mode = 'whitebox_only'
    scoredClauses = clauses.map((c) => {
      const hit = sidecar.tokens.find((t) => t && t.from <= c.to && t.to >= c.from)
      const score = hit && Number.isFinite(Number(hit.peak)) ? Math.min(1, Math.max(0, Number(hit.peak))) : 0.5
      return { ...c, score }
    })
  }

  if (mode === 'unconfigured') {
    return {
      mode: 'unconfigured',
      guidance: true,
      clauses: [],
      annotations: [],
      sidecar: null,
    }
  }

  const enriched = scoredClauses.map((clause) => {
    const missed = clause.score < CLAUSE_MISS_THRESHOLD
    const diag = missed
      ? diagnoseClauseRootCause(clause, { prompt: text, sidecar, clipBoundaries, affinity })
      : null
    return {
      ...clause,
      status: clause.score >= 0.72 ? 'hit' : clause.score >= CLAUSE_MISS_THRESHOLD ? 'weak' : 'miss',
      ...(diag ? { cause: diag.cause, detail: diag.detail, fix: diag.fix } : {}),
    }
  })

  const source = mode === 'whitebox_only' ? 'post_attn' : 'post_vqa'
  const annotations = normalizePromptAnnotations(
    enriched
      .filter((item) => item.status === 'miss')
      .map((item, idx) => ({
        id: `post:${item.cause || 'miss'}:${item.from}-${item.to}:${idx}`,
        from: item.from,
        to: item.to,
        kind: 'clause_miss',
        source,
        title: item.text,
        detail: item.detail,
        score: item.score,
        ...(item.fix ? { fix: item.fix } : {}),
      })),
    text.length,
  )

  return {
    mode,
    guidance: false,
    clauses: enriched,
    annotations,
    sidecar,
  }
}
