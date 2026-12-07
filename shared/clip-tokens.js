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
  const asciiBase = new Int32Array(128).fill(-1)
  const asciiEnd = new Int32Array(128).fill(-1)
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    encoder.set(tok, i)
    if (tok.length === 1) {
      const code = tok.charCodeAt(0)
      if (code < 128) asciiBase[code] = i
    } else if (tok.length === 5 && tok.endsWith('</w>')) {
      const code = tok.charCodeAt(0)
      if (code < 128) asciiEnd[code] = i
    }
  }
  // merges 每项形如 `"a b"`（子词间一个空格），项之间用 \u001f 分隔；
  // 不能用空白重新切分，否则 `Ġ` 这类含空格的项会被拆坏。
  const ranks = new Map()
  // 开放寻址定长 TypedArray 哈希表（131072 槽，负载因子 ~37%），避免 V8 Map 对 >2^30 整数分配 HeapNumber。
  // pairKeys 存 ((idA << 16) | idB) + 1（0 表示空槽）；pairVals 存 ((rank << 16) | mergedId) >>> 0。
  const tableSize = 131072
  const tableMask = tableSize - 1
  const pairKeys = new Uint32Array(tableSize)
  const pairVals = new Uint32Array(tableSize)
  const merges = String(raw.merges ?? '').split('\u001f')
  for (let i = 0; i < merges.length; i += 1) {
    const pair = merges[i]
    if (!pair) continue
    ranks.set(pair, i)
    const sp = pair.indexOf(' ')
    if (sp > 0) {
      const left = pair.slice(0, sp)
      const right = pair.slice(sp + 1)
      const idA = encoder.get(left)
      const idB = encoder.get(right)
      const mergedId = encoder.get(left + right)
      if (idA !== undefined && idB !== undefined && mergedId !== undefined) {
        const key = (((idA << 16) | idB) + 1) >>> 0
        let slot = (Math.imul(key, 2654435761) >>> 15) & tableMask
        while (pairKeys[slot] !== 0) slot = (slot + 1) & tableMask
        pairKeys[slot] = key
        pairVals[slot] = ((i << 16) | mergedId) >>> 0
      }
    }
  }
  const startId = encoder.get('<|startoftext|>') ?? 49406
  const endId = encoder.get('<|endoftext|>') ?? 49407
  return { encoder, ranks, pairKeys, pairVals, tableMask, asciiBase, asciiEnd, startId, endId }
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
const PRESPLIT_RE = /'s|'t|'re|'ve|'m|'ll|'d|[\p{L}]+|[\p{N}]|[^\s\p{L}\p{N}]+/gu

// 复用的静态双链表缓冲区，单线程同步执行内零堆分配。
let bpeCap = 64
let bpeSym = new Int32Array(bpeCap)
let bpePrev = new Int32Array(bpeCap)
let bpeNext = new Int32Array(bpeCap)
let bpeAlive = new Uint8Array(bpeCap)

function ensureBpeScratch(n) {
  if (n <= bpeCap) return
  let cap = bpeCap
  while (cap < n) cap *= 2
  bpeCap = cap
  bpeSym = new Int32Array(cap)
  bpePrev = new Int32Array(cap)
  bpeNext = new Int32Array(cap)
  bpeAlive = new Uint8Array(cap)
}

