/**
 * 单图 3DGS（`tool=spatial3dgs`）产物的 `.spz` / `.ply` 容器校验与统计。
 *
 * 与 `server/mesh3d.js` 的 `inspectGlb` 同构：在 Host 落盘（`saveJobOutput` 建目录写
 * `meta.json`）之前校验解压后的头魔数、版本、点数与精确字节长度，防止隧道截断或损
 * 坏文件写入作品库。
 */

import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

import { SPATIAL3DGS } from '../shared/contract.js'

/** Niantic SPZ 魔数（小端 uint32 读出 `'NGSP'` = `0x5053474e`）。 */
const SPZ_MAGIC = 0x5053474e
const SPZ_HEADER_BYTES = 16
const PLY_TYPE_BYTES = {
  char: 1,
  int8: 1,
  uchar: 1,
  uint8: 1,
  short: 2,
  int16: 2,
  ushort: 2,
  uint16: 2,
  int: 4,
  int32: 4,
  uint: 4,
  uint32: 4,
  float: 4,
  float32: 4,
  double: 8,
  float64: 8,
}

function invalid(message) {
  return { ok: false, message }
}

function shDimOfDegree(degree) {
  if (degree === 0) return 0
  if (degree === 1) return 3
  if (degree === 2) return 8
  if (degree === 3) return 15
  return -1
}

function inspectSpz(buffer, maxBytes) {
  let raw
  try {
    raw = gunzipSync(buffer, { maxOutputLength: Math.max(256 * 1024 * 1024, maxBytes * 8) })
  } catch (error) {
    return invalid(`3DGS .spz 解压失败或文件被截断（${error?.message ?? '未知错误'}）`)
  }
  if (raw.length < SPZ_HEADER_BYTES) {
    return invalid('3DGS .spz 头部不完整（不足 16 字节）')
  }
  const magic = raw.readUInt32LE(0)
  if (magic !== SPZ_MAGIC) {
    return invalid(`3DGS .spz 魔数非法：0x${magic.toString(16)}`)
  }
  const version = raw.readUInt32LE(4)
  if (version !== 2 && version !== 3) {
    return invalid(`3DGS .spz 版本仅支持 v2 / v3，收到 v${version}`)
  }
  const numPoints = raw.readUInt32LE(8)
  if (numPoints <= 0) {
    return invalid('3DGS .spz 不包含任何高斯基元（numPoints=0）')
  }
  const shDegree = raw[12]
  const shDim = shDimOfDegree(shDegree)
  if (shDim < 0) {
    return invalid(`3DGS .spz shDegree=${shDegree} 超出支持范围（0~3）`)
  }
  const fractionalBits = raw[13]
  const rotationBytes = version === 3 ? 4 : 3
  // positions(9) + alphas(1) + colors(3) + scales(3) + rotations(3|4) + sh(shDim*3)
  const stride = 16 + rotationBytes + shDim * 3
  const expectedLength = SPZ_HEADER_BYTES + numPoints * stride
  if (raw.length !== expectedLength) {
    return invalid(
      `3DGS .spz 数据长度与头声明不符（期望 ${expectedLength} 字节，实际 ${raw.length} 字节）`,
    )
  }
  return {
    ok: true,
    stats: {
      bytes: buffer.length,
      uncompressedBytes: raw.length,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      format: 'spz',
      version,
      splats: numPoints,
      shDegree,
      fractionalBits,
    },
  }
}

function inspectPly(buffer) {
  const probeLimit = Math.min(buffer.length, 16 * 1024)
  const headerSlice = buffer.subarray(0, probeLimit).toString('latin1')
  if (!headerSlice.startsWith('ply\n') && !headerSlice.startsWith('ply\r\n')) {
    return invalid('3DGS .ply 缺少 ply 文件头')
  }
  let endToken = 'end_header\n'
  let endIndex = headerSlice.indexOf(endToken)
  if (endIndex === -1) {
    endToken = 'end_header\r\n'
    endIndex = headerSlice.indexOf(endToken)
  }
  if (endIndex === -1) {
    return invalid('3DGS .ply 缺少 end_header 结束标记')
  }
  const headerBytes = Buffer.byteLength(headerSlice.slice(0, endIndex + endToken.length), 'latin1')
  const lines = headerSlice.slice(0, endIndex).split(/\r?\n/)
  const hasLittleEndian = lines.some((line) => line.trim() === 'format binary_little_endian 1.0')
  if (!hasLittleEndian) {
    return invalid('3DGS .ply 必须是 binary_little_endian 1.0 格式')
  }
  let numPoints = 0
  let inVertex = false
  let vertexStride = 0
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('element ')) {
      const match = /^element\s+(\S+)\s+(\d+)$/.exec(line)
      if (!match) return invalid(`3DGS .ply 非法的 element 声明：${line}`)
      inVertex = match[1] === 'vertex'
      if (inVertex) numPoints = Number(match[2])
      continue
    }
    if (inVertex && line.startsWith('property ')) {
      const parts = line.split(/\s+/)
      if (parts[1] === 'list') {
        return invalid('3DGS .ply 顶点属性不支持变长 list')
      }
      const size = PLY_TYPE_BYTES[parts[1]]
      if (!size) return invalid(`3DGS .ply 不支持的属性类型：${parts[1]}`)
      vertexStride += size
    }
  }
  if (!Number.isInteger(numPoints) || numPoints <= 0) {
    return invalid('3DGS .ply 不包含任何高斯基元（vertex=0）')
  }
  if (vertexStride <= 0) {
    return invalid('3DGS .ply 缺少顶点属性声明')
  }
  const expectedLength = headerBytes + numPoints * vertexStride
  if (buffer.length !== expectedLength) {
    return invalid(
      `3DGS .ply 数据长度与顶点声明不符（期望 ${expectedLength} 字节，实际 ${buffer.length} 字节）`,
    )
  }
  return {
    ok: true,
    stats: {
      bytes: buffer.length,
      uncompressedBytes: buffer.length,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      format: 'ply',
      version: 1,
      splats: numPoints,
      shDegree: 0,
      fractionalBits: null,
    },
  }
}

/**
 * 解析并校验 `.spz` 或 `.ply` 高斯溅射产物。
 *
 * @param {Buffer} buffer 二进制文件字节
 * @param {{ ext?: string, maxBytes?: number }} [options]
 * @returns {{ ok: true, stats: object } | { ok: false, message: string }}
 */
export function inspectSpzOrPly(
  buffer,
  { ext = SPATIAL3DGS.defaultFormat, maxBytes = SPATIAL3DGS.maxOutputBytes } = {},
) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return invalid('3DGS 产物为空')
  }
  if (maxBytes > 0 && buffer.length > maxBytes) {
    const limitMb = Math.round((maxBytes / 1024 / 1024) * 10) / 10
    return invalid(`3DGS 产物超过 ${limitMb} MB 上限`)
  }
  const format = String(ext || SPATIAL3DGS.defaultFormat).trim().toLowerCase()
  if (format === 'spz') return inspectSpz(buffer, maxBytes)
  if (format === 'ply') return inspectPly(buffer)
  return invalid(`不支持的 3DGS 格式：${format}`)
}

export default inspectSpzOrPly
