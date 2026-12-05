#!/usr/bin/env node
/**
 * L1 词库构建：Danbooru 高频标签 + 中文译名 + 摄影术语 → `shared/data/tag-lexicon.v1.json`
 *
 * 输入（都是仓库内资产，构建不联网，保证离线可复现）：
 *   - `tools/data/danbooru-tags.csv`
 *       `tag,category,post_count,"alias1,alias2"`（来自 a1111-sd-webui-tagcomplete，
 *       MIT；只保留 post_count 前 N 条）
 *   - `tools/data/danbooru-zh/tags_*.csv`
 *       `tag,category,aliases,zh,count,notes`（来自 amenorira/danbooru-tags-data-zh，MIT）
 *   - `tools/data/photo-terms.json`
 *       精选写实摄影 / 镜头 / 光影 / 材质中英词表（服务 `natural` 模型）
 *
 * 输出（提交进仓库，`npm run lexicon:check` 校验是否与输入同步）：
 *   - `shared/data/tag-lexicon.v1.json`  紧凑数组格式（见下），约 1.2 MB
 *   - `shared/data/tag-lexicon.meta.json` 版本、来源、统计（不含时间戳）
 *
 * 数组格式（体积优先，字段含义见 `shared/tag-lexicon.js`）：
 *   [tag, cat, count, [zh...], [alias...], flags]
 * `flags` 是可选的第 6 位：`p` = 摄影锚点，`v` = 运镜锚点。它让「摄影词」在
 * 合并进 Danbooru 同名标签后仍能被 `natural` 模型的排序识别出来。
 *
 * 用法：
 *   node tools/build-tag-lexicon.mjs            生成词库
 *   node tools/build-tag-lexicon.mjs --check    只校验生成结果是否最新
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const DANBOORU_CSV = join(ROOT, 'tools/data/danbooru-tags.csv')
const ZH_DIR = join(ROOT, 'tools/data/danbooru-zh')
const ZH_FILES = [
  'tags_general.csv',
  'tags_meta.csv',
  'tags_character.csv',
  'tags_copyright.csv',
  'fill.csv',
  'manual.csv',
]
/** 精简格式（`tag,category,zh,count`）的文件；其余为上游 6 列格式。 */
const COMPACT_ZH_FILES = new Set(['fill.csv', 'manual.csv'])
const PHOTO_TERMS = join(ROOT, 'tools/data/photo-terms.json')
const TAG_ALIASES = join(ROOT, 'tools/data/tag-aliases.json')

const OUT_JSON = join(ROOT, 'shared/data/tag-lexicon.v1.json')
const OUT_META = join(ROOT, 'shared/data/tag-lexicon.meta.json')

/** Danbooru 标签保留条数（按 post_count 截断）。 */
const TOP_TAGS = 30000
/** 每个标签最多保留的中文译名数。 */
const MAX_ZH = 3
/** 每个标签最多保留的别名数（越多越费体积，联想只需要少量）。 */
const MAX_ALIAS = 4

/**
 * 分类编码（与方案文档一致）：
 *   0 通用 / 1 画师 / 3 作品 / 4 角色 / 5 元标签 / 6 摄影光影 / 7 视频运镜
 */
const CAT = { general: 0, artist: 1, copyright: 3, character: 4, meta: 5, photo: 6, video: 7 }

/** 中文译名黑名单：译名与英文原词相同（画师名、专名）时不值得存。 */
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/

function fail(message) {
  throw new Error(message)
}

/** 解析带引号的最小 CSV（只支持本词库用到的双引号包裹字段）。 */
function parseCsvLine(line) {
  const out = []
  let value = ''
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          value += '"'
          i += 1
        } else {
          quoted = false
        }
      } else {
        value += ch
      }
      continue
    }
    if (ch === '"') {
      quoted = true
    } else if (ch === ',') {
      out.push(value)
      value = ''
    } else {
      value += ch
    }
  }
  out.push(value)
  return out
}

