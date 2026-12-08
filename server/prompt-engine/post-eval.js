/**
 * 成图后生效度复盘与白盒/黑盒交叉根因诊断（M5，宿主侧）。
 *
 * 两条正交证据：
 *  - 白盒因果贡献 `S_causal`：模型有没有「为这条从句用力」（Diffusers Δε / sd.cpp 探针 / 热力图峰值）；
 *  - 黑盒视觉验真：画面到底「画对没」（端侧无审查 VLM，唯一黑盒主判官）。
 *
 * 2×2 交叉是这套复盘的核心价值：只有把两者都拿到，才能区分「模型根本没理这句话」
 * 与「模型很努力但画崩了」——这两种情况的修复动作完全相反（前者提权/前置，后者绝不能提权）。
 *
 * 降级策略：没有白盒数据（云端 API 成图、旧图）时以 `vlm_only` 运行，只出视觉状态与 BBox；
 * 没有 VLM 时退回 `whitebox_only`，只出注意力峰值与位置/弱词推断。两条都没有则返回引导。
 *
 * @module server/prompt-engine/post-eval
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'

import { normalizePromptAnnotations } from '../../shared/prompt-protocol.js'
import { normalizeTagKey } from '../../shared/tag-lexicon.js'
import { readAffinity } from './affinity.js'
import { MAX_PROMPT_CLAUSES, splitPromptClauses } from './clauses.js'
import { clipBudgetFor } from './lexicon.js'

export { splitPromptClauses }

/** 旧口径阈值：仅用于 `whitebox_only` 降级路径把注意力峰值映射成状态。 */
export const CLAUSE_MISS_THRESHOLD = 0.45

/** 2×2 矩阵的根因类型（对应规划 §2 的表）。 */
export const CAUSES = Object.freeze({
  verifiedHit: 'verified_hit',
  positionDecay: 'position_decay',
  weakTag: 'weak_tag',
  underweighted: 'underweighted',
  attentionCompetition: 'attention_competition',
  generationCollapse: 'generation_collapse',
  priorImplied: 'prior_implied',
})

/** 白盒因果贡献的分档阈值：高于 high 视为「模型确实在响应这条从句」。 */
const CAUSAL_HIGH = 0.35
const CAUSAL_LOW = 0.12

/** 视觉状态里需要向用户报问题的三种。 */
const PROBLEM_STATUSES = new Set(['partial', 'miss', 'distorted'])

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

/** 从 sidecar 里找覆盖该从句的热力图 token（用于因果代理与 IoU 竞争检测）。 */
function tokenForClause(sidecar, clause) {
  if (!Array.isArray(sidecar?.tokens)) return null
  return sidecar.tokens.find((t) => t && t.from <= clause.to && t.to >= clause.from) ?? null
}

/** 把注意力峰值/因果分统一成 0..1；缺值时返回 null（而不是 0.5，避免伪造中间值）。 */
function numericScore(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.min(1, Math.max(0, n))
}

/**
 * 白盒因果贡献。
 *
 * 优先用 Δε 的 `causalScore`（有真实单步差分时），否则退回注意力热力图的相对峰值。
 * 两者的量纲不同，所以返回值带上来源，前端提示语可以据此说明「依据来自注意力峰值还是因果差分」。
 */
function causalOf(clause, { causalByIndex, sidecar, index }) {
  const direct = causalByIndex?.get(index)
  if (direct && Number.isFinite(Number(direct.causalScore))) {
    return { score: numericScore(direct.causalScore), source: 'delta', map: direct.map_b64 || '' }
  }
  const token = tokenForClause(sidecar, clause)
  if (token && Number.isFinite(Number(token.peak))) {
    return { score: numericScore(token.peak), source: 'attention', map: token.map || '' }
  }
  return { score: null, source: 'none', map: '' }
}

/** 把 VLM 客观视觉依据拼到诊断文案前，避免编辑器悬停时丢失实际观察结果。 */
function withEvidence(evidence, detail) {
  const obs = typeof evidence === 'string' ? evidence.trim() : ''
  if (!obs) return detail
  return detail ? `视觉依据：${obs}。${detail}` : `视觉依据：${obs}`
}

