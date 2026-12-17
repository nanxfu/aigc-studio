import { readFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { crc32 } from './bundle.js'
import { parseImageHeader } from './image-meta.js'
import { resolveOutputPath } from './paths.js'
import { writeFileAtomic } from './fs-atomic.js'
import { inspectGlb } from './mesh3d.js'
import { inspectSpzOrPly } from './spatial3dgs.js'

function validPreviewPng(bytes) {
  const header = parseImageHeader(bytes)
  if (header?.format !== 'png' || header.width !== 320 || header.height !== 320
    || bytes[24] !== 8 || ![2, 6].includes(bytes[25]) || bytes[28] !== 0) return false
  const idat = []
  let ended = false
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + 8 + length
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT') idat.push(bytes.subarray(offset + 8, end))
    if (type === 'IEND') { ended = length === 0 && end + 4 === bytes.length; break }
    offset = end + 4
  }
  if (!ended || !idat.length) return false
  try {
    const stride = 320 * (bytes[25] === 6 ? 4 : 3) + 1
    const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: stride * 320 })
    return raw.length === stride * 320 && Array.from({ length: 320 }, (_, row) => raw[row * stride]).every((filter) => filter <= 4)
  } catch { return false }
}

/** A preview belongs to an existing, valid 3D mesh or 3DGS work in the current workspace. */
export async function saveMesh3dPreview(ctx, body) {
  const found = await resolveOutputPath(ctx, body?.path).catch(() => null)
  const ext = found ? extname(found.absolute).toLowerCase() : ''
  const allowedExts = ['.glb', '.spz', '.ply']
  if (!found || !allowedExts.includes(ext)) return { ok: false, message: '3D 作品不存在' }
  const meta = await readFile(join(dirname(found.absolute), 'meta.json'), 'utf8').then(JSON.parse).catch(() => null)
  const fileName = found.absolute.split(/[\\/]/).pop()
  const isSpatial3d = meta?.mediaType === 'mesh3d' || meta?.mediaType === 'spatial3dgs'
  if (!isSpatial3d || !meta.images?.some((image) => image.file === fileName)) {
    return { ok: false, message: '该文件不是已保存的 3D 作品' }
  }
  const workBytes = await readFile(found.absolute)
  const inspected = ext === '.glb'
    ? inspectGlb(workBytes)
    : inspectSpzOrPly(workBytes, { ext: ext.slice(1) })
  if (!inspected.ok) return { ok: false, message: inspected.message }
  const data = typeof body?.data === 'string' ? body.data.replace(/^data:image\/png;base64,/, '') : ''
  if (!data || data.length > 1400000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    return { ok: false, message: '预览图必须是 PNG，且不超过 1 MB' }
  }
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > 1024 * 1024 || !validPreviewPng(bytes)) {
    return { ok: false, message: '预览图必须是 320 × 320 PNG' }
  }
  await writeFileAtomic(join(dirname(found.absolute), 'preview.png'), bytes)
  return { ok: true }
}
