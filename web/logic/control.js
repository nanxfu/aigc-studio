/**
 * SDXL ControlNet Union 的客户端纯逻辑与轻量图像预处理。
 *
 * 控制图最终必须以「黑底白线」送入模型：线稿 / 草图的常见输入是白底黑线，因此
 * 上传后按四边平均亮度自动判定是否反色；用户可手动覆盖。Canny 模式用 Canvas
 * 灰度 + Gaussian + Sobel 生成边缘，不引入额外依赖。
 */

import { LIMITS } from '../../shared/contract.js'

export const CONTROL_MODES = Object.freeze(['lineart', 'scribble', 'canny'])

export function supportsControlNetOf(preset) {
  return Boolean(preset && typeof preset === 'object' && preset.supportsControlNet === true)
}

export function controlModesOf(preset) {
  const declared = Array.isArray(preset?.controlNetModes) ? preset.controlNetModes : []
  const modes = declared.filter((mode) => CONTROL_MODES.includes(mode))
  return modes.length > 0 ? modes : [...CONTROL_MODES]
}

export function controlDefaultsOf(preset) {
  const spec = LIMITS.control
  const declared = preset?.controlDefaults && typeof preset.controlDefaults === 'object'
    ? preset.controlDefaults
    : {}
  const normalize = (value, bounds) => {
    const number = Number(value)
    const raw = Number.isFinite(number) ? number : bounds.default
    return Math.min(bounds.max, Math.max(bounds.min, raw))
  }
  return {
    strength: normalize(declared.strength, spec.strength),
    end: normalize(declared.end, spec.end),
  }
}

function finiteOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

/** 归一控制槽；没有合法图片时返回 null。 */
export function controlStateOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const image = typeof value.image === 'string' ? value.image.trim() : ''
  const mode = typeof value.mode === 'string' ? value.mode.trim() : ''
  if (!image || !CONTROL_MODES.includes(mode)) return null
  const spec = LIMITS.control
  return {
    mode,
    image,
    source: typeof value.source === 'string' ? value.source : '',
    strength: Math.min(spec.strength.max, Math.max(spec.strength.min, finiteOr(value.strength, spec.strength.default))),
    end: Math.min(spec.end.max, Math.max(spec.end.min, finiteOr(value.end, spec.end.default))),
    invert: value.invert === true,
    width: Math.max(0, Math.round(finiteOr(value.width, 0))),
    height: Math.max(0, Math.round(finiteOr(value.height, 0))),
  }
}

/** 请求体里的 `control`；空槽返回 null。 */
export function controlBodyOf(value) {
  const control = controlStateOf(value)
  if (!control) return null
  return {
    mode: control.mode,
    image: control.image,
    strength: control.strength,
    end: control.end,
    invert: control.invert,
  }
}

/** 脏判定指纹只保留可执行字段；图片 base64 变化必然产生新指纹。 */
export function controlFingerprintOf(value) {
  const control = controlStateOf(value)
  return control
    ? JSON.stringify([control.mode, control.strength, control.end, control.invert, control.image])
    : ''
}

/** 四边平均亮度 > 128 视为白底黑线，需要反色成黑底白线。 */
export function shouldInvertLineArt(data, width, height) {
  if (!data || width <= 0 || height <= 0) return true
  let sum = 0
  let count = 0
  const stepX = Math.max(1, Math.floor(width / 64))
  const stepY = Math.max(1, Math.floor(height / 64))
  const sample = (x, y) => {
    const offset = (y * width + x) * 4
    sum += 0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2]
    count += 1
  }
  for (let x = 0; x < width; x += stepX) {
    sample(x, 0)
    sample(x, height - 1)
  }
  for (let y = 0; y < height; y += stepY) {
    sample(0, y)
    sample(width - 1, y)
  }
  return count > 0 && sum / count > 128
}

function grayscale(data, width, height) {
  const gray = new Uint8ClampedArray(width * height)
  for (let i = 0; i < gray.length; i += 1) {
    const offset = i * 4
    gray[i] = 0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2]
  }
  return gray
}

