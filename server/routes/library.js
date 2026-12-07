/**
 * 本地作品库路由：读取、收藏/取消收藏、批量删除。
 *
 * 路径与方法取自 `shared/contract.js` 的 ROUTES（唯一来源）。
 */

import { randomUUID } from 'node:crypto'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { LIMITS, ROUTES } from '../../shared/contract.js'
import { sendError, sendJson } from '../http.js'
import { readLibrary, recordDeleted, setFavorite, updateCollections } from '../library.js'
import { exportLibraryZip } from '../libraryExport.js'
import { resolveOutputPath } from '../paths.js'
import { sidecarPathFor } from '../prompt-engine/post-eval.js'
import { readBodyOr } from '../route-kit.js'

/**
 * 在作品所在目录的 meta.json 中给对应图片打上 deletedAt 墓碑。
 * 保留提示词与参数配方，同时让后续巡检/恢复逻辑能区分「用户主动删除」与「异常丢图」。
 */
async function markDeletedInMeta(absoluteFilePath) {
  const fileName = basename(absoluteFilePath)
  const metaPath = join(dirname(absoluteFilePath), 'meta.json')
  const raw = await readFile(metaPath, 'utf8')
  const meta = JSON.parse(raw)
  if (!meta || !Array.isArray(meta.images)) return
  let changed = false
  const stamp = new Date().toISOString()
  for (const item of meta.images) {
    if (item && item.file === fileName && !item.deletedAt) {
      item.deletedAt = stamp
      changed = true
    }
  }
  if (!changed) return
  await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
}

/**
 * @param {{ ctx: object, log: object }} deps
 */
