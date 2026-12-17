/**
 * 出图请求的参数钳制与提交期校验。
 *
 * 本模块负责：把 `imagen_generate` 的入参按 `shared/contract.js` 的 LIMITS 归一化
 * （尺寸对齐步长、步数/CFG/张数钳制、seed 取模、重绘强度对齐），以及图生图 `reference`
 * 字段的格式/边界预检（路径形状、base64、体积、PNG/JPEG 魔数）。
 *
 * 从 `lib/jobs.js` 拆出：原先与队列状态机混在一个文件里，这里只保留纯函数，
 * 不读盘、不发请求，便于离线断言。
 *
 * 阶段十五 Phase B 增加 `tool` 归一（generate / upscale / outpaint）与高清放大的
 * 专项预检：放大只接受一张源图（path 或 image 二选一）、不接受蒙版，宽高按
 * `UPSCALE.maxInputEdge` 护栏；扩图（outpaint）在 Host 侧就是带来源溯源的普通局部重绘。
 *
 * 阶段十五 Phase C1 增加 `references`（模型原生参考图列表）的入口校验：1~N 个
 * `outputs/` 内作品路径、与 `reference` 单图垫图互斥；读盘与体积/魔数校验在执行阶段
 * 由 `reference-loader.js` 完成。
 */

import { LIMITS, MESH3D, OUTPAINT, REQUEST_TOOLS, SPATIAL3DGS, UPSCALE, WORKSHOP } from '../../shared/contract.js'
import { normalizeLoraSpec } from '../../shared/game-styles.js'
import { clampInt, clampNumber } from '../../shared/validation.js'
import { parseImageHeader } from '../image-meta.js'
import { OUTPUT_DIR, isOutputDirName } from '../paths.js'

export { clampInt, clampNumber }

/** 尺寸钳制：先钳到合法区间，再对齐到 LIMITS 约定的步长（8 的倍数）。 */
export function normalizeDimension(value, fallback, limits = LIMITS.width) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  const { min, max, step } = limits
  const clamped = Math.min(max, Math.max(min, Math.round(number)))
  return Math.round(clamped / step) * step
}

// ---- 请求 tool -------------------------------------------------------------
//
// 阶段十五 Phase B 起一个 `POST /api/generate` 承载三类请求（契约 REQUEST_TOOLS）：
//  - generate：文生图 / 图生图 / 局部重绘（与旧客户端逐字一致）；
//  - upscale：高清放大，只发一张源图，远端走独立超分分支；
//  - outpaint：扩图，Host 侧展开成「带 sourcePath 的普通局部重绘」。
// 资产工坊（M4.2a/b）追加工坊的两类 GPU 后处理算子（remove-bg / pbr）：它们经
// `POST /api/workshop/op` 入同一个串行队列，tool 取值域与前三类共用 REQUEST_TOOLS。
// 缺省是 generate：没有 tool 字段的旧客户端行为不变。

/**
 * 归一请求的 `tool`：缺省 `generate`，只接受契约 `REQUEST_TOOLS` 内的取值。
 *
 * @param {unknown} value 请求里的 tool 字段
 * @returns {{ ok: true, tool: string } | { ok: false, code: 'invalid_request', message: string }}
 */
export function normalizeTool(value) {
  if (value === undefined || value === null || value === '') return { ok: true, tool: 'generate' }
  if (typeof value !== 'string') {
    return { ok: false, code: 'invalid_request', message: 'tool 必须是字符串' }
  }
  const tool = value.trim()
  if (tool === '') return { ok: true, tool: 'generate' }
  if (!REQUEST_TOOLS.includes(tool)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `tool 只支持 ${REQUEST_TOOLS.join(' / ')}，收到 ${tool}`,
    }
  }
  return { ok: true, tool }
}

// ---- 图生图（M3）/ 局部重绘（Inpaint）参考图 --------------------------------

/** 参考图格式的字节级白名单：Host 只做魔数预检，完整解码与缩小在远端（PIL）。 */
export const REFERENCE_MAGIC = {
  png: [0x89, 0x50, 0x4e, 0x47],
  jpeg: [0xff, 0xd8, 0xff],
}

/** 局部重绘蒙版只接受 PNG：有损格式会在重绘边界上造出灰边。 */
const MASK_MAGIC = REFERENCE_MAGIC.png

export function hasMagic(buffer, magic) {
  return magic.every((byte, index) => buffer[index] === byte)
}

/**
 * 重绘强度归一：按契约边界钳制、按 step 对齐，保留两位小数（避免浮点尾巴）。
 * 非法输入回退 `LIMITS.strength.default`。
 *
 * `ceiling` 是场景上限：带蒙版的局部重绘传 `LIMITS.strength.inpaintMax`（9 通道模型在
 * 全重绘时需要更高替换力度），普通垫图保持 `LIMITS.strength.max`。上限只允许在
 * `[max, inpaintMax]` 之间取值：调用方传错时不会把 img2img 的保守上限一并放宽。
 */
export function normalizeStrength(value, ceiling = LIMITS.strength.max) {
  const number = Number(value)
  const { min, max, step, default: fallback } = LIMITS.strength
  const hardMax = Math.max(max, Number(LIMITS.strength.inpaintMax) || max)
  const requested = Number(ceiling)
  const upper = Math.min(hardMax, Math.max(max, Number.isFinite(requested) ? requested : max))
  const raw = Number.isFinite(number) ? number : fallback
  const clamped = Math.min(upper, Math.max(min, raw))
  const aligned = min + Math.round((clamped - min) / step) * step
  return Math.round(Math.min(upper, Math.max(min, aligned)) * 100) / 100
}

// ---- SDXL ControlNet Union（结构控制）---------------------------------------

/**
 * 归一 ControlNet 的强度 / 结束进度：按契约边界钳制、按 step 对齐。
 *
 * 与 img2img 的 `strength` 是两套独立语义（前者是 ControlNet 条件权重，后者是重绘
 * 噪声比例），因此不复用 `normalizeStrength` 的 `[0.2, 0.9]` 边界。
 */
function normalizeControlNumber(value, spec, fallback) {
  const number = Number(value)
  const { min, max, step } = spec
  const raw = Number.isFinite(number) ? number : fallback
  const clamped = Math.min(max, Math.max(min, raw))
  const aligned = min + Math.round((clamped - min) / step) * step
  return Math.round(Math.min(max, Math.max(min, aligned)) * 100) / 100
}

/**
 * 归一化出图请求里的 `control`（SDXL Union ProMax 结构控制）。
 *
 * Phase 1 只接受 base64 图像（`image`，可带 data URL 前缀）；体积与 PNG/JPEG 魔数
 * 校验与参考图共用同一套口径，完整解码在远端做一次。`mode` 必须在契约白名单内，
 * `strength` / `end` 钳制到契约边界，`invert` 只接受布尔值（缺省 false）。
 *
 * 返回 `{ ok: true, value: null | { mode, imageB64, strength, end, invert } }`。
 *
 * @param {unknown} request 请求里的 control 字段
 */