/**
 * 2×2 交叉诊断。
 *
 * 关键决策：
 *  - **无白盒数据（`causalScore === null`）绝不伪造「模型没分配注意力」**，直接以 VLM 视觉证据为主；
 *    若 VLM 已判为 `distorted`（画崩），即便没有白盒也不给提权建议；
 *  - **高因果 + 低验真时绝不给提权建议**，避免把同区域注意力挤得更死。
 */
export function diagnose({ clause, prompt, causal, visualStatus, evidence = '', affinity, sidecar, clipBoundaries }) {
  if (visualStatus === 'non_visual') {
    return { cause: CAUSES.verifiedHit, detail: '' }
  }

  const key = normalizeTagKey(clause.text)
  const weakSet = new Set(
    affinity && Array.isArray(affinity.weak) ? affinity.weak.map((v) => normalizeTagKey(v)).filter(Boolean) : [],
  )
  const firstBoundary = Array.isArray(clipBoundaries) && clipBoundaries.length > 0 ? clipBoundaries[0] : null
  const inLateChunk = firstBoundary !== null && clause.from >= firstBoundary
  const causalScore = causal.score

  // ---- 低验真：画面没画对 ----
  if (PROBLEM_STATUSES.has(visualStatus)) {
    // 路径 A：无白盒数据（`vlm_only`），诚实基于 VLM 视觉证据与静态先验（CLIP 分块 / 词表亲和度）诊断。
    if (causalScore === null) {
      if (visualStatus === 'distorted') {
        return {
          cause: CAUSES.generationCollapse,
          detail: withEvidence(
            evidence,
            '画面呈现存在畸变或融合错误，属于生成崩坏。不建议提权；可换姿势 / 构图参考，或对局部区域重绘。',
          ),
        }
      }
      if (inLateChunk) {
        const moved = moveClauseToFront(prompt, clause)
        return {
          cause: CAUSES.positionDecay,
          detail: withEvidence(evidence, '该从句位于 CLIP 第 2/3 块，可能存在位置衰减；建议移至句首。'),
          fix:
            moved !== prompt
              ? { label: '移至句首', replaceFrom: 0, replaceTo: String(prompt ?? '').length, replacement: moved }
              : undefined,
        }
      }
      if (weakSet.has(key)) {
        return {
          cause: CAUSES.weakTag,
          detail: withEvidence(evidence, `「${clause.text}」在当前模型词表雷达中为弱响应词，建议替换为同类强响应词。`),
        }
      }
      const boosted = boostClauseWeight(clause.text)
      return {
        cause: CAUSES.underweighted,
        detail: withEvidence(evidence, '画面未充分体现该从句；可尝试前置描写或小幅提权。'),
        fix:
          boosted !== clause.text
            ? { label: '提权 +0.15', replaceFrom: clause.from, replaceTo: clause.to, replacement: boosted }
            : undefined,
      }
    }

    // 路径 B：有白盒因果数据，严格按 2×2 矩阵区分「没用力」与「用力了但崩」。
    const high = causalScore >= CAUSAL_HIGH
    const low = causalScore <= CAUSAL_LOW

    if (high) {
      const competition = findCompetition(clause, sidecar)
      if (competition) {
        return {
          cause: CAUSES.attentionCompetition,
          detail: withEvidence(
            evidence,
            `模型在这条从句上投入了注意力（因果占比 ${fmt(causalScore)}），但与「${competition.text}」的热力区域高度重叠（IoU ${competition.iou.toFixed(2)}），属性发生串色。提权只会加剧竞争，建议拆分描写或局部重绘。`,
          ),
        }
      }
      return {
        cause: CAUSES.generationCollapse,
        detail: withEvidence(
          evidence,
          `模型确实响应了这条从句（因果占比 ${fmt(causalScore)}），但画面没有正确呈现，属于生成阶段崩坏。不建议提权；可换姿势 / 构图参考，或对局部区域重绘。`,
        ),
      }
    }

    if (low && inLateChunk) {
      const moved = moveClauseToFront(prompt, clause)
      return {
        cause: CAUSES.positionDecay,
        detail: withEvidence(evidence, '热力与因果响应都很低，且该从句位于 CLIP 第 2/3 块，存在位置衰减；建议移至句首。'),
        fix:
          moved !== prompt
            ? { label: '移至句首', replaceFrom: 0, replaceTo: String(prompt ?? '').length, replacement: moved }
            : undefined,
      }
    }

    if (low && weakSet.has(key)) {
      return {
        cause: CAUSES.weakTag,
        detail: withEvidence(evidence, `响应极低，且「${clause.text}」在当前模型词表雷达中为弱响应词，建议替换为同类强响应词。`),
      }
    }

    if (low) {
      const boosted = boostClauseWeight(clause.text)
      return {
        cause: CAUSES.underweighted,
        detail: withEvidence(evidence, '模型几乎没有为这条从句分配注意力，属于权重不足；可轻微提权或前置描写。'),
        fix:
          boosted !== clause.text
            ? { label: '提权 +0.15', replaceFrom: clause.from, replaceTo: clause.to, replacement: boosted }
            : undefined,
      }
    }

    // 中间地带（0.12 < 因果 < 0.35）：证据不足，只报事实，不给确定动作。
    return {
      cause: CAUSES.underweighted,
      detail: withEvidence(
        evidence,
        `画面未充分体现，白盒因果贡献居中（${fmt(causalScore)}），证据不足以判定是权重不足还是生成崩坏；可先小幅提权再复测。`,
      ),
    }
  }

  // ---- 高验真：画面画对了，但模型没怎么用力 → 靠先验顺带画出，属于冗余描写 ----
  if (causalScore !== null && causalScore <= CAUSAL_LOW) {
    return {
      cause: CAUSES.priorImplied,
      detail: withEvidence(
        evidence,
        `画面已正确呈现，但模型几乎没为这条从句分配注意力（因果占比 ${fmt(causalScore)}），说明它由上下文先验顺带画出；可精简以释放 token 预算。`,
      ),
    }
  }

  return { cause: CAUSES.verifiedHit, detail: '' }
}

