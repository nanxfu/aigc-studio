/**
 * 工坊空间滤镜（M4.2e-2）的纯算法层。
 *
 * 输入统一为：
 *  - `image`：RGBA `{ width, height, data }`（Uint8/Uint8ClampedArray）；
 *  - `depth`：`{ width, height, data: Float32Array }`，0 = 最近前景、1 = 最远背景；
 *  - `normal`（可选）：RGBA 法线贴图，用于给贴地雾与物理打光提供方向证据。
 *
 * 本文件不依赖 DOM / canvas / React，Node 单测可直接跑。预览与最终应用共用同一套
 * 参数方程，只有工作分辨率不同，避免「预览好看、落盘变样」。
 */

const SRGB_TO_LIN_LUT = new Float32Array(256)
for (let i = 0; i < 256; i += 1) {
  SRGB_TO_LIN_LUT[i] = Math.pow(i / 255, 2.2)
}
const LIN_LUT_MAX = 4095
const LIN_TO_SRGB_LUT = new Uint8Array(4096)
for (let i = 0; i <= LIN_LUT_MAX; i += 1) {
  LIN_TO_SRGB_LUT[i] = Math.round(Math.pow(i / LIN_LUT_MAX, 1 / 2.2) * 255)
}
const TRIG_LUT_SIZE = 256
const COS_LUT = new Float32Array(TRIG_LUT_SIZE)
const SIN_LUT = new Float32Array(TRIG_LUT_SIZE)
for (let i = 0; i < TRIG_LUT_SIZE; i += 1) {
  const angle = (i / TRIG_LUT_SIZE) * Math.PI * 2
  COS_LUT[i] = Math.cos(angle)
  SIN_LUT[i] = Math.sin(angle)
}

const clamp01 = (value) => {
  const n = Number(value)
  return n > 0 ? (n < 1 ? n : 1) : 0
}
const smoothstep = (edge0, edge1, value) => {
  const t = clamp01((value - edge0) / Math.max(1e-6, edge1 - edge0))
  return t * t * (3 - 2 * t)
}
const smoothstepFast = (edge0, invSpan, value) => {
  const t = (value - edge0) * invSpan
  if (t <= 0) return 0
  if (t >= 1) return 1
  return t * t * (3 - 2 * t)
}
const srgbToLin = (value) => SRGB_TO_LIN_LUT[value < 0 ? 0 : value > 255 ? 255 : value | 0]
const linToSrgb = (value) => {
  if (value <= 0) return 0
  if (value >= 1) return 255
  return LIN_TO_SRGB_LUT[(value * LIN_LUT_MAX + 0.5) | 0]
}

export function estimatePixels(pixels) {
  return pixels && Number(pixels.width) > 0 && Number(pixels.height) > 0
    ? Number(pixels.width) * Number(pixels.height)
    : 0
}

/** 灰度 / 亮度深度图 → 归一化深度（默认近白远黑，`invert: true` 时反转）。 */
export function depthMapFromPixels(pixels, options = {}) {
  if (!pixels || !pixels.width || !pixels.height || !pixels.data) return null
  const width = Number(pixels.width)
  const height = Number(pixels.height)
  const invert = options.invert === true
  const data = new Float32Array(width * height)
  for (let i = 0; i < width * height; i += 1) {
    const index = i * 4
    const luminance = pixels.data[index] * 0.2126
      + pixels.data[index + 1] * 0.7152
      + pixels.data[index + 2] * 0.0722
    data[i] = invert ? clamp01(luminance / 255) : clamp01(1 - luminance / 255)
  }
  return { width, height, data }
}

/** 全分辨率 RGBA → 最大长边 `maxEdge` 的预览副本（面积平均，避免深色细线丢失）。 */
export function resizePixels(pixels, maxEdge = 512) {
  if (!pixels || !pixels.width || !pixels.height || !pixels.data) return null
  const width = Number(pixels.width)
  const height = Number(pixels.height)
  const limit = Math.max(1, Math.round(Number(maxEdge) || 512))
  if (Math.max(width, height) <= limit) {
    return { width, height, data: new Uint8ClampedArray(pixels.data) }
  }
  const scale = limit / Math.max(width, height)
  const targetW = Math.max(1, Math.round(width * scale))
  const targetH = Math.max(1, Math.round(height * scale))
  const out = new Uint8ClampedArray(targetW * targetH * 4)
  for (let y = 0; y < targetH; y += 1) {
    const y0 = Math.floor((y / targetH) * height)
    const y1 = Math.min(height, Math.max(y0 + 1, Math.ceil(((y + 1) / targetH) * height)))
    for (let x = 0; x < targetW; x += 1) {
      const x0 = Math.floor((x / targetW) * width)
      const x1 = Math.min(width, Math.max(x0 + 1, Math.ceil(((x + 1) / targetW) * width)))
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let count = 0
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const source = (sy * width + sx) * 4
          r += pixels.data[source]
          g += pixels.data[source + 1]
          b += pixels.data[source + 2]
          a += pixels.data[source + 3]
          count += 1
        }
      }
      const target = (y * targetW + x) * 4
      out[target] = Math.round(r / count)
      out[target + 1] = Math.round(g / count)
      out[target + 2] = Math.round(b / count)
      out[target + 3] = Math.round(a / count)
    }
  }
  return { width: targetW, height: targetH, data: out }
}

export function resizePixelsExact(pixels, targetW, targetH) {
  if (!pixels?.data || !pixels.width || !pixels.height) return null
  const srcW = Number(pixels.width)
  const srcH = Number(pixels.height)
  if (srcW === targetW && srcH === targetH) {
    return { width: srcW, height: srcH, data: new Uint8ClampedArray(pixels.data) }
  }
  const out = new Uint8ClampedArray(targetW * targetH * 4)
  const wM1 = srcW - 1
  const hM1 = srcH - 1
  for (let y = 0; y < targetH; y += 1) {
    const sy = Math.min(hM1, Math.max(0, ((y + 0.5) / targetH) * srcH - 0.5))
    const y0 = Math.floor(sy)
    const y1 = Math.min(hM1, y0 + 1)
    const wy = sy - y0
    for (let x = 0; x < targetW; x += 1) {
      const sx = Math.min(wM1, Math.max(0, ((x + 0.5) / targetW) * srcW - 0.5))
      const x0 = Math.floor(sx)
      const x1 = Math.min(wM1, x0 + 1)
      const wx = sx - x0
      const i00 = (y0 * srcW + x0) * 4
      const i10 = (y0 * srcW + x1) * 4
      const i01 = (y1 * srcW + x0) * 4
      const i11 = (y1 * srcW + x1) * 4
      const w00 = (1 - wx) * (1 - wy)
      const w10 = wx * (1 - wy)
      const w01 = (1 - wx) * wy
      const w11 = wx * wy
      const dst = (y * targetW + x) * 4
      out[dst] = Math.round(pixels.data[i00] * w00 + pixels.data[i10] * w10 + pixels.data[i01] * w01 + pixels.data[i11] * w11)
      out[dst + 1] = Math.round(pixels.data[i00 + 1] * w00 + pixels.data[i10 + 1] * w10 + pixels.data[i01 + 1] * w01 + pixels.data[i11 + 1] * w11)
      out[dst + 2] = Math.round(pixels.data[i00 + 2] * w00 + pixels.data[i10 + 2] * w10 + pixels.data[i01 + 2] * w01 + pixels.data[i11 + 2] * w11)
      out[dst + 3] = Math.round(pixels.data[i00 + 3] * w00 + pixels.data[i10 + 3] * w10 + pixels.data[i01 + 3] * w01 + pixels.data[i11 + 3] * w11)
    }
  }
  return { width: targetW, height: targetH, data: out }
}