export function createLibraryRoutes({ ctx, log, eventBus = null, workspaceDbManager = null }) {
  return [
    {
      name: 'library',
      path: ROUTES.library.path,
      method: ROUTES.library.method,
      async handler(req, res) {
        const db = workspaceDbManager?.current?.()
        if (db) {
          return sendJson(res, 200, {
            favorites: db.listFavoritePaths(),
            deleted: db.listDeletedRecords(),
            collections: db.listCollections(),
          })
        }
        sendJson(res, 200, await readLibrary(ctx))
      },
    },
    {
      name: 'library-favorite',
      path: ROUTES.libraryFavorite.path,
      method: ROUTES.libraryFavorite.method,
      async handler(req, res) {
        const body = await readBodyOr(req, null, log)
        if (!body || typeof body.path !== 'string') return sendError(res, 400, 'invalid_body', '缺少 path')
        const normalizedPath = body.path.trim().replace(/\\/g, '/')
        if (!normalizedPath) return sendError(res, 400, 'invalid_path', '路径无效')
        const favorite = body.favorite !== false
        const db = workspaceDbManager?.current?.()
        if (db) {
          if (!db.setFavorite(normalizedPath, favorite)) {
            db.upsertWork({ id: normalizedPath, path: normalizedPath, favorite })
          }
          eventBus?.emit('library.changed', { action: 'favorited', paths: [normalizedPath] })
          return sendJson(res, 200, {
            ok: true,
            path: normalizedPath,
            favorite,
            favorites: db.listFavoritePaths(),
          })
        }
        const result = await setFavorite(ctx, body.path, favorite)
        if (!result.ok) {
          if (result.code === 'library_unreadable') {
            return sendError(res, 500, result.code, result.message || '作品库读取失败，已拒绝写入以保护现有收藏')
          }
          return sendError(res, 400, result.code, '路径无效')
        }
        eventBus?.emit('library.changed', { action: 'favorited', paths: [body.path] })
        sendJson(res, 200, result)
      },
    },
    {
      name: 'library-collections',
      path: ROUTES.libraryCollections.path,
      method: ROUTES.libraryCollections.method,
      async handler(req, res) {
        const body = await readBodyOr(req, null, log)
        if (!body || typeof body !== 'object') return sendError(res, 400, 'invalid_body', '缺少集合操作')
        const action = typeof body.action === 'string' ? body.action.trim() : ''
        if (!['create', 'rename', 'delete', 'add', 'remove'].includes(action)) {
          return sendError(res, 400, 'invalid_action', '不支持的集合操作')
        }
        const paths = Array.isArray(body.paths) ? body.paths.filter((item) => typeof item === 'string') : []
        if (paths.length > LIMITS.libraryCollections.maxPaths) {
          return sendError(res, 400, 'too_many', `一次最多操作 ${LIMITS.libraryCollections.maxPaths} 张`)
        }
        const db = workspaceDbManager?.current?.()
        if (db) {
          const existing = db.listCollections()
          const now = new Date().toISOString()
          const maxCollections = Number(LIMITS.libraryCollections?.maxCollections) || 50
          const maxName = Number(LIMITS.libraryCollections?.maxName) || 60
          if (action === 'create') {
            const name = typeof body.name === 'string' ? body.name.trim().slice(0, maxName) : ''
            if (!name) return sendError(res, 400, 'invalid_name', '集合名不能为空')
            if (existing.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
              return sendError(res, 400, 'duplicate_name', '已有同名集合')
            }
            if (existing.length >= maxCollections) {
              return sendError(res, 400, 'too_many', `集合数量已达上限（${maxCollections}）`)
            }
            db.upsertCollection({ id: randomUUID(), name, paths, createdAt: now, updatedAt: now })
          } else if (action === 'delete') {
            if (typeof body.id !== 'string' || !db.deleteCollection(body.id)) {
              return sendError(res, 400, 'not_found', '集合不存在')
            }
          } else {
            const target = existing.find((c) => c.id === body.id)
            if (!target) return sendError(res, 400, 'not_found', '集合不存在')
            if (action === 'rename') {
              const name = typeof body.name === 'string' ? body.name.trim().slice(0, maxName) : ''
              if (!name) return sendError(res, 400, 'invalid_name', '集合名不能为空')
              if (existing.some((c) => c.id !== target.id && c.name.toLowerCase() === name.toLowerCase())) {
                return sendError(res, 400, 'duplicate_name', '已有同名集合')
              }
              db.upsertCollection({ ...target, name, updatedAt: now })
            } else if (action === 'add') {
              const merged = [...new Set([...target.paths, ...paths.map((p) => p.trim().replace(/\\/g, '/')).filter(Boolean)])]
              db.upsertCollection({ ...target, paths: merged.slice(0, LIMITS.libraryCollections.maxPaths), updatedAt: now })
            } else if (action === 'remove') {
              const removeSet = new Set(paths.map((p) => p.trim().replace(/\\/g, '/')))
              db.upsertCollection({ ...target, paths: target.paths.filter((p) => !removeSet.has(p)), updatedAt: now })
            }
          }
          eventBus?.emit('library.changed', { action: 'collections', paths })
          return sendJson(res, 200, { ok: true, collections: db.listCollections() })
        }
        const result = await updateCollections(ctx, {
          action,
          id: body.id,
          name: body.name,
          paths,
        })
        if (!result.ok) {
          const messages = {
            invalid_action: '不支持的集合操作',
            invalid_name: '集合名不能为空',
            duplicate_name: '已有同名集合',
            too_many: `集合数量已达上限（${LIMITS.libraryCollections.maxCollections}）`,
            not_found: '集合不存在',
            library_unreadable: '作品库读取失败，已拒绝写入以保护现有收藏',
          }
          return sendError(res, 400, result.code, messages[result.code] || '集合操作未完成')
        }
        eventBus?.emit('library.changed', { action: 'collections', paths })
        sendJson(res, 200, { ok: true, collections: result.collections })
      },
    },
    {
      name: 'library-export',
      path: ROUTES.libraryExport.path,
      method: ROUTES.libraryExport.method,
      async handler(req, res) {
        const body = await readBodyOr(req, null, log)
        const paths = Array.isArray(body?.paths) ? body.paths.filter((item) => typeof item === 'string') : []
        if (paths.length === 0) return sendError(res, 400, 'invalid_body', '缺少 paths')
        if (paths.length > LIMITS.libraryExport.maxPaths) {
          return sendError(res, 400, 'too_many', `一次最多导出 ${LIMITS.libraryExport.maxPaths} 张`)
        }
        const result = await exportLibraryZip(ctx, paths, body?.name)
        if (!result.ok) {
          const messages = {
            invalid_request: '没有可导出的路径',
            too_many: `一次最多导出 ${LIMITS.libraryExport.maxPaths} 张`,
            too_large: '所选作品合计超过导出体积上限',
            not_found: '所选作品都不在产物目录内',
            internal_error: 'ZIP 打包失败',
          }
          return sendError(res, 400, result.code, messages[result.code] || '导出未完成')
        }
        const safeName = result.name.replace(/[^\w.-]+/g, '_')
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': String(result.bytes.length),
          'content-disposition': `attachment; filename="${safeName}"`,
          'cache-control': 'no-store',
        })
        res.end(result.bytes)
      },
    },
    {
      name: 'library-delete',
      path: ROUTES.libraryDelete.path,
      method: ROUTES.libraryDelete.method,
      async handler(req, res) {
        const body = await readBodyOr(req, null, log)
        const requested = Array.isArray(body?.paths) ? body.paths.filter((item) => typeof item === 'string') : []
        if (requested.length === 0) return sendError(res, 400, 'invalid_body', '缺少 paths')
        if (requested.length > LIMITS.libraryDelete.maxPaths) {
          return sendError(res, 400, 'too_many', `一次最多删除 ${LIMITS.libraryDelete.maxPaths} 张`)
        }

        const removed = []
        const failed = []
        for (const path of requested) {
          // 只允许删除 outputs 内的文件；解析失败一律拒绝，防止越权。
          const found = await resolveOutputPath(ctx, path).catch((error) => {
            log.debug('待删路径解析失败（按 not_found 记）', error?.message ?? error)
            return null
          })
          if (!found) {
            failed.push({ path, code: 'not_found' })
            continue
          }
          try {
            await unlink(found.absolute)
            // M3 轨道 A：删除作品时同步清理同 stem 的 `<stem>.attr.json.gz` 归因 sidecar。
            await unlink(sidecarPathFor(found.absolute)).catch(() => {})
            // 在同目录 meta.json 标记 deletedAt 墓碑，保留提示词配方同时区分「主动删除」与「异常丢图」。
            await markDeletedInMeta(found.absolute).catch(() => {})
            removed.push(String(path).replace(/\\/g, '/'))
          } catch (error) {
            failed.push({ path, code: String(error?.code ?? 'unlink_failed') })
          }
        }
        const db = workspaceDbManager?.current?.()
        if (db) {
          if (removed.length > 0) {
            db.softDeleteWorks(removed)
            eventBus?.emit('library.changed', { action: 'deleted', paths: removed })
          }
          return sendJson(res, 200, { ok: failed.length === 0, removed, failed, favorites: db.listFavoritePaths() })
        }
        const library = await recordDeleted(ctx, removed)
        if (library.ok === false) {
          return sendError(res, 500, library.code, library.message || '作品库读取失败，已拒绝写入以保护现有收藏')
        }
        if (removed.length > 0) eventBus?.emit('library.changed', { action: 'deleted', paths: removed })
        sendJson(res, 200, { ok: failed.length === 0, removed, failed, favorites: library.favorites })
      },
    },
  ]
}
