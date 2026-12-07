/**
 * 提示词编辑器三通道稳定协议（前后端同源、零依赖）。
 *
 * 通道 1：PromptAnnotation  — 正文区间标注（L1 质检 / L3 亲和度 / 生图前风险 / 成图后回流）
 * 通道 2：PromptSuggestion  — 光标联想条目（L1 词库 / L2-A 语义 / L3 模型专属 / LoRA / 视频）
 * 通道 3：PromptTelemetry   — 底栏轻量遥测（模型口径 / CLIP 物理分块边界 / 引擎就绪态）
 *
 * 前端 `<PromptEditor />` 只消费这三份协议，不与任何单个后端实验算法耦合。
 */

import { applyLintFix } from './prompt-linter.js'

export const ANNOTATION_KINDS = Object.freeze([
  'error',
  'warning',
  'risk',
  'weak',
  'strong',
  'clause_miss',
])

export const ANNOTATION_SOURCES = Object.freeze([
  'lint',
  'affinity',
  'pre_predict',
  'post_vqa',
  'post_attn',
])

export const SUGGESTION_SOURCES = Object.freeze([
  'lexicon',
  'semantic',
  'lora',
  'video',
  'model',
])

export const SEMANTIC_STATES = Object.freeze([
  'ready',
  'downloading',
  'paused',
  'idle',
  'error',
])

const KIND_SET = new Set(ANNOTATION_KINDS)
const SOURCE_SET = new Set(ANNOTATION_SOURCES)
const SUGGESTION_SOURCE_SET = new Set(SUGGESTION_SOURCES)
const SEMANTIC_STATE_SET = new Set(SEMANTIC_STATES)

/** 规范化单条正文标注，越界偏移自动钳制，非法项返回 null。 */
export function normalizePromptAnnotation(item, maxLen = Number.POSITIVE_INFINITY) {
  if (!item || typeof item !== 'object') return null
  const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : ''
  const kind = KIND_SET.has(item.kind) ? item.kind : ''
  const source = SOURCE_SET.has(item.source) ? item.source : ''
  const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : ''
  if (!id || !kind || !source || !title) return null

  const cap = Number.isFinite(maxLen) ? Math.max(0, Math.trunc(maxLen)) : Number.POSITIVE_INFINITY
  const rawFrom = Number(item.from)
  const rawTo = Number(item.to)
  if (!Number.isFinite(rawFrom) || !Number.isFinite(rawTo)) return null
  const from = Math.max(0, Math.min(cap, Math.trunc(rawFrom)))
  const to = Math.max(from, Math.min(cap, Math.trunc(rawTo)))

  const out = { id, from, to, kind, source, title }
  if (typeof item.detail === 'string' && item.detail.trim()) out.detail = item.detail.trim()
  if (typeof item.zh === 'string' && item.zh.trim()) out.zh = item.zh.trim()
  if (Number.isFinite(Number(item.score))) {
    out.score = Math.min(1, Math.max(0, Number(item.score)))
  }
  if (item.fix && typeof item.fix === 'object') {
    const label = typeof item.fix.label === 'string' ? item.fix.label.trim() : ''
    const replaceFrom = Number(item.fix.replaceFrom)
    const replaceTo = Number(item.fix.replaceTo)
    if (
      label &&
      Number.isFinite(replaceFrom) &&
      Number.isFinite(replaceTo) &&
      typeof item.fix.replacement === 'string'
    ) {
      const rf = Math.max(0, Math.min(cap, Math.trunc(replaceFrom)))
      const rt = Math.max(rf, Math.min(cap, Math.trunc(replaceTo)))
      out.fix = {
        label,
        replaceFrom: rf,
        replaceTo: rt,
        replacement: item.fix.replacement,
      }
    }
  }
  return out
}

/** 批量规范化正文标注并按起止位置排序。 */
export function normalizePromptAnnotations(list, maxLen = Number.POSITIVE_INFINITY) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    const normalized = normalizePromptAnnotation(item, maxLen)
    if (normalized) out.push(normalized)
  }
  out.sort((a, b) => a.from - b.from || a.to - b.to)
  return out
}

