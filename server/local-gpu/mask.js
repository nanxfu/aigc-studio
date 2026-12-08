/**
 * 局部重绘蒙版的尺寸归一（纯 Node，无图像库依赖）。
 *
 * 背景（2026-11-27 真机验证）：`sd-server` 的 `mask_image` 必须与 `init_image` 同宽高，
 * 尺寸不一致时引擎报 `VAE encode failed`，错误信息无法指导用户。而客户端为了涂抹流畅，
 * 蒙版画布长边上限是 1024（`MASK_CANVAS_EDGE`），目标画幅更大时蒙版会比底图小；
 * 远端 Worker 用 Pillow 把蒙版对齐到底图，本机桥没有 Pillow，只能在 Host 侧补这一步。
 *
 * 因此这里只做两件必要的事：
 *  1. 从 PNG / JPEG 头部读出宽高（不解码像素）；
 *  2. 蒙版与底图尺寸不一致时，把蒙版解码成灰度、最近邻缩放到目标尺寸、重新编码成
 *     1 通道 PNG（`mask_image` 的通道约定）。
 *
 * 支持范围刻意收窄到客户端实际会产出的格式：8 位、非隔行的灰度 / RGB / RGBA PNG。
 * 16 位、调色板、隔行 PNG 一律明确拒绝，而不是猜着解。
 *
 * @module server/local-gpu/mask
 */

import { deflateSync, inflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CHANNELS_OF = Object.freeze({ 0: 1, 2: 3, 4: 2, 6: 4 })
/** 单张 PNG 解压输出上限：覆盖 8192² RGBA，同时挡住伪造 IHDR + 高压缩比 bomb。 */
const MAX_DECODE_EDGE = 8192
const MAX_DECODE_OUTPUT_BYTES = (MAX_DECODE_EDGE * 4 + 1) * MAX_DECODE_EDGE

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buffer) {
  let crc = -1
  for (let index = 0; index < buffer.length; index += 1) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[index]) & 0xff]
  }
  return (crc ^ -1) >>> 0
}

function isPng(buffer) {
  return buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)
}

function isJpeg(buffer) {
  return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
}

/** PNG IHDR：宽高、位深、颜色类型、隔行标记。 */
function pngHeaderOf(buffer) {
  if (!isPng(buffer) || buffer.length < 33) return null
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
    bitDepth: buffer[24],
    colorType: buffer[25],
    interlace: buffer[28],
  }
}

/** JPEG SOF 段：返回宽高（跳过 APPn 与其它段）。 */
function jpegSizeOf(buffer) {
  let offset = 2
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = buffer[offset + 1]
    // JPEG 允许连续 0xFF 填充字节：先滑到真正的 marker 字节再解析段长。
    if (marker === 0xff) {
      offset += 1
      continue
    }
    // 无长度的独立标记：TEM(0x01) 与 RSTn(0xD0-0xD7)。
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2
      continue
    }
    const length = buffer.readUInt16BE(offset + 2)
    if (length < 2) return null
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (offset + 9 >= buffer.length) return null
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return null
}

/**
 * 从 PNG / JPEG 头读宽高。
 *
 * @param {Buffer} buffer
 * @returns {{ format: 'png'|'jpeg', width: number, height: number } | null}
 */
export function imageSizeOf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null
  if (isPng(buffer)) {
    const header = pngHeaderOf(buffer)
    if (!header || !header.width || !header.height) return null
    return { format: 'png', width: header.width, height: header.height }
  }
  if (isJpeg(buffer)) {
    const size = jpegSizeOf(buffer)
    if (!size || !size.width || !size.height) return null
    return { format: 'jpeg', width: size.width, height: size.height }
  }
  return null
}

/** 逐行反滤波（PNG 规范 9.2），只处理 8 位样本。 */
function unfilter(raw, { width, height, channels }) {
  const bpp = channels
  const stride = width * bpp
  const out = Buffer.alloc(stride * height)
  let src = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[src]
    src += 1
    const rowStart = y * stride
    const prevStart = rowStart - stride
    for (let x = 0; x < stride; x += 1) {
      const rawByte = raw[src + x]
      const left = x >= bpp ? out[rowStart + x - bpp] : 0
      const up = y > 0 ? out[prevStart + x] : 0
      const upLeft = y > 0 && x >= bpp ? out[prevStart + x - bpp] : 0
      let value
      if (filter === 0) value = rawByte
      else if (filter === 1) value = rawByte + left
      else if (filter === 2) value = rawByte + up
      else if (filter === 3) value = rawByte + ((left + up) >> 1)
      else if (filter === 4) {
        const p = left + up - upLeft
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - upLeft)
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
        value = rawByte + predictor
      } else {
        return null
      }
      out[rowStart + x] = value & 0xff
    }
    src += stride
  }
  return out
}

