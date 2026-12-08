/**
 * 端侧 / 助手 VLM 单次批量核查（M5.1 黑盒主判官）。
 *
 * 设计要点：
 *  - **一次前向核对全部从句**：把整张原图（不裁切）与编号从句列表一次性送入 VLM；
 *  - **把分类权交回给 VLM**：不再用英文硬正则过滤元词或否定约束，直接通过原生状态
 *    `non_visual` 与通用语义规则让模型在任意语言下自行区分抽象元标签与可核查视觉从句；
 *  - **坐标语义统一**：BBox 沿用 Qwen3-VL 原生的 `[0, 1000]` 归一化 `[x1,y1,x2,y2]`，
 *    前端按画布比例直接绘制，不与白盒 64×64 网格混用。
 *
 * @module server/prompt-engine/vlm-eval
 */

import { readFile } from 'node:fs/promises'

import { resizeImageToPng } from '../local-gpu/mask.js'
import { MAX_PROMPT_CLAUSES, splitPromptClauses } from './clauses.js'

/** 解除旧版 8 段硬截断：24 段覆盖长提示词后半段的核心动作与细节词。 */
export const MAX_VLM_CLAUSES = MAX_PROMPT_CLAUSES

/** 本机 4B VLM 长边上限（~352 视觉 token，预填 ~3.2s，保住常见画幅短边 ≥ 512px）。 */
export const LOCAL_VLM_MAX_EDGE = 768

/** 云端 / 创作助手强 VLM 长边上限（保留文字/水印/手部细节，同时避免超大 4K 上传）。 */
export const ASSISTANT_VLM_MAX_EDGE = 1536

export const VISUAL_STATUSES = Object.freeze(['hit', 'partial', 'miss', 'distorted', 'non_visual'])

/** 状态 → 0..1 的等价分数，供通道 1 的 `score` 字段与白盒口径对齐。 */
const STATUS_SCORE = Object.freeze({
  hit: 0.9,
  partial: 0.55,
  miss: 0.12,
  distorted: 0.2,
  non_visual: 1,
})

/**
 * 组装 system prompt。
 *
 * 规则保持语言无关与词表无关：
 *  - 先写客观视觉证据再给状态，抑制小尺寸 VLM 的“老好人偏置”；
 *  - `distorted` 与 `miss` 严格分离，供 2×2 诊断矩阵区分「没用力」与「用力但画崩」；
 *  - 无法从像素本身客观验真的纯质量/平台/抽象评分元标签由模型自行标为 `non_visual`，
 *    绝不用英文硬正则一刀切误杀含 `volumetric lighting`、`bokeh` 等视觉描述的长句；
 *  - 否定式约束（任意语言，如 `no people`、`不要眼镜`）按字面语义理解：未出现即 `hit`。
 */