/** 把深度场缩放到指定尺寸（双线性）。 */
export function resizeDepth(depth, width, height) {
  if (!depth || !depth.data) return null
  const targetW = Math.max(1, Math.round(width))
  const targetH = Math.max(1, Math.round(height))
  if (depth.width === targetW && depth.height === targetH) {
    return { width: targetW, height: targetH, data: new Float32Array(depth.data) }
  }
  const out = new Float32Array(targetW * targetH)
  for (let y = 0; y < targetH; y += 1) {
    const sourceY = Math.min(depth.height - 1, Math.max(0, ((y + 0.5) / targetH) * depth.height - 0.5))
    const y0 = Math.floor(sourceY)
    const y1 = Math.min(depth.height - 1, y0 + 1)
    const wy = sourceY - y0
    for (let x = 0; x < targetW; x += 1) {
      const sourceX = Math.min(depth.width - 1, Math.max(0, ((x + 0.5) / targetW) * depth.width - 0.5))
      const x0 = Math.floor(sourceX)
      const x1 = Math.min(depth.width - 1, x0 + 1)
      const wx = sourceX - x0
      const top = depth.data[y0 * depth.width + x0] * (1 - wx)
        + depth.data[y0 * depth.width + x1] * wx
      const bottom = depth.data[y1 * depth.width + x0] * (1 - wx)
        + depth.data[y1 * depth.width + x1] * wx
      out[y * targetW + x] = clamp01(top * (1 - wy) + bottom * wy)
    }
  }
  return { width: targetW, height: targetH, data: out }
}

/**
 * 由深度梯度生成 OpenGL 风格法线图。
 *
 * 先做保边平滑削弱量化台阶，再对前景/背景深度断崖做梯度衰减与软钳位，
 * 避免在遮挡边界处虚构出 90° 陡坡（物理打光时会在轮廓形成黑/白描边）。
 */
export function normalPixelsFromDepth(depth, options = {}) {
  if (!depth || !depth.data) return null
  const strength = Math.max(0.1, Number(options.strength) || 2.4)
  const { width, height, data } = depth
  const out = new Uint8ClampedArray(width * height * 4)
  const smooth = new Float32Array(width * height)
  const wM1 = width - 1
  const hM1 = height - 1
  const rangeScale = 1 / (0.045 * 0.045)

  // 3×3 保边平滑：行基址索引，零闭包调用
  for (let y = 0; y < height; y += 1) {
    const row0 = (y > 0 ? y - 1 : 0) * width
    const row1 = y * width
    const row2 = (y < hM1 ? y + 1 : hM1) * width
    for (let x = 0; x < width; x += 1) {
      const xL = x > 0 ? x - 1 : 0
      const xR = x < wM1 ? x + 1 : wM1
      const center = data[row1 + x]
      let sum = center * 4
      let weightSum = 4

      let s = data[row0 + xL]; let d = s - center; let w = 1 / (1 + d * d * rangeScale); sum += s * w; weightSum += w
      s = data[row0 + x]; d = s - center; w = 2 / (1 + d * d * rangeScale); sum += s * w; weightSum += w
      s = data[row0 + xR]; d = s - center; w = 1 / (1 + d * d * rangeScale); sum += s * w; weightSum += w
      s = data[row1 + xL]; d = s - center; w = 2 / (1 + d * d * rangeScale); sum += s * w; weightSum += w
      s = data[row1 + xR]; d = s - center; w = 2 / (1 + d * d * rangeScale); sum += s * w; weightSum += w
      s = data[row2 + xL]; d = s - center; w = 1 / (1 + d * d * rangeScale); sum += s * w; weightSum += w
      s = data[row2 + x]; d = s - center; w = 2 / (1 + d * d * rangeScale); sum += s * w; weightSum += w
      s = data[row2 + xR]; d = s - center; w = 1 / (1 + d * d * rangeScale); sum += s * w; weightSum += w

      smooth[row1 + x] = sum / weightSum
    }
  }

  const spanPx = Math.max(1, Math.round(Math.min(width, height) / 256))
  const maxSlope = 0.65
  const invMaxSlope = 1 / maxSlope
  const invJumpBand = 1 / 0.12
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    const rowUp1 = (y > 0 ? y - 1 : 0) * width
    const rowDn1 = (y < hM1 ? y + 1 : hM1) * width
    const rowUpS = (y - spanPx > 0 ? y - spanPx : 0) * width
    const rowDnS = (y + spanPx < hM1 ? y + spanPx : hM1) * width
    for (let x = 0; x < width; x += 1) {
      const xL1 = x > 0 ? x - 1 : 0
      const xR1 = x < wM1 ? x + 1 : wM1
      const xLS = x - spanPx > 0 ? x - spanPx : 0
      const xRS = x + spanPx < wM1 ? x + spanPx : wM1
      const left = smooth[row + xL1]
      const right = smooth[row + xR1]
      const top = smooth[rowUp1 + x]
      const bottom = smooth[rowDn1 + x]
      const gxJump = smooth[row + xRS] - smooth[row + xLS]
      const gyJump = smooth[rowDnS + x] - smooth[rowUpS + x]
      const absGx = gxJump < 0 ? -gxJump : gxJump
      const absGy = gyJump < 0 ? -gyJump : gyJump
      const jump = absGx > absGy ? absGx : absGy
      const excess = jump > 0.12 ? (jump - 0.12) * invJumpBand : 0
      const cliffDamp = 1 / (1 + excess * excess)
      let dx = (right - left) * strength * cliffDamp
      let dy = (bottom - top) * strength * cliffDamp
      const mag = Math.sqrt(dx * dx + dy * dy)
      if (mag > 0) {
        const clamped = maxSlope * Math.tanh(mag * invMaxSlope)
        const scale = clamped / mag
        dx *= scale
        dy *= scale
      }
      const nx = dx
      const ny = -dy
      const invLen = 1 / (Math.sqrt(nx * nx + ny * ny + 1) || 1)
      const index = (row + x) * 4
      out[index] = Math.round((nx * invLen * 0.5 + 0.5) * 255)
      out[index + 1] = Math.round((ny * invLen * 0.5 + 0.5) * 255)
      out[index + 2] = Math.round((invLen * 0.5 + 0.5) * 255)
      out[index + 3] = 255
    }
  }
  return { width, height, data: out }
}