/** 解码 8 位非隔行灰度 / RGB / RGBA PNG 为原始像素数组。 */
function decodePng(buffer, label = 'PNG') {
  const header = pngHeaderOf(buffer)
  if (!header) return { ok: false, message: `${label}不是合法的 PNG` }
  if (header.bitDepth !== 8) return { ok: false, message: `${label}位深不受支持（只接受 8 位 PNG）` }
  if (header.interlace !== 0) return { ok: false, message: `${label}不支持隔行 PNG` }
  const channels = CHANNELS_OF[header.colorType]
  if (!channels) return { ok: false, message: `${label}颜色类型不受支持（只接受灰度 / RGB / RGBA PNG）` }
  if (header.width > MAX_DECODE_EDGE || header.height > MAX_DECODE_EDGE) {
    return { ok: false, message: `${label} 尺寸过大` }
  }

  // 收集 IDAT：从 IHDR 之后按块遍历。
  const chunks = []
  let offset = 8
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > buffer.length) break
    if (type === 'IDAT') chunks.push(buffer.subarray(dataStart, dataEnd))
    if (type === 'IEND') break
    offset = dataEnd + 4
  }
  if (chunks.length === 0) return { ok: false, message: `${label} PNG 缺少像素数据` }

  const expectedBytes = (header.width * channels + 1) * header.height
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > MAX_DECODE_OUTPUT_BYTES) {
    return { ok: false, message: `${label} 尺寸过大` }
  }
  let raw
  try {
    raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: expectedBytes })
  } catch {
    return { ok: false, message: `${label} PNG 像素数据损坏` }
  }
  const stride = header.width * channels
  if (raw.length < (stride + 1) * header.height) {
    return { ok: false, message: `${label} PNG 像素数据不完整` }
  }
  const pixels = unfilter(raw, { width: header.width, height: header.height, channels })
  if (!pixels) return { ok: false, message: `${label} PNG 使用了不支持的滤波类型` }
  return { ok: true, width: header.width, height: header.height, channels, pixels }
}

/** PNG → 灰度字节（取 R 通道；客户端蒙版是黑底白字，R 通道即语义）。 */
function decodeGrayPng(buffer) {
  const decoded = decodePng(buffer, '蒙版')
  if (!decoded.ok) return decoded
  const { width, height, channels, pixels } = decoded
  const gray = Buffer.alloc(width * height)
  for (let index = 0; index < gray.length; index += 1) {
    gray[index] = pixels[index * channels]
  }
  return { ok: true, width, height, gray }
}

/** 盒滤波降采样为 3 通道 RGB（用于 TAE 高清预览缩略到 <=256px）。 */
function resizeRgbBox(pixels, channels, source, target) {
  const out = Buffer.alloc(target.width * target.height * 3)
  const scaleX = source.width / target.width
  const scaleY = source.height / target.height
  const isGray = channels === 1 || channels === 2
  for (let ty = 0; ty < target.height; ty += 1) {
    const y0 = Math.floor(ty * scaleY)
    const y1 = Math.max(y0 + 1, Math.min(source.height, Math.ceil((ty + 1) * scaleY)))
    for (let tx = 0; tx < target.width; tx += 1) {
      const x0 = Math.floor(tx * scaleX)
      const x1 = Math.max(x0 + 1, Math.min(source.width, Math.ceil((tx + 1) * scaleX)))
      let r = 0
      let g = 0
      let b = 0
      let count = 0
      for (let sy = y0; sy < y1; sy += 1) {
        const rowOffset = sy * source.width * channels
        for (let sx = x0; sx < x1; sx += 1) {
          const offset = rowOffset + sx * channels
          if (isGray) {
            const v = pixels[offset]
            r += v
            g += v
            b += v
          } else {
            r += pixels[offset]
            g += pixels[offset + 1]
            b += pixels[offset + 2]
          }
          count += 1
        }
      }
      const dst = (ty * target.width + tx) * 3
      out[dst] = Math.round(r / count)
      out[dst + 1] = Math.round(g / count)
      out[dst + 2] = Math.round(b / count)
    }
  }
  return out
}