function fmt(value) {
  return value === null ? 'n/a' : value.toFixed(2)
}

/** 在 sidecar 里找与该从句热力图 IoU > 0.5 的其它从句。 */
function findCompetition(clause, sidecar) {
  const mine = tokenForClause(sidecar, clause)
  if (!mine?.map || !Array.isArray(sidecar?.tokens)) return null
  const bufA = Buffer.from(mine.map, 'base64')
  if (bufA.length === 0) return null
  for (const other of sidecar.tokens) {
    if (!other || other === mine || !other.map) continue
    const iou = computeHeatmapIoU(bufA, Buffer.from(other.map, 'base64'))
    if (iou > 0.5) return { text: other.text, iou }
  }
  return null
}

/** 把白盒注意力峰值映射成视觉状态（仅 `whitebox_only` 降级路径使用）。 */
function statusFromScore(score) {
  if (score >= 0.72) return 'hit'
  if (score >= CLAUSE_MISS_THRESHOLD) return 'partial'
  return 'miss'
}

/**
 * 成图后生效度复盘主入口。
 *
 * @param {{
 *   imagePath: string,
 *   prompt?: string,
 *   family?: string,
 *   presetId?: string,
 *   modelsDir?: string,
 *   vlmScorer?: (input: { imagePath: string, prompt: string }) => Promise<{ clauses: Array } | null>,
 *   causalScorer?: (input: { imagePath: string, clauses: Array }) => Promise<Array<{ index: number, causalScore: number, map_b64?: string }> | null>,
 * }} input
 */
