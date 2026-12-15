/**
 * 自动更新 IPC（主进程侧）。
 *
 * 只注册 preload 已固定的 `aigc:updater-*` 通道；通道名与返回形状保持不变。
 * 运行形态与状态机仍在 `electron/updater.mjs`，这里仅负责授权、只读降级和窗口广播。
 */

import { BrowserWindow, ipcMain, shell } from 'electron'

import { UPDATER_CHANNELS } from '../updater.mjs'
import { classifyUpdateError, normalizeUpdateState } from '../../shared/update-state.js'

/**
 * 注册更新 IPC。
 *
 * @param {object} options
 * @param {() => Electron.BrowserWindow | null} options.getMainWindow 当前主窗口
 * @param {() => object | null} options.getUpdater 已创建的自更新器（只读形态为 null）
 * @param {() => object} options.getUpdatePolicy 安装形态（用于只读状态）
 * @param {() => object} [options.getServerHost] 读本地服务主机（只读状态/检查）
 * @param {(state: object) => void} options.onStateChange 状态广播
 * @param {object} options.logger
 * @param {number} [options.stateTimeoutMs]
 * @param {string} [options.currentVersion]
 */
export function registerUpdaterIpc(options) {
  const {
    getMainWindow,
    getUpdater,
    getUpdatePolicy,
    getServerHost,
    onStateChange,
    logger,
    stateTimeoutMs = 2_500,
    currentVersion = '',
    shellVersion = '',
    shellAbi = null,
  } = options

  const authorized = (event) => {
    const mainWindow = getMainWindow?.()
    return Boolean(mainWindow && !mainWindow.isDestroyed() && event?.sender === mainWindow.webContents)
  }
  const handle = (channel, handler) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, ...args) => {
      if (!authorized(event)) return null
      return handler(event, ...args)
    })
  }

  /** 只读形态的状态：把本地服务的 `/api/state.update` 快照并进统一状态形状。 */
  function readonlyStateOf(snapshot) {
    const policy = getUpdatePolicy?.()
    const base = {
      mode: 'readonly',
      form: policy?.form ?? 'unsupported',
      canAutoUpdate: false,
      canHotUpdate: policy?.canHotUpdate === true,
      current: currentVersion,
      bundleVersion: currentVersion,
      shellVersion: shellVersion || currentVersion,
      shellAbi,
      source: snapshot?.source,
    }
    if (!snapshot || typeof snapshot !== 'object' || snapshot.mode === 'electron') {
      return normalizeUpdateState({ ...base, status: 'idle' })
    }
    const status = snapshot.error
      ? 'error'
      : snapshot.hasUpdate
        ? 'available'
        : snapshot.latest
          ? 'up-to-date'
          : 'idle'
    return normalizeUpdateState({
      ...base,
      latest: snapshot.latest,
      hasUpdate: snapshot.hasUpdate === true,
      status,
      releaseUrl: snapshot.releaseUrl,
      releaseName: snapshot.releaseName,
      checkedAt: snapshot.checkedAt,
      error: snapshot.error || null,
    })
  }

  /** 读一次 `/api/state` 并归一成只读状态（失败时返回 idle，不抛错）。 */
  async function readOnlyUpdateState() {
    const host = getServerHost?.()
    if (!host?.isReady()) return readonlyStateOf(null)
    try {
      const payload = await host.request('/api/state', { timeoutMs: stateTimeoutMs })
      return readonlyStateOf(payload?.update)
    } catch (error) {
      logger.debug(`读取只读更新状态失败：${error?.message ?? error}`)
      return readonlyStateOf(null)
    }
  }

  /** 只读形态的「立即检查」：POST /api/update/check（自动检查关闭时也可用）。 */
  async function readOnlyCheck() {
    const host = getServerHost?.()
    if (!host?.isReady()) {
      const state = readonlyStateOf({ error: 'offline' })
      onStateChange(state)
      return state
    }
    try {
      // 服务端内含 fetch + curl 两段降级，总耗时可能超过 8 秒，这里放宽到 15 秒避免提前超时吞错。
      const payload = await host.request('/api/update/check', { method: 'POST', timeoutMs: 15_000 })
      if (payload?.mode === 'electron') return readonlyStateOf(null)
      const state = readonlyStateOf(payload?.update)
      // 只读形态没有主进程状态机：手动检查后主动广播一次，顶栏与设置区同步刷新。
      onStateChange(state)
      return state
    } catch (error) {
      logger.warn(`只读版本检查失败：${error?.message ?? error}`)
      const state = readonlyStateOf({
        error: {
          code: classifyUpdateError(error, 'offline'),
          message: String(error?.message ?? error ?? '').slice(0, 400),
        },
      })
      onStateChange(state)
      return state
    }
  }

  /** 打开发布页 / 镜像下载页：只放行 https。 */
  async function openReleaseUrl(rawUrl) {
    try {
      const url = new URL(String(rawUrl ?? ''))
      if (url.protocol !== 'https:') return false
      await shell.openExternal(url.toString())
      return true
    } catch (error) {
      logger.warn(`打开发布页失败：${error?.message ?? error}`)
      return false
    }
  }

  const updaterOf = () => getUpdater?.() ?? null
  handle(UPDATER_CHANNELS.state, async () => (updaterOf() ? updaterOf().getState() : readOnlyUpdateState()))
  handle(UPDATER_CHANNELS.check, async () => {
    const updater = updaterOf()
    return updater ? updater.check({ manual: true }) : readOnlyCheck()
  })
  handle(UPDATER_CHANNELS.download, async () => {
    const updater = updaterOf()
    return updater ? updater.download() : readOnlyUpdateState()
  })
  handle(UPDATER_CHANNELS.install, async () => {
    const updater = updaterOf()
    if (!updater) return { ok: false, reason: 'unsupported_form' }
    return updater.install()
  })
  handle(UPDATER_CHANNELS.installOnQuit, async (_event, value) => {
    const updater = updaterOf()
    if (updater) return updater.setInstallOnQuit(value === true)
    return readOnlyUpdateState()
  })
  handle(UPDATER_CHANNELS.openRelease, async (_event, url) => openReleaseUrl(url))

  return {
    readonlyStateOf,
    readOnlyUpdateState,
    readOnlyCheck,
    openReleaseUrl,
  }
}

/**
 * 把主进程状态推给所有窗口（渲染进程优先订阅它，回退才轮询 /api/state）。
 * 独立导出便于 smoke runner 与状态机共用同一广播形状。
 */
export function broadcastUpdaterState(state) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      try {
        win.webContents.send(UPDATER_CHANNELS.event, state)
      } catch {
        // 窗口正在销毁：忽略。
      }
    }
  }
}