export function normalizeControl(request) {
  if (request === undefined || request === null || request === '') return { ok: true, value: null }
  // 功能总闸关闭时，任何来源（UI / MCP / 直接 API）携带 control 都直接拒绝，
  // 与客户端隐藏入口保持同一口径，避免站在队列里才发现不支持。
  if (LIMITS.controlEnabled !== true) {
    return {
      ok: false,
      code: 'capability_missing',
      message: '结构控制（ControlNet）当前版本已暂时关闭',
    }
  }
  if (typeof request !== 'object' || Array.isArray(request)) {
    return { ok: false, code: 'invalid_request', message: 'control 必须是对象' }
  }
  const spec = LIMITS.control
  const mode = typeof request.mode === 'string' ? request.mode.trim() : ''
  if (!spec.modes.includes(mode)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `control.mode 只支持 ${spec.modes.join(' / ')}，收到 ${mode || '空'}`,
    }
  }
  const rawImage = typeof request.image === 'string' ? request.image.trim() : ''
  const rawImagePath = typeof request.imagePath === 'string' ? request.imagePath.trim() : ''
  let base64 = null
  let imagePath = null
  if (rawImage) {
    base64 = referenceBase64Of(rawImage)
    if (!base64) return { ok: false, code: 'invalid_request', message: 'control.image 不是合法的 base64 图片' }
    const buffer = Buffer.from(base64, 'base64')
    if (buffer.length === 0) return { ok: false, code: 'invalid_request', message: 'control.image 为空' }
    if (buffer.length > spec.maxBytes) {
      const limitMb = Math.round((spec.maxBytes / 1024 / 1024) * 10) / 10
      return { ok: false, code: 'invalid_request', message: `control.image 超过 ${limitMb} MB 上限` }
    }
    if (!hasMagic(buffer, REFERENCE_MAGIC.png) && !hasMagic(buffer, REFERENCE_MAGIC.jpeg)) {
      return { ok: false, code: 'invalid_request', message: 'control.image 只支持 PNG / JPEG' }
    }
    const header = parseImageHeader(buffer)
    if (!header) {
      return { ok: false, code: 'invalid_request', message: 'control.image 图片头损坏或不受支持' }
    }
    const minEdge = Number(spec.minEdge) || 0
    if (minEdge > 0 && (header.width < minEdge || header.height < minEdge)) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `control.image 尺寸过小（${header.width}×${header.height}），宽和高都至少需要 ${minEdge}px`,
      }
    }
  } else if (rawImagePath) {
    const pathResult = normalizeOutputImagePath(rawImagePath, 'control.imagePath')
    if (!pathResult.ok) return pathResult
    imagePath = pathResult.path
  } else {
    return { ok: false, code: 'invalid_request', message: 'control 需要 image（base64 控制图）或 imagePath' }
  }
  if (request.invert !== undefined && request.invert !== null && typeof request.invert !== 'boolean') {
    return { ok: false, code: 'invalid_request', message: 'control.invert 必须是布尔值' }
  }
  const poseId = typeof request.poseId === 'string' ? request.poseId.trim().slice(0, 120) : ''
  const poseName = typeof request.poseName === 'string' ? request.poseName.trim().slice(0, 160) : ''
  const poseAngle = typeof request.poseAngle === 'string' ? request.poseAngle.trim().slice(0, 40) : ''
  const poseGroupKey = typeof request.poseGroupKey === 'string' ? request.poseGroupKey.trim().slice(0, 160) : ''
  const adherence = ['loose', 'balanced', 'strict'].includes(request.adherence) ? request.adherence : ''
  return {
    ok: true,
    value: {
      mode,
      imageB64: base64,
      imagePath,
      strength: normalizeControlNumber(request.strength, spec.strength, spec.strength.default),
      end: normalizeControlNumber(request.end, spec.end, spec.end.default),
      invert: request.invert === true,
      ...(poseId ? { poseId } : {}),
      ...(poseName ? { poseName } : {}),
      ...(poseAngle ? { poseAngle } : {}),
      ...(poseGroupKey ? { poseGroupKey } : {}),
      ...(adherence ? { adherence } : {}),
    },
  }
}

/** 去掉可选的 data URL 前缀后返回 base64 文本；格式不对返回 null。 */
function referenceBase64Of(image) {
  if (typeof image !== 'string') return null
  const text = image.trim().replace(/^data:image\/(?:png|jpeg);base64,/i, '').replace(/\s+/g, '')
  if (!text || text.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null
  return text
}

/**
 * 归一蒙版 base64：只接受 PNG 容器，可带 `data:image/png;base64,` 前缀；格式不对返回 null。
 *
 * 与参考图不同，蒙版不接受 JPEG / WEBP 之类的有损容器：客户端导出的是黑白二值 PNG，
 * 有损压缩会让边界像素变成灰度、重绘区域被削弱或溢出。
 */
function maskBase64Of(mask) {
  if (typeof mask !== 'string') return null
  const trimmed = mask.trim().replace(/^data:image\/png;base64,/i, '')
  // 其它 data URL 前缀（jpeg/webp/…）直接判非法，而不是把前缀当正文一起丢掉。
  if (/^data:/i.test(trimmed)) return null
  const text = trimmed.replace(/\s+/g, '')
  if (!text || text.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null
  return text
}

/**
 * 归一「`outputs/` 内的作品路径」：参考图 path、上传来源的 sourcePath、高清放大源图共用同一口径。
 *
 * 只做词法校验（不读盘）：绝对路径、Windows 盘符、`..` / `.` 段与非 `outputs/` 前缀一律拒绝；
 * 文件是否存在与软链接逃逸留给执行阶段的 `resolveOutputPath` 兜底（路径来源的参考图允许先入队、
 * 执行时文件被删则任务以 invalid_path 失败，与既有的异步失败语义一致）。
 *
 * @param {string} raw 已确认是字符串的路径文本
 * @param {string} label 错误文案里的主体（参考图 / 来源图 / 源图）
 * @returns {{ ok: true, path: string } | { ok: false, code: 'invalid_path', message: string }}
 */
function normalizeOutputImagePath(raw, label = '参考图') {
  if (raw.includes('\0')) {
    return { ok: false, code: 'invalid_path', message: `${label}路径含有非法字符` }
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.startsWith('\\\\')) {
    return { ok: false, code: 'invalid_path', message: `${label}必须是工作区相对路径` }
  }
  const segments = raw.split(/[\\/]+/).filter((part) => part !== '')
  if (segments.length < 2 || segments.some((part) => part === '..' || part === '.')) {
    return { ok: false, code: 'invalid_path', message: `${label}路径不在 ${OUTPUT_DIR}/ 内` }
  }
  if (!isOutputDirName(segments[0])) {
    return { ok: false, code: 'invalid_path', message: `${label}只能引用 ${OUTPUT_DIR}/ 内的作品` }
  }
  return { ok: true, path: segments.join('/') }
}

// ---- 扩图内容框（Phase B 补修 C）----------------------------------------
//
// 扩图产物是「更大的画布 + 原图放在其中」：对比原图时要把原图按 `outpaintContent`
// （相对画布的归一化矩形）放回真实位置，否则拉帘会整幅铺满、位置与比例错位。
// 该字段只属于 Host/Client（契约 OUTPAINT.content），不下发远端；这里负责请求期校验、
// 落盘前归一，读取历史时再归一一次防 meta 被手改。

/** 内容框的归一化精度（契约 OUTPAINT.content.precision，默认 4 位小数）。 */
const OUTPAINT_CONTENT_PRECISION = (() => {
  const value = Number(OUTPAINT.content?.precision)
  if (!Number.isFinite(value) || value < 0) return 4
  return Math.min(6, Math.round(value))
})()

/** 内容框字段名（契约 OUTPAINT.content.fields，顺序固定为 x/y/width/height）。 */
const OUTPAINT_CONTENT_FIELDS = Array.isArray(OUTPAINT.content?.fields)
  ? OUTPAINT.content.fields
  : ['x', 'y', 'width', 'height']

/**
 * 与 1 比较时的浮点容差：客户端用除法算 `content.x / canvas.width`，
 * 合法内容框的 x+width 可能因浮点误差略大于 1，不应因此 400。
 */
const OUTPAINT_CONTENT_TOLERANCE = 1e-3

/** 按契约精度取整（先钳到 [0,1]，避免浮点尾巴落进公开视图）。 */
function roundToContentPrecision(value) {
  const factor = 10 ** OUTPAINT_CONTENT_PRECISION
  return Math.round(Math.min(1, Math.max(0, value)) * factor) / factor
}

/**
 * 归一化扩图内容框 `outpaintContent`（0~1、相对画布左上角，4 位小数）。
 *
 * 校验规则（FIXES-INTERFACES §C2）：四个字段都是有限数字、各自 0~1、`x+width ≤ 1`、
 * `y+height ≤ 1`、面积 > 0；与边界的浮点容差 1e-3。取整后若和超过 1（四舍五入导致），
 * 以左/上边为准把宽/高收回来，保证返回对象自身始终满足「不越出画布且面积 > 0」。
 *
 * @param {unknown} value reference.outpaintContent
 * @returns {{ ok: true, value: null | { x: number, y: number, width: number, height: number } }
 *   | { ok: false, code: 'invalid_request', message: string }} 缺失返回 null
 */
export function normalizeOutpaintContent(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: 'invalid_request', message: 'outpaintContent 必须是对象' }
  }

  const numbers = {}
  for (const field of OUTPAINT_CONTENT_FIELDS) {
    const raw = value[field]
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `outpaintContent.${field} 必须是有限数字`,
      }
    }
    if (raw < 0 - OUTPAINT_CONTENT_TOLERANCE || raw > 1 + OUTPAINT_CONTENT_TOLERANCE) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `outpaintContent.${field} 必须在 0~1 之间（收到 ${raw}）`,
      }
    }
    numbers[field] = raw
  }

  const { x, y, width, height } = numbers
  if (x + width > 1 + OUTPAINT_CONTENT_TOLERANCE) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'outpaintContent 的内容框超出画布：x + width 不能大于 1',
    }
  }
  if (y + height > 1 + OUTPAINT_CONTENT_TOLERANCE) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'outpaintContent 的内容框超出画布：y + height 不能大于 1',
    }
  }
  if (!(width * height > 0)) {
    return { ok: false, code: 'invalid_request', message: 'outpaintContent 的面积必须大于 0' }
  }

  const step = 10 ** -OUTPAINT_CONTENT_PRECISION
  const normalizedX = roundToContentPrecision(x)
  const normalizedY = roundToContentPrecision(y)
  // 极小但合法的宽高不能被精度取整抹成 0（否则归一后面积变 0）：至少保留一个精度步长。
  let normalizedWidth = Math.max(step, roundToContentPrecision(width))
  let normalizedHeight = Math.max(step, roundToContentPrecision(height))
  // 取整可能把 x+width 抬高一点点：以左/上边固定，把宽/高收回到剩下空间；
  // 极端情况下（起点被取整到 1）保留一个精度步长，保证返回对象仍有面积。
  if (normalizedX + normalizedWidth > 1) {
    const room = roundToContentPrecision(1 - normalizedX)
    normalizedWidth = room >= step ? room : step
  }
  if (normalizedY + normalizedHeight > 1) {
    const room = roundToContentPrecision(1 - normalizedY)
    normalizedHeight = room >= step ? room : step
  }
  const finalX = normalizedX + normalizedWidth > 1 ? roundToContentPrecision(1 - normalizedWidth) : normalizedX
  const finalY = normalizedY + normalizedHeight > 1 ? roundToContentPrecision(1 - normalizedHeight) : normalizedY
  return {
    ok: true,
    value: {
      x: finalX,
      y: finalY,
      width: normalizedWidth,
      height: normalizedHeight,
    },
  }
}