function lineArtPixels(source, width, height, { invert, scribble }) {
  const gray = grayscale(source, width, height)
  const out = new Uint8ClampedArray(width * height * 4)
  const threshold = scribble ? 72 : 96
  for (let i = 0; i < gray.length; i += 1) {
    let value = invert ? 255 - gray[i] : gray[i]
    // 压掉纸纹 / 噪点，保留笔画；剩余灰阶提供了更自然的抗锯齿过渡。
    value = value >= threshold ? Math.min(255, 96 + value * 0.62) : 0
    const offset = i * 4
    out[offset] = value
    out[offset + 1] = value
    out[offset + 2] = value
    out[offset + 3] = 255
  }
  return out
}

function blur3(data, width, height) {
  const out = new Float32Array(width * height)
  const kernel = [1, 2, 1, 2, 4, 2, 1, 2, 1]
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0
      let weight = 0
      for (let ky = -1; ky <= 1; ky += 1) {
        for (let kx = -1; kx <= 1; kx += 1) {
          const px = Math.min(width - 1, Math.max(0, x + kx))
          const py = Math.min(height - 1, Math.max(0, y + ky))
          sum += data[py * width + px] * kernel[(ky + 1) * 3 + kx + 1]
          weight += kernel[(ky + 1) * 3 + kx + 1]
        }
      }
      out[y * width + x] = sum / weight
    }
  }
  return out
}

export function cannyPixels(source, width, height) {
  const gray = grayscale(source, width, height)
  const blurred = blur3(gray, width, height)
  const out = new Uint8ClampedArray(width * height * 4)
  const threshold = 48
  const gx = [-1, 0, 1, -2, 0, 2, -1, 0, 1]
  const gy = [-1, -2, -1, 0, 0, 0, 1, 2, 1]
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sx = 0
      let sy = 0
      for (let ky = -1; ky <= 1; ky += 1) {
        for (let kx = -1; kx <= 1; kx += 1) {
          const px = Math.min(width - 1, Math.max(0, x + kx))
          const py = Math.min(height - 1, Math.max(0, y + ky))
          const value = blurred[py * width + px]
          const index = (ky + 1) * 3 + kx + 1
          sx += value * gx[index]
          sy += value * gy[index]
        }
      }
      const edge = Math.hypot(sx, sy) >= threshold ? 255 : 0
      const offset = (y * width + x) * 4
      out[offset] = edge
      out[offset + 1] = edge
      out[offset + 2] = edge
      out[offset + 3] = 255
    }
  }
  return out
}

function loadImage(source) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('control image decode failed'))
    image.src = source
  })
}

/**
 * 浏览器端预处理：缩放 → 灰度/反色或 Canny → PNG data URL。
 *
 * `invert` 传 null / undefined 时按线稿边缘亮度自动判定；canny 固定黑底白边。
 */
export async function renderControlImage(source, { mode, invert = null } = {}) {
  if (typeof source !== 'string' || !source || typeof document === 'undefined') return null
  const image = await loadImage(source)
  const maxEdge = Number(LIMITS.control.maxEdge) || 1536
  const scale = Math.min(1, maxEdge / Math.max(image.naturalWidth || image.width, image.naturalHeight || image.height))
  const width = Math.max(1, Math.round((image.naturalWidth || image.width) * scale))
  const height = Math.max(1, Math.round((image.naturalHeight || image.height) * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.drawImage(image, 0, 0, width, height)
  const pixels = ctx.getImageData(0, 0, width, height)
  const autoInvert = shouldInvertLineArt(pixels.data, width, height)
  const useInvert = mode === 'canny' ? false : (typeof invert === 'boolean' ? invert : autoInvert)
  const output = mode === 'canny'
    ? cannyPixels(pixels.data, width, height)
    : lineArtPixels(pixels.data, width, height, { invert: useInvert, scribble: mode === 'scribble' })
  const out = ctx.createImageData(width, height)
  out.data.set(output)
  ctx.putImageData(out, 0, 0)
  return {
    image: canvas.toDataURL('image/png'),
    invert: useInvert,
    autoInvert,
    width,
    height,
  }
}
