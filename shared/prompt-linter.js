/**
 * L1 提示词质检器（Prompt Linter）：纯函数、零依赖，前后端同源。
 *
 * 输入：用户当前的提示词 + 当前模型的口径（`promptStyle`）+ 可选上下文
 * （已挂载 LoRA、视频模式、L3 亲和度表、L1 词库查询）。
 *
 * 输出：结构化诊断列表 `[{ id, level, message, tag?, fix? }]`，
 * 每条 `fix` 都是一次性可应用的文本补丁，前端「一键修复」直接执行 `applyLintFix`。
 *
 * 规则隔离（见 custom_lora_and_video_plan.md §2.4）：
 *  - `danbooru` 系（SDXL / Illustrious / Anima）启用别名归一与拼写纠正；
 *  - `natural` 系（FLUX / Qwen / Wan / LTX）关闭这两条，避免英文长句满屏误报；
 *  - 视频 I2V 模式额外检查「静态词过多、运镜 / 动作词缺失」。
 */

import { isCjkText, normalizeTagKey, TAG_CATEGORY } from './tag-lexicon.js'
import { clipBudgetIssue, clipBudgetOf } from './clip-tokens.js'
import { stripStaticTermsForI2v, VIDEO_MOTION_HINTS } from './video-prompt.js'

export const LINT_LEVELS = Object.freeze(['error', 'warning', 'info'])

/** 权重安全区间：超过上限易烧图，低于下限等于没写。 */
export const WEIGHT_RANGE = Object.freeze({ min: 0.3, max: 1.6, safeMax: 1.3 })

/** 互斥概念对（danbooru 常用可枚举冲突）。 */
const CONFLICT_PAIRS = [
  [['solo'], ['2girls', '3girls', 'multiple_girls']],
  [['day'], ['night']],
  [['short_hair'], ['very_long_hair']],
  [['smile'], ['frown', 'crying']],
  [['open_mouth'], ['closed_mouth']],
  [['from_above'], ['from_below']],
  [['looking_at_viewer'], ['looking_away']],
  [['front_view'], ['from_behind']],
  [['standing'], ['sitting']],
]

/** 视频运镜 / 动作词（I2V 结构预检用，复用 shared/video-prompt.js）。 */
const MOTION_HINTS = VIDEO_MOTION_HINTS

/** 静态外貌 / 画质词（I2V 里占比过高会抑制运动）。 */
const STATIC_HINTS = [
  'masterpiece',
  'best quality',
  '8k',
  'ultra detailed',
  'highres',
  'absurdres',
  'detailed face',
  'beautiful eyes',
  'hair ornament',
  'clean skin',
]

/**
 * 按逗号切分标签，同时保留权重语法 `(tag:1.2)` / `[tag]`。
 * 返回带原始区间的片段，便于生成精确补丁。
 */
export function splitPromptSegments(text) {
  const value = String(text ?? '')
  const withDepth = splitByDepth(value)
  // 用户正在输入 `(smile, smile:2.4` 这种半截括号时，若严格按「括号内不切」，
  // 后面所有规则都会失效。未闭合的一方括号视为普通字符，退回纯逗号切分。
  return withDepth.unclosed ? splitPlain(value) : withDepth.segments
}

function splitPlain(value) {
  const segments = []
  let start = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === ',') {
      segments.push({ text: value.slice(start, i), start, end: i })
      start = i + 1
    }
  }
  segments.push({ text: value.slice(start), start, end: value.length })
  return segments
}

function splitByDepth(value) {
  const segments = []
  let start = 0
  let depthRound = 0
  let depthSquare = 0
  let unclosed = false
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === '(') depthRound += 1
    else if (ch === ')') depthRound = Math.max(0, depthRound - 1)
    else if (ch === '[') depthSquare += 1
    else if (ch === ']') depthSquare = Math.max(0, depthSquare - 1)
    else if (ch === ',' && depthRound === 0 && depthSquare === 0) {
      segments.push({ text: value.slice(start, i), start, end: i })
      start = i + 1
    }
  }
  segments.push({ text: value.slice(start), start, end: value.length })
  if (depthRound > 0 || depthSquare > 0) unclosed = true
  return { segments, unclosed }
}

/** 从一段标签里取出「概念词」：去掉权重括号与权重数值。 */
function coreOf(segment) {
  return String(segment ?? '')
    .replace(/[()[\]{}]/g, ' ')
    .replace(/:\s*-?\d+(?:\.\d+)?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 读取权重：`(tag:1.2)` → 1.2；没有权重返回 null。 */
function weightOf(segment) {
  const match = /:\s*(-?\d+(?:\.\d+)?)\s*[)\]]?\s*$/.exec(String(segment ?? '').trim())
  if (!match) return null
  const value = Number(match[1])
  return Number.isFinite(value) ? value : null
}

