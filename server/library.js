/**
 * 本地作品库：收藏与删除的持久化。
 *
 * 存放在 `<workspace>/.aigc-studio/library.json`，与产物目录分离，
 * 这样清理 outputs 不会丢收藏标记，反过来删图也不影响库文件。
 *
 * 结构：
 *   { "favorites": ["outputs/<job>/<file>.png"],
 *     "deleted": [{ "path": "...", "at": "2026-11-09T..." }] }
 *
 * 并发与崩溃安全（多窗口同时收藏/删除）：
 *  - 写入统一走 `serialize()` 的进程内串行队列，读-改-写不会交错丢更新；
 *  - 落盘用「同目录临时文件 + rename」原子替换，读者永远看到完整旧文件或完整新文件，
 *    进程在写入中途被杀也只会留下一个可忽略的临时文件；
 *  - 文件损坏时 readLibrary 只用于展示：返回空库并附 `notes`（不静默）；**写入路径不会把
 *    读取失败当成空库**，I/O 错误或 JSON 损坏一律返回 `library_unreadable`，原文件保持不动，
 *    避免「读失败 → 空库 → 覆写」永久清空用户收藏。只有 ENOENT 才按合法空库处理。
 */

import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { LIMITS } from '../shared/contract.js'
import { createSerialQueue, writeFileAtomic } from './fs-atomic.js'
import { META_DIR, workspaceRoot } from './paths.js'

const LIBRARY_FILE = 'library.json'
const MAX_DELETED = 500
const MAX_COLLECTION_NAME = Number(LIMITS.libraryCollections?.maxName) || 60
const MAX_COLLECTIONS = Number(LIMITS.libraryCollections?.maxCollections) || 50
const MAX_COLLECTION_PATHS = Number(LIMITS.libraryCollections?.maxPaths) || 2000

function libraryPath(ctx) {
  return join(workspaceRoot(ctx), META_DIR, LIBRARY_FILE)
}

function emptyLibrary() {
  return { favorites: [], deleted: [], collections: [] }
}

function normalize(value) {
  const list = Array.isArray(value) ? value : []
  return [...new Set(list.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim().replace(/\\/g, '/')))]
}

function normalizeCollection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  const name = typeof value.name === 'string' ? value.name.trim().slice(0, MAX_COLLECTION_NAME) : ''
  if (!id || !name) return null
  const createdAt = typeof value.createdAt === 'string' ? value.createdAt : ''
  const updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : createdAt
  return {
    id,
    name,
    paths: normalize(value.paths).slice(0, MAX_COLLECTION_PATHS),
    createdAt,
    updatedAt,
  }
}

function normalizeCollections(value) {
  const list = Array.isArray(value) ? value : []
  const seen = new Set()
  const collections = []
  for (const item of list) {
    const entry = normalizeCollection(item)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    collections.push(entry)
    if (collections.length >= MAX_COLLECTIONS) break
  }
  return collections
}

function nameTaken(collections, name, exceptId = '') {
  const key = name.trim().toLowerCase()
  return collections.some(item => item.id !== exceptId && item.name.trim().toLowerCase() === key)
}

/** 把文件内容解析成库对象；格式不合法时抛错，由调用方决定降级方式。 */
function parseLibrary(text) {
  const parsed = JSON.parse(text)
  const value = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  return {
    favorites: normalize(value.favorites),
    deleted: Array.isArray(value.deleted) ? value.deleted.filter((item) => item && typeof item.path === 'string') : [],
    collections: normalizeCollections(value.collections),
  }
}

/** 串行化所有写入任务：前一个失败不阻塞后一个。任务在调用时同步入队。 */
const serialize = createSerialQueue()

async function writeLibraryFile(ctx, data) {
  const path = libraryPath(ctx)
  const text = `${JSON.stringify({ favorites: data.favorites, deleted: data.deleted, collections: data.collections }, null, 2)}\n`
  await writeFileAtomic(path, text, {
    ensureDir: true,
    cleanStale: true,
    tempPrefix: `${LIBRARY_FILE}.tmp-`,
    encoding: 'utf8',
  })
  return { favorites: data.favorites, deleted: data.deleted, collections: data.collections }
}

/**
 * 读取作品库。
 * 文件不存在 → 空库（正常首次使用）；解析失败/读取失败 → 空库 + `notes` 说明，
 * 调用方（HTTP 路由）原样透传，前端可据此提示而不是让用户以为收藏被清空。
 */
export async function readLibrary(ctx) {
  try {
    const text = await readFile(libraryPath(ctx), 'utf8')
    return parseLibrary(text)
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyLibrary()
    if (error instanceof SyntaxError) {
      return { ...emptyLibrary(), notes: ['library.json 已损坏，暂按空库显示；写操作已锁定，原文件保持不动'] }
    }
    return { ...emptyLibrary(), notes: [`读取 library.json 失败：${String(error?.code ?? error)}`] }
  }
}

/**
 * 写入路径的严格读取：ENOENT → 合法空库；其余 I/O / 解析失败直接抛错。
 *
 * 公开的 `readLibrary` 为了 GET 展示可以降级为空库 + notes，但写操作绝不能把降级结果
 * 合并后落盘——那会永久清空用户收藏。
 */