/** 规范化单条联想候选。 */
export function normalizePromptSuggestion(item) {
  if (!item || typeof item !== 'object') return null
  const tag = typeof item.tag === 'string' && item.tag.trim() ? item.tag.trim() : ''
  if (!tag) return null
  const source = SUGGESTION_SOURCE_SET.has(item.source) ? item.source : 'lexicon'
  const out = { tag, source }
  if (Array.isArray(item.zh)) {
    const zh = item.zh.filter((v) => typeof v === 'string' && v.trim())
    if (zh.length > 0) out.zh = zh
  }
  if (Number.isFinite(Number(item.cat))) out.cat = Number(item.cat)
  else if (typeof item.cat === 'string' && item.cat) out.cat = item.cat
  if (Number.isFinite(Number(item.count)) && Number(item.count) > 0) {
    out.count = Math.trunc(Number(item.count))
  }
  if (Number.isFinite(Number(item.affinity))) {
    out.affinity = Math.min(1, Math.max(0, Number(item.affinity)))
  }
  if (item.weak === true) out.weak = true
  if (typeof item.badge === 'string' && item.badge.trim()) out.badge = item.badge.trim()
  if (typeof item.modelKind === 'string' && item.modelKind.trim()) out.modelKind = item.modelKind.trim()
  return out
}

/** 规范化底栏遥测数据。 */
export function normalizePromptTelemetry(telemetry) {
  const raw = telemetry && typeof telemetry === 'object' ? telemetry : {}
  const promptStyle =
    raw.promptStyle === 'danbooru' || raw.promptStyle === 'natural' ? raw.promptStyle : 'danbooru'
  let clipBudget = null
  if (raw.clipBudget && typeof raw.clipBudget === 'object') {
    const b = raw.clipBudget
    const content = Number.isFinite(Number(b.content)) ? Math.max(0, Math.trunc(Number(b.content))) : 0
    const chunkSize =
      Number.isFinite(Number(b.chunkSize)) && Number(b.chunkSize) > 0
        ? Math.trunc(Number(b.chunkSize))
        : 75
    const chunks =
      Number.isFinite(Number(b.chunks)) && Number(b.chunks) > 0
        ? Math.trunc(Number(b.chunks))
        : 1
    const boundaries = Array.isArray(b.boundaries)
      ? b.boundaries.filter((n) => Number.isFinite(Number(n)) && Number(n) >= 0).map((n) => Math.trunc(Number(n)))
      : []
    const tone = b.tone === 'warn' || b.tone === 'info' ? b.tone : 'ok'
    clipBudget = {
      content,
      chunkSize,
      chunks,
      boundaries,
      tone,
      count: Number.isFinite(Number(b.count)) ? Math.max(0, Math.trunc(Number(b.count))) : content + 2,
      inChunk: Number.isFinite(Number(b.inChunk)) ? Math.max(0, Math.trunc(Number(b.inChunk))) : 0,
      firstChunkFull: Boolean(b.firstChunkFull),
      overflow: Boolean(b.overflow),
    }
  }
  let engineStatus
  if (raw.engineStatus && typeof raw.engineStatus === 'object') {
    const e = raw.engineStatus
    const semanticState = SEMANTIC_STATE_SET.has(e.semanticState) ? e.semanticState : 'idle'
    engineStatus = {
      lexiconCount: Number.isFinite(Number(e.lexiconCount)) ? Math.max(0, Math.trunc(Number(e.lexiconCount))) : 0,
      semanticState,
      semanticProfile: typeof e.semanticProfile === 'string' && e.semanticProfile ? e.semanticProfile : undefined,
      semanticProgress: Number.isFinite(Number(e.semanticProgress))
        ? Math.min(1, Math.max(0, Number(e.semanticProgress)))
        : undefined,
      hasAffinity: Boolean(e.hasAffinity),
      prePredictorReady: Boolean(e.prePredictorReady),
    }
  }
  return {
    promptStyle,
    clipBudget,
    ...(engineStatus ? { engineStatus } : {}),
  }
}