export function buildSystemPrompt() {
  return [
    'You are a strict visual verification engine that checks whether an image actually depicts each requested prompt clause.',
    '',
    'Rules:',
    '1. For each numbered clause, FIRST describe the objective visual evidence you can actually see in the pixels (count people, colors, objects, poses, lighting, depth of field, text). Only then assign a status.',
    '2. Status values:',
    '   - "hit": clearly depicted as described.',
    '   - "partial": present but incomplete or approximate (wrong count, wrong color, weaker pose or lighting).',
    '   - "miss": not depicted at all.',
    '   - "distorted": attempted but rendered incorrectly (bad anatomy, muddled blending, two objects merged, garbled limbs).',
    '   - "non_visual": purely abstract quality/platform/score metadata that cannot be objectively verified from pixels alone (e.g. generic praise like "masterpiece", "best quality", "8k", "score_9", site names, or file format tags). Note: visual qualities like bokeh, volumetric lighting, rim lighting, camera angle, or film grain ARE visually verifiable and must NOT be marked "non_visual". If a clause combines a metadata phrase with concrete visual content, verify the visual content.',
    '3. Never assume a clause is satisfied because it is plausible in context. Verify strictly against pixels.',
    '4. If the image shows fewer items than the requested count, mark "partial" (or "miss" when nothing matching exists).',
    '5. Negated constraints in any language (e.g. "no people", "without glasses", "不要文字") require the forbidden element to be ABSENT: if absent, mark "hit"; if present, mark "miss".',
    '6. Provide "bbox" as [x1,y1,x2,y2] in a 0-1000 normalized coordinate space tightly bounding where the clause is visible. Do NOT return the whole image [0,0,1000,1000]. Use null when absent, non_visual, or not spatially localized.',
    '7. Provide a "confidence" between 0 and 1 reflecting how sure you are.',
    '8. Output STRICT JSON only. No markdown fences, no prose outside the JSON object.',
    '9. Keep "evidence" to at most 14 words. State only what you observe in the image.',
    '',
    'Output schema:',
    '{"items":[{"id":<int>,"status":"hit|partial|miss|distorted|non_visual","confidence":<float>,"evidence":"<short factual observation>","bbox":[<int>,<int>,<int>,<int>]|null}]}',
  ].join('\n')
}

/** 组装 user prompt：编号从句清单 + 明确的输出要求。 */
export function buildUserPrompt(clauses) {
  const lines = clauses.map((clause, i) => `${i + 1}. ${clause.text}`)
  return [
    `Verify each of the ${clauses.length} numbered clauses against the image.`,
    '',
    'Clauses:',
    ...lines,
    '',
    'Return one item per clause id, in the same order, as strict JSON.',
  ].join('\n')
}

/**
 * 从模型输出里提取 JSON 值。
 *
 * 按「围栏 → 原样 → 首个平衡花括号 → 首个平衡方括号」依次降级，任一命中即返回；
 * 全都没命中才返回 null 交由上层降级 —— 绝不把解析失败的输出当成「全部 hit」。
 */
export function extractJsonValue(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  const candidates = []
  if (fenced?.[1]) candidates.push(fenced[1].trim())
  candidates.push(raw)

  for (const candidate of candidates) {
    const direct = tryParse(candidate)
    if (direct) return direct
    for (const balanced of [firstBalanced(candidate, '{', '}'), firstBalanced(candidate, '[', ']')]) {
      if (!balanced) continue
      const parsed = tryParse(balanced)
      if (parsed) return parsed
    }
  }
  return null
}

/** 兼容旧名字：只需要 JSON 对象时用它。 */
export function extractJsonObject(text) {
  const value = extractJsonValue(text)
  return value && !Array.isArray(value) ? value : null
}