/** 归一化深度场 → 近白远黑的灰度 RGBA（落盘 `depth.png` 的展示格式）。 */
export function pixelsFromDepth(depth) {
  if (!depth || !depth.data || !depth.width || !depth.height) return null
  const width = Number(depth.width)
  const height = Number(depth.height)
  const out = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < width * height; i += 1) {
    const value = Math.round((1 - clamp01(depth.data[i])) * 255)
    const index = i * 4
    out[index] = value
    out[index + 1] = value
    out[index + 2] = value
    out[index + 3] = 255
  }
  return { width, height, data: out }
}

export function hexToRgb(hex) {
  const value = typeof hex === 'string' ? hex.trim().replace(/^#/, '') : ''
  const full = value.length === 3 ? value.split('').map((ch) => ch + ch).join('') : value
  if (!/^[0-9a-f]{6}$/i.test(full)) return { r: 255, g: 255, b: 255 }
  return {
    r: Number.parseInt(full.slice(0, 2), 16),
    g: Number.parseInt(full.slice(2, 4), 16),
    b: Number.parseInt(full.slice(4, 6), 16),
  }
}

function depthAt(depth, x, y) {
  return depth?.data ? clamp01(depth.data[y * depth.width + x]) : 0.5
}

const VOGEL_TAPS = 24
const GOLDEN_ANGLE = 2.39996323
const VOGEL_R = new Float32Array(VOGEL_TAPS)
const VOGEL_COS = new Float32Array(VOGEL_TAPS)
const VOGEL_SIN = new Float32Array(VOGEL_TAPS)
for (let i = 0; i < VOGEL_TAPS; i += 1) {
  VOGEL_R[i] = Math.sqrt((i + 0.5) / VOGEL_TAPS)
  const theta = i * GOLDEN_ANGLE
  VOGEL_COS[i] = Math.cos(theta)
  VOGEL_SIN[i] = Math.sin(theta)
}

function robustFocusDepth(depth, focusX, focusY) {
  const cx = Math.round(focusX * (depth.width - 1))
  const cy = Math.round(focusY * (depth.height - 1))
  let sum = 0
  let weightSum = 0
  for (let oy = -2; oy <= 2; oy += 1) {
    const sy = Math.max(0, Math.min(depth.height - 1, cy + oy))
    for (let ox = -2; ox <= 2; ox += 1) {
      const sx = Math.max(0, Math.min(depth.width - 1, cx + ox))
      const w = 1 / (1 + ox * ox + oy * oy)
      sum += depthAt(depth, sx, sy) * w
      weightSum += w
    }
  }
  return sum / Math.max(1e-6, weightSum)
}

function computeDofCocField(depth, width, height, settings) {
  const focusDepth = robustFocusDepth(depth, settings.focusX, settings.focusY)
  const aperture = Math.max(0.02, settings.aperture)
  const deadzone = settings.tiltShift ? aperture * 0.12 : aperture * 0.16
  const total = width * height
  const coc = new Float32Array(total)
  const nearCoc = new Float32Array(total)
  for (let y = 0; y < height; y += 1) {
    const ny = y / Math.max(1, height - 1)
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x
      const d = depthAt(depth, x, y)
      const diff = settings.tiltShift
        ? clamp01(Math.abs(ny - settings.focusY) * 2.4)
        : (d - focusDepth)
      const mag = Math.max(0, Math.abs(diff) - deadzone)
      const val = smoothstep(0, aperture, mag)
      const signed = diff < 0 && !settings.tiltShift ? -val : val
      coc[idx] = signed
      if (signed < 0) nearCoc[idx] = -signed
    }
  }
  return { coc, nearCoc }
}

function downsampleHalfDof(rgba, depthData, cocField, width, height) {
  const hw = width >> 1
  const hh = height >> 1
  const mRgba = new Uint8ClampedArray(hw * hh * 4)
  const mDepth = new Float32Array(hw * hh)
  const mCoc = new Float32Array(hw * hh)
  for (let y = 0; y < hh; y += 1) {
    const sy0 = y << 1
    const r0 = sy0 * width
    const r1 = (sy0 + 1) * width
    const dstRow = y * hw
    for (let x = 0; x < hw; x += 1) {
      const sx0 = x << 1
      const i00 = r0 + sx0
      const i10 = i00 + 1
      const i01 = r1 + sx0
      const i11 = i01 + 1
      const p00 = i00 * 4
      const p10 = i10 * 4
      const p01 = i01 * 4
      const p11 = i11 * 4
      const dst = (dstRow + x) * 4
      mRgba[dst] = (rgba[p00] + rgba[p10] + rgba[p01] + rgba[p11] + 2) >> 2
      mRgba[dst + 1] = (rgba[p00 + 1] + rgba[p10 + 1] + rgba[p01 + 1] + rgba[p11 + 1] + 2) >> 2
      mRgba[dst + 2] = (rgba[p00 + 2] + rgba[p10 + 2] + rgba[p01 + 2] + rgba[p11 + 2] + 2) >> 2
      mRgba[dst + 3] = (rgba[p00 + 3] + rgba[p10 + 3] + rgba[p01 + 3] + rgba[p11 + 3] + 2) >> 2
      mDepth[dstRow + x] = (depthData[i00] + depthData[i10] + depthData[i01] + depthData[i11]) * 0.25
      mCoc[dstRow + x] = (cocField[i00] + cocField[i10] + cocField[i01] + cocField[i11]) * 0.25
    }
  }
  return { width: hw, height: hh, rgba: mRgba, depth: mDepth, coc: mCoc }
}