/**
 * 归一化出图请求里的 `reference`（图生图参考图 + 可选局部重绘蒙版）。
 *
 * 支持两种来源（二选一）：
 *  - `path`：`outputs/` 内的作品路径（工作区相对路径，与 `/api/file` 同一口径）；
 *  - `image`：前端上传/缩放后的 base64（可带 `data:image/png;base64,` 前缀）。
 * 参考图体积按 `LIMITS.reference.maxBytes` 校验、只接受 PNG/JPEG；重绘强度按契约钳制，
 * 带蒙版时上限放宽到 `LIMITS.strength.inpaintMax`、否则保持 `LIMITS.strength.max`。
 * 可选 `mask`（PNG base64，白 = 重绘区域、黑 = 保留区域）与参考图一起提交：
 * 体积按 `LIMITS.mask.maxBytes` 校验、只接受 PNG，**没有参考图时带蒙版直接拒绝**。
 * Host 只做字节级预检（base64 / 魔数 / 体积），完整解码与尺寸对齐在远端 Pillow 做一次。
 *
 * 扩图（阶段十五 Phase B）的参考图是前端合成的画布，`image` 来源可再带两个可选字段：
 *  - `sourcePath`（被扩的原始作品路径，规则与 `path` 完全一致），用于版本树溯源；
 *  - `outpaintContent`（原图在画布里的内容框，归一化 0~1），供「对比原图」拉帘对齐。
 * 返回值统一带 `sourcePath`（`path` 来源时就是它自己）与 `outpaintContent`（没有则 null），
 * 调用方不需要再按来源分支。`path` 来源携带 `outpaintContent` 直接拒绝：内容框只属于
 * 前端画布来源，路径来源没有画布坐标系。
 *
 * 返回 `{ ok: true, value: null | { path, imageB64, maskB64, strength, sourcePath, outpaintContent } }`，
 * 非法时给 host 错误码。
 *
 * @param {unknown} request 请求里的 reference 字段
 */
export function normalizeReference(request) {
  if (request === undefined || request === null || request === '') return { ok: true, value: null }
  if (typeof request !== 'object' || Array.isArray(request)) {
    return { ok: false, code: 'invalid_request', message: 'reference 必须是对象' }
  }

  const rawPath = typeof request.path === 'string' ? request.path.trim() : ''
  const rawImage = typeof request.image === 'string' ? request.image.trim() : ''
  // sourcePath 只在 image 来源下有独立语义（path 来源的 sourcePath 就是 path 自己）。
  const hasSourcePath =
    request.sourcePath !== undefined && request.sourcePath !== null && request.sourcePath !== ''
  // 扩图内容框同理：只有前端画布来源（image）有画布坐标系。
  const hasOutpaintContent =
    request.outpaintContent !== undefined && request.outpaintContent !== null && request.outpaintContent !== ''
  const hasMask = request.mask !== undefined && request.mask !== null && request.mask !== ''
  // 强度上限按场景选择：带蒙版走 inpaintMax，其余（含纯 img2img）保持契约 max。
  const strength = normalizeStrength(
    request.strength,
    hasMask ? LIMITS.strength.inpaintMax : LIMITS.strength.max,
  )
  if (rawPath && rawImage) {
    return { ok: false, code: 'invalid_request', message: 'reference 的 path 与 image 只能二选一' }
  }
  // 扩图内容框只属于前端画布来源（image）：path 来源没有画布坐标系，携带即拒绝，
  // 避免客户端把「对画布的描述」错挂到对不上号的路径来源上、产生错位的对比拉帘。
  if (rawPath && hasOutpaintContent) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'path 来源不支持 outpaintContent（扩图内容框只属于 image 画布来源）',
    }
  }
  // 蒙版是参考图的可选字段，脱离参考图没有意义：先给出这条专用文案，再走通用缺参分支。
  if (!rawPath && !rawImage && hasMask) {
    return {
      ok: false,
      code: 'invalid_request',
      message: '带蒙版时必须同时提供参考图（path 或 image）',
    }
  }
  if (!rawPath && !rawImage) {
    return { ok: false, code: 'invalid_request', message: 'reference 需要 path（作品路径）或 image（base64）' }
  }

  let maskB64 = null
  if (hasMask) {
    if (typeof request.mask !== 'string') {
      return { ok: false, code: 'invalid_request', message: '蒙版必须是 base64 字符串' }
    }
    maskB64 = maskBase64Of(request.mask)
    if (!maskB64) {
      return {
        ok: false,
        code: 'invalid_request',
        message: '蒙版不是合法的 base64 PNG（可带 data:image/png;base64, 前缀）',
      }
    }
    const maskBuffer = Buffer.from(maskB64, 'base64')
    if (maskBuffer.length === 0) {
      return { ok: false, code: 'invalid_request', message: '蒙版为空' }
    }
    if (maskBuffer.length > LIMITS.mask.maxBytes) {
      const limitMb = Math.round((LIMITS.mask.maxBytes / 1024 / 1024) * 10) / 10
      return { ok: false, code: 'invalid_request', message: `蒙版超过 ${limitMb} MB 上限` }
    }
    if (!hasMagic(maskBuffer, MASK_MAGIC)) {
      return { ok: false, code: 'invalid_request', message: '蒙版只支持 PNG' }
    }
  }

  if (rawPath) {
    const checked = normalizeOutputImagePath(rawPath, '参考图')
    if (!checked.ok) return checked
    // path 来源的 sourcePath 就是 path 本身：调用方（版本链落盘）不需要再区分来源。
    return {
      ok: true,
      value: {
        path: checked.path,
        imageB64: null,
        maskB64,
        strength,
        sourcePath: checked.path,
        outpaintContent: null,
      },
    }
  }

  const base64 = referenceBase64Of(rawImage)
  if (!base64) return { ok: false, code: 'invalid_request', message: '参考图不是合法的 base64 图片' }
  const buffer = Buffer.from(base64, 'base64')
  if (buffer.length === 0) return { ok: false, code: 'invalid_request', message: '参考图为空' }
  if (buffer.length > LIMITS.reference.maxBytes) {
    const limitMb = Math.round((LIMITS.reference.maxBytes / 1024 / 1024) * 10) / 10
    return { ok: false, code: 'invalid_request', message: `参考图超过 ${limitMb} MB 上限` }
  }
  if (!hasMagic(buffer, REFERENCE_MAGIC.png) && !hasMagic(buffer, REFERENCE_MAGIC.jpeg)) {
    return { ok: false, code: 'invalid_request', message: '参考图只支持 PNG / JPEG' }
  }

  // 上传来源的可选来源图路径（扩图用）：形状校验与 path 完全一致，非法直接拒绝。
  let sourcePath = null
  if (hasSourcePath) {
    if (typeof request.sourcePath !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'sourcePath 必须是工作区相对路径字符串' }
    }
    const checked = normalizeOutputImagePath(request.sourcePath.trim(), '来源图')
    if (!checked.ok) return checked
    sourcePath = checked.path
  }
  // 上传来源的可选扩图内容框（原图在画布里的位置）：归一化后随 params/meta/history 透传。
  const contentResult = normalizeOutpaintContent(request.outpaintContent)
  if (!contentResult.ok) return contentResult
  return {
    ok: true,
    value: {
      path: null,
      imageB64: base64,
      maskB64,
      strength,
      sourcePath,
      outpaintContent: contentResult.value,
    },
  }
}

