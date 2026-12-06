/**
 * L1 提示词引擎（宿主侧）：加载内置词库 / 拼音表，提供联想与质检。
 *
 * 词库随安装包分发（`shared/data/`，electron-builder 的 `shared/**` 白名单已覆盖），
 * 首次调用时懒加载并常驻内存（约 30k 条、8~12 MB），之后每次检索都是纯 CPU 内存操作。
 *
 * 检索逻辑本身在 `shared/tag-lexicon.js`，与浏览器侧同源，避免两套排序口径。
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { lintPrompt } from '../../shared/prompt-linter.js'
import { clipBudgetOf, encodeClip, loadClipBpe } from '../../shared/clip-tokens.js'
import { createTagIndex } from '../../shared/tag-lexicon.js'
import { fuseHybridResults, shouldTriggerSemantic } from '../../shared/tag-semantic.js'
import { affinityPresets, readAffinity } from './affinity.js'
import { getSemanticEngine } from './semantic.js'
import { createLogger } from '../log.js'

const log = createLogger({ scope: 'prompt-engine' })

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
export const LEXICON_JSON = join(ROOT, 'shared/data/tag-lexicon.v1.json')
export const LEXICON_META = join(ROOT, 'shared/data/tag-lexicon.meta.json')
export const PINYIN_JSON = join(ROOT, 'shared/data/pinyin.json')
export const CLIP_BPE_JSON = join(ROOT, 'shared/data/clip-bpe.json')

let loading = null
let loaded = null
let clipBpeData = null

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    log.warn(`lexicon_read_failed path=${path} error=${error?.message ?? error}`)
    return fallback
  }
}

/**
 * 懒加载词库索引（并发调用共享同一次加载）。
 *
 * @returns {Promise<{ index: object, meta: object }>}
 */
export function loadLexicon() {
  if (loaded) return Promise.resolve(loaded)
  if (!loading) {
    loading = (async () => {
      const startedAt = Date.now()
      const [rawLexicon, pinyin, meta] = await Promise.all([
        readFile(LEXICON_JSON, 'utf8').catch(() => '[]'),
        readJson(PINYIN_JSON, {}),
        readJson(LEXICON_META, {}),
      ])
      const lexiconHash = createHash('sha256').update(rawLexicon).digest('hex').slice(0, 16)
      let parsedRows = []
      try {
        const parsed = JSON.parse(rawLexicon)
        if (Array.isArray(parsed)) parsedRows = parsed
      } catch (error) {
        log.warn(`lexicon_parse_failed path=${LEXICON_JSON} error=${error?.message ?? error}`)
      }
      const index = createTagIndex({ rows: parsedRows, pinyin })
      loaded = { index, meta, rows: parsedRows, lexiconHash }
      log.info(`lexicon_loaded rows=${index.size} ms=${Date.now() - startedAt}`)
      return loaded
    })().finally(() => {
      loading = null
    })
  }
  return loading
}

/** 只读状态：供 `/api/tags/status` 与联调确认内置词库与 L2-A 语义引擎是否可用。 */
export async function lexiconStatus(deps = {}) {
  const { index, meta } = await loadLexicon()
  const stats = meta && typeof meta.stats === 'object' && meta.stats ? meta.stats : {}
  const semanticEngine = deps.semanticEngine || getSemanticEngine()
  return {
    ready: index.size > 0,
    version: Number.isFinite(meta.version) ? meta.version : 1,
    tags: index.size,
    withChinese: Number.isFinite(stats.withChinese) ? stats.withChinese : 0,
    photoTerms: Number.isFinite(stats.photo) ? stats.photo : 0,
    categories: stats.categories ?? {},
    // L3：哪些模型已随包分发词表雷达（没有则为空数组，检索照常工作）。
    affinityPresets: affinityPresets(),
    // L2-A：多语语义检索状态（未下载时 ready=false，检索自动走 L1+L3）。
    semantic: semanticEngine.status(),
  }
}

/**
 * 懒加载 CLIP BPE 词表（1.05 MB / gzip 398 KB）。只在需要预算条时解析一次。
 * 词表缺失时返回 null，调用方静默关闭预算条而不是报错。
 */
export function loadClipTokens() {
  if (clipBpeData) return clipBpeData
  if (!existsSync(CLIP_BPE_JSON)) return null
  clipBpeData = loadClipBpe(JSON.parse(readFileSync(CLIP_BPE_JSON, 'utf8')))
  return clipBpeData
}