function applyDofPass(source, depthField, cocField, nearField, width, height, settings, scale, out) {
  const depthData = depthField.data
  const maxRadius = settings.blur * scale
  const probeStep = Math.max(2, Math.round(maxRadius * 0.45))
  const wM1 = width - 1
  const hM1 = height - 1
  const inv030 = 1 / 0.30

  // 大半径虚化构建 2 级降采样金字塔（Mip1 = 1/2, Mip2 = 1/4），将大半径散景压入 L2 缓存并把采样数从 24 降到 8~12
  const useMip = maxRadius >= 4 && width >= 128 && height >= 128
  const mip1 = useMip ? downsampleHalfDof(source, depthData, cocField, width, height) : null
  const mip2 = useMip && maxRadius >= 8 && mip1.width >= 64 && mip1.height >= 64
    ? downsampleHalfDof(mip1.rgba, mip1.depth, mip1.coc, mip1.width, mip1.height)
    : null
  const m1W = mip1 ? mip1.width : 0
  const m1WM1 = m1W - 1
  const m1HM1 = mip1 ? mip1.height - 1 : 0
  const m2W = mip2 ? mip2.width : 0
  const m2WM1 = m2W - 1
  const m2HM1 = mip2 ? mip2.height - 1 : 0

  for (let y = 0; y < height; y += 1) {
    const row = y * width
    const yIgn = y * 0.00583715
    for (let x = 0; x < width; x += 1) {
      const centerIdx = row + x
      const centerSigned = cocField[centerIdx]
      const centerAbs = centerSigned < 0 ? -centerSigned : centerSigned
      let localNear = nearField[centerIdx]
      if (centerAbs < 0.03 && maxRadius >= 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          let sy = y + oy * probeStep
          if (sy < 0) sy = 0
          else if (sy > hM1) sy = hM1
          const sRow = sy * width
          for (let ox = -1; ox <= 1; ox += 1) {
            let sx = x + ox * probeStep
            if (sx < 0) sx = 0
            else if (sx > wM1) sx = wM1
            const nv = nearField[sRow + sx]
            if (nv > localNear) localNear = nv
          }
        }
      }
      const nearScaled = localNear * 0.75
      const effectiveCoc = centerAbs > nearScaled ? centerAbs : nearScaled
      const radius = effectiveCoc * maxRadius
      const center = centerIdx * 4
      if (radius < 0.55) {
        out[center] = source[center]
        out[center + 1] = source[center + 1]
        out[center + 2] = source[center + 2]
        out[center + 3] = source[center + 3]
        continue
      }

      let centerDepth = depthData[centerIdx]
      if (centerDepth < 0) centerDepth = 0
      else if (centerDepth > 1) centerDepth = 1
      const f = (x * 0.06711056 + yIgn) % 1
      const lutIdx = (((52.9829189 * f) % 1) * TRIG_LUT_SIZE) & (TRIG_LUT_SIZE - 1)
      const cosJ = COS_LUT[lutIdx]
      const sinJ = SIN_LUT[lutIdx]
      const cwRaw = 1 - effectiveCoc * 0.85
      const centerWeight = cwRaw > 0.08 ? cwRaw : 0.08
      let sumR = source[center] * centerWeight
      let sumG = source[center + 1] * centerWeight
      let sumB = source[center + 2] * centerWeight
      let totalWeight = centerWeight

      const bgMode = centerSigned >= 0
      const depthThresh = centerDepth - 0.04
      const activeCenter = centerAbs > 0.05

      // 按半径自适应选择金字塔层级与采样数
      let sRgba = source
      let sDepthArr = depthData
      let sCocArr = cocField
      let sW = width
      let sWM1 = wM1
      let sHM1 = hM1
      let coordScale = 1
      let tapStep = 1
      if (mip2 && radius >= 8) {
        sRgba = mip2.rgba
        sDepthArr = mip2.depth
        sCocArr = mip2.coc
        sW = m2W
        sWM1 = m2WM1
        sHM1 = m2HM1
        coordScale = 0.25
        tapStep = 3
      } else if (mip1 && radius >= 4) {
        sRgba = mip1.rgba
        sDepthArr = mip1.depth
        sCocArr = mip1.coc
        sW = m1W
        sWM1 = m1WM1
        sHM1 = m1HM1
        coordScale = 0.5
        tapStep = 2
      }
      const cxScaled = x * coordScale
      const cyScaled = y * coordScale
      const rScaled = radius * coordScale

      for (let i = 0; i < VOGEL_TAPS; i += tapStep) {
        const tc = VOGEL_COS[i]
        const ts = VOGEL_SIN[i]
        const tr = VOGEL_R[i]
        const dist = tr * rScaled
        let sx = (cxScaled + (tc * cosJ - ts * sinJ) * dist + 0.5) | 0
        let sy = (cyScaled + (tc * sinJ + ts * cosJ) * dist + 0.5) | 0
        if (sx < 0) sx = 0
        else if (sx > sWM1) sx = sWM1
        if (sy < 0) sy = 0
        else if (sy > sHM1) sy = sHM1
        const sIdx = sy * sW + sx
        let sDepth = sDepthArr[sIdx]
        if (sDepth < 0) sDepth = 0
        else if (sDepth > 1) sDepth = 1
        const sSigned = sCocArr[sIdx]
        const sAbs = sSigned < 0 ? -sSigned : sSigned
        let w = 1
        if (bgMode && sDepth < depthThresh) {
          if (sSigned < -0.05) {
            const v = -sSigned * 1.6
            w = v < 1 ? v : 1
          } else {
            w = smoothstepFast(0.08, inv030, sAbs) * 0.15
          }
        } else if (activeCenter) {
          const edge = tr * 0.7
          w = 0.25 + 0.75 * smoothstepFast(0, 1 / (edge > 0.1 ? edge : 0.1), sAbs)
        }
        if (w <= 0.005) continue
        const p = sIdx * 4
        sumR += sRgba[p] * w
        sumG += sRgba[p + 1] * w
        sumB += sRgba[p + 2] * w
        totalWeight += w
      }
      const invW = 1 / totalWeight
      out[center] = (sumR * invW + 0.5) | 0
      out[center + 1] = (sumG * invW + 0.5) | 0
      out[center + 2] = (sumB * invW + 0.5) | 0
      out[center + 3] = source[center + 3]
    }
  }
}

/**
 * 为 2.5D 视差预生成背景外扩补洞层（LDI 思路）：
 * 识别前景/背景深度断崖，把远景颜色沿背景侧向前景遮挡区温和外扩，
 * 避免视角移动时露出黑色空洞或把前景颜色拖拽成“梳子齿”。
 */
