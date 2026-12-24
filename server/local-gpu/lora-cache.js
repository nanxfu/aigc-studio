/**
 * LoRA 读卡器第 2 / 3 层本地缓存（纯 Node，落盘 best-effort）。
 *
 * 设计要点：
 *  - 第 2 层按文件身份 `(inode, mtime, size)` 命中缓存，文件被替换 / 改写 / 改 mtime 即失效；
 *  - 第 3 层 AI 读卡结果按内容键缓存，避免同一 LoRA 重复调用外部 LLM；
 *  - 读写磁盘失败（只读目录、损坏 JSON）一律降级为内存缓存，绝不阻断导入。
 */

import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const CACHE_VERSION = 1
const MAX_ENTRIES = 300

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

function safeJsonParse(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function readDoc(file, version) {
  if (!file || !existsSync(file)) return null
  const parsed = safeJsonParse(readFileSync(file, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || parsed.version !== version) return null
  return parsed
}

function writeDoc(file, document) {
  if (!file) return
  let tmp = ''
  try {
    mkdirSync(dirname(file), { recursive: true })
    tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(document), 'utf8')
    renameSync(tmp, file)
  } catch {
    if (tmp) {
      try {
        unlinkSync(tmp)
      } catch {}
    }
  }
}

function trimMap(map, max) {
  while (map.size > max) {
    const first = map.keys().next()
    if (first.done) break
    map.delete(first.value)
  }
}

/** 读取文件身份：`(inode, mtime, size)`，缺字段时退化但保持稳定比较。 */
export async function fileIdentityOf(filePath) {
  const info = await stat(filePath)
  const ino = Number.isFinite(info.ino) && info.ino > 0 ? info.ino : 0
  const mtimeMs = Number.isFinite(info.mtimeMs) ? info.mtimeMs : Number(info.mtime || 0) * 1000
  const size = Number.isFinite(info.size) ? info.size : 0
  return { ino, mtimeMs, size }
}

export function identityMatches(left, right) {
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  return (
    Number(left.ino) === Number(right.ino) &&
    Number(left.mtimeMs) === Number(right.mtimeMs) &&
    Number(left.size) === Number(right.size)
  )
}

/** 流式计算文件 SHA-256（大文件不整包读入内存）。 */
export async function fileSha256Of(filePath, { signal } = {}) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath, { signal })) hash.update(chunk)
  return hash.digest('hex').toLowerCase()
}

/**
 * 第 2 层哈希反查缓存：路径身份表 + 哈希表。
 *
 * @param {{ file?: string, maxEntries?: number }} [options]
 */