function tryParse(value) {
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 扫描首个括号平衡的片段；字符串内的括号不计入深度。 */
function firstBalanced(text, open, close) {
  const start = text.indexOf(open)
  if (start < 0) return ''
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return ''
}

/** 归一化 BBox：只接受 4 个有限数字，钳到 [0,1000]，退化框或全图框返回 null。 */
export function normalizeBbox(value) {
  if (!Array.isArray(value) || value.length !== 4) return null
  const nums = value.map((n) => Number(n))
  if (nums.some((n) => !Number.isFinite(n))) return null
  const [x1, y1, x2, y2] = nums.map((n) => Math.max(0, Math.min(1000, Math.round(n))))
  if (x2 <= x1 || y2 <= y1) return null
  if (x1 <= 10 && y1 <= 10 && x2 >= 990 && y2 >= 990) return null
  return [x1, y1, x2, y2]
}

/**
 * 解析并回填 VLM 的 JSON 结果到原始从句。
 *
 * 契约：返回数组长度必须与 `clauses` 一致；缺项按 `miss` 处理；
 * 整体解析失败时返回 null，让上层降级，而不是把所有从句都判成漏画。
 */
export function parseVlmItems(text, clauses) {
  const parsed = extractJsonValue(text)
  if (!parsed) return null
  const items = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.items)
      ? parsed.items
      : Array.isArray(parsed.results)
        ? parsed.results
        : null
  if (!items) return null

  const byId = new Map()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const id = Number(item.id)
    if (!Number.isFinite(id)) continue
    byId.set(Math.trunc(id), item)
  }
  const zeroBased = byId.has(0) && !byId.has(1)

  return clauses.map((clause, index) => {
    const item = byId.get(zeroBased ? index : index + 1)
    const rawStatus = typeof item?.status === 'string' ? item.status.trim().toLowerCase() : ''
    const evidence = typeof item?.evidence === 'string' ? item.evidence.trim().slice(0, 400) : ''
    const status = VISUAL_STATUSES.includes(rawStatus) ? rawStatus : 'miss'
    const confidenceRaw = Number(item?.confidence)
    const confidence = Number.isFinite(confidenceRaw) ? Math.min(1, Math.max(0, confidenceRaw)) : 0.5
    const isMeta = status === 'non_visual'
    return {
      ...clause,
      visualStatus: status,
      score: STATUS_SCORE[status],
      confidence,
      evidence,
      bbox: isMeta ? null : normalizeBbox(item?.bbox),
      ...(isMeta ? { meta: true } : {}),
    }
  })
}

/**
 * 紧凑编号状态词 GBNF 语法（本机 4B 专用：`1:hit 2:miss ...`）。
 *
 * 相比全量 JSON 生成（~600 token、偶发解析哑火），编号锚点+状态词可把解码压到 ~80 token 且 0 解析失败；
 * 相比裸字母串（`[A-E]{N}`），编号锚点可避免 4B 模型退化成固定循环模板。
 */
export function buildCompactGrammar(count) {
  const n = Math.max(1, Math.trunc(Number(count) || 1))
  return [
    `root ::= ${Array.from({ length: n }, (_, i) => `item${i}`).join(' ')}`,
    ...Array.from({ length: n }, (_, i) => `item${i} ::= "${i + 1}:" label space`),
    `label ::= ${VISUAL_STATUSES.map((s) => `"${s}"`).join(' | ')}`,
    'space ::= " "',
  ].join('\n')
}

/** 紧凑编号状态词模式的 system prompt。 */
export function buildCompactSystemPrompt() {
  return [
    'You verify whether an image depicts each numbered clause.',
    'For EVERY clause pick one status from: hit, partial, miss, distorted, non_visual.',
    'hit = clearly depicted as described; partial = present but incomplete, wrong count or approximate;',
    'miss = not depicted at all; distorted = attempted but rendered incorrectly (bad anatomy, garbled limbs);',
    'non_visual = abstract quality/platform/score metadata not verifiable from pixels (e.g. masterpiece, score_9). Visual qualities like bokeh or volumetric lighting ARE verifiable.',
    'Never assume a clause is satisfied just because it is plausible. Verify strictly against pixels.',
    'Negated constraints in any language (e.g. "no glasses", "不要文字") are hit when the forbidden element is absent, and miss when present.',
    'Output "i:<status>" for each clause i, space separated.',
  ].join('\n')
}

/** 紧凑编号状态词模式的 user prompt。 */
export function buildCompactUserPrompt(clauses) {
  const lines = clauses.map((clause, i) => `${i + 1}. ${clause.text}`)
  return `Clauses:\n${lines.join('\n')}\n`
}