export function presplit(text) {
  const words = []
  const normalized = String(text ?? '').toLowerCase()
  PRESPLIT_RE.lastIndex = 0
  let match = PRESPLIT_RE.exec(normalized)
  while (match !== null) {
    words.push(match[0])
    match = PRESPLIT_RE.exec(normalized)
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
function encodeWordFast(word, bpeData, ids) {
  const { encoder, pairKeys, pairVals, tableMask, asciiBase, asciiEnd, endId } = bpeData
  // 快路径：纯 BMP/ASCII 字符直接按 codeUnit 映射，含代理对时退回码点遍历。
  let n = 0
  const len = word.length
  let hasSurrogate = false
  for (let i = 0; i < len; i += 1) {
    const c = word.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdfff) {
      hasSurrogate = true
      break
    }
  }
  if (!hasSurrogate) {
    if (len === 0) return
    if (len === 1) {
      const c = word.charCodeAt(0)
      const id = c < 128 ? asciiEnd[c] : (encoder.get(`${word}</w>`) ?? -1)
      ids.push(id >= 0 ? id : endId)
      return
    }
    ensureBpeScratch(len)
    n = len
    const last = len - 1
    for (let i = 0; i < len; i += 1) {
      const c = word.charCodeAt(i)
      let id
      if (i === last) {
        id = c < 128 ? asciiEnd[c] : (encoder.get(`${word[i]}</w>`) ?? -1)
      } else {
        id = c < 128 ? asciiBase[c] : (encoder.get(word[i]) ?? -1)
      }
      bpeSym[i] = id
      bpePrev[i] = i - 1
      bpeNext[i] = i + 1 < len ? i + 1 : -1
      bpeAlive[i] = 1
    }
  } else {
    const chars = [...word]
    n = chars.length
    if (n === 0) return
    if (n === 1) {
      const id = encoder.get(`${chars[0]}</w>`)
      ids.push(id ?? endId)
      return
    }
    ensureBpeScratch(n)
    const last = n - 1
    for (let i = 0; i < n; i += 1) {
      const id = encoder.get(i === last ? `${chars[i]}</w>` : chars[i])
      bpeSym[i] = id ?? -1
      bpePrev[i] = i - 1
      bpeNext[i] = i + 1 < n ? i + 1 : -1
      bpeAlive[i] = 1
    }
  }

  // 静态双链表合并：开放寻址 Uint32Array 查表（零 HeapNumber / 零字符串拼接）
  let active = n
  while (active > 1) {
    let bestPos = -1
    let bestRank = 0x7fffffff
    let bestMerged = -1
    for (let i = 0; i !== -1; i = bpeNext[i]) {
      const j = bpeNext[i]
      if (j === -1) break
      const idA = bpeSym[i]
      const idB = bpeSym[j]
      if (idA < 0 || idB < 0) continue
      const key = (((idA << 16) | idB) + 1) >>> 0
      let slot = (Math.imul(key, 2654435761) >>> 15) & tableMask
      let k = pairKeys[slot]
      while (k !== 0 && k !== key) {
        slot = (slot + 1) & tableMask
        k = pairKeys[slot]
      }
      if (k === key) {
        const packed = pairVals[slot]
        const rank = packed >>> 16
        if (rank < bestRank) {
          bestRank = rank
          bestPos = i
          bestMerged = packed & 0xffff
        }
      }
    }
    if (bestPos === -1) break
    const right = bpeNext[bestPos]
    const after = bpeNext[right]
    bpeSym[bestPos] = bestMerged
    bpeNext[bestPos] = after
    if (after !== -1) bpePrev[after] = bestPos
    bpeAlive[right] = 0
    active -= 1
  }

  for (let i = 0; i !== -1; i = bpeNext[i]) {
    const id = bpeSym[i]
    ids.push(id >= 0 ? id : endId)
  }
}

export function encodeClip(bpeData, text) {
  return encodeClipWithBoundaries(bpeData, text).ids
}

/**
 * 完整编码并记录 CLIP 75 / 150 / ... token 物理分块边界在原文中的 UTF-16 字符偏移。
 * 供 CodeMirror 6 行内淡灰标尺渲染（不占字符偏移、不影响复制）。
 *
 * @param {{ encoder: Map<string, number>, ranks: Map<string, number>, startId: number, endId: number }} bpeData
 * @param {string} text
 * @param {{ chunkSize?: number, maxBoundaries?: number }} [options]
 * @returns {{ ids: number[], boundaries: number[] }}
 */
export function encodeClipWithBoundaries(bpeData, text, options = {}) {
  const chunkSize =
    Number.isFinite(options.chunkSize) && options.chunkSize > 0
      ? Math.trunc(options.chunkSize)
      : CLIP_CHUNK_SIZE
  const maxBoundaries =
    Number.isFinite(options.maxBoundaries) && options.maxBoundaries > 0
      ? Math.trunc(options.maxBoundaries)
      : 6
  const raw = String(text ?? '')
  const ids = [bpeData.startId]
  const boundaries = []
  const normalized = raw.toLowerCase()
  let nextThreshold = chunkSize
  PRESPLIT_RE.lastIndex = 0
  if (bpeData.pairKeys) {
    let match = PRESPLIT_RE.exec(normalized)
    while (match !== null) {
      encodeWordFast(match[0], bpeData, ids)
      const contentCount = ids.length - 1
      while (contentCount > nextThreshold && boundaries.length < maxBoundaries) {
        boundaries.push(Math.min(raw.length, match.index))
        nextThreshold += chunkSize
      }
      match = PRESPLIT_RE.exec(normalized)
    }
  } else {
    let match = PRESPLIT_RE.exec(normalized)
    while (match !== null) {
      for (const piece of bpe(match[0], bpeData.ranks)) {
        const id = bpeData.encoder.get(piece)
        ids.push(id ?? bpeData.encoder.get('<|endoftext|>') ?? 49407)
      }
      const contentCount = ids.length - 1
      while (contentCount > nextThreshold && boundaries.length < maxBoundaries) {
        boundaries.push(Math.min(raw.length, match.index))
        nextThreshold += chunkSize
      }
      match = PRESPLIT_RE.exec(normalized)
    }
  }
  ids.push(bpeData.endId)
  return { ids, boundaries }
}

/**
 * 预算视图：供前端胶囊与质检提示使用。
 *
 * 模型侧实际切块是「每 75 token 一块，最后一块补齐」；`content` 是去掉起止符后
 * 用户内容的 token 数，`inChunk` 是当前内容落在第几 token，`chunks` 是编码器实际
 * 需要的块数（含起止符）。
 *
 * @param {number} tokenCount 含起止符的 token 总数
 * @param {{ chunkSize?: number, softLimit?: number, boundaries?: number[] }} [options]
 */
export function clipBudgetOf(tokenCount, options = {}) {
  const count = Number.isFinite(tokenCount) ? Math.max(0, Math.trunc(tokenCount)) : 0
  const chunkSize = Number.isFinite(options.chunkSize) && options.chunkSize > 0
    ? Math.trunc(options.chunkSize)
    : CLIP_CHUNK_SIZE
  const softLimit = Number.isFinite(options.softLimit) && options.softLimit > 0
    ? Math.trunc(options.softLimit)
    : CLIP_SOFT_LIMIT
  const boundaries = Array.isArray(options.boundaries)
    ? options.boundaries
        .filter((n) => Number.isFinite(Number(n)) && Number(n) >= 0)
        .map((n) => Math.trunc(Number(n)))
    : []
  const chunks = Math.max(1, Math.ceil(count / chunkSize))
  // 去掉起止符后的「用户内容」规模，更贴近用户直觉。
  const content = Math.max(0, count - 2)
  return {
    count,
    content,
    chunks,
    chunkSize,
    boundaries,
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
