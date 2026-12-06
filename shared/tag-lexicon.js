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
  contains: 0.55,
  zhContains: 0.5,
  aliasPrefix: 0.62,
  word: 0.7,
  wordPrefix: 0.58,
})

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
  const byZh = new Map()
  const byPinyin = new Map()
  const byAlias = new Map()
  const byWord = new Map()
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
    entries.push(entry)
    byTag.set(entry.tag, entry)
    sortedKeys.push(entry.tag)
    for (const value of entry.zh) {
      const key = String(value).trim()
      if (!key) continue
      const list = byZh.get(key)
      if (list) list.push(entry)
      else {
        byZh.set(key, [entry])
        sortedZhKeys.push(key)
      }
      const keys = pinyinKeysOf(key, pinyinMap)
      if (keys) {
        for (const candidate of [keys.initials, keys.full]) {
          const bucket = byPinyin.get(candidate)
          if (bucket) bucket.push(entry)
          else {
            byPinyin.set(candidate, [entry])
            sortedPinyinKeys.push(candidate)
          }
        }
      }
    }
    // 英文短语（摄影词 / 自然语言标签）里的词也建索引：`light` 应能命中 `rim light`。
    // 记录词位置：首位词（`light_smile`）只是前缀命中，非首位（`rim_light`）才是完整词命中。
    const words = entry.tag.split('_')
    for (const [position, word] of words.entries()) {
      if (word.length < 3) continue
      const list = byWord.get(word)
      if (list) list.push({ entry, position })
      else {
        byWord.set(word, [{ entry, position }])
        sortedWords.push(word)
      }
    }
    for (const alias of entry.aliases) {
      const list = byAlias.get(alias)
      if (list) list.push(entry)
      else {
        byAlias.set(alias, [entry])
        sortedAliasKeys.push(alias)
      }
    }
  }

  sortedKeys.sort()
  sortedZhKeys.sort()
  sortedPinyinKeys.sort()
  sortedAliasKeys.sort()
  sortedWords.sort()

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

  const prefixRange = (prefix) => rangeOf(sortedKeys, prefix)

  function scoreOf(entry, match) {
    return MATCH_WEIGHT[match] + popularityScore(entry.count) * 0.35 + entry.affinity * 0.55
  }

  /**
   * 词库内查找（用于质检 / 悬浮释义）。
   * @param {string} raw
   * @returns {{entry: object, match: string}|null}
   */
  function lookup(raw) {
    const key = normalizeTagKey(raw)
    if (!key) return null
    // 别名优先：`sailor_uniform` 同时也被上游登记成一个真实标签（语义是「水手」），
    // 但社区几乎只用它指水手服。规范主词必须先于同名原词命中。
    const aliased = byAlias.get(key)
    if (aliased && aliased.length > 0) return { entry: bestOf(aliased), match: 'alias' }
    const exact = byTag.get(key)
    if (exact) return { entry: exact, match: 'exact' }
    const zh = byZh.get(String(raw ?? '').trim())
    if (zh && zh.length > 0) return { entry: bestOf(zh), match: 'zhExact' }
    return null
  }

  function bestOf(list) {
    let best = list[0]
    for (const item of list) if (item.count > best.count) best = item
    return best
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
    if (!raw) return []
    const limit =
      Number.isFinite(options.limit) && options.limit > 0
        ? Math.min(50, Math.floor(options.limit))
        : 12
    const minScore = Number.isFinite(options.minScore) ? options.minScore : 0
    const hits = new Map()

    function add(entry, match) {
      const score = scoreOf(entry, match)
      const existing = hits.get(entry.tag)
      if (!existing || score > existing.score) {
        hits.set(entry.tag, { entry, match, score })
      } else if (existing.match !== match) {
        existing.match = match
      }
    }

    const key = normalizeTagKey(raw)
    const cjk = isCjkText(raw)

    if (key) {
      const exact = byTag.get(key)
      if (exact) add(exact, 'exact')
      const aliased = byAlias.get(key)
      if (aliased) for (const entry of aliased) add(entry, 'alias')
      if (!cjk && key.length >= 2) {
        const [start, end] = prefixRange(key)
        for (let i = start; i < end && i < start + 400; i += 1) {
          add(byTag.get(sortedKeys[i]), 'prefix')
        }
      }
      if (!cjk && key.length >= 3) {
        // 词级命中：`light` 命中 `rim_light` / `soft_light`，而不只是以 light 开头的标签。
        const wordHits = byWord.get(key)
        if (wordHits) {
          for (const hit of wordHits.slice(0, 40))
            add(hit.entry, hit.position === 0 ? 'wordPrefix' : 'word')
        }
        if (hits.size < 4) {
          const [start, end] = rangeOf(sortedWords, key)
          for (let i = start; i < end && i < start + 200; i += 1) {
            for (const hit of byWord.get(sortedWords[i]).slice(0, 8)) add(hit.entry, 'wordPrefix')
          }
        }
        // 子串匹配只在仍然没有结果时兜底（`lightbulb` → `light_bulb`），避免噪音。
        if (hits.size === 0) {
          let scanned = 0
          for (const tag of sortedKeys) {
            if (scanned >= 3000) break
            scanned += 1
            if (tag.includes(key)) add(byTag.get(tag), 'contains')
          }
        }
      }
    }

    if (cjk) {
      const zhExact = byZh.get(raw)
      if (zhExact) for (const entry of zhExact) add(entry, 'zhExact')
      const [zhStart, zhEnd] = rangeOf(sortedZhKeys, raw)
      for (let i = zhStart; i < zhEnd; i += 1) {
        const word = sortedZhKeys[i]
        if (word === raw) continue
        for (const entry of byZh.get(word).slice(0, 6)) add(entry, 'zhPrefix')
      }
      // 词中匹配只在前缀命中很少时兜底（如「水手」→「日式水手服」），避免每次全表扫描。
      if (hits.size < 6 && raw.length >= 2) {
        for (const word of sortedZhKeys) {
          if (word.includes(raw) && !word.startsWith(raw)) {
            for (const entry of byZh.get(word).slice(0, 3)) add(entry, 'zhContains')
          }
        }
      }
    } else if (/^[a-z]+$/.test(key)) {
      // 拼音：`hs` → 黑丝，`heisi` → 黑丝。只走前缀，避免全表扫描。
      const [pyStart, pyEnd] = rangeOf(sortedPinyinKeys, key)
      for (let i = pyStart; i < pyEnd; i += 1) {
        const word = sortedPinyinKeys[i]
        // 首字母命中只给无向热度分；全拼命中才视为强匹配，避免 `hs` 把
        // 「黑色过膝袜 / 汗水 / 画师名」这类词一起顶上来。
        const weight = word === key ? 0.86 : key.length <= 2 ? 0 : 0.66
        if (weight === 0) continue
        for (const entry of byPinyin.get(word).slice(0, 6))
          add(entry, weight === 0.86 ? 'zhExact' : 'pinyin')
      }
      const [alStart, alEnd] = rangeOf(sortedAliasKeys, key)
      for (let i = alStart; i < alEnd; i += 1) {
        for (const entry of byAlias.get(sortedAliasKeys[i]).slice(0, 4)) add(entry, 'aliasPrefix')
      }
    }

    const style = options.style === 'danbooru' || options.style === 'natural' ? options.style : ''
    // 单次查询可覆盖模型亲和度（L3 随模型切换，不重建索引）；
    // 未传时沿用建索引时的默认亲和度。
    const override = options.affinity && typeof options.affinity === 'object' ? options.affinity : null
    const strongOverride = override && override.strong && typeof override.strong === 'object'
      ? override.strong
      : null
    const weakOverride = override && Array.isArray(override.weak)
      ? new Set(override.weak.map((value) => normalizeTagKey(value)).filter(Boolean))
      : null

    const results = []
    for (const hit of hits.values()) {
      let score = hit.score
      const entryAffinity = strongOverride
        ? Number(strongOverride[hit.entry.tag] ?? strongOverride[hit.entry.tag.replace(/_/g, ' ')]) || 0
        : hit.entry.affinity
      const entryWeak = weakOverride ? weakOverride.has(hit.entry.tag) : hit.entry.weak
      // 建索引时的亲和度已经加进 `hit.score`，覆盖时先把旧值扣掉再加新值。
      if (strongOverride) {
        score -= hit.entry.affinity * 0.55
        score += entryAffinity * 0.55
      }
      if (style === 'natural') {
        // 写实模型：摄影词加权，二次元元标签降权（不隐藏，用户仍可能想用）。
        if (hit.entry.anchor === 'photo') score += 0.3
        else if (hit.entry.anchor === 'video') score += 0.22
        else if (hit.entry.cat === TAG_CATEGORY.photo || hit.entry.cat === TAG_CATEGORY.video)
          score += 0.12
        if (hit.entry.cat === TAG_CATEGORY.meta) score -= 0.18
      } else if (style === 'danbooru') {
        if (hit.entry.anchor) score -= 0.05
      }
      if (entryWeak) score -= 0.25
      if (score < minScore) continue
      results.push({
        tag: hit.entry.tag,
        zh: hit.entry.zh,
        cat: hit.entry.cat,
        count: hit.entry.count,
        match: hit.match,
        score: Math.round(score * 1000) / 1000,
        affinity: entryAffinity,
        weak: entryWeak,
      })
    }
    results.sort((a, b) => b.score - a.score || b.count - a.count || a.tag.localeCompare(b.tag))
    return results.slice(0, limit)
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

  return { size: entries.length, search, lookup, describe, byTag, pinyinMap }
}

export { foldLatin, popularityScore }