/** 根据质检项计算精确的局部替换补丁，供悬停卡片一键替换。 */
function annotationFixOf(text, issue, separator) {
  if (!issue || !issue.fix) return undefined
  const fix = issue.fix
  const span = issue.span
  if (fix.kind === 'phrase' && span && Number.isFinite(span.start) && Number.isFinite(span.end)) {
    const replacement = String(fix.to ?? '')
    if (!replacement) return undefined
    return {
      label: `替换为 ${replacement}`,
      replaceFrom: span.start,
      replaceTo: span.end,
      replacement,
    }
  }
  if (fix.kind === 'replace' && typeof fix.from === 'string' && typeof fix.to === 'string') {
    const start = span && Number.isFinite(span.start) ? span.start : text.indexOf(fix.from)
    if (start >= 0) {
      const target = text.slice(start, start + fix.from.length)
      if (target === fix.from) {
        return {
          label: `替换为 ${fix.to.trim()}`,
          replaceFrom: start,
          replaceTo: start + fix.from.length,
          replacement: fix.to,
        }
      }
      // span 指向 trimmed 子串，fix.from 含前导空格
      const trimmedFrom = fix.from.trim()
      const trimmedTo = fix.to.trim()
      if (span && text.slice(span.start, span.end) === trimmedFrom) {
        return {
          label: `替换为 ${trimmedTo}`,
          replaceFrom: span.start,
          replaceTo: span.end,
          replacement: trimmedTo,
        }
      }
    }
  }
  if (fix.kind === 'weight' && span && Number.isFinite(span.start) && Number.isFinite(span.end)) {
    const slice = text.slice(span.start, span.end)
    const safe = Number.isFinite(fix.value) ? fix.value : 1.3
    const replacement = slice.replace(/:\s*-?\d+(?:\.\d+)?/, `:${safe}`)
    if (replacement !== slice) {
      return {
        label: `调至 ${safe}`,
        replaceFrom: span.start,
        replaceTo: span.end,
        replacement,
      }
    }
  }
  // 其余整段确定性补丁（括号补全、标点转换、移除重复/冲突）回退到整段替换
  const next = applyLintFix(text, fix, { separator })
  if (next === text) return undefined
  return {
    label: '修复',
    replaceFrom: 0,
    replaceTo: text.length,
    replacement: next,
  }
}

/**
 * 将 `lintPrompt()` 的输出转换为编辑器通道 1 的 `PromptAnnotation[]`。
 * 只为带明确字符区间（`span`）的问题生成正文下划线标注；整段级提示留在 `PromptLintBar`。
 */
export function issuesToAnnotations(text, issues, options = {}) {
  const value = String(text ?? '')
  const list = Array.isArray(issues) ? issues : []
  const describe = typeof options.describe === 'function' ? options.describe : null
  const separator = typeof options.separator === 'string' && options.separator ? options.separator : ', '
  const out = []

  for (let i = 0; i < list.length; i += 1) {
    const issue = list[i]
    if (!issue || typeof issue !== 'object') continue
    const span = issue.span
    if (!span || !Number.isFinite(span.start) || !Number.isFinite(span.end)) continue
    const from = Math.max(0, Math.min(value.length, Math.trunc(span.start)))
    const to = Math.max(from, Math.min(value.length, Math.trunc(span.end)))
    if (to <= from) continue

    let kind = 'warning'
    let source = 'lint'
    let title = issue.tag || issue.phrase || value.slice(from, to)
    if (issue.id === 'model.low_affinity') {
      kind = 'weak'
      source = 'affinity'
    } else if (issue.id === 'model.strong_affinity') {
      kind = 'strong'
      source = 'affinity'
    } else if (issue.level === 'error') {
      kind = 'error'
    } else if (issue.level === 'warning') {
      kind = 'warning'
    } else {
      kind = 'weak'
    }

    let zh
    if (describe && issue.tag) {
      const desc = describe(issue.tag)
      if (desc && Array.isArray(desc.zh) && desc.zh[0]) zh = desc.zh[0]
    }

    const fix = annotationFixOf(value, issue, separator)
    const ann = normalizePromptAnnotation(
      {
        id: `${issue.id}:${from}-${to}:${i}`,
        from,
        to,
        kind,
        source,
        title,
        detail: issue.message,
        zh,
        score: Number.isFinite(Number(issue.score))
          ? Number(issue.score)
          : kind === 'weak' && source === 'affinity'
            ? 0.2
            : undefined,
        fix,
      },
      value.length,
    )
    if (ann) out.push(ann)
  }

  return normalizePromptAnnotations(out, value.length)
}
