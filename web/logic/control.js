/**
 * SDXL ControlNet Union 的客户端纯逻辑与轻量图像预处理。
 *
 * 三种线稿类控制图以「黑底白线」送入本地模型：线稿 / 草图的常见输入是白底黑线，
 * 因此上传后按四边平均亮度自动判定是否反色；用户可手动覆盖。Canny 模式用 Canvas
 * 灰度 + Gaussian + Sobel 生成边缘，不引入额外依赖。
 *
 * `depth`（Phase 2A）走完全不同的口径：ProMax 遵循 MiDaS 约定「白近黑远、连续
 * 0–255 灰阶」，因此**严禁复用 `lineArtPixels()` 的阈值压噪**，而是新增
 * `depthPixels()` 原样保留全部灰阶。默认 `invert=false / autoInvert=false`，
 * 只有用户手动勾选反相时才输出 `255 - gray`（适配黑近白远 Z-buffer）。
 */

import { LIMITS } from '../../shared/contract.js'

export const CONTROL_MODES = Object.freeze(['lineart', 'scribble', 'canny', 'depth'])

export const POSE_ADHERENCE_LEVELS = Object.freeze(['loose', 'balanced', 'strict'])

const POSE_ADHERENCE_BASE = Object.freeze({
  loose: Object.freeze({ strength: 0.55, end: 0.7 }),
  balanced: Object.freeze({ strength: 0.75, end: 0.85 }),
  strict: Object.freeze({ strength: 0.95, end: 0.95 }),
})

/** 默认不做「按纸边自动反色」判定的模式（极性由用户显式选择）。 */
const NO_AUTO_INVERT_MODES = new Set(['canny', 'depth'])

/**
 * 结构控制功能总闸（发版前临时关闭；恢复只改 `LIMITS.controlEnabled`）。
 *
 * 面板、工坊入口、客户端预检都从这里读，避免在组件里散落开关判断。
 */
export function controlFeatureEnabled() {
  return LIMITS.controlEnabled === true
}

/**
 * 该模式是否允许「按纸边亮度自动反色」。
 *
 * 极性红线：只有线稿 / 轻涂可以自动反相；`canny` 固定黑底白边，`depth` 必须是
 * 「白近黑远」连续灰阶，二者都绝不能复用线稿的纸边判定。
 *
 * @param {string} mode
 * @returns {boolean}
 */
export function controlAutoInvertAllowed(mode) {
  return !NO_AUTO_INVERT_MODES.has(mode)
}

export function supportsControlNetOf(preset) {
  return controlFeatureEnabled()
    && Boolean(preset && typeof preset === 'object' && preset.supportsControlNet === true)
}

/** Optional stage control input requires an explicit, current backend handshake. */
export function imageToolControlAvailable({ toolId, preset, provider, session, localReadiness } = {}) {
  if (toolId !== 'img2img' || !supportsControlNetOf(preset)) return false
  if (provider === 'local-gpu') return localReadiness?.controlImg2img === true
  return provider !== 'cloud-api' && session?.state === 'ready' && session.provider === provider
    && session.capabilities?.control_img2img === true
}

