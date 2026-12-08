/**
 * 本地 `.txt` Wildcards 词表加载与检索（L1 可选扩展）。
 *
 * 兼容社区常见目录结构（如 `wan2gp-wildcards`、`sd-wildcards`）：
 *  - 自动扫描 `<workspace>/.aigc-studio/wildcards/` 与 `<workspace>/wildcards/`（及 `AIGC_STUDIO_WILDCARDS_DIR`）；
 *  - 支持嵌套子目录（如 `nsfw/positions.txt`、`camera/shot.txt`），文件名与相对路径自动作为分组名；
 *  - 解析规则：忽略空行与 `#` 注释行，剥离 `N::` 权重前缀，支持可选 `phrase | 中文说明` 或 `phrase\t中文说明`；
 *  - 轻量 TTL 缓存（默认 5s），用户放入或编辑 `.txt` 后无需重启即可生效。
 */

import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join, relative, resolve, sep } from 'node:path'

import { TAG_CATEGORY } from '../../shared/tag-lexicon.js'
import { META_DIR } from '../paths.js'

const MAX_DEPTH = 4
const MAX_FILES = 200
const MAX_ENTRIES = 20000
const MAX_FILE_BYTES = 512 * 1024
const CACHE_TTL_MS = 5000

/** `N::phrase`（wan2gp-wildcards / Dynamic Prompts 权重前缀）。 */
const WEIGHT_PREFIX_RE = /^\d+(?:\.\d+)?::\s*/

/** 仅用于展示的简短徽章名：`nsfw/positions` → `nsfw/positions`，过长时取最后两段。 */
function formatGroupBadge(group) {
  const clean = String(group ?? '').trim()
  if (!clean) return 'Wildcard'
  const parts = clean.split('/').filter(Boolean)
  const label = parts.length > 2 ? parts.slice(-2).join('/') : parts.join('/')
  return label.length > 24 ? label.slice(0, 24) : label
}

/**
 * 解析单个 `.txt` wildcard 文件内容。
 *
 * @param {string} content
 * @param {string} [group='']
 * @returns {Array<{ tag: string, zh: string, group: string, badge: string }>}
 */
export function parseWildcardLines(content, group = '') {
  const lines = String(content ?? '').split(/\r?\n/)
  const badge = formatGroupBadge(group)
  const out = []
  const seen = new Set()

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const unweighted = trimmed.replace(WEIGHT_PREFIX_RE, '').trim()
    if (!unweighted) continue

    let tag = unweighted
    let zh = ''
    const pipeIdx = unweighted.indexOf('|')
    const tabIdx = unweighted.indexOf('\t')
    const splitIdx =
      pipeIdx > 0 && (tabIdx < 0 || pipeIdx < tabIdx)
        ? pipeIdx
        : tabIdx > 0
          ? tabIdx
          : -1
    if (splitIdx > 0) {
      tag = unweighted.slice(0, splitIdx).trim()
      zh = unweighted.slice(splitIdx + 1).trim()
    }
    if (!tag || tag.length > 240) continue

    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ tag, zh, group, badge })
  }
  return out
}

/**
 * 计算当前工作区对应的 wildcards 搜索目录列表（按优先级去重）。
 *
 * @param {string | { get?: (key: string) => any } | null | undefined} workspaceOrCtx
 * @param {string[]} [extraDirs]
 * @returns {string[]}
 */
export function resolveWildcardDirs(workspaceOrCtx, extraDirs = []) {
  const dirs = []
  const pushDir = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (!trimmed) return
    const resolved = resolve(trimmed)
    if (!dirs.includes(resolved)) dirs.push(resolved)
  }

  if (Array.isArray(extraDirs)) {
    for (const dir of extraDirs) pushDir(dir)
  }

  let root = ''
  if (typeof workspaceOrCtx === 'string') {
    root = workspaceOrCtx.trim()
  } else if (workspaceOrCtx && typeof workspaceOrCtx.get === 'function') {
    try {
      const wd = workspaceOrCtx.get('workingDirectory')
      if (wd?.defaultDirectory) root = String(wd.defaultDirectory).trim()
    } catch {}
  }
  if (root) {
    pushDir(join(root, META_DIR, 'wildcards'))
    pushDir(join(root, 'wildcards'))
  }

  if (typeof process.env.AIGC_STUDIO_WILDCARDS_DIR === 'string') {
    for (const part of process.env.AIGC_STUDIO_WILDCARDS_DIR.split(/[,;]/)) {
      pushDir(part)
    }
  }
  return dirs
}

