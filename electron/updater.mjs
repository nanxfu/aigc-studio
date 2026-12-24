/**
 * 应用内更新器（主进程，热更新 + electron-updater 冷更新双轨编排）。
 *
 * 职责边界（docs/M2_8_RELEASE_AND_UPDATER_SPEC.md §3.3 & docs/plans/HOT_AND_COLD_UPDATE_PLAN.md §5.3）：
 *  - 只负责「状态机 + 双轨分发」，不直接操作窗口 / 托盘 / 退出流程；
 *  - `check()` 优先检查热更新清单 `hot-manifest.json`（Ed25519 验签 + `shellAbi` 门禁）；
 *    不兼容 / 无热更 / 404 时再走冷更新（`electron-updater` 或只读版本提示）；
 *  - 安装前的防烧额度护栏统一由 `canInstallNow` 判定，再按 `updateKind` 路由至
 *    `onHotInstallReady(version)`（不退壳热重启）或 `onInstallReady()`（NSIS `quitAndInstall`）；
 *  - 本文件不 import `electron` 与 `electron-updater`：默认实现按需动态导入，
 *    纯 Node 测试可注入假 `autoUpdater` 与假 `hotUpdater`。
 */

import { createLogger } from './logger.mjs'
import { createHotUpdater } from './updater/hot-updater.mjs'
import { resolveInstallForm } from './updater/policy.mjs'
import { SHELL_ABI } from './updater/shell-abi.mjs'
import { hasActiveJobs, isQueueBusy } from '../shared/session-activity.js'
import {
  canInstallNow,
  classifyUpdateError,
  createInitialUpdateState,
  normalizeUpdateState,
} from '../shared/update-state.js'
import { isNewerVersion } from '../shared/version.js'

/** 启动后首次检查延迟：避开本地服务启动、首轮状态轮询与出图抢网络。 */
export const FIRST_CHECK_DELAY_MS = 10_000
/** 自动复查周期（规格 §3.3）。 */
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
/** 发现兼容热更后的后台预下载短延迟：不阻塞 check() 即刻返回 available。 */
export const AUTO_DOWNLOAD_DELAY_MS = 1_500
/** 队列/任务繁忙时延迟重试后台预下载。 */
export const AUTO_DOWNLOAD_BUSY_RETRY_MS = 60_000
/** 后台预下载失败退避基数与上限（按版本指数退避，不把 UI 标红）。 */
export const AUTO_DOWNLOAD_BACKOFF_BASE_MS = 5 * 60_000
export const AUTO_DOWNLOAD_BACKOFF_MAX_MS = 6 * 60 * 60_000
/** 下载进度节流：1% 或 500ms，避免 IPC 风暴。 */
export const PROGRESS_MIN_PERCENT_DELTA = 1
export const PROGRESS_MIN_INTERVAL_MS = 500

/** IPC 通道（electron/preload.cjs 里同名常量必须保持一致）。 */
export const UPDATER_CHANNELS = Object.freeze({
  state: 'aigc:updater-state',
  check: 'aigc:updater-check',
  download: 'aigc:updater-download',
  install: 'aigc:updater-install',
  installOnQuit: 'aigc:updater-install-on-quit',
  openRelease: 'aigc:updater-open-release',
  event: 'aigc:updater-event',
})

const RELEASE_PAGE = 'https://github.com/nanxfu/aigc-studio/releases/tag/v'
const HOT_RELEASE_PAGE = 'https://github.com/nanxfu/aigc-studio/releases/tag/'

/** electron-updater 的 ESM 导入：CJS 包没有命名导出，必须从 default 上取。 */
export async function loadAutoUpdater() {
  const mod = await import('electron-updater')
  const autoUpdater = mod?.autoUpdater ?? mod?.default?.autoUpdater
  if (!autoUpdater) throw new Error('electron-updater 未导出 autoUpdater')
  return autoUpdater
}

/** 版本对应的 GitHub Release 页面。 */
function releasePageOf(version) {
  return version ? `${RELEASE_PAGE}${version}` : null
}

function hotReleasePageOf(tag) {
  return tag ? `${HOT_RELEASE_PAGE}${tag}` : null
}

/** 去掉日志里的用户目录与查询串（electron-updater 会打印缓存目录 / 下载 URL）。 */
function sanitizeUpdaterLog(text) {
  return String(text ?? '')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, '<home>')
    .replace(/\/Users\/[^/\s]+/g, '<home>')
    .replace(/\/home\/[^/\s]+/g, '<home>')
    .replace(/\?[^\s]*/g, '')
    .slice(0, 500)
}