export async function evaluatePostGeneration({
  imagePath,
  prompt = '',
  family = '',
  presetId = '',
  modelsDir,
  vlmScorer = null,
  causalScorer = null,
} = {}) {
  const text = String(prompt ?? '')
  const clauses = splitPromptClauses(text, MAX_PROMPT_CLAUSES)
  const sidecar = imagePath ? await readAttributionSidecar(imagePath) : null
  const clip = clipBudgetFor({ text, family })
  const clipBoundaries = clip.enabled && Array.isArray(clip.budget?.boundaries) ? clip.budget.boundaries : []
  const affinity = presetId ? readAffinity(presetId, { modelsDir }) : null

  if (clauses.length === 0) {
    return { mode: 'unconfigured', guidance: true, clauses: [], annotations: [], sidecar: null }
  }

  // 黑盒验真是主判据；失败（模型未下载 / 图片过大 / JSON 解析失败）必须整体降级，
  // 绝不能把「不可用」当成「全部漏画」。
  let vlm = null
  if (typeof vlmScorer === 'function') {
    vlm = await vlmScorer({ imagePath, prompt: text }).catch(() => null)
  }
  const vlmClauses = Array.isArray(vlm?.clauses) && vlm.clauses.length === clauses.length ? vlm.clauses : null

  // 白盒因果：Δε 优先，没有则用注意力峰值兜底。
  // VLM 已产出结果时只对疑点从句（miss/partial/distorted 且非元词）跑按需因果差分，避免浪费前向步。
  let causalByIndex = null
  if (typeof causalScorer === 'function' && imagePath) {
    const suspectClauses = vlmClauses
      ? clauses
          .map((clause, index) => ({ ...clause, index }))
          .filter((_, index) => {
            const item = vlmClauses[index]
            return item && !item.meta && PROBLEM_STATUSES.has(item.visualStatus)
          })
      : clauses.map((clause, index) => ({ ...clause, index }))
    if (suspectClauses.length > 0) {
      const list = await causalScorer({ imagePath, clauses: suspectClauses, allClauses: clauses }).catch(() => null)
      if (Array.isArray(list)) {
        causalByIndex = new Map(
          list
            .filter((item) => item && Number.isFinite(Number(item.index)))
            .map((item) => [Number(item.index), item]),
        )
      }
    }
  }

  const hasWhitebox = Boolean(sidecar) || Boolean(causalByIndex)
  let mode = 'unconfigured'
  if (vlmClauses && hasWhitebox) mode = 'hybrid_causal'
  else if (vlmClauses) mode = 'vlm_only'
  else if (hasWhitebox) mode = 'whitebox_only'

  if (mode === 'unconfigured') {
    return { mode, guidance: true, clauses: [], annotations: [], sidecar: null }
  }

  const enriched = clauses.map((clause, index) => {
    const fromVlm = vlmClauses?.[index] ?? null
    const causal = causalOf(clause, { causalByIndex, sidecar, index })
    const visualStatus = fromVlm?.visualStatus ?? statusFromScore(causal.score ?? 0.5)
    const diag = diagnose({
      clause,
      prompt: text,
      causal,
      visualStatus,
      evidence: fromVlm?.evidence ?? '',
      affinity,
      sidecar,
      clipBoundaries,
    })
    return {
      ...clause,
      visualStatus,
      score: fromVlm?.score ?? causal.score ?? 0.5,
      ...(fromVlm?.confidence !== undefined ? { confidence: fromVlm.confidence } : {}),
      ...(fromVlm?.evidence ? { evidence: fromVlm.evidence } : {}),
      ...(fromVlm?.bbox ? { bbox: fromVlm.bbox } : {}),
      ...(fromVlm?.meta || clause.meta ? { meta: true } : {}),
      ...(causal.score !== null ? { causalScore: causal.score, causalSource: causal.source } : {}),
      ...(causal.map ? { map: causal.map } : {}),
      cause: diag.cause,
      ...(diag.detail ? { detail: diag.detail } : {}),
      ...(diag.fix ? { fix: diag.fix } : {}),
    }
  })

  const source = vlmClauses ? 'post_vqa' : 'post_attn'
  // 元词不报漏画：它们描述画质风格，本就不该被 VLM 逐条核查。
  const annotations = normalizePromptAnnotations(
    enriched
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => !item.meta && PROBLEM_STATUSES.has(item.visualStatus))
      .map(({ item, idx }) => ({
        id: `post:${item.cause}:${item.from}-${item.to}:${idx}`,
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
    ...(sidecar ? { sidecar } : { sidecar: null }),
  }
}
