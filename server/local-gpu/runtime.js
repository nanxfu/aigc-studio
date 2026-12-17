/**
 * `sd-server`（stable-diffusion.cpp）本机进程托管。
 *
 * 职责边界：
 *  - 只管理一个本机 GPU 常驻进程；JobQueue 仍然串行，不会并发打爆显存；
 *  - 只绑定 127.0.0.1 + 随机端口，不向局域网暴露；
 *  - 进程异常退出最多自动重启 2 次，之后把错误留给 /health 让会话状态机收敛；
 *  - 退出顺序：取消在途任务 → 常规终止 → 3 秒后杀进程树；尽力而为，绝不阻塞应用退出；
 *  - 低优先级（BelowNormal）与 sd-server 自带的 weight TTL 共同降低桌面卡顿与常驻内存。
 *
 * @module server/local-gpu/runtime
 */

import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { promisify } from 'node:util'

import { benchmarkModelById, matchGpuProfile } from '../../shared/gpu-benchmark.js'
import { localGpuAssetOf, localGpuControlNetOf } from '../../shared/local-gpu-assets.js'
import { createLogger } from '../log.js'
import { isPlainObject } from '../utils/object.js'
import { isIntegratedGpuName, pickPreferredDevice, probeLocalGpu } from './probe.js'
import { localControlImg2imgEngineReady } from './controlnet.js'

const execFileAsync = promisify(execFile)
const defaultLog = createLogger({ scope: 'local-gpu' })

