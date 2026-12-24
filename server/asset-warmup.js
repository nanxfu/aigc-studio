/**
 * 策略 B 后台空闲资产预热协调器。
 *
 * 定位：
 *  - 在不拖累安装包体积的前提下，把未随包内置的高频大资产（2.5 GB ControlNet Union ProMax、
 *    208 MB LaMa 补全模型、精选 SFW 姿势缩略图缓存）收口到同一套后台低优先级预热流水线；
 *  - 严格遵守三条护栏：
 *    1. 设置项 `autoWarmupAssets`（默认 true）关闭时完全停跑；
 *    2. 目标模型目录所在盘剩余可用空间 < 10 GiB 时自动暂停，防止挤爆磁盘；
 *    3. 队列中有生图任务运行/排队，或正在下载主模型时立即让路暂停（仅打断低优先级预热，
 *       绝不打断用户带姿势点「生成」升级上来的高优先级任务），空闲后自动断点续传；
 *  - 状态轻量只读、不进作品历史、不报失败红点，供队列浮层与姿势面板静默展示。
 *
 * @module server/asset-warmup
 */

import { hasSufficientWarmupDisk, WARMUP_MIN_FREE_BYTES } from './builtin-models.js'

const DEFAULT_INITIAL_DELAY_MS = 8_000
const DEFAULT_POLL_INTERVAL_MS = 60_000
const DEFAULT_ERROR_COOLDOWN_MS = 10 * 60 * 1000
const DEFAULT_POSE_WARMUP_LIMIT = 16
const LAMA_MODEL_ID = 'lama-inpaint-fp32'

export const WARMUP_ITEM_IDS = Object.freeze({
  CONTROLNET: 'sdxl-controlnet-union-promax',
  LAMA: LAMA_MODEL_ID,
  POSES: 'pose-featured-cache',
})

/**
 * 创建后台空闲资产预热器。
 *
 * @param {{
 *   isEnabled?: () => boolean,
 *   modelsDir?: () => string,
 *   isQueueBusy?: () => boolean,
 *   isModelDownloading?: () => boolean,
 *   hasReadySdxlModel?: () => boolean,
 *   localGpuSetup?: object | null,
 *   localModels?: object | null,
 *   poses?: object | null,
 *   minFreeBytes?: number,
 *   initialDelayMs?: number,
 *   pollIntervalMs?: number,
 *   errorCooldownMs?: number,
 *   poseLimit?: number,
 *   checkDisk?: (dir: string, opts: { minFreeBytes: number }) => Promise<{ allowed: boolean, ok?: boolean, freeBytes: number, totalBytes?: number, minFreeBytes: number }>,
 *   onChange?: (snapshot: object) => void,
 *   now?: () => number,
 *   log?: object | null,
 * }} [options]
 */