// 复用的单行 DP 缓冲（Ukkonen 带状剪枝用），避免热循环堆分配。
const DP_PREV = new Uint8Array(128)
const DP_CURR = new Uint8Array(128)
const MYERS_PEQ = new Uint32Array(128)

/** 编辑距离（限制在 limit 以内提前退出）：短 ASCII 走 Myers 位并行，其余走零分配带状滚动数组。 */
export function editDistance(a, b, limit = 2) {
  const left = String(a)
  const right = String(b)
  const m = left.length
  const n = right.length
  if (m === 0) return n <= limit ? n : limit + 1
  if (n === 0) return m <= limit ? m : limit + 1
  if (m - n > limit || n - m > limit) return limit + 1
  if (left === right) return 0

  // Myers 位并行算法（模式长 <= 31 且纯 ASCII，零堆分配，O(n) 位运算）
  if (m <= 31) {
    let ascii = true
    for (let i = 0; i < m; i += 1) {
      if (left.charCodeAt(i) >= 128) {
        ascii = false
        break
      }
    }
    if (ascii) {
      for (let i = 0; i < m; i += 1) {
        MYERS_PEQ[left.charCodeAt(i)] |= 1 << i
      }
      let pv = (1 << m) - 1
      let mv = 0
      let score = m
      const highBit = 1 << (m - 1)
      for (let j = 0; j < n; j += 1) {
        const ch = right.charCodeAt(j)
        const eq = ch < 128 ? MYERS_PEQ[ch] : 0
        const xv = eq | mv
        const xh = (((eq & pv) + pv) ^ pv) | eq
        let ph = mv | ~(xh | pv)
        let mh = pv & xh
        if (ph & highBit) score += 1
        else if (mh & highBit) score -= 1
        ph = (ph << 1) | 1
        mh <<= 1
        pv = mh | ~(xv | ph)
        mv = ph & xv
      }
      for (let i = 0; i < m; i += 1) {
        MYERS_PEQ[left.charCodeAt(i)] = 0
      }
      return score <= limit ? score : limit + 1
    }
  }

  // Ukkonen 对角线带状剪枝 + 复用 Uint8Array 滚动行
  const prev = n + 1 <= DP_PREV.length ? DP_PREV : new Uint8Array(n + 1)
  const curr = n + 1 <= DP_CURR.length ? DP_CURR : new Uint8Array(n + 1)
  const inf = limit + 1
  for (let j = 0; j <= n; j += 1) prev[j] = j
  for (let i = 1; i <= m; i += 1) {
    const jStart = Math.max(1, i - limit)
    const jEnd = Math.min(n, i + limit)
    curr[0] = i
    if (jStart > 1) curr[jStart - 1] = inf
    let best = i <= limit ? i : inf
    const lc = left.charCodeAt(i - 1)
    for (let j = jStart; j <= jEnd; j += 1) {
      const cost = lc === right.charCodeAt(j - 1) ? 0 : 1
      const del = prev[j] + 1
      const ins = curr[j - 1] + 1
      const sub = prev[j - 1] + cost
      const val = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub)
      curr[j] = val
      if (val < best) best = val
    }
    if (jEnd < n) curr[jEnd + 1] = inf
    if (best > limit) return inf
    for (let j = jStart - 1; j <= jEnd; j += 1) prev[j] = curr[j]
    prev[0] = curr[0]
  }
  return prev[n] <= limit ? prev[n] : inf
}

/** 近似拼写候选：优先走词库内置 SymSpell 索引，无内置方法时回落前缀桶扫描。 */
export function typoSuggestion(index, key) {
  if (!index || key.length < 4) return null
  if (typeof index.suggestTypo === 'function') {
    return index.suggestTypo(key, 2)
  }
  if (typeof index.search !== 'function') return null
  // 兼容自定义 mock index
  const candidates = index.search(key.slice(0, 3), { limit: 80, minScore: 0 })
  let best = null
  for (const item of candidates) {
    if (item.tag === key) continue
    const distance = editDistance(key, item.tag, 2)
    if (distance > 2) continue
    const score = (3 - distance) * 1000 + (item.count > 0 ? Math.log10(item.count) : 0)
    if (!best || score > best.score) best = { tag: item.tag, zh: item.zh, score }
  }
  return best
}

function levelRank(level) {
  return LINT_LEVELS.indexOf(level)
}

