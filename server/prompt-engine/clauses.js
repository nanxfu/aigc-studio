/**
 * 提示词原子从句切分。
 */

export const MAX_PROMPT_CLAUSES = 24

/**
 * 将提示词拆分为原子从句，并保留精确 UTF-16 起止偏移。
 *
 * 偏移直接对齐编辑器正文（`from`/`to`），因此切分不能改动原文任何字符，
 * 只能跳过首尾空白与分隔符。
 */
export function splitPromptClauses(prompt, maxClauses = MAX_PROMPT_CLAUSES) {
  const text = String(prompt ?? '')
  if (!text.trim()) return []
  const limit = Number.isFinite(Number(maxClauses)) && Number(maxClauses) > 0
    ? Math.trunc(Number(maxClauses))
    : MAX_PROMPT_CLAUSES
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
    if (clauses.length >= limit) break
  }
  return clauses
}
