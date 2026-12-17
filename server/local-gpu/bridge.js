/**
 * 本机 GPU 的 daemon v2 协议桥。
 *
 * `sd-server` 原生是 `/sdcpp/v1/*` 异步任务 API，而 Host 的 JobQueue 只会说
 * `/health`、`/generate`、`/job`、`/cancel`、`/logs`、`/shutdown`。本文件把这层翻译收在一处，
 * 从而让本机 GPU 复用既有会话状态机、队列、取消、落盘与错误文案，不再造第二条任务链路。
 *
 * 支持文生图、图生图（`init_image` + `strength`）、局部重绘（再加 `mask_image`）
 * 与 FLUX.2 / Qwen 的模型原生参考图（`ref_images`）；绿画布扩图 / 超分仍明确拒绝，避免
 * 「界面上能用、实际悄悄降级」。
 *
 * @module server/local-gpu/bridge
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { copyFile, link, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { LIMITS, PROTOCOL_VERSION, TIMEOUTS } from '../../shared/contract.js'
import { generationSizePolicyOf, normalizeGenerationSize } from '../../shared/generation-size.js'
import { DEFAULT_PRESET, PRESETS } from '../../shared/models.js'
import { localGpuAssetOf } from '../../shared/local-gpu-assets.js'
import { generationPreviewOf } from '../../shared/generation-preview.js'
import { resolveLocalGpuModel } from './config.js'
import { imageSizeOf, normalizeMaskImage, resizePngPreview } from './mask.js'
import { LOCAL_GPU_HIGH_RESOLUTION_PIXELS, localGpuClipOnCpuConfigured } from './runtime.js'
import { createLogger } from '../log.js'
import { presetById } from '../presets.js'
import { resolveHostRuntimePlan } from '../runtime-plans.js'
import { isPlainObject } from '../utils/object.js'
import { verifyLocalRuntimePlan } from './plan.js'

const defaultLog = createLogger({ scope: 'local-gpu' })
// 与远端 Worker 的生成请求体上限同口径：垫图 8 MB + 蒙版 2 MB 的 base64 约 13.5 MB。
const MAX_BODY_BYTES = TIMEOUTS.remoteGenerateMaxBytes
const JOB_TTL_MS = 10 * 60 * 1000
const JOB_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
const IMAGE_DATA_URL_PREFIX = /^data:image\/[a-z0-9.+-]+;base64,/i
const REFERENCE_LIMIT_MB = Math.round((LIMITS.reference.maxBytes / 1024 / 1024) * 10) / 10
const NATIVE_REFERENCE_LIMIT_MB = Math.round((LIMITS.referenceImages.maxBytes / 1024 / 1024) * 10) / 10
const MASK_LIMIT_MB = Math.round((LIMITS.mask.maxBytes / 1024 / 1024) * 10) / 10
const PROBE_LATENTS_DIR = join(tmpdir(), 'aigc-studio-attribution-latents')
const PROBE_STEP_INDEX_RE = /\.step(\d+)\.latents\.bin$/i

function probePrefixOf(jobId) {
  return String(jobId ?? '').replace(/[^A-Za-z0-9._-]/g, '') || 'probe'
}

async function collectStagedLatents(dir, prefix) {
  if (!dir || !prefix) return []
  let entries = []
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  const head = `${prefix}.`.toLowerCase()
  const matched = entries
    .filter((name) => {
      const lower = name.toLowerCase()
      return lower.startsWith(head) && lower.endsWith('.latents.bin')
    })
    .sort((a, b) => {
      const ma = PROBE_STEP_INDEX_RE.exec(a)
      const mb = PROBE_STEP_INDEX_RE.exec(b)
      return (ma ? Number(ma[1]) : 0) - (mb ? Number(mb[1]) : 0)
    })
  return matched.map((name) => join(dir, name))
}

async function cleanupStagedLatents(dir, prefix) {
  const files = await collectStagedLatents(dir, prefix)
  await Promise.all(files.map((filePath) => rm(filePath, { force: true }).catch(() => {})))
}

function finiteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null
  if (typeof value === 'string' && value.trim() === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/** 去掉 data URL 前缀与空白，得到裸 base64；非字符串 / 空串返回 ''。 */
function base64Of(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text) return ''
  return text.replace(IMAGE_DATA_URL_PREFIX, '').replace(/\s+/g, '')
}

/**
 * 只解码头部若干字节做格式判断，再按 base64 长度估算原始字节数。
 *
 * 参考图最大 8 MB（base64 后约 10.7 MB），全量解码两次没有必要；sd.cpp 只接受
 * PNG / JPEG，格式不对时在这里就给出可读原因，不让请求打到引擎才失败。
 */
function imageInfoOf(base64) {
  if (!base64 || base64.length % 4 !== 0) return { ok: false, png: false, jpeg: false, bytes: 0 }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const bytes = (base64.length / 4) * 3 - padding
  const head = Buffer.from(base64.slice(0, 16), 'base64')
  const png = head.length >= 4 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
  const jpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
  return { ok: png || jpeg, png, jpeg, bytes }
}

function invalidRequest(message) {
  return { ok: false, status: 400, code: 'invalid_request', message }
}

/** 取某个本机预设的契约约束；缺省 preset 走产品默认项，未知 id 不静默套用别的模型。 */
function modelConstraintsOf(presetId) {
  const id = typeof presetId === 'string' ? presetId.trim() : ''
  const preset = id
    ? PRESETS.find((item) => item.id === id)
    : PRESETS.find((item) => item.id === DEFAULT_PRESET)
  return {
    preset,
    sizeStep: preset?.sizeStep ?? LIMITS.width.step,
    sizePolicy: generationSizePolicyOf(preset || {}),
    promptMaxChars: preset?.promptMaxChars ?? LIMITS.prompt.maxChars,
    stepsRange: preset?.stepsRange ?? { min: LIMITS.steps.min, max: LIMITS.steps.max },
    cfgRange: preset?.cfgRange ?? { min: LIMITS.cfg.min, max: LIMITS.cfg.max },
    operations: preset?.supportedOperations ?? {},
  }
}

function modelRuntimeChanged(resolvedModel, currentConfig) {
  if (!resolvedModel) return false
  const paths = ['modelPath', 'vaePath', 'llmPath', 'llmVisionPath', 'clipLPath', 'clipGPath', 't5xxlPath', 'tokenizerPath']
  return paths.some((key) => (resolvedModel[key] || '') !== (currentConfig?.[key] || ''))
    || Boolean(resolvedModel.splitDiffusion) !== Boolean(currentConfig?.splitDiffusion)
}

