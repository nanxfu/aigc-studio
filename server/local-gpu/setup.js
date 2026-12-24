import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, statfs } from 'node:fs/promises'
import { basename, join, parse, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import {
  LOCAL_GPU_MODEL_ASSETS,
  LOCAL_GPU_VARIANT_ASSETS,
  localGpuModelKeyOf,
  LOCAL_GPU_PRESET,
  localGpuAssetOf,
  localGpuEngineOf,
} from '../../shared/local-gpu-assets.js'
import { writeFileAtomic } from '../fs-atomic.js'
import { hasSufficientWarmupDisk } from '../builtin-models.js'
import { createTransferRateMeter } from '../transfer-rate.js'
import { fileBytes, prepareAsset, validAsset } from './assets.js'
import { readLocalGpuConfig, removeLocalGpuModelConfig, saveLocalGpuConfig } from './config.js'
import { ensureLocalControlNet, localControlNetState } from './controlnet.js'
import { localGpuEngineReady, prepareLocalGpuEngine } from './engine.js'
import { listDevicesWithServer, pickPreferredDevice } from './probe.js'
import { classifyLocalGpuFailure } from './bridge.js'

const execFileAsync = promisify(execFile)

/** 下载期间 non-active 模型的文件状态与磁盘余量缓存时长。 */
const DOWNLOAD_SNAPSHOT_TTL_MS = 4000

async function hasNvidiaGpu() {
  try {
    const result = await execFileAsync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
      timeout: 4000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    })
    return String(result.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .some((line) => line && !/virtual|parsec|rdp/i.test(line))
  } catch {
    return false
  }
}

async function readDiskInfoForTarget(targetPath, diskInfoFn) {
  let current = resolve(String(targetPath || ''))
  for (let depth = 0; depth < 16; depth += 1) {
    const parent = resolve(current, '..')
    try {
      return await diskInfoFn(current)
    } catch (error) {
      if (error?.code !== 'ENOENT' || parent === current) throw error
      current = parent
    }
  }
  return diskInfoFn(current)
}

function taggedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra })
}

const DOWNLOAD_PASSTHROUGH_CODES = new Set([
  'model_unregistered',
  'local_model_unavailable',
  'insufficient_disk',
  'disk_probe_failed',
  'gpu_not_detected',
  'device_probe_failed',
  'path_permission_denied',
  'missing_runtime',
  'download_incomplete',
  'sha256_mismatch',
])

function downloadSourceLabel(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '')).hostname.toLowerCase()
    if (host.includes('hf-mirror')) return 'hf-mirror'
    if (host.includes('huggingface')) return 'huggingface'
    if (host.includes('github') || host.includes('githubusercontent')) return 'github'
    return host.slice(0, 32) || 'other'
  } catch {
    return ''
  }
}

/**
 * 本机模型/引擎下载阶段专用错误分类（绝不把下载断网/连接重置误标为 sd_server_crash）。
 * 仅输出固定匿名错误码，绝不包含原始错误文本或本地路径。
 */
export function classifyLocalDownloadFailure(error, fallback = 'local_model_prepare_failed') {
  const code = String(error?.code || '')
  const causeCode = String(error?.cause?.code || '')
  const streamReason = String(error?.streamReason || '')
  const status = Number(error?.status)
  const text = String(error?.message ?? error ?? '')

  if (DOWNLOAD_PASSTHROUGH_CODES.has(code)) return code
  if (code === 'ENOSPC' || causeCode === 'ENOSPC' || /no space left|磁盘空间不足|空间不足以准备/i.test(text)) {
    return 'insufficient_disk'
  }
  if (code === 'EACCES' || code === 'EPERM' || causeCode === 'EACCES' || causeCode === 'EPERM' || /permission denied|无权限/i.test(text)) {
    return 'path_permission_denied'
  }
  if (streamReason === 'download_stalled' || /下载停滞超时/i.test(text)) return 'download_stalled'
  if (streamReason === 'download_slow') return 'download_slow'
  if (streamReason === 'range_unsupported') return 'download_range_unsupported'
  if (/校验失败|sha256/i.test(text)) return 'sha256_mismatch'
  if (/下载不完整/i.test(text)) return 'download_incomplete'
  if (Number.isFinite(status) && status > 0) {
    if (status === 429) return 'download_http_429'
    if (status >= 500 && status < 600) return 'download_http_5xx'
    if (status >= 400 && status < 500) return 'download_http_4xx'
  }
  if (error?.name === 'TimeoutError' || code === 'ETIMEDOUT' || causeCode === 'ETIMEDOUT' || /timeout|timed out/i.test(text)) {
    return 'download_timeout'
  }
  if (
    ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)
    || ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(causeCode)
    || /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network|curl 下载失败/i.test(text)
  ) {
    return 'download_network_error'
  }
  return fallback
}

function fingerprintOf({ backend, presetId, asset }) {
  return createHash('sha256').update(JSON.stringify({
    engine: localGpuEngineOf(backend).sha256,
    presetId,
    files: (asset?.files ?? []).map(({ key, sha256 }) => [key, sha256]),
  })).digest('hex')
}

