/**
 * L1 词库索引：Danbooru 标签 / 中文译名 / 摄影术语的本地检索。
 *
 * 数据来自 `shared/data/tag-lexicon.v1.json`（由 `tools/build-tag-lexicon.mjs` 生成）：
 *   [tag, cat, postCount, [zh...], [alias...], anchor]
 *
 * 设计约束（见 docs/plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md §3）：
 *  - 纯函数、零外部依赖，前后端同源（Host 路由与浏览器 Worker 共用同一份实现）；
 *  - 构建一次索引后，单次检索 < 5ms：英文前缀走二分查找，中文 / 别名 / 拼音走哈希表；
 *  - 排序 = 匹配类型权重 + 热度 log + 当前模型亲和度（L3），模型切换后无需重建索引。
 */

/** 分类编码（与构建脚本一致）。 */
export const TAG_CATEGORY = Object.freeze({
  general: 0,
  artist: 1,
  copyright: 3,
  character: 4,
  meta: 5,
  photo: 6,
  video: 7,
})

export const TAG_CATEGORY_NAME = Object.freeze({
  0: 'general',
  1: 'artist',
  3: 'copyright',
  4: 'character',
  5: 'meta',
  6: 'photo',
  7: 'video',
})

/** 匹配类型权重：精确 > 中文精确 > 别名 > 前缀 > 拼音 > 包含。 */
const MATCH_WEIGHT = Object.freeze({
  exact: 1,
  zhExact: 0.96,
  alias: 0.9,
  prefix: 0.78,
  zhPrefix: 0.74,
  pinyin: 0.7,
  multiWord: 0.72,
  contains: 0.55,
  zhContains: 0.5,
  aliasPrefix: 0.62,
  word: 0.7,
  wordPrefix: 0.58,
})

const MATCH_NAMES = [
  'exact',
  'zhExact',
  'alias',
  'prefix',
  'zhPrefix',
  'pinyin',
  'multiWord',
  'contains',
  'zhContains',
  'aliasPrefix',
  'word',
  'wordPrefix',
]
const MATCH_CODE = Object.freeze(Object.fromEntries(MATCH_NAMES.map((name, i) => [name, i])))
const MATCH_WEIGHT_ARR = Float32Array.from(MATCH_NAMES, (name) => MATCH_WEIGHT[name])

const MYERS_PEQ = new Uint32Array(128)
const DP_PREV = new Uint8Array(128)
const DP_CURR = new Uint8Array(128)

/** Myers 位并行 / Ukkonen 带状编辑距离（零堆分配），供 SymSpell 校验使用。 */
function editDistanceFast(left, right, limit = 2) {
  const m = left.length
  const n = right.length
  if (m === 0) return n <= limit ? n : limit + 1
  if (n === 0) return m <= limit ? m : limit + 1
  if (m - n > limit || n - m > limit) return limit + 1
  if (left === right) return 0
  if (m <= 31) {
    let ascii = true
    for (let i = 0; i < m; i += 1) {
      if (left.charCodeAt(i) >= 128) {
        ascii = false
        break
      }
    }
    if (ascii) {
      for (let i = 0; i < m; i += 1) MYERS_PEQ[left.charCodeAt(i)] |= 1 << i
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
      for (let i = 0; i < m; i += 1) MYERS_PEQ[left.charCodeAt(i)] = 0
      return score <= limit ? score : limit + 1
    }
  }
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
      const val = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub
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

/** 将数组/Map 桶按 counts[id] 降序固化为紧凑 Uint32Array（去重）。 */
function packSortedIdBuckets(rawMap, counts) {
  const packed = new Map()
  for (const [k, list] of rawMap) {
    if (list.length > 1) {
      list.sort((a, b) => counts[b] - counts[a])
      let write = 1
      for (let i = 1; i < list.length; i += 1) {
        if (list[i] !== list[write - 1]) list[write++] = list[i]
      }
      list.length = write
    }
    packed.set(k, Uint32Array.from(list))
  }
  return packed
}

/** 标签归一：小写、空白与下划线/连字符统一成下划线。 */
export function normalizeTagKey(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[_.,;:]+|[_.,;:]+$/g, '')
}

/** 展示用归一：下划线 → 空格（`natural` 模型里读起来更自然）。 */
export function displayTag(raw) {
  return normalizeTagKey(raw).replace(/_/g, ' ')
}

/** 是否含中日韩字符。 */
export function isCjkText(raw) {
  return /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(String(raw ?? ''))
}