function buildDisoccludedBackground(source, depthData, width, height, expandPx) {
  const total = width * height
  const bgColor = new Uint8ClampedArray(source)
  const bgDepth = new Float32Array(depthData)
  const passes = Math.min(18, Math.max(2, Math.ceil(expandPx)))

  // 双 Int32Array 乒乓队列 + 平铺更新缓冲，消灭 BFS 中海量临时对象与动态扩容
  let frontier = new Int32Array(total)
  let nextFrontier = new Int32Array(total)
  let frontierLen = 0
  const updIdx = new Int32Array(total)
  const updZ = new Float32Array(total)
  const updRgba = new Uint8Array(total * 4)
  const visited = new Uint8Array(total)
  const wM1 = width - 1
  const hM1 = height - 1

  for (let y = 0; y < height; y += 1) {
    const row = y * width
    const y0 = y > 0 ? y - 1 : 0
    const y1 = y < hM1 ? y + 1 : hM1
    for (let x = 0; x < width; x += 1) {
      const idx = row + x
      const d = bgDepth[idx]
      const x0 = x > 0 ? x - 1 : 0
      const x1 = x < wM1 ? x + 1 : wM1
      let maxNeighborD = d
      for (let ny = y0; ny <= y1; ny += 1) {
        const nRow = ny * width
        for (let nx = x0; nx <= x1; nx += 1) {
          const nd = bgDepth[nRow + nx]
          if (nd > maxNeighborD) maxNeighborD = nd
        }
      }
      if (maxNeighborD - d > 0.1) {
        frontier[frontierLen++] = idx
        visited[idx] = 1
      }
    }
  }

  for (let pass = 0; pass < passes && frontierLen > 0; pass += 1) {
    let nextLen = 0
    let updLen = 0
    for (let i = 0; i < frontierLen; i += 1) {
      const idx = frontier[i]
      const x = idx % width
      const y = (idx - x) / width
      const curD = bgDepth[idx]
      const x0 = x > 0 ? x - 1 : 0
      const x1 = x < wM1 ? x + 1 : wM1
      const y0 = y > 0 ? y - 1 : 0
      const y1 = y < hM1 ? y + 1 : hM1
      let maxD = curD
      for (let ny = y0; ny <= y1; ny += 1) {
        const nRow = ny * width
        for (let nx = x0; nx <= x1; nx += 1) {
          const nd = bgDepth[nRow + nx]
          if (nd > maxD) maxD = nd
        }
      }
      if (maxD <= curD + 0.04) continue
      const accept = maxD - 0.06
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let dSum = 0
      let count = 0
      for (let ny = y0; ny <= y1; ny += 1) {
        const nRow = ny * width
        for (let nx = x0; nx <= x1; nx += 1) {
          const nIdx = nRow + nx
          if (nIdx === idx) continue
          const nd = bgDepth[nIdx]
          if (nd < accept) continue
          const p = nIdx * 4
          r += bgColor[p]
          g += bgColor[p + 1]
          b += bgColor[p + 2]
          a += bgColor[p + 3]
          dSum += nd
          count += 1
        }
      }
      if (count > 0) {
        const invC = 1 / count
        updIdx[updLen] = idx
        updZ[updLen] = dSum * invC
        const uo = updLen * 4
        updRgba[uo] = (r * invC + 0.5) | 0
        updRgba[uo + 1] = (g * invC + 0.5) | 0
        updRgba[uo + 2] = (b * invC + 0.5) | 0
        updRgba[uo + 3] = (a * invC + 0.5) | 0
        updLen += 1
        for (let ny = y0; ny <= y1; ny += 1) {
          const nRow = ny * width
          for (let nx = x0; nx <= x1; nx += 1) {
            const nIdx = nRow + nx
            if (!visited[nIdx]) {
              visited[nIdx] = 1
              nextFrontier[nextLen++] = nIdx
            }
          }
        }
      }
    }
    if (updLen === 0) break
    for (let u = 0; u < updLen; u += 1) {
      const idx = updIdx[u]
      bgDepth[idx] = updZ[u]
      const dst = idx * 4
      const uo = u * 4
      bgColor[dst] = updRgba[uo]
      bgColor[dst + 1] = updRgba[uo + 1]
      bgColor[dst + 2] = updRgba[uo + 2]
      bgColor[dst + 3] = updRgba[uo + 3]
    }
    const tmp = frontier
    frontier = nextFrontier
    nextFrontier = tmp
    frontierLen = nextLen
  }
  return { bgColor, bgDepth }
}

function sampleBilinearDepthFast(arr, width, wM1, hM1, fx, fy) {
  const cx = fx < 0 ? 0 : fx > wM1 ? wM1 : fx
  const cy = fy < 0 ? 0 : fy > hM1 ? hM1 : fy
  const x0 = cx | 0
  const y0 = cy | 0
  const x1 = x0 < wM1 ? x0 + 1 : wM1
  const y1 = y0 < hM1 ? y0 + 1 : hM1
  const wx = cx - x0
  const wy = cy - y0
  const r0 = y0 * width
  const r1 = y1 * width
  const top = arr[r0 + x0] * (1 - wx) + arr[r0 + x1] * wx
  const bot = arr[r1 + x0] * (1 - wx) + arr[r1 + x1] * wx
  return top * (1 - wy) + bot * wy
}

function alphaFieldFromInput(fgAlpha, width, height) {
  if (!fgAlpha?.data || !fgAlpha.width || !fgAlpha.height) return null
  const srcW = Number(fgAlpha.width)
  const srcH = Number(fgAlpha.height)
  const src = fgAlpha.data
  const total = srcW * srcH
  let scalar = null
  if (src instanceof Float32Array && src.length >= total) {
    scalar = src
  } else if (src.length >= total * 4) {
    scalar = new Float32Array(total)
    for (let i = 0; i < total; i += 1) {
      scalar[i] = clamp01(src[i * 4] / 255)
    }
  } else if (src.length >= total) {
    scalar = new Float32Array(total)
    for (let i = 0; i < total; i += 1) {
      scalar[i] = clamp01(src[i] > 1 ? src[i] / 255 : src[i])
    }
  }
  if (!scalar) return null
  if (srcW === width && srcH === height) return scalar
  return resizeDepth({ width: srcW, height: srcH, data: scalar }, width, height)?.data || null
}

/**
 * 连续反向视差光线步进（支持外部 LDI 背景补全与软 Alpha 双层合成，无外部补全时自动退回双 Int32Array JFA 补洞）。
 */
