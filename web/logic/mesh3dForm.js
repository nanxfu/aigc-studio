/**
 * 创作域「图生 3D」的纯逻辑：模型目录投影、目标面数档位、远端能力门禁与
 * 源图 Alpha 判定。
 *
 * 3D 不是扩散预设：模型目录来自契约 `MESH3D.models`，提交体固定
 * `{ tool: 'mesh3d', reference, mesh3d: { model, targetFaces, texture } }`。
 * 这里不依赖 React / DOM，组件与单测共用同一份判定。
 */

import { MESH3D } from '../../shared/contract.js'

/** 表单里可选的三角面档位（契约允许 4000–200000，界面只给三档常用值）。 */
export const MESH3D_FACE_OPTIONS = Object.freeze([10000, 40000, 100000])

/** 默认 PBR / 白模能力提示所需的远端能力块。 */
export function mesh3dRemoteCapabilities(compute) {
  const block = compute?.session?.capabilities?.mesh3d || compute?.capabilities?.mesh3d || null
  return block && typeof block === 'object' ? block : null
}

/** 当前远端是否明确提供该模型。 */
export function mesh3dModelOffered(capabilities, modelId) {
  const models = Array.isArray(capabilities?.models) ? capabilities.models : null
  if (!models || models.length === 0) return null
  return models.some((item) => item && item.id === modelId)
}

/** 当前远端是否支持所请求的贴图能力。 */
export function mesh3dTextureSupported(capabilities, model) {
  const wantsTexture = model?.texture === true || model?.mesh?.texture === true
  if (!wantsTexture) return true
  // 还没有连上任何云端会话时不做前置判决：Host 会按能力自动启动/借用合适节点。
  if (!capabilities) return true
  if (capabilities.pbr !== true) return false
  const offered = Array.isArray(capabilities.models)
    ? capabilities.models.find((item) => item && item.id === model.id)
    : null
  return offered ? offered.texture === true : true
}

/** 目标面数归一：只接受三档之一，缺失 / 非法回落到契约默认值。 */
export function normalizeMesh3dFaces(value) {
  const number = Number(value)
  if (MESH3D_FACE_OPTIONS.includes(number)) return number
  return MESH3D.targetFaces.default
}

/** 模型 id 归一：只接受契约目录内的 id，缺失 / 非法回落到默认模型。 */
export function normalizeMesh3dModel(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  return MESH3D.models.some((model) => model.id === id) ? id : MESH3D.defaultModel
}

/** 按 id 取模型；非法 id 返回默认模型。 */
export function mesh3dModelOf(value) {
  const id = normalizeMesh3dModel(value)
  return MESH3D.models.find((model) => model.id === id) || MESH3D.models[0]
}

/**
 * 源图 Alpha 判定：全透明 / 全不透明都不是可用抠图源。
 *
 * 返回 `{ transparent, visible, ok }`；`pixels` 缺失时三项均为 false。
 */
export function mesh3dAlphaStateOf(pixels) {
  if (!pixels?.data) return { transparent: false, visible: false, ok: false }
  let transparent = false
  let visible = false
  for (let index = 3; index < pixels.data.length; index += 4) {
    const alpha = pixels.data[index]
    if (alpha < 255) transparent = true
    if (alpha > 0) visible = true
    if (transparent && visible) break
  }
  return { transparent, visible, ok: transparent && visible }
}

/**
 * 3D 表单的提交前门禁。
 *
 * 顺序与界面提示一致：没图 → 太小的图 → 模型未提供 → PBR 能力不足。
 * 自动去背开启时，非透明源图不在这里拦截（提交前会先跑本机抠图）。
 *
 * @returns {{ ok: boolean, reason: ''|'selectImage'|'tooSmall'|'alphaEmpty'|'alphaRequired'|'modelUnsupported'|'pbrUnsupported' }}
 */