// ---- 模型原生参考生图（supportsReference，阶段十五 Phase C1）----------------
//
// 与上面的 `reference`（单图垫图重绘 / 局部重绘）是两条互斥的请求形状：
//  - `reference`：一张图，走 AutoPipelineForImage2Image / Inpainting，吃 strength、出图尺寸跟随参考图；
//  - `references`：1~N 张工作区作品路径，走模型原生 `image=[PIL...]` 条件，宽高取请求值、没有 strength。
// Host 只校验「数量 + 路径形状」，读盘 / 体积 / 魔数校验在执行阶段（见 reference-loader.js），
// 避免入队前同步读盘。

/** 原生参考图的张数上限（契约唯一来源）。 */
const REFERENCE_IMAGES_LIMITS = LIMITS.referenceImages

/**
 * 归一化出图请求里的 `references`（模型原生参考生图的图片列表）。
 *
 * 每一项必须是 `outputs/` 内作品的工作区相对路径（与 `reference.path` 完全同一口径），
 * 1~`LIMITS.referenceImages.maxCount` 张；空数组视为缺省（不要求参考图时省略字段）。
 * 重复路径直接拒绝：同一张图作为多路参考没有额外信息，只浪费请求体带宽。
 *
 * @param {unknown} request 请求里的 references 字段
 * @returns {{ ok: true, value: null | string[] } | { ok: false, code: string, message: string }}
 */
export function normalizeReferences(request) {
  if (request === undefined || request === null || request === '') return { ok: true, value: null }
  if (!Array.isArray(request)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'references 必须是数组（每一项是 outputs/ 内的作品路径）',
    }
  }
  if (request.length === 0) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'references 不能为空数组（不需要参考图时请省略该字段）',
    }
  }
  const maxCount = Number(REFERENCE_IMAGES_LIMITS?.maxCount) || 0
  if (maxCount > 0 && request.length > maxCount) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `最多 ${maxCount} 张参考图（收到 ${request.length} 张）`,
    }
  }
  const paths = []
  const seen = new Set()
  for (const [index, raw] of request.entries()) {
    if (typeof raw !== 'string') {
      return {
        ok: false,
        code: 'invalid_request',
        message: `references[${index}] 必须是工作区相对路径字符串`,
      }
    }
    const checked = normalizeOutputImagePath(raw.trim(), `参考图 ${index + 1}`)
    if (!checked.ok) return checked
    if (seen.has(checked.path)) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `references 存在重复路径（${checked.path}）`,
      }
    }
    seen.add(checked.path)
    paths.push(checked.path)
  }
  return { ok: true, value: paths }
}

// ---- 高清放大（Phase B1）-----------------------------------------------

/** 提取一个正整数边长；缺失 / 非法返回 null（由远端在执行阶段按同一上限兜底）。 */
function positiveEdgeOf(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return null
  return Math.round(number)
}

/**
 * 高清放大的源图尺寸预检（纯函数）。
 *
 * 客户端从历史条目带来源图宽高；Host 只校验「长边 ≤ `UPSCALE.maxInputEdge`」，不做静默
 * 缩小（缩小再放大没有意义，超限应让用户先换画幅）。宽高缺失时不拦：远端解码源图后
 * 会按同一上限再校验一次。
 *
 * @returns {{ ok: true, width: number|null, height: number|null }
 *   | { ok: false, code: 'invalid_request', message: string }}
 */
export function normalizeUpscaleExtent(width, height) {
  const w = positiveEdgeOf(width)
  const h = positiveEdgeOf(height)
  const longEdge = Math.max(w ?? 0, h ?? 0)
  if (longEdge > UPSCALE.maxInputEdge) {
    return {
      ok: false,
      code: 'invalid_request',
      message:
        `源图长边 ${longEdge}px 超过高清放大上限 ${UPSCALE.maxInputEdge}px` +
        `（收到 ${w ?? '?'}×${h ?? '?'}），请先换到更小的画幅`,
    }
  }
  return { ok: true, width: w, height: h }
}

/**
 * 高清放大请求的专项校验（纯函数）。
 *
 * 与图生图 / 局部重绘的差异：只接受一张源图（path 或 image 二选一），**不接受蒙版**，
 * 不参与 strength / seed / steps 语义；宽高走 `normalizeUpscaleExtent`。
 * 返回的 reference 形状与 `normalizeReference` 一致（含统一后的 `sourcePath`），
 * 便于落盘时记录版本链。
 *
 * @param {{ reference?: unknown, width?: unknown, height?: unknown }} request 出图请求体
 * @returns {{ ok: true, reference: object, width: number|null, height: number|null }
 *   | { ok: false, code: string, message: string }}
 */
export function normalizeUpscaleRequest(request) {
  const rawReference = request?.reference
  if (rawReference && typeof rawReference === 'object' && !Array.isArray(rawReference)) {
    const hasMask = rawReference.mask !== undefined && rawReference.mask !== null && rawReference.mask !== ''
    if (hasMask) {
      return { ok: false, code: 'invalid_request', message: '高清放大只接受一张源图，不支持蒙版' }
    }
  }
  const referenceResult = normalizeReference(rawReference)
  if (!referenceResult.ok) return referenceResult
  const reference = referenceResult.value
  if (!reference) {
    return {
      ok: false,
      code: 'invalid_request',
      message: '高清放大需要源图：reference 的 path 或 image 二选一',
    }
  }
  const extent = normalizeUpscaleExtent(request?.width, request?.height)
  if (!extent.ok) return extent
  return { ok: true, reference, width: extent.width, height: extent.height }
}

// ---- 资产工坊 GPU 后处理算子（M4.2a / M4.2b）-----------------------------
//
// 工坊的两类 GPU 算子（`tool: 'remove-bg' | 'pbr'`）与高清放大同构：
//  - 只收一张源图（`reference.path` 或 `reference.image_b64` 二选一），没有 prompt / 预设 /
//    蒙版 / 强度语义，输出固定 1 个任务；
//  - 模型 id 白名单来自契约 `WORKSHOP.cutout.models` / `WORKSHOP.pbr.models`（缺省用各自的
//    `defaultModel`），远端 daemon 侧还有一份同值白名单兜底；
//  - 只有 pbr 有 `steps`，边界取自契约 `WORKSHOP.pbr.steps`；remove-bg 无视 steps；
//  - remove-bg 返回 1 个 `channel:'cutout'` 结果，pbr 返回 4 个固定顺序的 PBR 通道结果
//    （顺序由 `WORKSHOP.pbr.channels` 决定，落盘侧按 `result.channel` 命名 `<role>.png`）。
//
// 本函数只做词法 / 字节级预检（不读盘）：文件是否存在、真实尺寸与远端一致的长边校验由
// 执行阶段的 reference-loader 与远端 daemon 各做一次。

/** 工坊 GPU 算子支持的 tool 取值（与契约 WORKSHOP.cutout.op / WORKSHOP.pbr.op 对齐）。 */
export const WORKSHOP_TOOLS = Object.freeze([
  WORKSHOP.cutout.op,
  WORKSHOP.pbr.op,
  WORKSHOP.depth.op,
  WORKSHOP.relight.op,
])