/**
 * 句内 n-gram 短语扫描（`natural` 模型专用，纯字符串，零依赖）。
 *
 * 对每个 3 词以上的逗号片段，从最长窗口开始滑动；命中后跳过已占用区间，
 * 避免 `shallow depth of field` 又额外产出 `depth of field` / `of field`。
 *
 * @param {Array<{core: string, raw: string}>} terms
 * @param {{ strong: Record<string, number>, weak: Set<string>, maxWords?: number }} opts
 * @returns {Array<{ kind: 'strong'|'weak', tag: string, text: string, score: number,
 *   span: { start: number, end: number } }>}
 */
export function scanSentencePhrases(terms, opts = {}) {
  // 亲和度表来自 L3 产物，键是自然短语（`rim light`）；句内短语按标签口径归一成
  // 下划线键，两边必须先对齐，否则永远命中不到。
  const strongRaw = opts.strong && typeof opts.strong === 'object' ? opts.strong : {}
  const strong = new Map()
  for (const [tag, score] of Object.entries(strongRaw)) {
    const value = Number(score)
    if (Number.isFinite(value)) strong.set(normalizeTagKey(tag), value)
  }
  const weakRaw = opts.weak instanceof Set ? opts.weak : new Set()
  const weak = new Set([...weakRaw].map((tag) => normalizeTagKey(tag)))
  const maxWords = Number.isFinite(opts.maxWords) ? Math.max(2, Math.min(6, opts.maxWords)) : 4
  const results = []
  for (const term of Array.isArray(terms) ? terms : []) {
    const raw = String(term?.raw ?? '')
    const core = String(term?.core ?? '')
    const words = core.split(/\s+/).filter(Boolean)
    // 片段起点由切分阶段记录（`at`）；缺失时退回按 raw 内的位置估算。
    const base = Number.isFinite(term?.at) ? term.at + Math.max(0, raw.indexOf(core)) : 0
    if (words.length < 3) continue

    const taken = new Array(words.length).fill(false)
    for (let size = Math.min(maxWords, words.length); size >= 2; size -= 1) {
      for (let start = 0; start + size <= words.length; start += 1) {
        let free = true
        for (let i = start; i < start + size; i += 1) if (taken[i]) free = false
        if (!free) continue
        const phrase = words.slice(start, start + size).join(' ')
        const key = normalizeTagKey(phrase)
        const weakHit = weak.has(key)
        const score = strong.get(key) ?? Number.NaN
        if (!weakHit && !(Number.isFinite(score) && score >= 0.85)) continue
        for (let i = start; i < start + size; i += 1) taken[i] = true
        const before = words.slice(0, start).join(' ')
        const charStart = base + (before ? before.length + 1 : 0)
        results.push({
          kind: weakHit ? 'weak' : 'strong',
          tag: key,
          text: phrase,
          canonical: key.replace(/_/g, ' '),
          score: weakHit ? 0 : score,
          span: { start: charStart, end: charStart + phrase.length },
        })
      }
    }
  }
  return results
}

/**
 * 主质检入口。
 *
 * @param {{
 *   text?: string,
 *   style?: 'danbooru'|'natural'|'concise'|'',
 *   mediaMode?: 'image'|'i2v'|'t2v'|'',
 *   activeLoras?: Array<{ name?: string, triggers?: string[], weight?: number,
 *     weightRange?: {min:number,max:number}, conflicts?: string[], kind?: string }>,
 *   affinity?: { strong?: Record<string, number>, weak?: string[] } | null,
 *   lexicon?: { search?: Function, lookup?: Function, describe?: Function } | null,
 * }} [input]
 * @returns {Array<{ id: string, level: string, message: string, tag?: string,
 *   fix?: { kind: 'replace', from: string, to: string } | { kind: 'append', tag: string }
 *     | { kind: 'remove', from: string } }>}
 */