function splitList(raw) {
  return String(raw ?? '')
    .split(/[|,;]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/** 标签归一：小写、空格转下划线、去掉首尾标点。 */
function normalizeTag(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s]+/g, '_')
    .replace(/^[_.,;]+|[_.,;]+$/g, '')
}

/** 中文译名归一：去掉说明性括号、首尾标点。 */
function normalizeZh(raw) {
  const text = String(raw ?? '').trim()
  if (!text || !CJK_RE.test(text)) return ''
  return text
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/^[、，,。·:：\s]+|[、，,。·:：\s]+$/g, '')
    .trim()
}

async function readCsv(path) {
  const text = await readFile(path, 'utf8')
  const lines = text.split(/\r?\n/).filter(Boolean)
  const rows = []
  for (let i = 0; i < lines.length; i += 1) {
    const cells = parseCsvLine(lines[i])
    if (i === 0 && cells[0] === 'tag') continue
    if (cells.length < 2) continue
    rows.push(cells)
  }
  return rows
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return fallback
  }
}

/** 读取中文译名表：tag → {zh: string[], aliases: string[]}。 */
async function readChinese() {
  const map = new Map()
  for (const file of ZH_FILES) {
    const rows = await readCsv(join(ZH_DIR, file))
    for (const cells of rows) {
      const tag = normalizeTag(cells[0])
      if (!tag || map.has(tag)) continue
      const compact = COMPACT_ZH_FILES.has(file)
      const zh = normalizeZh(compact ? cells[2] : cells[3])
      if (!zh) continue
      // 上游 aliases 里中英混排：英文别名进 ali，中文俗称补进 zh，避免联想时把中文塞进英文槽。
      const zhSet = [zh]
      const aliases = []
      const aliasColumn = compact ? '' : cells[2]
      for (const raw of splitList(aliasColumn)) {
        const value = raw.trim().toLowerCase()
        if (!value) continue
        if (CJK_RE.test(value)) {
          const synonym = normalizeZh(value)
          if (synonym && synonym !== zh && !zhSet.includes(synonym)) zhSet.push(synonym)
          continue
        }
        const alias = normalizeTag(value)
        if (alias && alias !== tag && !aliases.includes(alias)) aliases.push(alias)
      }
      map.set(tag, { zh: zhSet, aliases })
    }
  }
  return map
}

/** Danbooru 主表：按 post_count 降序取前 TOP_TAGS。 */
async function readDanbooru() {
  const rows = await readCsv(DANBOORU_CSV)
  const parsed = []
  for (const cells of rows) {
    const tag = normalizeTag(cells[0])
    if (!tag) continue
    const cat = Number.parseInt(cells[1], 10)
    const count = Number.parseInt(cells[2], 10)
    const aliases = splitList(cells[3])
      .map((a) => normalizeTag(a))
      .filter((a) => a && a !== tag)
    parsed.push({
      tag,
      cat: Number.isFinite(cat) ? cat : CAT.general,
      count: Number.isFinite(count) ? count : 0,
      aliases,
    })
  }
  parsed.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
  return parsed.slice(0, TOP_TAGS)
}

async function readPhotoTerms() {
  let data
  try {
    data = JSON.parse(await readFile(PHOTO_TERMS, 'utf8'))
  } catch {
    return []
  }
  const terms = Array.isArray(data?.terms) ? data.terms : []
  const rows = []
  for (const term of terms) {
    const text = typeof term?.t === 'string' ? term.t.trim().toLowerCase() : ''
    if (!text) continue
    const zh = (Array.isArray(term.zh) ? term.zh : [])
      .map(normalizeZh)
      .filter(Boolean)
      .slice(0, MAX_ZH)
    if (zh.length === 0) continue
    const ali = (Array.isArray(term.ali) ? term.ali : [])
      .map((a) =>
        String(a ?? '')
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean)
      .slice(0, MAX_ALIAS)
    const isVideo = term.cat === 'video'
    rows.push({
      tag: text,
      cat: isVideo ? CAT.video : CAT.photo,
      count: 0,
      aliases: ali,
      zh,
      anchor: isVideo ? 'video' : 'photo',
    })
  }
  return rows
}