const START_TIMEOUT_MS = 60000
const HEALTH_TIMEOUT_MS = 4000
const MAX_RESTARTS = 2
const LOG_LIMIT = 500
const MIB = 1024 * 1024
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
/** sd-server 采样 / 张量加载的终端覆盖进度条（避免刷爆 2 MiB 的 host.log）。 */
const SD_PROGRESS_BAR_RE = /^\s*\|[=#>\-\s]{8,}\|\s*\d+\s*\/\s*\d+/
const SD_PROGRESS_RATE_RE = /\b\d+(?:\.\d+)?\s*(?:s\/it|it\/s|GB\/s|MB\/s|KB\/s)\b/i

export function isSdServerProgressNoise(rawLine) {
  const cleaned = String(rawLine ?? '').replace(ANSI_ESCAPE_RE, '').trim()
  if (!cleaned) return true
  return SD_PROGRESS_BAR_RE.test(cleaned) || (cleaned.startsWith('|') && SD_PROGRESS_RATE_RE.test(cleaned))
}
const ENCODER_PATH_KEYS = Object.freeze(['llmPath', 'llmVisionPath', 'clipLPath', 'clipGPath', 't5xxlPath', 'tokenizerPath'])

/** Above this area, move the text encoder execution backend to CPU before sampling. */
export const LOCAL_GPU_HIGH_RESOLUTION_PIXELS = 1_200_000

/** Pinned sd-server accepts the compatibility alias; modern syntax is `--backend te=cpu`. */
export function localGpuClipOnCpuConfigured(config = {}) {
  if (config?.clipOnCpu === true) return true
  const args = Array.isArray(config?.extraArgs) ? config.extraArgs : []
  return args.some((arg, index) => arg === '--clip-on-cpu'
    || (arg === '--backend' && /\bte\s*=\s*cpu\b/i.test(String(args[index + 1] ?? ''))))
}

/** 1024² 画幅下采样 / attention / 临时张量的保守显存余量。 */
export const LOCAL_GPU_ACTIVATION_BASE_MB = 384
/** 显存余量低于该比例时保持全速；超过后按 CPU offload / 磁盘换页降档。 */
export const LOCAL_GPU_VRAM_COMFORT_RATIO = 0.88
/** 超过该比例视为必须磁盘换页，否则会直接 OOM。 */
export const LOCAL_GPU_VRAM_TIGHT_RATIO = 1.1
/** 大内存核显放宽统一内存预算的最低整机内存门槛（24 GB）。 */
export const LOCAL_GPU_INTEGRATED_MIN_RAM_MB = 24 * 1024
/** 核显使用统一内存时至少为操作系统保留的空闲内存（4 GB）。 */
export const LOCAL_GPU_INTEGRATED_OS_RESERVE_MB = 4096
/** Windows 核显共享 GPU 内存池占整机内存的保守上限比例。 */
export const LOCAL_GPU_INTEGRATED_SHARE_RATIO = 0.55
/** 核显专用显存达到该阈值（6 GB）时才关闭 VAE 分块，避免小专用池在解码阶段突发 OOM。 */
export const LOCAL_GPU_INTEGRATED_NO_TILING_VRAM_MB = 6144

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/**
 * 画幅相关的激活 / 采样临时显存估算。1024² 为 384 MB，2048² 约 1.5 GB。
 * 纯函数，供启动预算与离线测试共用。
 */
export function activationOverheadBytes(width = 1024, height = 1024) {
  const pixels = Math.max(
    256 * 256,
    Math.min(4096 * 4096, Math.max(0, Number(width) || 0) * Math.max(0, Number(height) || 0) || 1024 * 1024),
  )
  const mb = Math.max(192, Math.round((LOCAL_GPU_ACTIVATION_BASE_MB * pixels) / (1024 * 1024)))
  return mb * MIB
}

/**
 * 模型启动显存预算。
 *
 * 优先使用 `gpu-benchmark` 的实测 / 字典档位（`ggufVramMb`），其次使用资产表的
 * `minVramMb`，最后才回落到「模型 + 编码器 + VAE + 画幅激活余量」公式。
 * 这样不会把 30 GB 的下载体积误当成常驻显存需求，也能覆盖未登记基准的新模型。
 */
export function localGpuBudgetOf({
  modelBytes = 0,
  encoderBytes = 0,
  vaeBytes = 0,
  controlNetBytes = 0,
  width = 1024,
  height = 1024,
  presetId = '',
  variantId = '',
  profile = null,
} = {}) {
  const basePresetId = String(presetId || '').split('::')[0]
  const activationBytes = activationOverheadBytes(width, height)
  const safeControlNetBytes = Math.max(0, Number(controlNetBytes) || 0)
  const weightBytes = Math.max(0, Number(modelBytes) || 0)
    + Math.max(0, Number(encoderBytes) || 0)
    + Math.max(0, Number(vaeBytes) || 0)
    + safeControlNetBytes
  const formulaBytes = weightBytes + activationBytes
  const benchmark = benchmarkModelById(basePresetId)
  const benchmarkMatched = Boolean(profile && ['measured', 'dictionary'].includes(String(profile.vramSource || '')))
  const benchmarkBytes = benchmarkMatched && Number(benchmark?.ggufVramMb) > 0
    ? Number(benchmark.ggufVramMb) * MIB
    : 0
  const asset = localGpuAssetOf(presetId, variantId)
  const assetBytes = Number(asset?.minVramMb) > 0 ? Number(asset.minVramMb) * MIB : 0
  const baseRequiredBytes = benchmarkBytes || assetBytes
  const requiredBytes = baseRequiredBytes ? baseRequiredBytes + safeControlNetBytes : formulaBytes
  return {
    modelBytes: Math.max(0, Number(modelBytes) || 0),
    encoderBytes: Math.max(0, Number(encoderBytes) || 0),
    vaeBytes: Math.max(0, Number(vaeBytes) || 0),
    controlNetBytes: safeControlNetBytes,
    activationBytes,
    weightBytes,
    formulaBytes,
    benchmarkBytes,
    assetBytes,
    requiredBytes,
    requirementSource: benchmarkBytes ? 'benchmark' : assetBytes ? 'asset' : 'formula',
    width,
    height,
    presetId: basePresetId,
    variantId,
  }
}

/**
 * 根据显存与模型预算决定 `--params-backend` / `--offload-to-cpu` / `--vae-tiling`。
 * 纯函数；显式用户配置在 `resolveLocalGpuTuning` 中覆盖这里的结果。
 */
export function decideLocalGpuTuning({
  budget = null,
  vramMb = null,
  vramFreeMb = null,
  systemRamMb = null,
  systemFreeMb = null,
  integrated = false,
  presetId = '',
  variantId = '',
  profile = null,
  config = {},
} = {}) {
  const resolvedBudget = budget ?? localGpuBudgetOf({
    modelBytes: config?.modelBytes,
    encoderBytes: config?.encoderBytes,
    vaeBytes: config?.vaeBytes,
    controlNetBytes: config?.controlNetPath ? config?.controlNetBytes : 0,
    width: config?.width ?? config?.generationWidth,
    height: config?.height ?? config?.generationHeight,
    presetId,
    variantId,
    profile,
  })
  const free = Number(vramFreeMb)
  const total = Number(vramMb)
  let availableMb = Number.isFinite(free) && free > 0
    ? free
    : Number.isFinite(total) && total > 0 ? total : 0
  let availableBytes = availableMb * MIB
  const requiredBytes = Math.max(0, Number(resolvedBudget.requiredBytes) || 0)
  let level = 'full'
  let paramsBackend = ''
  let offloadToCpu = false
  let vaeTiling = false
  if (integrated) {
    const ramMb = Number(systemRamMb)
    const freeRamMb = Number(systemFreeMb)
    const hasRichUnifiedRam = Number.isFinite(ramMb) && ramMb >= LOCAL_GPU_INTEGRATED_MIN_RAM_MB
    if (hasRichUnifiedRam && requiredBytes > 0) {
      const sharedCapMb = Math.round(ramMb * LOCAL_GPU_INTEGRATED_SHARE_RATIO)
      const freeCapMb = Number.isFinite(freeRamMb) && freeRamMb > 0
        ? Math.max(0, freeRamMb - LOCAL_GPU_INTEGRATED_OS_RESERVE_MB)
        : sharedCapMb
      const dedicatedMb = availableMb
      availableMb = Math.max(dedicatedMb, Math.min(sharedCapMb, freeCapMb))
      availableBytes = availableMb * MIB
      if (availableBytes > 0 && requiredBytes <= availableBytes * LOCAL_GPU_VRAM_COMFORT_RATIO) {
        level = 'integrated-full'
        paramsBackend = ''
        offloadToCpu = false
        vaeTiling = dedicatedMb < LOCAL_GPU_INTEGRATED_NO_TILING_VRAM_MB
      } else if (availableBytes > 0 && requiredBytes <= availableBytes * LOCAL_GPU_VRAM_TIGHT_RATIO) {
        level = 'integrated-cpu'
        paramsBackend = 'cpu'
        offloadToCpu = true
        vaeTiling = true
      } else {
        level = 'integrated'
        paramsBackend = 'disk'
        vaeTiling = true
      }
    } else {
      level = 'integrated'
      paramsBackend = 'disk'
      vaeTiling = true
    }
  } else if (!availableBytes) {
    level = 'unknown'
    paramsBackend = 'disk'
    vaeTiling = true
  } else if (requiredBytes > availableBytes * LOCAL_GPU_VRAM_TIGHT_RATIO) {
    level = 'disk'
    paramsBackend = 'disk'
    offloadToCpu = true
    vaeTiling = true
  } else if (requiredBytes > availableBytes * LOCAL_GPU_VRAM_COMFORT_RATIO) {
    level = 'balanced'
    paramsBackend = 'cpu'
    offloadToCpu = true
    vaeTiling = true
  }
  return {
    ...resolvedBudget,
    level,
    paramsBackend,
    offloadToCpu,
    vaeTiling,
    availableMb,
    availableBytes,
    ratio: availableBytes > 0 ? requiredBytes / availableBytes : null,
  }
}

/**
 * 合并显式配置、OOM 持久化覆盖与自动预算。
 *
 * 优先级：显式 `paramsBackend` / `vaeTiling` / `offloadToCpu`（含 extraArgs）>
 * `local-gpu.json` 中持久化的 `runtimeTuning` > 自动预算。
 */
export function resolveLocalGpuTuning({ config = {}, hardware = null, budget = null } = {}) {
  const safeHardware = isPlainObject(hardware) ? hardware : {}
  const presetId = config?.defaultPreset || config?.presetId || ''
  const variantId = config?.defaultVariantId || ''
  const auto = decideLocalGpuTuning({
    budget,
    vramMb: safeHardware.vramMb ?? config?.vramMb,
    vramFreeMb: safeHardware.vramFreeMb ?? config?.vramFreeMb,
    systemRamMb: safeHardware.systemRamMb ?? config?.systemRamMb,
    systemFreeMb: safeHardware.systemFreeMb ?? config?.systemFreeMb,
    integrated: safeHardware.isIntegrated === true || config?.isIntegrated === true,
    presetId,
    variantId,
    profile: safeHardware.profile ?? null,
    config,
  })
  const tuned = isPlainObject(config?.runtimeTuning) ? config.runtimeTuning : null
  const explicitParams = ['disk', 'cpu'].includes(config?.paramsBackend) ? config.paramsBackend : ''
  const explicitVae = typeof config?.vaeTiling === 'boolean' ? config.vaeTiling : null
  const explicitOffload = typeof config?.offloadToCpu === 'boolean' ? config.offloadToCpu : null
  const extraOffload = Array.isArray(config?.extraArgs) && config.extraArgs.includes('--offload-to-cpu')
  const tunedParams = ['disk', 'cpu'].includes(tuned?.paramsBackend) ? tuned.paramsBackend : ''
  const tunedVae = typeof tuned?.vaeTiling === 'boolean' ? tuned.vaeTiling : null
  const tunedOffload = typeof tuned?.offloadToCpu === 'boolean' ? tuned.offloadToCpu : null
  const paramsBackend = explicitParams || tunedParams || auto.paramsBackend
  const vaeTiling = explicitVae !== null ? explicitVae : tunedVae !== null ? tunedVae : auto.vaeTiling
  const offloadToCpu = explicitOffload !== null
    ? explicitOffload
    : extraOffload ? true : tunedOffload !== null ? tunedOffload : auto.offloadToCpu
  const source = explicitParams || explicitVae !== null || explicitOffload !== null || extraOffload
    ? 'explicit'
    : tuned ? 'runtime-tuning' : 'auto'
  return {
    ...auto,
    level: source === 'explicit' ? 'explicit' : tuned?.level || auto.level,
    paramsBackend,
    vaeTiling,
    offloadToCpu,
    source,
    auto,
    runtimeTuning: tuned,
  }
}

/**
 * OOM 降档梯度：VAE 分块 → CPU offload → 磁盘换页。已到顶返回 null。
 * 每次只前进一级，由 bridge 保证每个任务最多重试一次。
 */
export function nextOomTuning(current = {}) {
  const vaeTiling = current?.vaeTiling === true
  const paramsBackend = ['disk', 'cpu'].includes(current?.paramsBackend) ? current.paramsBackend : ''
  const offloadToCpu = current?.offloadToCpu === true
  const base = { paramsBackend, vaeTiling, offloadToCpu, source: 'oom-downgrade' }
  if (!vaeTiling) return { ...base, vaeTiling: true, level: 'vae-tiling' }
  if (!offloadToCpu) return { ...base, offloadToCpu: true, level: 'cpu-offload' }
  if (paramsBackend !== 'disk') return { ...base, paramsBackend: 'disk', level: 'disk-params' }
  return null
}

async function statBytes(filePath) {
  if (!filePath) return 0
  try {
    const info = await stat(filePath)
    return info.isFile() ? Number(info.size) || 0 : 0
  } catch {
    return 0
  }
}

/** 读取当前模型 / 编码器 / VAE 的实际字节数，生成启动预算输入。 */
export async function collectLocalGpuBudget(config, { profile = null } = {}) {
  const modelBytes = Number.isFinite(Number(config?.modelBytes)) && Number(config.modelBytes) > 0
    ? Number(config.modelBytes)
    : await statBytes(config?.modelPath)
  const encoderBytes = Number.isFinite(Number(config?.encoderBytes)) && Number(config.encoderBytes) > 0
    ? Number(config.encoderBytes)
    : (await Promise.all(ENCODER_PATH_KEYS.map((key) => statBytes(config?.[key]))))
      .reduce((sum, bytes) => sum + bytes, 0)
  const vaeBytes = Number.isFinite(Number(config?.vaeBytes)) && Number(config.vaeBytes) > 0
    ? Number(config.vaeBytes)
    : await statBytes(config?.vaePath)
  // ControlNet 只在当前启动配置实际挂载了 `--control-net` 时计入显存预算；
  // 常规文生图 / img2img 不加载 ControlNet（零常驻显存），避免把 8GB/12GB 显卡误判降档。
  const controlNetAsset = config?.controlNetPath
    ? localGpuControlNetOf(config?.defaultPreset || config?.presetId || '', config?.defaultVariantId || '')
    : null
  const controlNetBytes = config?.controlNetPath
    ? (Number.isFinite(Number(config?.controlNetBytes)) && Number(config.controlNetBytes) > 0
      ? Number(config.controlNetBytes)
      : (await statBytes(config.controlNetPath)) || Number(controlNetAsset?.bytes) || 0)
    : 0
  return localGpuBudgetOf({
    modelBytes,
    encoderBytes,
    vaeBytes,
    controlNetBytes,
    width: config?.width ?? config?.generationWidth,
    height: config?.height ?? config?.generationHeight,
    presetId: config?.defaultPreset || config?.presetId || '',
    variantId: config?.defaultVariantId || '',
    profile,
  })
}

/** 行缓冲日志环：Host 日志抽屉按游标增量读取。 */
class LineRing {
  constructor(limit = LOG_LIMIT) {
    this.limit = limit
    this.lines = []
    this.total = 0
    this.pending = ''
  }

  push(chunk) {
    const text = this.pending + String(chunk ?? '')
    const parts = text.split(/\r?\n/)
    this.pending = parts.pop() ?? ''
    for (const line of parts) {
      this.lines.push(line)
      this.total += 1
    }
    if (this.lines.length > this.limit) this.lines.splice(0, this.lines.length - this.limit)
  }

  flush() {
    if (!this.pending) return
    this.lines.push(this.pending)
    this.total += 1
    this.pending = ''
    if (this.lines.length > this.limit) this.lines.splice(0, this.lines.length - this.limit)
  }

  since(cursor = 0) {
    const value = Number(cursor)
    const start = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
    const base = this.total - this.lines.length
    const offset = Math.max(0, start - base)
    return { lines: this.lines.slice(offset), next: this.total }
  }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null) return true
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)
    const onExit = () => {
      clearTimeout(timer)
      resolve(true)
    }
    child.once('exit', onExit)
  })
}