/** electron-updater 的 logger 适配：info/debug 丢弃，warn/error 脱敏后落盘。 */
function loggerAdapter(log) {
  const write = (level) => (message) => {
    const text = sanitizeUpdaterLog(message)
    if (level === 'error') log.warn(`updater: ${text}`)
    else log.debug(`updater: ${text}`)
  }
  return {
    info: () => {},
    debug: () => {},
    warn: write('warn'),
    error: write('error'),
  }
}

/**
 * 创建更新器。
 *
 * @param {object} options
 * @param {object} [options.autoUpdater] 注入实现（缺省仅在 canColdUpdate 时动态加载 electron-updater）
 * @param {object} [options.bundleManager] 热更新包管理器
 * @param {object} [options.hotUpdater] 注入热更新器（缺省在传入 bundleManager 且允许热更新时自动创建）
 * @param {object} options.policy `resolveInstallForm()` 的返回值
 * @param {string} options.currentVersion 壳层当前版本号（`app.getVersion()`）
 * @param {() => Promise<object | null>} [options.getSettings] 读本地服务 `/api/app-settings` 的 update 段
 * @param {() => Promise<object>} [options.getServerState] 安装护栏：重新拉 `/api/state` 并附 `{at, ok}`
 * @param {(opts: { source: string, mirrorUrl: string }) => Promise<object | null>} [options.checkColdFallback]
 *   `canColdUpdate === false`（如 Portable / mac-unsigned）时的冷更新只读检查回退
 * @param {() => void} [options.onInstallReady] 冷更新护栏通过后由主进程置 pendingInstall 并退出
 * @param {(version: string) => Promise<{ ok: boolean, rolledBack?: boolean, rollbackNotice?: object }>} [options.onHotInstallReady]
 *   热更新护栏通过后由主进程执行不退壳热重启
 * @param {(state: object) => void} [options.onStateChange]
 * @param {object} [options.log]
 * @param {() => number} [options.now]
 */
