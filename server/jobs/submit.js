/**
 * JobQueue submit responsibilities.
 *
 * Extracted from queue.js; every function receives the queue instance explicitly.
 */

import { randomBytes } from 'node:crypto'

import {
  LIMITS,
  MESH3D,
  OUTPAINT,
  OUTPAINT_ENGINE,
  PROVIDER_IDS,
  SPATIAL3DGS,
  UPSCALE,
  VIDEO,
  WORKSHOP,
} from '../../shared/contract.js'
import { styleLoraCompatibility } from '../../shared/game-styles.js'
import {
  applyRuntimeSizePolicy,
  generationRatioIdOf,
  generationTierIdForSize,
  normalizeGenerationSize,
} from '../../shared/generation-size.js'
import { hiresFixBaseSize, normalizeHiresFix } from '../../shared/hires-fix.js'
import {
  cloudPresetOfConfig,
  imageApiVendorOf,
  parseCloudPresetId,
} from '../../shared/image-providers.js'
import { localGpuAssetOf } from '../../shared/local-gpu-assets.js'
import { familiesCompatible } from '../../shared/lora-card.js'
import { promptMaxCharsOf } from '../../shared/models-guide.js'
import { FULL_VARIANT_ID, resolveVariant, validateVariantSampling } from '../../shared/variants.js'
import { normalizeSaladSelection } from '../../shared/salad-preflight.js'
import { resolveV2aAudioConfig, V2A_AUDIO_PRESETS } from '../../shared/video-audio.js'
import { normalizeVastOfferSelection } from '../../shared/vast-preflight.js'
import { evaluateWorkshopCompute, workshopCloudProvider, workshopComputeProfileOf } from '../../shared/workshop-compute.js'
import { normalizeSaveTo, workspaceRoot } from '../paths.js'
import { presetById } from '../presets.js'
import { isCloudApiProvider, } from '../providers/index.js'
import {
  resolveHostRuntimePlan,
} from '../runtime-plans.js'
import {
  nominalVideoSize,
  pickVideoRatio,
} from '../video-api.js'
import { isoNow, } from './errors.js'
import { photoRetouchOf, providerGateOf, } from './protocol.js'
import {
  clampInt,
  clampNumber,
  normalizeControl,
  normalizeDimension,
  normalizeLoraRequest,
  normalizeMesh3dRequest,
  normalizeMesh3dPaintRequest,
  normalizeReference,
  normalizeReferences,
  normalizeSpatial3dgsRequest,
  normalizeTool,
  normalizeUpscaleRequest,
  normalizeWorkshopOp,
  WORKSHOP_TOOLS,
} from './validator.js'

/**
 * 归一化并校验自托管开源视频的 LoRA 槽位（支持扁平数组、`{ highNoise, lowNoise }` 双槽或 `styleLora.dual`）。
 * 底座家族不兼容时直接硬拦截，防止把 SDXL / FLUX LoRA 混挂到 Wan 2.2。
 */
function normalizeNativeVideoLoras(request, preset) {
  const maxPerStage = VIDEO.native.maxLorasPerStage
  const raw = request.loras
  const highNoise = []
  const lowNoise = []

  const pushEntry = (target, entry, stageLabel) => {
    if (!entry || typeof entry !== 'object') return null
    const family = String(entry.family || entry.card?.family || '').trim()
    if (family && preset?.family && !familiesCompatible(family, preset.family)) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `${stageLabel} LoRA「${entry.name || entry.id || '未命名'}」属于 ${family} 架构，与 ${preset.label}（${preset.family}）不兼容`,
      }
    }
    const rawScale = Number(entry.scale ?? entry.weight ?? 1)
    const scale = Number.isFinite(rawScale) ? Math.max(-4, Math.min(4, rawScale)) : 1
    const cleaned = {
      name: String(entry.name || entry.id || entry.weightFile || 'lora').trim(),
      scale,
      ...(entry.path ? { path: String(entry.path).trim() } : {}),
      ...(entry.url ? { url: String(entry.url).trim() } : {}),
      ...(entry.repo ? { repo: String(entry.repo).trim() } : {}),
      ...(entry.file || entry.weightFile
        ? { file: String(entry.file || entry.weightFile).trim() }
        : {}),
      ...(entry.sha256 ? { sha256: String(entry.sha256).trim() } : {}),
      nsfw: Boolean(entry.nsfw || entry.card?.nsfw),
    }
    if (!cleaned.path && !cleaned.url && !cleaned.repo) return null
    target.push(cleaned)
    return null
  }

  if (Array.isArray(raw)) {
    for (const item of raw) {
      const stage = String(item?.stage || '')
        .trim()
        .toLowerCase()
      const err =
        stage === 'low' || stage === 'low_noise' || stage === 'lownoise'
          ? pushEntry(lowNoise, item, 'Low-Noise')
          : pushEntry(highNoise, item, 'High-Noise')
      if (err) return err
    }
  } else if (raw && typeof raw === 'object') {
    const hi = Array.isArray(raw.highNoise)
      ? raw.highNoise
      : Array.isArray(raw.high_noise)
        ? raw.high_noise
        : []
    const lo = Array.isArray(raw.lowNoise)
      ? raw.lowNoise
      : Array.isArray(raw.low_noise)
        ? raw.low_noise
        : []
    for (const item of hi) {
      const err = pushEntry(highNoise, item, 'High-Noise')
      if (err) return err
    }
    for (const item of lo) {
      const err = pushEntry(lowNoise, item, 'Low-Noise')
      if (err) return err
    }
  } else if (
    request.styleLora &&
    typeof request.styleLora === 'object' &&
    request.styleLora.id !== 'none'
  ) {
    const dual = request.styleLora.dual
    if (dual && typeof dual === 'object') {
      if (dual.highNoise) {
        const err = pushEntry(highNoise, dual.highNoise, 'High-Noise')
        if (err) return err
      }
      if (dual.lowNoise) {
        const err = pushEntry(lowNoise, dual.lowNoise, 'Low-Noise')
        if (err) return err
      }
    } else {
      const err = pushEntry(highNoise, request.styleLora, 'High-Noise')
      if (err) return err
    }
  }

  if (highNoise.length > maxPerStage || lowNoise.length > maxPerStage) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `每个专家槽位最多挂载 ${maxPerStage} 个 LoRA（当前 High=${highNoise.length} / Low=${lowNoise.length}）`,
    }
  }
  return { ok: true, loras: { highNoise, lowNoise } }
}

/**
 * 归一化并校验自托管开源视频的自定义同架构底模覆盖（Custom Checkpoint Override）。
 *
 * 允许用户针对 High-Noise / Low-Noise 专家槽指定社区微调/合并版 GGUF 或 FP8/BF16 safetensors，
 * 同样执行架构家族兼容校验，防止把 SDXL / FLUX / LTX 底模混用到 Wan 2.2。
 */
function normalizeNativeVideoCheckpoints(request, preset) {
  const raw = request.checkpoints
  if (!raw || typeof raw !== 'object') return { ok: true, checkpoints: null }

  const normalizeSlot = (entry, stageLabel) => {
    if (!entry || typeof entry !== 'object') return { ok: true, value: null }
    const family = String(entry.family || entry.card?.family || '').trim()
    if (family && preset?.family && !familiesCompatible(family, preset.family)) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `${stageLabel} 自定义底模「${entry.name || entry.id || '未命名'}」属于 ${family} 架构，与 ${preset.label}（${preset.family}）不兼容`,
      }
    }
    const cleaned = {
      name: String(entry.name || entry.id || entry.file || entry.weightFile || 'checkpoint').trim(),
      ...(entry.path ? { path: String(entry.path).trim() } : {}),
      ...(entry.url ? { url: String(entry.url).trim() } : {}),
      ...(entry.repo ? { repo: String(entry.repo).trim() } : {}),
      ...(entry.file || entry.weightFile
        ? { file: String(entry.file || entry.weightFile).trim() }
        : {}),
      ...(entry.sha256 ? { sha256: String(entry.sha256).trim() } : {}),
      nsfw: Boolean(entry.nsfw || entry.card?.nsfw),
    }
    if (!cleaned.path && !cleaned.url && !cleaned.repo) return { ok: true, value: null }
    return { ok: true, value: cleaned }
  }

  const hiRaw = raw.highNoise ?? raw.high_noise ?? null
  const loRaw = raw.lowNoise ?? raw.low_noise ?? null
  const hiRes = normalizeSlot(hiRaw, 'High-Noise')
  if (!hiRes.ok) return hiRes
  const loRes = normalizeSlot(loRaw, 'Low-Noise')
  if (!loRes.ok) return loRes

  if (!hiRes.value && !loRes.value) return { ok: true, checkpoints: null }
  return {
    ok: true,
    checkpoints: {
      ...(hiRes.value ? { highNoise: hiRes.value } : {}),
      ...(loRes.value ? { lowNoise: loRes.value } : {}),
    },
  }
}

/**
 * 归一化并校验离线 Video-to-Audio (V2A) 拟音/配音后处理参数（MMAudio）。
 * 支持可选自定义无审查 V2A checkpoint（本地路径 / URL / HF repo+file）。
 */