function build(entries) {
  const seen = new Map()
  for (const entry of entries) {
    const existing = seen.get(entry.tag)
    if (!existing) {
      seen.set(entry.tag, entry)
      continue
    }
    // 摄影词与 Danbooru 标签同形时优先保留 Danbooru 的计数值与分类，只补中文 / 别名。
    existing.count = Math.max(existing.count, entry.count)
    if (!existing.anchor && entry.anchor) existing.anchor = entry.anchor
    const zh = [...existing.zh]
    for (const value of entry.zh) if (!zh.includes(value)) zh.push(value)
    existing.zh = zh.slice(0, MAX_ZH)
    const aliases = [...existing.aliases]
    for (const value of entry.aliases)
      if (!aliases.includes(value) && value !== existing.tag) aliases.push(value)
    existing.aliases = aliases.slice(0, MAX_ALIAS)
  }

  // 输出顺序固定为标签字典序：客户端二分查找依赖它，同时让生成结果与输入顺序无关。
  const list = [...seen.values()].sort((a, b) => a.tag.localeCompare(b.tag))

  // 中文歧义不在这里丢词：一个中文词可能同时对应多个合理标签（「黑丝」→
  // black_pantyhose / black_thighhighs），由检索层按热度 + 模型亲和度排序决定先后。

  const rows = list.map((entry) => {
    const row = [entry.tag, entry.cat, entry.count]
    if (entry.zh.length > 0 || entry.aliases.length > 0) row.push(entry.zh)
    if (entry.aliases.length > 0) row.push(entry.aliases)
    else if (entry.anchor) row.push([])
    if (entry.anchor) {
      while (row.length < 5) row.push([])
      row.push(entry.anchor === 'video' ? 'v' : 'p')
    }
    return row
  })

  return {
    rows,
    stats: {
      total: list.length,
      withChinese: list.filter((entry) => entry.zh.length > 0).length,
      danbooru: list.filter((entry) => entry.count > 0).length,
      photo: list.filter((entry) => entry.anchor === 'photo').length,
      video: list.filter((entry) => entry.anchor === 'video').length,
      categories: list.reduce((acc, entry) => {
        acc[entry.cat] = (acc[entry.cat] ?? 0) + 1
        return acc
      }, {}),
    },
  }
}

/**
 * 应用人工校正的别名表：`别名 → 主词`。
 *
 * 上游别名表把常见英文短语指向了冷门同名标签（`sailor_uniform` → `sailor`），
 * 直接用会让联想和别名纠错给出错误主词。这里以人工表为准：
 *  - 主词不存在时忽略这条规则（词库裁剪可能没带上）；
 *  - 别名与主词相同时只是「保持不变」，不需要额外处理。
 */
function applyAliases(entries, mapping) {
  const byKey = new Map(entries.map((entry) => [entry.tag, entry]))
  const overrides =
    mapping && typeof mapping.aliases === 'object' && mapping.aliases ? mapping.aliases : {}
  // 先把所有标签的 aliases 建成反查表：上游把 `sailor_uniform` 挂到了冷门 `sailor` 上，
  // 不移除这层旧指向，`lookup()` 会先命中错误标签。
  const aliasOwners = new Map()
  for (const [rawAlias, rawTarget] of Object.entries(overrides)) {
    const alias = normalizeTag(rawAlias)
    const target = normalizeTag(rawTarget)
    if (!alias || !target || alias === target) continue
    const canonical = byKey.get(target)
    if (!canonical) continue
    if (!aliasOwners.has(alias)) {
      aliasOwners.set(alias, new Set())
      for (const entry of entries) {
        if (entry.aliases.includes(alias)) aliasOwners.get(alias).add(entry)
      }
    }
    // 别名只能有一个主词：把其它标签上的同名别名摘掉。
    for (const owner of aliasOwners.get(alias)) {
      if (owner === canonical) continue
      owner.aliases = owner.aliases.filter((value) => value !== alias)
    }
    // 别名本身如果是一个真实标签，也要从词条上解除别名身份（用户直接写它时按原词处理）。
    const self = byKey.get(alias)
    if (self) self.aliases = self.aliases.filter((value) => value !== target)
    if (!canonical.aliases.includes(alias)) canonical.aliases.push(alias)
    canonical.aliases = canonical.aliases.slice(0, MAX_ALIAS * 3)
  }
  return entries
}