/** 取某个工坊算子对应的契约目录（模型白名单 / 尺寸与字节边界）。 */
function workshopCatalogOf(tool) {
  if (tool === WORKSHOP.pbr.op) return WORKSHOP.pbr
  if (tool === WORKSHOP.depth.op) return WORKSHOP.depth
  if (tool === WORKSHOP.relight.op) return WORKSHOP.relight
  return WORKSHOP.cutout
}

/**
 * 归一工坊算子的模型 id：缺省取契约 `defaultModel`，显式值必须在白名单内。
 *
 * @returns {{ ok: true, model: object } | { ok: false, code: 'invalid_request', message: string }}
 */
function workshopModelOf(tool, requestedId) {
  const catalog = workshopCatalogOf(tool)
  const models = Array.isArray(catalog.models) ? catalog.models : []
  const missing = models.length === 0
  if (missing) {
    return { ok: false, code: 'invalid_request', message: `${tool} 的模型目录为空（契约 WORKSHOP 未登记）` }
  }
  if (requestedId === undefined || requestedId === null || requestedId === '') {
    const fallback = models.find((item) => item.id === catalog.defaultModel) ?? models[0]
    return { ok: true, model: fallback }
  }
  if (typeof requestedId !== 'string') {
    return { ok: false, code: 'invalid_request', message: `${tool} 的 model 必须是字符串` }
  }
  const id = requestedId.trim()
  const model = models.find((item) => item.id === id)
  if (!model) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `${tool} 的 model 只支持 ${models.map((item) => item.id).join(' / ')}，收到 ${id}`,
    }
  }
  return { ok: true, model }
}

/**
 * 归一工坊算子的源图：`reference.path`（outputs/ 内作品）或 `reference.image_b64` 二选一。
 *
 * 与 `normalizeUpscaleRequest` 的差异：这里允许 `image_b64` 字段名（远端载荷与 Host 内部
 * 都用它），同时兼容 `image` 别名；体积按工具自己的 `maxBytes` 校验（cutout / pbr 当前
 * 都是 8 MiB，但契约上是两条独立边界）；只认 PNG / JPEG 容器。
 *
 * @returns {{ ok: true, reference: { path: string|null, imageB64: string|null } }
 *   | { ok: false, code: string, message: string }}
 */
function normalizeWorkshopReference(tool, rawReference, requestPath) {
  const catalog = workshopCatalogOf(tool)
  // 兼容两种请求形状：工坊路由把源图放在 reference 里；也允许直接给顶层的 path。
  let raw = rawReference
  if (raw === undefined || raw === null || raw === '') {
    if (typeof requestPath === 'string' && requestPath.trim()) raw = { path: requestPath }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `${tool} 需要源图：reference 的 path（作品路径）或 image_b64 二选一`,
    }
  }
  const rawPath = typeof raw.path === 'string' ? raw.path.trim() : ''
  const rawImage = typeof raw.image_b64 === 'string'
    ? raw.image_b64.trim()
    : typeof raw.image === 'string'
      ? raw.image.trim()
      : ''
  if (rawPath && rawImage) {
    return { ok: false, code: 'invalid_request', message: '工坊源图的 path 与 image_b64 只能二选一' }
  }
  if (!rawPath && !rawImage) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `${tool} 需要源图：reference 的 path（作品路径）或 image_b64 二选一`,
    }
  }
  if (rawPath) {
    const checked = normalizeOutputImagePath(rawPath, '源图')
    if (!checked.ok) return checked
    return { ok: true, reference: { path: checked.path, imageB64: null } }
  }
  const base64 = referenceBase64Of(rawImage)
  if (!base64) {
    return { ok: false, code: 'invalid_request', message: '源图不是合法的 base64 图片' }
  }
  const buffer = Buffer.from(base64, 'base64')
  if (buffer.length === 0) {
    return { ok: false, code: 'invalid_request', message: '源图为空' }
  }
  const maxBytes = Number(catalog.maxBytes) || 0
  if (maxBytes > 0 && buffer.length > maxBytes) {
    const limitMb = Math.round((maxBytes / 1024 / 1024) * 10) / 10
    return { ok: false, code: 'invalid_request', message: `源图超过 ${limitMb} MB 上限` }
  }
  if (!hasMagic(buffer, REFERENCE_MAGIC.png) && !hasMagic(buffer, REFERENCE_MAGIC.jpeg)) {
    return { ok: false, code: 'invalid_request', message: '源图只支持 PNG / JPEG' }
  }
  return { ok: true, reference: { path: null, imageB64: base64 } }
}

/**
 * 归一工坊 GPU 后处理算子请求（`tool: 'remove-bg' | 'pbr'`）。
 *
 * @param {object} request 队列提交体；路由层会把 `{ op, path, model?, options? }` 映射成
 *   `{ tool, reference:{path}, model?, steps? }`（也兼容 `op` / `modelId` / `options.*` 别名，
 *   避免路由与队列各自维护一份字段名）
 * @returns {{ ok: true, tool: string, model: string, modelRepo: string, modelLabel: string,
 *   steps: number|null, width: number|null, height: number|null,
 *   reference: { path: string|null, imageB64: string|null } }
 *   | { ok: false, code: string, message: string }}
 */
export function normalizeWorkshopOp(request) {
  const body = request && typeof request === 'object' && !Array.isArray(request) ? request : {}
  const rawTool = body.tool ?? body.op
  if (typeof rawTool !== 'string' || !WORKSHOP_TOOLS.includes(rawTool.trim())) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `工坊算子 tool 只支持 ${WORKSHOP_TOOLS.join(' / ')}，收到 ${String(rawTool)}`,
    }
  }
  const tool = rawTool.trim()

  const modelResult = workshopModelOf(
    tool,
    body.workshopModel ?? body.model ?? body.modelId ?? body.options?.model,
  )
  if (!modelResult.ok) return modelResult
  const model = modelResult.model

  // pbr / relight 有采样步数：走各自契约的钳制语义（越界自动校正，与其它参数一致）。
  let steps = null
  if (tool === WORKSHOP.pbr.op) {
    const spec = WORKSHOP.pbr.steps
    steps = clampInt(
      body.workshopSteps ?? body.steps ?? body.options?.steps,
      spec.min,
      spec.max,
      spec.default,
    )
  } else if (tool === WORKSHOP.relight.op) {
    const spec = WORKSHOP.relight.steps
    steps = clampInt(
      body.workshopSteps ?? body.steps ?? body.options?.steps,
      spec.min,
      spec.max,
      spec.default,
    )
  }

  const referenceResult = normalizeWorkshopReference(tool, body.reference, body.path)
  if (!referenceResult.ok) return referenceResult

  let options = null
  if (tool === WORKSHOP.relight.op) {
    const rawOptions = body.options && typeof body.options === 'object' && !Array.isArray(body.options)
      ? body.options
      : {}
    const prompt = typeof rawOptions.prompt === 'string' ? rawOptions.prompt.trim() : ''
    if (prompt.length > WORKSHOP.relight.maxPromptChars) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `relight.prompt 最多 ${WORKSHOP.relight.maxPromptChars} 个字符`,
      }
    }
    const cfg = clampNumber(
      rawOptions.cfg ?? body.cfg,
      WORKSHOP.relight.cfg.min,
      WORKSHOP.relight.cfg.max,
      WORKSHOP.relight.cfg.default,
    )
    const rawSeed = rawOptions.seed ?? body.seed
    const seed = Number.isFinite(Number(rawSeed))
      ? Math.max(0, Math.min(LIMITS.seed.max, Math.round(Number(rawSeed))))
      : null
    const preset = typeof rawOptions.preset === 'string' ? rawOptions.preset.trim().slice(0, 80) : ''
    const lightX = Number.isFinite(Number(rawOptions.lightX))
      ? Math.max(0, Math.min(1, Number(rawOptions.lightX)))
      : 0.42
    const lightY = Number.isFinite(Number(rawOptions.lightY))
      ? Math.max(0, Math.min(1, Number(rawOptions.lightY)))
      : 0.3
    const lightZ = Number.isFinite(Number(rawOptions.lightZ))
      ? Math.max(0.08, Math.min(1.2, Number(rawOptions.lightZ)))
      : 0.42
    const lightColor = typeof rawOptions.lightColor === 'string' && /^#[0-9a-f]{6}$/i.test(rawOptions.lightColor)
      ? rawOptions.lightColor
      : '#FFF4E0'
    options = { prompt, cfg, seed, preset, lightX, lightY, lightZ, lightColor }
  }

  return {
    ok: true,
    tool,
    model: model.id,
    modelRepo: model.repo,
    modelLabel: model.label ?? model.id,
    steps,
    options,
    // 源图宽高只用于展示 / meta 兜底：真正尺寸以远端解码图片头后的结果为准。
    width: positiveEdgeOf(body.width),
    height: positiveEdgeOf(body.height),
    reference: referenceResult.reference,
  }
}

