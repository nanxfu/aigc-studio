/**
 * `.spz`（v2 / v3）与 binary `.ply` 高斯泼溅纯前端二进制解包器。
 *
 * 使用浏览器原生的 `DecompressionStream('gzip')`（Chrome 80+ / Electron 44 内置）零第三方
 * 压缩库解压 `.spz`，输出紧凑的 16 字节对齐 `vec4<f32>` 数组供 WebGPU StorageBuffer 上传。
 */

const SPZ_MAGIC = 0x5053474e
const SPZ_HEADER_BYTES = 16
const SH_C0 = 0.28209479177387814
const SPZ_COLOR_SCALE = 0.15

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

async function gunzipBytes(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('DecompressionStream unavailable')
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
    const buf = await new Response(stream).arrayBuffer()
    return new Uint8Array(buf)
  }
  return bytes
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function decodeSigned24(u8, offset) {
  const b0 = u8[offset]
  const b1 = u8[offset + 1]
  const b2 = u8[offset + 2]
  let val = b0 | (b1 << 8) | (b2 << 16)
  if (val & 0x800000) val -= 0x1000000
  return val
}

function decodeSpzV3Quat(view, offset, out, outOffset) {
  const packed = view.getUint32(offset, true)
  const largest = (packed >>> 30) & 3
  const components = [0, 0, 0, 0]
  const invScale = 1.0 / (511.0 * Math.SQRT2)
  let sumSq = 0
  let cursor = packed
  for (let i = 3; i >= 0; i -= 1) {
    if (i === largest) continue
    const mag = cursor & 0x1ff
    const neg = (cursor >>> 9) & 1
    cursor >>>= 10
    const val = (neg ? -mag : mag) * invScale
    components[i] = val
    sumSq += val * val
  }
  components[largest] = Math.sqrt(Math.max(0, 1.0 - sumSq))
  // SPZ v3 smallest-three stores (x, y, z, w)
  out[outOffset] = components[0]
  out[outOffset + 1] = components[1]
  out[outOffset + 2] = components[2]
  out[outOffset + 3] = components[3]
}

function decodeSpzBuffer(raw) {
  if (raw.length < SPZ_HEADER_BYTES) throw new Error('SPZ header truncated')
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const magic = view.getUint32(0, true)
  if (magic !== SPZ_MAGIC) throw new Error('Invalid SPZ magic')
  const version = view.getUint32(4, true)
  if (version !== 2 && version !== 3) throw new Error(`Unsupported SPZ version ${version}`)
  const count = view.getUint32(8, true)
  const shDegree = raw[12]
  const fractionalBits = raw[13]
  const posScale = 1.0 / (1 << fractionalBits)
  const rotBytes = version === 3 ? 4 : 3
  const shDim = shDegree === 0 ? 0 : shDegree === 1 ? 3 : shDegree === 2 ? 8 : shDegree === 3 ? 15 : -1
  if (shDim < 0) throw new Error(`Unsupported shDegree ${shDegree}`)

  const expected = SPZ_HEADER_BYTES + count * (16 + rotBytes + shDim * 3)
  if (raw.length < expected) throw new Error('SPZ payload truncated')

  const posOpac = new Float32Array(count * 4)
  const quats = new Float32Array(count * 4)
  const scales = new Float32Array(count * 4)
  const colors = new Float32Array(count * 4)

  const posBase = SPZ_HEADER_BYTES
  const alphaBase = posBase + count * 9
  const colorBase = alphaBase + count
  const scaleBase = colorBase + count * 3
  const rotBase = scaleBase + count * 3

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  for (let i = 0; i < count; i += 1) {
    const o4 = i * 4
    const x = decodeSigned24(raw, posBase + i * 9) * posScale
    const y = decodeSigned24(raw, posBase + i * 9 + 3) * posScale
    const z = decodeSigned24(raw, posBase + i * 9 + 6) * posScale
    const opac = raw[alphaBase + i] / 255.0

    posOpac[o4] = x
    posOpac[o4 + 1] = y
    posOpac[o4 + 2] = z
    posOpac[o4 + 3] = opac

    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z

    const cIdx = colorBase + i * 3
    const sh0 = (raw[cIdx] / 255.0 - 0.5) / SPZ_COLOR_SCALE
    const sh1 = (raw[cIdx + 1] / 255.0 - 0.5) / SPZ_COLOR_SCALE
    const sh2 = (raw[cIdx + 2] / 255.0 - 0.5) / SPZ_COLOR_SCALE
    colors[o4] = clamp01(0.5 + SH_C0 * sh0)
    colors[o4 + 1] = clamp01(0.5 + SH_C0 * sh1)
    colors[o4 + 2] = clamp01(0.5 + SH_C0 * sh2)
    colors[o4 + 3] = 1.0

    const sIdx = scaleBase + i * 3
    scales[o4] = Math.exp(raw[sIdx] / 16.0 - 10.0)
    scales[o4 + 1] = Math.exp(raw[sIdx + 1] / 16.0 - 10.0)
    scales[o4 + 2] = Math.exp(raw[sIdx + 2] / 16.0 - 10.0)
    scales[o4 + 3] = 0.0

    if (version === 3) {
      decodeSpzV3Quat(view, rotBase + i * 4, quats, o4)
    } else {
      const rIdx = rotBase + i * 3
      const qx = raw[rIdx] / 127.5 - 1.0
      const qy = raw[rIdx + 1] / 127.5 - 1.0
      const qz = raw[rIdx + 2] / 127.5 - 1.0
      const qw = Math.sqrt(Math.max(0.0, 1.0 - (qx * qx + qy * qy + qz * qz)))
      quats[o4] = qx
      quats[o4 + 1] = qy
      quats[o4 + 2] = qz
      quats[o4 + 3] = qw
    }
  }

  return {
    count,
    posOpac,
    quats,
    scales,
    colors,
    bbox: makeBbox(minX, minY, minZ, maxX, maxY, maxZ, count),
  }
}

