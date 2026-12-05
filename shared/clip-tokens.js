/**
 * CLIP BPE 分词（SDXL / SD1.5 文本编码器），纯 JS、零依赖、0 显存。
 *
 * 用途（Phase 2 §6.2）：SDXL 家族的文本编码器按 75 token 分块，第一块权重最高、
 * 越往后语义绑定越弱。这里在输入时就算出总 token 数与块位置，前端据此显示预算胶囊
 * 与 `clip.chunk_overflow` 提醒。
 *
 * 词表：`shared/data/clip-bpe.json`（由 `tools/gen-clip-bpe.py` 从官方
 * `openai/clip-vit-large-patch14` 导出，49,408 token / 48,894 合并规则）。
 * 与 Python `CLIPTokenizer` 的输出逐 id 对齐（`test/check-clip-tokens.mjs` 用基准 id 校验）。
 */

/** SDXL / SD1.5 文本编码器的单块 token 上限（含起止符）。 */
export const CLIP_CHUNK_SIZE = 75
/** 常规分块上限：超过 150（2 块）后尾部细节会被明显稀释。 */
export const CLIP_SOFT_LIMIT = 150

let cached = null

/**
 * 解析打包词表。`vocab` 用换行分隔、`merges` 用空格分隔，只为压缩体积。
 * @param {{ v: number, n: number, vocab: string, merges: string }} raw
 */
export function parseClipBpe(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('CLIP BPE 数据缺失')
  const tokens = String(raw.vocab ?? '').split('\n')
  if (!Number.isFinite(raw.n) || tokens.length !== raw.n) {
    throw new Error(`CLIP BPE 词表长度不匹配：${tokens.length} vs ${raw.n}`)
  }
  const encoder = new Map()
  for (let i = 0; i < tokens.length; i += 1) encoder.set(tokens[i], i)
  // merges 每项形如 `"a b"`（子词间一个空格），项之间用 \u001f 分隔；
  // 不能用空白重新切分，否则 `Ġ` 这类含空格的项会被拆坏。
  const ranks = new Map()
  const merges = String(raw.merges ?? '').split('\u001f')
  for (let i = 0; i < merges.length; i += 1) {
    const pair = merges[i]
    if (pair) ranks.set(pair, i)
  }
  const startId = encoder.get('<|startoftext|>') ?? 49406
  const endId = encoder.get('<|endoftext|>') ?? 49407
  return { encoder, ranks, startId, endId }
}

/** 懒加载并缓存（浏览器 / 测试环境都只解析一次）。 */
export function clipBpe(raw) {
  if (raw) return parseClipBpe(raw)
  if (cached) return cached
  throw new Error('请先调用 clipBpe(raw) 注入 CLIP BPE 数据')
}

/** 设置默认数据（宿主 / 前端加载词表后注入一次）。 */
export function loadClipBpe(raw) {
  cached = parseClipBpe(raw)
  return cached
}

/**
 * CLIP 的预分词：按官方正则切词，并把 gap 里的空白保留成词首前缀
 * （官方 tokenizer 的 `ByteLevel(add_prefix_space=False)` 会做同样的事）。
 *
 * 注意：这里保留**真实的空格字符**，不是 `Ġ`。词表里只有 `Ġ` 这一个
 * 转义 token，其余词条都是普通字符；把空格换成 `Ġ` 会让 `Ġwoman` 永不合并不出来。
 */
export function presplit(text) {
  const words = []
  const normalized = String(text ?? '').toLowerCase()
  // 与 CLIP 正则 `'s|'t|'re|'ve|'m|'ll|'d|[\p{L}]+|[\p{N}]|[^\s\p{L}\p{N}]+` 对齐
  const pattern = /'s|'t|'re|'ve|'m|'ll|'d|[\p{L}]+|[\p{N}]|[^\s\p{L}\p{N}]+/gu
  let lastEnd = 0
  for (const match of normalized.matchAll(pattern)) {
    const gap = normalized.slice(lastEnd, match.index)
    // CLIP 的词表不含空格开头项：空白只是分隔符，词形本身不带前缀，
    // 词尾统一由 `bpe()` 追加 `</w>`（官方 `_tokenize` 的结果即 `word</w>`）。
    void gap
    words.push(match[0])
    lastEnd = match.index + match[0].length
  }
  return words
}