export function lintPrompt(input = {}) {
  const text = typeof input.text === 'string' ? input.text : ''
  const style =
    input.style === 'danbooru' || input.style === 'natural' || input.style === 'concise'
      ? input.style
      : ''
  const mediaMode =
    input.mediaMode === 'i2v' || input.mediaMode === 't2v' ? input.mediaMode : 'image'
  const issues = []
  if (!text.trim()) return issues

  // ── syntax ────────────────────────────────────────────────────────────
  if (!balancedBrackets(text)) {
    const closing = missingClosers(text)
    const badPos = firstUnbalancedBracketIndex(text)
    issues.push({
      id: 'syntax.unbalanced_parens',
      level: 'error',
      message: '括号不配对：生成前请补全或删除孤立括号。',
      ...(badPos >= 0 ? { span: { start: badPos, end: badPos + 1 } } : {}),
      fix:
        closing.length > 0
          ? // 只补末尾，不重写整段：用户点修复时不会丢字或覆盖自己的编辑。
            { kind: 'target', action: 'append', text: closing }
          : { kind: 'target', action: 'strip', text: stripUnbalanced(text) },
    })
  }

  const zhPunctMatch = /[，、。：；！？“”‘’（）【】《》]/.exec(text)
  if (zhPunctMatch) {
    issues.push({
      id: 'syntax.zh_punctuation',
      level: 'warning',
      message: '检测到中文标点：扩散模型只认英文逗号分隔。',
      span: { start: zhPunctMatch.index, end: zhPunctMatch.index + zhPunctMatch[0].length },
      // 逐字替换：只动中文标点本身，正文与用户正在写的片段原样保留。
      fix: { kind: 'punctuation' },
    })
  }

  // ── segments ──────────────────────────────────────────────────────────
  // `splitPromptSegments` 在括号未闭合时自动退回纯逗号切分，否则用户输入到
  // `(smile, smile:2.4` 这个中间态时，整段会被当成一个片段，重复 / 权重规则全失效。
  const segments = splitPromptSegments(text)
  const seen = new Map()
  const termList = []
  for (const segment of segments) {
    const core = coreOf(segment.text)
    if (!core) continue
    const key = normalizeTagKey(core)
    if (!key) continue
    const span = trimmedSpanOf(segment)
    // `at` 是片段起点在原文中的绝对偏移，句内短语扫描据此给出精确 span。
    termList.push({ key, core, raw: segment.text, at: segment.start, span })
    if (seen.has(key)) {
      issues.push({
        id: 'tag.duplicate',
        level: 'warning',
        tag: key,
        span,
        message: `「${key}」重复出现，重复标签会叠加权重、放大该概念。`,
        fix: { kind: 'remove', from: segment.text },
      })
      continue
    }
    seen.set(key, segment)
  }

  // ── weight ────────────────────────────────────────────────────────────
  for (const segment of segments) {
    const weight = weightOf(segment.text)
    if (weight === null) continue
    if (weight > WEIGHT_RANGE.max || (weight > 0 && weight < WEIGHT_RANGE.min)) {
      const safe = weight > WEIGHT_RANGE.max ? WEIGHT_RANGE.safeMax : WEIGHT_RANGE.min
      issues.push({
        id: 'weight.out_of_range',
        level: 'warning',
        span: trimmedSpanOf(segment),
        message:
          weight > WEIGHT_RANGE.max
            ? `权重 ${weight} 过高，容易烧图；建议不超过 ${WEIGHT_RANGE.safeMax}。`
            : `权重 ${weight} 过低，几乎不生效；建议不低于 ${WEIGHT_RANGE.min}。`,
        fix: { kind: 'weight', from: segment.text, value: safe },
      })
    }
  }

  const index = input.lexicon && typeof input.lexicon === 'object' ? input.lexicon : null
  const affinity = input.affinity && typeof input.affinity === 'object' ? input.affinity : null
  const weakSet = new Set(
    affinity && Array.isArray(affinity.weak)
      ? affinity.weak.map((value) => normalizeTagKey(value)).filter(Boolean)
      : [],
  )
  const strong =
    affinity && affinity.strong && typeof affinity.strong === 'object' ? affinity.strong : {}

  // 别名 / 拼写只在 danbooru 系启用；natural 系长句里这些检查误报率过高。
  const tagStyle = style === 'danbooru' || style === ''
  for (const term of termList) {
    if (isCjkText(term.key)) continue
    if (index && typeof index.lookup === 'function') {
      const found = index.lookup(term.key)
      if (found && found.match === 'alias' && tagStyle) {
        issues.push({
          id: 'tag.alias',
          level: 'info',
          tag: found.entry.tag,
          span: term.span,
          message: `「${term.key}」是别名，规范主词是「${found.entry.tag}」。`,
          fix: {
            kind: 'replace',
            from: term.raw,
            to: term.raw.replace(term.core, found.entry.tag),
          },
        })
        continue
      }
      if (!found && tagStyle) {
        const suggestion = typoSuggestion(index, term.key)
        if (suggestion) {
          issues.push({
            id: 'tag.typo',
            level: 'warning',
            tag: suggestion.tag,
            span: term.span,
            message: `「${term.key}」不在词表中，可能是「${suggestion.tag}」${suggestion.zh[0] ? `（${suggestion.zh[0]}）` : ''}。`,
            fix: {
              kind: 'replace',
              from: term.raw,
              to: term.raw.replace(term.core, suggestion.tag),
            },
          })
        }
      }
    }
    if (weakSet.has(term.key)) {
      issues.push({
        id: 'model.low_affinity',
        level: 'info',
        tag: term.key,
        span: term.span,
        message: `「${term.key}」在当前模型上响应较弱，可考虑换成同类强响应词。`,
      })
    } else {
      const hit = Number(strong[term.key])
      if (Number.isFinite(hit) && hit >= 0.85) {
        issues.push({
          id: 'model.strong_affinity',
          level: 'info',
          tag: term.key,
          span: term.span,
          score: hit,
          message: `「${term.key}」在当前模型上响应较强。`,
        })
      }
    }
  }

  // ── natural sentence phrases ──────────────────────────────────────────
  // 自然语言模型下，逗号片段常常是整句，L3 强 / 弱锚点永远整句查不到。
  // 这里对 3 词以上的片段做 1~4 词滑动窗口（最长优先、跳过已占用区间），
  // 把句内命中的摄影 / 光影锚点也纳入亲和度诊断。
  if (style === 'natural' && affinity) {
    const phrases = scanSentencePhrases(termList, { strong, weak: weakSet, maxWords: 4 })
    for (const phrase of phrases) {
      if (phrase.kind === 'weak') {
        issues.push({
          id: 'model.low_affinity',
          level: 'info',
          tag: phrase.tag,
          phrase: phrase.text,
          span: phrase.span,
          message: `句内「${phrase.text}」在当前模型上响应较弱，可考虑换成同类强响应词。`,
        })
        continue
      }
      issues.push({
        id: 'model.strong_affinity',
        level: 'info',
        tag: phrase.tag,
        phrase: phrase.text,
        span: phrase.span,
        score: phrase.score,
        // 句内锚点给一个可点选的动作：把口语化写法换成词表里的规范短语，
        // 用户能在长句里直接采纳，不用自己回填。
        fix:
          phrase.canonical && phrase.canonical !== phrase.text
            ? {
                kind: 'phrase',
                from: phrase.text,
                to: phrase.canonical,
                span: phrase.span,
              }
            : undefined,
        message: `句内「${phrase.text}」在当前模型上响应较强。`,
      })
    }
  }

  // ── conflicts ─────────────────────────────────────────────────────────
  const keySet = new Set(termList.map((term) => term.key))
  for (const [left, right] of CONFLICT_PAIRS) {
    const leftHit = left.find((item) => keySet.has(item))
    const rightHit = right.find((item) => keySet.has(item))
    if (!leftHit || !rightHit) continue
    const rightSegment = termList.find((term) => term.key === rightHit)
    issues.push({
      id: 'tag.conflict',
      level: 'warning',
      tag: rightHit,
      ...(rightSegment?.span ? { span: rightSegment.span } : {}),
      message: `「${leftHit}」与「${rightHit}」语义冲突，同写会互相拉扯画面。`,
      fix: rightSegment ? { kind: 'remove', from: rightSegment.raw } : undefined,
    })
  }

  // ── LoRA ──────────────────────────────────────────────────────────────
  const loras = Array.isArray(input.activeLoras) ? input.activeLoras : []
  for (const lora of loras) {
    if (!lora || typeof lora !== 'object') continue
    const triggers = Array.isArray(lora.triggers)
      ? lora.triggers.filter((trigger) => typeof trigger === 'string' && trigger.trim())
      : []
    const missing = triggers.filter(
      (trigger) => !text.toLowerCase().includes(trigger.toLowerCase()),
    )
    if (triggers.length > 0 && missing.length > 0) {
      issues.push({
        id: 'lora.missing_trigger',
        level: 'warning',
        message: `已挂载「${lora.name || 'LoRA'}」，但提示词缺少触发词：${missing.slice(0, 3).join('、')}。`,
        fix: { kind: 'append', tag: missing[0] },
      })
    }
    const weight = Number(lora.weight)
    const range =
      lora.weightRange &&
      Number.isFinite(lora.weightRange.min) &&
      Number.isFinite(lora.weightRange.max)
        ? lora.weightRange
        : null
    if (range && Number.isFinite(weight) && (weight < range.min || weight > range.max)) {
      issues.push({
        id: 'lora.weight_out_of_range',
        level: 'warning',
        message: `「${lora.name || 'LoRA'}」权重 ${weight} 超出建议区间 ${range.min}~${range.max}。`,
      })
    }
    const conflicts = Array.isArray(lora.conflicts)
      ? lora.conflicts.map((value) => normalizeTagKey(value))
      : []
    const hit = conflicts.find((value) => keySet.has(value))
    if (hit) {
      const segment = termList.find((term) => term.key === hit)
      issues.push({
        id: 'lora.style_conflict',
        level: 'warning',
        tag: hit,
        ...(segment?.span ? { span: segment.span } : {}),
        message: `「${hit}」与该 LoRA 的风格冲突，建议移除或更换风格。`,
        fix: segment ? { kind: 'remove', from: segment.raw } : undefined,
      })
    }
  }

  // ── media mode ────────────────────────────────────────────────────────
  if (mediaMode !== 'image') {
    const lower = text.toLowerCase()
    const motion = MOTION_HINTS.some((hint) => lower.includes(hint))
    if (!motion) {
      issues.push({
        id: 'video.no_motion',
        level: 'warning',
        message:
          '视频提示词缺少动作或运镜描述，画面容易「定格」；建议补充镜头推进、人物转身、头发飘动等。',
        fix: { kind: 'append', tag: 'slow zoom in, subtle natural movement' },
      })
    }
    const stripped = stripStaticTermsForI2v(text)
    const fallbackStaticCount = STATIC_HINTS.reduce((sum, hint) => sum + (lower.includes(hint) ? 1 : 0), 0)
    const staticCount = Math.max(stripped.staticCount, fallbackStaticCount)
    const staticRatio = stripped.totalSegments > 0 ? stripped.staticCount / stripped.totalSegments : 0
    if (
      mediaMode === 'i2v' &&
      ((staticCount >= 3 && (termList.length >= 6 || staticRatio >= 0.4)) ||
        (termList.length >= 12 && staticCount >= 3))
    ) {
      issues.push({
        id: 'video.static_heavy',
        level: 'warning',
        message: `静态外貌 / 画质词较多（约 ${staticCount} 个），I2V 里容易抑制运动；建议一键精简为动作与运镜描述。`,
        fix:
          stripped.removed.length > 0 && stripped.cleaned && stripped.cleaned !== text
            ? { kind: 'target', action: 'strip', text: stripped.cleaned }
            : undefined,
      })
    }
    // 原生音频能力对齐：仅对明确不支持原生音频的视频底模（如 Wan 2.2）提示声音段落会被忽略；
    // LTX-2.5 / MiniMax H3 等音画一体模型原生吃 `Audio:` / 环境音描写，绝不误报。
    const hasAudioDirective =
      /(?:^|[\n.;])\s*(?:audio|sound|sfx|voiceover|dialogue)\s*:/i.test(text) ||
      /\b(?:ambient sound|sound effects?|breathing sounds?|background music|voiceover|spoken dialogue)\b/i.test(
        text,
      )
    if (input.nativeAudio === false && hasAudioDirective) {
      issues.push({
        id: 'video.audio_unsupported',
        level: 'info',
        message:
          '当前视频底模不生成原生音频，声音/对白描述会被画面模型忽略；如需配音建议开启 V2A 音效或切换 LTX-2.5 / MiniMax H3。',
      })
    }
    // 单段多切镜提醒：单条 5 秒视频提示词塞入多次切镜容易造成主体漂移或闪烁。
    const cutMatches = text.match(
      /\b(?:cut to|cuts to|hard cut|jump cut|scene changes? to|next shot|then switches to|fade to black then)\b/gi,
    )
    if (cutMatches && cutMatches.length >= 2) {
      issues.push({
        id: 'video.multi_cut',
        level: 'info',
        message:
          '单段视频提示词包含多次切镜/转场描述，容易导致画面闪烁或主体漂移；建议聚焦单个连续镜头，分片生成后再剪辑。',
      })
    }
  }

  // ── style mismatch ────────────────────────────────────────────────────
  if (style === 'natural') {
    // 必须基于未替换空格的 `term.core` 计数：`term.key` 已把空格归一为 `_`，
    // 直接判断 `!term.key.includes(' ')` 会把所有逗号分隔的自然语言从句都误判成标签。
    const wordCount = (term) => term.core.split(/\s+/).filter(Boolean).length
    const tagLike = termList.filter((term) => term.core.length > 2 && wordCount(term) <= 2).length
    const hasDescriptiveClause = termList.some((term) => wordCount(term) >= 6)
    const tagRatio = termList.length > 0 ? tagLike / termList.length : 0
    if (tagLike >= 8 && tagRatio >= 0.7 && !hasDescriptiveClause) {
      issues.push({
        id: 'model.style_mismatch',
        level: 'info',
        message:
          '当前模型是自然语言配方，但输入更像 Danbooru 标签串；用 1~2 句连贯英文句子通常更稳。',
      })
    }
  } else if (style === 'danbooru') {
    const sentences = text
      .trim()
      .split(/[.!?]/)
      .filter((part) => part.trim())
    if (termList.length <= 2 && sentences.length >= 2) {
      issues.push({
        id: 'model.style_mismatch',
        level: 'info',
        message: '当前模型吃 Danbooru 标签串，长句会被切碎；建议改成逗号分隔的短语。',
      })
    }
  }

  // ── clip budget ───────────────────────────────────────────────────────
  // 只对 SDXL 家族生效（调用方按 family 传入 tokenCount）；超过 2 块时温和提醒。
  const clipTokens = Number(input.clipTokens)
  if (Number.isFinite(clipTokens) && clipTokens > 0) {
    const budget = clipBudgetOf(clipTokens)
    const clipIssue = clipBudgetIssue(budget)
    if (clipIssue) issues.push(clipIssue)
  }

  issues.sort((a, b) => levelRank(a.level) - levelRank(b.level))
  return issues
}