/**
 * 把一行紧凑数据展开成词条对象。
 * @param {unknown[]} row
 */
export function expandLexiconRow(row) {
  if (!Array.isArray(row) || typeof row[0] !== 'string') return null
  const tag = normalizeTagKey(row[0])
  if (!tag) return null
  const cat = Number.isFinite(row[1]) ? Number(row[1]) : TAG_CATEGORY.general
  const count = Number.isFinite(row[2]) ? Number(row[2]) : 0
  const zh = Array.isArray(row[3])
    ? row[3].filter((value) => typeof value === 'string' && value)
    : []
  const aliases = Array.isArray(row[4])
    ? row[4].map((value) => normalizeTagKey(value)).filter((value) => value && value !== tag)
    : []
  const anchor = row[5] === 'p' ? 'photo' : row[5] === 'v' ? 'video' : ''
  return { tag, cat, count, zh, aliases, anchor }
}

/** 拉丁字符归一：`é` → `e`，方便拼音 / 英文模糊匹配。 */
function foldLatin(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

/**
 * 拼音键：整词全拼与首字母。`pinyinMap` 是 汉字 → 无声调拼音 的表。
 * 返回 `{ full, initials }`，含非汉字时返回 null。
 */
export function pinyinKeysOf(text, pinyinMap) {
  const value = String(text ?? '').trim()
  if (!value || !pinyinMap) return null
  let full = ''
  let initials = ''
  for (const char of value) {
    if (/\s/.test(char)) continue
    if (!/[\u3400-\u9fff]/.test(char)) return null
    const reading = pinyinMap[char]
    if (!reading) return null
    full += reading
    initials += reading[0]
  }
  return full ? { full, initials } : null
}

/** 热度归一：[0, 1]，log 压缩避免头部标签霸榜。 */
function popularityScore(count) {
  if (!Number.isFinite(count) || count <= 0) return 0
  return Math.min(1, Math.log10(count + 1) / 7)
}

/**
 * 构建检索索引。
 *
 * @param {{
 *   rows: unknown[][],
 *   pinyin?: Record<string, string>,
 *   affinity?: { strong?: Record<string, number>, weak?: string[] },
 * }} input
 */
export function createTagIndex(input = {}) {
  const rows = Array.isArray(input.rows) ? input.rows : []
  const pinyinMap = input.pinyin && typeof input.pinyin === 'object' ? input.pinyin : null
  const strong =
    input.affinity && typeof input.affinity.strong === 'object' && input.affinity.strong
      ? input.affinity.strong
      : {}
  const weak = new Set(
    input.affinity && Array.isArray(input.affinity.weak)
      ? input.affinity.weak.map((value) => normalizeTagKey(value)).filter(Boolean)
      : [],
  )

  const entries = []
  const byTag = new Map()
  const byTagId = new Map()
  const byZhRaw = new Map()
  const byPinyinRaw = new Map()
  const byAliasRaw = new Map()
  const byWordRaw = new Map()
  const zhBigramRaw = new Map()
  const sortedKeys = []
  const sortedZhKeys = []
  const sortedPinyinKeys = []
  const sortedAliasKeys = []
  const sortedWords = []

  for (const row of rows) {
    const entry = expandLexiconRow(row)
    if (!entry) continue
    if (byTag.has(entry.tag)) continue
    const affinity = Number.isFinite(strong[entry.tag])
      ? strong[entry.tag]
      : Number.isFinite(strong[entry.tag.replace(/_/g, ' ')])
        ? strong[entry.tag.replace(/_/g, ' ')]
        : 0
    entry.affinity = affinity
    entry.weak = weak.has(entry.tag)
    const id = entries.length
    entries.push(entry)
    byTag.set(entry.tag, entry)
    byTagId.set(entry.tag, id)
    sortedKeys.push(entry.tag)

    for (const value of entry.zh) {
      const key = String(value).trim()
      if (!key) continue
      const list = byZhRaw.get(key)
      if (list) list.push(id)
      else {
        byZhRaw.set(key, [id])
        sortedZhKeys.push(key)
      }
      // 中文 2-gram 倒排桶：用于 O(1) 中缀查词，消灭全表 sortedZhKeys.includes()
      if (key.length >= 2) {
        for (let i = 0; i < key.length - 1; i += 1) {
          const bg = key.slice(i, i + 2)
          const bucket = zhBigramRaw.get(bg)
          if (bucket) bucket.push(id)
          else zhBigramRaw.set(bg, [id])
        }
      }
      const keys = pinyinKeysOf(key, pinyinMap)
      if (keys) {
        for (const candidate of [keys.initials, keys.full]) {
          const bucket = byPinyinRaw.get(candidate)
          if (bucket) bucket.push(id)
          else {
            byPinyinRaw.set(candidate, [id])
            sortedPinyinKeys.push(candidate)
          }
        }
      }
    }

    const words = entry.tag.split('_')
    for (let position = 0; position < words.length; position += 1) {
      const word = words[position]
      if (word.length < 3) continue
      // 低 1 位存是否首位词（position === 0 ? 1 : 0），高 31 位存 id
      const packed = (id << 1) | (position === 0 ? 1 : 0)
      const list = byWordRaw.get(word)
      if (list) list.push(packed)
      else {
        byWordRaw.set(word, [packed])
        sortedWords.push(word)
      }
    }

    for (const alias of entry.aliases) {
      const list = byAliasRaw.get(alias)
      if (list) list.push(id)
      else {
        byAliasRaw.set(alias, [id])
        sortedAliasKeys.push(alias)
      }
    }
  }

  // SoA 扁平数组存储
  const total = entries.length
  const tags = new Array(total)
  const counts = new Uint32Array(total)
  const cats = new Uint8Array(total)
  const anchors = new Uint8Array(total)
  const weakFlags = new Uint8Array(total)
  const popScores = new Float32Array(total)
  const affinities = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    const e = entries[i]
    tags[i] = e.tag
    counts[i] = e.count > 0 ? e.count : 0
    cats[i] = e.cat
    anchors[i] = e.anchor === 'photo' ? 1 : e.anchor === 'video' ? 2 : 0
    weakFlags[i] = e.weak ? 1 : 0
    popScores[i] = popularityScore(e.count) * 0.35
    affinities[i] = e.affinity
  }

  // 全部倒排桶按 counts 降序预排并固化为紧凑 Uint32Array
  const byZh = packSortedIdBuckets(byZhRaw, counts)
  const byPinyin = packSortedIdBuckets(byPinyinRaw, counts)
  const byAlias = packSortedIdBuckets(byAliasRaw, counts)
  const zhBigrams = packSortedIdBuckets(zhBigramRaw, counts)
  let enTrigrams = null
  function ensureEnTrigrams() {
    if (enTrigrams) return enTrigrams
    const rawMap = new Map()
    const order = new Uint32Array(total)
    for (let i = 0; i < total; i += 1) order[i] = i
    order.sort((a, b) => counts[b] - counts[a])
    for (let idx = 0; idx < total; idx += 1) {
      const id = order[idx]
      const tagStr = tags[id]
      if (tagStr.length < 3) continue
      for (let i = 0; i <= tagStr.length - 3; i += 1) {
        const tg = tagStr.slice(i, i + 3)
        let arr = rawMap.get(tg)
        if (!arr) rawMap.set(tg, [id])
        else if (arr.length < 256 && arr[arr.length - 1] !== id) arr.push(id)
      }
    }
    enTrigrams = new Map()
    for (const [k, arr] of rawMap) enTrigrams.set(k, Uint32Array.from(arr))
    return enTrigrams
  }
  const byWord = new Map()
  for (const [word, list] of byWordRaw) {
    if (list.length > 1) list.sort((a, b) => counts[b >>> 1] - counts[a >>> 1])
    byWord.set(word, Uint32Array.from(list))
  }

  sortedKeys.sort()
  sortedZhKeys.sort()
  sortedPinyinKeys.sort()
  sortedAliasKeys.sort()
  sortedWords.sort()
  // 排序后的英文键直接映射到 tagId，避免热循环内重复 byTag.get()
  const sortedKeyIds = new Uint32Array(sortedKeys.length)
  for (let i = 0; i < sortedKeys.length; i += 1) {
    sortedKeyIds[i] = byTagId.get(sortedKeys[i])
  }

  // 预分配查询去重与命中缓冲（彻底消除每次 search 的 new Map()）
  const visitedStamp = new Uint32Array(total)
  const hitScore = new Float32Array(total)
  const hitMatch = new Uint8Array(total)
  const hitIds = new Int32Array(Math.max(64, Math.min(total, 4096)))
  let queryStamp = 0

  /** 严格前缀区间：返回 [start, end)。 */
  function rangeOf(keys, prefix) {
    let lo = 0
    let hi = keys.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (keys[mid] < prefix) lo = mid + 1
      else hi = mid
    }
    const start = lo
    let end = start
    while (end < keys.length && keys[end].startsWith(prefix)) end += 1
    return [start, end]
  }

  /**
   * 词库内查找（用于质检 / 悬浮释义）。
   * @param {string} raw
   * @returns {{entry: object, match: string}|null}
   */
  function lookup(raw) {
    const key = normalizeTagKey(raw)
    if (!key) return null
    const aliased = byAlias.get(key)
    if (aliased && aliased.length > 0) return { entry: entries[aliased[0]], match: 'alias' }
    const exactId = byTagId.get(key)
    if (exactId !== undefined) return { entry: entries[exactId], match: 'exact' }
    const zh = byZh.get(String(raw ?? '').trim())
    if (zh && zh.length > 0) return { entry: entries[zh[0]], match: 'zhExact' }
    return null
  }

  // SymSpell 对称删除索引（静态数据结构，首次 suggestTypo 时按需构建一次）
  let symDeletes = null
  const symSeenStamp = new Uint32Array(total)
  let symStamp = 0

  function ensureSymSpell() {
    if (symDeletes) return symDeletes
    const rawDel = new Map()
    const pushDel = (delKey, id) => {
      let arr = rawDel.get(delKey)
      if (!arr) {
        rawDel.set(delKey, [id])
      } else if (arr.length < 6 && arr[arr.length - 1] !== id) {
        arr.push(id)
      }
    }
    // 按热度降序插入，保证每个 delete 桶天然保留 Top-6 高频词
    const order = new Uint32Array(total)
    for (let i = 0; i < total; i += 1) order[i] = i
    order.sort((a, b) => counts[b] - counts[a])
    const max2Del = total <= 2000 ? total : Math.min(total, 4000)
    for (let idx = 0; idx < total; idx += 1) {
      const id = order[idx]
      const tag = tags[id]
      const len = tag.length
      if (len < 4 || len > 24) continue
      const do2 = idx < max2Del && len <= 18
      for (let i = 0; i < len; i += 1) {
        const d1 = tag.slice(0, i) + tag.slice(i + 1)
        pushDel(d1, id)
        if (do2) {
          for (let j = i; j < d1.length; j += 1) {
            pushDel(d1.slice(0, j) + d1.slice(j + 1), id)
          }
        }
      }
    }
    symDeletes = new Map()
    for (const [k, arr] of rawDel) {
      symDeletes.set(k, Uint32Array.from(arr))
    }
    return symDeletes
  }

  /** SymSpell + Myers 位并行拼写纠错：O(1) 哈希命中，零 search 排序开销。 */
  function suggestTypo(rawKey, maxDist = 2) {
    const key = String(rawKey ?? '')
    const len = key.length
    if (len < 4 || total === 0) return null
    const dict = ensureSymSpell()
    symStamp += 1
    if (symStamp === 0xffffffff) {
      symSeenStamp.fill(0)
      symStamp = 1
    }
    const stamp = symStamp
    let bestId = -1
    let bestScore = -1

    const testBucket = (bucket) => {
      if (!bucket) return
      for (let k = 0; k < bucket.length; k += 1) {
        const id = bucket[k]
        if (symSeenStamp[id] === stamp) continue
        symSeenStamp[id] = stamp
        const cand = tags[id]
        if (cand === key) continue
        const dist = editDistanceFast(key, cand, maxDist)
        if (dist > maxDist) continue
        const cnt = counts[id]
        const score = (3 - dist) * 1000 + (cnt > 0 ? Math.log10(cnt) : 0)
        if (score > bestScore) {
          bestScore = score
          bestId = id
        }
      }
    }

    // 1) 先跑 1-delete 通道：若已找到编辑距离为 1 的近邻（bestScore >= 2000），直接返回，跳过 O(L^2) 2-delete
    testBucket(dict.get(key))
    const d1List = maxDist >= 2 && len <= 22 ? new Array(len) : null
    for (let i = 0; i < len; i += 1) {
      const d1 = key.slice(0, i) + key.slice(i + 1)
      if (d1List) d1List[i] = d1
      const exact1 = byTagId.get(d1)
      if (exact1 !== undefined && symSeenStamp[exact1] !== stamp) {
        symSeenStamp[exact1] = stamp
        const cnt = counts[exact1]
        const score = 2000 + (cnt > 0 ? Math.log10(cnt) : 0)
        if (score > bestScore) {
          bestScore = score
          bestId = exact1
        }
      }
      testBucket(dict.get(d1))
    }
    if (bestScore < 2000 && d1List) {
      for (let i = 0; i < len; i += 1) {
        const d1 = d1List[i]
        for (let j = i; j < d1.length; j += 1) {
          const d2 = d1.slice(0, j) + d1.slice(j + 1)
          const exact2 = byTagId.get(d2)
          if (exact2 !== undefined && symSeenStamp[exact2] !== stamp) {
            symSeenStamp[exact2] = stamp
            const cnt = counts[exact2]
            const score = 1000 + (cnt > 0 ? Math.log10(cnt) : 0)
            if (score > bestScore) {
              bestScore = score
              bestId = exact2
            }
          }
          testBucket(dict.get(d2))
        }
      }
    }
    if (bestId < 0) return null
    return { tag: tags[bestId], zh: entries[bestId].zh, score: bestScore }
  }

  /**
   * 联想检索。
   *
   * @param {string} query 用户正在输入的片段（中文 / 英文 / 拼音）
   * @param {{
   *   limit?: number,
   *   style?: 'danbooru'|'natural'|'',
   *   minScore?: number,
   *   affinity?: { strong?: Record<string, number>, weak?: string[] },
   * }} [options]
   * @returns {Array<{tag: string, zh: string[], cat: number, count: number, match: string,
   *   score: number, affinity: number, weak: boolean}>}
   */
  function search(query, options = {}) {
    const raw = String(query ?? '').trim()
    if (!raw || total === 0) return []
    const limit =
      Number.isFinite(options.limit) && options.limit > 0
        ? Math.min(50, Math.floor(options.limit))
        : 12
    const minScore = Number.isFinite(options.minScore) ? options.minScore : 0

    queryStamp += 1
    if (queryStamp === 0xffffffff) {
      visitedStamp.fill(0)
      queryStamp = 1
    }
    const stamp = queryStamp
    let hitCount = 0
    const maxHits = hitIds.length

    function addId(id, matchCode) {
      const score = MATCH_WEIGHT_ARR[matchCode] + popScores[id] + affinities[id] * 0.55
      if (visitedStamp[id] !== stamp) {
        if (hitCount >= maxHits) return
        visitedStamp[id] = stamp
        hitScore[id] = score
        hitMatch[id] = matchCode
        hitIds[hitCount++] = id
      } else if (score > hitScore[id]) {
        hitScore[id] = score
        hitMatch[id] = matchCode
      } else if (hitMatch[id] !== matchCode) {
        hitMatch[id] = matchCode
      }
    }

    const key = normalizeTagKey(raw)
    const cjk = isCjkText(raw)

    if (key) {
      const exactId = byTagId.get(key)
      if (exactId !== undefined) addId(exactId, MATCH_CODE.exact)
      const aliased = byAlias.get(key)
      if (aliased) {
        for (let i = 0; i < aliased.length; i += 1) addId(aliased[i], MATCH_CODE.alias)
      }
      if (!cjk && key.length >= 2) {
        const [start, end] = rangeOf(sortedKeys, key)
        const stop = end < start + 400 ? end : start + 400
        for (let i = start; i < stop; i += 1) {
          addId(sortedKeyIds[i], MATCH_CODE.prefix)
        }
      }
      if (!cjk && key.length >= 3) {
        const wordHits = byWord.get(key)
        if (wordHits) {
          const stop = wordHits.length < 40 ? wordHits.length : 40
          for (let i = 0; i < stop; i += 1) {
            const p = wordHits[i]
            addId(p >>> 1, (p & 1) === 1 ? MATCH_CODE.wordPrefix : MATCH_CODE.word)
          }
        }
        if (hitCount < 4) {
          const [start, end] = rangeOf(sortedWords, key)
          const stop = end < start + 200 ? end : start + 200
          for (let i = start; i < stop; i += 1) {
            const list = byWord.get(sortedWords[i])
            const lStop = list.length < 8 ? list.length : 8
            for (let j = 0; j < lStop; j += 1) addId(list[j] >>> 1, MATCH_CODE.wordPrefix)
          }
        }
        // 多词英文交集召回：支持乱序（如 `hair long`）、中间跳词（如 `shallow field`）及尾词前缀（如 `black panty`）
        if (key.includes('_')) {
          const parts = key.split('_').filter(Boolean)
          if (parts.length >= 2 && parts.length <= 6) {
            const matchesAllParts = (tagStr) => {
              const tagWords = tagStr.split('_')
              for (let p = 0; p < parts.length; p += 1) {
                const part = parts[p]
                const allowPrefix = p === parts.length - 1 || part.length >= 2
                let matched = false
                for (let w = 0; w < tagWords.length; w += 1) {
                  const word = tagWords[w]
                  if (word === part || (allowPrefix && word.startsWith(part))) {
                    matched = true
                    break
                  }
                }
                if (!matched) return false
              }
              return true
            }

            let seedPacked = null
            for (let p = 0; p < parts.length; p += 1) {
              const part = parts[p]
              if (part.length < 3) continue
              const bucket = byWord.get(part)
              if (bucket && (!seedPacked || bucket.length < seedPacked.length)) {
                seedPacked = bucket
              }
            }

            let seedIds = null
            const collectPrefixSeed = (part, cap) => {
              const [wStart, wEnd] = rangeOf(sortedWords, part)
              if (wStart >= wEnd) return null
              const collected = []
              const wStop = Math.min(wEnd, wStart + 120)
              for (let i = wStart; i < wStop && collected.length < cap; i += 1) {
                const list = byWord.get(sortedWords[i])
                if (!list) continue
                const lStop = Math.min(list.length, 16)
                for (let j = 0; j < lStop && collected.length < cap; j += 1) {
                  collected.push(list[j] >>> 1)
                }
              }
              return collected.length > 0 ? collected : null
            }

            const lastPart = parts[parts.length - 1]
            if (lastPart.length >= 3 && !byWord.has(lastPart)) {
              const lastSeed = collectPrefixSeed(lastPart, 256)
              if (lastSeed && (!seedPacked || lastSeed.length < seedPacked.length)) {
                seedIds = lastSeed
              }
            }
            if (!seedIds && !seedPacked) {
              let longest = ''
              for (let p = 0; p < parts.length; p += 1) {
                if (parts[p].length > longest.length) longest = parts[p]
              }
              if (longest.length >= 2) {
                seedIds = collectPrefixSeed(longest, 512)
              }
            }

            let addedMulti = 0
            if (seedIds) {
              for (let i = 0; i < seedIds.length; i += 1) {
                const id = seedIds[i]
                if (visitedStamp[id] === stamp) continue
                if (matchesAllParts(tags[id])) {
                  addId(id, MATCH_CODE.multiWord)
                  addedMulti += 1
                  if (addedMulti >= 64) break
                }
              }
            } else if (seedPacked) {
              const stop = Math.min(seedPacked.length, 1024)
              for (let i = 0; i < stop; i += 1) {
                const id = seedPacked[i] >>> 1
                if (visitedStamp[id] === stamp) continue
                if (matchesAllParts(tags[id])) {
                  addId(id, MATCH_CODE.multiWord)
                  addedMulti += 1
                  if (addedMulti >= 64) break
                }
              }
            }
          }
        }
        // 子串兜底：走 3-gram 最短倒排桶（桶内已按热度降序），消灭全表 3000 次 .includes()
        if (hitCount === 0) {
          const triMap = ensureEnTrigrams()
          let shortest = null
          for (let i = 0; i <= key.length - 3; i += 1) {
            const bucket = triMap.get(key.slice(i, i + 3))
            if (!bucket) {
              shortest = null
              break
            }
            if (!shortest || bucket.length < shortest.length) shortest = bucket
          }
          if (shortest) {
            for (let i = 0; i < shortest.length; i += 1) {
              const id = shortest[i]
              if (tags[id].includes(key)) {
                addId(id, MATCH_CODE.contains)
                if (hitCount >= 64) break
              }
            }
          }
        }
      }
    }

    if (cjk) {
      const zhExact = byZh.get(raw)
      if (zhExact) {
        for (let i = 0; i < zhExact.length; i += 1) addId(zhExact[i], MATCH_CODE.zhExact)
      }
      const [zhStart, zhEnd] = rangeOf(sortedZhKeys, raw)
      for (let i = zhStart; i < zhEnd; i += 1) {
        const word = sortedZhKeys[i]
        if (word === raw) continue
        const list = byZh.get(word)
        const lStop = list.length < 6 ? list.length : 6
        for (let j = 0; j < lStop; j += 1) addId(list[j], MATCH_CODE.zhPrefix)
      }
      // 中文词中匹配：走 2-gram 最短倒排桶（桶内已按热度降序），消灭全表 sortedZhKeys 扫描
      if (hitCount < 6 && raw.length >= 2) {
        let shortest = null
        for (let i = 0; i < raw.length - 1; i += 1) {
          const bucket = zhBigrams.get(raw.slice(i, i + 2))
          if (!bucket) {
            shortest = null
            break
          }
          if (!shortest || bucket.length < shortest.length) shortest = bucket
        }
        if (shortest) {
          let added = 0
          for (let i = 0; i < shortest.length; i += 1) {
            const id = shortest[i]
            if (visitedStamp[id] === stamp) continue
            const zhList = entries[id].zh
            let matched = false
            for (let z = 0; z < zhList.length; z += 1) {
              if (zhList[z].includes(raw)) {
                matched = true
                break
              }
            }
            if (matched) {
              addId(id, MATCH_CODE.zhContains)
              added += 1
              if (added >= 64) break
            }
          }
        }
      }
      // 中文空格多词交集召回（如 `黑色 连裤袜`、`黑丝 袜`）
      if (/\s/.test(raw)) {
        const zhParts = raw.split(/\s+/).filter(Boolean)
        if (zhParts.length >= 2 && zhParts.length <= 5) {
          let shortest = null
          for (let p = 0; p < zhParts.length; p += 1) {
            const part = zhParts[p]
            let candidate = null
            if (part.length >= 2) {
              for (let i = 0; i < part.length - 1; i += 1) {
                const bucket = zhBigrams.get(part.slice(i, i + 2))
                if (!bucket) {
                  candidate = null
                  break
                }
                if (!candidate || bucket.length < candidate.length) candidate = bucket
              }
            } else {
              const [pStart, pEnd] = rangeOf(sortedZhKeys, part)
              if (pStart < pEnd) {
                const collected = []
                const pStop = Math.min(pEnd, pStart + 80)
                for (let i = pStart; i < pStop && collected.length < 256; i += 1) {
                  const list = byZh.get(sortedZhKeys[i])
                  if (!list) continue
                  for (let j = 0; j < list.length && collected.length < 256; j += 1) {
                    collected.push(list[j])
                  }
                }
                if (collected.length > 0) candidate = collected
              }
            }
            if (candidate && (!shortest || candidate.length < shortest.length)) {
              shortest = candidate
            }
          }
          if (shortest) {
            let added = 0
            const stop = Math.min(shortest.length, 1024)
            for (let i = 0; i < stop; i += 1) {
              const id = shortest[i]
              if (visitedStamp[id] === stamp) continue
              const zhList = entries[id].zh
              let allMatched = true
              for (let p = 0; p < zhParts.length; p += 1) {
                const part = zhParts[p]
                let found = false
                for (let z = 0; z < zhList.length; z += 1) {
                  if (zhList[z].includes(part)) {
                    found = true
                    break
                  }
                }
                if (!found) {
                  allMatched = false
                  break
                }
              }
              if (allMatched) {
                addId(id, MATCH_CODE.zhContains)
                added += 1
                if (added >= 64) break
              }
            }
          }
        }
      }
    } else if (/^[a-z]+$/.test(key)) {
      const [pyStart, pyEnd] = rangeOf(sortedPinyinKeys, key)
      for (let i = pyStart; i < pyEnd; i += 1) {
        const word = sortedPinyinKeys[i]
        const isExact = word === key
        if (!isExact && key.length <= 2) continue
        const list = byPinyin.get(word)
        const lStop = list.length < 6 ? list.length : 6
        const mCode = isExact ? MATCH_CODE.zhExact : MATCH_CODE.pinyin
        for (let j = 0; j < lStop; j += 1) addId(list[j], mCode)
      }
      const [alStart, alEnd] = rangeOf(sortedAliasKeys, key)
      for (let i = alStart; i < alEnd; i += 1) {
        const list = byAlias.get(sortedAliasKeys[i])
        const lStop = list.length < 4 ? list.length : 4
        for (let j = 0; j < lStop; j += 1) addId(list[j], MATCH_CODE.aliasPrefix)
      }
    }

    const style = options.style === 'danbooru' || options.style === 'natural' ? options.style : ''
    const override = options.affinity && typeof options.affinity === 'object' ? options.affinity : null
    const strongOverride = override && override.strong && typeof override.strong === 'object'
      ? override.strong
      : null
    const weakOverride = override && Array.isArray(override.weak)
      ? new Set(override.weak.map((value) => normalizeTagKey(value)).filter(Boolean))
      : null

    // 定长 K 二叉小顶堆维护 Top-K（O(M log K)），比较器用纯 ASCII/UTF-16 字典序替代 localeCompare
    const heapIds = new Int32Array(limit)
    const heapScores = new Float64Array(limit)
    const heapAffs = new Float32Array(limit)
    const heapWeaks = new Uint8Array(limit)
    let heapSize = 0

    // a 比 b 更差（应排在小顶堆顶）返回 true
    const isWorse = (idA, scoreA, idB, scoreB) => {
      if (scoreA !== scoreB) return scoreA < scoreB
      const cA = counts[idA]
      const cB = counts[idB]
      if (cA !== cB) return cA < cB
      return tags[idA] > tags[idB]
    }

    for (let i = 0; i < hitCount; i += 1) {
      const id = hitIds[i]
      let score = hitScore[id]
      let entryAffinity = affinities[id]
      if (strongOverride) {
        const tag = tags[id]
        entryAffinity = Number(strongOverride[tag] ?? strongOverride[tag.replace(/_/g, ' ')]) || 0
        score = score - affinities[id] * 0.55 + entryAffinity * 0.55
      }
      const entryWeak = weakOverride ? (weakOverride.has(tags[id]) ? 1 : 0) : weakFlags[id]
      if (style === 'natural') {
        const anc = anchors[id]
        if (anc === 1) score += 0.3
        else if (anc === 2) score += 0.22
        else if (cats[id] === TAG_CATEGORY.photo || cats[id] === TAG_CATEGORY.video) score += 0.12
        if (cats[id] === TAG_CATEGORY.meta) score -= 0.18
      } else if (style === 'danbooru') {
        if (anchors[id] !== 0) score -= 0.05
      }
      if (entryWeak) score -= 0.25
      if (score < minScore) continue
      const rounded = Math.round(score * 1000) / 1000

      if (heapSize < limit) {
        let pos = heapSize++
        heapIds[pos] = id
        heapScores[pos] = rounded
        heapAffs[pos] = entryAffinity
        heapWeaks[pos] = entryWeak
        while (pos > 0) {
          const parent = (pos - 1) >> 1
          if (!isWorse(heapIds[pos], heapScores[pos], heapIds[parent], heapScores[parent])) break
          const tid = heapIds[parent]; const ts = heapScores[parent]; const ta = heapAffs[parent]; const tw = heapWeaks[parent]
          heapIds[parent] = heapIds[pos]; heapScores[parent] = heapScores[pos]; heapAffs[parent] = heapAffs[pos]; heapWeaks[parent] = heapWeaks[pos]
          heapIds[pos] = tid; heapScores[pos] = ts; heapAffs[pos] = ta; heapWeaks[pos] = tw
          pos = parent
        }
      } else if (isWorse(heapIds[0], heapScores[0], id, rounded)) {
        heapIds[0] = id
        heapScores[0] = rounded
        heapAffs[0] = entryAffinity
        heapWeaks[0] = entryWeak
        let pos = 0
        while (true) {
          const left = (pos << 1) + 1
          if (left >= heapSize) break
          const right = left + 1
          let smallest = left
          if (right < heapSize && isWorse(heapIds[right], heapScores[right], heapIds[left], heapScores[left])) {
            smallest = right
          }
          if (!isWorse(heapIds[smallest], heapScores[smallest], heapIds[pos], heapScores[pos])) break
          const tid = heapIds[pos]; const ts = heapScores[pos]; const ta = heapAffs[pos]; const tw = heapWeaks[pos]
          heapIds[pos] = heapIds[smallest]; heapScores[pos] = heapScores[smallest]; heapAffs[pos] = heapAffs[smallest]; heapWeaks[pos] = heapWeaks[smallest]
          heapIds[smallest] = tid; heapScores[smallest] = ts; heapAffs[smallest] = ta; heapWeaks[smallest] = tw
          pos = smallest
        }
      }
    }

    const results = new Array(heapSize)
    for (let i = 0; i < heapSize; i += 1) {
      const id = heapIds[i]
      const entry = entries[id]
      results[i] = {
        tag: entry.tag,
        zh: entry.zh,
        cat: entry.cat,
        count: entry.count,
        match: MATCH_NAMES[hitMatch[id]],
        score: heapScores[i],
        affinity: heapAffs[i],
        weak: heapWeaks[i] === 1,
      }
    }
    results.sort((a, b) => b.score - a.score || b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
    return results
  }

  /** 供悬浮释义：返回主译名与分类。 */
  function describe(raw) {
    const found = lookup(raw)
    if (!found) return null
    return {
      tag: found.entry.tag,
      zh: found.entry.zh[0] ?? '',
      zhAll: found.entry.zh,
      cat: found.entry.cat,
      match: found.match,
      affinity: found.entry.affinity,
      weak: found.entry.weak,
    }
  }

  return { size: entries.length, search, lookup, describe, suggestTypo, byTag, pinyinMap }
}

export { foldLatin, popularityScore }