function normalizeNativeVideoAudio(request) {
  const raw = request.videoAudio ?? request.audio
  if (!raw || typeof raw !== 'object') return { ok: true, audio: null }
  if (raw.enabled !== true) return { ok: true, audio: null }

  const backend = String(raw.backend || 'mmaudio').trim().toLowerCase()
  if (backend !== 'mmaudio') {
    return {
      ok: false,
      code: 'invalid_request',
      message: `不支持的视频配音后端「${backend}」（目前支持 mmaudio）`,
    }
  }
  const variant = String(raw.variant || 'large_44k_v2').trim()
  const allowedVariants = ['small_16k', 'small_44k', 'medium_44k', 'large_44k', 'large_44k_v2']
  if (!allowedVariants.includes(variant)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `videoAudio.variant=${variant} 不受支持（支持 ${allowedVariants.join(', ')}）`,
    }
  }

  let checkpoint = null
  const rawCkpt = raw.checkpoint
  if (rawCkpt && typeof rawCkpt === 'object') {
    const cleaned = {
      name: String(rawCkpt.name || rawCkpt.file || 'v2a-checkpoint').trim(),
      ...(rawCkpt.path ? { path: String(rawCkpt.path).trim() } : {}),
      ...(rawCkpt.url ? { url: String(rawCkpt.url).trim() } : {}),
      ...(rawCkpt.repo ? { repo: String(rawCkpt.repo).trim() } : {}),
      ...(rawCkpt.file ? { file: String(rawCkpt.file).trim() } : {}),
      ...(rawCkpt.sha256 ? { sha256: String(rawCkpt.sha256).trim() } : {}),
      nsfw: Boolean(rawCkpt.nsfw),
    }
    if (cleaned.path || cleaned.url || cleaned.repo) {
      checkpoint = cleaned
    }
  }

  const requestedPreset = String(raw.preset || '').trim().toLowerCase()
  if (requestedPreset && !V2A_AUDIO_PRESETS.some((item) => item.id === requestedPreset)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `videoAudio.preset=${requestedPreset} 不受支持（支持 ${V2A_AUDIO_PRESETS.map((item) => item.id).join(', ')}）`,
    }
  }
  const resolved = resolveV2aAudioConfig({
    preset: requestedPreset,
    variant,
    checkpoint,
    negativePrompt: String(raw.negativePrompt || raw.negative_prompt || '').trim(),
  })

  const stepsRaw = raw.steps != null ? Number(raw.steps) : 25
  const steps = Number.isInteger(stepsRaw) ? Math.min(50, Math.max(4, stepsRaw)) : 25
  const cfgRaw = raw.cfgStrength ?? raw.cfg_strength ?? 4.5
  const cfgStrength = Number.isFinite(Number(cfgRaw))
    ? Math.round(Math.min(10, Math.max(1, Number(cfgRaw))) * 100) / 100
    : 4.5
  const rawSeed = raw.seed
  const seed =
    Number.isInteger(rawSeed) && rawSeed >= 0 && rawSeed <= 2147483647 ? rawSeed : null

  return {
    ok: true,
    audio: {
      enabled: true,
      backend,
      preset: resolved.preset,
      variant: resolved.variant,
      prompt: String(raw.prompt || '').trim().slice(0, 500),
      negativePrompt: resolved.negativePrompt.slice(0, 300),
      steps,
      cfgStrength,
      ...(seed !== null ? { seed } : {}),
      ...(resolved.checkpoint ? { checkpoint: resolved.checkpoint } : {}),
    },
  }
}

/**
 * 公共视频提交校验（WP4）：同时服务商业 API 视频与自托管开源视频预设。
 */
export function validateVideoSubmission({
  queue,
  preset,
  request,
  tool,
  prompt,
  saveTo,
  seed,
  isCloud,
}) {
  const unsupportedCode = isCloud ? 'video_api_unsupported' : 'invalid_request'
  if (tool === 'outpaint') {
    return {
      ok: false,
      code: isCloud ? 'image_api_unsupported' : 'invalid_request',
      message: '视频模型不支持扩图：请切换到支持扩图的图像模型',
    }
  }
  if (request.reference !== undefined && request.reference !== null && request.reference !== '') {
    return {
      ok: false,
      code: unsupportedCode,
      message: '视频生成请用参考图槽位（首帧 / 尾帧），不支持单图垫图与重绘蒙版',
    }
  }
  const referencesResult = normalizeReferences(request.references)
  if (!referencesResult.ok) {
    queue.log.info(
      `enqueue_rejected code=${referencesResult.code} tool=video presetId=${preset.id} pending=${queue.pending.length}`,
    )
    return referencesResult
  }
  const references = referencesResult.value || []
  const video = preset.video || {}
  const maxReferences = Math.max(0, Number(video.maxReferences) || 0)
  if (references.length > maxReferences) {
    return {
      ok: false,
      code: unsupportedCode,
      message:
        maxReferences === 0
          ? '该视频模型不支持参考图：请改用支持首帧的模型，或移除参考图后做文生视频'
          : `该视频模型最多 ${maxReferences} 张参考图（首帧 / 尾帧），当前提交了 ${references.length} 张`,
    }
  }
  if (video.supportsFirstFrame !== true && references.length > 0) {
    return {
      ok: false,
      code: unsupportedCode,
      message: '该视频模型只支持文生视频：请移除参考图，或改用支持首帧的模型',
    }
  }

  const resolution =
    Array.isArray(video.resolutions) && video.resolutions.length > 0
      ? video.resolutions.includes(request.resolution)
        ? request.resolution
        : video.defaultResolution || video.resolutions[0]
      : null
  const requestedRatio =
    typeof request.ratio === 'string' &&
    Array.isArray(video.ratios) &&
    video.ratios.includes(request.ratio)
      ? request.ratio
      : ''
  const ratio =
    requestedRatio ||
    pickVideoRatio(video.ratios, request.width, request.height, video.defaultRatio)
  const rawSize = nominalVideoSize(ratio, resolution || (isCloud ? '768p' : '480p'))
  const presetStep = Number(preset.sizeStep || preset.sizeRange?.step || 0)
  const step = isCloud
    ? 1
    : Math.max(VIDEO.native.sizeStep, Number.isFinite(presetStep) && presetStep > 0 ? presetStep : 0)
  const maxWidth = isCloud ? rawSize.width : Math.floor(VIDEO.native.maxWidth / step) * step
  const maxHeight = isCloud ? rawSize.height : Math.floor(VIDEO.native.maxHeight / step) * step
  const minEdge = Math.ceil(256 / step) * step
  const width = Math.min(
    maxWidth,
    Math.max(minEdge, Math.round(rawSize.width / step) * step),
  )
  const height = Math.min(
    maxHeight,
    Math.max(minEdge, Math.round(rawSize.height / step) * step),
  )
  const duration =
    video.supportsDuration && video.duration
      ? clampInt(request.duration, video.duration.min, video.duration.max, video.duration.default)
      : null

  let videoSaveTo = saveTo
  if (request.saveTo !== undefined && request.saveTo !== null && request.saveTo !== '') {
    const normalizedVideoSaveTo = normalizeSaveTo(request.saveTo, { defaultExtension: 'mp4' })
    if (!normalizedVideoSaveTo.ok) return normalizedVideoSaveTo
    videoSaveTo = normalizedVideoSaveTo.relative
  }

  const baseParams = {
    prompt,
    negativePrompt: preset.supportsNegative
      ? typeof request.negativePrompt === 'string'
        ? request.negativePrompt.trim().slice(0, LIMITS.negativePrompt.maxChars)
        : ''
      : '',
    width,
    height,
    steps: 0,
    cfg: 0,
    seed,
    count: 1,
    duration,
    resolution,
    ratio,
  }

  if (isCloud) {
    return { ok: true, params: baseParams, references, saveTo: videoSaveTo }
  }

  // 自托管开源视频扩展校验：videoMode / videoFps / videoNumFrames / 双专家 LoRA。
  const allowedModes =
    Array.isArray(video.modes) && video.modes.length > 0 ? video.modes : VIDEO.native.modes
  const defaultMode = video.defaultMode || VIDEO.native.defaultMode
  const requestedMode =
    typeof request.videoMode === 'string' && request.videoMode.trim()
      ? request.videoMode.trim().toLowerCase()
      : defaultMode
  if (!allowedModes.includes(requestedMode)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `不支持的视频推理档位：${requestedMode}（支持 ${allowedModes.join(' / ')}）`,
    }
  }

  const fps = clampInt(
    request.videoFps ?? video.fps,
    VIDEO.native.fps.min,
    VIDEO.native.fps.max,
    video.fps || VIDEO.native.fps.default,
  )

  // LTX-2.5 NSFW 双路线：只对声明了 nsfwRoutes 的卡片放行，未声明的卡片收到该字段直接拒绝。
  const declaredRoutes = Array.isArray(video.nsfwRoutes) ? video.nsfwRoutes : []
  let nsfwRoute = null
  if (request.nsfwRoute !== undefined && request.nsfwRoute !== null && request.nsfwRoute !== '') {
    if (typeof request.nsfwRoute !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'nsfwRoute 必须是字符串' }
    }
    const requested = request.nsfwRoute.trim().toLowerCase()
    if (declaredRoutes.length === 0) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `该视频模型不支持 NSFW 路线切换：${preset.id}`,
      }
    }
    if (!declaredRoutes.includes(requested)) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `不支持的 NSFW 路线：${requested}（支持 ${declaredRoutes.join(' / ')}）`,
      }
    }
    nsfwRoute = requested
  } else if (declaredRoutes.length > 0) {
    nsfwRoute = video.defaultNsfwRoute || declaredRoutes[0]
  }

  const framesRule = VIDEO.native.numFrames
  // LTX-2.5 时序 VAE 压缩比为 8（要求 8k+1 帧），Wan / H3 为 4（4k+1 帧）。
  const frameStep = video.backend === 'ltx25' ? 8 : framesRule.step
  const maxAlignedFrames = Math.floor((framesRule.max - 1) / frameStep) * frameStep + 1
  const minAlignedFrames = Math.ceil((framesRule.min - 1) / frameStep) * frameStep + 1
  let numFrames
  if (
    request.videoNumFrames !== undefined &&
    request.videoNumFrames !== null &&
    request.videoNumFrames !== ''
  ) {
    const rawFrames = Number(request.videoNumFrames)
    if (
      !Number.isInteger(rawFrames) ||
      rawFrames < minAlignedFrames ||
      rawFrames > maxAlignedFrames ||
      (rawFrames - 1) % frameStep !== 0
    ) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `videoNumFrames=${request.videoNumFrames} 非法（须在 ${minAlignedFrames}..${maxAlignedFrames} 且满足 ${frameStep}k+1）`,
      }
    }
    numFrames = rawFrames
  } else if (Number.isFinite(duration)) {
    const approx = Math.round(duration * fps)
    const steps = Math.max(0, Math.round((approx - 1) / frameStep))
    numFrames = Math.min(maxAlignedFrames, Math.max(minAlignedFrames, steps * frameStep + 1))
  } else {
    numFrames = framesRule.default
  }

  const loraResult = normalizeNativeVideoLoras(request, preset)
  if (!loraResult.ok) return loraResult
  const checkpointResult = normalizeNativeVideoCheckpoints(request, preset)
  if (!checkpointResult.ok) return checkpointResult
  const audioResult = normalizeNativeVideoAudio(request)
  if (!audioResult.ok) return audioResult

  return {
    ok: true,
    params: {
      ...baseParams,
      videoMode: requestedMode,
      videoFps: fps,
      videoNumFrames: numFrames,
      ...(nsfwRoute ? { nsfwRoute } : {}),
      loras: loraResult.loras,
      ...(checkpointResult.checkpoints ? { checkpoints: checkpointResult.checkpoints } : {}),
      ...(typeof request.quantTier === 'string' && request.quantTier.trim()
        ? { quantTier: request.quantTier.trim().toLowerCase() }
        : {}),
      ...(audioResult.audio ? { videoAudio: audioResult.audio } : {}),
      privacyMode: request.privacyMode === true,
      nsfw: Boolean(
        request.nsfw ||
          nsfwRoute !== null ||
          loraResult.loras.highNoise.some((item) => item.nsfw) ||
          loraResult.loras.lowNoise.some((item) => item.nsfw) ||
          checkpointResult.checkpoints?.highNoise?.nsfw ||
          checkpointResult.checkpoints?.lowNoise?.nsfw ||
          audioResult.audio?.checkpoint?.nsfw,
      ),
    },
    references,
    saveTo: videoSaveTo,
  }
}