async function stageBuiltinLora(sourcePath, loraDir) {
  if (!sourcePath) return { path: '', staged: false }
  const dir = typeof loraDir === 'string' ? loraDir.trim() : ''
  if (!dir) throw new Error('本机 GPU 未配置 LoRA 目录（loraDir），无法挂载内置加速 LoRA')
  const relativePath = `builtin__${basename(sourcePath)}`
  const dest = join(dir, relativePath)
  const srcInfo = await stat(sourcePath)
  const dstInfo = await stat(dest).catch(() => null)
  if (dstInfo?.isFile() && dstInfo.size === srcInfo.size) {
    return { path: relativePath, staged: false }
  }
  await mkdir(dir, { recursive: true })
  if (dstInfo) await rm(dest, { force: true })
  try {
    await link(sourcePath, dest)
  } catch {
    await copyFile(sourcePath, dest)
  }
  return { path: relativePath, staged: true }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function fail(res, status, code, message) {
  json(res, status, { ok: false, error: { code, message } })
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(Object.assign(new Error('请求体超过本机 GPU 桥上限'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sha256Of(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function authOk(req, token) {
  const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
  if (!header.startsWith('Bearer ') || !token) return false
  const provided = Buffer.from(header.slice(7))
  const expected = Buffer.from(token)
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

/**
 * Host 的 `taskPayload` → sd-server 的 `img_gen` 请求。
 *
 * 纯函数，测试直接断言；任何不支持的能力都在这里拒绝，绝不下发后再忽略。
 *
 * 图像编辑映射（真机验证，2026-11-27）：
 *  - `payload.reference = { image_b64, strength, mask_b64? }` → `init_image` + `strength`
 *    （有蒙版时再加 `mask_image`）；
 *  - `payload.referenceImages` → `ref_images`，按实际本机资产限制参考图数量；
 *  - `payload.control` → `control_image` + `control_strength` + `control_type`；
 *  - 蒙版沿用 Host / daemon 的约定：白 = 重绘区域、黑 = 保留区域，PNG；
 *  - `strength` 按契约钳制：普通垫图 ≤ `LIMITS.strength.max`，带蒙版到 `inpaintMax`。
 */
function previewIntervalOf(steps, { previewMethod = 'proj', integrated = false } = {}) {
  const count = Number(steps)
  // 核显上 TAESD 预览每次解码耗时 1.7~3.5s，频繁打断采样会造成周期性 GPU 锯齿；
  // 放宽一倍间隔以兼顾进度可见性与采样吞吐。
  const scale = integrated && previewMethod === 'tae' ? 2 : 1
  if (!Number.isFinite(count) || count <= 8) return 1 * scale
  if (count <= 16) return 2 * scale
  if (count <= 28) return 3 * scale
  return 4 * scale
}

export function buildSdRequest(payload, {
  sampling = null,
  vaeTiling = true,
  vaeTileSize = null,
  vaeTileOverlap = null,
  loraPath = '',
  builtinLoraPath = '',
  builtinLoraScale = 1.0,
  presetId = '',
  previewMethod = 'proj',
  integrated = false,
  allowNativeReferences = null,
  allowControl = null,
  hasControlNet = false,
} = {}) {
  const constraints = modelConstraintsOf(presetId)
  const nativeReferencesAllowed = allowNativeReferences === null
    ? constraints.operations.reference === true
    : allowNativeReferences === true
  if (!isPlainObject(payload)) {
    return { ok: false, status: 400, code: 'invalid_request', message: '请求体必须是 JSON 对象' }
  }
  if (payload.tool === 'upscale') {
    return {
      ok: false,
      status: 400,
      code: 'capability_missing',
      message: '本机 GPU 引擎暂不支持远端高清放大：请改用端侧放大，或切换到云端算力来源',
    }
  }
  if (payload.hiresFix?.enabled !== false && payload.hiresFix) {
    return { ok: false, status: 400, code: 'capability_missing', message: '本机 GPU 暂不支持两阶段 Hires Fix' }
  }
  let controlImage = ''
  let controlType = ''
  let controlStrength = null
  if (payload.control !== undefined && payload.control !== null) {
    const control = isPlainObject(payload.control) ? payload.control : null
    const controlAllowed = allowControl === null ? constraints.operations.control === true : allowControl === true
    if (!controlAllowed) {
      return {
        ok: false,
        status: 400,
        code: 'capability_missing',
        message: '当前本机模型不支持 ControlNet 结构控制，请切换到 SDXL 模型',
      }
    }
    if (!hasControlNet) {
      return {
        ok: false,
        status: 400,
        code: 'local_model_missing',
        message: 'SDXL ControlNet Union 权重尚未下载：请先在模型卡中准备线稿 / 姿势控制资产',
      }
    }
    const spec = LIMITS.control
    const mode = control && typeof control.mode === 'string' ? control.mode.trim() : ''
    if (!spec.modes.includes(mode)) {
      return invalidRequest(`control.mode 只支持 ${spec.modes.join(' / ')}`)
    }
    controlImage = base64Of(control.image_b64)
    const info = imageInfoOf(controlImage)
    if (!info.ok) return invalidRequest('ControlNet 控制图必须是 PNG / JPEG 的 base64 数据')
    if (info.bytes > spec.maxBytes) {
      const limitMb = Math.round((spec.maxBytes / 1024 / 1024) * 10) / 10
      return invalidRequest(`ControlNet 控制图超过 ${limitMb} MB 上限`)
    }
    const dimensions = imageSizeOf(Buffer.from(controlImage, 'base64'))
    if (!dimensions) return invalidRequest('ControlNet 控制图尺寸无效')
    const longEdge = Math.max(dimensions.width, dimensions.height)
    if (dimensions.width < spec.minEdge || dimensions.height < spec.minEdge) {
      return invalidRequest(
        `ControlNet 控制图尺寸过小（${dimensions.width}×${dimensions.height}），宽和高都至少需要 ${spec.minEdge}px`,
      )
    }
    if (longEdge > spec.maxEdge) return invalidRequest(`ControlNet 控制图长边不得超过 ${spec.maxEdge}px，请先缩小图片`)
    controlType = spec.localTypes[mode] || mode
    const rawStrength = finiteNumber(control.strength)
    const clamped = Math.min(spec.strength.max, Math.max(spec.strength.min, rawStrength === null ? spec.strength.default : rawStrength))
    controlStrength = Math.round(clamped * 100) / 100
    if (payload.reference?.mask_b64 || (payload.tool && payload.tool !== 'generate')) {
      return invalidRequest('ControlNet 只能与整图重绘组合，不能同时使用蒙版')
    }
    if (payload.referenceImages !== undefined && payload.referenceImages !== null) {
      return invalidRequest('ControlNet 与模型原生参考图不能同时使用')
    }
  }
  if (payload.tool === 'outpaint' && (payload.referenceImages || !base64Of(payload.reference?.mask_b64))) {
    return {
      ok: false,
      status: 400,
      code: 'capability_missing',
      message: '本机 GPU 引擎暂不支持绿画布扩图：请切换到支持扩图的云端算力来源',
    }
  }
  let nativeReferenceImages = null
  if (payload.referenceImages !== undefined && payload.referenceImages !== null) {
    if (!nativeReferencesAllowed) {
      return {
        ok: false,
        status: 400,
        code: 'capability_missing',
        message: '当前本机模型不支持原生参考图，请切换支持参考图的模型',
      }
    }
    if (payload.reference !== undefined && payload.reference !== null) {
      return invalidRequest('模型原生参考图与图生图/局部重绘不能同时使用')
    }
    if (!Array.isArray(payload.referenceImages) || payload.referenceImages.length === 0) {
      return invalidRequest('模型原生参考图必须是非空数组')
    }
    const maxReferences = localGpuAssetOf(presetId)?.maxReferences || LIMITS.referenceImages.maxCount
    if (payload.referenceImages.length > maxReferences) {
      return invalidRequest(`最多 ${maxReferences} 张模型原生参考图`)
    }
    nativeReferenceImages = []
    let encodedBytes = 0
    for (const [index, item] of payload.referenceImages.entries()) {
      if (!isPlainObject(item) || Object.keys(item).some((key) => key !== 'image_b64')) {
        return invalidRequest(`第 ${index + 1} 张原生参考图只支持 image_b64 字段`)
      }
      const image = base64Of(item.image_b64)
      const info = imageInfoOf(image)
      if (!info.ok) return invalidRequest(`第 ${index + 1} 张原生参考图必须是 PNG / JPEG`)
      if (info.bytes > LIMITS.referenceImages.maxBytes) {
        return invalidRequest(`单张原生参考图不能超过 ${NATIVE_REFERENCE_LIMIT_MB} MB`)
      }
      const dimensions = imageSizeOf(Buffer.from(image, 'base64'))
      if (!dimensions) return invalidRequest(`第 ${index + 1} 张原生参考图尺寸无效`)
      const longEdge = Math.max(dimensions.width, dimensions.height)
      if (longEdge < LIMITS.referenceImages.minEdge) {
        return invalidRequest(`第 ${index + 1} 张原生参考图长边不得小于 ${LIMITS.referenceImages.minEdge}px`)
      }
      if (longEdge > LIMITS.referenceImages.maxEdge) {
        return invalidRequest(`第 ${index + 1} 张原生参考图长边不得超过 ${LIMITS.referenceImages.maxEdge}px，请先缩小图片`)
      }
      encodedBytes += image.length
      if (encodedBytes + TIMEOUTS.bodyMaxBytes > MAX_BODY_BYTES) {
        return invalidRequest('模型原生参考图总大小超过本机 GPU 请求体上限')
      }
      nativeReferenceImages.push(image)
    }
  }
  const rawLora = payload?.pipeline?.styleLora || (isPlainObject(payload?.pipeline?.lora) ? payload.pipeline.lora : null)
  if (rawLora && !loraPath) {
    return {
      ok: false,
      status: 400,
      code: 'capability_missing',
      message: '本机 GPU LoRA 尚未就绪：请确认 LoRA 目录与权重文件已下载',
    }
  }
  const tasks = Array.isArray(payload.tasks) ? payload.tasks : []
  if (tasks.length !== 1) {
    return { ok: false, status: 400, code: 'invalid_request', message: '本机 GPU 桥每次只接受一个任务' }
  }
  const task = isPlainObject(tasks[0]) ? tasks[0] : {}
  const prompt = typeof task.prompt === 'string' ? task.prompt.trim() : ''
  if (!prompt) {
    return { ok: false, status: 400, code: 'invalid_request', message: '提示词不能为空' }
  }
  if (prompt.length > constraints.promptMaxChars) {
    return invalidRequest(`提示词最长 ${constraints.promptMaxChars} 个字符`)
  }
  const width = Math.round(finiteNumber(task.width) ?? 0)
  const height = Math.round(finiteNumber(task.height) ?? 0)
  const steps = Math.round(finiteNumber(task.steps) ?? 0)
  const normalizedSize = normalizeGenerationSize(width, height, constraints.preset || {})
  if (width % constraints.sizeStep || height % constraints.sizeStep) {
    return invalidRequest(`画幅宽高必须是 ${constraints.sizeStep} 的倍数`)
  }
  if (normalizedSize.width !== width || normalizedSize.height !== height) {
    return invalidRequest(
      `画幅超出当前模型范围（允许最长边 ${constraints.sizePolicy.max}px、最多 ${constraints.sizePolicy.maxPixels} 像素）`,
    )
  }
  if (steps < constraints.stepsRange.min || steps > constraints.stepsRange.max) {
    return invalidRequest(`本机 GPU 步数必须在 ${constraints.stepsRange.min}~${constraints.stepsRange.max} 之间`)
  }

  // 图生图 / 局部重绘：参考图与蒙版都必须先在这里判定，失败时连桥都不用起。
  const reference = isPlainObject(payload.reference) ? payload.reference : null
  let initImage = ''
  let maskImage = ''
  let strength = null
  if (reference) {
    const mask = base64Of(reference.mask_b64)
    const operation = mask ? 'inpaint' : 'img2img'
    if (constraints.operations[operation] !== true) {
      return {
        ok: false,
        status: 400,
        code: 'capability_missing',
        message: operation === 'inpaint' ? '当前本机模型不支持局部重绘' : '当前本机模型不支持垫图重绘',
      }
    }
    initImage = base64Of(reference.image_b64)
    const info = imageInfoOf(initImage)
    if (!info.ok) {
      return invalidRequest('参考图必须是 PNG / JPEG 的 base64 数据（图生图 / 局部重绘）')
    }
    if (info.bytes > LIMITS.reference.maxBytes) {
      return invalidRequest(`参考图超过 ${REFERENCE_LIMIT_MB} MB 上限，请压缩后重试`)
    }
    if (mask) {
      const maskInfo = imageInfoOf(mask)
      // 蒙版只接受 PNG（客户端 canvas 导出）；JPEG 的有损压缩会把黑白边缘糊掉。
      if (!maskInfo.ok || !maskInfo.png) {
        return invalidRequest('局部重绘蒙版必须是 PNG（白 = 重绘区域，黑 = 保留区域）')
      }
      if (maskInfo.bytes > LIMITS.mask.maxBytes) {
        return invalidRequest(`局部重绘蒙版超过 ${MASK_LIMIT_MB} MB 上限，请缩小画布后重试`)
      }
      maskImage = mask
    }
    if (maskImage) {
      // sd.cpp 要求 `mask_image` 与 `init_image` 同宽高（不一致时引擎报 VAE encode failed）。
      // 客户端的涂抹画布长边上限 1024，目标画幅更大时会小于底图，这里缩放到 1 通道灰度 PNG。
      const initSize = imageSizeOf(Buffer.from(initImage, 'base64'))
      if (!initSize) {
        return invalidRequest('无法读取参考图尺寸：图生图 / 局部重绘的底图必须是完整的 PNG / JPEG')
      }
      const normalized = normalizeMaskImage(Buffer.from(maskImage, 'base64'), initSize)
      if (!normalized.ok) return invalidRequest(normalized.message)
      if (normalized.resized) maskImage = normalized.buffer.toString('base64')
    }
    const limit = maskImage ? LIMITS.strength.inpaintMax : LIMITS.strength.max
    const raw = finiteNumber(reference.strength)
    const clamped = Math.min(limit, Math.max(LIMITS.strength.min, raw === null ? LIMITS.strength.default : raw))
    strength = Math.round(clamped * 1000) / 1000
  }

  const cfg = finiteNumber(task.cfg)
  if (cfg !== null && (cfg < constraints.cfgRange.min || cfg > constraints.cfgRange.max)) {
    return invalidRequest(`本机 GPU CFG 必须在 ${constraints.cfgRange.min}~${constraints.cfgRange.max} 之间`)
  }
  const seed = Math.round(finiteNumber(task.seed) ?? -1)
  const loraScale = finiteNumber(rawLora?.scale)
  return {
    ok: true,
    request: {
      prompt,
      negative_prompt: typeof task.negative_prompt === 'string' ? task.negative_prompt : '',
      width,
      height,
      seed,
      batch_count: 1,
      sample_params: {
        ...(sampling?.sampleMethod ? { sample_method: sampling.sampleMethod } : {}),
        ...(sampling?.scheduler ? { scheduler: sampling.scheduler } : {}),
        ...(sampling?.customSigmas ? { custom_sigmas: sampling.customSigmas } : {}),
        sample_steps: steps,
        ...(cfg === null ? {} : { guidance: { txt_cfg: cfg } }),
      },
      // 图像编辑三件套：sd.cpp 的 `init_image` / `mask_image` 接受裸 base64 或 data URL；
      // 尺寸不一致时由引擎把底图缩放到请求画幅（真机验证：512² 底图 + 640×512 请求可用）。
      ...(initImage ? { init_image: initImage, strength } : {}),
      ...(nativeReferenceImages ? { ref_images: nativeReferenceImages } : {}),
      ...(maskImage ? { mask_image: maskImage } : {}),
      // ControlNet：sd.cpp 的 `control_type` 接受 lineart / scribble / canny 等别名，
      // 控制图与参考图一样直接使用 base64（不落临时文件）。`end` 当前引擎没有独立字段，
      // 保留在 Host/远端 meta 中供复现，避免发一个会被忽略的未知参数。
      ...(controlImage ? { control_image: controlImage, control_strength: controlStrength, control_type: controlType } : {}),
      ...(() => {
        const entries = []
        if (builtinLoraPath) {
          entries.push({ path: builtinLoraPath, multiplier: Number.isFinite(Number(builtinLoraScale)) ? Number(builtinLoraScale) : 1.0 })
        }
        if (rawLora && loraPath) {
          entries.push({ path: loraPath, multiplier: loraScale === null ? 1.0 : loraScale })
        }
        return entries.length ? { lora: entries } : {}
      })(),
      vae_tiling_params: {
        enabled: vaeTiling !== false,
        ...(vaeTiling !== false && Number.isFinite(Number(vaeTileSize)) && Number(vaeTileSize) > 0
          ? {
              tile_size_w: Math.round(Number(vaeTileSize)),
              tile_size_h: Math.round(Number(vaeTileSize)),
              ...(Number.isFinite(Number(vaeTileOverlap)) ? { target_overlap: Number(vaeTileOverlap) } : {}),
            }
          : {}),
      },
      output_format: 'png',
      output_compression: 100,
      // Prefer TAE preview when sd-server loaded --taesd --taesd-preview-only; fallback to proj.
      preview: previewMethod === 'tae' ? 'tae' : 'proj',
      preview_interval: previewIntervalOf(steps, { previewMethod, integrated }),
    },
  }
}

function progressOf(sdJob, record) {
  const progress = isPlainObject(sdJob?.progress) ? sdJob.progress : {}
  const completed = finiteNumber(progress.completed)
  const sampling = progress.stage === 'sampling'
  const previous = record?.lastProgress ?? null
  const steps = record?.steps > 0 ? record.steps : previous?.steps
  if (!sampling) {
    // 采样结束后 sd-server 会切到 vae_decode / encoding（completed=0,total=1）；
    // 不能把界面上的 4/4 倒回 0/4，保留最后一次采样进度直到任务完成。
    return {
      done: 0,
      total: 1,
      ...(previous?.step != null ? { step: previous.step } : {}),
      ...(steps ? { steps } : {}),
    }
  }
  const step = completed !== null && steps > 0 ? Math.max(0, Math.min(Math.round(completed), steps)) : 0
  return { done: 0, total: 1, step, ...(steps ? { steps } : {}) }
}

function errorOfSdJob(sdJob) {
  const message = sdJob?.error?.message ?? sdJob?.error ?? '本机 GPU 生成失败'
  const text = String(message)
  const code = classifyLocalGpuFailure({ message: text, code: sdJob?.error?.code })
  return { code, message: text.slice(0, 1200) }
}

const KNOWN_LOCAL_GPU_CODES = new Set([
  'local_model_missing',
  'missing_runtime',
  'model_load_failed',
  'sd_server_crash',
  'model_unregistered',
  'local_model_unavailable',
  'insufficient_disk',
  'disk_probe_failed',
  'gpu_not_detected',
  'device_probe_failed',
  'path_permission_denied',
  'invalid_request',
])

/** Fixed anonymous codes only; never use native error text as a telemetry field. */
export function classifyLocalGpuFailure(error, fallback = 'generation_failed') {
  const text = String(error?.message ?? error ?? '')
  if (isOomError(error) || error?.code === 'oom') return 'oom'
  if (KNOWN_LOCAL_GPU_CODES.has(error?.code)) return error.code
  if (error?.code === 'ENOSPC' || /no space left|磁盘空间不足|空间不足以准备/i.test(text)) return 'insufficient_disk'
  if (error?.code === 'EACCES' || error?.code === 'EPERM' || /permission denied|无权限/i.test(text)) return 'path_permission_denied'
  if (error?.code === 'ENOENT' && /sd-server|executable|spawn/i.test(text)) return 'missing_runtime'
  if (/sd-server.*(?:不存在|未配置)|缺少 sd-server|executable.*(?:missing|not found)|运行时.*(?:缺失|不存在)|command not found/i.test(text)) return 'missing_runtime'
  if (error?.cause?.code === 'ECONNREFUSED') return 'sd_server_crash'
  if (error?.code === 'load_failed') return 'model_load_failed'
  if (/未登记的本机模型/i.test(text)) return 'model_unregistered'
  if (/暂不支持本机下载/i.test(text)) return 'local_model_unavailable'
  if (/未检测到可用.*显卡|没有找到可用.*(?:vulkan|cuda)/i.test(text)) return 'gpu_not_detected'
  if (/无法列出.*(?:gpu|显卡)|显卡探测异常/i.test(text)) return 'device_probe_failed'
  if (/无法读取.*磁盘余量/i.test(text)) return 'disk_probe_failed'
  if (/model.*(?:not found|missing|不存在)|模型(?:文件)?.*(?:不存在|缺失)|(?:cannot|failed to) open.*(?:gguf|safetensors)/i.test(text)) return 'local_model_missing'
  if (/failed to load|load.*failed|invalid.*(?:gguf|tensor|model)|模型.*加载失败|lora.*(?:失败|failed)|vae.*(?:失败|failed|invalid)/i.test(text)) return 'model_load_failed'
  if (/invalid.*(?:size|width|height|steps|seed|param|argument)|bad request|未知参数/i.test(text)) return 'invalid_request'
  if (/sd-server.*(?:退出|未运行|crash|exited)|ECONNREFUSED|fetch failed|socket hang up/i.test(text)) return 'sd_server_crash'
  return fallback
}

function isOomError(error) {
  return /out of memory|OOM|VK_ERROR_OUT_OF_DEVICE_MEMORY|failed to allocate|RAM (?:weight|graph) capacity exceeded|Insufficient reported host memory|Configured host weight limit exceeded/i.test(String(error?.message ?? error ?? ''))
}

function findOomLogLine(lines) {
  if (!Array.isArray(lines)) return ''
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = String(lines[i] ?? '').trim()
    if (line && isOomError(line)) return line
  }
  return ''
}

function previewOfSdJob(sdJob, record) {
  const previous = record?.preview ?? null
  const source = sdJob?.preview
  const step = finiteNumber(source?.step)
  const steps = finiteNumber(source?.total_steps) ?? record?.steps
  const encoded = source?.b64_json
  if (step === null || (previous && step <= previous.step)
    || typeof encoded !== 'string' || !encoded || encoded.length > 8_000_000) return previous
  let raw = Buffer.from(encoded, 'base64')
  let size = imageSizeOf(raw)
  if (!size) return previous
  let finalEncoded = encoded
  if (size.format === 'png' && (size.width > 256 || size.height > 256)) {
    const resized = resizePngPreview(raw, 256)
    if (!resized) return previous
    raw = resized.buffer
    size = { format: 'png', width: resized.width, height: resized.height }
    finalEncoded = raw.toString('base64')
  }
  if (finalEncoded.length > 383_000) return previous
  return generationPreviewOf({
    image_b64: finalEncoded, mime: `image/${size.format}`,
    width: size.width, height: size.height, step, steps,
  }) || previous
}

function isLoadStage(stage) {
  return stage === 'loading' || stage === 'preparing'
}

function addLoadStageDuration(record, stage, durationMs) {
  if (!isLoadStage(stage) || !(durationMs > 0)) return
  record.loadStageMs = (Number(record.loadStageMs) || 0) + durationMs
}

/**
 * 轮询观测 sd-server 阶段变化，累计模型加载耗时。
 *
 * API 只保留当前阶段的 `stage_elapsed_ms`，所以不能在完成时直接拆出历史阶段。
 * Host 以 250ms 轮询，每次用 `elapsed_ms` 增量补上上一阶段从最后一次观测到切换
 * 之间的尾巴；`loading` / `preparing` 归入加载，采样、条件编码与 VAE 解码仍算推理。
 */
function observeNativeStage(record, sdJob) {
  const progress = sdJob?.progress
  const stage = typeof progress?.stage === 'string' ? progress.stage : ''
  const elapsedMs = finiteNumber(progress?.elapsed_ms)
  if (!stage || elapsedMs === null) return null
  const stageElapsedMs = Math.max(0, finiteNumber(progress?.stage_elapsed_ms) ?? 0)
  const previous = record.nativeStage
  if (!previous) {
    record.nativeStage = { stage, elapsedMs, stageElapsedMs }
  } else if (previous.stage !== stage) {
    const deltaMs = Math.max(0, elapsedMs - previous.elapsedMs)
    const tailMs = Math.max(0, deltaMs - stageElapsedMs)
    addLoadStageDuration(record, previous.stage, previous.stageElapsedMs + tailMs)
    record.nativeStage = { stage, elapsedMs, stageElapsedMs }
  } else {
    record.nativeStage = {
      stage,
      elapsedMs: Math.max(previous.elapsedMs, elapsedMs),
      stageElapsedMs: Math.max(previous.stageElapsedMs, stageElapsedMs),
    }
  }
  return Math.round(Math.max(0, Number(record.loadStageMs) || 0)) / 1000
}

/**
 * sd-server 的实际生成耗时（秒），不含任务排队与最终图片编码。
 *
 * native job 的 `started` / `completed` 是毫秒级 Unix 时间戳；完成时保留最后一个
 * `encoding` 阶段，可用 `stage_elapsed_ms` 把 PNG 编码从模型计算中扣掉。缺少这些
 * 扩展字段的旧引擎先读 seconds / elapsed_seconds；都缺失时使用桥接层实测时间，
 * 从提交完成到接回结果（含旧引擎未拆出的排队/编码与轮询延迟）。
 */
function inferenceSecondsOfSdJob(sdJob, loadSeconds = null, record = null) {
  const explicit = [sdJob?.seconds, sdJob?.elapsed_seconds, sdJob?.result?.seconds, sdJob?.result?.elapsed_seconds]
    .map(finiteNumber).find(value => value !== null && value > 0)
  if (explicit !== undefined) return explicit
  const started = finiteNumber(sdJob?.started)
  const completed = finiteNumber(sdJob?.completed)
  const reportedMs = started !== null && completed !== null && completed > started
    ? completed - started
    : [sdJob?.progress?.elapsed_ms, sdJob?.elapsed_ms, sdJob?.duration_ms]
      .map(finiteNumber).find(value => value !== null && value > 0)
  const elapsedMs = reportedMs ?? (record?.executionStartedAt ? Math.max(0, Date.now() - record.executionStartedAt) : null)
  if (elapsedMs === null || elapsedMs < 0) return null
  const encodingMs = String(sdJob?.progress?.stage ?? '') === 'encoding'
    ? Math.max(0, finiteNumber(sdJob?.progress?.stage_elapsed_ms) ?? 0)
    : 0
  const loadMs = Number.isFinite(loadSeconds) ? Math.max(0, loadSeconds * 1000) : 0
  return Math.round(Math.max(0, elapsedMs - loadMs - encodingMs) / 10) / 100
}

/**
 * sd-server 任务快照 → Host `/job` 形状。
 *
 * 纯函数；record 里保存 steps 与最终 results，保证重复轮询不会重复编码。
 */
export function mapSdJobToRemote(sdJob, record) {
  const status = String(sdJob?.status ?? '')
  if (status === 'completed') {
    const images = Array.isArray(sdJob?.result?.images) ? sdJob.result.images : []
    const results = images.map((image, index) => ({
      index,
      image_b64: typeof image?.b64_json === 'string' ? image.b64_json : '',
      width: record?.width ?? null,
      height: record?.height ?? null,
      seed: Number.isFinite(image?.seed) ? image.seed : record?.seed ?? null,
    })).filter((item) => item.image_b64)
    if (results.length === 0) {
      return {
        status: 'failed',
        job_id: record.id,
        error: { code: 'empty_result', message: '本机 GPU 没有返回图片' },
      }
    }
    // 热机复用（coldStart === false）时，params=disk 的每图张量读取与 taesd 预览重载属于常态推理开销，
    // 不应计为冷加载 load_seconds，也不应从单图耗时 seconds 里扣掉。
    const effectiveLoadSeconds = record?.coldStart === false ? 0 : (record.loadSeconds ?? null)
    const seconds = inferenceSecondsOfSdJob(sdJob, effectiveLoadSeconds, record)
    if (seconds !== null) {
      // Host 逐张提交，正常只有一张；若引擎批量返回多张，则按张均分，保证汇总不超总耗时。
      const perImageSeconds = Math.round((seconds / results.length) * 100) / 100
      for (const result of results) result.seconds = perImageSeconds
    }
    return {
      status: 'done',
      job_id: record.id,
      model_id: record.modelId ?? null,
      load_seconds: effectiveLoadSeconds,
      ...(typeof record?.coldStart === 'boolean' ? { cold_start: record.coldStart } : {}),
      results,
      progress: { done: 1, total: 1, step: record.steps, steps: record.steps },
    }
  }
  if (status === 'cancelled') {
    return {
      status: 'cancelled',
      job_id: record.id,
      // Host 按 status=cancelled 立即退出轮询，不再把取消误判成 generation_failed。
      error: { code: 'cancelled', message: '本机 GPU 任务已取消' },
      progress: progressOf(sdJob, record),
    }
  }
  if (status === 'failed') {
    return {
      status: 'failed',
      job_id: record.id,
      error: errorOfSdJob(sdJob),
      progress: progressOf(sdJob, record),
    }
  }
  const preview = previewOfSdJob(sdJob, record)
  return {
    status: 'running',
    job_id: record.id,
    progress: progressOf(sdJob, record),
    ...(preview ? { preview } : {}),
  }
}

/** `/health` 载荷：字段与远端 daemon 同形，Host 无需为 local-gpu 写特判。 */
export function localGpuHealthPayload({ info, health, config, idleTimeoutSec = 300 } = {}) {
  const gpu = info?.gpu ?? null
  const ready = health?.ok === true && health?.phase === 'ready'
  const backend = String(info?.device?.backend || '').toLowerCase() === 'cuda'
    ? 'CUDA'
    : String(info?.device?.backend || '').toLowerCase() === 'rocm'
      ? 'ROCm'
      : 'Vulkan'
  const asset = localGpuAssetOf(config?.defaultPreset || config?.presetId, config?.defaultVariantId)
  const operations = modelConstraintsOf(config?.defaultPreset || config?.presetId).operations
  return {
    ok: true,
    phase: ready ? 'ready' : health?.phase === 'error' ? 'error' : 'loading',
    protocol_version: PROTOCOL_VERSION,
    worker_id: 'local-gpu',
    model_id: config?.modelPath ? String(config.modelPath).replace(/^.*[\\/]/, '') : null,
    device: gpu?.name ?? 'Vulkan GPU',
    device_count: 1,
    execution_environment: {
      backend: String(config?.engineBackend || 'vulkan'),
      paramsBackend: config?.paramsBackend ?? 'auto', vaeTiling: config?.vaeTiling ?? null,
      threads: config?.threads ?? 0,
    },
    idle_timeout_sec: idleTimeoutSec,
    last_error: ready ? null : health?.error ?? null,
    last_error_code: ready ? null : classifyLocalGpuFailure(health?.error, 'sd_server_crash'),
    hardware: {
      gpu_name: gpu?.name ?? 'Vulkan GPU',
      vram_total_mb: gpu?.memoryHeaps?.find((heap) => heap.deviceLocal)?.sizeMb ?? info?.hardware?.vramMb ?? null,
      driver: gpu?.driverVersion ?? null,
      cuda: backend === 'CUDA',
      backend,
      count: 1,
    },
    capabilities: {
      result_modes: ['inline'],
      events: false,
      artifact_range: false,
      // 手动取消：桥接支持 POST /cancel，Host 据此升级为尽早中断而不是等整张跑完。
      cancel: true,
      tools: ['generate'],
      loaders: [asset?.loader || 'sdxl'],
      // 能力位来自模型契约，不再按引擎能力或 loader 字符串推断。
      img2img: operations.img2img === true,
      reference: operations.reference === true,
      inpaint: operations.inpaint === true,
      control: operations.control === true,
      control_img2img: operations.control === true && operations.img2img === true
        && info?.controlImg2img === true,
      maintained_plans: true,
    },
  }
}

/**
 * 本机 GPU 协议桥。
 *
 * @param {object} options
 * @param {import('./runtime.js').LocalGpuRuntime} options.runtime
 * @param {object} options.config
 * @param {object} [options.log]
 * @param {string} [options.token] 省略时随机生成（只有 Host 进程知道）
 * @param {() => void} [options.onShutdown]
 * @param {(presetId: string) => object|null} [options.resolveModel]
 */
export function createLocalGpuBridge({
  runtime,
  config,
  log = defaultLog,
  token = '',
  onShutdown = null,
  onEnsureModel = null,
  onEnsureControlNet = null,
  onEnsureClipOnCpu = null,
  onOomDowngrade = null,
  resolveModel = null,
  ensureLora = null,
} = {}) {
  const secret = token || randomBytes(24).toString('hex')
  const jobs = new Map()
  let currentRuntime = runtime
  let currentConfig = config
  let warmModelKey = ''
  let server = null
  let endpointUrl = ''

  function prune() {
    const deadline = Date.now() - JOB_TTL_MS
    for (const [id, record] of jobs) {
      if (record.completedAt && record.completedAt < deadline) jobs.delete(id)
    }
  }

  async function health() {
    const state = await currentRuntime.health()
    return localGpuHealthPayload({
      info: currentRuntime.info(),
      health: state,
      config: currentConfig,
      idleTimeoutSec: currentConfig?.idleTimeoutSec ?? 300,
    })
  }

  async function submitJob(body) {
    const jobId = typeof body?.jobId === 'string' ? body.jobId : ''
    if (!JOB_ID_PATTERN.test(jobId)) {
      return { ok: false, status: 400, code: 'invalid_request', message: 'jobId 必须匹配 [A-Za-z0-9._-]{1,64}' }
    }
    const presetId = typeof body?.presetId === 'string' ? body.presetId.trim() : ''
    const variantId = typeof body?.variantId === 'string' ? body.variantId : ''
    let binding = null
    if (body.runtimePlan !== undefined) {
      const planned = resolveHostRuntimePlan(presetById(presetId), { runtimePlan: body.runtimePlan, variantId }, 'local-gpu')
      if (!planned.ok) return { ...planned, status: 400 }
      binding = planned.binding
    }
    let resolvedModel = null
    let effectivePresetId = presetId || currentConfig?.defaultPreset || ''
    if (presetId) {
      resolvedModel = typeof resolveModel === 'function'
        ? resolveModel(presetId, variantId)
        : resolveLocalGpuModel(currentConfig, presetId, variantId)
      if (!resolvedModel) {
        return {
          ok: false,
          status: 400,
          code: 'local_model_missing',
          message: `模型「${presetId}」尚未下载到本地，请从顶栏模型卡下载后再试`,
        }
      }
      effectivePresetId = resolvedModel.presetId || presetId
      if (binding) {
        try { await verifyLocalRuntimePlan(binding, currentConfig, resolvedModel) }
        catch (error) { return { ok: false, status: 400, code: error.code, message: error.message } }
      }
      const changed = modelRuntimeChanged(resolvedModel, currentConfig)
      if (typeof onEnsureModel === 'function' && changed) {
        const switched = await onEnsureModel(presetId, resolvedModel)
        if (switched?.runtime) currentRuntime = switched.runtime
        if (switched?.config) currentConfig = switched.config
        warmModelKey = ''
      }
    }
    const asset = localGpuAssetOf(effectivePresetId, variantId)
    const nativeReferencesSupported = modelConstraintsOf(effectivePresetId).operations.reference === true
    const wantsControl = body?.control !== undefined && body?.control !== null
    if (wantsControl && typeof onEnsureControlNet !== 'function') {
      return {
        ok: false,
        status: 400,
        code: 'capability_missing',
        message: '本机 GPU ControlNet 权重准备器未挂载',
      }
    }
    let builtinLoraPath = ''
    if (resolvedModel?.builtinLoraPath) {
      try {
        const staged = await stageBuiltinLora(resolvedModel.builtinLoraPath, currentConfig?.loraDir)
        builtinLoraPath = staged.path
        if (staged.staged && typeof currentRuntime?.refreshModels === 'function') {
          await currentRuntime.refreshModels()
        }
      } catch (error) {
        return {
          ok: false,
          status: 500,
          code: 'model_load_failed',
          message: `本机 GPU 内置 LoRA 挂载失败：${String(error?.message ?? error).slice(0, 400)}`,
        }
      }
    }
    let loraPath = ''
    const requestedLora = body?.pipeline?.styleLora || (isPlainObject(body?.pipeline?.lora) ? body.pipeline.lora : null)
    if (requestedLora) {
      if (typeof ensureLora !== 'function') {
        return {
          ok: false,
          status: 400,
          code: 'capability_missing',
          message: '本机 GPU LoRA 下载器未挂载',
        }
      }
      try {
        const prepared = await ensureLora(requestedLora, currentConfig)
        loraPath = prepared?.path || ''
        if (prepared?.downloaded && typeof currentRuntime?.refreshModels === 'function') {
          await currentRuntime.refreshModels()
        }
      } catch (error) {
        return {
          ok: false,
          status: 500,
          code: 'model_load_failed',
          message: `本机 GPU LoRA 准备失败：${String(error?.message ?? error).slice(0, 400)}`,
        }
      }
    }
    const vramMb = Number(currentRuntime?.hardware?.vramMb ?? currentRuntime?.gpu?.vramMb)
    const integrated = currentRuntime?.hardware?.isIntegrated === true || currentRuntime?.gpu?.isIntegrated === true
    const vaeTiling = typeof currentConfig?.vaeTiling === 'boolean'
      ? currentConfig.vaeTiling
      : typeof currentRuntime?.tuning?.vaeTiling === 'boolean'
        ? currentRuntime.tuning.vaeTiling
        : !(Number.isFinite(vramMb) && vramMb >= 12000 && !integrated)
    const tuningLevel = currentRuntime?.tuning?.level ?? ''
    const vaeTileSize = tuningLevel && tuningLevel !== 'disk' && tuningLevel !== 'unknown' ? 512 : null
    const parsed = buildSdRequest(body, {
      sampling: binding ? binding.sampling.scheduler : asset?.sampling,
      vaeTiling,
      vaeTileSize,
      vaeTileOverlap: vaeTileSize ? 0.25 : null,
      loraPath,
      builtinLoraPath,
      presetId: effectivePresetId,
      previewMethod: currentConfig?.taesdPath ? 'tae' : 'proj',
      integrated,
      allowNativeReferences: nativeReferencesSupported,
      allowControl: modelConstraintsOf(effectivePresetId).operations.control === true,
      // 先按本次请求需要控制权重做参数校验；真正下载 / 重启进程在下方完成。
      hasControlNet: wantsControl || Boolean(currentConfig?.controlNetPath),
    })
    if (!parsed.ok) return parsed
    const highResolution = parsed.request.width * parsed.request.height > LOCAL_GPU_HIGH_RESOLUTION_PIXELS
    if (highResolution && parsed.request.vae_tiling_params) {
      parsed.request.vae_tiling_params.enabled = true
    }
    if (wantsControl !== Boolean(currentConfig?.controlNetPath)) {
      try {
        const switched = await onEnsureControlNet(wantsControl, resolvedModel || {
          presetId: effectivePresetId,
          variantId,
          modelPath: currentConfig?.modelPath || '',
        })
        if (switched?.runtime) currentRuntime = switched.runtime
        if (switched?.config) currentConfig = switched.config
        warmModelKey = ''
        if (wantsControl && !currentConfig?.controlNetPath) {
          throw Object.assign(new Error('SDXL ControlNet Union 权重未就绪'), { code: 'local_model_missing' })
        }
      } catch (error) {
        return {
          ok: false,
          status: 400,
          code: error?.code === 'local_model_missing' ? 'local_model_missing' : 'local_model_prepare_failed',
          message: String(error?.message ?? error).slice(0, 900),
        }
      }
    }
    if (highResolution && !localGpuClipOnCpuConfigured(currentConfig)) {
      const canSwitch = typeof onEnsureClipOnCpu === 'function'
        || typeof currentRuntime?.enableClipOnCpuForHighResolution === 'function'
      if (!canSwitch) {
        return {
          ok: false,
          status: 409,
          code: 'capability_missing',
          message: '高分本机生成需要将文本编码器移到 CPU，但当前运行器未提供进程切换能力',
        }
      }
      try {
        const switched = typeof onEnsureClipOnCpu === 'function'
          ? await onEnsureClipOnCpu(resolvedModel || {
              presetId: effectivePresetId,
              variantId,
              modelPath: currentConfig?.modelPath || '',
            })
          : typeof currentRuntime?.enableClipOnCpuForHighResolution === 'function'
            ? await currentRuntime.enableClipOnCpuForHighResolution()
            : null
        if (switched?.runtime) currentRuntime = switched.runtime
        if (switched?.config) currentConfig = switched.config
        warmModelKey = ''
        if (!localGpuClipOnCpuConfigured(currentConfig)) {
          throw new Error('高分模式未启用文本编码器 CPU 卸载')
        }
      } catch (error) {
        return {
          ok: false,
          status: 500,
          code: 'local_model_prepare_failed',
          message: `高分本机显存保护准备失败：${String(error?.message ?? error).slice(0, 900)}`,
        }
      }
    }
    const digest = sha256Of(JSON.stringify({ presetId, variantId, planDigest: binding?.planDigest, modelPath: resolvedModel?.modelPath || currentConfig?.modelPath, request: parsed.request }))
    const existing = jobs.get(jobId)
    if (existing) {
      if (existing.digest !== digest) {
        return { ok: false, status: 409, code: 'invalid_request', message: '同一 jobId 重复提交了不同参数' }
      }
      return { ok: true, job_id: jobId, model_id: existing.modelId }
    }
    const activeModelPath = resolvedModel?.modelPath || currentConfig?.modelPath || ''
    const modelWarmKey = activeModelPath || effectivePresetId
    const probePrefix = probePrefixOf(jobId)
    parsed.request.probe_latents = {
      dir: PROBE_LATENTS_DIR,
      prefix: probePrefix,
      steps: '0.25,0.55',
    }
    const record = {
      id: jobId,
      digest,
      status: 'queued',
      createdAt: Date.now(),
      completedAt: null,
      steps: parsed.request.sample_params.sample_steps,
      width: parsed.request.width,
      height: parsed.request.height,
      seed: parsed.request.seed,
      modelId: activeModelPath ? String(activeModelPath).replace(/^.*[\\/]/, '') : null,
      modelWarmKey,
      coldStart: !warmModelKey || warmModelKey !== modelWarmKey,
      sdJobId: null,
      result: null,
      error: null,
      lastProgress: null,
      request: parsed.request,
      probeLatentsDir: PROBE_LATENTS_DIR,
      probeLatentsPrefix: probePrefix,
      presetId,
      variantId,
      resolvedModel,
      oomRetried: false,
      logCursor: typeof currentRuntime?.logsSince === 'function' ? Number(currentRuntime.logsSince(0)?.next) || 0 : 0,
    }
    jobs.set(jobId, record)
    log?.info?.(`local_gpu_submit jobId=${jobId} size=${record.width}x${record.height} steps=${record.steps}`)
    void (async () => {
      let submitted = null
      let failure = null
      try {
        submitted = await currentRuntime.submit(parsed.request)
      } catch (error) {
        failure = error
      }
      if (failure && isOomError(failure) && !record.oomRetried && typeof onOomDowngrade === 'function') {
        record.oomRetried = true
        try {
          const downgraded = await onOomDowngrade({ presetId, variantId, resolvedModel, error: failure })
          if (downgraded) {
            if (downgraded.runtime) currentRuntime = downgraded.runtime
            if (downgraded.config) currentConfig = downgraded.config
            if (downgraded.tuning?.vaeTiling !== false && parsed.request.vae_tiling_params) {
              parsed.request.vae_tiling_params.enabled = true
            }
            submitted = await currentRuntime.submit(parsed.request)
            failure = null
            log?.warn?.(`local_gpu_oom_retry jobId=${jobId} level=${downgraded.tuning?.level ?? 'unknown'}`)
          }
        } catch (error) {
          failure = error
        }
      }
      if (!failure) {
        record.sdJobId = submitted?.id ?? null
        record.executionStartedAt = Date.now()
        record.status = 'running'
        if (!record.sdJobId) failure = new Error('sd-server 没有返回任务 id')
        // 提交期间已经收到取消：不等 /job 轮询，立刻撤回刚入队的 sd-server 任务。
        if (!failure && record.cancelRequested) {
          const cancelled = await currentRuntime.cancel(record.sdJobId).catch(() => false)
          log?.info?.(`local_gpu_cancel_pending jobId=${jobId} accepted=${cancelled === true}`)
        }
      }
      if (failure) {
        record.status = 'failed'
        record.completedAt = Date.now()
        record.error = {
          code: classifyLocalGpuFailure(failure),
          message: String(failure?.message ?? failure).slice(0, 1200),
        }
        log?.warn(`local_gpu_submit_failed jobId=${jobId} code=${record.error.code}`)
      }
    })()
    return { ok: true, job_id: jobId, model_id: record.modelId }
  }

  async function jobSnapshot(id) {
    const record = jobs.get(id)
    if (!record) {
      return { ok: false, status: 404, code: 'unknown_job', message: '本机 GPU 任务不存在或已过期' }
    }
    if (record.result) return { ok: true, job: record.result }
    if (record.status === 'failed') {
      return {
        ok: true,
        job: {
          status: 'failed',
          job_id: id,
          error: record.error,
          progress: record.lastProgress ?? { done: 0, total: 1 },
        },
      }
    }
    if (record.status === 'cancelled') {
      return {
        ok: true,
        job: record.result ?? {
          status: 'cancelled',
          job_id: id,
          error: { code: 'cancelled', message: '本机 GPU 任务已取消' },
          progress: record.lastProgress ?? { done: 0, total: 1 },
        },
      }
    }
    if (!record.sdJobId) {
      return {
        ok: true,
        job: {
          status: 'running',
          job_id: id,
          progress: { done: 0, total: 1, step: 0, steps: record.steps },
        },
      }
    }
    let sdJob
    try {
      sdJob = await currentRuntime.job(record.sdJobId)
    } catch (error) {
      const failed = {
        status: 'failed',
        job_id: id,
        error: {
          code: classifyLocalGpuFailure(error, 'sd_server_crash'),
          message: `本机 GPU 任务状态读取失败：${String(error?.message ?? error).slice(0, 1000)}`,
        },
        progress: record.lastProgress ?? { done: 0, total: 1 },
      }
      record.status = 'failed'
      record.completedAt = Date.now()
      record.result = failed
      return { ok: true, job: failed }
    }
    const loadSeconds = observeNativeStage(record, sdJob)
    if (loadSeconds !== null) record.loadSeconds = loadSeconds
    const mapped = mapSdJobToRemote(sdJob, record)
    if (mapped.status === 'failed' && mapped.error?.code !== 'oom' && typeof currentRuntime?.logsSince === 'function') {
      const recent = currentRuntime.logsSince(record.logCursor ?? 0)
      const oomLine = findOomLogLine(recent?.lines)
      if (oomLine) {
        mapped.error = {
          code: 'oom',
          message: `${mapped.error?.message || '本机 GPU 生成失败'}（${oomLine.slice(0, 240)}）`.slice(0, 1200),
        }
      }
    }
    record.lastProgress = mapped.progress ?? null
    record.preview = mapped.status === 'running' ? mapped.preview ?? null : null
    if (
      mapped.status === 'failed'
      && mapped.error?.code === 'oom'
      && !record.oomRetried
      && record.request
      && typeof onOomDowngrade === 'function'
    ) {
      record.oomRetried = true
      try {
        const downgraded = await onOomDowngrade({
          presetId: record.presetId,
          variantId: record.variantId,
          resolvedModel: record.resolvedModel,
          error: new Error(mapped.error.message),
        })
        if (downgraded) {
          if (downgraded.runtime) currentRuntime = downgraded.runtime
          if (downgraded.config) currentConfig = downgraded.config
          if (downgraded.tuning?.vaeTiling !== false && record.request.vae_tiling_params) {
            record.request.vae_tiling_params.enabled = true
          }
          const resubmitted = await currentRuntime.submit(record.request)
          if (resubmitted?.id) {
            record.sdJobId = resubmitted.id
            record.executionStartedAt = Date.now()
            record.status = 'running'
            record.result = null
            record.error = null
            record.lastProgress = null
            record.preview = null
            delete record.nativeStage
            delete record.loadStageMs
            delete record.loadSeconds
            log?.warn?.(`local_gpu_oom_retry jobId=${id} level=${downgraded.tuning?.level ?? 'unknown'}`)
            return {
              ok: true,
              job: {
                status: 'running',
                job_id: id,
                progress: { done: 0, total: 1, step: 0, steps: record.steps },
              },
            }
          }
        }
      } catch (error) {
        log?.warn?.(`local_gpu_oom_retry_failed jobId=${id} message=${String(error?.message ?? error).slice(0, 300)}`)
      }
    }
    if (mapped.status === 'done' || mapped.status === 'failed' || mapped.status === 'cancelled') {
      if (mapped.status === 'done' && record.probeLatentsDir && record.probeLatentsPrefix) {
        const latentsPaths = await collectStagedLatents(record.probeLatentsDir, record.probeLatentsPrefix)
        if (latentsPaths.length > 0 && Array.isArray(mapped.results) && mapped.results[0]) {
          mapped.results[0].latentsPaths = latentsPaths
        }
      } else if (record.probeLatentsDir && record.probeLatentsPrefix) {
        await cleanupStagedLatents(record.probeLatentsDir, record.probeLatentsPrefix)
      }
      record.status = mapped.status
      record.completedAt = Date.now()
      record.result = mapped
      if (mapped.status === 'done' && record.modelWarmKey) {
        warmModelKey = record.modelWarmKey
      }
    }
    return { ok: true, job: mapped }
  }

  async function cancelJob(rawId) {
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (!id) return { ok: false, status: 400, code: 'invalid_request', message: '缺少要取消的 id' }
    const record = jobs.get(id)
    if (record) {
      if (record.status === 'done' || record.status === 'failed' || record.status === 'cancelled') {
        return { ok: false, status: 409, code: 'job_not_cancellable', message: '本机 GPU 任务已经结束' }
      }
      if (!record.sdJobId) {
        // 任务还在提交到 sd-server：先记账，提交返回后立即撤回，避免空跑一整张。
        record.cancelRequested = true
        return { ok: true, cancelled: true, pending: true }
      }
    } else if (id.startsWith('j_')) {
      return { ok: false, status: 404, code: 'unknown_job', message: '本机 GPU 任务不存在或已过期' }
    }
    const sdJobId = record?.sdJobId || id
    const cancel = currentRuntime?.cancel
    if (typeof cancel !== 'function') {
      return { ok: false, status: 409, code: 'cancel_unsupported', message: '当前本机 GPU 引擎不支持取消' }
    }
    let cancelled = false
    try {
      cancelled = await cancel(sdJobId)
    } catch {
      cancelled = false
    }
    if (cancelled !== true) {
      return { ok: false, status: 409, code: 'cancel_failed', message: `本机 GPU 引擎无法取消任务 ${sdJobId}` }
    }
    if (record) record.cancelRequested = true
    return { ok: true, cancelled: true }
  }

  async function handler(req, res) {
    const url = new URL(req.url ?? '/', endpointUrl || 'http://127.0.0.1')
    const pathname = url.pathname
    if (pathname === '/healthz') {
      json(res, 200, { ok: true })
      return
    }
    if (!authOk(req, secret)) {
      fail(res, 401, 'unauthorized', '本机 GPU 桥鉴权失败')
      return
    }
    try {
      if (pathname === '/health' && req.method === 'GET') {
        json(res, 200, await health())
        return
      }
      if (pathname === '/generate' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const submitted = await submitJob(body)
        if (!submitted.ok) {
          fail(res, submitted.status, submitted.code, submitted.message)
          return
        }
        json(res, 202, { status: 'ok', job_id: submitted.job_id, model_id: submitted.model_id })
        return
      }
      if (pathname === '/job' && req.method === 'GET') {
        prune()
        const snapshot = await jobSnapshot(url.searchParams.get('id') ?? '')
        if (!snapshot.ok) {
          fail(res, snapshot.status, snapshot.code, snapshot.message)
          return
        }
        json(res, 200, snapshot.job)
        return
      }
      if (pathname === '/cancel' && req.method === 'POST') {
        let body
        try {
          body = JSON.parse((await readBody(req)) || '{}')
        } catch {
          fail(res, 400, 'invalid_request', '请求体必须是 JSON 对象')
          return
        }
        const cancelled = await cancelJob(body?.id)
        if (!cancelled.ok) {
          fail(res, cancelled.status, cancelled.code, cancelled.message)
          return
        }
        json(res, 200, { ok: true, cancelled: true })
        return
      }
      if (pathname === '/logs' && req.method === 'GET') {
        const result = currentRuntime.logsSince(Number(url.searchParams.get('since') ?? 0))
        json(res, 200, { lines: result.lines, next: result.next })
        return
      }
      if (pathname === '/shutdown' && req.method === 'POST') {
        json(res, 200, { ok: true })
        setImmediate(() => {
          try {
            onShutdown?.()
          } catch (error) {
            log?.warn(`本机 GPU shutdown 回调失败：${error?.message ?? error}`)
          }
        })
        return
      }
      fail(res, 404, 'not_found', `未知的本机 GPU 桥路由：${pathname}`)
    } catch (error) {
      log?.warn(`local_gpu_bridge_error path=${pathname} message=${error?.message ?? error}`)
      fail(res, error?.status ?? 500, error?.code ?? 'internal_error', String(error?.message ?? error).slice(0, 1200))
    }
  }

  return {
    get token() {
      return secret
    },
    get endpointUrl() {
      return endpointUrl
    },

    async start() {
      if (server && endpointUrl) return endpointUrl
      server = createServer((req, res) => {
        void handler(req, res)
      })
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      endpointUrl = `http://127.0.0.1:${port}`
      return endpointUrl
    },

    async stop() {
      if (!server) return
      const current = server
      server = null
      endpointUrl = ''
      current.closeAllConnections?.()
      await new Promise((resolve) => current.close(() => resolve()))
    },

    health,
  }
}

export const LOCAL_GPU_BRIDGE_LIMITS = Object.freeze({
  maxBodyBytes: MAX_BODY_BYTES,
  jobTtlMs: JOB_TTL_MS,
  requestTimeoutMs: TIMEOUTS.remoteJobRequestMs,
})

export const __test = { buildSdRequest, mapSdJobToRemote, localGpuHealthPayload, authOk }

