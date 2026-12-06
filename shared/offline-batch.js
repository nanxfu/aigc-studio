/**
 * 离线批量排单规划 + 空闲自动停机看门狗（Phase 3，见 PRD §4.4）。
 *
 * 解决云卡视频创作的最大成本黑洞（空转等待 + 重复文本编码）：
 *  1. `planOfflineBatch(jobs)`：把离线排好的视频任务按 `(presetId, prompt, negativePrompt, offline)`
 *     去重为一次性预编码清单（开机编码落盘 ~2 MB conditioning 后即可卸载文本编码器）；
 *  2. `createIdleAutoStopWatchdog`：队列全部跑完后进入 3–5 分钟空闲倒计时，到期自动触发停机回调。
 */

/** 默认空闲自动停机阈值：4 分钟（PRD 推荐 3–5 分钟）。 */
export const DEFAULT_IDLE_AUTO_STOP_MS = 4 * 60 * 1000
/** 允许配置的最小/最大空闲停机阈值（1 分钟 ~ 30 分钟）。 */
export const MIN_IDLE_AUTO_STOP_MS = 60 * 1000
export const MAX_IDLE_AUTO_STOP_MS = 30 * 60 * 1000

/** 归一空闲停机阈值（毫秒）。 */
export function clampIdleAutoStopMs(value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_IDLE_AUTO_STOP_MS
  return Math.max(MIN_IDLE_AUTO_STOP_MS, Math.min(MAX_IDLE_AUTO_STOP_MS, Math.round(num)))
}

/**
 * 为一批离线排好的视频任务生成执行规划：
 *  - 去重后的批量预编码清单（支持同 Prompt 换 Seed / 调 LoRA 零重复编码）
 *  - 隐私/NSFW 离线文本端判定
 *  - 推荐云卡画像（包含 Wan 2.2 任务时自动绑定 `video-wan22`：24GB VRAM + ≥64GB RAM + ≥500Mbps）
 *
 * @param {Array<object>} jobs
 */
export function planOfflineBatch(jobs) {
  const list = Array.isArray(jobs) ? jobs.filter((item) => item && typeof item === 'object') : []
  const preencodeMap = new Map()
  let hasWan = false
  let hasLtx = false
  let forceOfflineTextEncoder = false

  for (const job of list) {
    const presetId = String(job.presetId || job.preset || '').trim()
    const lowerPreset = presetId.toLowerCase()
    if (lowerPreset.includes('wan')) hasWan = true
    if (lowerPreset.includes('ltx')) hasLtx = true

    const loras = Array.isArray(job.loras) ? job.loras : []
    const isNsfw =
      job.nsfw === true ||
      job.privacyMode === true ||
      loras.some((lora) => lora && lora.nsfw === true)
    if (isNsfw) forceOfflineTextEncoder = true

    const prompt = String(job.prompt || '').trim()
    const negativePrompt = String(job.negativePrompt || '').trim()
    const key = `${presetId}|${prompt}|${negativePrompt}|${isNsfw ? 'offline' : 'auto'}`
    if (!preencodeMap.has(key)) {
      preencodeMap.set(key, {
        key,
        presetId,
        prompt,
        negativePrompt,
        offlineOnly: isNsfw,
        jobIds: [],
      })
    }
    preencodeMap.get(key).jobIds.push(String(job.id || `job-${preencodeMap.get(key).jobIds.length + 1}`))
  }

  const preencodeItems = Array.from(preencodeMap.values())
  const workloadProfileId = hasWan ? 'video-wan22' : hasLtx ? 'video-ltx25' : 'video-wan22'

  return {
    totalJobs: list.length,
    uniquePrompts: preencodeItems.length,
    savedEncodings: Math.max(0, list.length - preencodeItems.length),
    forceOfflineTextEncoder,
    workloadProfileId,
    preencodeItems,
    unloadTextEncoderAfterPreencode: preencodeItems.length > 0,
  }
}

/**
 * 空闲自动停机看门狗（支持注入时钟与定时器，便于离线单测与生产宿主共用）。
 *
 * @param {{
 *   idleTimeoutMs?: number,
 *   onIdleStop: (info: { idleMs: number, triggeredAt: number }) => void | Promise<void>,
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (handle: any) => void,
 * }} options
 */
export function createIdleAutoStopWatchdog(options = {}) {
  const timeoutMs = clampIdleAutoStopMs(options.idleTimeoutMs)
  const onIdleStop = typeof options.onIdleStop === 'function' ? options.onIdleStop : () => {}
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout

  let state = 'disarmed' // disarmed | busy | idle_countdown | stopped
  let idleSince = null
  let timer = null

  function clearActiveTimer() {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }

  function triggerStop() {
    if (state !== 'idle_countdown') return false
    const triggeredAt = now()
    const idleMs = idleSince !== null ? Math.max(0, triggeredAt - idleSince) : timeoutMs
    clearActiveTimer()
    state = 'stopped'
    onIdleStop({ idleMs, triggeredAt })
    return true
  }

  function markBusy() {
    clearActiveTimer()
    idleSince = null
    state = 'busy'
  }

  function markIdle() {
    if (state === 'idle_countdown') return
    clearActiveTimer()
    idleSince = now()
    state = 'idle_countdown'
    timer = setTimer(() => {
      timer = null
      triggerStop()
    }, timeoutMs)
  }

  function checkNow() {
    if (state !== 'idle_countdown' || idleSince === null) return false
    if (now() - idleSince >= timeoutMs) {
      return triggerStop()
    }
    return false
  }

  function cancel() {
    clearActiveTimer()
    idleSince = null
    state = 'disarmed'
  }

  function status() {
    const remainingMs =
      state === 'idle_countdown' && idleSince !== null
        ? Math.max(0, timeoutMs - (now() - idleSince))
        : null
    return {
      state,
      timeoutMs,
      idleSince,
      remainingMs,
    }
  }

  return {
    markBusy,
    markIdle,
    checkNow,
    cancel,
    status,
  }
}