async function collectTxtFiles(rootDir, currentDir, depth, results) {
  if (depth > MAX_DEPTH || results.length >= MAX_FILES) return
  let entries
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (results.length >= MAX_FILES) break
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      await collectTxtFiles(rootDir, full, depth + 1, results)
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.txt') {
      const rel = relative(rootDir, full).split(sep).join('/')
      const group = rel.replace(/\.txt$/i, '')
      results.push({ path: full, group: group || basename(entry.name, '.txt') })
    }
  }
}

const cacheByKey = new Map()

/** 清除缓存（供测试使用）。 */
export function clearWildcardsCache() {
  cacheByKey.clear()
}

/**
 * 加载指定目录集合下的全部 `.txt` wildcard 条目（带轻量 TTL 缓存）。
 *
 * @param {{ dirs?: string[], force?: boolean }} [options]
 * @returns {Promise<{ entries: Array<{ tag: string, zh: string, group: string, badge: string, tagLower: string, zhLower: string, groupLower: string }>, files: number, dirs: string[] }>}
 */
export async function loadWildcards({ dirs = [], force = false } = {}) {
  const normalizedDirs = Array.isArray(dirs)
    ? dirs.filter((d) => typeof d === 'string' && d.trim()).map((d) => resolve(d.trim()))
    : []
  if (normalizedDirs.length === 0) {
    return { entries: [], files: 0, dirs: [] }
  }

  const key = normalizedDirs.join('\0')
  const now = Date.now()
  const cached = cacheByKey.get(key)
  if (!force && cached && now - cached.loadedAt < CACHE_TTL_MS) {
    return cached.data
  }

  const existingDirs = normalizedDirs.filter((dir) => existsSync(dir))
  const entries = []
  const seenGlobal = new Set()
  let fileCount = 0

  for (const dir of existingDirs) {
    const files = []
    await collectTxtFiles(dir, dir, 0, files)
    for (const file of files) {
      if (entries.length >= MAX_ENTRIES) break
      const info = await stat(file.path).catch(() => null)
      if (!info || !info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) continue
      const content = await readFile(file.path, 'utf8').catch(() => null)
      if (typeof content !== 'string') continue
      fileCount += 1
      const parsed = parseWildcardLines(content, file.group)
      for (const item of parsed) {
        if (entries.length >= MAX_ENTRIES) break
        const dedupeKey = item.tag.toLowerCase()
        if (seenGlobal.has(dedupeKey)) continue
        seenGlobal.add(dedupeKey)
        entries.push({
          ...item,
          tagLower: dedupeKey,
          zhLower: item.zh.toLowerCase(),
          groupLower: item.group.toLowerCase(),
        })
      }
    }
  }

  const data = { entries, files: fileCount, dirs: existingDirs }
  cacheByKey.set(key, { loadedAt: now, data })
  return data
}

/**
 * 在本地 wildcards 词表中按短语 / 中文说明 / 分组路径检索候选项。
 *
 * @param {string} query
 * @param {{ dirs?: string[], limit?: number }} [options]
 */
export async function searchWildcards(query, { dirs = [], limit = 8 } = {}) {
  const q = String(query ?? '').trim().toLowerCase()
  if (!q || !Array.isArray(dirs) || dirs.length === 0) return []
  const max = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(50, Number(limit))) : 8
  const { entries } = await loadWildcards({ dirs })
  if (entries.length === 0) return []

  const scored = []
  for (const entry of entries) {
    let score = 0
    if (entry.tagLower === q || (entry.zhLower && entry.zhLower === q)) score = 100
    else if (entry.tagLower.startsWith(q) || (entry.zhLower && entry.zhLower.startsWith(q))) score = 85
    else if (entry.groupLower === q || entry.groupLower.endsWith(`/${q}`)) score = 75
    else if (entry.tagLower.includes(q) || (entry.zhLower && entry.zhLower.includes(q))) score = 65
    else if (entry.groupLower.includes(q)) score = 50
    if (score > 0) scored.push({ entry, score })
  }

  if (scored.length === 0) return []
  scored.sort((a, b) => b.score - a.score || a.entry.tag.length - b.entry.tag.length)
  return scored.slice(0, max).map(({ entry }) => ({
    tag: entry.tag,
    zh: entry.zh ? [entry.zh] : [],
    cat: TAG_CATEGORY.video,
    count: 0,
    source: 'wildcard',
    badge: entry.badge,
  }))
}

/** 返回本地 wildcards 词表加载状态（用于 `/api/tags/status`）。 */
export async function wildcardsStatus({ dirs = [] } = {}) {
  const { entries, files, dirs: activeDirs } = await loadWildcards({ dirs })
  return {
    count: entries.length,
    files,
    dirs: activeDirs,
  }
}