async function setBelowNormal(pid, log) {
  if (process.platform !== 'win32' || !pid) return
  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)}).PriorityClass = 'BelowNormal'`],
      { timeout: 5000, windowsHide: true },
    )
  } catch (error) {
    log?.debug?.(`设置 BelowNormal 优先级失败（忽略）：${error?.message ?? error}`)
  }
}

async function killTree(child, log) {
  if (!child?.pid) return
  try {
    if (process.platform === 'win32') {
      await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        timeout: 8000,
        windowsHide: true,
      })
      return
    }
    child.kill('SIGKILL')
  } catch (error) {
    log?.debug?.(`结束 sd-server 进程树失败（忽略）：${error?.message ?? error}`)
  }
}

/**
 * 按模型体积 + 编码器 + VAE + 画幅激活余量生成启动参数（纯函数，离线测试直接断言）。
 *
 * - 模型能舒适放入可用显存：不额外降档；
 * - 略超显存：CPU offload + VAE 分块；
 * - 明显超显存：磁盘换页 + CPU offload + VAE 分块；
 * - 核显 / 显存未知：磁盘换页 + VAE 分块（与历史行为一致）。
 *
 * `config.paramsBackend` / `config.vaeTiling` / `config.offloadToCpu` 与
 * `extraArgs` 中的显式开关始终优先于自动预算和 OOM 持久化覆盖。
 */
export function buildServerArgs(config, { port, device = null, hardware = null, budget = null } = {}) {
  const limitSeconds = clampInt(config?.idleTimeoutSec, 60, 3600, 300)
  const threads = clampInt(config?.threads, 0, 128, 0)
  const vramMb = Number(hardware?.vramMb ?? config?.vramMb)
  const integrated = hardware?.isIntegrated === true
    || config?.isIntegrated === true
    || isIntegratedGpuName(hardware?.name || config?.gpuName || '')
  const resolvedBudget = budget ?? localGpuBudgetOf({
    modelBytes: config?.modelBytes,
    encoderBytes: config?.encoderBytes,
    vaeBytes: config?.vaeBytes,
    controlNetBytes: config?.controlNetPath ? config?.controlNetBytes : 0,
    width: config?.width ?? config?.generationWidth,
    height: config?.height ?? config?.generationHeight,
    presetId: config?.defaultPreset || config?.presetId || '',
    variantId: config?.defaultVariantId || '',
    profile: hardware?.profile ?? null,
  })
  const tuning = resolveLocalGpuTuning({
    config,
    hardware: { ...(isPlainObject(hardware) ? hardware : {}), vramMb, isIntegrated: integrated },
    budget: resolvedBudget,
  })
  const splitDiffusion = Boolean(
    config?.splitDiffusion === true
    || config?.llmPath
    || config?.clipLPath
    || config?.clipGPath
    || config?.t5xxlPath,
  )
  const args = [
    splitDiffusion ? '--diffusion-model' : '-m',
    config.modelPath,
    '--listen-ip',
    '127.0.0.1',
    '--listen-port',
    String(port),
    '--weight-residency-ttl',
    String(limitSeconds),
    '--log-level',
    'info',
  ]
  if (device?.id) args.push('--backend', String(device.id))
  if (tuning.paramsBackend) args.push('--params-backend', tuning.paramsBackend)
  if (config.vaePath) args.push('--vae', config.vaePath)
  if (config.taesdPath) args.push('--taesd', config.taesdPath, '--taesd-preview-only')
  if (config.loraDir) args.push('--lora-model-dir', config.loraDir, '--lora-apply-mode', 'auto')
  // 只有当前模型是 SDXL 且控制权重已下载时才把 ControlNet 挂到引擎上；常规出图
  // 不出现该参数（零常驻显存），切换模型 / 精度档时由 runtime 重建进程。
  const controlNet = localGpuControlNetOf(config?.defaultPreset || config?.presetId || '', config?.defaultVariantId || '')
  if (config.controlNetPath && controlNet) args.push('--control-net', config.controlNetPath)
  if (config.llmPath) args.push('--llm', config.llmPath)
  if (config.llmVisionPath) args.push('--llm_vision', config.llmVisionPath)
  if (config.clipLPath) args.push('--clip_l', config.clipLPath)
  if (config.clipGPath) args.push('--clip_g', config.clipGPath)
  if (config.t5xxlPath) args.push('--t5xxl', config.t5xxlPath)
  if (config.tokenizerPath) args.push('--tokenizer', config.tokenizerPath)
  const hasFaFlag = Array.isArray(config.extraArgs)
    && config.extraArgs.some((a) => a === '--diffusion-fa' || a === '--flash-attn' || a === '--fa')
  if (splitDiffusion && !hasFaFlag) {
    args.push('--diffusion-fa')
  }
  const hasOffloadFlag = Array.isArray(config.extraArgs) && config.extraArgs.includes('--offload-to-cpu')
  if (tuning.offloadToCpu && !hasOffloadFlag) args.push('--offload-to-cpu')
  if (config.clipOnCpu === true && !localGpuClipOnCpuConfigured({ extraArgs: config.extraArgs })) {
    args.push('--clip-on-cpu')
  }
  if (tuning.vaeTiling) {
    args.push('--vae-tiling')
    const hasTileSize = Array.isArray(config.extraArgs)
      && config.extraArgs.some((a) => a === '--vae-tile-size' || a === '--vae-relative-tile-size')
    const hasTileOverlap = Array.isArray(config.extraArgs)
      && config.extraArgs.includes('--vae-tile-overlap')
    // sd-server 默认 256x256 + 0.5 重叠会把 1360x760 切成 ~50 块，在核显上 VAE 解码耗时超 60s；
    // 非极端 disk 换页模式下改用 512x512 + 0.25 重叠，把块数降到 6~8 块同时保留分块防 OOM。
    if (tuning.level !== 'disk' && tuning.level !== 'unknown') {
      if (!hasTileSize) args.push('--vae-tile-size', '512x512')
      if (!hasTileOverlap) args.push('--vae-tile-overlap', '0.25')
    }
  }
  if (threads > 0) args.push('-t', String(threads))
  if (Array.isArray(config.extraArgs)) args.push(...config.extraArgs)
  return args
}

/**
 * 一个配置对应一个常驻进程；provider 重建不会重复拉起。
 */
export class LocalGpuRuntime {
  constructor(config, {
    log = defaultLog,
    statePath = '',
    probe = probeLocalGpu,
    env = process.env,
    startTimeoutMs = START_TIMEOUT_MS,
  } = {}) {
    this.config = config
    this.log = log
    this.statePath = statePath
    this.probe = probe
    this.env = env
    this.startTimeoutMs = startTimeoutMs
    this.child = null
    this.port = null
    this.baseUrl = ''
    this.status = 'idle'
    this.lastError = null
    this.gpu = null
    this.device = null
    this.hardware = null
    this.budget = null
    this.tuning = null
    this.devices = []
    this.startedAt = null
    this.restarts = 0
    this.startPromise = null
    this.restartTimer = null
    this.logs = new LineRing()
    this.stopping = false
    this.controlImg2img = false
    this.startupTimings = null
  }

  get alive() {
    return Boolean(this.child && this.child.exitCode === null)
  }

  get pid() {
    return this.child?.pid ?? null
  }

  appendLog(stream) {
    return (chunk) => {
      this.logs.push(chunk)
      for (const rawLine of String(chunk).split(/\r?\n/)) {
        const line = rawLine.replace(ANSI_ESCAPE_RE, '').trim()
        if (!line || isSdServerProgressNoise(line)) continue
        this.log?.[stream === 'stderr' ? 'warn' : 'info']?.(`sd-server: ${line.slice(0, 800)}`)
      }
    }
  }

  async probeDevice() {
    const result = await this.probe(this.config, { env: this.env })
    if (!result.ok) throw new Error(result.errors?.[0] ?? '本机 GPU 探测失败')
    this.gpu = result.gpu
    this.devices = result.devices
    this.device = pickPreferredDevice(result.devices) || result.gpu || null
    return result
  }

  async start() {
    if (this.alive && this.status === 'ready') return this.info()
    if (this.startPromise) return this.startPromise
    if (this.alive) await this.stop()
    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  async startInternal() {
    this.stopping = false
    this.status = 'starting'
    this.lastError = null
    const startT0 = Date.now()
    const probeResult = await this.probeDevice()
    const probeMs = Date.now() - startT0
    const port = await findFreePort()
    const systemRamMb = Math.round(Number(probeResult.memory?.totalBytes ?? 0) / (1024 * 1024))
    const profile = matchGpuProfile({
      gpuName: probeResult.gpu?.name ?? '',
      vramMb: probeResult.gpu?.vramMb ?? null,
      systemRamMb,
      isIntegrated: probeResult.gpu?.isIntegrated,
    })
    const hardware = {
      vramMb: probeResult.gpu?.vramMb ?? (Number(profile.vramGb) > 0 ? Number(profile.vramGb) * 1024 : null),
      vramFreeMb: Number.isFinite(Number(probeResult.gpu?.vramFreeMb))
        ? Number(probeResult.gpu.vramFreeMb)
        : Number.isFinite(Number(profile.vramGb)) && Number(profile.vramGb) > 0
          ? Number(profile.vramGb) * 1024
          : null,
      isIntegrated: probeResult.gpu?.isIntegrated === true || profile.kind === 'integrated' || profile.kind === 'unified',
      name: probeResult.gpu?.name ?? '',
      systemRamMb,
      systemFreeMb: Math.round(Number(probeResult.memory?.freeBytes ?? 0) / (1024 * 1024)),
      profile,
    }
    this.hardware = hardware
    const budgetT0 = Date.now()
    const budget = await collectLocalGpuBudget(this.config, { profile })
    const tuning = resolveLocalGpuTuning({ config: this.config, hardware, budget })
    const budgetMs = Date.now() - budgetT0
    this.budget = budget
    this.tuning = tuning
    if (this.stopping) throw new Error('sd-server 启动已取消')
    const args = buildServerArgs(this.config, { port, device: this.device, hardware, budget })
    this.status = 'loading'
    this.log?.info?.(
      `spawn_local_gpu server=${this.config.serverPath} model=${this.config.modelPath} ` +
        `port=${port} gpu=${probeResult.gpu?.name ?? 'unknown'} device=${this.device?.id ?? 'auto'} ` +
        `vramMb=${probeResult.gpu?.vramMb ?? 'unknown'} tuning=${tuning.level} ` +
        `params=${tuning.paramsBackend || 'auto'} offload=${tuning.offloadToCpu ? '1' : '0'} ` +
        `vaeTiling=${tuning.vaeTiling ? '1' : '0'} clipOnCpu=${this.config.clipOnCpu === true ? '1' : '0'} ` +
        `requiredMb=${Math.round(tuning.requiredBytes / MIB)}`,
    )
    const child = spawn(this.config.serverPath, args, {
      cwd: dirname(this.config.serverPath),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(this.config.env ?? {}) },
    })
    this.child = child
    this.port = port
    this.baseUrl = `http://127.0.0.1:${port}`
    this.startedAt = new Date().toISOString()
    child.stdout?.on('data', this.appendLog('stdout'))
    child.stderr?.on('data', this.appendLog('stderr'))
    child.once('error', (error) => {
      if (this.child !== child) return
      this.lastError = error?.message ?? String(error)
      this.status = 'error'
      this.child = null
      this.log?.warn(`sd-server 启动失败：${this.lastError}`)
    })
    child.once('exit', (code, signal) => {
      if (this.child !== child) return
      this.logs.flush()
      this.child = null
      if (this.stopping) {
        this.status = 'stopped'
        return
      }
      this.status = 'error'
      this.lastError = `sd-server 意外退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`
      this.log?.warn(this.lastError)
      if (this.restarts < MAX_RESTARTS && !this.restartTimer) {
        this.restarts += 1
        this.log?.warn(`本机 GPU 进程自动重启 ${this.restarts}/${MAX_RESTARTS}`)
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null
          void this.start().catch((error) => {
            this.lastError = error?.message ?? String(error)
          })
        }, 1200)
        this.restartTimer.unref?.()
      }
    })
    await setBelowNormal(child.pid, this.log)
    const servingT0 = Date.now()
    await this.waitUntilServing()
    const waitServingMs = Date.now() - servingT0
    const capsT0 = Date.now()
    const capabilities = await this.requestJson('/sdcpp/v1/capabilities', { timeoutMs: 5000 }).catch(() => null)
    const features = capabilities?.features_by_mode?.img_gen || capabilities?.features
    // control_image is false until --control-net is attached. Verify the engine
    // separately so an ordinary ready SDXL session can offer its optional input.
    this.controlImg2img = features?.init_image === true
      && await localControlImg2imgEngineReady(this.config.serverPath)
    const capsMs = Date.now() - capsT0
    this.startupTimings = {
      probeMs,
      ...(probeResult.timings ? { probeDetail: probeResult.timings } : {}),
      budgetMs,
      waitServingMs,
      capsMs,
      totalMs: Date.now() - startT0,
    }
    this.log?.info?.(
      `local_gpu_startup_timing probeMs=${probeMs} budgetMs=${budgetMs} waitServingMs=${waitServingMs} ` +
        `capsMs=${capsMs} totalMs=${this.startupTimings.totalMs} ` +
        `serverListMs=${probeResult.timings?.serverListMs ?? 0} ` +
        `vulkanInfoMs=${probeResult.timings?.vulkanInfoMs ?? 0} ` +
        `nvidiaSmiMs=${probeResult.timings?.nvidiaSmiMs ?? 0}`,
    )
    this.status = 'ready'
    await this.writeState()
    return this.info()
  }

  async waitUntilServing() {
    const deadline = Date.now() + this.startTimeoutMs
    let lastError = null
    while (Date.now() < deadline) {
      if (!this.alive) throw new Error(this.lastError ?? 'sd-server 进程已退出')
      try {
        const payload = await this.requestJson('/sdcpp/v1/models/status', { timeoutMs: 3000 })
        if (payload && payload.state === 'configured') return payload
        lastError = payload?.error ?? '模型尚未配置'
      } catch (error) {
        lastError = error?.message ?? String(error)
      }
      await sleep(350)
    }
    const child = this.child
    if (child) {
      this.log?.warn(`sd-server 启动超时，终止进程 pid=${child.pid ?? 'unknown'}`)
      let exited = false
      try {
        // This is an intentional startup failure, not an unexpected crash.
        // Suppress the exit handler's auto-restart before killing the child.
        this.stopping = true
        child.kill('SIGTERM')
        exited = await waitForExit(child, 1500)
        if (!exited) {
          await killTree(child, this.log)
          exited = await waitForExit(child, 1000)
        }
      } catch (error) {
        this.log?.warn(`终止启动超时的 sd-server 失败：${error?.message ?? error}`)
      }
      if (this.child === child && (exited || child.exitCode !== null)) {
        this.child = null
        this.status = 'error'
      }
    }
    const timeoutError = new Error(`sd-server 启动超时：${lastError ?? '未知错误'}`)
    this.lastError = timeoutError.message
    throw timeoutError
  }

  async writeState() {
    if (!this.statePath) return
    try {
      await writeFile(
        this.statePath,
        JSON.stringify({
          pid: this.pid,
          port: this.port,
          serverPath: this.config.serverPath,
          modelPath: this.config.modelPath,
          startedAt: this.startedAt,
          // PID 可能被系统复用：清理遗留进程前必须先核对可执行文件名。
          executableName: basename(String(this.config.serverPath ?? '')),
        }),
        { mode: 0o600 },
      )
    } catch (error) {
      this.log?.debug?.(`写入 local-gpu-runtime.json 失败（忽略）：${error?.message ?? error}`)
    }
  }

  async clearState() {
    if (!this.statePath) return
    await rm(this.statePath, { force: true }).catch(() => {})
  }

  async requestJson(pathname, { method = 'GET', body = null, timeoutMs = 30000, signal = undefined } = {}) {
    if (!this.baseUrl) throw new Error('sd-server 尚未启动')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('sd-server 请求超时')), timeoutMs)
    const onAbort = () => controller.abort(signal.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const response = await fetch(`${this.baseUrl}${pathname}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })
      const text = await response.text()
      let payload = null
      try {
        payload = text ? JSON.parse(text) : null
      } catch {
        throw new Error(`sd-server 返回了非 JSON 响应（${response.status}）`)
      }
      if (!response.ok) {
        const message = payload?.error?.message ?? payload?.error ?? payload?.message ?? `HTTP ${response.status}`
        throw Object.assign(new Error(String(message)), { status: response.status, payload, code: payload?.error?.code })
      }
      return payload
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async health() {
    if (!this.alive) {
      return { ok: false, phase: this.status === 'starting' || this.status === 'loading' ? 'loading' : 'error', error: this.lastError }
    }
    try {
      const payload = await this.requestJson('/sdcpp/v1/models/status', { timeoutMs: HEALTH_TIMEOUT_MS })
      if (payload?.state === 'configured') return { ok: true, phase: 'ready', payload }
      return { ok: false, phase: 'loading', error: payload?.error ?? '模型尚未配置' }
    } catch (error) {
      return { ok: false, phase: this.status === 'ready' ? 'error' : 'loading', error: error?.message ?? String(error) }
    }
  }

  async refreshModels() {
    if (!this.alive) return false
    try {
      await this.requestJson('/sdcpp/v1/models/refresh', { method: 'POST', timeoutMs: 10000 })
      return true
    } catch (error) {
      this.log?.warn?.(`sd-server 模型目录刷新失败（忽略）：${error?.message ?? error}`)
      return false
    }
  }

  async submit(payload, { signal = undefined } = {}) {
    await this.start()
    return this.requestJson('/sdcpp/v1/img_gen', {
      method: 'POST',
      body: payload,
      timeoutMs: 60000,
      signal,
    })
  }

  /** Restart this owned process once with the text encoder pinned to CPU. */
  async enableClipOnCpuForHighResolution() {
    if (localGpuClipOnCpuConfigured(this.config)) {
      return { runtime: this, config: this.config }
    }
    this.config = { ...this.config, clipOnCpu: true }
    const wasAlive = this.alive
    if (wasAlive) await this.stop()
    await this.start()
    return { runtime: this, config: this.config }
  }

  async job(id) {
    if (!this.alive) throw new Error(this.lastError ?? 'sd-server 未运行')
    return this.requestJson(`/sdcpp/v1/jobs/${encodeURIComponent(id)}`, { timeoutMs: 10000 })
  }

  async cancel(id) {
    if (!this.alive) return false
    try {
      await this.requestJson(`/sdcpp/v1/jobs/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        timeoutMs: 5000,
      })
      return true
    } catch {
      return false
    }
  }

  info() {
    return {
      pid: this.pid,
      port: this.port,
      endpointUrl: this.baseUrl,
      gpu: this.gpu,
      device: this.device,
      hardware: this.hardware,
      devices: this.devices,
      modelId: this.config.modelPath,
      startedAt: this.startedAt,
      status: this.status,
      budget: this.budget,
      tuning: this.tuning,
      controlImg2img: this.controlImg2img,
      startupTimings: this.startupTimings,
    }
  }

  logsSince(cursor = 0) {
    this.logs.flush()
    return this.logs.since(cursor)
  }

  async stop() {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.child
    if (!child) {
      this.status = 'stopped'
      await this.clearState()
      return { ok: true }
    }
    try {
      // 尽力而为的优雅退出：sd-server 没有公开 shutdown 路由，先常规终止。
      child.kill('SIGTERM')
      const exited = await waitForExit(child, 3000)
      if (!exited) await killTree(child, this.log)
    } catch (error) {
      this.log?.warn(`停止本机 GPU 进程失败：${error?.message ?? error}`)
    }
    this.child = null
    this.status = 'stopped'
    await this.clearState()
    return { ok: true }
  }
}