/**
 * CLIP 75-token 预算：只对 SDXL 家族（双 CLIP、按 75 token 分块）计算，
 * FLUX / Qwen 等长上下文编码器不做提示，避免误报。
 *
 * @param {{ text?: string, family?: string }} input
 * @returns {{ enabled: boolean, budget: object|null }}
 */
export function clipBudgetFor(input = {}) {
  const family = typeof input.family === 'string' ? input.family.trim().toLowerCase() : ''
  if (family !== 'sdxl') return { enabled: false, budget: null }
  const bpeData = loadClipTokens()
  if (!bpeData) return { enabled: false, budget: null }
  const text = typeof input.text === 'string' ? input.text : ''
  const ids = encodeClip(bpeData, text)
  return { enabled: true, budget: clipBudgetOf(ids.length) }
}

/**
 * 联想：`/api/tags/search?q=&limit=&style=`。
 *
 * @param {{ q?: string, limit?: number, style?: string, affinity?: object }} query
 */
export async function searchTags(query = {}, deps = {}) {
  const { index, rows, lexiconHash } = await loadLexicon()
  const text = typeof query.q === 'string' ? query.q : ''
  const limit = Number.isFinite(query.limit) ? query.limit : 12
  const style = query.style === 'danbooru' || query.style === 'natural' ? query.style : ''
  // L3 亲和度按当前预设注入：切模型即换排序，不需要重建索引。
  const affinity =
    typeof query.presetId === 'string'
      ? readAffinity(query.presetId, { modelsDir: deps.modelsDir })
      : null
  const lexicalItems = index.search(text, { limit, style, affinity })
  // L2-A 混合召回：仅在语义引擎就绪且查询偏自然语言/中文或字面命中稀少时触发；
  // 任一环节异常（坏文件 / WASM 异常）静默降级至 L1+L3，绝不返回 500。
  const semanticEngine = deps.semanticEngine || getSemanticEngine()
  if (
    semanticEngine &&
    (semanticEngine.status().ready || semanticEngine.status().hasLocalAssets) &&
    shouldTriggerSemantic(text, lexicalItems)
  ) {
    try {
      const semanticHits = await semanticEngine.search(text, {
        limit: Math.max(limit * 2, 24),
        expectedHash: lexiconHash,
        expectedCount: rows.length,
      })
      if (semanticHits.length > 0) {
        return fuseHybridResults({
          lexicalItems,
          semanticHits,
          rows,
          affinity,
          limit,
          style,
        })
      }
    } catch (error) {
      log.warn(`semantic_search_fallback error=${error?.message ?? error}`)
    }
  }
  return lexicalItems
}

/**
 * 质检：文本 + 当前模型口径 + LoRA / 视频上下文。
 *
 * @param {{
 *   text?: string, style?: string, mediaMode?: string,
 *   activeLoras?: Array<object>, affinity?: object,
 * }} input
 */
export async function lintTagPrompt(input = {}, deps = {}) {
  const { index } = await loadLexicon()
  // SDXL 家族才计算 CLIP 75-token 预算；其它编码器（FLUX / Qwen）不提示。
  const clip = clipBudgetFor({ text: input.text, family: input.family })
  // 预设 id 优先：客户端不必下载亲和度文件；显式传入的 affinity 仍可用于测试/覆盖。
  const affinity =
    input.affinity && typeof input.affinity === 'object'
      ? input.affinity
      : typeof input.presetId === 'string'
        ? readAffinity(input.presetId, { modelsDir: deps.modelsDir })
        : null
  return lintPrompt({
    text: input.text,
    style: input.style,
    mediaMode: input.mediaMode,
    activeLoras: input.activeLoras,
    affinity,
    lexicon: { lookup: index.lookup, search: index.search, describe: index.describe },
    clipTokens: clip.enabled && clip.budget ? clip.budget.count : null,
  })
}

/** 悬浮释义：`/api/tags/search` 之外的轻量入口（供胶囊 tooltip 批量问）。 */
export async function describeTags(tags) {
  const { index } = await loadLexicon()
  const list = Array.isArray(tags) ? tags : []
  return list
    .map((tag) => {
      const described = index.describe(tag)
      return described ? described : null
    })
    .filter(Boolean)
}