export async function submitPrepared(queue, request = {}, meta = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request))
    return { ok: false, code: 'invalid_request', message: '请求必须是对象' }
  const frozen = structuredClone(request)
  const provider =
    frozen.provider ??
    queue.options.getProvider?.() ??
    queue.options.provider ??
    queue.session.snapshot()?.provider ??
    'kaggle'
  if (!PROVIDER_IDS.includes(provider))
    return { ok: false, code: 'invalid_request', message: '未知算力来源' }
  if (provider === 'cloud-api' && !queue.paused) await queue.options.imageModelCatalog?.refresh()
  if (
    frozen.generationTier !== undefined ||
    frozen.runtimePlan !== undefined ||
    presetById(frozen.presetId ?? queue.defaultPreset).requiresRuntimePlan
  ) {
    const model = presetById(frozen.presetId ?? queue.defaultPreset)
    const environment = queue.paused
      ? queue.options.getRuntimeEnvironment?.(provider, model.id)
      : await queue.options.inspectRuntimeEnvironment?.(provider, model)
    if (queue.disposed)
      return { ok: false, code: 'invalid_request', message: '工作区已关闭，请重新提交任务' }
    return queue.submit({ ...frozen, provider }, { ...meta, runtimeEnvironment: environment })
  }
  return queue.submit(frozen, meta)
}

const CLIENT_REQUEST_TTL_MS = 60_000
const MAX_CLIENT_REQUEST_IDS = 200

function rememberClientRequest(queue, clientRequestId, jobId) {
  if (!clientRequestId || !jobId) return
  if (!(queue.recentClientRequests instanceof Map)) queue.recentClientRequests = new Map()
  const now = Date.now()
  for (const [key, entry] of queue.recentClientRequests) {
    if (now - entry.at > CLIENT_REQUEST_TTL_MS) queue.recentClientRequests.delete(key)
  }
  queue.recentClientRequests.set(clientRequestId, { jobId, at: now })
  while (queue.recentClientRequests.size > MAX_CLIENT_REQUEST_IDS) {
    const oldest = queue.recentClientRequests.keys().next().value
    if (oldest === undefined) break
    queue.recentClientRequests.delete(oldest)
  }
}

function findDeduplicatedJob(queue, clientRequestId) {
  if (!clientRequestId || !(queue.recentClientRequests instanceof Map)) return null
  const entry = queue.recentClientRequests.get(clientRequestId)
  if (!entry) return null
  if (Date.now() - entry.at > CLIENT_REQUEST_TTL_MS) {
    queue.recentClientRequests.delete(clientRequestId)
    return null
  }
  const existing = typeof queue.get === 'function' ? queue.get(entry.jobId) : null
  if (!existing) {
    queue.recentClientRequests.delete(clientRequestId)
    return null
  }
  return existing
}

export function submit(queue, request = {}, meta = {}) {
  if (!queue.staging && workspaceRoot(queue.ctx) !== queue.storeRoot) queue.switchWorkspace()
  const clientRequestId =
    typeof request?.clientRequestId === 'string' && request.clientRequestId.trim()
      ? request.clientRequestId.trim().slice(0, 128)
      : ''
  if (clientRequestId) {
    const existing = findDeduplicatedJob(queue, clientRequestId)
    if (existing) return { ok: true, job: existing, deduplicated: true }
  }
  const invalid = queue.validateScheduling(request)
  if (invalid) return invalid
  // Validate the request shape now; the actual upstream image is resolved before execution.
  const provider = request.provider ?? queue.options.getProvider?.() ?? queue.options.provider
  const prepared = request.inputBinding
    ? provider === 'cloud-api' && (!request.tool || request.tool === 'generate')
      ? { ...request, references: ['outputs/queue-binding/source.png'] }
      : { ...request, reference: { path: 'outputs/queue-binding/source.png', strength: 0.75 } }
    : request
  const result = queue.submitValidated(prepared, { ...meta, originalRequest: request })
  if (clientRequestId && result?.ok && result.job?.id) {
    rememberClientRequest(queue, clientRequestId, result.job.id)
  }
  return result
}

/**
 * 统一构造所有任务类型的基础调度与生命周期字段，避免多条工具分支各自拼装时遗漏公共字段。
 */
function buildBaseJob(queue, request, jobSource, fields) {
  return {
    id: `j_${randomBytes(4).toString('hex')}`,
    status: 'queued',
    stage: '排队中',
    createdAt: isoNow(),
    startedAt: null,
    finishedAt: null,
    seconds: null,
    sessionState: queue.session.snapshot().state,
    output: null,
    error: null,
    source: jobSource,
    autoStart: request.autoStart !== false,
    wakeIfStopped: request.wakeIfStopped === true
      || Boolean(normalizeVastOfferSelection(request.vastSelection))
      || Boolean(normalizeSaladSelection(request.saladSelection)),
    submittedAtMs: Date.now(),
    vastSelection: normalizeVastOfferSelection(request.vastSelection),
    saladSelection: normalizeSaladSelection(request.saladSelection),
    ...fields,
  }
}