/**
 * 归一化出图请求里的游戏 LoRA 风格锁定配置（缺省或 none 返回 null）。
 *
 * @param {unknown} raw 请求里的 lora 字段
 * @returns {{ ok: true, value: null | { id: string, repo: string, weight: string, scale: number, trigger: string } }
 *   | { ok: false, code: 'invalid_request', message: string }}
 */
export function normalizeLoraRequest(raw) {
  const result = normalizeLoraSpec(raw)
  if (!result.ok) {
    return { ok: false, code: 'invalid_request', message: result.message }
  }
  return { ok: true, value: result.value }
}

// ---- 图生 3D（M4.4a）------------------------------------------------------
//
// 与高清放大同构：只收一张源图（`reference.path` 或 `reference.image_b64`），没有 prompt /
// 预设 / 蒙版 / 通道语义，一次任务只出一个 `.glb`。
//  - 模型白名单来自契约 `MESH3D.models`（缺省 `MESH3D.defaultModel`）；
//  - `targetFaces` 按契约钳制，`texture` 必须是布尔值且当前模型不支持（白模）；
//  - 源图必须是**带透明通道的 PNG**：远端会再校验一次，这里对 base64 载荷做同样的
//    字节级预检（路径载荷只校验形状，真实字节在执行阶段读盘后才看得到）。

/** 归一 3D 模型 id：缺省取契约 defaultModel，显式值必须在白名单内。 */
function mesh3dModelOf(requestedId) {
  const models = Array.isArray(MESH3D.models) ? MESH3D.models : []
  if (models.length === 0) {
    return { ok: false, code: 'invalid_request', message: '图生 3D 的模型目录为空（契约 MESH3D 未登记）' }
  }
  if (requestedId === undefined || requestedId === null || requestedId === '') {
    const fallback = models.find((item) => item.id === MESH3D.defaultModel) ?? models[0]
    return { ok: true, model: fallback }
  }
  if (typeof requestedId !== 'string') {
    return { ok: false, code: 'invalid_request', message: 'mesh3d 的 model 必须是字符串' }
  }
  const id = requestedId.trim()
  const model = models.find((item) => item.id === id)
  if (!model) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `mesh3d 的 model 只支持 ${models.map((item) => item.id).join(' / ')}，收到 ${id}`,
    }
  }
  return { ok: true, model }
}

/**
 * 解析 PNG 头部信息（宽高 + 是否带透明通道）。
 *
 * colorType：0 灰度 / 2 真彩 / 3 调色板 / 4 灰度+Alpha / 6 真彩+Alpha。
 * 调色板（3）与真彩/灰度（2/0）的透明性也可由 tRNS 块表达，因此顺着块结构扫描；
 * 头部不完整或非 PNG 时返回 null。
 *
 * @param {Buffer} buffer
 * @returns {{ width: number, height: number, hasAlpha: boolean } | null}
 */
function pngHeaderInfo(buffer) {
  if (!hasMagic(buffer, REFERENCE_MAGIC.png)) return null
  // 8 字节签名 + 4 字节长度 + 4 字节类型 + 13 字节 IHDR 数据（到偏移 29，含 CRC 共 33）。
  if (buffer.length < 33) return null
  if (buffer.toString('latin1', 12, 16) !== 'IHDR') return null
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (!width || !height) return null
  const colorType = buffer[25]
  if (colorType === 4 || colorType === 6) return { width, height, hasAlpha: true }
  let hasAlpha = false
  if (colorType === 3 || colorType === 2 || colorType === 0) {
    let offset = 8
    while (offset + 8 <= buffer.length) {
      const length = buffer.readUInt32BE(offset)
      const type = buffer.toString('latin1', offset + 4, offset + 8)
      if (type === 'tRNS') {
        hasAlpha = true
        break
      }
      if (type === 'IDAT' || type === 'IEND') break
      offset += 12 + length
    }
  }
  return { width, height, hasAlpha }
}

/**
 * 校验图生 3D（`tool=mesh3d`）源图字节：体积上限 + PNG 魔数 + Alpha 通道 + 长边上下限。
 *
 * 提交期（base64）与执行期（从 `outputs/` 读盘）共用这一份规则，避免无效大图穿过隧道才被远端拒绝。
 *
 * @param {Buffer} buffer 源图字节
 * @param {{ maxBytes?: number }} [options]
 * @returns {{ ok: true, width: number, height: number } | { ok: false, code: 'invalid_request', message: string }}
 */
export function validateMesh3dPngBuffer(buffer, { maxBytes = Number(MESH3D.maxBytes) || 0 } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, code: 'invalid_request', message: '源图为空' }
  }
  if (maxBytes > 0 && buffer.length > maxBytes) {
    const limitMb = Math.round((maxBytes / 1024 / 1024) * 10) / 10
    return { ok: false, code: 'invalid_request', message: `源图超过 ${limitMb} MB 上限` }
  }
  if (!hasMagic(buffer, REFERENCE_MAGIC.png)) {
    return { ok: false, code: 'invalid_request', message: '图生 3D 的源图只支持 PNG（需要透明通道）' }
  }
  const info = pngHeaderInfo(buffer)
  if (!info) {
    return { ok: false, code: 'invalid_request', message: '图生 3D 的源图 PNG 头部不完整或尺寸非法' }
  }
  if (!info.hasAlpha) {
    return {
      ok: false,
      code: 'invalid_request',
      message: '图生 3D 的源图必须是带透明通道的 PNG（RGBA）：请先在工坊「抹除背景」或本机去背后再提交',
    }
  }
  const longEdge = Math.max(info.width, info.height)
  const minEdge = Number(MESH3D.minInputEdge) || 0
  const maxEdge = Number(MESH3D.maxInputEdge) || 0
  if (minEdge > 0 && longEdge < minEdge) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `源图长边 ${longEdge}px 小于 mesh3d 的最小输入要求 ${minEdge}px`,
    }
  }
  if (maxEdge > 0 && longEdge > maxEdge) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `源图长边 ${longEdge}px 超过 mesh3d 的输入上限 ${maxEdge}px，请先缩小源图再重试`,
    }
  }
  return { ok: true, width: info.width, height: info.height }
}

/**
 * 归一图生 3D 请求（`POST /api/generate` 的 `tool: 'mesh3d'`）。
 *
 * @param {object} request 队列提交体
 * @returns {{ ok: true, tool: string, model: string, modelRepo: string, modelLabel: string,
 *   targetFaces: number, texture: boolean, seed: number, resolution: number,
 *   reference: { path: string|null, imageB64: string|null } }
 *   | { ok: false, code: string, message: string }}
 */