function readPlyProp(view, byteOffset, type) {
  switch (type) {
    case 'float':
    case 'float32':
      return view.getFloat32(byteOffset, true)
    case 'double':
    case 'float64':
      return view.getFloat64(byteOffset, true)
    case 'uchar':
    case 'uint8':
      return view.getUint8(byteOffset) / 255.0
    case 'char':
    case 'int8':
      return view.getInt8(byteOffset) / 127.0
    default:
      return 0
  }
}

function decodePlyBuffer(bytes) {
  const probeLimit = Math.min(bytes.length, 16 * 1024)
  const headerSlice = new TextDecoder('latin1').decode(bytes.subarray(0, probeLimit))
  let endToken = 'end_header\n'
  let endIndex = headerSlice.indexOf(endToken)
  if (endIndex === -1) {
    endToken = 'end_header\r\n'
    endIndex = headerSlice.indexOf(endToken)
  }
  if (endIndex === -1) throw new Error('PLY end_header missing')

  const headerBytes = endIndex + endToken.length
  const lines = headerSlice.slice(0, endIndex).split(/\r?\n/)
  let count = 0
  let inVertex = false
  let stride = 0
  const props = {}

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('element ')) {
      const m = /^element\s+(\S+)\s+(\d+)$/.exec(line)
      if (!m) throw new Error(`Invalid PLY element: ${line}`)
      inVertex = m[1] === 'vertex'
      if (inVertex) count = Number(m[2])
      continue
    }
    if (inVertex && line.startsWith('property ')) {
      const parts = line.split(/\s+/)
      const type = parts[1]
      const name = parts[2]
      const size = PLY_TYPE_BYTES[type]
      if (!size) throw new Error(`Unsupported PLY property type ${type}`)
      props[name] = { offset: stride, type }
      stride += size
    }
  }

  if (count <= 0 || stride <= 0 || bytes.length < headerBytes + count * stride) {
    throw new Error('PLY data incomplete')
  }

  const posOpac = new Float32Array(count * 4)
  const quats = new Float32Array(count * 4)
  const scales = new Float32Array(count * 4)
  const colors = new Float32Array(count * 4)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  const get = (rowBase, name, fallback = 0) => {
    const p = props[name]
    return p ? readPlyProp(view, rowBase + p.offset, p.type) : fallback
  }

  for (let i = 0; i < count; i += 1) {
    const rowBase = headerBytes + i * stride
    const o4 = i * 4
    const x = get(rowBase, 'x')
    const y = get(rowBase, 'y')
    const z = get(rowBase, 'z')
    const logitOp = get(rowBase, 'opacity', 0)
    const opac = 1.0 / (1.0 + Math.exp(-logitOp))

    posOpac[o4] = x
    posOpac[o4 + 1] = y
    posOpac[o4 + 2] = z
    posOpac[o4 + 3] = opac

    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z

    colors[o4] = clamp01(0.5 + SH_C0 * get(rowBase, 'f_dc_0', 0))
    colors[o4 + 1] = clamp01(0.5 + SH_C0 * get(rowBase, 'f_dc_1', 0))
    colors[o4 + 2] = clamp01(0.5 + SH_C0 * get(rowBase, 'f_dc_2', 0))
    colors[o4 + 3] = 1.0

    scales[o4] = Math.exp(get(rowBase, 'scale_0', -6))
    scales[o4 + 1] = Math.exp(get(rowBase, 'scale_1', -6))
    scales[o4 + 2] = Math.exp(get(rowBase, 'scale_2', -6))
    scales[o4 + 3] = 0.0

    // PLY stores rot_0..rot_3 as (w, x, y, z); normalize into (x, y, z, w)
    const rw = get(rowBase, 'rot_0', 1)
    const rx = get(rowBase, 'rot_1', 0)
    const ry = get(rowBase, 'rot_2', 0)
    const rz = get(rowBase, 'rot_3', 0)
    const len = Math.hypot(rx, ry, rz, rw) || 1
    quats[o4] = rx / len
    quats[o4 + 1] = ry / len
    quats[o4 + 2] = rz / len
    quats[o4 + 3] = rw / len
  }

  return {
    count,
    posOpac,
    quats,
    scales,
    colors,
    bbox: makeBbox(minX, minY, minZ, maxX, maxY, maxZ, count),
  }
}

function makeBbox(minX, minY, minZ, maxX, maxY, maxZ, count) {
  if (!count || !Number.isFinite(minX)) {
    return { min: [-1, -1, -3], max: [1, 1, -1], center: [0, 0, -2] }
  }
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5],
  }
}

export async function parseSpatial3dgsPayload(bytes, fileName = 'scene.spz') {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const isPly =
    String(fileName || '').toLowerCase().endsWith('.ply') ||
    (u8.length >= 4 && u8[0] === 0x70 && u8[1] === 0x6c && u8[2] === 0x79)
  if (isPly) {
    return decodePlyBuffer(u8)
  }
  const raw = await gunzipBytes(u8)
  return decodeSpzBuffer(raw)
}
