/**
 * 本地作品库路由：读取、收藏/取消收藏、批量删除。
 *
 * 路径与方法取自 `shared/contract.js` 的 ROUTES（唯一来源）。
 */

import { unlink } from 'node:fs/promises'

import { LIMITS, ROUTES } from '../../shared/contract.js'
import { sendError, sendJson } from '../http.js'
import { readLibrary, recordDeleted, setFavorite, updateCollections } from '../library.js'
import { exportLibraryZip } from '../libraryExport.js'
import { resolveOutputPath } from '../paths.js'
import { readBodyOr } from '../route-kit.js'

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
        const result = await setFavorite(ctx, body.path, body.favorite !== false)
        if (!result.ok) {
          if (result.code === 'library_unreadable') {
            return sendError(res, 500, result.code, result.message || '作品库读取失败，已拒绝写入以保护现有收藏')
          }
          return sendError(res, 400, result.code, '路径无效')
        }
        const db = workspaceDbManager?.current?.()
        if (db) {
          try {
            if (!db.setFavorite(body.path, body.favorite !== false)) {
              db.upsertWork({ id: body.path, path: body.path, favorite: body.favorite !== false })
            }
          } catch {}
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
        const db = workspaceDbManager?.current?.()
        if (db && Array.isArray(result.collections)) {
          try {
            if (action === 'delete' && typeof body.id === 'string') db.deleteCollection(body.id)
            else {
              for (const col of result.collections) db.upsertCollection(col)
            }
          } catch {}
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
            removed.push(String(path).replace(/\\/g, '/'))
          } catch (error) {
            failed.push({ path, code: String(error?.code ?? 'unlink_failed') })
          }
        }
        const library = await recordDeleted(ctx, removed)
        if (library.ok === false) {
          return sendError(res, 500, library.code, library.message || '作品库读取失败，已拒绝写入以保护现有收藏')
        }
        const db = workspaceDbManager?.current?.()
        if (db && removed.length > 0) {
          try {
            db.softDeleteWorks(removed)
          } catch {}
        }
        if (removed.length > 0) eventBus?.emit('library.changed', { action: 'deleted', paths: removed })
        sendJson(res, 200, { ok: failed.length === 0, removed, failed, favorites: library.favorites })
      },
    },
  ]
}