export function normalizeMesh3dRequest(request) {
  const body = request && typeof request === 'object' && !Array.isArray(request) ? request : {}
  const block = body.mesh3d && typeof body.mesh3d === 'object' && !Array.isArray(body.mesh3d)
    ? body.mesh3d
    : {}
  const topModel = body.model
  const nestedModel = block.model
  if (topModel !== undefined && topModel !== null && nestedModel !== undefined && nestedModel !== null) {
    if (String(topModel).trim() !== String(nestedModel).trim()) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `model（${topModel}）与 mesh3d.model（${nestedModel}）不一致`,
      }
    }
  }
  const modelResult = mesh3dModelOf(
    nestedModel ?? topModel ?? body.modelId ?? body.workshopModel,
  )
  if (!modelResult.ok) return modelResult
  const model = modelResult.model

  const rawTexture = block.texture ?? body.texture
  let texture = false
  if (rawTexture !== undefined && rawTexture !== null) {
    if (typeof rawTexture !== 'boolean') {
      return { ok: false, code: 'invalid_request', message: 'mesh3d.texture 必须是布尔值' }
    }
    texture = rawTexture
  }
  if (texture && model.texture !== true) {
    return {
      ok: false,
      code: 'invalid_request',
      message:
        `「${model.label ?? model.id}」只输出几何白模（texture=false）：` +
        '带贴图的 PBR 需要 24GB 容器里的 Hunyuan3D-2.1 / TRELLIS.2（见 M4.4b）',
    }
  }
  const targetFaces = clampInt(
    block.targetFaces ?? body.targetFaces,
    MESH3D.targetFaces.min,
    MESH3D.targetFaces.max,
    MESH3D.targetFaces.default,
  )
  // 种子：缺省由调用方（submit）掷；这里只做边界钳制，非整数直接拒绝而不是静默回退，
  // 否则「带回参数」会得到另一张网格而用户无从察觉。
  const rawSeed = block.seed ?? body.seed
  let seed = null
  if (rawSeed !== undefined && rawSeed !== null && rawSeed !== '') {
    const number = Number(rawSeed)
    if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0) {
      return { ok: false, code: 'invalid_request', message: 'mesh3d.seed 必须是非负整数' }
    }
    seed = Math.min(MESH3D.seed.max, number)
  }
  const resolution = normalizeMesh3dResolution(block.resolution ?? body.resolution, model)
  if (resolution === null) {
    const allowed = (model.resolutions || []).map((item) => item.value).join(' / ')
    return {
      ok: false,
      code: 'invalid_request',
      message: `「${model.label ?? model.id}」只支持 ${allowed} 分辨率`,
    }
  }

  // 源图：与工坊算子同一套形状（reference.path 或 reference.image_b64 二选一）。
  const rawReference = body.reference
  let raw = rawReference
  if (raw === undefined || raw === null || raw === '') {
    if (typeof body.path === 'string' && body.path.trim()) raw = { path: body.path }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'mesh3d 需要源图：reference 的 path（作品路径）或 image_b64 二选一',
    }
  }
  if (raw.mask_b64 !== undefined && raw.mask_b64 !== null) {
    return { ok: false, code: 'invalid_request', message: 'mesh3d 不支持蒙版（reference.mask_b64 必须省略）' }
  }
  const rawPath = typeof raw.path === 'string' ? raw.path.trim() : ''
  const rawImage = typeof raw.image_b64 === 'string'
    ? raw.image_b64.trim()
    : typeof raw.image === 'string'
      ? raw.image.trim()
      : ''
  if (rawPath && rawImage) {
    return { ok: false, code: 'invalid_request', message: 'mesh3d 源图的 path 与 image_b64 只能二选一' }
  }
  if (!rawPath && !rawImage) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'mesh3d 需要源图：reference 的 path（作品路径）或 image_b64 二选一',
    }
  }
  let reference
  if (rawPath) {
    const checked = normalizeOutputImagePath(rawPath, '源图')
    if (!checked.ok) return checked
    reference = { path: checked.path, imageB64: null }
  } else {
    const base64 = referenceBase64Of(rawImage)
    if (!base64) return { ok: false, code: 'invalid_request', message: '源图不是合法的 base64 图片' }
    const buffer = Buffer.from(base64, 'base64')
    const checked = validateMesh3dPngBuffer(buffer)
    if (!checked.ok) return checked
    let sourcePath = null
    if (raw.sourcePath) {
      const source = normalizeOutputImagePath(raw.sourcePath, '来源图')
      if (!source.ok) return source
      sourcePath = source.path
    }
    reference = { path: null, imageB64: base64, sourcePath }
  }

  // 多视图扩展位（Phase 2）：当前模型只消费主视图，但补视图必须在这里被校验并带回，
  // 否则「主视图 + 可选补充视角」的契约只是个没人读的字段。
  const rawViews = Array.isArray(block.views) ? block.views : Array.isArray(body.views) ? body.views : []
  if (rawViews.length > 0) {
    if (rawViews.length > MESH3D.inputs.maxViews - 1) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `补充视角最多 ${MESH3D.inputs.maxViews - 1} 张`,
      }
    }
    if (model.supportsViews !== true) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `「${model.label ?? model.id}」暂不支持补充视角；当前只消费主视图`,
      }
    }
  }
  const views = rawViews.map((entry) => {
    const view = typeof entry?.view === 'string' && MESH3D.inputs.views.includes(entry.view) && entry.view !== 'primary'
      ? entry.view
      : ''
    const base64 = referenceBase64Of(typeof entry?.image_b64 === 'string' ? entry.image_b64 : '')
    if (!view || !base64) return null
    const checked = validateMesh3dPngBuffer(Buffer.from(base64, 'base64'))
    return checked.ok ? { view, imageB64: base64 } : null
  })
  if (views.length !== rawViews.length || views.some((item) => item === null)) {
    return { ok: false, code: 'invalid_request', message: '补充视角必须是 view（back / side）+ 带 Alpha 的 PNG' }
  }

  return {
    ok: true,
    tool: MESH3D.op,
    model: model.id,
    modelRepo: model.repo,
    modelLabel: model.label ?? model.id,
    targetFaces,
    texture,
    seed,
    resolution,
    reference,
    views,
  }
}

/**
 * 归一分辨率档位：只接受该模型契约里登记的档位，非法值直接拒绝。
 *
 * 不做钳制：512 与 1024 是两套不同权重与显存需求，把 2048 静默压成 1024
 * 会让用户以为「选了更高档」，实际跑的是另一套。
 */
export function normalizeMesh3dResolution(raw, model) {
  const options = Array.isArray(model?.resolutions) ? model.resolutions : []
  const allowed = options
    .map((item) => Number(item?.value))
    .filter((value) => Number.isFinite(value))
  const fallback = Number(MESH3D.resolution) || 512
  if (!allowed.length) return fallback
  if (raw === undefined || raw === null || raw === '') {
    return allowed.includes(fallback) ? fallback : Math.min(...allowed)
  }
  const value = Number(raw)
  return Number.isFinite(value) && Number.isInteger(value) && allowed.includes(value) ? value : null
}

/**
 * 归一「已有网格贴 PBR」请求（`tool: 'mesh3d-paint'`）。
 *
 * 与 `normalizeMesh3dRequest` 共用模型 / 种子 / 面数口径，差别只在源图与网格：
 * 网格以 base64 GLB 上传（不读 outputs/），源图仍走同一套 PNG + Alpha 校验。
 *
 * @param {object} request 队列提交体
 * @returns {{ ok: true, tool: string, model: string, modelRepo: string,
 *   targetFaces: number, seed: number, meshB64: string,
 *   reference: { path: string|null, imageB64: string } }
 *   | { ok: false, code: string, message: string }}
 */
export function normalizeMesh3dPaintRequest(request) {
  const body = request && typeof request === 'object' && !Array.isArray(request) ? request : {}
  const block = body.mesh3d && typeof body.mesh3d === 'object' && !Array.isArray(body.mesh3d)
    ? body.mesh3d
    : {}
  const modelResult = mesh3dModelOf(block.model ?? body.model ?? MESH3D.paint.model)
  if (!modelResult.ok) return modelResult
  const model = modelResult.model
  if (model.texture !== true) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `「${model.label ?? model.id}」不输出贴图；贴图烘焙请使用 ${MESH3D.paint.model}`,
    }
  }
  const targetFaces = clampInt(
    block.targetFaces ?? body.targetFaces,
    MESH3D.targetFaces.min,
    MESH3D.targetFaces.max,
    MESH3D.targetFaces.default,
  )
  const rawSeed = block.seed ?? body.seed
  let seed = null
  if (rawSeed !== undefined && rawSeed !== null && rawSeed !== '') {
    const number = Number(rawSeed)
    if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0) {
      return { ok: false, code: 'invalid_request', message: 'mesh3d.seed 必须是非负整数' }
    }
    seed = Math.min(MESH3D.seed.max, number)
  }
  const rawMesh = typeof block.mesh_b64 === 'string'
    ? block.mesh_b64.trim()
    : typeof body.mesh_b64 === 'string'
      ? body.mesh_b64.trim()
      : ''
  if (!rawMesh) {
    return { ok: false, code: 'invalid_request', message: '贴图烘焙需要 mesh3d.mesh_b64（已有 .glb 网格）' }
  }
  const meshBuffer = Buffer.from(rawMesh.replace(/^data:model\/gltf-binary;base64,/i, ''), 'base64')
  if (meshBuffer.length < 20 || meshBuffer.readUInt32LE(0) !== 0x46546c67) {
    return { ok: false, code: 'invalid_request', message: 'mesh3d.mesh_b64 不是合法的 GLB 容器' }
  }
  if (meshBuffer.length > MESH3D.paint.maxMeshBytes) {
    const limitMb = Math.round((MESH3D.paint.maxMeshBytes / 1024 / 1024) * 10) / 10
    return { ok: false, code: 'invalid_request', message: `网格超过 ${limitMb} MB 上限` }
  }
  const rawReference = body.reference
  if (!rawReference || typeof rawReference !== 'object' || Array.isArray(rawReference)) {
    return { ok: false, code: 'invalid_request', message: '贴图烘焙需要源图（reference.image_b64 或 path）' }
  }
  const rawPath = typeof rawReference.path === 'string' ? rawReference.path.trim() : ''
  const rawImage = typeof rawReference.image_b64 === 'string'
    ? rawReference.image_b64.trim()
    : typeof rawReference.image === 'string'
      ? rawReference.image.trim()
      : ''
  let reference
  if (rawPath && rawImage) {
    return { ok: false, code: 'invalid_request', message: '源图的 path 与 image_b64 只能二选一' }
  }
  if (rawImage) {
    const base64 = referenceBase64Of(rawImage)
    if (!base64) return { ok: false, code: 'invalid_request', message: '源图不是合法的 base64 图片' }
    const checked = validateMesh3dPngBuffer(Buffer.from(base64, 'base64'))
    if (!checked.ok) return checked
    reference = { path: null, imageB64: base64 }
  } else if (rawPath) {
    const checked = normalizeOutputImagePath(rawPath, '源图')
    if (!checked.ok) return checked
    reference = { path: checked.path, imageB64: null }
  } else {
    return { ok: false, code: 'invalid_request', message: '贴图烘焙需要源图（reference.image_b64 或 path）' }
  }
  return {
    ok: true,
    tool: MESH3D.paint.op,
    model: model.id,
    modelRepo: model.repo,
    targetFaces,
    seed,
    meshB64: rawMesh,
    reference,
  }
}