export function createLoraLookupCache({ file = '', maxEntries = MAX_ENTRIES } = {}) {
  const filePath = text(file, 1024) ? resolve(text(file, 1024)) : ''
  const max = Math.max(1, Number(maxEntries) || MAX_ENTRIES)
  const byPath = new Map()
  const byHash = new Map()
  let loaded = false

  function ensureLoaded() {
    if (loaded) return
    loaded = true
    const doc = readDoc(filePath, CACHE_VERSION)
    if (!doc) return
    const rows = Array.isArray(doc.entries) ? doc.entries : []
    for (const row of rows.slice(-max)) {
      if (!row || typeof row !== 'object') continue
      const path = text(row.path, 1024)
      if (!path || !row.identity || !row.result || typeof row.result !== 'object') continue
      byPath.set(path, {
        identity: row.identity,
        sha256: text(row.sha256, 64).toLowerCase(),
        result: row.result,
        storedAt: Number(row.storedAt) || Date.now(),
      })
    }
    const hashes = doc.hashes && typeof doc.hashes === 'object' ? Object.entries(doc.hashes) : []
    for (const [key, value] of hashes.slice(-max)) {
      if (!/^[a-f0-9]{64}$/i.test(key) || !value || typeof value !== 'object') continue
      byHash.set(key.toLowerCase(), value)
    }
  }

  function persist() {
    if (!filePath) return
    const entries = [...byPath.entries()].slice(-max).map(([path, entry]) => ({
      path,
      identity: entry.identity,
      sha256: entry.sha256,
      result: entry.result,
      storedAt: entry.storedAt,
    }))
    const hashes = Object.fromEntries([...byHash.entries()].slice(-max))
    writeDoc(filePath, { version: CACHE_VERSION, entries, hashes })
  }

  return {
    getByIdentity(path, identity) {
      ensureLoaded()
      const key = resolve(String(path || ''))
      const entry = byPath.get(key)
      if (!entry || !identityMatches(entry.identity, identity)) return null
      return entry.result
    },
    getByHash(sha256) {
      ensureLoaded()
      const key = text(sha256, 64).toLowerCase()
      if (!/^[a-f0-9]{64}$/.test(key)) return null
      const result = byHash.get(key)
      return result && typeof result === 'object' ? result : null
    },
    setIdentity(path, identity, sha256, result) {
      if (!path || !identity || !result || typeof result !== 'object') return
      ensureLoaded()
      const key = resolve(String(path))
      const clean = { ...result }
      delete clean.cached
      byPath.delete(key)
      byPath.set(key, {
        identity: { ...identity },
        sha256: text(sha256, 64).toLowerCase(),
        result: clean,
        storedAt: Date.now(),
      })
      trimMap(byPath, max)
      persist()
    },
    setHash(sha256, result) {
      const key = text(sha256, 64).toLowerCase()
      if (!/^[a-f0-9]{64}$/.test(key) || !result || typeof result !== 'object') return
      ensureLoaded()
      const clean = { ...result }
      delete clean.cached
      byHash.delete(key)
      byHash.set(key, clean)
      trimMap(byHash, max)
      persist()
    },
    clear() {
      byPath.clear()
      byHash.clear()
      loaded = true
      persist()
    },
    snapshot() {
      ensureLoaded()
      return { entries: [...byPath.entries()], hashes: [...byHash.entries()] }
    },
  }
}

/**
 * 第 3 层 AI 语义读卡缓存：按内容 / 资源哈希缓存结构化结果。
 *
 * @param {{ file?: string, maxEntries?: number }} [options]
 */
export function createLoraCardAiCache({ file = '', maxEntries = MAX_ENTRIES } = {}) {
  const filePath = text(file, 1024) ? resolve(text(file, 1024)) : ''
  const max = Math.max(1, Number(maxEntries) || MAX_ENTRIES)
  const entries = new Map()
  let loaded = false

  function ensureLoaded() {
    if (loaded) return
    loaded = true
    const doc = readDoc(filePath, CACHE_VERSION)
    if (!doc) return
    const rows = Array.isArray(doc.entries) ? doc.entries : []
    for (const row of rows.slice(-max)) {
      if (!row || typeof row !== 'object') continue
      const key = text(row.key, 128)
      if (!key || !row.value || typeof row.value !== 'object') continue
      entries.set(key, { value: row.value, storedAt: Number(row.storedAt) || Date.now() })
    }
  }

  function persist() {
    if (!filePath) return
    const rows = [...entries.entries()].slice(-max).map(([key, entry]) => ({
      key,
      value: entry.value,
      storedAt: entry.storedAt,
    }))
    writeDoc(filePath, { version: CACHE_VERSION, entries: rows })
  }

  return {
    get(key) {
      ensureLoaded()
      const entry = entries.get(text(key, 128))
      return entry && entry.value && typeof entry.value === 'object' ? entry.value : null
    },
    set(key, value) {
      const cleanKey = text(key, 128)
      if (!cleanKey || !value || typeof value !== 'object') return
      ensureLoaded()
      entries.delete(cleanKey)
      entries.set(cleanKey, { value: { ...value }, storedAt: Date.now() })
      trimMap(entries, max)
      persist()
    },
    clear() {
      entries.clear()
      loaded = true
      persist()
    },
    snapshot() {
      ensureLoaded()
      return [...entries.entries()]
    },
  }
}