/** 括号是否配对（多余的右括号也算不配对）。 */
export function balancedBrackets(text) {
  const stack = []
  const pairs = { ')': '(', ']': '[', '}': '{' }
  for (const ch of String(text ?? '')) {
    if (ch === '(' || ch === '[' || ch === '{') stack.push(ch)
    else if (pairs[ch]) {
      if (stack.pop() !== pairs[ch]) return false
    }
  }
  return stack.length === 0
}

/** 括号补全：删除多余右括号，并在末尾按栈补齐缺失的右括号。 */
export function balanceBrackets(text) {
  const value = String(text ?? '')
  const stack = []
  const removeAt = new Set()
  const pairs = { ')': '(', ']': '[', '}': '{' }
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === '(' || ch === '[' || ch === '{') stack.push({ ch, index: i })
    else if (pairs[ch]) {
      const top = stack[stack.length - 1]
      if (top && top.ch === pairs[ch]) stack.pop()
      else removeAt.add(i)
    }
  }
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    if (!removeAt.has(i)) out += value[i]
  }
  const closers = { '(': ')', '[': ']', '{': '}' }
  for (let i = stack.length - 1; i >= 0; i -= 1) out += closers[stack[i].ch]
  return out
}

/** 缺失的右侧括号串（按开启顺序反序补齐）。 */
export function missingClosers(text) {
  const stack = []
  const pairs = { ')': '(', ']': '[', '}': '{' }
  for (const ch of String(text ?? '')) {
    if (ch === '(' || ch === '[' || ch === '{') stack.push(ch)
    else if (pairs[ch] && stack[stack.length - 1] === pairs[ch]) stack.pop()
  }
  const closers = { '(': ')', '[': ']', '{': '}' }
  return stack
    .reverse()
    .map((ch) => closers[ch])
    .join('')
}