async function readLibraryForWrite(ctx) {
  let text
  try {
    text = await readFile(libraryPath(ctx), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyLibrary()
    throw Object.assign(
      new Error(`读取 library.json 失败：${String(error?.code ?? error)}`),
      { code: 'library_unreadable', cause: error },
    )
  }
  try {
    return parseLibrary(text)
  } catch (error) {
    throw Object.assign(
      new Error('library.json 不是合法 JSON，已拒绝写入以保护现有收藏'),
      { code: 'library_unreadable', cause: error },
    )
  }
}

function unreadableResult(error, extra = {}) {
  return {
    ok: false,
    code: 'library_unreadable',
    message: String(error?.message ?? error),
    ...extra,
  }
}

/** 设置 / 取消收藏。 */
export async function setFavorite(ctx, path, favorite) {
  const target = String(path ?? '').trim().replace(/\\/g, '/')
  if (!target) return { ok: false, code: 'invalid_path', favorites: [] }
  try {
    const library = await serialize(async () => {
      const current = await readLibraryForWrite(ctx)
      const set = new Set(current.favorites)
      if (favorite) set.add(target)
      else set.delete(target)
      return writeLibraryFile(ctx, { favorites: [...set].sort(), deleted: current.deleted, collections: current.collections })
    })
    return { ok: true, favorites: library.favorites }
  } catch (error) {
    return unreadableResult(error, { favorites: [] })
  }
}

/** 记录删除：只登记路径，文件由调用方在确认可删后移除。 */
export async function recordDeleted(ctx, paths) {
  const wanted = Array.isArray(paths) ? paths.filter((item) => typeof item === 'string' && item.trim()) : []
  try {
    return await serialize(async () => {
      const current = await readLibraryForWrite(ctx)
      const stamp = new Date().toISOString()
      const known = new Set(current.deleted.map((item) => item.path))
      for (const path of wanted) {
        const target = String(path).trim().replace(/\\/g, '/')
        if (known.has(target)) continue
        current.deleted.unshift({ path: target, at: stamp })
        known.add(target)
      }
      current.deleted = current.deleted.slice(0, MAX_DELETED)
      const deletedSet = new Set(current.deleted.map((item) => item.path))
      const favorites = current.favorites.filter((path) => !deletedSet.has(path))
      // 集合是路径的引用：删图后要把路径从所有集合里摘掉，避免集合里留下裂图。
      const collections = current.collections.map((collection) => {
        const kept = collection.paths.filter((path) => !deletedSet.has(path))
        return kept.length === collection.paths.length
          ? collection
          : { ...collection, paths: kept, updatedAt: stamp }
      })
      return writeLibraryFile(ctx, { favorites, deleted: current.deleted, collections })
    })
  } catch (error) {
    return { ...emptyLibrary(), ...unreadableResult(error) }
  }
}

/**
 * 集合写操作：create / rename / delete / add / remove。
 *
 * 所有动作都走同一把串行锁，读-改-写不会与收藏 / 删除交错；返回最新集合列表，
 * 客户端以服务端结果为准，不做本地乐观合并，避免多窗口下状态分叉。
 *
 * @param {object} ctx 工作区上下文
 * @param {{action?: string, id?: string, name?: string, paths?: string[]}} payload
 * @returns {Promise<{ok: boolean, code?: string, collections: Array<object>}>}
 */
export async function updateCollections(ctx, payload = {}) {
  const action = typeof payload.action === 'string' ? payload.action.trim() : ''
  const id = typeof payload.id === 'string' ? payload.id.trim() : ''
  const rawName = typeof payload.name === 'string' ? payload.name.trim() : ''
  const name = rawName.slice(0, MAX_COLLECTION_NAME)
  const paths = normalize(payload.paths).slice(0, MAX_COLLECTION_PATHS)
  const allowed = new Set(['create', 'rename', 'delete', 'add', 'remove'])
  if (!allowed.has(action)) return { ok: false, code: 'invalid_action', collections: [] }

  try {
    return await serialize(async () => {
      const current = await readLibraryForWrite(ctx)
      let collections = current.collections.slice()
      const stamp = new Date().toISOString()
      const index = id ? collections.findIndex((item) => item.id === id) : -1

      if (action === 'create') {
        if (!name) return { ok: false, code: 'invalid_name', collections }
        if (collections.length >= MAX_COLLECTIONS) return { ok: false, code: 'too_many', collections }
        if (nameTaken(collections, name)) return { ok: false, code: 'duplicate_name', collections }
        collections.unshift({
          id: `col-${randomUUID()}`,
          name,
          paths,
          createdAt: stamp,
          updatedAt: stamp,
        })
      } else {
        if (index < 0) return { ok: false, code: 'not_found', collections }
        const target = collections[index]
        if (action === 'rename') {
          if (!name) return { ok: false, code: 'invalid_name', collections }
          if (nameTaken(collections, name, target.id)) return { ok: false, code: 'duplicate_name', collections }
          collections[index] = { ...target, name, updatedAt: stamp }
        } else if (action === 'delete') {
          collections = collections.filter((item) => item.id !== target.id)
        } else if (action === 'add') {
          collections[index] = { ...target, paths: normalize([...target.paths, ...paths]), updatedAt: stamp }
        } else if (action === 'remove') {
          const removing = new Set(paths)
          collections[index] = { ...target, paths: target.paths.filter((path) => !removing.has(path)), updatedAt: stamp }
        }
      }

      const library = await writeLibraryFile(ctx, {
        favorites: current.favorites,
        deleted: current.deleted,
        collections,
      })
      return { ok: true, collections: library.collections }
    })
  } catch (error) {
    return { ...unreadableResult(error), collections: [] }
  }
}
