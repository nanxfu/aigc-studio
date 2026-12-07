// 提示词输入框的标签感知纯逻辑：光标处片段、联想插入、已输入标签切分。
//
// 分工：shared/prompt-linter.js 判断「这段提示词有什么问题」；
// 这里判断「光标正在写哪个词」「插入候选后文本与光标停在哪」。两者都不碰 DOM。

import { isCjkText, normalizeTagKey } from '../../shared/tag-lexicon.js'

const NATURAL_LEADING_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'is',
  'are',
  'was',
  'were',
  'that',
  'this',
])

/**
 * 光标处片段的边界。
 *
 * - 默认（Danbooru 标签串）：以英文逗号 / 换行为界；
 * - `natural`（写实 / FLUX 等自然语言模型）：句内词以空白、逗号、句号等为界，
 *   否则写连贯英文时永远命中「整句」，联想会静默失效。
 */
export function caretToken(text, caret, options = {}) {
  const natural = options.style === 'natural'
  const value = String(text ?? '')
  const position = Number.isFinite(caret)
    ? Math.max(0, Math.min(value.length, caret))
    : value.length
  const isBoundary = natural
    ? (ch) => /[\s,，。.!?;；:：\n]/.test(ch)
    : (ch) => ch === ',' || ch === '\n' || ch === '，'
  let start = position
  while (start > 0 && !isBoundary(value[start - 1])) {
    start -= 1
  }
  let end = position
  while (end < value.length && !isBoundary(value[end])) {
    end += 1
  }
  // 片段里已经有权重语法（`(tag:1.2)`）时不再联想，避免把权重当成词的一部分。
  const raw = value.slice(start, end)
  if (/:\s*-?\d/.test(raw)) return null
  // 前缀空白不属于片段本身：`1girl, |seraf` 的起点应是 `s`，否则插入时会多出一个空格。
  let tagStart = start
  while (tagStart < position && /\s/.test(value[tagStart])) tagStart += 1
  const query = value.slice(tagStart, position).trim()
  return { start: tagStart, end, query, raw, tagStart, tagEnd: end, natural }
}

/**
 * 光标处的候选窗口列表（从长到短）：
 * - `danbooru` 模式：单元素 `[caretToken]`（逗号之间天然支持多词）；
 * - `natural` 模式：从当前词向前回溯最多 `maxWords` 个同语种词（遇标点或中英切换即停，跳过常见英文虚词开头），
 *   让写实/自然语言模型也能命中多词短语（如 `rim light`、`shallow depth of field`、`黑色 连裤袜`），
 *   无多词命中时自动退回最后一个词。
 */
export function caretTokenCandidates(text, caret, options = {}) {
  const base = caretToken(text, caret, options)
  if (!base) return []
  if (!base.natural || !base.query) return [{ ...base, wordCount: 1 }]

  const value = String(text ?? '')
  const position = Number.isFinite(caret)
    ? Math.max(0, Math.min(value.length, caret))
    : value.length
  const maxWords =
    Number.isFinite(options.maxWords) && options.maxWords >= 1
      ? Math.min(6, Math.floor(options.maxWords))
      : 4
  const isClauseBoundary = (ch) => /[,，。.!?;；:：\n]/.test(ch)
  const baseIsCjk = isCjkText(base.query)

  const wordStarts = [base.start]
  let cursor = base.start
  while (wordStarts.length < maxWords && cursor > 0) {
    let ws = cursor
    while (ws > 0 && /[ \t]/.test(value[ws - 1])) ws -= 1
    if (ws === cursor || ws === 0 || isClauseBoundary(value[ws - 1])) break
    let wStart = ws
    while (wStart > 0 && !/[\s,，。.!?;；:：\n]/.test(value[wStart - 1])) {
      wStart -= 1
    }
    const word = value.slice(wStart, ws)
    if (!word || /:\s*-?\d/.test(word) || isCjkText(word) !== baseIsCjk) break
    wordStarts.push(wStart)
    cursor = wStart
  }

  const candidates = []
  for (let i = wordStarts.length - 1; i >= 1; i -= 1) {
    const start = wordStarts[i]
    if (typeof start !== 'number') continue
    const raw = value.slice(start, base.end)
    if (/:\s*-?\d/.test(raw)) continue
    const query = value.slice(start, position).trim()
    if (!query) continue
    if (!baseIsCjk) {
      const firstWord = query.split(/\s+/)[0]?.toLowerCase() ?? ''
      if (NATURAL_LEADING_STOPWORDS.has(firstWord)) continue
    }
    candidates.push({
      start,
      end: base.end,
      query,
      raw,
      tagStart: start,
      tagEnd: base.end,
      natural: true,
      wordCount: i + 1,
    })
  }
  candidates.push({ ...base, wordCount: 1 })
  return candidates
}