/** Record the effective short-schedule cutoff in the same terms as Diffusers. */
export function imageToolControlEnd(end, steps, strength) {
  const budget = Math.max(1, Math.floor(Number(steps) * Number(strength)))
  return Math.min(1, Math.max(Number(end), 1 / budget))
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

function roundStep(value, step, bounds) {
  const stepped = Math.round(value / step) * step
  const clamped = Math.min(bounds.max, Math.max(bounds.min, stepped))
  return Number(clamped.toFixed(2))
}

/**
 * 将「宽松 / 标准 / 严格」三档姿势贴合度映射为 ControlNet 的 `strength / end`。
 * 蒸馏模型（`controlDefaults` 低于标准默认值）按默认比例自动衰减，避免过约束出伪影。
 */
export function poseAdherenceParamsOf(level, preset = null) {
  const key = POSE_ADHERENCE_LEVELS.includes(level) ? level : 'balanced'
  const spec = LIMITS.control
  const base = POSE_ADHERENCE_BASE[key]
  const std = spec.presets?.standard || POSE_ADHERENCE_BASE.balanced
  const defaults = controlDefaultsOf(preset)
  const strengthRatio = std.strength > 0 ? defaults.strength / std.strength : 1
  const endRatio = std.end > 0 ? defaults.end / std.end : 1
  return {
    adherence: key,
    strength: roundStep(base.strength * strengthRatio, spec.strength.step || 0.05, spec.strength),
    end: roundStep(base.end * endRatio, spec.end.step || 0.05, spec.end),
  }
}

function finiteOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

/** 判定字符串是否为可供 `<img>` 加载的图片源（过滤 `workshop:...` 等非 URL 标记）。 */
export function isControlImageSource(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (!text) return false
  return /^data:image\/[a-z0-9.+-]+;base64,/i.test(text)
    || /^(?:blob:|https?:\/\/|\/)/i.test(text)
}

/** 返回用于重新预处理（切模式 / 切反相）的可解码图片源；`source` 非图片 URL 时回落到 `image`。 */
export function controlSourceOf(value) {
  const control = controlStateOf(value)
  if (!control) return ''
  return isControlImageSource(control.source) ? control.source : control.image
}

/** 归一控制槽；没有合法图片或已落盘控制图路径时返回 null。 */
export function controlStateOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const image = typeof value.image === 'string' ? value.image.trim() : ''
  const imagePath = typeof value.imagePath === 'string' ? value.imagePath.trim() : ''
  const mode = typeof value.mode === 'string' ? value.mode.trim() : ''
  if ((!image && !imagePath) || !CONTROL_MODES.includes(mode)) return null
  const spec = LIMITS.control
  const adherence = POSE_ADHERENCE_LEVELS.includes(value.adherence) ? value.adherence : ''
  const poseId = typeof value.poseId === 'string' ? value.poseId.trim() : ''
  const poseName = typeof value.poseName === 'string' ? value.poseName.trim() : ''
  const poseAngle = typeof value.poseAngle === 'string' ? value.poseAngle.trim() : ''
  const poseGroupKey = typeof value.poseGroupKey === 'string' ? value.poseGroupKey.trim() : ''
  const preview = isControlImageSource(value.preview) ? value.preview.trim() : ''
  return {
    mode,
    image,
    ...(imagePath ? { imagePath } : {}),
    source: isControlImageSource(value.source) ? value.source.trim() : '',
    strength: Math.min(spec.strength.max, Math.max(spec.strength.min, finiteOr(value.strength, spec.strength.default))),
    end: Math.min(spec.end.max, Math.max(spec.end.min, finiteOr(value.end, spec.end.default))),
    invert: value.invert === true,
    width: Math.max(0, Math.round(finiteOr(value.width, 0))),
    height: Math.max(0, Math.round(finiteOr(value.height, 0))),
    ...(poseId ? { poseId } : {}),
    ...(poseName ? { poseName } : {}),
    ...(poseAngle ? { poseAngle } : {}),
    ...(poseGroupKey ? { poseGroupKey } : {}),
    ...(preview ? { preview } : {}),
    ...(adherence ? { adherence } : {}),
  }
}

function inferPoseAdherenceOf(strength, end, preset = null) {
  if (!Number.isFinite(Number(strength)) || !Number.isFinite(Number(end))) return ''
  const s = Number(strength)
  const e = Number(end)
  for (const level of POSE_ADHERENCE_LEVELS) {
    const params = poseAdherenceParamsOf(level, preset)
    if (Math.abs(params.strength - s) <= 0.015 && Math.abs(params.end - e) <= 0.015) {
      return level
    }
  }
  return ''
}

/**
 * 从 `/history` 条目或任务参数里的 `control` 元数据还原左栏控制槽。
 *
 * 历史作品落盘的控制图带 `imagePath` + `imageUrl`；旧产物若二者都缺失则返回 null，
 * 不制造「显示已启用却无法再次提交」的空壳状态。
 */