/**
 * 多模型本机 GPU 准备器。
 *
 * 引擎与模型彻底解耦：`start()` 不带 presetId 只准备引擎；带 presetId 只下载该模型。
 * 每次下载完成写入 `local-gpu.json` 的 `models[presetId]`，不会覆盖其他已下载模型。
 */
export function createLocalGpuSetup({
  appConfig,
  localModels,
  log,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  modelAssets = LOCAL_GPU_MODEL_ASSETS,
  weights = null,
  listDevices = listDevicesWithServer,
  detectNvidia = hasNvidiaGpu,
  download,
  diskInfo = statfs,
  prepareEngine = prepareLocalGpuEngine,
  getHfToken = () => '',
  getModelSource = () => 'huggingface',
  now = () => performance.now(),
  onTelemetry = null,
} = {}) {
  const root = appConfig?.root ?? ''
  const statePath = root ? join(root, 'local-gpu-setup.json') : ''
  const bundledDir = String(env.AIGC_STUDIO_BUNDLED_SD_DIR || '').trim()
  const forcedBackend = String(env.AIGC_STUDIO_LOCAL_GPU_ENGINE || '').trim().toLowerCase()
  const assets = weights
    ? {
        ...modelAssets,
        [LOCAL_GPU_PRESET]: {
          ...modelAssets[LOCAL_GPU_PRESET],
          files: weights,
          bytes: weights.reduce((sum, item) => sum + item.bytes, 0),
        },
      }
    : { ...modelAssets, ...(modelAssets === LOCAL_GPU_MODEL_ASSETS ? LOCAL_GPU_VARIANT_ASSETS : {}) }
  let state = { phase: 'idle', presetId: '', downloadedBytes: 0, totalBytes: 0, file: '', message: '' }
  let active = null
  let controlActive = null
  let controlController = null
  let controlState = {
    phase: 'idle',
    priority: 'user',
    downloadedBytes: 0,
    totalBytes: 0,
    speedBps: null,
    etaSec: null,
    message: '',
  }
  const controlListeners = new Set()
  const controlRateMeter = createTransferRateMeter({ now })
  let backendCache = ''
  let nvidiaCache = null
  let lastSetupState = null
  let starting = Promise.resolve()
  let downloadSnapshotCache = null
  const rateMeter = createTransferRateMeter({ now })

  function resetDownloadReadings() {
    rateMeter.reset()
    downloadSnapshotCache = null
  }

  const modelsDir = () => localModels?.effectiveDir() || (root ? join(root, 'models') : '')
  const engineDirOf = (backend) => (
    backend === 'vulkan' && bundledDir
      ? bundledDir
      : join(root || process.cwd(), 'runtime', 'local-gpu', `engine-${backend}`)
  )
  const serverPathOf = (backend) => join(engineDirOf(backend), 'sd-server.exe')

  async function engineBackend() {
    if (forcedBackend === 'cuda' || forcedBackend === 'vulkan') return forcedBackend
    if (backendCache) return backendCache
    if (nvidiaCache === null) nvidiaCache = Boolean(await detectNvidia().catch(() => false))
    backendCache = nvidiaCache ? 'cuda' : 'vulkan'
    return backendCache
  }

  async function readSavedState() {
    if (!statePath) return null
    return readFile(statePath, 'utf8').then(JSON.parse).catch(() => null)
  }

  async function writeSavedState(saved) {
    if (!statePath) return
    await writeFileAtomic(statePath, `${JSON.stringify(saved, null, 2)}\n`, { ensureDir: true })
  }

  function targetOf(presetId) {
    return assets[presetId] ?? localGpuAssetOf(presetId) ?? null
  }

  function targetPaths(dir, asset) {
    return Object.fromEntries((asset?.files ?? []).map((file) => [file.key, join(dir, file.file)]))
  }

  async function modelReady(dir, asset) {
    if (!asset?.available || !asset.files?.length) return false
    const bytes = await Promise.all(asset.files.map((file) => fileBytes(join(dir, file.file))))
    return bytes.every((value, index) => value === asset.files[index].bytes)
  }

  async function engineReady(backend) {
    return localGpuEngineReady(engineDirOf(backend), backend)
  }

  async function restore() {
    if (state.phase !== 'idle' || !statePath) return
    const saved = lastSetupState ?? await readSavedState()
    if (!saved?.presetId || saved.modelsDir !== modelsDir()) return
    const asset = targetOf(saved.presetId)
    if (!asset || !(await modelReady(saved.modelsDir, asset))) return
    const backend = saved.engineBackend === 'cuda' ? 'cuda' : await engineBackend()
    if (!(await engineReady(backend))) return
    lastSetupState = saved
    state = {
      phase: 'ready',
      presetId: saved.presetId,
      downloadedBytes: asset.bytes,
      totalBytes: asset.bytes,
      message: '',
    }
  }

  async function snapshot(presetId = state.presetId) {
    await restore()
    // 无目标查询用于全局队列/设置；报告真实目标，也保留失败后的重试入口。
    if (!presetId) presetId = state.presetId
    const backend = await engineBackend()
    const dir = modelsDir() || (root ? join(root, 'models') : '')
    const downloading = Boolean(active && state.phase === 'downloading')
    const cacheFresh = Boolean(
      downloading
      && downloadSnapshotCache
      && downloadSnapshotCache.dir === dir
      && now() - downloadSnapshotCache.at < DOWNLOAD_SNAPSHOT_TTL_MS,
    )
    let engineIsReady = false
    let models = {}
    let readyFiles = []
    let freeBytes = null
    if (cacheFresh) {
      // 6 路分片写盘时，non-active 模型的文件与磁盘余量每次轮询都 stat/statfs 会
      // 把接口延迟推高到数百毫秒；下载期间这几项在 TTL 内不会影响当前进度条。
      engineIsReady = downloadSnapshotCache.engineIsReady
      models = downloadSnapshotCache.models
      readyFiles = downloadSnapshotCache.readyFiles
      freeBytes = downloadSnapshotCache.freeBytes
    } else {
      engineIsReady = await engineReady(backend)
      const fileSizeCache = new Map()
      const cachedFileBytes = async (filePath) => {
        if (fileSizeCache.has(filePath)) return fileSizeCache.get(filePath)
        const val = await fileBytes(filePath)
        fileSizeCache.set(filePath, val)
        return val
      }
      const readyFilesSet = new Set()
      for (const [id, item] of Object.entries(assets)) {
        const files = item?.files ?? []
        const sizes = item?.available && files.length
          ? await Promise.all(files.map((file) => cachedFileBytes(join(dir, file.file))))
          : []
        const ready = Boolean(item?.available && files.length && sizes.every((value, idx) => value === files[idx].bytes))
        let neededBytes = 0
        if (item?.available && files.length) {
          for (let idx = 0; idx < files.length; idx += 1) {
            if (sizes[idx] === files[idx].bytes) readyFilesSet.add(files[idx].file)
            else neededBytes += files[idx].bytes
          }
        }
        models[id] = {
          ready,
          available: item.available !== false,
          bytes: item.bytes,
          neededBytes,
          reason: item.reason ?? '',
          status: state.phase === 'downloading' && state.presetId === id ? 'downloading' : ready ? 'ready' : item.available === false ? 'unavailable' : 'missing',
        }
      }
      readyFiles = [...readyFilesSet]
      try {
        if (dir) {
          const info = await diskInfo(dir)
          freeBytes = Number(info.bavail) * Number(info.bsize)
        }
      } catch {}
      downloadSnapshotCache = downloading
        ? { dir, at: now(), engineIsReady, models, readyFiles, freeBytes }
        : null
    }
    const asset = targetOf(presetId)
    const engineBytes = engineIsReady ? 0 : localGpuEngineOf(backend).bytes
    const requestedReady = asset
      ? Object.hasOwn(models, presetId)
        ? Boolean(models[presetId].ready)
        : await modelReady(dir, asset)
      : engineIsReady
    const reportingActive = Boolean(active && state.presetId !== presetId)
    const useBundled = Boolean(bundledDir && backend === 'vulkan')
    const supported = Boolean(root && platform === 'win32' && arch === 'x64' && (!useBundled || engineIsReady))
    let totalModelBytes = 0
    let existingModelBytes = 0
    let missingModelBytes = 0
    if (asset?.available) {
      const cachedModel = Object.hasOwn(models, presetId) ? models[presetId] : null
      const files = asset.files ?? []
      totalModelBytes = files.reduce((sum, file) => sum + (Number(file.bytes) || 0), 0)
      if (cachedModel) {
        missingModelBytes = Math.max(0, Number(cachedModel.neededBytes) || 0)
        existingModelBytes = Math.max(0, totalModelBytes - missingModelBytes)
      } else {
        for (const file of files) {
          const existing = await fileBytes(join(dir, file.file))
          if (existing === file.bytes) existingModelBytes += file.bytes
          else missingModelBytes += file.bytes
        }
      }
    }
    // 下载进行中沿用 state 的「剩余工作量」口径（engineBytesNeeded + missingBytes），
    // 保证进度条从 0 走到 100%；空闲 / 完成态统一为「引擎 + 模型总大小」，
    // downloadedBytes 则是磁盘上已经就绪的字节数，避免把待下载量当成已下载量。
    const activeState = state.phase !== 'idle' && state.presetId === presetId
    const totalBytes = activeState ? state.totalBytes : engineBytes + totalModelBytes
    const downloadedBytes = activeState
      ? state.downloadedBytes
      : existingModelBytes
    let speedBps = null
    let etaSec = null
    if (active && state.phase === 'downloading' && state.presetId === presetId) {
      speedBps = rateMeter.read(state.downloadedBytes)
      if (speedBps !== null && speedBps > 0 && state.totalBytes > state.downloadedBytes) {
        etaSec = Math.ceil((state.totalBytes - state.downloadedBytes) / speedBps)
      }
    } else if (!active || state.phase !== 'downloading') {
      rateMeter.reset()
    }
    return {
      supported,
      phase: reportingActive ? 'busy' : (presetId && state.presetId !== presetId ? (requestedReady ? 'ready' : 'idle') : state.phase),
      presetId: presetId || state.presetId || '',
      engineReady: engineIsReady,
      engineBackend: backend,
      engineLabel: localGpuEngineOf(backend).label,
      engineBytes,
      available: asset ? asset.available !== false : true,
      totalBytes,
      downloadedBytes,
      speedBps,
      etaSec,
      existingBytes: existingModelBytes,
      missingBytes: missingModelBytes,
      freeBytes,
      dir,
      models,
      readyFiles,
      message: reportingActive ? '另一个本机模型正在准备，请等待完成后重试。' : state.message ?? '',
    }
  }

  async function prepare(presetId, dir, signal, telemetryHooks = null) {
    const backend = await engineBackend()
    const asset = presetId ? targetOf(presetId) : null
    if (presetId && !asset) {
      throw taggedError('model_unregistered', `未登记的本机模型：${presetId}`)
    }
    if (asset && asset.available === false) {
      throw taggedError('local_model_unavailable', asset.reason || '该模型暂不支持本机下载')
    }
    const engine = localGpuEngineOf(backend)
    const serverPath = serverPathOf(backend)
    const engineIsReady = await engineReady(backend)
    const engineBytesNeeded = engineIsReady ? 0 : engine.bytes
    const assetTargets = asset ? targetPaths(dir, asset) : {}
    const validFiles = asset
      ? await Promise.all(asset.files.map((file) => validAsset(assetTargets[file.key], file, signal)))
      : []
    let neededBytes = 0
    if (asset) {
      for (let index = 0; index < asset.files.length; index += 1) {
        if (!validFiles[index]) neededBytes += asset.files[index].bytes
      }
    }
    if (engineBytesNeeded || neededBytes) {
      let disk = null
      try {
        // 首次安装时 <dataDir>/models 尚不存在：向上回溯已存在父目录做 statfs，修复 ENOENT 秒败。
        disk = await readDiskInfoForTarget(dir, diskInfo)
      } catch (error) {
        if (error?.code === 'EACCES' || error?.code === 'EPERM') {
          throw taggedError('path_permission_denied', '无权限访问模型目录，请检查磁盘权限或更换目录。', { cause: error })
        }
        throw taggedError('disk_probe_failed', `无法读取模型目录磁盘余量：${error?.message ?? error}`, { cause: error })
      }
      const freeBytes = Number(disk?.bavail) * Number(disk?.bsize)
      const sameVolume = parse(resolve(dir)).root.toLowerCase() === parse(resolve(engineDirOf(backend))).root.toLowerCase()
      const requiredBytes = neededBytes + (sameVolume ? engineBytesNeeded * 2.5 : 0)
      if (Number.isFinite(freeBytes) && freeBytes < requiredBytes) {
        throw taggedError(
          'insufficient_disk',
          '模型目录磁盘空间不足。请切换模型目录，或清理磁盘后重试。',
          { requiredBytes: Math.round(requiredBytes), freeBytes: Math.round(freeBytes) },
        )
      }
    }
    let progress = 0
    state.totalBytes = engineBytesNeeded + neededBytes
    state.downloadedBytes = 0
    if (!engineIsReady) {
      state.phase = 'downloading'
      state.file = `sd-server (${backend})`
      const preferredSource = getModelSource() || 'huggingface'
      telemetryHooks?.onSource?.(preferredSource)
      await prepareEngine(engineDirOf(backend), {
        backend,
        signal,
        download,
        onProgress: (bytes) => {
          state.downloadedBytes = Math.min(engine.bytes, Number(bytes) || 0)
          progress = state.downloadedBytes
          rateMeter.record(state.downloadedBytes)
        },
        onSourceSwitch: ({ from, to, reason }) => {
          telemetryHooks?.onSourceSwitch?.({ from, to, reason })
          log?.info?.(`local_gpu_engine_source_switch reason=${reason} from=${from} to=${to}`)
        },
        onSlow: ({ url, bps }) => {
          telemetryHooks?.onSlow?.({ url, bps })
          log?.warn?.(`local_gpu_engine_download_slow bps=${bps}`)
        },
      })
      progress = engine.bytes
      state.file = ''
    }
    state.phase = 'checking'
    let devices
    try {
      devices = await listDevices(serverPath, { env })
    } catch (error) {
      throw taggedError('device_probe_failed', `本机显卡探测异常：${error?.message ?? error}`, { cause: error })
    }
    signal.throwIfAborted()
    const gpu = pickPreferredDevice(devices?.devices)
    const expected = backend === 'cuda' ? 'cuda' : 'vulkan'
    if (!devices?.ok) {
      throw taggedError(
        'device_probe_failed',
        `无法列出本机显卡设备：${devices?.error || '探测失败'}`,
      )
    }
    if (!gpu || (gpu.backend !== expected && gpu.backend !== 'rocm')) {
      throw taggedError(
        'gpu_not_detected',
        backend === 'cuda'
          ? '未检测到可用的 NVIDIA CUDA 显卡，请检查驱动后重试。'
          : '未检测到可用的 Vulkan 显卡。请检查显卡驱动，或改用云端算力。',
      )
    }
    if (asset) {
      await mkdir(dir, { recursive: true })
      // 引擎下载完成后的显卡探测耗时不属于模型传输窗口，重新起窗。
      resetDownloadReadings()
      state.phase = 'downloading'
      for (let index = 0; index < asset.files.length; index += 1) {
        if (validFiles[index]) {
          continue
        }
        const file = asset.files[index]
        const offset = progress
        state.file = basename(assetTargets[file.key])
        await prepareAsset(file, assetTargets[file.key], {
          hfToken: getHfToken() || '',
          modelSource: getModelSource() || 'huggingface',
          signal,
          download,
          onProgress: (bytes) => {
            state.downloadedBytes = offset + bytes
            rateMeter.record(state.downloadedBytes)
          },
          onSourceSwitch: ({ from, to, reason }) => {
            telemetryHooks?.onSourceSwitch?.({ from, to, reason })
            log?.info?.(`local_gpu_download_source_switch file=${file.key} reason=${reason} from=${from} to=${to}`)
          },
          onSlow: ({ url, bps }) => {
            telemetryHooks?.onSlow?.({ url, bps })
            log?.warn?.(`local_gpu_download_slow file=${file.key} bps=${bps}`)
          },
        })
        progress = offset + file.bytes
        state.downloadedBytes = progress
      }
      state.file = ''
      signal.throwIfAborted()
    }
    state.phase = 'saving'
    const useBundled = Boolean(bundledDir && backend === 'vulkan')
    const saved = await saveLocalGpuConfig({
      root,
      env,
      managed: useBundled,
      patch: {
        ...(useBundled ? { serverPath: '' } : { serverPath }),
        engineBackend: backend,
        ...(presetId ? { defaultPreset: presetId.split('::')[0], defaultVariantId: presetId.split('::')[1] || '' } : {}),
        ...(asset ? { models: { [presetId]: assetTargets } } : {}),
      },
    })
    if (!saved.ok || !saved.result.ok) throw new Error(saved.message || saved.result.errors[0])
    const fingerprint = fingerprintOf({ backend, presetId, asset })
    lastSetupState = {
      fingerprint,
      presetId,
      modelsDir: dir,
      engineBackend: backend,
    }
    await writeSavedState(lastSetupState)
  }

  function start(presetId = '', variantId = '') {
    // Both the queue and manual download buttons can arrive in the same tick.
    const request = starting.then(() => startUnlocked(presetId, variantId))
    starting = request.catch(() => {})
    return request
  }

  function emitControlProgress(patch = {}) {
    controlState = { ...controlState, ...patch }
    for (const listener of controlListeners) {
      try {
        listener({ ...controlState })
      } catch {}
    }
  }

  function controlNetProgress() {
    return { ...controlState }
  }

  function cancelControlNet({ onlyWarmup = false } = {}) {
    if (!controlController) return false
    if (onlyWarmup && controlState.priority === 'user') return false
    try {
      controlController.abort(Object.assign(new Error('ControlNet 准备已取消'), { name: 'AbortError', cancelled: true }))
    } catch {}
    return true
  }

  async function prepareControlNet(presetId = '', variantId = '', options = {}) {
    const priority = options?.priority === 'warmup' ? 'warmup' : 'user'
    const minFreeBytes = Number.isFinite(options?.minFreeBytes) ? options.minFreeBytes : 0
    const onProgress = typeof options?.onProgress === 'function' ? options.onProgress : null
    const callerSignal = options?.signal

    await restore()
    const targetId = presetId || state.presetId || LOCAL_GPU_PRESET
    const dir = modelsDir() || (root ? join(root, 'models') : '')
    if (!dir) return { ok: false, message: '本机模型目录不可用' }

    const currentState = await localControlNetState(targetId, { modelsDir: dir, variantId })
    if (currentState.ready) {
      onProgress?.({
        phase: 'ready',
        priority,
        downloadedBytes: currentState.bytes,
        totalBytes: currentState.bytes,
        speedBps: null,
        etaSec: null,
      })
      return currentState
    }

    // 已有正在进行的下载时复用单飞任务；若调用方是用户生图，直接提权避免被后台让路打断。
    if (controlActive) {
      if (priority === 'user' && controlState.priority !== 'user') {
        emitControlProgress({ priority: 'user' })
      }
      if (onProgress) {
        controlListeners.add(onProgress)
        onProgress({ ...controlState })
      }
      try {
        if (!callerSignal) return await controlActive
        return await new Promise((resolveWait, rejectWait) => {
          const onAbort = () => rejectWait(callerSignal.reason)
          if (callerSignal.aborted) return onAbort()
          callerSignal.addEventListener('abort', onAbort, { once: true })
          controlActive.then(resolveWait, rejectWait).finally(() => callerSignal.removeEventListener('abort', onAbort))
        })
      } finally {
        if (onProgress) controlListeners.delete(onProgress)
      }
    }

    if (active) {
      return { ok: false, busy: true, message: '另一个本机模型正在准备，请等待完成。' }
    }

    if (minFreeBytes > 0) {
      const disk = await hasSufficientWarmupDisk(dir, { minFreeBytes })
      if (!disk.allowed) {
        return {
          ok: false,
          lowDisk: true,
          ready: false,
          freeBytes: disk.freeBytes,
          minFreeBytes,
          message: '磁盘可用空间不足 10 GB，已暂停后台准备',
        }
      }
    }

    const controller = new AbortController()
    controlController = controller
    controlRateMeter.reset()
    const totalEstimate = currentState.asset?.bytes || 0
    if (onProgress) controlListeners.add(onProgress)
    emitControlProgress({
      phase: 'downloading',
      priority,
      downloadedBytes: 0,
      totalBytes: totalEstimate,
      speedBps: null,
      etaSec: null,
      message: '',
    })

    const onCallerAbort = () => {
      if (priority === 'warmup' && controlState.priority === 'user') return
      try { controller.abort(callerSignal?.reason) } catch {}
    }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })

    const task = ensureLocalControlNet(targetId, {
      modelsDir: dir,
      variantId,
      download,
      hfToken: getHfToken() || '',
      modelSource: getModelSource() || 'huggingface',
      signal: controller.signal,
      onProgress: (downloadedBytes, totalBytes) => {
        const total = Number(totalBytes) || totalEstimate
        const bytes = Math.max(0, Number(downloadedBytes) || 0)
        const speedBps = controlRateMeter.read(bytes)
        const etaSec = speedBps !== null && speedBps > 0 && total > bytes
          ? Math.ceil((total - bytes) / speedBps)
          : null
        emitControlProgress({
          phase: 'downloading',
          downloadedBytes: bytes,
          totalBytes: total,
          speedBps,
          etaSec,
        })
      },
      log,
    }).then(async () => {
      const finalState = await localControlNetState(targetId, { modelsDir: dir, variantId })
      emitControlProgress({
        phase: finalState.ready ? 'ready' : 'idle',
        downloadedBytes: finalState.bytes || 0,
        totalBytes: finalState.bytes || totalEstimate,
        speedBps: null,
        etaSec: null,
      })
      return finalState
    }).catch((error) => {
      const cancelled = controller.signal.aborted
      emitControlProgress({
        phase: cancelled ? 'idle' : 'error',
        speedBps: null,
        etaSec: null,
        message: cancelled ? '' : String(error?.message ?? error).slice(0, 300),
      })
      throw error
    }).finally(() => {
      callerSignal?.removeEventListener('abort', onCallerAbort)
      if (onProgress) controlListeners.delete(onProgress)
      if (controlController === controller) controlController = null
      controlActive = null
    })
    controlActive = task
    return task
  }

  async function snapshotControlNet(presetId = '', variantId = '') {
    const dir = modelsDir() || (root ? join(root, 'models') : '')
    const base = await localControlNetState(presetId || state.presetId || LOCAL_GPU_PRESET, {
      modelsDir: dir,
      variantId,
    })
    return {
      ...base,
      progress: controlNetProgress(),
    }
  }

  async function startUnlocked(presetId = '', variantId = '') {
    presetId = localGpuModelKeyOf(presetId, variantId)
    await restore()
    if (active) return snapshot(presetId || state.presetId)
    const current = await snapshot(presetId)
    if (!current.supported) return null
    const targetId = String(presetId || '').trim()
    const asset = targetId ? targetOf(targetId) : null
    if (targetId && (!asset || asset.available === false)) {
      resetDownloadReadings()
      state = {
        phase: 'error',
        presetId: targetId,
        downloadedBytes: 0,
        totalBytes: asset?.bytes ?? 0,
        message: asset?.reason || '该模型暂不支持本机下载',
      }
      return snapshot(targetId)
    }
    if (!active) {
      const controller = new AbortController()
      const startedAt = now()
      const telemetryPresetId = targetId || '__engine__'
      const dlMeta = {
        source: getModelSource() || 'huggingface',
        sourceSwitched: false,
        slowDetected: false,
      }
      const telemetryHooks = {
        onSource: (source) => { if (source) dlMeta.source = String(source).slice(0, 32) },
        onSourceSwitch: ({ to }) => {
          dlMeta.sourceSwitched = true
          const nextSource = downloadSourceLabel(to)
          if (nextSource) dlMeta.source = nextSource
        },
        onSlow: () => { dlMeta.slowDetected = true },
      }
      const track = (status, errorCode = '', extra = {}) => {
        try {
          onTelemetry?.('local_model_download', {
            provider: 'local-gpu', presetId: telemetryPresetId, status, errorCode,
            source: dlMeta.source,
            ...(dlMeta.sourceSwitched ? { sourceSwitched: true } : {}),
            ...(dlMeta.slowDetected ? { slowDetected: true } : {}),
            ...(extra.detailCode ? { detailCode: extra.detailCode } : {}),
            ...(Number.isFinite(extra.requiredBytes) ? { requiredBytes: extra.requiredBytes } : {}),
            ...(Number.isFinite(extra.freeBytes) ? { freeBytes: extra.freeBytes } : {}),
            phase: state.phase, elapsedMs: Math.max(0, Math.round(now() - startedAt)),
            bytes: state.downloadedBytes || 0, totalBytes: state.totalBytes || 0,
          })
        } catch {} // Observability cannot change preparation/cancellation.
      }
      const dir = current.dir || join(root, 'models')
      resetDownloadReadings()
      state = {
        phase: 'checking',
        presetId: targetId,
        downloadedBytes: 0,
        totalBytes: current.totalBytes,
        message: '',
      }
      track('started')
      const promise = prepare(targetId, dir, controller.signal, telemetryHooks).then(() => {
        resetDownloadReadings()
        state = {
          phase: 'ready',
          presetId: targetId,
          downloadedBytes: state.totalBytes,
          totalBytes: state.totalBytes,
          message: '',
        }
        track('done')
        return { ...state }
      }).catch((error) => {
        if (controller.signal.aborted) {
          track('cancelled')
          resetDownloadReadings()
          state = { phase: 'idle', presetId: '', downloadedBytes: 0, totalBytes: 0, message: '' }
          return { ...state }
        }
        const message = error?.message || String(error)
        const detailCode = state.phase === 'downloading'
          ? classifyLocalDownloadFailure(error, 'local_model_prepare_failed')
          : classifyLocalDownloadFailure(error, classifyLocalGpuFailure(error, 'local_model_prepare_failed'))
        track('failed', detailCode, {
          detailCode,
          ...(Number.isFinite(error?.requiredBytes) ? { requiredBytes: error.requiredBytes } : {}),
          ...(Number.isFinite(error?.freeBytes) ? { freeBytes: error.freeBytes } : {}),
        })
        log?.warn?.(`local_gpu_setup_failed ${message}`)
        resetDownloadReadings()
        state = {
          phase: 'error',
          presetId: targetId,
          downloadedBytes: state.downloadedBytes,
          totalBytes: state.totalBytes,
          message,
        }
        return { ...state }
      }).finally(() => { active = null })
      active = { controller, promise, presetId: targetId }
    }
    return snapshot(targetId)
  }

  async function cancel(presetId = state.presetId) {
    await starting
    if (active && state.phase !== 'saving') {
      active.controller.abort()
      await active.promise
    }
    if (!active && state.phase === 'error') {
      resetDownloadReadings()
      state = { phase: 'idle', presetId: '', downloadedBytes: 0, totalBytes: 0, message: '' }
    }
    return snapshot(presetId)
  }

  async function reconcileReady(key, signal) {
    if (!key || !root) return false
    if (active && state.presetId === key) return false
    const asset = targetOf(key)
    if (!asset || asset.available === false || !asset.files?.length) return false
    const backend = await engineBackend()
    const dir = modelsDir() || join(root, 'models')
    if (!dir || !(await engineReady(backend)) || !(await modelReady(dir, asset))) return false
    const assetTargets = targetPaths(dir, asset)
    for (const file of asset.files) {
      if (!(await validAsset(assetTargets[file.key], file, signal))) return false
    }
    signal?.throwIfAborted()
    const existingConfig = readLocalGpuConfig({ root, env }).config
    const existingEntry = existingConfig?.models?.[key]
    const alreadyRegistered = Boolean(
      existingEntry && asset.files.every((file) => existingEntry[file.key] === assetTargets[file.key]),
    )
    if (!alreadyRegistered) {
      const useBundled = Boolean(bundledDir && backend === 'vulkan')
      const serverPath = serverPathOf(backend)
      const saved = await saveLocalGpuConfig({
        root,
        env,
        managed: useBundled,
        patch: {
          ...(useBundled ? { serverPath: '' } : { serverPath }),
          engineBackend: backend,
          models: { [key]: assetTargets },
        },
      })
      if (!saved.ok || !saved.result.ok) return false
    }
    return true
  }

  /** Wait for the exact asset. Aborting a task detaches it from the shared download. */
  async function ensure(presetId, variantId = '', { signal, onProgress } = {}) {
    const key = localGpuModelKeyOf(presetId, variantId)
    const check = () => signal?.throwIfAborted()
    const wait = (promise) => new Promise((resolveWait, reject) => {
      const abort = () => reject(signal.reason)
      if (signal?.aborted) return abort()
      signal?.addEventListener('abort', abort, { once: true })
      Promise.resolve(promise).then(resolveWait, reject).finally(() => signal?.removeEventListener('abort', abort))
    })
    const report = () => {
      const activeForKey = state.presetId === key
      const phase = active && !activeForKey ? 'waiting' : state.phase
      const downloadedBytes = activeForKey ? state.downloadedBytes : 0
      const totalBytes = activeForKey ? state.totalBytes : targetOf(key)?.bytes ?? 0
      let speedBps = null
      let etaSec = null
      if (phase === 'downloading' && activeForKey) {
        speedBps = rateMeter.read(downloadedBytes)
        if (speedBps !== null && speedBps > 0 && totalBytes > downloadedBytes) {
          etaSec = Math.ceil((totalBytes - downloadedBytes) / speedBps)
        }
      }
      onProgress?.({
        phase,
        downloadedBytes,
        totalBytes,
        speedBps,
        etaSec,
        file: activeForKey ? state.file || '' : '',
      })
    }
    check()
    // 磁盘上已有完整校验通过的权重时，直接登记配置并放行，不排队等待其他模型的下载。
    if (await reconcileReady(key, signal)) return
    // A different model may already be downloading from the settings page.
    let initial
    while (true) {
      check()
      await wait(starting)
      if (active && state.presetId !== key) {
        report()
        await wait(active.promise)
        continue
      }
      initial = await wait(start(key))
      check()
      if (initial?.phase !== 'busy') break
    }
    if (!initial) throw Object.assign(new Error('当前环境不支持自动准备本机模型'), { code: 'local_model_unavailable' })
    const transfer = active?.presetId === key ? active : null
    report()
    const timer = setInterval(report, 700)
    timer.unref?.()
    try {
      const outcome = transfer ? await wait(transfer.promise) : initial
      check()
      if (outcome.presetId !== key || outcome.phase !== 'ready') {
        throw Object.assign(new Error(outcome.message || '模型准备已取消，请重试任务'), { code: 'local_model_prepare_failed' })
      }
      report()
    } finally { clearInterval(timer) }
  }

  function normalizePathKey(filePath) {
    return resolve(String(filePath || '')).toLowerCase()
  }

  function isWithinDir(parentDir, targetPath) {
    if (!parentDir || !targetPath) return false
    const rel = relative(resolve(parentDir), resolve(targetPath))
    return Boolean(rel && !rel.startsWith('..') && rel !== '.')
  }

  async function removeModel(presetId = '', variantId = '') {
    const key = localGpuModelKeyOf(presetId, variantId)
    if (!key) return { ok: false, code: 'invalid_request', message: '缺少要删除的模型标识' }
    if (active) return { ok: false, busy: true, code: 'invalid_request', message: '另一个本机模型正在准备，请等待完成后重试。' }
    resetDownloadReadings()
    await restore()
    const dir = modelsDir() || (root ? join(root, 'models') : '')
    const currentConfig = root ? readLocalGpuConfig({ root, env }).config : { models: {} }
    const keepPaths = new Set()
    for (const [otherKey, entry] of Object.entries(currentConfig?.models ?? {})) {
      if (otherKey === key || !entry || typeof entry !== 'object') continue
      for (const pathValue of Object.values(entry)) {
        if (typeof pathValue === 'string' && pathValue.trim()) keepPaths.add(normalizePathKey(pathValue))
      }
    }
    for (const [otherKey, item] of Object.entries(assets)) {
      if (otherKey === key || !item?.available || !dir) continue
      if (await modelReady(dir, item)) {
        for (const pathValue of Object.values(targetPaths(dir, item))) {
          keepPaths.add(normalizePathKey(pathValue))
        }
      }
    }
    const candidates = new Set()
    const asset = targetOf(key)
    if (asset && dir) {
      for (const pathValue of Object.values(targetPaths(dir, asset))) {
        candidates.add(resolve(pathValue))
      }
    }
    const configEntry = currentConfig?.models?.[key]
    if (configEntry && typeof configEntry === 'object') {
      for (const pathValue of Object.values(configEntry)) {
        if (typeof pathValue === 'string' && pathValue.trim()) candidates.add(resolve(pathValue))
      }
    }
    const removedFiles = []
    for (const filePath of candidates) {
      if (keepPaths.has(normalizePathKey(filePath))) continue
      if (dir && !isWithinDir(dir, filePath)) continue
      try {
        await rm(filePath, { force: true })
        removedFiles.push(filePath)
      } catch {}
    }
    if (root) {
      await removeLocalGpuModelConfig({ root, key, env })
      const saved = lastSetupState ?? await readSavedState()
      if (saved?.presetId === key) {
        lastSetupState = null
        if (statePath) await rm(statePath, { force: true }).catch(() => {})
      }
    }
    if (state.presetId === key) {
      state = { phase: 'idle', presetId: '', downloadedBytes: 0, totalBytes: 0, message: '' }
    }
    return {
      ok: true,
      key,
      removedFiles,
      setup: await snapshot(key),
    }
  }

  async function dispose() {
    await starting
    if (!active) return
    active.controller.abort()
    await active.promise
  }

  return {
    snapshot, start, ensure, cancel, removeModel, dispose, restore,
    prepareControlNet, snapshotControlNet, controlNetProgress, cancelControlNet,
    busy: () => Boolean(active || controlActive),
    modelBusy: () => Boolean(active),
  }
}