/**
 * 把候选标签插入光标处，替换正在输入的片段，并补一个逗号。
 */
export function applyTagInsert(text, token, tag, options = {}) {
  const value = String(text ?? '')
  const word = normalizeTagKey(tag)
  if (!word) return { text: value, caret: value.length }
  const natural = options.style === 'natural'
  const rendered = natural ? word.replace(/_/g, ' ') : word
  const start = Math.max(0, Math.min(value.length, token?.start ?? value.length))
  const end = Math.max(start, Math.min(value.length, token?.end ?? start))
  const before = value.slice(0, start)
  const after = value.slice(end)
  // 片段起点会吃掉逗号后的空格，所以这里要按「前一个字符是空白」补一个分隔空格：
  // `1girl, black,|seraf` → `1girl, black, serafuku, `，而不是粘在逗号后面。
  const lead = before === '' || /\s$/.test(before) ? '' : ' '
  if (natural) {
    // 句中插入不补逗号：`a woman in a| dress` → `a woman in a rim light dress`。
    // 只有原本就是句末（后面没有内容）时才补一个逗号，方便继续写下一句。
    if (after.trim() === '') {
      const next = `${before}${lead}${rendered}, `
      return { text: next, caret: next.length }
    }
    const tail = /^\s/.test(after) ? after : ` ${after}`
    const next = `${before}${lead}${rendered}${tail}`
    return { text: next, caret: before.length + lead.length + rendered.length }
  }
  const next = `${before}${lead}${rendered}, ${after.replace(/^\s+/, '')}`
  return { text: next, caret: before.length + lead.length + rendered.length + 2 }
}

/**
 * 已完成的标签切分：供悬停释义与强弱胶囊使用。
 * 返回 [{ tag, text, start, end, weight }]。
 */
export function promptTagTokens(text) {
  const value = String(text ?? '')
  const tokens = []
  let start = 0
  for (let i = 0; i <= value.length; i += 1) {
    const atEnd = i === value.length
    const ch = atEnd ? ',' : value[i]
    if (ch !== ',' && ch !== '\n' && ch !== '，') continue
    const raw = value.slice(start, i)
    const trimmed = raw.trim()
    start = i + 1
    if (!trimmed) continue
    const tag = normalizeTagKey(
      trimmed.replace(/[()[\]{}]/g, ' ').replace(/:\s*-?\d+(?:\.\d+)?/g, ' '),
    )
    if (!tag) continue
    const weightMatch = /:\s*(-?\d+(?:\.\d+)?)\s*[)\]]?\s*$/.exec(trimmed)
    tokens.push({
      tag,
      text: trimmed,
      start,
      end: i,
      weight: weightMatch ? Number(weightMatch[1]) : null,
    })
  }
  return tokens
}

/** 建议列表的键盘导航：返回下一个索引（循环）。 */
export function nextSuggestionIndex(current, length, delta) {
  if (!Number.isFinite(length) || length <= 0) return -1
  const base = Number.isFinite(current) && current >= 0 ? current : -1
  const next = base + delta
  if (next < 0) return length - 1
  if (next >= length) return 0
  return next
}