export function createAssetWarmup(options = {}) {
  const isEnabled = typeof options.isEnabled === 'function' ? options.isEnabled : () => true
  const modelsDir = typeof options.modelsDir === 'function' ? options.modelsDir : () => ''
  const isQueueBusy = typeof options.isQueueBusy === 'function' ? options.isQueueBusy : () => false
  const isModelDownloading = typeof options.isModelDownloading === 'function'
    ? options.isModelDownloading
    : () => false
  const hasReadySdxlModel = typeof options.hasReadySdxlModel === 'function'
    ? options.hasReadySdxlModel
    : () => false
  const localGpuSetup = options.localGpuSetup ?? null
  const localModels = options.localModels ?? null
  const poses = options.poses ?? null
  const minFreeBytes = Number.isFinite(options.minFreeBytes) ? options.minFreeBytes : WARMUP_MIN_FREE_BYTES
  const initialDelayMs = Number.isFinite(options.initialDelayMs) ? options.initialDelayMs : DEFAULT_INITIAL_DELAY_MS
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs) ? options.pollIntervalMs : DEFAULT_POLL_INTERVAL_MS
  const errorCooldownMs = Number.isFinite(options.errorCooldownMs) ? options.errorCooldownMs : DEFAULT_ERROR_COOLDOWN_MS
  const poseLimit = Number.isFinite(options.poseLimit) ? options.poseLimit : DEFAULT_POSE_WARMUP_LIMIT
  const checkDisk = typeof options.checkDisk === 'function' ? options.checkDisk : hasSufficientWarmupDisk
  const onChange = typeof options.onChange === 'function' ? options.onChange : null
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const log = options.log ?? null

  let timer = null
  let disposed = false
  let running = false
  let activeId = ''
  let activeController = null
  let manualPaused = false
  let pausedReason = ''
  let posesWarmed = false
  let diskFreeBytes = null
  let diskTotalBytes = null
  let lastDiskOk = true
  const skippedIds = new Set()
  const cooldownUntil = new Map()
  const itemStates = new Map()

  function getItem(id) {
    return itemStates.get(id) ?? null
  }

  function setItem(id, patch) {
    const prev = itemStates.get(id) ?? {
      id,
      phase: 'idle',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: null,
      speedBps: null,
      etaSec: null,
      message: '',
    }
    const next = { ...prev, ...patch }
    if (next.totalBytes > 0) {
      next.percent = Math.min(100, Math.round((Math.max(0, next.downloadedBytes) / next.totalBytes) * 100))
    }
    itemStates.set(id, next)
    emit()
  }

  function snapshot() {
    const items = []
    for (const item of itemStates.values()) {
      if (item.phase === 'ready' || item.phase === 'idle') continue
      items.push({ ...item })
    }
    // 即使预热器尚未启动，只要用户侧 ControlNet 下载正在跑，也如实投影给队列。
    const cnLive = localGpuSetup?.controlNetProgress?.() ?? null
    if (cnLive && (cnLive.phase === 'downloading' || cnLive.phase === 'checking')) {
      const idx = items.findIndex((entry) => entry.id === WARMUP_ITEM_IDS.CONTROLNET)
      const projected = {
        id: WARMUP_ITEM_IDS.CONTROLNET,
        phase: cnLive.phase,
        priority: cnLive.priority || 'user',
        downloadedBytes: cnLive.downloadedBytes || 0,
        totalBytes: cnLive.totalBytes || 0,
        percent: cnLive.totalBytes > 0
          ? Math.min(100, Math.round((Math.max(0, cnLive.downloadedBytes || 0) / cnLive.totalBytes) * 100))
          : null,
        speedBps: cnLive.speedBps ?? null,
        etaSec: cnLive.etaSec ?? null,
        message: cnLive.message || '',
      }
      if (idx >= 0) items[idx] = projected
      else items.unshift(projected)
    }
    return {
      enabled: Boolean(isEnabled()),
      paused: manualPaused || Boolean(pausedReason),
      pausedReason: manualPaused ? 'paused_by_user' : pausedReason,
      activeId,
      diskFreeBytes,
      diskTotalBytes,
      diskMinFreeBytes: minFreeBytes,
      diskOk: lastDiskOk,
      skippedIds: [...skippedIds],
      items,
    }
  }

  function emit() {
    if (!onChange) return
    try {
      onChange(snapshot())
    } catch {}
  }

  function currentYieldReason() {
    if (disposed) return 'disposed'
    if (!isEnabled()) return 'disabled'
    if (manualPaused) return 'paused_by_user'
    if (isModelDownloading()) return 'model_downloading'
    if (isQueueBusy()) return 'job_running'
    return ''
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  function schedule(delayMs = pollIntervalMs) {
    if (disposed) return
    clearTimer()
    timer = setTimeout(() => {
      timer = null
      void tick()
    }, Math.max(250, delayMs))
    timer.unref?.()
  }

  function abortActiveWarmup(reason) {
    if (!activeController) return
    if (activeId === WARMUP_ITEM_IDS.CONTROLNET) {
      const live = localGpuSetup?.controlNetProgress?.()
      // 仅打断低优先级后台预热，绝不打断用户生图升级过来的高优先级下载。
      if (live?.priority === 'user') return
    }
    pausedReason = reason
    try {
      activeController.abort(Object.assign(new Error(`warmup paused: ${reason}`), { name: 'WarmupPausedError', warmupPaused: true }))
    } catch {}
    if (activeId === WARMUP_ITEM_IDS.CONTROLNET) {
      localGpuSetup?.cancelControlNet?.({ onlyWarmup: true })
    }
    emit()
  }

  function notifyActivity() {
    if (disposed) return
    const reason = currentYieldReason()
    if (reason) {
      abortActiveWarmup(reason)
      schedule(pollIntervalMs)
      return
    }
    if (!running) schedule(Math.min(5_000, pollIntervalMs))
  }

  function pause() {
    manualPaused = true
    pausedReason = 'paused_by_user'
    abortActiveWarmup('paused_by_user')
    emit()
    return snapshot()
  }

  function resume() {
    manualPaused = false
    pausedReason = ''
    cooldownUntil.clear()
    emit()
    schedule(500)
    return snapshot()
  }

  function skip(id) {
    const target = String(id || '').trim()
    if (!target) return snapshot()
    skippedIds.add(target)
    if (activeId === target) {
      abortActiveWarmup('skipped')
    }
    itemStates.delete(target)
    emit()
    schedule(1_000)
    return snapshot()
  }

  function canRunId(id) {
    if (skippedIds.has(id)) return false
    const until = cooldownUntil.get(id) ?? 0
    return until <= now()
  }

  async function runControlNetWarmup(signal) {
    if (!localGpuSetup || typeof localGpuSetup.prepareControlNet !== 'function') return false
    if (!hasReadySdxlModel()) return false
    const state = await localGpuSetup.snapshotControlNet().catch(() => null)
    if (!state?.available || state.ready) {
      setItem(WARMUP_ITEM_IDS.CONTROLNET, { phase: 'ready', downloadedBytes: state?.bytes || 0, totalBytes: state?.bytes || 0 })
      return false
    }
    activeId = WARMUP_ITEM_IDS.CONTROLNET
    setItem(WARMUP_ITEM_IDS.CONTROLNET, {
      phase: 'downloading',
      priority: 'warmup',
      downloadedBytes: 0,
      totalBytes: state?.asset?.bytes || 0,
      message: '',
    })
    try {
      const result = await localGpuSetup.prepareControlNet('', '', {
        signal,
        priority: 'warmup',
        minFreeBytes,
        onProgress: (progress) => {
          if (disposed || signal.aborted) return
          setItem(WARMUP_ITEM_IDS.CONTROLNET, {
            phase: progress.phase || 'downloading',
            priority: progress.priority || 'warmup',
            downloadedBytes: progress.downloadedBytes || 0,
            totalBytes: progress.totalBytes || state?.asset?.bytes || 0,
            speedBps: progress.speedBps ?? null,
            etaSec: progress.etaSec ?? null,
          })
        },
      })
      if (result?.ready) {
        setItem(WARMUP_ITEM_IDS.CONTROLNET, {
          phase: 'ready',
          downloadedBytes: result.bytes || 0,
          totalBytes: result.bytes || 0,
          speedBps: null,
          etaSec: null,
        })
        return true
      }
      if (result?.lowDisk) {
        pausedReason = 'low_disk'
        lastDiskOk = false
        setItem(WARMUP_ITEM_IDS.CONTROLNET, { phase: 'paused', message: '磁盘可用空间不足 10 GB，已暂停后台准备' })
        return false
      }
      if (result?.busy || result?.skipped) {
        setItem(WARMUP_ITEM_IDS.CONTROLNET, { phase: 'paused', message: '' })
        return false
      }
    } catch (error) {
      if (signal.aborted || error?.warmupPaused === true) {
        setItem(WARMUP_ITEM_IDS.CONTROLNET, { phase: 'paused', speedBps: null, etaSec: null })
        return false
      }
      cooldownUntil.set(WARMUP_ITEM_IDS.CONTROLNET, now() + errorCooldownMs)
      itemStates.delete(WARMUP_ITEM_IDS.CONTROLNET)
      log?.info?.(`asset_warmup_controlnet_deferred reason=${String(error?.message ?? error).slice(0, 200)}`)
    } finally {
      activeId = ''
    }
    return false
  }

  async function runLamaWarmup(signal) {
    if (!localModels || typeof localModels.ensureModel !== 'function') return false
    if (localModels.isModelDisabled?.(LAMA_MODEL_ID)) return false
    const ready = await localModels.hasModelReady?.(LAMA_MODEL_ID).catch(() => false)
    if (ready) {
      setItem(WARMUP_ITEM_IDS.LAMA, { phase: 'ready' })
      return false
    }
    activeId = WARMUP_ITEM_IDS.LAMA
    setItem(WARMUP_ITEM_IDS.LAMA, {
      phase: 'downloading',
      priority: 'warmup',
      downloadedBytes: 0,
      totalBytes: 208_044_816,
      message: '',
    })
    try {
      await localModels.ensureModel(LAMA_MODEL_ID)
      if (!signal.aborted) {
        setItem(WARMUP_ITEM_IDS.LAMA, { phase: 'ready', speedBps: null, etaSec: null })
        return true
      }
    } catch (error) {
      if (signal.aborted || error?.warmupPaused === true) {
        setItem(WARMUP_ITEM_IDS.LAMA, { phase: 'paused', speedBps: null, etaSec: null })
        return false
      }
      cooldownUntil.set(WARMUP_ITEM_IDS.LAMA, now() + errorCooldownMs)
      itemStates.delete(WARMUP_ITEM_IDS.LAMA)
      log?.info?.(`asset_warmup_lama_deferred reason=${String(error?.message ?? error).slice(0, 200)}`)
    } finally {
      activeId = ''
    }
    return false
  }

  async function runPosesWarmup(signal) {
    if (posesWarmed || !poses || typeof poses.warmupFeatured !== 'function') return false
    activeId = WARMUP_ITEM_IDS.POSES
    setItem(WARMUP_ITEM_IDS.POSES, {
      phase: 'downloading',
      priority: 'warmup',
      downloadedBytes: 0,
      totalBytes: poseLimit,
      message: '',
    })
    try {
      const result = await poses.warmupFeatured({
        limit: poseLimit,
        signal,
        shouldYield: () => Boolean(currentYieldReason()),
        onProgress: (done, total) => {
          setItem(WARMUP_ITEM_IDS.POSES, {
            phase: 'downloading',
            priority: 'warmup',
            downloadedBytes: done,
            totalBytes: total,
          })
        },
      })
      if (result && !result.paused) {
        posesWarmed = true
        setItem(WARMUP_ITEM_IDS.POSES, {
          phase: 'ready',
          downloadedBytes: result.warmed,
          totalBytes: result.total,
        })
        return true
      }
      setItem(WARMUP_ITEM_IDS.POSES, { phase: 'paused' })
    } catch (error) {
      if (!signal.aborted) {
        cooldownUntil.set(WARMUP_ITEM_IDS.POSES, now() + errorCooldownMs)
        itemStates.delete(WARMUP_ITEM_IDS.POSES)
        log?.info?.(`asset_warmup_poses_deferred reason=${String(error?.message ?? error).slice(0, 200)}`)
      }
    } finally {
      activeId = ''
    }
    return false
  }

  async function tick() {
    if (disposed || running) return
    const yieldReason = currentYieldReason()
    if (yieldReason) {
      pausedReason = yieldReason
      emit()
      schedule(pollIntervalMs)
      return
    }
    const dir = modelsDir()
    if (!dir) {
      schedule(pollIntervalMs)
      return
    }
    const disk = await checkDisk(dir, { minFreeBytes }).catch(() => ({ allowed: false, ok: false, freeBytes: 0, totalBytes: 0, minFreeBytes }))
    diskFreeBytes = disk.ok === false ? null : disk.freeBytes
    diskTotalBytes = disk.ok === false ? null : (disk.totalBytes ?? null)
    lastDiskOk = Boolean(disk.allowed)
    if (!disk.allowed) {
      pausedReason = 'low_disk'
      emit()
      schedule(pollIntervalMs)
      return
    }
    pausedReason = ''
    running = true
    activeController = new AbortController()
    const { signal } = activeController
    try {
      if (canRunId(WARMUP_ITEM_IDS.CONTROLNET)) {
        await runControlNetWarmup(signal)
        if (signal.aborted || currentYieldReason()) return
      }
      if (canRunId(WARMUP_ITEM_IDS.POSES)) {
        await runPosesWarmup(signal)
        if (signal.aborted || currentYieldReason()) return
      }
      if (canRunId(WARMUP_ITEM_IDS.LAMA)) {
        await runLamaWarmup(signal)
      }
    } finally {
      activeController = null
      activeId = ''
      running = false
      emit()
      schedule(pollIntervalMs)
    }
  }

  function start() {
    if (disposed) return
    schedule(initialDelayMs)
  }

  function dispose() {
    disposed = true
    clearTimer()
    abortActiveWarmup('disposed')
  }

  return {
    start,
    tick,
    notifyActivity,
    pause,
    resume,
    skip,
    snapshot,
    dispose,
    isRunning: () => running,
    getItem,
  }
}
