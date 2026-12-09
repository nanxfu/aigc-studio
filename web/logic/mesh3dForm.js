/**
 * 创作域「图生 3D」的纯逻辑：模型目录投影、分辨率 / 种子归一、远端能力门禁与
 * 源图 Alpha 判定。
 *
 * 3D 不是扩散预设：模型目录来自契约 `MESH3D.models`，提交体固定
 * `{ tool: 'mesh3d', reference, mesh3d: { model, targetFaces, texture, seed, resolution } }`。
 * 面数不再是表单参数——交付期的减面统一收口在 Viewer 的交付面板。
 * 这里不依赖 React / DOM，组件与单测共用同一份判定。
 */

import { MESH3D } from '../../shared/contract.js'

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

/** 模型可选的分辨率档位（缺省档在第一位）。 */
export function mesh3dResolutionOptionsOf(model) {
  const options = Array.isArray(model?.resolutions) ? model.resolutions : []
  const values = options
    .map((item) => Number(item?.value))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b)
  if (values.length === 0) return [Number(MESH3D.resolution) || 512]
  return values
}

/** 分辨率归一：只接受该模型登记的档位，非法值回落到缺省档。 */
export function normalizeMesh3dResolution(value, model) {
  const allowed = mesh3dResolutionOptionsOf(model)
  const number = Number(value)
  if (allowed.includes(number)) return number
  const fallback = Number(MESH3D.resolution) || allowed[0]
  return allowed.includes(fallback) ? fallback : allowed[0]
}

/**
 * 种子归一：空白 → `''`（提交时由 Host 掷），非负整数原样保留，其余回落到 `''`。
 *
 * 与 2D 的 `seed` 字段同一套语义：空串表示「随机」，填了就是固定种子。
 */
export function normalizeMesh3dSeed(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  const number = Number(text)
  if (!Number.isInteger(number) || number < 0) return ''
  return String(Math.min(MESH3D.seed.max, number))
}

/** 生成期的稳定性语义：模型是否直出 PBR，还是先出白模再决定要不要贴图。 */
export function mesh3dStageOf(model) {
  return model?.texture === true ? 'shape+paint' : 'shape'
}

/**
 * 补充视角槽位是否可用。
 *
 * `supportsViews` 是契约上的模型能力：为假时表单不显示两槽，`normalizeMesh3dViews`
 * 也会把残留条目丢掉，避免把「选了但会被远端拒」的参数留在表单里。
 */
export function mesh3dViewsSupportedOf(model) {
  return model?.supportsViews === true
}

/**
 * 归一补充视角槽：只保留契约里登记过的非主视图，最多 `maxViews - 1` 张。
 *
 * @param {unknown} value `[{ view: 'back', path, url, name }]`
 * @returns {Array<{ view: string, path: string, url: string, name: string }>}
 */
export function normalizeMesh3dViews(value) {
  const list = Array.isArray(value) ? value : []
  const allowed = (MESH3D.inputs?.views || []).filter((view) => view !== 'primary')
  const seen = new Set()
  const out = []
  for (const entry of list) {
    const view = typeof entry?.view === 'string' ? entry.view.trim() : ''
    const path = typeof entry?.path === 'string' ? entry.path.trim() : ''
    if (!allowed.includes(view) || !path || seen.has(view)) continue
    seen.add(view)
    out.push({
      view,
      path,
      url: typeof entry?.url === 'string' ? entry.url : '',
      name: typeof entry?.name === 'string' ? entry.name : '',
    })
    if (out.length >= (Number(MESH3D.inputs?.maxViews) || 3) - 1) break
  }
  return out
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
 * 从 PNG data URL 读回 Alpha 概况（去背预览用）。
 *
 * 去背后的图只存在于内存里，没有落盘路径；这里用一张临时 Image + canvas 取像素，
 * 环境没有 canvas（单测 / 服务端渲染）时返回 `null`，由调用方按「未知」处理。
 *
 * @param {string} dataUrl
 * @returns {Promise<{ width: number, height: number, transparent: boolean, visible: boolean,
 *   ok: boolean, coverage: number } | null>}
 */
export async function mesh3dAlphaSummaryOfDataUrl(dataUrl) {
  const source = typeof dataUrl === 'string' ? dataUrl : ''
  if (!source.startsWith('data:image/')) return null
  if (typeof document === 'undefined' || typeof Image !== 'function') return null
  const image = new Image()
  image.decoding = 'async'
  const loaded = await new Promise((resolve) => {
    image.onload = () => resolve(true)
    image.onerror = () => resolve(false)
    image.src = source
  })
  if (!loaded) return null
  const width = image.naturalWidth || image.width
  const height = image.naturalHeight || image.height
  if (!width || !height) return null
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return null
  context.drawImage(image, 0, 0, width, height)
  let data
  try {
    data = context.getImageData(0, 0, width, height).data
  } catch {
    return null
  }
  const state = mesh3dAlphaStateOf({ width, height, data })
  let visiblePixels = 0
  for (let index = 3; index < data.length; index += 4) {
    if (data[index] > 8) visiblePixels += 1
  }
  return { width, height, ...state, coverage: visiblePixels / (width * height) }
}

/**
 * 3D 表单的提交前门禁。
 *
 * 顺序与界面提示一致：没图 → 太小的图 → 模型未提供 → PBR 能力不足。
 * 自动去背开启时，非透明源图不在这里拦截（提交前会先跑本机抠图）。
 *
 * @returns {{ ok: boolean, reason: ''|'selectImage'|'tooSmall'|'alphaEmpty'|'alphaRequired'|'modelUnsupported'|'pbrUnsupported' }}
 */
export function mesh3dSubmitGate({
  pixels,
  previewSummary = null,
  hasSource = false,
  model,
  capabilities,
  autoCutout = true,
}) {
  if (!pixels && !previewSummary && !hasSource) return { ok: false, reason: 'selectImage' }
  const dims = previewSummary || pixels
  if (dims) {
    const longEdge = Math.max(Number(dims.width) || 0, Number(dims.height) || 0)
    if (longEdge < MESH3D.minInputEdge) return { ok: false, reason: 'tooSmall' }
  }
  const alpha = previewSummary
    ? {
        transparent: Boolean(previewSummary.transparent),
        visible: Boolean(previewSummary.visible),
        ok: Boolean(previewSummary.ok),
      }
    : mesh3dAlphaStateOf(pixels)
  if (previewSummary) {
    if (!alpha.visible) return { ok: false, reason: 'alphaEmpty' }
    if (!alpha.ok) return { ok: false, reason: 'alphaRequired' }
  } else if (pixels) {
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