async function main() {
  const check = process.argv.includes('--check')
  const danbooru = await readDanbooru()
  const chinese = await readChinese()
  const photo = await readPhotoTerms()

  for (const entry of danbooru) {
    const zh = chinese.get(entry.tag)
    if (zh) {
      entry.zh = zh.zh.slice(0, MAX_ZH)
      const aliases = [...entry.aliases]
      for (const value of zh.aliases) {
        if (aliases.length >= MAX_ALIAS) break
        if (!aliases.includes(value) && value !== entry.tag) aliases.push(value)
      }
      entry.aliases = aliases
    } else {
      entry.zh = []
    }
  }

  const aliasOverrides = await readJson(TAG_ALIASES, {})
  const entries = applyAliases([...danbooru, ...photo], aliasOverrides)
  const { rows, stats } = build(entries)
  const json = `${JSON.stringify(rows)}\n`
  const meta = `${JSON.stringify(
    {
      version: 1,
      topTags: TOP_TAGS,
      maxChinese: MAX_ZH,
      maxAliases: MAX_ALIAS,
      categories: {
        0: 'general',
        1: 'artist',
        3: 'copyright',
        4: 'character',
        5: 'meta',
        6: 'photo',
        7: 'video',
      },
      sources: [
        { name: 'danbooru.csv', license: 'MIT', repo: 'DominikDoom/a1111-sd-webui-tagcomplete' },
        { name: 'danbooru-tags-data-zh', license: 'MIT', repo: 'amenorira/danbooru-tags-data-zh' },
        { name: 'photo-terms.json', license: 'MIT (this repo)', repo: 'aigc-studio' },
      ],
      stats,
    },
    null,
    2,
  )}\n`

  if (check) {
    const [currentJson, currentMeta] = await Promise.all([
      readFile(OUT_JSON, 'utf8').catch(() => ''),
      readFile(OUT_META, 'utf8').catch(() => ''),
    ])
    if (currentJson !== json || currentMeta !== meta) {
      fail('词库与 tools/data 输入不同步：请运行 `npm run lexicon:build` 后提交产物')
    }
    console.log(`lexicon:check ok rows=${rows.length} zh=${stats.withChinese}`)
    return
  }

  await mkdir(dirname(OUT_JSON), { recursive: true })
  await writeFile(OUT_JSON, json, 'utf8')
  await writeFile(OUT_META, meta, 'utf8')
  const sizeKb = Math.round(Buffer.byteLength(json) / 102.4) / 10
  console.log(
    `lexicon:build rows=${rows.length} zh=${stats.withChinese} photo=${stats.photo} size=${sizeKb}KB`,
  )

  if (sizeKb > 2400) fail(`词库 ${sizeKb}KB 超出 2.4MB 预算：请缩小 TOP_TAGS 或 MAX_ALIAS`)

  const pinyinPath = join(ROOT, 'shared/data/pinyin.json')
  if (!existsSync(pinyinPath)) {
    console.log(
      '提示：缺少 shared/data/pinyin.json（拼音联想会退化为纯中文匹配），可运行 `python tools/gen-pinyin.py` 生成',
    )
  }
}

await main()