/** 单个预分词单元的 BPE 合并，返回 token 串数组。 */
export function bpe(token, ranks) {
  // 词尾标记直接粘到最后一个字母上（`woman` → `w o m a n</w>`），与 OpenAI CLIP 的
  // BPE 实现一致：`n</w>` 再与前面的 `woma` 合并成 `woman</w>`。若把 `</w>` 当成
  // 独立 unit，`a</w>` / `woman</w>` 这类词表项永远合并不出来。
  const chars = [...token]
  const last = chars.length - 1
  let word = chars.map((ch, index) => (index === last ? `${ch}</w>` : ch))
  while (word.length > 1) {
    let best = null
    let bestRank = Infinity
    for (let i = 0; i < word.length - 1; i += 1) {
      const rank = ranks.get(`${word[i]} ${word[i + 1]}`)
      if (rank !== undefined && rank < bestRank) {
        bestRank = rank
        best = i
      }
    }
    if (best === null) break
    const merged = `${word[best]}${word[best + 1]}`
    const next = []
    for (let i = 0; i < word.length; i += 1) {
      if (i === best) {
        next.push(merged)
        i += 1
      } else {
        next.push(word[i])
      }
    }
    word = next
  }
  return word
}

/**
 * 完整编码：返回 token id 数组，含起止符（与 Python `encode()` 一致）。
 * @param {{ encoder: Map<string, number>, ranks: Map<string, number>, startId: number, endId: number }} bpeData
 * @param {string} text
 */
export function encodeClip(bpeData, text) {
  const ids = [bpeData.startId]
  for (const word of presplit(text)) {
    for (const piece of bpe(word, bpeData.ranks)) {
      const id = bpeData.encoder.get(piece)
      // 未知片段（极罕见）退回字节级未知 token，不让整句失配。
      ids.push(id ?? bpeData.encoder.get('<|endoftext|>') ?? 49407)
    }
  }
  ids.push(bpeData.endId)
  return ids
}

/**
 * 预算视图：供前端胶囊与质检提示使用。
 *
 * 模型侧实际切块是「每 75 token 一块，最后一块补齐」；`content` 是去掉起止符后
 * 用户内容的 token 数，`inChunk` 是当前内容落在第几 token，`chunks` 是编码器实际
 * 需要的块数（含起止符）。
 *
 * @param {number} tokenCount 含起止符的 token 总数
 * @param {{ chunkSize?: number, softLimit?: number }} [options]
 */
export function clipBudgetOf(tokenCount, options = {}) {
  const count = Number.isFinite(tokenCount) ? Math.max(0, Math.trunc(tokenCount)) : 0
  const chunkSize = Number.isFinite(options.chunkSize) && options.chunkSize > 0
    ? Math.trunc(options.chunkSize)
    : CLIP_CHUNK_SIZE
  const softLimit = Number.isFinite(options.softLimit) && options.softLimit > 0
    ? Math.trunc(options.softLimit)
    : CLIP_SOFT_LIMIT
  const chunks = Math.max(1, Math.ceil(count / chunkSize))
  // 去掉起止符后的「用户内容」规模，更贴近用户直觉。
  const content = Math.max(0, count - 2)
  return {
    count,
    content,
    chunks,
    chunkSize,
    inChunk: content === 0 ? 0 : ((content - 1) % chunkSize) + 1,
    firstChunkFull: content > chunkSize,
    // 软上限按内容计：75 内容 + 2 个起止符仍在首块内，不需要提醒。
    overflow: content > softLimit,
    tone: content > softLimit ? 'warn' : content > chunkSize ? 'info' : 'ok',
  }
}

/** 给质检器用的温和提醒：只在超过软上限时触发。 */
export function clipBudgetIssue(budget) {
  if (!budget || !budget.overflow) return null
  return {
    id: 'clip.chunk_overflow',
    level: 'info',
    message:
      `当前提示词约 ${budget.count} tokens，已跨 ${budget.chunks} 个 CLIP 75-token 块；`
      + '第 2 块之后主体绑定会变弱，建议把核心主体与关键风格前移，或精简尾部细节。',
    budget,
  }
}
