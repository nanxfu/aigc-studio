/**
 * 作品库批量导出：把所选产物与同目录 meta.json 打成一个 ZIP。
 *
 * 只读 outputs/ 内的常规文件；路径统一走 resolveOutputPath，越界 / 不存在一律跳过。
 * 归档条目使用产物相对路径（outputs/<job>/<file>），同名 job 目录只补一次 meta.json。
 */

import { readFile, stat } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'

import { LIMITS } from '../shared/contract.js'

import { createZip } from './bundle.js'
import { resolveOutputPath } from './paths.js'

const MAX_PATHS = Number(LIMITS.libraryExport?.maxPaths) || 100
const MAX_BYTES = Number(LIMITS.libraryExport?.maxBytes) || 256 * 1024 * 1024

function safeArchiveName(value) {
  const name = String(value || 'collection').trim().replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60)
  return name || 'collection'
}

/**
 * @param {object} ctx 工作区上下文
 * @param {string[]} paths 产物相对路径
 * @param {string} name 归档名（不含扩展名）
 * @returns {Promise<{ok: boolean, code?: string, name?: string, bytes?: Buffer}>}
 */
export async function exportLibraryZip(ctx, paths, name = 'collection') {
  const list = [...new Set((Array.isArray(paths) ? paths : [])
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim()))]
  if (list.length === 0) return { ok: false, code: 'invalid_request' }
  if (list.length > MAX_PATHS) return { ok: false, code: 'too_many' }

  const entries = []
  const seenMeta = new Set()
  let totalBytes = 0

  for (const path of list) {
    const found = await resolveOutputPath(ctx, path).catch(() => null)
    if (!found) continue
    const info = await stat(found.absolute).catch(() => null)
    if (!info?.isFile()) continue
    totalBytes += info.size
    if (totalBytes > MAX_BYTES) return { ok: false, code: 'too_large' }
    const data = await readFile(found.absolute).catch(() => null)
    if (!data) continue
    entries.push({ name: found.relative, data })

    const metaPath = join(dirname(found.absolute), 'meta.json')
    if (seenMeta.has(metaPath)) continue
    seenMeta.add(metaPath)
    const meta = await readFile(metaPath).catch(() => null)
    if (!meta) continue
    entries.push({ name: posix.join(posix.dirname(found.relative), 'meta.json'), data: meta })
  }

  if (entries.length === 0) return { ok: false, code: 'not_found' }
  try {
    return { ok: true, name: `${safeArchiveName(name)}.zip`, bytes: createZip(entries) }
  } catch (error) {
    return { ok: false, code: 'internal_error', message: String(error?.message ?? error) }
  }
}