/** 删除孤立的右侧括号（保留正文与左侧括号，交给 missingClosers 补）。 */
export function stripUnbalanced(text) {
  const value = String(text ?? '')
  const stack = []
  const removeAt = new Set()
  const pairs = { ')': '(', ']': '[', '}': '{' }
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === '(' || ch === '[' || ch === '{') stack.push({ ch, index: i })
    else if (pairs[ch]) {
      const top = stack[stack.length - 1]
      if (top && top.ch === pairs[ch]) stack.pop()
      else removeAt.add(i)
    }
  }
  // 未闭合的左侧括号也删掉，避免补出来的 `))` 与用户原本的括号重复。
  for (const item of stack) removeAt.add(item.index)
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    if (!removeAt.has(i)) out += value[i]
  }
  return out
}

/** 中文标点 → 英文标点（生成前统一）。 */
export function toEnglishPunctuation(text) {
  return String(text ?? '')
    .replace(/[，、]/g, ', ')
    .replace(/：/g, ': ')
    .replace(/；/g, '; ')
    .replace(/[。！]/g, '. ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[（）【】《》]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+,/g, ',')
    .replace(/,\s*,/g, ',')
}

/**
 * 应用一条补丁，返回新文本。补丁全部是确定性字符串操作，不依赖索引。
 * @param {string} text
 * @param {{kind: string, from?: string, to?: string, tag?: string}} fix
 * @param {{separator?: string}} [options]
 */
export function applyLintFix(text, fix, options = {}) {
  const value = String(text ?? '')
  if (!fix || typeof fix !== 'object') return value
  const separator =
    typeof options.separator === 'string' && options.separator ? options.separator : ', '
  if (fix.kind === 'target') {
    if (fix.action === 'append') return value + String(fix.text ?? '')
    if (fix.action === 'strip') return String(fix.text ?? '')
    return value
  }
  if (fix.kind === 'punctuation') return toEnglishPunctuation(value)
  if (fix.kind === 'phrase') {
    // 句内短语替换：只在原文仍包含该短语时按位置改写，避免误伤别处同名词。
    const from = String(fix.from ?? '')
    const to = String(fix.to ?? '')
    if (!from || !to) return value
    if (
      fix.span &&
      Number.isFinite(fix.span.start) &&
      value.slice(fix.span.start, fix.span.end) === from
    ) {
      return value.slice(0, fix.span.start) + to + value.slice(fix.span.end)
    }
    return value.includes(from) ? value.replace(from, to) : value
  }
  if (fix.kind === 'weight') {
    // 只在仍能匹配到那段权重语法时改写；用户已改动过就放弃，避免误伤新内容。
    const segment = String(fix.from ?? '')
    if (!segment || !value.includes(segment)) return value
    const safe = Number.isFinite(fix.value) ? fix.value : WEIGHT_RANGE.safeMax
    return value.replace(segment, segment.replace(/:\s*-?\d+(?:\.\d+)?/, `:${safe}`))
  }
  if (fix.kind === 'replace') return value.split(fix.from).join(fix.to)
  if (fix.kind === 'remove') {
    const parts = splitPromptSegments(value)
      .map((segment) => segment.text)
      .filter((segment) => segment.trim() !== String(fix.from).trim())
    return parts
      .map((part) => part.trim())
      .filter(Boolean)
      .join(separator)
  }
  if (fix.kind === 'append') {
    const tag = String(fix.tag ?? '').trim()
    if (!tag) return value
    const trimmed = value.replace(/[\s,]+$/, '')
    return trimmed ? `${trimmed}${separator}${tag}` : tag
  }
  return value
}

/** 计算片段去掉首尾空白后的绝对字符区间。 */
function trimmedSpanOf(segment) {
  const raw = String(segment?.text ?? '')
  const lead = raw.length - raw.trimStart().length
  const trail = raw.length - raw.trimEnd().length
  const start = (segment?.start ?? 0) + lead
  const end = Math.max(start, (segment?.end ?? start) - trail)
  return { start, end }
}

/** 定位第一个不配对括号的位置（多余右括号优先，否则取栈顶未闭合左括号）。 */
function firstUnbalancedBracketIndex(text) {
  const value = String(text ?? '')
  const stack = []
  const pairs = { ')': '(', ']': '[', '}': '{' }
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push({ ch, index: i })
    } else if (pairs[ch]) {
      const top = stack[stack.length - 1]
      if (top && top.ch === pairs[ch]) stack.pop()
      else return i
    }
  }
  return stack.length > 0 ? stack[0].index : -1
}