export function controlStateFromMeta(metaControl, preset = null) {
  if (!metaControl || typeof metaControl !== 'object' || Array.isArray(metaControl)) return null
  const imageUrl = isControlImageSource(metaControl.imageUrl) ? metaControl.imageUrl.trim() : ''
  const image = isControlImageSource(metaControl.image) ? metaControl.image.trim() : imageUrl
  const imagePath = typeof metaControl.imagePath === 'string' ? metaControl.imagePath.trim() : ''
  if (!image && !imagePath) return null
  const adherence = POSE_ADHERENCE_LEVELS.includes(metaControl.adherence)
    ? metaControl.adherence
    : (metaControl.mode === 'depth' ? inferPoseAdherenceOf(metaControl.strength, metaControl.end, preset) : '')
  return controlStateOf({
    mode: metaControl.mode,
    image,
    imagePath,
    source: imageUrl || image,
    strength: metaControl.strength,
    end: metaControl.end,
    invert: metaControl.invert === true,
    poseId: metaControl.poseId,
    poseName: metaControl.poseName,
    poseAngle: metaControl.poseAngle,
    poseGroupKey: metaControl.poseGroupKey,
    adherence,
  })
}

/** 请求体里的 `control`；空槽返回 null。只带可执行字段与可持久化姿势元数据，不带客户端展示字段。 */
export function controlBodyOf(value) {
  const control = controlStateOf(value)
  if (!control) return null
  const isDataUrl = /^data:image\/[a-z0-9.+-]+;base64,/i.test(control.image)
  const imageField = isDataUrl
    ? { image: control.image }
    : (control.imagePath ? { imagePath: control.imagePath } : { image: control.image })
  return {
    mode: control.mode,
    ...imageField,
    strength: control.strength,
    end: control.end,
    invert: control.invert,
    ...(control.poseId ? { poseId: control.poseId } : {}),
    ...(control.poseName ? { poseName: control.poseName } : {}),
    ...(control.poseAngle ? { poseAngle: control.poseAngle } : {}),
    ...(control.poseGroupKey ? { poseGroupKey: control.poseGroupKey } : {}),
    ...(control.adherence ? { adherence: control.adherence } : {}),
  }
}

