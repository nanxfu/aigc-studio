/**
 * L1 提示词引擎（宿主侧）：加载内置词库 / 拼音表，提供联想与质检。
 *
 * 词库随安装包分发（`shared/data/`，electron-builder 的 `shared/**` 白名单已覆盖），
 * 首次调用时懒加载并常驻内存（约 30k 条、8~12 MB），之后每次检索都是纯 CPU 内存操作。
 *
 * 检索逻辑本身在 `shared/tag-lexicon.js`，与浏览器侧同源，避免两套排序口径。
 */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { lintPrompt } from '../../shared/prompt-linter.js'
import { createTagIndex } from '../../shared/tag-lexicon.js'
import { createLogger } from '../log.js'

const log = createLogger({ scope: 'prompt-engine' })

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
export const LEXICON_JSON = join(ROOT, 'shared/data/tag-lexicon.v1.json')
export const LEXICON_META = join(ROOT, 'shared/data/tag-lexicon.meta.json')
export const PINYIN_JSON = join(ROOT, 'shared/data/pinyin.json')

let loading = null
let loaded = null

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
      const [rows, pinyin, meta] = await Promise.all([
        readJson(LEXICON_JSON, []),
        readJson(PINYIN_JSON, {}),
        readJson(LEXICON_META, {}),
      ])
      const index = createTagIndex({ rows: Array.isArray(rows) ? rows : [], pinyin })
      loaded = { index, meta }
      log.info(`lexicon_loaded rows=${index.size} ms=${Date.now() - startedAt}`)
      return loaded
    })().finally(() => {
      loading = null
    })
  }
  return loading
}

/** 只读状态：供 `/api/tags/status` 与联调确认内置词库是否可用。 */
export async function lexiconStatus() {
  const { index, meta } = await loadLexicon()
  const stats = meta && typeof meta.stats === 'object' && meta.stats ? meta.stats : {}
  return {
    ready: index.size > 0,
    version: Number.isFinite(meta.version) ? meta.version : 1,
    tags: index.size,
    withChinese: Number.isFinite(stats.withChinese) ? stats.withChinese : 0,
    photoTerms: Number.isFinite(stats.photo) ? stats.photo : 0,
    categories: stats.categories ?? {},
  }
}

/**
 * 联想：`/api/tags/search?q=&limit=&style=`。
 *
 * @param {{ q?: string, limit?: number, style?: string, affinity?: object }} query
 */
export async function searchTags(query = {}) {
  const { index } = await loadLexicon()
  const text = typeof query.q === 'string' ? query.q : ''
  const limit = Number.isFinite(query.limit) ? query.limit : 12
  const style = query.style === 'danbooru' || query.style === 'natural' ? query.style : ''
  return index.search(text, { limit, style })
}

/**
 * 质检：文本 + 当前模型口径 + LoRA / 视频上下文。
 *
 * @param {{
 *   text?: string, style?: string, mediaMode?: string,
 *   activeLoras?: Array<object>, affinity?: object,
 * }} input
 */
export async function lintTagPrompt(input = {}) {
  const { index } = await loadLexicon()
  return lintPrompt({
    text: input.text,
    style: input.style,
    mediaMode: input.mediaMode,
    activeLoras: input.activeLoras,
    affinity: input.affinity,
    lexicon: { lookup: index.lookup, search: index.search, describe: index.describe },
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