const FIX_KIND_ORDER = {
  punctuation: 0,
  weight: 1,
  replace: 2,
  phrase: 3,
  remove: 4,
  target: 5,
  append: 6,
}

/**
 * 一次性合并应用所有确定性无冲突补丁，供「修复全部 (N)」与 `/api/tags/analyze` 复用。
 * @param {string} text
 * @param {Array<{ id?: string, fix?: object }>} issues
 * @param {{ separator?: string }} [options]
 * @returns {{ text: string, count: number }}
 */
export function applyAllLintFixes(text, issues, options = {}) {
  const list = Array.isArray(issues)
    ? issues.filter((item) => item && item.fix && item.id !== 'model.strong_affinity')
    : []
  if (list.length === 0) return { text: String(text ?? ''), count: 0 }
  const ordered = [...list].sort(
    (a, b) => (FIX_KIND_ORDER[a.fix.kind] ?? 9) - (FIX_KIND_ORDER[b.fix.kind] ?? 9),
  )
  let current = String(text ?? '')
  let count = 0
  for (const issue of ordered) {
    const next = applyLintFix(current, issue.fix, options)
    if (next !== current) {
      current = next
      count += 1
    }
  }
  return { text: current, count }
}

/** 汇总最高级别：用于质检条配色（error > warning > info > ok）。 */
export function lintSeverity(issues) {
  const list = Array.isArray(issues) ? issues : []
  if (list.some((item) => item.level === 'error')) return 'error'
  if (list.some((item) => item.level === 'warning')) return 'warning'
  if (list.some((item) => item.level === 'info')) return 'info'
  return 'ok'
}

/** 分类展示名（中文），供悬浮胶囊使用。 */
export function tagCategoryLabel(cat) {
  switch (cat) {
    case TAG_CATEGORY.artist:
      return '画师'
    case TAG_CATEGORY.copyright:
      return '作品'
    case TAG_CATEGORY.character:
      return '角色'
    case TAG_CATEGORY.meta:
      return '元标签'
    case TAG_CATEGORY.photo:
      return '摄影'
    case TAG_CATEGORY.video:
      return '运镜'
    default:
      return '通用'
  }
}