/**
 * 校验单图 3DGS（`tool=spatial3dgs`）源图字节：体积上限 + PNG/JPEG 魔数与头部 + 长边上下限。
 *
 * 与图生 3D 不同，3DGS 不要求源图带透明通道（场景图可以直接送入）。
 */
export function validateSpatial3dgsImageBuffer(
  buffer,
  { maxBytes = Number(SPATIAL3DGS.maxBytes) || 0 } = {},
) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, code: 'invalid_request', message: '源图为空' }
  }
  if (maxBytes > 0 && buffer.length > maxBytes) {
    const limitMb = Math.round((maxBytes / 1024 / 1024) * 10) / 10
    return { ok: false, code: 'invalid_request', message: `源图超过 ${limitMb} MB 上限` }
  }
  if (!hasMagic(buffer, REFERENCE_MAGIC.png) && !hasMagic(buffer, REFERENCE_MAGIC.jpeg)) {
    return { ok: false, code: 'invalid_request', message: '3DGS 源图只支持 PNG / JPEG' }
  }
  const info = parseImageHeader(buffer)
  if (!info || !info.width || !info.height) {
    return { ok: false, code: 'invalid_request', message: '3DGS 源图文件头不完整或尺寸非法' }
  }
  const longEdge = Math.max(info.width, info.height)
  const minEdge = Number(SPATIAL3DGS.minInputEdge) || 0
  const maxEdge = Number(SPATIAL3DGS.maxInputEdge) || 0
  if (minEdge > 0 && longEdge < minEdge) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `源图长边 ${longEdge}px 小于 3DGS 的最小输入要求 ${minEdge}px`,
    }
  }
  if (maxEdge > 0 && longEdge > maxEdge) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `源图长边 ${longEdge}px 超过 3DGS 的输入上限 ${maxEdge}px，请先缩小源图再重试`,
    }
  }
  return { ok: true, width: info.width, height: info.height }
}

/**
 * 归一单图 3DGS 视差生成请求（`POST /api/generate` 的 `tool: 'spatial3dgs'`）。
 */
export function normalizeSpatial3dgsRequest(request) {
  const body = request && typeof request === 'object' && !Array.isArray(request) ? request : {}
  const block = body.spatial3dgs && typeof body.spatial3dgs === 'object' && !Array.isArray(body.spatial3dgs)
    ? body.spatial3dgs
    : {}
  const topModel = body.model
  const nestedModel = block.model
  if (topModel !== undefined && topModel !== null && nestedModel !== undefined && nestedModel !== null) {
    if (String(topModel).trim() !== String(nestedModel).trim()) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `model（${topModel}）与 spatial3dgs.model（${nestedModel}）不一致`,
      }
    }
  }
  const requestedModel = String(
    nestedModel ?? topModel ?? body.modelId ?? body.workshopModel ?? SPATIAL3DGS.defaultModel,
  ).trim() || SPATIAL3DGS.defaultModel
  const model = SPATIAL3DGS.models.find((item) => item.id === requestedModel)
  if (!model) {
    const allowed = SPATIAL3DGS.models.map((item) => item.id).join(' / ')
    return {
      ok: false,
      code: 'invalid_request',
      message: `3DGS 不支持模型 ${requestedModel}（支持 ${allowed}）`,
    }
  }
  const rawFormat = block.format ?? body.format ?? SPATIAL3DGS.defaultFormat
  const format = typeof rawFormat === 'string' ? rawFormat.trim().toLowerCase() : ''
  if (!SPATIAL3DGS.formats.includes(format)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `3DGS 不支持输出格式 ${rawFormat}（支持 ${SPATIAL3DGS.formats.join(' / ')}）`,
    }
  }
  const rawPrecision = block.precision ?? body.precision ?? SPATIAL3DGS.defaultPrecision
  const precision = typeof rawPrecision === 'string' ? rawPrecision.trim().toLowerCase() : ''
  if (!SPATIAL3DGS.precisions.includes(precision)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `3DGS 不支持推理精度 ${rawPrecision}（支持 ${SPATIAL3DGS.precisions.join(' / ')}）`,
    }
  }
  const rawExecution = body.execution ?? block.execution
  let execution = 'auto'
  if (rawExecution !== undefined && rawExecution !== null && rawExecution !== '') {
    const mode = String(rawExecution).trim().toLowerCase()
    if (!['auto', 'local', 'cloud'].includes(mode)) {
      return {
        ok: false,
        code: 'invalid_request',
        message: 'spatial3dgs.execution 只支持 auto / local / cloud',
      }
    }
    execution = mode
  }

  let raw = body.reference
  if (raw === undefined || raw === null || raw === '') {
    if (typeof body.path === 'string' && body.path.trim()) raw = { path: body.path }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'spatial3dgs 需要源图：reference 的 path（作品路径）或 image_b64 二选一',
    }
  }
  if (raw.mask_b64 !== undefined && raw.mask_b64 !== null) {
    return { ok: false, code: 'invalid_request', message: 'spatial3dgs 不支持蒙版（reference.mask_b64 必须省略）' }
  }
  const rawPath = typeof raw.path === 'string' ? raw.path.trim() : ''
  const rawImage = typeof raw.image_b64 === 'string'
    ? raw.image_b64.trim()
    : typeof raw.image === 'string'
      ? raw.image.trim()
      : ''
  if (rawPath && rawImage) {
    return { ok: false, code: 'invalid_request', message: 'spatial3dgs 源图的 path 与 image_b64 只能二选一' }
  }
  if (!rawPath && !rawImage) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'spatial3dgs 需要源图：reference 的 path（作品路径）或 image_b64 二选一',
    }
  }
  let reference
  if (rawPath) {
    const checked = normalizeOutputImagePath(rawPath, '源图')
    if (!checked.ok) return checked
    reference = { path: checked.path, imageB64: null }
  } else {
    const base64 = referenceBase64Of(rawImage)
    if (!base64) return { ok: false, code: 'invalid_request', message: '源图不是合法的 base64 图片' }
    const checked = validateSpatial3dgsImageBuffer(Buffer.from(base64, 'base64'))
    if (!checked.ok) return checked
    let sourcePath = null
    if (raw.sourcePath) {
      const source = normalizeOutputImagePath(raw.sourcePath, '来源图')
      if (!source.ok) return source
      sourcePath = source.path
    }
    reference = { path: null, imageB64: base64, sourcePath }
  }

  return {
    ok: true,
    tool: SPATIAL3DGS.op,
    model: model.id,
    modelRepo: model.repo,
    format,
    precision,
    execution,
    reference,
  }
}