export async function createUpdater(options = {}) {
  const log = options.log ?? createLogger('updater')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const policy = options.policy ?? resolveInstallForm({ isPackaged: false })
  const canColdUpdate = policy.canColdUpdate ?? policy.canAutoUpdate === true
  const canHotUpdate = policy.canHotUpdate === true
  const updaterEnabled = canColdUpdate || canHotUpdate
  const shellVersion = typeof options.currentVersion === 'string' ? options.currentVersion : ''
  const bundleManager = options.bundleManager ?? null
  const getSettings = typeof options.getSettings === 'function' ? options.getSettings : async () => null
  const getServerState = typeof options.getServerState === 'function' ? options.getServerState : async () => null
  const checkColdFallback = typeof options.checkColdFallback === 'function' ? options.checkColdFallback : null
  const onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null
  const onCheckResult = typeof options.onCheckResult === 'function' ? options.onCheckResult : null
  const onInstallReady = typeof options.onInstallReady === 'function' ? options.onInstallReady : null
  const onHotInstallReady = typeof options.onHotInstallReady === 'function' ? options.onHotInstallReady : null
  const autoDownloadDelayMs =
    Number.isFinite(options.autoDownloadDelayMs) && options.autoDownloadDelayMs >= 0
      ? options.autoDownloadDelayMs
      : AUTO_DOWNLOAD_DELAY_MS
  const autoDownloadBusyRetryMs =
    Number.isFinite(options.autoDownloadBusyRetryMs) && options.autoDownloadBusyRetryMs >= 0
      ? options.autoDownloadBusyRetryMs
      : AUTO_DOWNLOAD_BUSY_RETRY_MS
  const autoDownloadBackoffBaseMs =
    Number.isFinite(options.autoDownloadBackoffBaseMs) && options.autoDownloadBackoffBaseMs >= 0
      ? options.autoDownloadBackoffBaseMs
      : AUTO_DOWNLOAD_BACKOFF_BASE_MS

  const autoUpdater = options.autoUpdater ?? (canColdUpdate ? await loadAutoUpdater() : null)
  const hotUpdater =
    options.hotUpdater !== undefined
      ? options.hotUpdater
      : bundleManager && canHotUpdate
        ? createHotUpdater({ bundleManager, logger: log })
        : null

  const activeBundleVersion = () => bundleManager?.getActiveVersion?.() || shellVersion
  const currentShellAbi = () => bundleManager?.getShellAbi?.() ?? SHELL_ABI

  let state = createInitialUpdateState({
    form: policy.form,
    mode: policy.mode,
    canAutoUpdate: policy.canAutoUpdate,
    canHotUpdate,
    current: activeBundleVersion(),
    bundleVersion: activeBundleVersion(),
    shellVersion,
    shellAbi: currentShellAbi(),
    rollbackNotice: bundleManager?.getLastRollbackNotice?.() ?? null,
    source: policy.forcedDev ? 'custom' : 'github',
  })
  let source = policy.forcedDev ? 'custom' : 'github'
  let mirrorUrl = policy.feedUrl || ''
  let autoCheck = true
  let autoHotUpdate = true
  let disposed = false
  let checkInFlight = null
  let downloadInFlight = null
  let activeDownloadBackground = false
  let firstTimer = null
  let intervalTimer = null
  let autoDownloadTimer = null
  let declinedQuitKey = null
  let autoDownloadBackoff = { version: null, failures: 0, nextRetryAt: 0 }
  let lastProgress = { percent: -1, at: 0 }
  let lastErrorFingerprint = ''
  let activeHotManifest = null

  function clearAutoDownloadTimer() {
    if (autoDownloadTimer) {
      clearTimeout(autoDownloadTimer)
      autoDownloadTimer = null
    }
  }

  function resetAutoDownloadBackoff() {
    autoDownloadBackoff = { version: null, failures: 0, nextRetryAt: 0 }
  }

  function quitKeyOf(kind, version) {
    return kind && version ? `${kind}:${version}` : null
  }

  function shouldAutoEnableQuit(kind, version) {
    const key = quitKeyOf(kind, version)
    return Boolean(key && autoCheck && autoHotUpdate && declinedQuitKey !== key)
  }

  function canAutoDownloadKind(kind) {
    if (kind === 'hot') return Boolean(canHotUpdate && hotUpdater)
    if (kind === 'cold') return Boolean(canColdUpdate && autoUpdater)
    return false
  }

  function scheduleAutoDownload(kind, version, delayMs = autoDownloadDelayMs) {
    clearAutoDownloadTimer()
    if (disposed || !canAutoDownloadKind(kind) || !autoCheck || !autoHotUpdate) return
    if (!version) return
    if (kind === 'hot' && activeHotManifest?.version !== version) return
    if (kind === 'cold' && state.latest !== version) return
    if (autoDownloadBackoff.version === version && now() < autoDownloadBackoff.nextRetryAt) {
      return
    }
    autoDownloadTimer = setTimeout(() => {
      autoDownloadTimer = null
      void runScheduledAutoDownload(kind, version)
    }, delayMs)
    autoDownloadTimer.unref?.()
  }

  async function runScheduledAutoDownload(targetKind, targetVersion) {
    if (disposed || !canAutoDownloadKind(targetKind)) return
    await syncSettings()
    if (disposed || !autoCheck || !autoHotUpdate) return
    if (
      state.status !== 'available' ||
      state.updateKind !== targetKind ||
      state.latest !== targetVersion
    ) {
      return
    }
    if (targetKind === 'hot' && activeHotManifest?.version !== targetVersion) return
    let serverState = null
    try {
      serverState = await getServerState()
    } catch {
      serverState = null
    }
    if (
      serverState &&
      typeof serverState === 'object' &&
      serverState.ok !== false &&
      (isQueueBusy(serverState) || hasActiveJobs(serverState))
    ) {
      log.info(`update_auto_download_deferred kind=${targetKind} version=${targetVersion} reason=busy`)
      scheduleAutoDownload(targetKind, targetVersion, autoDownloadBusyRetryMs)
      return
    }
    await download({ background: true })
  }

  function emit() {
    try {
      onStateChange?.(state)
    } catch (error) {
      log.warn(`推送更新状态失败：${error?.message ?? error}`)
    }
  }

  function patch(next) {
    state = normalizeUpdateState({
      ...state,
      current: activeBundleVersion(),
      bundleVersion: activeBundleVersion(),
      shellVersion,
      shellAbi: currentShellAbi(),
      canHotUpdate,
      ...next,
    })
    emit()
    return state
  }

  /** 状态迁移日志：只记形态 / 来源 / 通道 / 状态 / 错误码，不记 URL 与目录。 */
  function transition(reason, extra = '') {
    log.info(
      `update_state form=${state.form} source=${state.source} kind=${state.updateKind ?? 'none'} status=${state.status} reason=${reason}${extra}`,
    )
  }

  /**
   * electron-updater 同时通过 error 事件和 Promise rejection 报同一个错误。
   * 以状态 + 错误码 + 文案去重，避免 UI 在同一次失败里收到两次广播。
   */
  function applyError(error, reason) {
    const code = classifyUpdateError(error, 'unknown')
    const message = String(error?.message ?? error ?? '').slice(0, 400)
    const fingerprint = `${code}\u0000${message}`
    if (state.status === 'error' && lastErrorFingerprint === fingerprint) return state
    lastErrorFingerprint = fingerprint
    patch({
      status: 'error',
      progress: null,
      error: { code, message },
    })
    transition(reason, ` code=${code}`)
    return state
  }

  function emitProgress(progress) {
    const percent = Number(progress?.percent)
    const at = now()
    const safePercent = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0
    // 节流：1% 或 500ms 才推一次（首次进度立即推）。
    if (
      lastProgress.percent >= 0 &&
      safePercent - lastProgress.percent < PROGRESS_MIN_PERCENT_DELTA &&
      at - lastProgress.at < PROGRESS_MIN_INTERVAL_MS
    ) {
      return
    }
    lastProgress = { percent: safePercent, at }
    patch({
      status: 'downloading',
      progress: {
        percent: safePercent,
        transferred: Number(progress?.transferred) || 0,
        total: Number(progress?.total) || 0,
        bytesPerSecond: Number(progress?.bytesPerSecond) || 0,
      },
      error: null,
    })
  }

  // ── electron-updater 初始化（仅 canColdUpdate 或注入替身时） ──────────────
  if (autoUpdater) {
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    autoUpdater.allowPrerelease = false
    autoUpdater.allowDowngrade = false
    // 不显式设置 autoUpdater.channel = 'stable'：electron-updater 会改拉 stable.yml
    // 而非 electron-builder 默认产出的 latest.yml，且 allowPrerelease=false 时 404 不回退。
    try {
      autoUpdater.logger = loggerAdapter(log)
    } catch {
      // 某些版本 logger 是只读属性：忽略。
    }
    if (policy.forcedDev) {
      try {
        autoUpdater.forceDevUpdateConfig = true
      } catch {
        // ignore
      }
    }

    autoUpdater.on('checking-for-update', () => {
      if (state.status !== 'checking') {
        patch({ status: 'checking', progress: null, error: null })
        transition('checking')
      }
    })

    autoUpdater.on('update-available', (info) => {
      activeHotManifest = null
      const latest = typeof info?.version === 'string' ? info.version : state.latest
      const key = quitKeyOf('cold', latest)
      if (declinedQuitKey && declinedQuitKey !== key) {
        declinedQuitKey = null
      }
      // 若当前正运行比冷包更新的热更业务包，不应提示倒退冷包（但通常冷包版本 >= 热更版本）。
      patch({
        latest,
        updateKind: 'cold',
        status: 'available',
        checkedAt: new Date(now()).toISOString(),
        releaseName: typeof info?.releaseName === 'string' ? info.releaseName : state.releaseName,
        releaseNotes: info?.releaseNotes ?? state.releaseNotes,
        releaseUrl: source === 'custom' ? (mirrorUrl || null) : releasePageOf(latest),
        progress: null,
        error: null,
      })
      transition('available', ` latest=${latest ?? ''}`)
      if (latest && autoCheck && autoHotUpdate) {
        scheduleAutoDownload('cold', latest)
      }
    })

    autoUpdater.on('update-not-available', (info) => {
      const latest = typeof info?.version === 'string' ? info.version : activeBundleVersion()
      patch({
        latest,
        updateKind: null,
        status: 'up-to-date',
        checkedAt: new Date(now()).toISOString(),
        releaseUrl: null,
        releaseNotes: null,
        progress: null,
        error: null,
      })
      transition('up-to-date', ` latest=${latest ?? ''}`)
    })

    autoUpdater.on('download-progress', emitProgress)

    autoUpdater.on('update-downloaded', (info) => {
      const latest = typeof info?.version === 'string' ? info.version : state.latest
      resetAutoDownloadBackoff()
      const autoQuit = shouldAutoEnableQuit('cold', latest)
      patch({
        latest,
        updateKind: 'cold',
        status: 'downloaded',
        installOnQuit: autoQuit,
        checkedAt: state.checkedAt ?? new Date(now()).toISOString(),
        releaseName: typeof info?.releaseName === 'string' ? info.releaseName : state.releaseName,
        releaseNotes: info?.releaseNotes ?? state.releaseNotes,
        progress: null,
        error: null,
      })
      transition('downloaded', ` latest=${latest ?? ''}${autoQuit ? ' installOnQuit=true' : ''}`)
    })

    autoUpdater.on('error', (error) => {
      if (activeDownloadBackground) return
      applyError(error, 'error')
    })
  }

  /** 应用更新源：github 用 app-update.yml / Pages 清单，custom 用 generic provider。 */
  function applySource(nextSource, nextMirror) {
    // 开发联调固定走本地 feed，不受设置里的更新源影响。
    const normalizedSource = policy.forcedDev ? 'custom' : nextSource === 'custom' ? 'custom' : 'github'
    const normalizedMirror = policy.forcedDev
      ? String(policy.feedUrl ?? '').trim()
      : normalizedSource === 'custom' ? String(nextMirror ?? '').trim() : ''
    const changed = normalizedSource !== source || normalizedMirror !== mirrorUrl
    source = normalizedSource
    mirrorUrl = normalizedMirror
    if (!changed) return
    clearAutoDownloadTimer()
    resetAutoDownloadBackoff()
    declinedQuitKey = null
    activeHotManifest = null
    if (autoUpdater) {
      try {
        if (source === 'custom') {
          autoUpdater.setFeedURL({ provider: 'generic', url: mirrorUrl })
        } else {
          // 从自定义镜像切回 GitHub：清掉缓存的 generic provider，下次检查重新读 app-update.yml。
          autoUpdater.clientPromise = null
        }
      } catch (error) {
        log.warn(`设置更新源失败：${error?.message ?? error}`)
      }
    }
    // 源变更后旧结果作废；下次检查重新判定。
    patch({
      source,
      latest: null,
      hasUpdate: false,
      updateKind: null,
      status: 'idle',
      releaseUrl: null,
      releaseName: null,
      releaseNotes: null,
      checkedAt: null,
      error: null,
    })
  }

  /** 读取本地服务的 update 段；返回是否允许自动检查。 */
  async function syncSettings() {
    let settings = null
    try {
      settings = await getSettings()
    } catch (error) {
      log.debug(`读取更新配置失败（沿用当前值）：${error?.message ?? error}`)
    }
    if (settings && typeof settings === 'object') {
      autoCheck = settings.updateCheck !== false
      autoHotUpdate = settings.autoHotUpdate !== false
      if (!autoCheck || !autoHotUpdate) clearAutoDownloadTimer()
      applySource(settings.updateSource, settings.updateMirrorUrl)
    }
    return autoCheck
  }

  async function runColdCheck(hotOutcome = null) {
    if (autoUpdater && canColdUpdate) {
      await autoUpdater.checkForUpdates()
      return state
    }
    if (checkColdFallback) {
      const snap = await checkColdFallback({ source, mirrorUrl })
      if (snap?.error) {
        applyError(snap.error, 'cold_fallback_failed')
        return state
      }
      const activeVer = activeBundleVersion()
      const candidateLatest = snap?.latest || activeVer
      const hasColdUpdate = Boolean(snap?.hasUpdate && isNewerVersion(candidateLatest, activeVer))
      if (hasColdUpdate) {
        patch({
          latest: candidateLatest,
          updateKind: 'cold',
          status: 'available',
          checkedAt: snap.checkedAt || new Date(now()).toISOString(),
          releaseName: snap.releaseName || null,
          releaseNotes: snap.releaseNotes ?? null,
          releaseUrl: snap.releaseUrl || (source === 'custom' ? (mirrorUrl || null) : releasePageOf(candidateLatest)),
          progress: null,
          error: null,
        })
        transition('available', ` latest=${candidateLatest}`)
        return state
      }
      patch({
        latest: activeVer,
        updateKind: null,
        status: 'up-to-date',
        checkedAt: snap?.checkedAt || new Date(now()).toISOString(),
        releaseUrl: null,
        releaseNotes: null,
        progress: null,
        error: null,
      })
      transition('up-to-date', ` latest=${activeVer}`)
      return state
    }

    if (hotOutcome?.status === 'network_error' && hotOutcome.error) {
      applyError(hotOutcome.error, 'hot_check_failed')
      return state
    }
    const activeVer = activeBundleVersion()
    patch({
      latest: activeVer,
      updateKind: null,
      status: 'up-to-date',
      checkedAt: new Date(now()).toISOString(),
      releaseUrl: null,
      releaseNotes: null,
      progress: null,
      error: null,
    })
    transition('up-to-date', ` latest=${activeVer}`)
    return state
  }

  // ── 动作 ──────────────────────────────────────────────────────────────
  async function check({ manual = false } = {}) {
    if (disposed || !updaterEnabled) return state
    if (!manual) {
      const enabled = await syncSettings()
      if (!enabled) return state
    } else {
      await syncSettings()
    }
    if (checkInFlight) return checkInFlight
    checkInFlight = Promise.resolve()
      .then(async () => {
        if (hotUpdater && canHotUpdate) {
          patch({ status: 'checking', progress: null, error: null })
          transition('checking')
          let hotOutcome = null
          try {
            hotOutcome = await hotUpdater.check({
              source,
              mirrorUrl,
              activeVersion: activeBundleVersion(),
              allowInsecure: Boolean(policy.forcedDev),
            })
          } catch (hotError) {
            // Ed25519 验签失败 / 清单格式篡改：立即报错阻断，绝不悄然放行。
            applyError(hotError, 'hot_manifest_rejected')
            return state
          }

          if (hotOutcome?.status === 'available' && hotOutcome.manifest) {
            const manifest = hotOutcome.manifest
            activeHotManifest = manifest
            const hotQuitKey = quitKeyOf('hot', manifest.version)
            if (declinedQuitKey && declinedQuitKey !== hotQuitKey) {
              declinedQuitKey = null
            }
            const alreadyReady = bundleManager?.isBundleReady?.(manifest.version) === true
            if (alreadyReady) clearAutoDownloadTimer()
            const autoQuit = alreadyReady && shouldAutoEnableQuit('hot', manifest.version)
            patch({
              latest: manifest.version,
              updateKind: 'hot',
              status: alreadyReady ? 'downloaded' : 'available',
              installOnQuit: autoQuit,
              checkedAt: new Date(now()).toISOString(),
              releaseName: manifest.releaseName || manifest.bundle.tag,
              releaseNotes: manifest.releaseNotes ?? null,
              releaseUrl: source === 'custom' ? (mirrorUrl || null) : hotReleasePageOf(manifest.bundle.tag),
              progress: null,
              error: null,
            })
            transition(
              alreadyReady ? 'downloaded' : 'available',
              ` latest=${manifest.version}${autoQuit ? ' installOnQuit=true' : ''}`,
            )
            if (!alreadyReady && autoCheck && autoHotUpdate) {
              scheduleAutoDownload('hot', manifest.version)
            }
            return state
          }

          clearAutoDownloadTimer()
          activeHotManifest = null
          return runColdCheck(hotOutcome)
        }

        if (autoUpdater) {
          await autoUpdater.checkForUpdates()
        }
        return state
      })
      .catch((error) => {
        applyError(error, 'check_failed')
        return state
      })
      .finally(() => {
        checkInFlight = null
      })
    await checkInFlight
    if (onCheckResult) {
      try {
        onCheckResult({
          source,
          updateOwner: 'electron',
          status: state.status === 'error' ? 'error' : 'ok',
          hasUpdate: state.hasUpdate === true,
          ...(state.updateKind ? { updateKind: state.updateKind } : {}),
          ...(state.latest ? { latestVersion: state.latest } : {}),
          ...(state.status === 'error' && state.error?.code ? { errorCode: String(state.error.code).slice(0, 48) } : {}),
        })
      } catch {}
    }
    return state
  }

  async function download({ background = false } = {}) {
    if (disposed || !updaterEnabled) return state
    if (downloadInFlight) {
      if (!background) activeDownloadBackground = false
      return downloadInFlight
    }
    if (state.status === 'downloading' || state.status === 'applying') return state
    // 下载失败后允许直接从 error 重试；检查失败（没有待下载版本）仍拒绝。
    // 后台预下载绝不自动从 error 状态重试。
    const retryAfterError =
      !background &&
      state.status === 'error' &&
      state.hasUpdate === true &&
      typeof state.latest === 'string' &&
      state.latest.length > 0
    if (state.status !== 'available' && !retryAfterError) return state

    const isHot = state.updateKind === 'hot' && activeHotManifest && hotUpdater && canHotUpdate
    if (!isHot && (!autoUpdater || !canColdUpdate)) return state

    clearAutoDownloadTimer()
    lastProgress = { percent: -1, at: 0 }
    activeDownloadBackground = Boolean(background)
    const targetManifest = isHot ? activeHotManifest : null
    const targetKind = isHot ? 'hot' : 'cold'
    const targetVersion = isHot ? targetManifest.version : state.latest

    const task = Promise.resolve()
      .then(async () => {
        if (isHot && targetManifest) {
          patch({
            status: 'downloading',
            progress: { percent: 0, transferred: 0, total: targetManifest.bundle.size, bytesPerSecond: 0 },
            error: null,
          })
          await hotUpdater.download({
            manifest: targetManifest,
            source,
            mirrorUrl,
            allowInsecure: Boolean(policy.forcedDev),
            onProgress: emitProgress,
          })
          if (disposed || activeHotManifest?.version !== targetManifest.version) {
            return state
          }
          resetAutoDownloadBackoff()
          const autoQuit = shouldAutoEnableQuit('hot', targetManifest.version)
          patch({
            latest: targetManifest.version,
            updateKind: 'hot',
            status: 'downloaded',
            installOnQuit: autoQuit,
            progress: null,
            error: null,
          })
          transition('downloaded', ` latest=${targetManifest.version}${autoQuit ? ' installOnQuit=true' : ''}`)
          return state
        }
        await autoUpdater.downloadUpdate()
        return state
      })
      .catch((error) => {
        if (activeDownloadBackground && targetVersion) {
          const code = classifyUpdateError(error, 'unknown')
          const failures =
            autoDownloadBackoff.version === targetVersion
              ? autoDownloadBackoff.failures + 1
              : 1
          const delay = Math.min(
            AUTO_DOWNLOAD_BACKOFF_MAX_MS,
            autoDownloadBackoffBaseMs * 3 ** (failures - 1),
          )
          autoDownloadBackoff = {
            version: targetVersion,
            failures,
            nextRetryAt: now() + delay,
          }
          log.warn(
            `update_auto_download_failed kind=${targetKind} version=${targetVersion} code=${code} ` +
              `failures=${failures} retryInMs=${delay} msg=${sanitizeUpdaterLog(error?.message ?? error)}`,
          )
          if (
            !disposed &&
            state.updateKind === targetKind &&
            state.latest === targetVersion &&
            (!isHot || activeHotManifest?.version === targetVersion)
          ) {
            patch({
              status: 'available',
              progress: null,
              error: null,
            })
            transition('auto_download_deferred', ` kind=${targetKind} code=${code}`)
          }
          return state
        }
        applyError(error, 'download_failed')
        return state
      })
      .finally(() => {
        if (downloadInFlight === task) {
          downloadInFlight = null
          activeDownloadBackground = false
        }
      })
    downloadInFlight = task
    try {
      await task
    } finally {
      if (downloadInFlight === task) {
        downloadInFlight = null
        activeDownloadBackground = false
      }
    }
    return state
  }

  /**
   * 安装护栏（规格 §3.4）：先重新拉 `/api/state`，活跃会话 / 排队任务时阻止安装。
   *
   * 通过后按 `updateKind` 分发：
   *  - `'hot'`：调用 `onHotInstallReady(version)` 执行不退壳热重启；
   *  - `'cold'`：调用 `onInstallReady()` 走 `pendingInstall → app.quit() → shutdown() → quitAndInstall()`。
   */
  async function install() {
    if (disposed || !updaterEnabled) return { ok: false, reason: 'unsupported_form' }
    let serverState = null
    try {
      serverState = await getServerState()
    } catch (error) {
      log.warn(`安装前读取云端状态失败：${error?.message ?? error}`)
      serverState = null
    }
    const gate = canInstallNow({ state, serverState, now: now() })
    if (!gate.ok) {
      log.info(`update_install_blocked reason=${gate.reason} status=${state.status} kind=${state.updateKind ?? 'none'}`)
      return gate
    }

    if (state.updateKind === 'hot') {
      if (!onHotInstallReady || !state.latest) return { ok: false, reason: 'unsupported_form' }
      const targetVersion = state.latest
      patch({ status: 'applying', progress: null, error: null })
      transition('applying', ` target=${targetVersion}`)
      try {
        const res = await onHotInstallReady(targetVersion)
        if (res?.ok) {
          clearAutoDownloadTimer()
          resetAutoDownloadBackoff()
          declinedQuitKey = null
          activeHotManifest = null
          patch({
            current: targetVersion,
            bundleVersion: targetVersion,
            latest: targetVersion,
            hasUpdate: false,
            updateKind: null,
            status: 'up-to-date',
            installOnQuit: false,
            releaseUrl: null,
            releaseNotes: null,
            rollbackNotice: null,
            error: null,
          })
          transition('applied', ` active=${targetVersion}`)
          return { ok: true, reason: null }
        }
        if (res?.rolledBack) {
          onHotRollback(res.rollbackNotice)
          return { ok: false, reason: 'unknown', rolledBack: true }
        }
        patch({ status: 'downloaded', error: null })
        return { ok: false, reason: res?.reason || 'unknown' }
      } catch (error) {
        log.error('热更新应用失败', error)
        patch({ status: 'downloaded' })
        return { ok: false, reason: 'unknown' }
      }
    }

    log.info('update_install_ready：交给主进程执行 shutdown → quitAndInstall')
    try {
      onInstallReady?.()
    } catch (error) {
      log.error('触发安装流程失败', error)
      return { ok: false, reason: 'unknown' }
    }
    return { ok: true, reason: null }
  }

  /** 下载完成后切换「退出时安装」；未下载完成时忽略。 */
  function setInstallOnQuit(value) {
    const next = value === true
    if (next && state.status !== 'downloaded') return state
    const key = quitKeyOf(state.updateKind, state.latest)
    if (key) {
      if (!next) {
        declinedQuitKey = key
      } else if (declinedQuitKey === key) {
        declinedQuitKey = null
      }
    }
    patch({ installOnQuit: next })
    log.info(`update_install_on_quit value=${next} kind=${state.updateKind ?? 'cold'}`)
    return state
  }

  /** 真正执行冷安装（只在 before-quit 的 shutdown 完成后调用）。 */
  function quitAndInstall() {
    if (!autoUpdater) return false
    try {
      autoUpdater.quitAndInstall(true, true)
      return true
    } catch (error) {
      log.error('quitAndInstall 失败', error)
      return false
    }
  }

  /** 主进程发生热更自动回滚时刷新更新器状态并向渲染进程广播回滚提示。 */
  function onHotRollback(rollbackNotice) {
    clearAutoDownloadTimer()
    resetAutoDownloadBackoff()
    activeHotManifest = null
    patch({
      latest: activeBundleVersion(),
      hasUpdate: false,
      updateKind: null,
      status: 'up-to-date',
      installOnQuit: false,
      progress: null,
      releaseUrl: null,
      releaseNotes: null,
      rollbackNotice: rollbackNotice ?? bundleManager?.getLastRollbackNotice?.() ?? null,
      error: null,
    })
    transition('rollback', ` to=${activeBundleVersion()}`)
  }

  /** 30 秒健康期满正式提交后同步一次当前状态。 */
  function onHotCommitted(version) {
    patch({
      current: version || activeBundleVersion(),
      bundleVersion: version || activeBundleVersion(),
      rollbackNotice: null,
    })
  }

  function start() {
    if (disposed || !updaterEnabled) {
      log.info(`更新器未启用：form=${policy.form} reason=${policy.reason ?? 'readonly'}`)
      return
    }
    log.info(
      `更新器已启用：form=${policy.form} source=${source} autoCheck=${autoCheck} ` +
        `canCold=${canColdUpdate} canHot=${canHotUpdate}` +
        `${policy.forcedDev ? '（开发联调）' : ''}`,
    )
    firstTimer = setTimeout(() => {
      firstTimer = null
      void check()
    }, FIRST_CHECK_DELAY_MS)
    firstTimer.unref?.()
    intervalTimer = setInterval(() => {
      void check()
    }, CHECK_INTERVAL_MS)
    intervalTimer.unref?.()
  }

  function dispose() {
    disposed = true
    clearAutoDownloadTimer()
    if (firstTimer) clearTimeout(firstTimer)
    if (intervalTimer) clearInterval(intervalTimer)
    firstTimer = null
    intervalTimer = null
  }

  // 启动时先应用一次配置（不触发网络）。
  try {
    const settings = await getSettings()
    if (settings && typeof settings === 'object') {
      autoCheck = settings.updateCheck !== false
      autoHotUpdate = settings.autoHotUpdate !== false
      applySource(settings.updateSource, settings.updateMirrorUrl)
    }
  } catch {
    // 本地服务未就绪：等首次 check 时再同步。
  }

  return {
    policy,
    getState: () => state,
    isAutoCheckEnabled: () => autoCheck,
    isAutoHotUpdateEnabled: () => autoHotUpdate,
    check,
    download,
    install,
    setInstallOnQuit,
    quitAndInstall,
    onHotRollback,
    onHotCommitted,
    setSource(nextSource, nextMirror) {
      applySource(nextSource, nextMirror)
      return state
    },
    start,
    dispose,
  }
}