/** 最近邻缩放灰度蒙版（与远端 Pillow resize 的最邻近口径一致）。 */
function resizeGrayNearest(gray, source, target) {
  const out = Buffer.alloc(target.width * target.height)
  for (let y = 0; y < target.height; y += 1) {
    const sy = Math.min(source.height - 1, Math.floor((y * source.height) / target.height))
    for (let x = 0; x < target.width; x += 1) {
      const sx = Math.min(source.width - 1, Math.floor((x * source.width) / target.width))
      out[y * target.width + x] = gray[sy * source.width + sx]
    }
  }
  return out
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])))
  return Buffer.concat([length, typeBuffer, data, crc])
}

/** 灰度字节 → 1 通道 PNG。 */
export function encodeGrayPng(gray, width, height) {
  const raw = Buffer.alloc((width + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (width + 1)] = 0
    gray.copy(raw, y * (width + 1) + 1, y * width, (y + 1) * width)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 0
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** RGB 字节 → 3 通道 PNG。 */
export function encodeRgbPng(rgb, width, height) {
  const rowBytes = width * 3
  const raw = Buffer.alloc((rowBytes + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (rowBytes + 1)] = 0
    rgb.copy(raw, y * (rowBytes + 1) + 1, y * rowBytes, (y + 1) * rowBytes)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * 将超出最大边长的预览 PNG 等比缩小为 3 通道 PNG（用于 `preview: 'tae'` 全分辨率预览帧）。
 *
 * @param {Buffer} buffer 原始 PNG 字节
 * @param {number} [maxEdge=256] 目标长边上限
 * @returns {{ buffer: Buffer, width: number, height: number, resized: boolean } | null}
 */
export function resizePngPreview(buffer, maxEdge = 256) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null
  const header = pngHeaderOf(buffer)
  if (!header || !header.width || !header.height) return null
  if (header.width <= maxEdge && header.height <= maxEdge) {
    return { buffer, width: header.width, height: header.height, resized: false }
  }
  const decoded = decodePng(buffer, '预览图')
  if (!decoded.ok) return null
  const scale = maxEdge / Math.max(decoded.width, decoded.height)
  const width = Math.max(1, Math.min(maxEdge, Math.round(decoded.width * scale)))
  const height = Math.max(1, Math.min(maxEdge, Math.round(decoded.height * scale)))
  const rgb = resizeRgbBox(decoded.pixels, decoded.channels, decoded, { width, height })
  return { buffer: encodeRgbPng(rgb, width, height), width, height, resized: true }
}

/**
 * 把蒙版对齐到底图尺寸：尺寸一致时原样返回，不一致时缩放后重新编码。
 *
 * @param {Buffer} maskBuffer 蒙版 PNG 原始字节
 * @param {{ width: number, height: number }} target 底图宽高
 * @returns {{ ok: true, buffer: Buffer, resized: boolean }
 *   | { ok: false, message: string }}
 */
export function normalizeMaskImage(maskBuffer, target) {
  if (!Buffer.isBuffer(maskBuffer) || maskBuffer.length === 0) {
    return { ok: false, message: '局部重绘蒙版为空' }
  }
  const header = pngHeaderOf(maskBuffer)
  if (!header) return { ok: false, message: '局部重绘蒙版必须是 PNG' }
  const width = Number(target?.width)
  const height = Number(target?.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    return { ok: false, message: '局部重绘缺少底图宽高' }
  }
  if (header.width === width && header.height === height) {
    return { ok: true, buffer: maskBuffer, resized: false }
  }
  const decoded = decodeGrayPng(maskBuffer)
  if (!decoded.ok) return decoded
  const gray = resizeGrayNearest(decoded.gray, decoded, { width, height })
  return { ok: true, buffer: encodeGrayPng(gray, width, height), resized: true }
}

/**
 * 解码 8 位非隔行 PNG 为交错 RGB（供本机视觉 / 提示词复盘使用）。
 *
 * 与 `resizePngPreview` 的差异：这里返回原尺寸像素，不重新编码 PNG，
 * 让调用方自己做中心裁剪 / 归一化；JPEG 不在支持范围（复盘输入固定是 Host 产物 PNG）。
 */
export function decodePngRgb(buffer) {
  const decoded = decodePng(buffer, '图片')
  if (!decoded.ok) return decoded
  const { width, height, channels, pixels } = decoded
  if (channels === 3) return { ok: true, width, height, rgb: pixels }
  const rgb = Buffer.alloc(width * height * 3)
  if (channels === 1 || channels === 2) {
    for (let i = 0; i < width * height; i += 1) {
      const v = pixels[i * channels]
      rgb[i * 3] = v
      rgb[i * 3 + 1] = v
      rgb[i * 3 + 2] = v
    }
  } else {
    for (let i = 0; i < width * height; i += 1) {
      const o = i * channels
      rgb[i * 3] = pixels[o]
      rgb[i * 3 + 1] = pixels[o + 1]
      rgb[i * 3 + 2] = pixels[o + 2]
    }
  }
  return { ok: true, width, height, rgb }
}

/**
 * JPEG → 交错 RGB（商业生图 API 常见输出）。
 *
 * 采用纯 JS 的 `jpeg-js`，不引入原生二进制 / Electron 依赖；
 * 失败时返回 `{ ok:false, message }`，由调用方退回“无黑盒复盘”。
 */
export async function decodeJpegRgb(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, message: '图片为空' }
  try {
    const { decode } = await import('jpeg-js')
    const decoded = decode(buffer, { useTArray: true, formatAsRGBA: true })
    if (!decoded?.width || !decoded?.height || !decoded?.data) {
      return { ok: false, message: 'JPEG 解码结果不完整' }
    }
    const pixels = decoded.data
    const rgb = Buffer.alloc(decoded.width * decoded.height * 3)
    for (let i = 0; i < decoded.width * decoded.height; i += 1) {
      rgb[i * 3] = pixels[i * 4]
      rgb[i * 3 + 1] = pixels[i * 4 + 1]
      rgb[i * 3 + 2] = pixels[i * 4 + 2]
    }
    return { ok: true, width: decoded.width, height: decoded.height, rgb }
  } catch (error) {
    return { ok: false, message: `JPEG 解码失败：${error?.message ?? error}` }
  }
}

/** 按魔数选择 PNG / JPEG 解码器；返回统一 `{ ok, width, height, rgb }`。 */
export async function decodeImageRgb(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, message: '图片为空' }
  if (isPng(buffer)) return decodePngRgb(buffer)
  if (isJpeg(buffer)) return decodeJpegRgb(buffer)
  return { ok: false, message: '只支持 PNG / JPEG' }
}

/**
 * 将超出最大边长的 PNG / JPEG 等比缩小为 3 通道 PNG（用于端侧 VLM 复盘降采样）。
 * 未超限时原样返回（`resized: false`）；无法解码时返回 `null` 由调用方回落原图。
 *
 * @param {Buffer} buffer 原始 PNG / JPEG 字节
 * @param {number} [maxEdge=768] 目标长边上限
 * @returns {Promise<{ buffer: Buffer, width: number, height: number, resized: boolean } | null>}
 */
export async function resizeImageToPng(buffer, maxEdge = 768) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null
  if (!Number.isFinite(maxEdge) || maxEdge < 1) return null
  if (isPng(buffer)) return resizePngPreview(buffer, maxEdge)
  if (isJpeg(buffer)) {
    const size = jpegSizeOf(buffer)
    if (size && size.width <= maxEdge && size.height <= maxEdge) {
      return { buffer, width: size.width, height: size.height, resized: false }
    }
    const decoded = await decodeJpegRgb(buffer)
    if (!decoded.ok) return null
    if (decoded.width <= maxEdge && decoded.height <= maxEdge) {
      return { buffer, width: decoded.width, height: decoded.height, resized: false }
    }
    const scale = maxEdge / Math.max(decoded.width, decoded.height)
    const width = Math.max(1, Math.min(maxEdge, Math.round(decoded.width * scale)))
    const height = Math.max(1, Math.min(maxEdge, Math.round(decoded.height * scale)))
    const rgb = resizeRgbBox(decoded.rgb, 3, decoded, { width, height })
    return { buffer: encodeRgbPng(rgb, width, height), width, height, resized: true }
  }
  return null
}

export const __test = {
  decodePng,
  decodeGrayPng,
  decodeImageRgb,
  decodeJpegRgb,
  decodePngRgb,
  pngHeaderOf,
  jpegSizeOf,
  resizeGrayNearest,
  resizeRgbBox,
}