/** 脏判定指纹只保留可执行字段；图片 base64 / 路径或姿势档位变化必然产生新指纹。 */
export function controlFingerprintOf(value) {
  const control = controlStateOf(value)
  return control
    ? JSON.stringify([
        control.mode,
        control.strength,
        control.end,
        control.invert,
        control.imagePath || control.image,
        control.poseId || '',
        control.adherence || '',
      ])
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

/**
 * 深度图预处理：保留连续 0–255 灰阶，**不做任何阈值化 / 对比度拉伸**。
 *
 * ProMax 的 `depth`（`control_mode=1`）按 MiDaS 约定解释灰度：白 = 近、黑 = 远。
 * 线稿用的 `lineArtPixels()` 会把低于阈值的像素压成纯黑、其余拉伸到 96+，对深度图
 * 等于丢失前后层次，因此这里只做两件事：
 *  1. 按 ITU-R BT.601 亮度权重转灰度（与 `grayscale()` 同一口径，保证端云一致）；
 *  2. 用户显式要求反相时输出 `255 - gray`（适配黑近白远的 Z-buffer 导出图）。
 *
 * @param {Uint8ClampedArray|Uint8Array} source RGBA 像素
 * @param {number} width
 * @param {number} height
 * @param {{ invert?: boolean }} [options]
 * @returns {Uint8ClampedArray} RGBA 像素（alpha 恒为 255）
 */
export function depthPixels(source, width, height, { invert = false } = {}) {
  const gray = grayscale(source, width, height)
  const out = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < gray.length; i += 1) {
    const value = invert ? 255 - gray[i] : gray[i]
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
 * 深度图画幅适配：当目标宽高比与源深度图偏差超过 8% 时，等比居中缩放并用
 * 最外圈边缘像素延伸（edge-clamp）填补留边，既不拉扁人物，也不在边界制造纯黑断崖。
 */
function drawDepthFitted(ctx, image, width, height, targetWidth, targetHeight) {
  const rawW = image.naturalWidth || image.width
  const rawH = image.naturalHeight || image.height
  const targetRatio = targetWidth > 0 && targetHeight > 0 ? targetWidth / targetHeight : 0
  const sourceRatio = rawW > 0 && rawH > 0 ? rawW / rawH : 0
  if (!targetRatio || !sourceRatio || Math.abs(targetRatio - sourceRatio) / sourceRatio <= 0.08) {
    ctx.drawImage(image, 0, 0, width, height)
    return
  }
  const scale = Math.min(width / rawW, height / rawH)
  const drawW = Math.max(1, Math.round(rawW * scale))
  const drawH = Math.max(1, Math.round(rawH * scale))
  const offsetX = Math.floor((width - drawW) / 2)
  const offsetY = Math.floor((height - drawH) / 2)
  // 左右留边：拉伸左右最外 1px 边缘像素。
  if (offsetX > 0) {
    ctx.drawImage(image, 0, 0, 1, rawH, 0, offsetY, offsetX, drawH)
    ctx.drawImage(image, rawW - 1, 0, 1, rawH, offsetX + drawW, offsetY, width - offsetX - drawW, drawH)
  }
  // 上下留边：拉伸上下最外 1px 边缘像素。
  if (offsetY > 0) {
    ctx.drawImage(image, 0, 0, rawW, 1, offsetX, 0, drawW, offsetY)
    ctx.drawImage(image, 0, rawH - 1, rawW, 1, offsetX, offsetY + drawH, drawW, height - offsetY - drawH)
  }
  ctx.drawImage(image, offsetX, offsetY, drawW, drawH)
}

/**
 * 浏览器端预处理：缩放 → 灰度/反色或 Canny / 深度直传 → PNG data URL。
 *
 * `invert` 传 null / undefined 时，只有 lineart / scribble 会按线稿边缘亮度自动判定；
 * canny 固定黑底白边，depth 默认「白近黑远」不自动反相（只有显式 `invert === true`
 * 才输出 `255 - gray`）。
 * @param {string} source
 * @param {{ mode?: string, invert?: boolean|null, targetWidth?: number, targetHeight?: number }} [options]
 */
export async function renderControlImage(
  source,
  { mode, invert = null, targetWidth = 0, targetHeight = 0 } = {},
) {
  if (typeof source !== 'string' || !source || typeof document === 'undefined') return null
  const image = await loadImage(source)
  const rawWidth = image.naturalWidth || image.width
  const rawHeight = image.naturalHeight || image.height
  const minEdge = Number(LIMITS.control.minEdge) || 0
  if (minEdge > 0 && (rawWidth < minEdge || rawHeight < minEdge)) {
    throw new Error(`控制图尺寸过小（${rawWidth}×${rawHeight}），宽和高都至少需要 ${minEdge}px`)
  }
  const maxEdge = Number(LIMITS.control.maxEdge) || 1536
  let outW = rawWidth
  let outH = rawHeight
  if (mode === 'depth' && targetWidth > 0 && targetHeight > 0) {
    const targetRatio = targetWidth / targetHeight
    const sourceRatio = rawWidth / rawHeight
    if (Math.abs(targetRatio - sourceRatio) / sourceRatio > 0.08) {
      if (targetRatio >= 1) {
        outH = Math.max(rawHeight, Math.min(maxEdge, Math.round(targetHeight)))
        outW = Math.max(1, Math.round(outH * targetRatio))
      } else {
        outW = Math.max(rawWidth, Math.min(maxEdge, Math.round(targetWidth)))
        outH = Math.max(1, Math.round(outW / targetRatio))
      }
    }
  }
  const scale = Math.min(1, maxEdge / Math.max(outW, outH))
  const width = Math.max(1, Math.round(outW * scale))
  const height = Math.max(1, Math.round(outH * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  if (mode === 'depth') {
    drawDepthFitted(ctx, image, width, height, targetWidth, targetHeight)
  } else {
    ctx.drawImage(image, 0, 0, width, height)
  }
  const pixels = ctx.getImageData(0, 0, width, height)
  const autoInvertAllowed = controlAutoInvertAllowed(mode)
  const autoInvert = autoInvertAllowed ? shouldInvertLineArt(pixels.data, width, height) : false
  const useInvert = !autoInvertAllowed
    ? invert === true
    : (typeof invert === 'boolean' ? invert : autoInvert)
  const output = mode === 'canny'
    ? cannyPixels(pixels.data, width, height)
    : mode === 'depth'
      ? depthPixels(pixels.data, width, height, { invert: useInvert })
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