function applyParallax(source, depth, width, height, settings) {
  const total = width * height
  const out = new Uint8ClampedArray(total * 4)
  const scale = Math.max(1, Math.max(width, height) / 384)
  const amp = Math.max(0, Number(settings.amplitude) || 0) * scale
  const sxFactor = Number(settings.shiftX) || 0
  const syFactor = Number(settings.shiftY) || 0
  const vx = amp * sxFactor
  const vy = amp * syFactor
  const shiftMag = Math.sqrt(vx * vx + vy * vy)
  if (shiftMag < 0.05) {
    out.set(source)
    return out
  }
  const hasExtBg = Boolean(settings.bgInpaint?.data && settings.bgDepth?.data)
  let bgColor
  let bgDepth
  if (hasExtBg) {
    const extBg = settings.bgInpaint.width === width && settings.bgInpaint.height === height
      ? settings.bgInpaint
      : resizePixelsExact(settings.bgInpaint, width, height)
    const extBgD = settings.bgDepth.width === width && settings.bgDepth.height === height
      ? settings.bgDepth
      : resizeDepth(settings.bgDepth, width, height)
    if (extBg?.data && extBgD?.data) {
      bgColor = extBg.data
      bgDepth = extBgD.data
    }
  }
  const usingLdiBg = Boolean(bgColor && bgDepth)
  if (!usingLdiBg) {
    const built = buildDisoccludedBackground(source, depth.data, width, height, shiftMag * 1.25)
    bgColor = built.bgColor
    bgDepth = built.bgDepth
  }
  const fgAlphaField = usingLdiBg ? alphaFieldFromInput(settings.fgAlpha, width, height) : null
  const steps = Math.min(36, Math.max(16, Math.ceil(shiftMag * 1.4)))
  const stepD = 1 / steps
  const halfStepD = stepD * 0.5
  const shellThickness = Math.max(0.065, stepD * 2.4)
  const rawDepth = depth.data
  const wM1 = width - 1
  const hM1 = height - 1
  const invEdgeSpan = 1 / (0.22 - 0.08)

  for (let y = 0; y < height; y += 1) {
    const row = y * width
    for (let x = 0; x < width; x += 1) {
      let hit = false
      let hitSrcX = x
      let hitSrcY = y
      let hitEdgeSoft = 1
      for (let s = 0; s <= steps; s += 1) {
        const rayD = s * stepD
        const disp = (rayD - 0.5) * 2
        const sx = x + vx * disp
        const sy = y + vy * disp
        const sceneD = sampleBilinearDepthFast(rawDepth, width, wM1, hM1, sx, sy)
        if (rayD >= sceneD - halfStepD && rayD <= sceneD + shellThickness) {
          const gx = sampleBilinearDepthFast(rawDepth, width, wM1, hM1, sx + 1, sy)
            - sampleBilinearDepthFast(rawDepth, width, wM1, hM1, sx - 1, sy)
          const gy = sampleBilinearDepthFast(rawDepth, width, wM1, hM1, sx, sy + 1)
            - sampleBilinearDepthFast(rawDepth, width, wM1, hM1, sx, sy - 1)
          const absGx = gx < 0 ? -gx : gx
          const absGy = gy < 0 ? -gy : gy
          const cliffGrad = absGx > absGy ? absGx : absGy
          if (cliffGrad < 0.22) {
            const hDisp = (sceneD - 0.5) * 2
            hitSrcX = x + vx * hDisp
            hitSrcY = y + vy * hDisp
            hitEdgeSoft = 1 - smoothstepFast(0.08, invEdgeSpan, cliffGrad)
            hit = true
            break
          }
        }
      }

      // 前景双线性采样（标量展开，零数组分配）
      const fcx = hitSrcX < 0 ? 0 : hitSrcX > wM1 ? wM1 : hitSrcX
      const fcy = hitSrcY < 0 ? 0 : hitSrcY > hM1 ? hM1 : hitSrcY
      const fx0 = fcx | 0
      const fy0 = fcy | 0
      const fx1 = fx0 < wM1 ? fx0 + 1 : wM1
      const fy1 = fy0 < hM1 ? fy0 + 1 : hM1
      const fwx = fcx - fx0
      const fwy = fcy - fy0
      const fi00 = (fy0 * width + fx0) * 4
      const fi10 = (fy0 * width + fx1) * 4
      const fi01 = (fy1 * width + fx0) * 4
      const fi11 = (fy1 * width + fx1) * 4
      const finvX = 1 - fwx
      const finvY = 1 - fwy
      const fw00 = finvX * finvY
      const fw10 = fwx * finvY
      const fw01 = finvX * fwy
      const fw11 = fwx * fwy
      let pr = source[fi00] * fw00 + source[fi10] * fw10 + source[fi01] * fw01 + source[fi11] * fw11
      let pg = source[fi00 + 1] * fw00 + source[fi10 + 1] * fw10 + source[fi01 + 1] * fw01 + source[fi11 + 1] * fw11
      let pb = source[fi00 + 2] * fw00 + source[fi10 + 2] * fw10 + source[fi01 + 2] * fw01 + source[fi11 + 2] * fw11
      let pa = source[fi00 + 3] * fw00 + source[fi10 + 3] * fw10 + source[fi01 + 3] * fw01 + source[fi11 + 3] * fw11

      let fgAlpha = 1
      if (hit && fgAlphaField) {
        fgAlpha = sampleBilinearDepthFast(fgAlphaField, width, wM1, hM1, hitSrcX, hitSrcY)
      }
      const fgCov = hitEdgeSoft * fgAlpha
      if (!hit || fgCov < 0.995) {
        let bgD = sampleBilinearDepthFast(bgDepth, width, wM1, hM1, x + vx, y + vy)
        if (usingLdiBg) {
          const disp0 = (bgD - 0.5) * 2
          bgD = sampleBilinearDepthFast(bgDepth, width, wM1, hM1, x + vx * disp0, y + vy * disp0)
        }
        const bgDisp = (bgD - 0.5) * 2
        const bx = x + vx * bgDisp
        const by = y + vy * bgDisp
        const bcx = bx < 0 ? 0 : bx > wM1 ? wM1 : bx
        const bcy = by < 0 ? 0 : by > hM1 ? hM1 : by
        const bx0 = bcx | 0
        const by0 = bcy | 0
        const bx1 = bx0 < wM1 ? bx0 + 1 : wM1
        const by1 = by0 < hM1 ? by0 + 1 : hM1
        const bwx = bcx - bx0
        const bwy = bcy - by0
        const bi00 = (by0 * width + bx0) * 4
        const bi10 = (by0 * width + bx1) * 4
        const bi01 = (by1 * width + bx0) * 4
        const bi11 = (by1 * width + bx1) * 4
        const binvX = 1 - bwx
        const binvY = 1 - bwy
        const bw00 = binvX * binvY
        const bw10 = bwx * binvY
        const bw01 = binvX * bwy
        const bw11 = bwx * bwy
        const br = bgColor[bi00] * bw00 + bgColor[bi10] * bw10 + bgColor[bi01] * bw01 + bgColor[bi11] * bw11
        const bg = bgColor[bi00 + 1] * bw00 + bgColor[bi10 + 1] * bw10 + bgColor[bi01 + 1] * bw01 + bgColor[bi11 + 1] * bw11
        const bb = bgColor[bi00 + 2] * bw00 + bgColor[bi10 + 2] * bw10 + bgColor[bi01 + 2] * bw01 + bgColor[bi11 + 2] * bw11
        const ba = bgColor[bi00 + 3] * bw00 + bgColor[bi10 + 3] * bw10 + bgColor[bi01 + 3] * bw01 + bgColor[bi11 + 3] * bw11
        const mixW = hit ? (1 - fgCov) : 1
        pr += (br - pr) * mixW
        pg += (bg - pg) * mixW
        pb += (bb - pb) * mixW
        pa += (ba - pa) * mixW
      }

      const dst = (row + x) * 4
      out[dst] = (pr + 0.5) | 0
      out[dst + 1] = (pg + 0.5) | 0
      out[dst + 2] = (pb + 0.5) | 0
      out[dst + 3] = (pa + 0.5) | 0
    }
  }
  return out
}