export function mesh3dSubmitGate({ pixels, hasSource = false, model, capabilities, autoCutout = true }) {
  if (!pixels && !hasSource) return { ok: false, reason: 'selectImage' }
  if (pixels) {
    const longEdge = Math.max(Number(pixels.width) || 0, Number(pixels.height) || 0)
    if (longEdge < MESH3D.minInputEdge) return { ok: false, reason: 'tooSmall' }
  }
  const alpha = mesh3dAlphaStateOf(pixels)
  if (pixels) {
    // 全透明图没有可生成的主体：自动去背也救不回来，直接拦下。
    if (!alpha.visible) return { ok: false, reason: 'alphaEmpty' }
    if (!autoCutout && !alpha.ok) return { ok: false, reason: 'alphaRequired' }
  }
  return mesh3dModelGate({ model, capabilities })
}

/**
 * 当前云端能力是否足以执行所选 3D 模型（不含源图判定）。
 *
 * 未连云端时不前置判决：Host 会按工具能力自动借用 / 启动节点。
 */
/**
 * @returns {{ ok: boolean, reason: ''|'modelUnsupported'|'pbrUnsupported' }}
 */
export function mesh3dModelGate({ model, capabilities }) {
  const offered = mesh3dModelOffered(capabilities, model?.id)
  if (offered === false && (model?.experimental === true || Array.isArray(capabilities?.models))) {
    return { ok: false, reason: 'modelUnsupported' }
  }
  if (!mesh3dTextureSupported(capabilities, model)) return { ok: false, reason: 'pbrUnsupported' }
  return { ok: true, reason: '' }
}

/** `MESH3D.models` → 模型卡使用的轻量预设形状。 */
export function mesh3dPickerPresets() {
  return MESH3D.models.map((model) => ({
    id: model.id,
    label: model.label,
    short: model.label,
    family: model.id === 'trellis2-4b' ? 'TRELLIS' : 'Hunyuan3D',
    mediaType: 'mesh3d',
    category: 'mesh3d',
    description: model.note || '',
    license: model.license || '',
    experimental: model.experimental === true,
    mesh: {
      texture: model.texture === true,
      grade: model.grade || '',
      minVramGb: model.minVramGb ?? null,
      requiresProfile: model.requiresProfile || '',
    },
  }))
}

/**
 * 把 PNG dataURL 等比缩到长边 `maxEdge`，再编码回 PNG。
 *
 * 本机 rmbg 输出原图分辨率（常见 1024–4096），而 3D 契约只接受长边 ≤ 1024 且原始字节 ≤ 8 MiB：
 * 在提交前统一缩放，浏览器 / 测试环境没有 canvas 时原样返回，由 Host 的明确报错兜底。
 *
 * @param {string} dataUrl PNG dataURL
 * @param {number} maxEdge 最大长边
 * @returns {Promise<string>} 缩放后的 PNG dataURL；无法解码时返回原串
 */
export async function shrinkDataUrlToEdge(dataUrl, maxEdge) {
  const source = typeof dataUrl === 'string' ? dataUrl : ''
  const edge = Math.max(1, Math.round(Number(maxEdge) || MESH3D.maxInputEdge))
  if (!source || typeof document === 'undefined' || typeof Image !== 'function') return source
  const image = new Image()
  image.decoding = 'async'
  const loaded = await new Promise((resolve) => {
    image.onload = () => resolve(true)
    image.onerror = () => resolve(false)
    image.src = source
  })
  if (!loaded) return source
  const width = image.naturalWidth || image.width
  const height = image.naturalHeight || image.height
  if (!width || !height) return source
  const scale = Math.min(1, edge / Math.max(width, height))
  const targetWidth = Math.max(1, Math.round(width * scale))
  const targetHeight = Math.max(1, Math.round(height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = targetWidth
  canvas.height = targetHeight
  const context = canvas.getContext('2d')
  if (!context) return source
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(image, 0, 0, targetWidth, targetHeight)
  try {
    return canvas.toDataURL('image/png')
  } catch {
    return source
  }
}