/** 运行时单例：同一配置只保留一个 sd-server。 */
const runtimes = new Map()

export function getLocalGpuRuntime(config, options = {}) {
  const key = [
    config?.serverPath,
    config?.engineBackend,
    config?.splitDiffusion === true ? '1' : '0',
    config?.modelPath,
    config?.vaePath,
    config?.taesdPath,
    config?.loraDir,
    config?.controlNetPath,
    config?.llmPath,
    config?.llmVisionPath,
    config?.clipLPath,
    config?.clipGPath,
    config?.t5xxlPath,
    config?.tokenizerPath,
    config?.paramsBackend,
    config?.threads,
    config?.idleTimeoutSec,
    config?.vaeTiling === true ? '1' : config?.vaeTiling === false ? '0' : 'auto',
    config?.offloadToCpu === true ? '1' : config?.offloadToCpu === false ? '0' : 'auto',
    config?.clipOnCpu === true ? '1' : '0',
    Array.isArray(config?.extraArgs) ? config.extraArgs.join('\u0000') : '',
    config?.width ?? config?.generationWidth ?? '',
    config?.height ?? config?.generationHeight ?? '',
    config?.modelBytes ?? '',
    config?.encoderBytes ?? '',
    config?.vaeBytes ?? '',
    config?.controlNetBytes ?? '',
    config?.runtimeTuning ? [
      config.runtimeTuning.paramsBackend ?? '',
      config.runtimeTuning.vaeTiling === true ? '1' : config.runtimeTuning.vaeTiling === false ? '0' : '',
      config.runtimeTuning.offloadToCpu === true ? '1' : '',
      config.runtimeTuning.level ?? '',
    ].join(',') : '',
    options.statePath ?? '',
  ].join('|')
  const existing = runtimes.get(key)
  if (existing) return existing
  const runtime = new LocalGpuRuntime(config, options)
  runtimes.set(key, runtime)
  return runtime
}

export async function disposeLocalGpuRuntimes() {
  const all = [...runtimes.values()]
  runtimes.clear()
  await Promise.all(all.map((runtime) => runtime.stop().catch(() => {})))
}

export const __test = { LineRing, findFreePort, waitForExit, setBelowNormal }