/** 解析紧凑编号状态词输出（`1:hit 2:miss ...`）；完全无匹配时返回 null 交由上层降级。 */
export function parseCompactVlmItems(text, clauses) {
  const raw = String(text ?? '')
  const byIndex = new Map()
  for (const match of raw.matchAll(/(\d+)\s*:\s*(hit|partial|miss|distorted|non_visual)\b/gi)) {
    byIndex.set(Number(match[1]), match[2].toLowerCase())
  }
  if (byIndex.size === 0) return null

  return clauses.map((clause, index) => {
    const rawStatus = byIndex.get(index + 1) ?? ''
    const status = VISUAL_STATUSES.includes(rawStatus) ? rawStatus : 'miss'
    const isMeta = status === 'non_visual'
    return {
      ...clause,
      visualStatus: status,
      score: STATUS_SCORE[status],
      confidence: rawStatus ? 0.7 : 0.5,
      evidence: '',
      bbox: null,
      ...(isMeta ? { meta: true } : {}),
    }
  })
}

/** 把本地图片读成 `data:` URL；超过 12 MB 直接拒绝；指定 `maxEdge` 时等比降采样（无法解码则回落原图）。 */
export async function imageDataUrl(imagePath, { maxBytes = 12 * 1024 * 1024, maxEdge = 0 } = {}) {
  const buffer = await readFile(imagePath).catch(() => null)
  if (!buffer || buffer.length === 0) return null
  if (buffer.length > maxBytes) return null
  let payload = buffer
  if (Number.isFinite(maxEdge) && maxEdge > 0) {
    const resized = await resizeImageToPng(buffer, maxEdge).catch(() => null)
    if (resized?.resized && resized.buffer?.length) payload = resized.buffer
  }
  return `data:${sniffImageMime(payload)};base64,${payload.toString('base64')}`
}

/** 按魔数判定 MIME：扩展名不可信（用户可能把 webp 存成 .png）。 */
export function sniffImageMime(buffer) {
  if (!buffer || buffer.length < 12) return 'image/png'
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png'
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg'
  if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[8] === 0x57 && buffer[9] === 0x45) return 'image/webp'
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'image/gif'
  return 'image/png'
}

/** 切分从句并限制上限（默认 24）。 */
export function prepareClauses(prompt, maxClauses = MAX_VLM_CLAUSES) {
  const clauses = splitPromptClauses(String(prompt ?? ''), maxClauses)
  return { clauses }
}

/**
 * 单图批量核查入口。
 *
 * @param {{
 *   imagePath: string,
 *   prompt: string,
 *   runtime: { chat: (req: object) => Promise<string> },
 *   maxClauses?: number,
 *   temperature?: number,
 *   maxEdge?: number,
 *   format?: 'json' | 'compact',
 * }} input
 * @returns {Promise<{ clauses: Array | null, raw: string, elapsedMs: number } | null>}
 */
export async function evaluateWithVlm({
  imagePath,
  prompt,
  runtime,
  maxClauses = MAX_VLM_CLAUSES,
  temperature = 0,
  maxEdge = 0,
  format = 'json',
} = {}) {
  const { clauses } = prepareClauses(prompt, maxClauses)
  if (clauses.length === 0) return { clauses: [], raw: '', elapsedMs: 0 }

  const dataUrl = await imageDataUrl(imagePath, { maxEdge })
  if (!dataUrl) return null

  const compact = format === 'compact'
  const started = Date.now()
  const raw = await runtime.chat({
    imageDataUrl: dataUrl,
    systemPrompt: compact ? buildCompactSystemPrompt() : buildSystemPrompt(),
    userPrompt: compact ? buildCompactUserPrompt(clauses) : buildUserPrompt(clauses),
    maxTokens: compact ? Math.min(1024, clauses.length * 8 + 16) : Math.min(4096, 512 + clauses.length * 120),
    temperature,
    ...(compact ? { grammar: buildCompactGrammar(clauses.length) } : {}),
  })
  const parsed = compact ? (parseCompactVlmItems(raw, clauses) ?? parseVlmItems(raw, clauses)) : parseVlmItems(raw, clauses)
  if (!parsed) {
    return { clauses: null, raw, elapsedMs: Date.now() - started }
  }

  return {
    clauses: parsed,
    raw,
    elapsedMs: Date.now() - started,
  }
}