export function submitValidated(queue, request = {}, meta = {}) {
  if (
    (request.generationTier !== undefined || request.runtimePlan !== undefined) &&
    request.presetId &&
    presetById(request.presetId).id !== request.presetId
  ) {
    return { ok: false, code: 'invalid_request', message: '未知模型，无法解析执行方案' }
  }
  const jobSource = meta?.source === 'mcp' ? 'mcp' : 'studio'
  const toolResult = normalizeTool(request.tool)
  if (!toolResult.ok) {
    queue.log.info(
      `enqueue_rejected code=${toolResult.code} tool=invalid pending=${queue.pending.length}`,
    )
    return toolResult
  }
  const tool = toolResult.tool
  const hiresFix = normalizeHiresFix(request.hiresFix)
  if (hiresFix && tool !== 'generate') {
    return { ok: false, code: 'invalid_request', message: 'Hires Fix 只支持普通出图' }
  }
  if (
    hiresFix &&
    ((request.reference && typeof request.reference === 'object' && request.reference.mask) ||
      (Array.isArray(request.references) && request.references.length > 0) ||
      request.control)
  ) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'Hires Fix 暂不支持蒙版、多图参考或 ControlNet；请使用单张整图',
    }
  }

  const prompt = typeof request.prompt === 'string' ? request.prompt.trim() : ''
  // 只有文生图要求提示词：高清放大没有提示词语义；扩图的提示词由客户端始终携带，
  // 但 Host 不把它当成硬门槛（远端 inpaint 只要求非空 prompt，空串会由远端拒绝）。
  if (tool === 'generate' && prompt.length === 0) {
    queue.log.info(
      `enqueue_rejected code=invalid_prompt promptLen=0 tool=${tool} pending=${queue.pending.length}`,
    )
    return { ok: false, code: 'invalid_prompt', message: 'prompt 不能为空' }
  }
  const promptMaxChars = promptMaxCharsOf(request.presetId ?? queue.defaultPreset)
  if (prompt.length > promptMaxChars) {
    queue.log.info(
      `enqueue_rejected code=invalid_prompt promptLen=${prompt.length} tool=${tool} pending=${queue.pending.length}`,
    )
    return { ok: false, code: 'invalid_prompt', message: `prompt 超过 ${promptMaxChars} 字符` }
  }
  if (queue.pending.length >= LIMITS.queue.maxPending) {
    queue.log.info(
      `enqueue_rejected code=queue_full promptLen=${prompt.length} tool=${tool} pending=${queue.pending.length}`,
    )
    return { ok: false, code: 'queue_full', message: '队列已满，请等待当前任务完成' }
  }

  // saveTo 的格式校验放在入队前（同步纯函数）：非法路径不占队列位置，
  // 调用方立刻拿到 invalid_path；符号链接逃逸检查留给落盘时的真实路径校验。
  let saveTo = null
  if (request.saveTo !== undefined && request.saveTo !== null && request.saveTo !== '') {
    const normalizedSaveTo = normalizeSaveTo(request.saveTo)
    if (!normalizedSaveTo.ok) {
      queue.log.info(
        `enqueue_rejected code=invalid_path saveToLen=${String(request.saveTo).length} pending=${queue.pending.length}`,
      )
      return normalizedSaveTo
    }
    saveTo = normalizedSaveTo.relative
  }

  if (request.provider !== undefined && !PROVIDER_IDS.includes(request.provider)) {
    return { ok: false, code: 'invalid_request', message: '未知算力来源' }
  }
  if (
    request.workshopCloudProvider !== undefined &&
    !['kaggle', 'colab', 'salad', 'private-worker'].includes(request.workshopCloudProvider)
  ) {
    return { ok: false, code: 'invalid_request', message: '未知工坊云端通道' }
  }
  const hostProvider =
    request.provider ??
    (typeof queue.options.getProvider === 'function'
      ? queue.options.getProvider()
      : queue.options.provider) ??
    queue.session.snapshot()?.provider ??
    'kaggle'
  const configuredWorkshopProvider =
    request.workshopCloudProvider ||
    (typeof queue.options.getWorkshopCloudProvider === 'function'
      ? queue.options.getWorkshopCloudProvider()
      : '')
  const configuredWorkshopProviders =
    typeof queue.options.getWorkshopConfiguredProviders === 'function'
      ? queue.options.getWorkshopConfiguredProviders()
      : []
  const activeSessionProvider = (() => {
    try {
      const snapshot = queue.session.snapshot()
      return ['provisioning', 'connecting', 'warming', 'ready', 'stopping'].includes(
        snapshot?.state,
      )
        ? snapshot.provider
        : ''
    } catch {
      return ''
    }
  })()
  const resolvedWorkshopProvider = workshopCloudProvider(
    ['cloud-api', 'local-gpu'].includes(hostProvider) ? '' : hostProvider,
    configuredWorkshopProvider,
    activeSessionProvider,
    configuredWorkshopProviders,
  )

  // ---- 商业 API（M3.5 生图 / M4.1 视频）----
  // 直达厂商端点：生图不接受蒙版 / 超分；ModelScope 的 FLUX.2 Klein 支持受控的
  // 绿边画布扩图，视频接受参考图槽位映射首帧 / 尾帧。能力不支持时在入队阶段就给出
  // 可执行提示（而不是提交后才 400，也不静默丢参数）。
  const workshopRequested = WORKSHOP_TOOLS.includes(tool)
  const localWorkshopRequested = workshopRequested && request.execution === 'local'
  const cloudWorkshopRequested = workshopRequested && request.execution !== 'local'
  const localWorkshopEngine =
    queue.options.localWorkshop ?? (tool === WORKSHOP.pbr.op ? queue.options.localPbr : null)
  if (localWorkshopRequested && typeof localWorkshopEngine?.run !== 'function') {
    return { ok: false, code: 'invalid_request', message: '本机 CUDA 执行器不可用，请切换云端。' }
  }
  if (
    isCloudApiProvider(hostProvider) &&
    !localWorkshopRequested &&
    !cloudWorkshopRequested &&
    tool !== MESH3D.op &&
    tool !== SPATIAL3DGS.op &&
    !WORKSHOP_TOOLS.includes(tool)
  ) {
    if (hiresFix) {
      return {
        ok: false,
        code: 'image_api_unsupported',
        message: '高清精修需要自部署 Diffusers Worker：商业 API 暂不支持两阶段 Hires Fix',
      }
    }
    if (tool !== 'generate' && tool !== 'outpaint') {
      return {
        ok: false,
        code: 'image_api_unsupported',
        message:
          '商业 API 目前只支持文生图 / 参考图编辑 / ModelScope 扩图 / 文生视频：高清放大请使用本机端侧或切换到 Kaggle / 私有 Worker',
      }
    }
    const config = queue.imageApiConfig()
    const cloudPreset = cloudPresetOfConfig(config, request.presetId)
    if (!cloudPreset) {
      return {
        ok: false,
        code: 'image_api_not_configured',
        message: '尚未配置商业 API 模型：请先在设置中配置服务商或自定义模型后再试',
      }
    }
    // 显式指定的云端预设必须真的按它执行：请求的是 A 厂商模型、但 A 没配 Key 时，
    // cloudPresetOfConfig 会回落到当前厂商的默认模型。静默换模型会让用户以为跑的是
    // 卡片上那张（例如 FLUX.1 dev），实际出了另一家的图，因此这里直接报配置缺失。
    const requestedCloud = parseCloudPresetId(request.presetId)
    if (requestedCloud && cloudPreset.cloud?.vendor !== requestedCloud.vendor) {
      const vendorLabel = imageApiVendorOf(requestedCloud.vendor)?.label ?? requestedCloud.vendor
      return {
        ok: false,
        code: 'image_api_not_configured',
        message: `尚未填写 ${vendorLabel} 的 API Key：请到 设置 → 云端算力 → 商业 API 配置后再试`,
      }
    }
    const vendorCall = queue.resolveCloudVendorCall(config, cloudPreset)
    if (queue.options.imageModelCatalog?.availability(cloudPreset)?.status === 'unavailable') {
      return {
        ok: false,
        code: cloudPreset.mediaType === 'video' ? 'video_api_unsupported' : 'image_api_unsupported',
        message: `${cloudPreset.label} 当前账号不可用或已被服务商停用，请刷新模型列表或切换其他可用模型`,
      }
    }
    if (!vendorCall.apiKey) {
      return {
        ok: false,
        code: 'image_api_not_configured',
        message: `尚未填写 ${vendorCall.vendorLabel} 的 API Key：请到 设置 → 云端算力 → 商业 API 配置后再试`,
      }
    }
    const seedInput = Number(request.seed)
    const cloudSeed =
      Number.isFinite(seedInput) && seedInput >= 0
        ? Math.round(seedInput) % LIMITS.seed.max
        : Math.floor(Math.random() * LIMITS.seed.max)

    // ---- 商业 API 视频（M4.1，共用公共校验 validateVideoSubmission）----
    if (cloudPreset.mediaType === 'video') {
      const checked = validateVideoSubmission({
        queue,
        preset: cloudPreset,
        request,
        tool,
        prompt,
        saveTo,
        seed: cloudSeed,
        isCloud: true,
      })
      if (!checked.ok) return checked
      const videoJob = buildBaseJob(queue, request, jobSource, {
        provider: hostProvider,
        tool: 'generate',
        mediaType: 'video',
        presetId: cloudPreset.id,
        params: checked.params,
        reference: null,
        references: checked.references.length > 0 ? [...checked.references] : null,
        saveTo: checked.saveTo,
        modelId: cloudPreset.repo,
      })
      queue.acceptJob(videoJob, meta.originalRequest ?? request)
      queue.trim()
      queue.log.info(
        `enqueue jobId=${videoJob.id} tool=video provider=cloud-api presetId=${cloudPreset.id} ` +
          `size=${checked.params.width}x${checked.params.height} duration=${checked.params.duration ?? 'fixed'} ` +
          `resolution=${checked.params.resolution} refs=${checked.references.length} promptLen=${prompt.length} ` +
          `pending=${queue.pending.length}`,
      )
      void queue.runNext()
      return { ok: true, job: queue.publicView(videoJob) }
    }

    // ---- 生图（M3.5 Phase A + 魔搭 Base64 参考图编辑 / 扩图）----
    const wantsReference =
      request.reference !== undefined && request.reference !== null && request.reference !== ''
    let cloudReference = null
    if (tool === 'outpaint') {
      if (Array.isArray(request.references) && request.references.length > 0) {
        return {
          ok: false,
          code: 'invalid_request',
          message: '扩图使用 reference.image 合成画布，不能再叠加 references 参考图列表',
        }
      }
      if (cloudPreset.cloud.supportsOutpaint !== true || !cloudPreset.cloud.outpaint) {
        return {
          ok: false,
          code: 'image_api_unsupported',
          message: `${cloudPreset.label || '当前云端模型'} 不支持在线扩图：请切换到 ModelScope · FLUX.2 Klein 4B 或开源自部署模型`,
        }
      }
      if (!wantsReference) {
        return {
          ok: false,
          code: 'invalid_request',
          message: '扩图需要前端合成的绿边画布（reference.image）',
        }
      }
      const referenceResult = normalizeReference(request.reference)
      if (!referenceResult.ok || !referenceResult.value?.imageB64) {
        return referenceResult.ok
          ? {
              ok: false,
              code: 'invalid_request',
              message: '扩图画布必须是 base64 图片（reference.image）',
            }
          : referenceResult
      }
      cloudReference = referenceResult.value
      if (cloudReference.maskB64) {
        return {
          ok: false,
          code: 'image_api_unsupported',
          message:
            'ModelScope 在线扩图不支持像素级蒙版：请使用绿边画布扩图，画笔重绘请切换到 GPU Worker',
        }
      }
      if (!cloudReference.sourcePath) {
        return {
          ok: false,
          code: 'invalid_request',
          message: '扩图需要 sourcePath 记录来源作品，版本树才能正确归组',
        }
      }
    } else if (wantsReference) {
      return {
        ok: false,
        code: 'image_api_unsupported',
        message: '云端 API 不支持单图垫图强度与局部重绘蒙版：请切换到开源自部署模型',
      }
    }
    const wantsReferences = Array.isArray(request.references) && request.references.length > 0
    let cloudReferences = null
    if (wantsReferences) {
      if (cloudPreset.supportsReference !== true) {
        return {
          ok: false,
          code: 'image_api_unsupported',
          message: `${cloudPreset.label || '当前云端模型'} 只支持纯文生图：参考图编辑请改选支持参考图的模型或开源自部署`,
        }
      }
      const referencesResult = normalizeReferences(request.references)
      if (!referencesResult.ok) {
        queue.log.info(
          `enqueue_rejected code=${referencesResult.code} tool=generate presetId=${cloudPreset.id} pending=${queue.pending.length}`,
        )
        return referencesResult
      }
      cloudReferences = referencesResult.value
    }
    const capabilities = cloudPreset.cloud
    const isOutpaint = tool === 'outpaint'
    const rangeOnlyCloudPreset = { ...cloudPreset, sizeVariants: undefined }
    const requestedCloudSize = normalizeGenerationSize(
      request.width,
      request.height,
      rangeOnlyCloudPreset,
    )
    const canonicalCloudSize = normalizeGenerationSize(
      requestedCloudSize.width,
      requestedCloudSize.height,
      cloudPreset,
    )
    const outpaintWidth = isOutpaint
      ? normalizeDimension(request.width, cloudPreset.size, {
          min: OUTPAINT.minEdge,
          max: OUTPAINT.maxEdge,
          step: LIMITS.width.step,
        })
      : canonicalCloudSize.width
    const outpaintHeight = isOutpaint
      ? normalizeDimension(request.height, cloudPreset.size, {
          min: OUTPAINT.minEdge,
          max: OUTPAINT.maxEdge,
          step: LIMITS.height.step,
        })
      : canonicalCloudSize.height
    if (isOutpaint && outpaintWidth * outpaintHeight > OUTPAINT.maxPixels) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `扩图画布超过 ${OUTPAINT.maxPixels} 像素上限（${outpaintWidth}×${outpaintHeight}）`,
      }
    }
    const triggerPrompt = OUTPAINT_ENGINE.prompt
    const cloudPrompt = isOutpaint
      ? (prompt ? `${triggerPrompt}, ${prompt}` : triggerPrompt).slice(0, LIMITS.prompt.maxChars)
      : prompt
    const cloudParams = {
      prompt: cloudPrompt,
      // 不支持负向词的模型显式记空串：meta 与界面都不展示一份从未生效的参数。
      negativePrompt: capabilities.supportsNegative
        ? typeof request.negativePrompt === 'string'
          ? request.negativePrompt.trim().slice(0, LIMITS.negativePrompt.maxChars)
          : ''
        : '',
      width: outpaintWidth,
      height: outpaintHeight,
      ...(!isOutpaint && capabilities.sizeMode === 'fixed'
        ? {
            requestedWidth: requestedCloudSize.width,
            requestedHeight: requestedCloudSize.height,
            requestedRatioId: generationRatioIdOf(
              requestedCloudSize.width,
              requestedCloudSize.height,
            ),
            sizeTierId: generationTierIdForSize(
              requestedCloudSize.width,
              requestedCloudSize.height,
              rangeOnlyCloudPreset,
              { availableOnly: true },
            ),
          }
        : {}),
      steps:
        !isOutpaint && capabilities.supportsSteps
          ? clampInt(request.steps, LIMITS.steps.min, LIMITS.steps.max, cloudPreset.steps)
          : 0,
      cfg:
        !isOutpaint && capabilities.supportsGuidance
          ? clampNumber(request.cfg, LIMITS.cfg.min, LIMITS.cfg.max, cloudPreset.cfg)
          : 0,
      seed: cloudSeed,
      count: isOutpaint
        ? 1
        : clampInt(request.count, LIMITS.count.min, cloudPreset.cloud.maxCount, LIMITS.count.min),
    }
    if (isOutpaint) {
      cloudParams.reference = {
        sourcePath: cloudReference.sourcePath,
        ...(cloudReference.outpaintContent
          ? { outpaintContent: cloudReference.outpaintContent }
          : {}),
      }
    }
    const cloudJob = buildBaseJob(queue, request, jobSource, {
      provider: hostProvider,
      tool: isOutpaint ? 'outpaint' : 'generate',
      mediaType: 'image',
      presetId: cloudPreset.id,
      params: cloudParams,
      reference: cloudReference,
      references: cloudReferences,
      saveTo,
      modelId: cloudPreset.repo,
    })
    queue.acceptJob(cloudJob, meta.originalRequest ?? request)
    queue.trim()
    queue.log.info(
      `enqueue jobId=${cloudJob.id} tool=${cloudJob.tool} provider=cloud-api presetId=${cloudPreset.id} ` +
        `size=${cloudParams.width}x${cloudParams.height} steps=${cloudParams.steps} count=${cloudParams.count} ` +
        `promptLen=${prompt.length} pending=${queue.pending.length}`,
    )
    void queue.runNext()
    return { ok: true, job: queue.publicView(cloudJob) }
  }

  // ---- 图生 3D（M4.4a：tool = mesh3d）----
  //
  // 与高清放大同构：固定 1 个产物、无 prompt / 预设 / 蒙版语义，只把「源图 + 3D 模型
  // + 目标面数」交给远端 daemon。区别是产物是一个二进制 `.glb`（不是图片），因此 job
  // 里多带 `mediaType: 'mesh3d'`，落盘时写 `01.glb` 与 mesh 统计。
  // 云 API / 本机的拒绝已在上面的来源门控里给出。
  if (tool === MESH3D.op) {
    const mesh = normalizeMesh3dRequest({ ...request, tool })
    if (!mesh.ok) {
      queue.log.info(
        `enqueue_rejected code=${mesh.code} tool=mesh3d pending=${queue.pending.length}`,
      )
      return mesh
    }
    // 公开视图只暴露源图出处（工作区相对路径）与网格参数，不暴露任何二进制。
    const meshParams = {
      prompt: '',
      negativePrompt: '',
      // 3D 产物没有像素尺寸：显式写 null，历史条目 / 舞台按「无宽高」处理。
      width: null,
      height: null,
      steps: 0,
      cfg: 0,
      // 种子参与采样器初始化：留空时在这里掷一次并固定下来，历史回看 / 重跑才能复现。
      seed: mesh.seed ?? Math.floor(Math.random() * MESH3D.seed.max),
      count: 1,
      targetFaces: mesh.targetFaces,
      texture: mesh.texture,
      resolution: mesh.resolution,
      // 与高清放大同形：sourcePath 用于产物 meta 的版本树溯源（3D 挂在源作品下）。
      reference: { sourcePath: mesh.reference.path || mesh.reference.sourcePath },
    }
    // 交付路径按 3D 补 .glb：入队前的通用归一默认补 .png，这里按媒体类型重算一次。
    let meshSaveTo = saveTo
    if (request.saveTo !== undefined && request.saveTo !== null && request.saveTo !== '') {
      const normalizedMeshSaveTo = normalizeSaveTo(request.saveTo, { defaultExtension: 'glb' })
      if (!normalizedMeshSaveTo.ok) return normalizedMeshSaveTo
      meshSaveTo = normalizedMeshSaveTo.relative
    }
    const meshJob = buildBaseJob(queue, request, jobSource, {
      creationProvider: hostProvider,
      provider: resolvedWorkshopProvider,
      tool: MESH3D.op,
      mediaType: 'mesh3d',
      // 3D 模型 id 不是扩散预设：presetById 会回落到默认预设（与 upscale / 工坊同处理），
      // meta.presetId 记录 3D 模型 id，供历史回看知道用了哪个模型。
      presetId: mesh.model,
      params: meshParams,
      // 内部源图（可能带 base64）：与工坊算子同形，执行阶段由 resolveReferencePayload
      // 统一读盘 / 校验体积与魔数。
      reference: {
        path: mesh.reference.path,
        imageB64: mesh.reference.imageB64,
        strength: 1,
      },
      references: null,
      // 3D 模型参数：远端载荷构造与执行分支都读这几个内部字段。
      mesh3dModel: mesh.model,
      mesh3dTargetFaces: mesh.targetFaces,
      mesh3dTexture: mesh.texture,
      mesh3dSeed: meshParams.seed,
      mesh3dResolution: mesh.resolution,
      // 补充视角只在模型声明支持时才会出现在这里（校验层已拒绝其余情况）。
      mesh3dViews: Array.isArray(mesh.views) && mesh.views.length > 0 ? mesh.views : null,
      execution: 'cloud',
      saveTo: meshSaveTo,
      modelId: mesh.modelRepo,
    })
    queue.acceptJob(meshJob, meta.originalRequest ?? request)
    queue.trim()
    queue.log.info(
      `enqueue jobId=${meshJob.id} tool=mesh3d model=${mesh.model} ` +
        `targetFaces=${mesh.targetFaces} texture=${mesh.texture} pending=${queue.pending.length}`,
    )
    void queue.runNext()
    return { ok: true, job: queue.publicView(meshJob) }
  }

  // ---- 单图 3DGS 视差（实验特性：tool = spatial3dgs）----
  if (tool === SPATIAL3DGS.op) {
    const spatial = normalizeSpatial3dgsRequest({ ...request, tool })
    if (!spatial.ok) {
      queue.log.info(
        `enqueue_rejected code=${spatial.code} tool=spatial3dgs pending=${queue.pending.length}`,
      )
      return spatial
    }
    const localEngine = queue.options.localWorkshop ?? null
    const localEngineAvailable = typeof localEngine?.run === 'function'
    let useLocal = false
    if (spatial.execution === 'local') {
      if (!localEngineAvailable) {
        return { ok: false, code: 'invalid_request', message: '本机 CUDA 执行器不可用，请切换云端。' }
      }
      useLocal = true
    } else if (spatial.execution === 'auto' && localEngineAvailable) {
      const hw = typeof queue.options.getHardwareSnapshot === 'function'
        ? queue.options.getHardwareSnapshot()
        : null
      if (hw) {
        const evaluated = evaluateWorkshopCompute(hw, { op: SPATIAL3DGS.op, model: spatial.model })
        useLocal = evaluated.localEligible === true
      } else if (hostProvider === 'local-gpu') {
        useLocal = true
      }
    }
    const spatialParams = {
      prompt: '',
      negativePrompt: '',
      width: null,
      height: null,
      steps: 0,
      cfg: 0,
      seed: 0,
      count: 1,
      format: spatial.format,
      precision: spatial.precision,
      reference: { sourcePath: spatial.reference.path || spatial.reference.sourcePath },
    }
    let spatialSaveTo = saveTo
    if (request.saveTo !== undefined && request.saveTo !== null && request.saveTo !== '') {
      const normalizedSaveTo = normalizeSaveTo(request.saveTo, { defaultExtension: spatial.format })
      if (!normalizedSaveTo.ok) return normalizedSaveTo
      spatialSaveTo = normalizedSaveTo.relative
    }
    const spatialJob = buildBaseJob(queue, request, jobSource, {
      creationProvider: hostProvider,
      provider: useLocal ? 'local-gpu' : resolvedWorkshopProvider,
      tool: SPATIAL3DGS.op,
      mediaType: 'spatial3dgs',
      presetId: spatial.model,
      params: spatialParams,
      reference: {
        path: spatial.reference.path,
        imageB64: spatial.reference.imageB64,
        strength: 1,
      },
      references: null,
      spatial3dgsModel: spatial.model,
      spatial3dgsFormat: spatial.format,
      spatial3dgsPrecision: spatial.precision,
      execution: useLocal ? 'local' : 'cloud',
      saveTo: spatialSaveTo,
      modelId: spatial.modelRepo,
    })
    queue.acceptJob(spatialJob, meta.originalRequest ?? request)
    queue.trim()
    queue.log.info(
      `enqueue jobId=${spatialJob.id} tool=spatial3dgs execution=${useLocal ? 'local' : 'cloud'} model=${spatial.model} format=${spatial.format} precision=${spatial.precision} pending=${queue.pending.length}`,
    )
    void queue.runNext()
    return { ok: true, job: queue.publicView(spatialJob) }
  }

  // ---- 已有网格贴 PBR（Phase 2：tool = mesh3d-paint）----
  //
  // 与 mesh3d 同构的独立分支：源图 + 已生成的 .glb 网格一起交给远端 Paint 段，
  // 产物仍是 1 个 .glb，落进同一套归档与版本树（sourceImage 指向源图，rootImage 继承根）。
  if (tool === MESH3D.paint.op) {
    const paint = normalizeMesh3dPaintRequest({ ...request, tool })
    if (!paint.ok) {
      queue.log.info(`enqueue_rejected code=${paint.code} tool=mesh3d-paint pending=${queue.pending.length}`)
      return paint
    }
    const paintParams = {
      prompt: '',
      negativePrompt: '',
      width: null,
      height: null,
      steps: 0,
      cfg: 0,
      seed: paint.seed ?? Math.floor(Math.random() * MESH3D.seed.max),
      count: 1,
      targetFaces: paint.targetFaces,
      texture: true,
      resolution: MESH3D.resolution,
      reference: { sourcePath: paint.reference.path || undefined },
    }
    let paintSaveTo = saveTo
    if (request.saveTo !== undefined && request.saveTo !== null && request.saveTo !== '') {
      const normalizedPaintSaveTo = normalizeSaveTo(request.saveTo, { defaultExtension: 'glb' })
      if (!normalizedPaintSaveTo.ok) return normalizedPaintSaveTo
      paintSaveTo = normalizedPaintSaveTo.relative
    }
    const paintJob = buildBaseJob(queue, request, jobSource, {
      creationProvider: hostProvider,
      provider: resolvedWorkshopProvider,
      tool: MESH3D.paint.op,
      mediaType: 'mesh3d',
      presetId: paint.model,
      params: paintParams,
      reference: { path: paint.reference.path, imageB64: paint.reference.imageB64, strength: 1 },
      references: null,
      mesh3dModel: paint.model,
      mesh3dTargetFaces: paint.targetFaces,
      mesh3dTexture: true,
      mesh3dSeed: paintParams.seed,
      mesh3dResolution: MESH3D.resolution,
      // 网格本体只在执行阶段进远端载荷，不写进 publicView。
      mesh3dPaintMeshB64: paint.meshB64,
      execution: 'cloud',
      saveTo: paintSaveTo,
      modelId: paint.modelRepo,
    })
    queue.acceptJob(paintJob, meta.originalRequest ?? request)
    queue.trim()
    queue.log.info(
      `enqueue jobId=${paintJob.id} tool=mesh3d-paint model=${paint.model} ` +
        `meshBytes=${Buffer.byteLength(paint.meshB64, 'base64')} pending=${queue.pending.length}`,
    )
    void queue.runNext()
    return { ok: true, job: queue.publicView(paintJob) }
  }

  // ---- 资产工坊 GPU 后处理（M4.2a / M4.2b：tool = remove-bg / pbr）----
  //
  // 与高清放大同构：固定 1 张、无 prompt / 预设 / 蒙版语义，只把「源图 + 工坊模型」交给
  // 远端 daemon。区别是 job 额外携带 workshopModel / workshopSteps，远端载荷里再带一份
  // `workshop: { model, steps }`（daemon 侧的模型白名单与步数钳制用它）。
  // 云 API 没有工坊算子：上面的 isCloudApiProvider 分支会以 image_api_unsupported 拒绝。
  if (WORKSHOP_TOOLS.includes(tool)) {
    const workshop = normalizeWorkshopOp({ ...request, tool })
    if (!workshop.ok) {
      queue.log.info(
        `enqueue_rejected code=${workshop.code} tool=${tool} pending=${queue.pending.length}`,
      )
      return workshop
    }
    if (localWorkshopRequested) {
      const profileInfo = workshopComputeProfileOf(tool, workshop.model)
      if (!profileInfo || profileInfo.tier !== 'hybrid-cuda') {
        return {
          ok: false,
          code: 'invalid_request',
          message: `工坊模型 ${workshop.model} 不支持本机 CUDA 执行，请切换云端。`,
        }
      }
    }
    const workshopReference = workshop.reference
    // 公开视图只暴露源图出处（工作区相对路径），不暴露任何二进制。
    const workshopParams = {
      prompt: workshop.options?.prompt || '',
      negativePrompt: '',
      width: workshop.width,
      height: workshop.height,
      // pbr 的采样步数（remove-bg 无采样语义，固定 0）；与远端载荷 workshop.steps 同值。
      steps: workshop.steps ?? 0,
      cfg: workshop.options?.cfg ?? 0,
      seed: workshop.options?.seed ?? 0,
      workshop: {
        tool,
        params:
          tool === WORKSHOP.relight.op
            ? {
                tab: 'cloud',
                lightX: workshop.options?.lightX ?? 0.42,
                lightY: workshop.options?.lightY ?? 0.3,
                lightZ: workshop.options?.lightZ ?? 0.42,
                lightColor: workshop.options?.lightColor ?? '#FFF4E0',
                preset: workshop.options?.preset ?? '',
                prompt: workshop.options?.prompt ?? '',
                cfg: workshop.options?.cfg ?? WORKSHOP.relight.cfg.default,
                steps: workshop.steps ?? WORKSHOP.relight.steps.default,
                seed: workshop.options?.seed ?? null,
              }
            : {},
      },
      count: 1,
      // 与高清放大同形：sourcePath 用于产物 meta 的版本树溯源（工坊产物挂在源作品下）。
      reference: {
        sourcePath: workshopReference.path,
      },
    }
    const workshopJob = buildBaseJob(queue, request, jobSource, {
      creationProvider: hostProvider,
      provider: localWorkshopRequested ? 'local-gpu' : resolvedWorkshopProvider,
      tool,
      // 工坊模型 id 不是扩散预设：presetById 会回落到默认预设（与 upscale 的处理一致），
      // meta.presetId 记录工坊模型 id，供历史回看知道用了哪个算子模型。
      presetId: workshop.model,
      params: workshopParams,
      // 内部源图（可能带 base64）：与 upscale 的 reference 同形，执行阶段由
      // resolveReferencePayload 统一读盘 / 校验体积与魔数。
      reference: {
        path: workshopReference.path,
        imageB64: workshopReference.imageB64,
        strength: 1,
      },
      references: null,
      // 工坊算子的模型与步数：远端载荷构造与执行分支（generate）都读这两个内部字段。
      workshopModel: workshop.model,
      workshopSteps: workshop.steps,
      workshopOptions: workshop.options,
      execution: localWorkshopRequested ? 'local' : 'cloud',
      saveTo,
      modelId: workshop.modelRepo,
    })
    queue.acceptJob(workshopJob, meta.originalRequest ?? request)
    queue.trim()
    queue.log.info(
      `enqueue jobId=${workshopJob.id} tool=${tool} model=${workshop.model} ` +
        `steps=${workshop.steps ?? 0} count=1 pending=${queue.pending.length}`,
    )
    void queue.runNext()
    return { ok: true, job: queue.publicView(workshopJob) }
  }

  // 参考图 / 源图预检：三类 tool 的规则不同，但都在入队前做（非法值不占队列位置），
  // 真正的文件读取与 base64 化留到执行阶段（画廊路径必须先通过 resolveOutputPath 的越界校验）。
  //
  // 原生参考生图（Phase C1）与单图垫图是两条互斥路径：`references` 只用于 generate，
  // 与 `reference` 同时出现直接 400（不挑一条静默忽略，避免用户以为用上了另一条）。
  const referencesResult = normalizeReferences(request.references)
  if (!referencesResult.ok) {
    queue.log.info(
      `enqueue_rejected code=${referencesResult.code} tool=${tool} references=invalid pending=${queue.pending.length}`,
    )
    return referencesResult
  }
  const references = referencesResult.value
  const controlResult = normalizeControl(request.control)
  if (!controlResult.ok) {
    queue.log.info(
      `enqueue_rejected code=${controlResult.code} tool=${tool} control=invalid pending=${queue.pending.length}`,
    )
    return controlResult
  }
  const control = controlResult.value
  if (control && tool !== 'generate') {
    return {
      ok: false,
      code: 'invalid_request',
      message: `control（ControlNet 结构控制）只支持普通出图（tool=generate），当前 tool=${tool}`,
    }
  }
  const hasReferenceField =
    request.reference !== undefined && request.reference !== null && request.reference !== ''
  if (control && (references || (hasReferenceField && tool !== 'generate'))) {
    queue.log.info(
      `enqueue_rejected code=invalid_request tool=${tool} control=mixed pending=${queue.pending.length}`,
    )
    return {
      ok: false,
      code: 'invalid_request',
      message:
        'ControlNet 只能与 SDXL 整图重绘组合，不能同时使用蒙版或原生多图参考',
    }
  }
  if (references && hasReferenceField) {
    queue.log.info(
      `enqueue_rejected code=invalid_request tool=${tool} references=mixed pending=${queue.pending.length}`,
    )
    return {
      ok: false,
      code: 'invalid_request',
      message:
        'references（模型原生参考图列表）与 reference（单图垫图 / 局部重绘）不能同时使用：二者是两条互斥路径',
    }
  }
  if (references && tool !== 'generate' && tool !== 'video') {
    queue.log.info(
      `enqueue_rejected code=invalid_request tool=${tool} references=unsupported_tool pending=${queue.pending.length}`,
    )
    return {
      ok: false,
      code: 'invalid_request',
      message: `references（模型原生参考图）只支持普通出图或视频首帧（tool=generate/video），当前 tool=${tool}`,
    }
  }

  let reference = null
  let upscaleExtent = { width: null, height: null }
  if (tool === 'upscale') {
    // 放大只接受一张源图（path 或 image），不接受蒙版；宽高按 UPSCALE.maxInputEdge 预检。
    const upscaleResult = normalizeUpscaleRequest(request)
    if (!upscaleResult.ok) {
      queue.log.info(
        `enqueue_rejected code=${upscaleResult.code} tool=upscale pending=${queue.pending.length}`,
      )
      return upscaleResult
    }
    reference = upscaleResult.reference
    upscaleExtent = { width: upscaleResult.width, height: upscaleResult.height }
  } else {
    const referenceResult = normalizeReference(request.reference)
    if (!referenceResult.ok) {
      queue.log.info(
        `enqueue_rejected code=${referenceResult.code} tool=${tool} img2img=1 pending=${queue.pending.length}`,
      )
      return referenceResult
    }
    reference = referenceResult.value
  }
  if (control && reference?.maskB64) {
    return { ok: false, code: 'invalid_request', message: 'ControlNet 不能与蒙版重绘同时使用' }
  }

  // 高清放大不走扩散预设：presetId / modelId 固定记超分模型标识（不进模型选择器）。
  const preset = tool === 'upscale' ? null : presetById(request.presetId ?? queue.defaultPreset)

  // ---- 自托管开源视频模型（WP4：mediaType === 'video'，走统一 tool='video' 协议）----
  if (preset && preset.mediaType === 'video') {
    const gate = providerGateOf(preset, hostProvider)
    if (gate) return gate
    const seedInput = Number(request.seed)
    const videoSeed =
      Number.isFinite(seedInput) && seedInput >= 0
        ? Math.round(seedInput) % LIMITS.seed.max
        : Math.floor(Math.random() * LIMITS.seed.max)
    const checked = validateVideoSubmission({
      queue,
      preset,
      request,
      tool,
      prompt,
      saveTo,
      seed: videoSeed,
      isCloud: false,
    })
    if (!checked.ok) return checked
    const videoJob = buildBaseJob(queue, request, jobSource, {
      provider: hostProvider,
      tool: 'video',
      mediaType: 'video',
      presetId: preset.id,
      params: checked.params,
      reference: null,
      references: checked.references.length > 0 ? [...checked.references] : null,
      saveTo: checked.saveTo,
      modelId: preset.id,
    })
    queue.acceptJob(videoJob, meta.originalRequest ?? request)
    queue.trim()
    queue.log.info(
      `enqueue jobId=${videoJob.id} tool=video provider=${hostProvider} presetId=${preset.id} ` +
        `mode=${checked.params.videoMode} size=${checked.params.width}x${checked.params.height} ` +
        `frames=${checked.params.videoNumFrames}@${checked.params.videoFps}fps refs=${checked.references.length} ` +
        `pending=${queue.pending.length}`,
    )
    void queue.runNext()
    return { ok: true, job: queue.publicView(videoJob) }
  }
  if (hiresFix && preset?.supportsHiresFix !== true) {
    return {
      ok: false,
      code: 'capability_missing',
      message: '当前模型不支持 Hires Fix：请切换到支持低强度图生图精修的模型',
    }
  }
  if (hiresFix && hostProvider === 'local-gpu') {
    return {
      ok: false,
      code: 'capability_missing',
      message: '本机 stable-diffusion.cpp 暂不支持两阶段 Hires Fix，请切换到云端 Diffusers Worker',
    }
  }
  const hiresBase =
    hiresFix && preset
      ? hiresFixBaseSize(request.width, request.height, {
          scale: hiresFix.scale,
          step: preset.sizeStep,
          min: preset.executionSizeRange?.min ?? preset.sizeRange?.min ?? LIMITS.width.min,
          max: Math.min(
            preset.executionSizeRange?.max ?? preset.sizeRange?.max ?? LIMITS.width.max,
            LIMITS.width.max,
          ),
          maxPixels:
            preset.executionSizeRange?.maxPixels ??
            preset.sizeRange?.maxPixels ??
            LIMITS.size.maxPixels,
        })
      : null
  const planned = resolveHostRuntimePlan(
    preset,
    {
      ...request,
      ...(hiresBase ? { width: hiresBase.width, height: hiresBase.height } : {}),
      operation:
        tool === 'outpaint'
          ? 'outpaint'
          : reference
              ? reference.maskB64
                ? 'inpaint'
                : 'img2img'
              : 'generate',
      referenceCount: references?.length ?? 0,
      adapters:
        request.lora && request.lora.id !== 'none'
          ? [request.lora.id || request.lora.assetId || request.lora.repo || 'custom']
          : [],
    },
    hostProvider,
    {
      ...(meta.runtimeEnvironment ??
        queue.options.getRuntimeEnvironment?.(hostProvider, preset?.id) ??
        {}),
      licenseAccepted: Boolean(queue.options.getHfToken?.()),
    },
  )
  if (!planned.ok) return planned
  const selectedVariantId = planned.binding?.legacyVariantId ?? request.variantId
  const localReferenceAsset =
    hostProvider === 'local-gpu' ? localGpuAssetOf(preset?.id, selectedVariantId) : null
  const localNativeReferencesSupported = localReferenceAsset?.supportsReference === true
  if (references && hostProvider === 'local-gpu' && !localNativeReferencesSupported) {
    queue.log.info(
      `enqueue_rejected code=capability_missing presetId=${preset?.id ?? 'none'} provider=local-gpu references=unsupported_model pending=${queue.pending.length}`,
    )
    return {
      ok: false,
      code: 'capability_missing',
      message: '当前本机模型不支持原生参考图；请切换模型或云端算力来源',
    }
  }
  if (
    references &&
    hostProvider === 'local-gpu' &&
    references.length > (localReferenceAsset?.maxReferences || LIMITS.referenceImages.maxCount)
  ) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `当前本机模型最多支持 ${localReferenceAsset.maxReferences} 张参考图`,
    }
  }
  // 算力来源能力位（模型资产可选 `providers`，如 9B 仅 Colab）：客户端模型卡与生成预检已先拦一次，
  // 这里补 Host 侧兜底——Agent 工具、旧客户端或直连 API 都不能绕过它，把注定 OOM 的任务送进远端。
  const localGpuPresets =
    typeof queue.options.getLocalGpuPresets === 'function' ? queue.options.getLocalGpuPresets() : []
  const providerGate = providerGateOf(preset, hostProvider, { localGpuPresets })
  if (providerGate) {
    queue.log.info(
      `enqueue_rejected code=${providerGate.code} presetId=${preset.id} provider=${hostProvider} ` +
        `required=${(preset.providers ?? []).join('|')} pending=${queue.pending.length}`,
    )
    return providerGate
  }
  // 精度档解析（Q-03）：显式 variantId 必须精确命中；`auto` 才按 provider 自动选；
  // 完全不传保持旧客户端满血行为。未知 / 当前来源不可用的档位在这里直接拒绝，
  // 不创建会话、不下载任何权重。
  const variant = preset ? resolveVariant(preset, selectedVariantId, hostProvider) : null
  if (variant && variant.ok === false) {
    queue.log.info(
      `enqueue_rejected code=${variant.code} presetId=${preset?.id ?? 'none'} provider=${hostProvider} ` +
        `variant=${String(request.variantId ?? '')} pending=${queue.pending.length}`,
    )
    return variant
  }
  if (tool !== 'upscale') {
    const sampling = validateVariantSampling(preset, variant, request)
    if (!sampling.ok) return sampling
  }
  // ControlNet 能力位：模型资产 `supportsControlNet` 是客户端与 Host 共用的能力位；
  // daemon 侧还有模型契约 + loader 白名单两层兜底（不信任客户端标记）。
  if (control && preset?.supportsControlNet !== true) {
    queue.log.info(
      `enqueue_rejected code=capability_missing presetId=${preset?.id ?? 'none'} control=unsupported_model pending=${queue.pending.length}`,
    )
    return {
      ok: false,
      code: 'capability_missing',
      message:
        '当前模型不支持 ControlNet 结构控制：请切换到 SDXL 模型（如 BigLust / WAI / RealVisXL）',
    }
  }
  if (control && reference && !['sdxl', 'sdxl-lora', 'sdxl-gguf'].includes(preset?.pipeline?.loader)) {
    return { ok: false, code: 'capability_missing', message: 'ControlNet 整图重绘组合仅支持 SDXL' }
  }
  if (control && reference && queue.session?.snapshot?.()?.state === 'ready'
    && queue.session.snapshot().provider === hostProvider && queue.remoteCapabilities()?.control_img2img !== true) {
    return { ok: false, code: 'capability_missing', message: '当前后端未上报 ControlNet 整图重绘组合能力，请更新或重新连接后端' }
  }
  if (
    control &&
    Array.isArray(preset?.controlNetModes) &&
    !preset.controlNetModes.includes(control.mode)
  ) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `当前模型的 ControlNet 不支持 ${control.mode} 模式（可用：${preset.controlNetModes.join(' / ')}）`,
    }
  }
  // 只有请求显式带 variantId（auto / full / 具体 id）才把精度写进产物；
  // 旧客户端完全不传时只按满血执行，不改变既有 meta / 画廊形状。
  const variantRecorded =
    Boolean(planned.binding) ||
    (typeof request.variantId === 'string' && request.variantId.trim() !== '') ||
    hostProvider === 'local-gpu'
  // 原生参考生图能力：模型资产 `supportsReference` 是客户端与 Host 共用的能力位；
  // daemon 侧还有一层 loader 白名单兜底（不信任客户端标记）。
  if (references && preset?.supportsReference !== true) {
    queue.log.info(
      `enqueue_rejected code=invalid_request presetId=${preset?.id ?? 'none'} references=unsupported_model pending=${queue.pending.length}`,
    )
    return {
      ok: false,
      code: 'invalid_request',
      message: '该模型不支持参考生图：请切换到支持原生参考图的模型（如 FLUX.2 Klein 4B）',
    }
  }
  // 专用 inpaint 权重（inpaintOnly）只能带蒙版使用：缺参考图或蒙版时直接拒，
  // 不占用队列与 GPU（daemon 侧还有一层同等语义的兜底）。
  if (preset && preset.inpaintOnly === true && !(reference && reference.maskB64)) {
    queue.log.info(
      `enqueue_rejected code=invalid_request inpaint_only=1 hasReference=${reference ? 1 : 0} pending=${queue.pending.length}`,
    )
    return {
      ok: false,
      code: 'invalid_request',
      message: '该模型只支持局部重绘：请先以此图重绘并涂抹蒙版',
    }
  }
  // 现代扩图（FLUX.2 Klein 4B + Outpaint LoRA，无蒙版绿边画布）走 referenceImages 通道，
  // 提交期提前按 referenceImages.maxBytes（4 MiB）卡一次，防止超大绿边画布打到远端才 400。
  const isModernOutpaint =
    tool === 'outpaint' &&
    preset?.id === OUTPAINT_ENGINE.presetId &&
    Boolean(reference?.imageB64) &&
    !reference?.maskB64
  if (isModernOutpaint && variant?.mode === 'quality') {
    return {
      ok: false,
      code: 'invalid_request',
      message: '当前扩图配方仅支持极速底座，请切换极速档后重试',
    }
  }
  if (
    isModernOutpaint &&
    Buffer.from(reference.imageB64, 'base64').length > LIMITS.referenceImages.maxBytes
  ) {
    const limitMb = Math.round((LIMITS.referenceImages.maxBytes / 1024 / 1024) * 10) / 10
    return {
      ok: false,
      code: 'invalid_request',
      message: `扩图画布超过 ${limitMb} MB 上限，请调小画幅后重试`,
    }
  }
  if (hostProvider === 'local-gpu' && tool === 'upscale') {
    queue.log.info(
      `enqueue_rejected code=capability_missing tool=upscale provider=local-gpu pending=${queue.pending.length}`,
    )
    return {
      ok: false,
      code: 'capability_missing',
      message: '本机 GPU 引擎暂不支持远端高清放大：请改用端侧放大，或切换到云端算力来源',
    }
  }
  // 锁定版 stable-diffusion.cpp 的 FLUX.2 Klein 配方支持 ref_images；其它本机权重
  // 不支持原生参考，绿画布扩图仍单独拒绝。
  if (hostProvider === 'local-gpu' && isModernOutpaint) {
    queue.log.info(
      `enqueue_rejected code=capability_missing tool=${tool} provider=local-gpu ` +
        `references=${references ? 'native' : 'none'} modernOutpaint=${isModernOutpaint ? 1 : 0} ` +
        `presetId=${preset?.id ?? 'none'} pending=${queue.pending.length}`,
    )
    return {
      ok: false,
      code: 'capability_missing',
      message: '本机 GPU 暂不支持绿画布扩图：请使用支持扩图的云端算力来源',
    }
  }

  const loraResult = normalizeLoraRequest(request.lora)
  if (!loraResult.ok) {
    queue.log.info(
      `enqueue_rejected code=${loraResult.code} tool=${tool} lora=invalid pending=${queue.pending.length}`,
    )
    return loraResult
  }
  let lora = loraResult.value
  if (lora?.source === 'local') {
    const imported = queue.options.loraStore?.resolve(lora.assetId)
    if (!imported)
      return { ok: false, code: 'invalid_request', message: '本地 LoRA 资产不存在，请重新导入' }
    lora = { ...imported, scale: lora.scale, trigger: lora.trigger }
    delete lora.path
  }
  if (lora && tool !== 'generate') {
    return {
      ok: false,
      code: 'invalid_request',
      message: `风格 LoRA 锁定只支持普通出图（tool=generate），当前 tool=${tool}`,
    }
  }
  const loraCompatibility = styleLoraCompatibility(
    lora,
    preset,
    hostProvider,
    variant?.mode || 'fast',
  )
  if (lora && !loraCompatibility.ok) {
    const reasonMessage =
      {
        local:
          '本地私有文件 LoRA 仅可用于本机 GPU；云端算力请粘贴 Civitai / HuggingFace / ModelScope 链接',
        provider: '商业云 API 暂不支持动态挂载自定义 LoRA，请切换至本机 GPU 或云端 GPU',
        needs_download: '该远端 LoRA 尚未下载到本机，请先在风格面板中点击「下载到本机」',
        family: '该 LoRA 与当前模型底座架构不匹配，请切换到对应架构的模型或更换 LoRA',
        mode: '该 LoRA 仅支持极速档位，请切回极速档或移除风格',
        asset_type: '该资源是底座模型（Checkpoint），不能作为 LoRA 加载；请从模型选择器选择它',
      }[loraCompatibility.reason] || 'LoRA 与当前底座或挡位不兼容，请选择对应模型的 LoRA'
    return {
      ok: false,
      code: 'invalid_request',
      message: reasonMessage,
    }
  }

  const seedInput = Number(request.seed)
  const seed =
    Number.isFinite(seedInput) && seedInput >= 0
      ? Math.round(seedInput) % LIMITS.seed.max
      : Math.floor(Math.random() * LIMITS.seed.max)

  let params
  if (tool === 'upscale') {
    // 放大没有 steps / cfg / seed 语义：params 里保留 0 供展示，count 固定 1 张。
    // width / height 是源图宽高（客户端带来，缺失时为 null，由远端解码后兜底）。
    params = {
      prompt,
      negativePrompt:
        typeof request.negativePrompt === 'string'
          ? request.negativePrompt.trim().slice(0, LIMITS.negativePrompt.maxChars)
          : '',
      width: upscaleExtent.width,
      height: upscaleExtent.height,
      steps: 0,
      cfg: 0,
      seed: 0,
      count: 1,
      reference: { sourcePath: reference.sourcePath, upscale: true },
    }
  } else {
    const bindingSampling = planned.binding?.sampling || null
    const fixedSteps =
      bindingSampling &&
      bindingSampling.stepRange == null &&
      Number.isFinite(Number(bindingSampling.steps))
        ? Number(bindingSampling.steps)
        : null
    const requestedSteps =
      fixedSteps !== null
        ? fixedSteps
        : request.steps == null || request.steps === ''
          ? (bindingSampling?.steps ?? variant?.steps ?? preset.steps)
          : request.steps
    const rangeOnlyPreset = { ...preset, sizeVariants: undefined }
    const planSizeRange = planned.binding?.requirements?.sizeRange ?? null
    const runtimeRangeOnlyPreset = applyRuntimeSizePolicy(rangeOnlyPreset, planSizeRange)
    const runtimePreset = applyRuntimeSizePolicy(preset, planSizeRange)
    const requestedGenerationSize = normalizeGenerationSize(
      request.width,
      request.height,
      runtimeRangeOnlyPreset,
      { hiresFix: Boolean(hiresFix) },
    )
    const generationSize = normalizeGenerationSize(
      requestedGenerationSize.width,
      requestedGenerationSize.height,
      runtimePreset,
      { hiresFix: Boolean(hiresFix) },
    )
    params = {
      prompt,
      negativePrompt:
        typeof request.negativePrompt === 'string'
          ? request.negativePrompt.trim().slice(0, LIMITS.negativePrompt.maxChars)
          : '',
      width: generationSize.width,
      height: generationSize.height,
      ...(generationSize.changed || requestedGenerationSize.changed
        ? {
            requestedWidth: requestedGenerationSize.width,
            requestedHeight: requestedGenerationSize.height,
            requestedRatioId: generationRatioIdOf(
              requestedGenerationSize.width,
              requestedGenerationSize.height,
            ),
            sizeTierId: generationTierIdForSize(
              requestedGenerationSize.width,
              requestedGenerationSize.height,
              runtimeRangeOnlyPreset,
              { availableOnly: true, allowHiresFix: Boolean(hiresFix) },
            ),
          }
        : {}),
      steps: clampInt(
        requestedSteps,
        LIMITS.steps.min,
        LIMITS.steps.max,
        variant?.steps ?? preset.steps,
      ),
      cfg: clampNumber(
        request.cfg == null || request.cfg === ''
          ? (bindingSampling?.cfg ?? variant?.cfg ?? preset.cfg)
          : request.cfg,
        LIMITS.cfg.min,
        LIMITS.cfg.max,
        variant?.cfg ?? preset.cfg,
      ),
      seed,
      count: clampInt(request.count, LIMITS.count.min, LIMITS.count.max, LIMITS.count.min),
      ...(photoRetouchOf(request.photoRetouch)
        ? { photoRetouch: photoRetouchOf(request.photoRetouch) }
        : {}),
    }
    // 公开视图只暴露参考图出处、强度与「是否带蒙版」，不暴露任何二进制
    // （/state 每 2 秒轮询一次；蒙版 base64 只留在内部 job.reference 里直到执行阶段）。
    if (reference) {
      // 扩图的参考图是前端合成的画布：image 来源没有工作区路径，改用客户端给的
      // sourcePath 记录被扩的原作品，版本树才能把扩图产物归组到来源作品。
      params.reference = {
        sourcePath: tool === 'outpaint' ? reference.sourcePath : reference.path,
        ...(isModernOutpaint ? {} : { strength: reference.strength }),
      }
      // 扩图内容框（原图在画布里的位置）只对 outpaint 有意义：其它 tool 一律忽略，
      // 公开视图只暴露这个小对象（0~1 归一化，客户端据此对齐「对比原图」拉帘）。
      if (tool === 'outpaint' && reference.outpaintContent) {
        params.reference.outpaintContent = reference.outpaintContent
      }
      if (reference.maskB64) params.reference.mask = true
    }
    // 原生参考生图：公开视图只暴露参考图出处（工作区相对路径），不暴露任何二进制；
    // 产物 meta 的 `referenceSources` 与 /history 透传都用这组路径。
    if (references) params.referenceSources = [...references]
    // ControlNet 结构控制：公开视图只暴露模式 / 强度 / 姿势标识与路径，不暴露控制图 base64。
    if (control) {
      params.control = {
        mode: control.mode,
        strength: control.strength,
        end: control.end,
        invert: control.invert,
        ...(control.imagePath ? { imagePath: control.imagePath } : {}),
        ...(control.poseId ? { poseId: control.poseId } : {}),
        ...(control.poseName ? { poseName: control.poseName } : {}),
        ...(control.poseAngle ? { poseAngle: control.poseAngle } : {}),
        ...(control.poseGroupKey ? { poseGroupKey: control.poseGroupKey } : {}),
        ...(control.adherence ? { adherence: control.adherence } : {}),
      }
    }
    if (lora) params.lora = { ...lora }
    if (hiresFix) params.hiresFix = { ...hiresFix }
  }

  const job = buildBaseJob(queue, request, jobSource, {
    runtimePlan: planned.binding ? structuredClone(planned.binding) : null,
    provider: hostProvider,
    // 请求类型：远端只认 generate / upscale，outpaint 在 Host 侧展开成普通 inpaint 请求。
    tool,
    presetId: tool === 'upscale' ? UPSCALE.id : preset.id,
    // 精度档（Q-04）：内部保存完整 variant pipeline 供 taskPayload 使用；
    // publicView 只暴露 id / precision / downloadGb / quantizationScheme，不暴露权重细节。
    variantId: variantRecorded ? (variant?.id ?? null) : null,
    precision: variantRecorded ? (variant?.precision ?? null) : null,
    downloadGb: variantRecorded ? (variant?.downloadGb ?? null) : null,
    quantizationScheme: variantRecorded ? (variant?.quantizationScheme ?? null) : null,
    variantPipeline:
      variantRecorded && variant && variant.id !== FULL_VARIANT_ID && variant.pipeline
        ? variant.pipeline
        : null,
    params,
    // 内部参考图（可能带 base64）；不进入 publicView，只用于执行阶段构造远端载荷。
    reference,
    // ControlNet 控制图（内部含 base64）：执行阶段读盘 / 解码一次，不进入 publicView。
    control,
    // 模型原生参考图（工作区相对路径数组）：执行阶段读盘并做成远端 referenceImages 载荷；
    // 与 reference 互斥，二者最多一个非空。
    references,
    // 工作区交付目标（已归一成 POSIX 相对路径）；null 表示只写 outputs 归档。
    saveTo,
    modelId: tool === 'upscale' ? UPSCALE.id : (planned.binding?.pipeline?.base ?? preset.repo),
  })

  queue.acceptJob(job, meta.originalRequest ?? request)
  queue.trim()
  // 只记 prompt 长度：提示词正文与 negativePrompt 正文不得进日志。
  queue.log.info(
    `enqueue jobId=${job.id} tool=${tool} presetId=${job.presetId} size=${params.width}x${params.height} ` +
      `variant=${job.variantId ?? 'full'} steps=${params.steps} count=${params.count} promptLen=${params.prompt.length} ` +
      `img2img=${reference ? 'on' : 'off'}${reference && tool !== 'upscale' ? ` strength=${reference.strength}` : ''} ` +
      `inpaint=${reference?.maskB64 ? 'on' : 'off'} references=${references ? references.length : 0} ` +
      `control=${control ? control.mode : 'off'} ` +
      `pending=${queue.pending.length}`,
  )
  void queue.runNext()
  return { ok: true, job: queue.publicView(job) }
}