/**
 * 应用空间滤镜。
 *
 * @param {{ width:number,height:number,data:ArrayLike<number> }} image
 * @param {{ width:number,height:number,data:Float32Array }} depth
 * @param {object} options `mode` + 对应参数；`normal` 为可选法线像素。
 */
export function applyDepthFx(image, depth, options = {}) {
  if (!image || !image.width || !image.height || !image.data) return null
  if (!depth || !depth.data) return null
  const width = Number(image.width)
  const height = Number(image.height)
  const mode = options.mode === 'atmosphere' || options.mode === 'dof' || options.mode === 'parallax'
    ? options.mode
    : 'fog'
  const depthField = depth.width === width && depth.height === height
    ? depth
    : resizeDepth(depth, width, height)
  if (!depthField) return null
  const source = image.data
  if (mode === 'parallax') {
    const out = applyParallax(source, depthField, width, height, {
      amplitude: Number(options.amplitude ?? 18),
      shiftX: Number(options.shiftX ?? 0),
      shiftY: Number(options.shiftY ?? 0),
      bgInpaint: options.bgInpaint,
      bgDepth: options.bgDepth,
      fgAlpha: options.fgAlpha,
    })
    return { width, height, data: out, depth: depthField }
  }
  const out = new Uint8ClampedArray(width * height * 4)
  const depthData = depthField.data

  if (mode === 'dof') {
    const dofSettings = {
      focusX: clamp01(options.focusX ?? 0.5),
      focusY: clamp01(options.focusY ?? 0.5),
      aperture: Number(options.aperture ?? 0.18),
      blur: Math.max(0, Number(options.blur ?? 7)),
      tiltShift: options.tiltShift === true,
    }
    const dofBuffers = computeDofCocField(depthField, width, height, dofSettings)
    const dofScale = Math.max(1, Math.max(width, height) / 384)
    applyDofPass(source, depthField, dofBuffers.coc, dofBuffers.nearCoc, width, height, dofSettings, dofScale, out)
    return { width, height, data: out, depth: depthField }
  }

  if (mode === 'atmosphere') {
    const atmosphereColor = hexToRgb(options.color || '#BFD5DC')
    const startDepth = Number(options.startDepth ?? 0.12)
    const invSpan = 1 / Math.max(1e-6, 1 - startDepth)
    const haze = Number(options.haze ?? 0.28)
    const desaturate = Number(options.desaturate ?? 0.35)
    const contrast = Number(options.contrast ?? 0.88)
    const arLin = srgbToLin(atmosphereColor.r)
    const agLin = srgbToLin(atmosphereColor.g)
    const abLin = srgbToLin(atmosphereColor.b)
    const total = width * height
    for (let i = 0; i < total; i += 1) {
      const idx = i * 4
      let d = depthData[i]
      if (d < 0) d = 0
      else if (d > 1) d = 1
      const depthWeight = smoothstepFast(startDepth, invSpan, d)
      if (depthWeight <= 0.0001) {
        out[idx] = source[idx]
        out[idx + 1] = source[idx + 1]
        out[idx + 2] = source[idx + 2]
        out[idx + 3] = source[idx + 3]
        continue
      }
      let amount = haze * depthWeight
      if (amount < 0) amount = 0
      else if (amount > 1) amount = 1
      let desat = desaturate * depthWeight
      if (desat < 0) desat = 0
      else if (desat > 1) desat = 1
      const srLin = SRGB_TO_LIN_LUT[source[idx]]
      const sgLin = SRGB_TO_LIN_LUT[source[idx + 1]]
      const sbLin = SRGB_TO_LIN_LUT[source[idx + 2]]
      const lumLin = srLin * 0.2126 + sgLin * 0.7152 + sbLin * 0.0722
      let rr = srLin + (lumLin - srLin) * desat
      let gg = sgLin + (lumLin - sgLin) * desat
      let bb = sbLin + (lumLin - sbLin) * desat
      rr += (arLin - rr) * amount
      gg += (agLin - gg) * amount
      bb += (abLin - bb) * amount
      const effContrast = 1 + (contrast - 1) * depthWeight
      out[idx] = (linToSrgb(rr) - 128) * effContrast + 128
      out[idx + 1] = (linToSrgb(gg) - 128) * effContrast + 128
      out[idx + 2] = (linToSrgb(bb) - 128) * effContrast + 128
      out[idx + 3] = source[idx + 3]
    }
    return { width, height, data: out, depth: depthField }
  }

  // fog 模式：参数与空间锚点/画笔全部提前展平到循环外，零每像素对象分配
  const fogColor = hexToRgb(options.color || options.fog?.color || '#EDE9DF')
  let normalPixels = options.normal || null
  if (normalPixels?.data && (normalPixels.width !== width || normalPixels.height !== height)) {
    normalPixels = resizePixels(normalPixels, Math.max(width, height))
  }
  const merged = { ...options, ...(options.fog || {}) }
  const start = clamp01(merged.startDepth)
  const falloffScale = -Math.max(0.05, Number(merged.falloff) || 1.4) * 4.2
  const density = Number(merged.density) || 0
  const groundBias = Number(merged.groundBias) || 0
  const horizon = Math.max(0.05, Math.min(0.98, Number(merged.horizon) || 0.6))
  const isScreen = merged.blend === 'screen'
  const frLin = srgbToLin(fogColor.r)
  const fgLin = srgbToLin(fogColor.g)
  const fbLin = srgbToLin(fogColor.b)
  const normData = normalPixels?.data || null
  const normW = normalPixels?.width || 0
  const normH = normalPixels?.height || 0

  const rawPoints = []
  if (Array.isArray(merged.anchors)) rawPoints.push(...merged.anchors)
  if (Array.isArray(merged.strokes)) rawPoints.push(...merged.strokes)
  const pts = []
  for (let i = 0; i < rawPoints.length; i += 1) {
    const p = rawPoints[i]
    if (!p || !Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.y))) continue
    const radius = Math.max(0.01, Number(p.radius) || 0.18)
    const feather = Math.max(0.03, Number(p.feather) || 0.65)
    const inner = radius * (1 - feather * 0.35)
    pts.push({
      x: Number(p.x),
      y: Number(p.y),
      inner,
      invSpan: 1 / Math.max(1e-6, radius - inner),
      strength: Math.max(0, Number(p.strength) || 0.8),
      sub: p.mode === 'subtract',
    })
  }
  const ptCount = pts.length
  const aspect = width / Math.max(1, height)
  const invWm1 = 1 / Math.max(1, width - 1)
  const invHm1 = 1 / Math.max(1, height - 1)
  const invGroundSpan = 1 / 0.6

  for (let y = 0; y < height; y += 1) {
    const row = y * width
    const ny = y * invHm1
    let rowHeightWeight = 1
    if (groundBias > 0) {
      const ground = smoothstepFast(horizon - 0.42, invGroundSpan, ny)
      rowHeightWeight = (1 - groundBias) + groundBias * (0.35 + 0.65 * ground)
    }
    const normRow = normData && groundBias > 0 ? (y < normH ? y : normH - 1) * normW : 0

    for (let x = 0; x < width; x += 1) {
      const idx = (row + x) * 4
      let depthValue = depthData[row + x]
      if (depthValue < 0) depthValue = 0
      else if (depthValue > 1) depthValue = 1

      const baseDepthWeight = depthValue <= start ? 0 : 1 - Math.exp((depthValue - start) * falloffScale)
      let heightWeight = rowHeightWeight
      if (groundBias > 0 && normData) {
        const ni = (normRow + (x < normW ? x : normW - 1)) * 4
        const nxx = normData[ni] / 127.5 - 1
        const nyy = normData[ni + 1] / 127.5 - 1
        const nzz = normData[ni + 2] / 127.5 - 1
        const nLen = Math.sqrt(nxx * nxx + nyy * nyy + nzz * nzz) || 1
        const nyNorm = (nyy / nLen) * 0.5 + 0.5
        const clampedNy = nyNorm < 0 ? 0 : nyNorm > 1 ? 1 : nyNorm
        heightWeight *= 0.82 + 0.28 * clampedNy
      }

      let spatial = 1
      if (ptCount > 0) {
        const nx = x * invWm1
        for (let k = 0; k < ptCount; k += 1) {
          const pt = pts[k]
          const dx = (nx - pt.x) * aspect
          const dy = ny - pt.y
          const dist = Math.sqrt(dx * dx + dy * dy)
          const influence = 1 - smoothstepFast(pt.inner, pt.invSpan, dist)
          if (influence <= 0) continue
          if (pt.sub) spatial *= 1 - pt.strength * influence
          else spatial += pt.strength * influence
        }
        if (spatial < 0) spatial = 0
      }

      const localBoost = spatial > 1 ? Math.min(0.55, (spatial - 1) * 0.45) : 0
      const boostDepth = localBoost * (0.35 + 0.65 * depthValue)
      const effectiveDepth = baseDepthWeight > boostDepth ? baseDepthWeight : boostDepth
      let alpha = density * effectiveDepth * heightWeight * spatial
      if (alpha < 0) alpha = 0
      else if (alpha > 1) alpha = 1

      if (alpha <= 0.0001) {
        out[idx] = source[idx]
        out[idx + 1] = source[idx + 1]
        out[idx + 2] = source[idx + 2]
        out[idx + 3] = source[idx + 3]
        continue
      }

      const srLin = SRGB_TO_LIN_LUT[source[idx]]
      const sgLin = SRGB_TO_LIN_LUT[source[idx + 1]]
      const sbLin = SRGB_TO_LIN_LUT[source[idx + 2]]
      if (isScreen) {
        const mix = alpha * 0.88
        const scrR = 1 - (1 - srLin) * (1 - frLin)
        const scrG = 1 - (1 - sgLin) * (1 - fgLin)
        const scrB = 1 - (1 - sbLin) * (1 - fbLin)
        out[idx] = linToSrgb(srLin + (scrR - srLin) * mix)
        out[idx + 1] = linToSrgb(sgLin + (scrG - sgLin) * mix)
        out[idx + 2] = linToSrgb(sbLin + (scrB - sbLin) * mix)
      } else {
        const mix = alpha * 0.94
        out[idx] = linToSrgb(srLin + (frLin - srLin) * mix)
        out[idx + 1] = linToSrgb(sgLin + (fgLin - sgLin) * mix)
        out[idx + 2] = linToSrgb(sbLin + (fbLin - sbLin) * mix)
      }
      out[idx + 3] = source[idx + 3]
    }
  }
  return { width, height, data: out, depth: depthField }
}

/** 把 `WORKSHOP.depthFx.fogPresets` 的预设合并成完整 fog 参数。 */
export function fogSettingsFromPreset(preset, fallback = {}) {
  const base = preset && typeof preset === 'object' ? preset : {}
  return {
    color: base.color || '#EDE9DF',
    density: clamp01(base.density ?? 0.45),
    startDepth: clamp01(base.startDepth ?? 0.25),
    falloff: Math.max(0.2, Number(base.falloff ?? 1.4)),
    groundBias: clamp01(base.groundBias ?? 0.45),
    horizon: Math.max(0.2, Math.min(0.9, Number(base.horizon ?? 0.6))),
    blend: base.blend === 'normal' ? 'normal' : 'screen',
    ...fallback,
  }
}
