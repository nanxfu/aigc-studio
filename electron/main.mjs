/**
 * Electron 主进程入口（MIGRATION_SPEC §6.1/§6.2/§6.3）。
 *
 * 职责：
 *  1. 单实例锁：第二个实例只聚焦已有窗口；
 *  2. 生成随机 Token 与端口，经环境变量拉起本地服务子进程（electron/server-host.mjs），
 *     解析 stdout 的 ready 行后才创建窗口；
 *  3. BrowserWindow（contextIsolation + sandbox + 无 nodeIntegration）加载 Vite 开发服务器
 *     （开发态）或本地服务托管的 dist/web（生产态）；
 *  4. 崩溃重启：服务异常退出时最多自动重启 3 次（间隔 1s/3s/6s），重启后 Token 更新并重建窗口；
 *  5. 防烧额度：窗口 close 时若云端会话/任务仍活跃，则隐藏到托盘并通知；托盘「彻底退出」强制退出；
 *  6. before-quit 优雅关停本地服务（最多等 15 秒，先让服务走完自身 10 秒收尾预算，超时强杀）；
 *  7. 无人值守自检（CI 用）：AIGC_STUDIO_SMOKE_CAPTURE=<png 路径> 时，窗口加载完成后截图、
 *     打印 `SMOKE_OK {url,title,capturePath}` 并正常退出；失败打印 `SMOKE_FAIL <reason>` 并 exit 1。
 *     AIGC_STUDIO_SMOKE_REQUIRE_IMAGE=1 时还要求页面至少有一张成功解码的产物图（`<img>` complete
 *     且 naturalWidth>0），用于「有图工作区」冒烟，防止图片鉴权/URL 回归后空工作区仍然绿灯。
 *  8. 主进程给发往本地服务的请求自动补 Bearer Token（见 installLocalAuthHeaderInjection），
 *     作为 `<img>` 无法自带请求头时的兜底；主通道是服务端下发的同源 HttpOnly Session Cookie。
 *
 * 注意：本进程必须由真正的 Electron 二进制启动。若宿主环境全局设置了 ELECTRON_RUN_AS_NODE=1，
 * Electron 会退化为纯 Node 运行而不创建窗口；tools/dev.mjs 在 spawn 前已显式删除该变量，
 * 手工执行 `npx electron .` 时需先清掉它（PowerShell: `$env:ELECTRON_RUN_AS_NODE=$null`）。
 *
 * bootstrap 传递：通过 webPreferences.additionalArguments 传入
 * `--aigc-bootstrap=<base64 JSON>`，由 preload 同步解析（详见 electron/preload.cjs 头部说明）。
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'

import { app, BrowserWindow, dialog, Menu, safeStorage, session, shell } from 'electron'

import { createLogger, flushShellLoggerSync, initShellLogger } from './logger.mjs'
import { buildDiagnosticArchive, shouldLogRendererConsole } from './diagnostics-export.mjs'
import { createUpdateChecker } from '../server/update-check.js'
import { registerNativeBridge, showDesktopNotification } from './native-bridge.mjs'
import { DEFAULT_STOP_TIMEOUT_MS, ServerHost } from './server-host.mjs'
import { createSmokeRunner } from './smoke-runner.mjs'
import { createTray, createWindowIcon, isSessionActive } from './tray.mjs'
import {
  activeCloudInventoryItems,
  hasActiveCloudInventory,
  hasUnverifiedCloudInventory,
  inspectInstallBlockers,
} from '../shared/session-activity.js'
import { createUpdater } from './updater.mjs'
import {
  createBundleManager,
  HOT_MAX_PENDING_ATTEMPTS,
  HOT_STABLE_WINDOW_MS,
  HOT_STARTUP_CLEANUP_DELAY_MS,
} from './updater/bundle-manager.mjs'
import { resolveInstallForm } from './updater/policy.mjs'
import { SHELL_ABI } from './updater/shell-abi.mjs'
import { broadcastUpdaterState, registerUpdaterIpc } from './updater/ipc.mjs'
import { detectPreferredLang, normalizeUiLang } from '../shared/locale.js'
import { resolveShellLang, shellText } from './i18n.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
/** 仓库根目录（开发态）；打包后 app.getAppPath() 才是 resources/app。 */
const APP_ROOT = dirname(__dirname)

const IS_DEV = !app.isPackaged
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || 'http://127.0.0.1:5173'
/**
 * Windows 任务栏按 AUMID 决定按钮外观（名称 + 图标），而不是窗口的 icon。
 * 打包安装态用 electron-builder 的 appId；未打包运行（npm run dev / npx electron .）
 * 必须换一个独立 AUMID——否则第一次从 electron.exe 启动时会留下一条指向
 * electron.exe 的 Start Menu 快捷方式，Explorer 之后就把所有带生产 AUMID 的窗口
 * 都画成 Electron 的原子图标，连安装版也跟着错。
 */
const APP_USER_MODEL_ID = 'com.nanxfu.aigcstudio'
const DEV_APP_USER_MODEL_ID = 'com.nanxfu.aigcstudio.dev'
const MAX_SERVER_RESTARTS = 3
/** 第 1/2/3 次重启的延迟（MIGRATION_SPEC §6.1：间隔递增）。 */
const RESTART_DELAYS_MS = [1_000, 3_000, 6_000]
const STATE_POLL_INTERVAL_MS = 5_000
const STATE_POLL_TIMEOUT_MS = 2_500
/** 必须覆盖 server-host 的 12 秒宽限期，并留出强杀/进程退出余量。 */
const SHUTDOWN_TIMEOUT_MS = DEFAULT_STOP_TIMEOUT_MS
/** 启动失败时只做有界清理：3 秒等待后强杀，5 秒仍未返回则继续退出。 */
const FAILED_START_STOP_TIMEOUT_MS = 3_000
const FAILED_START_CLEANUP_TIMEOUT_MS = 5_000
/** 服务稳定运行多久后清零重启计数（避免偶发早退耗尽 3 次配额）。 */
const RESTART_COUNTER_RESET_MS = 60_000

const logger = createLogger('main')
const serverLogger = createLogger('server-host')

let mainWindow = null
let tray = null
let nativeBridge = null
let serverHost = null
/** 当前窗口应使用的 bootstrap（服务重启后会更新）。 */
let currentBootstrap = { apiBaseUrl: '', authToken: '' }
let latestState = null
let latestProbe = null
let statePollTimer = null
/** 进行中的状态轮询：同一个慢请求被复用，不叠加下一次 tick 或手动刷新。 */
let statePollPromise = null
let restartTimer = null
let stableTimer = null
let restartAttempts = 0
let forceQuit = false
let quitting = false
let shutdownComplete = false
/** 每次进入退出/启动失败即递增；异步重启在 await 之后据此放弃旧任务。 */
let serverLifecycleGeneration = 0
/** 所有尚未 dispose 的 ServerHost（含启动中与重启中的旧实例）。 */
const ownedServerHosts = new Set()
let startupFailureHandled = false
let closeConfirmOpen = false
/** 重建窗口期间抑制 window-all-closed：destroy 旧窗口到新窗口就绪之间会出现「零窗口」瞬间。 */
let suppressWindowAllClosed = 0
/** 服务自动重启期间抑制 window-all-closed，避免重启流程被误判为「用户关闭了所有窗口」。 */
let serverRestarting = false
/**
 * 窗口加载模式：'dev-server'（Vite 开发服务器）或 'production'（本地服务托管的 dist/web）。
 * 由 detectLoadMode() 在启动时决定，同时影响 bootstrap.apiBaseUrl 与站内导航判定。
 */
let loadMode = 'production'
let activeDevServerUrl = DEV_SERVER_URL
/** 应用内更新（M2.8 阶段 B）：运行形态、更新器实例与「安装待执行」标志。 */
let updatePolicy = null
let updater = null
let bundleManager = null
let pendingInstall = false
let hotStableTimer = null
let hotApplyInFlight = false
/** 自检 runner：启动时即创建，用于 uncaught 异常/单实例拒绝等早期失败路径。 */
const smoke = createSmokeRunner({
  env: process.env,
  getMainWindow: () => mainWindow,
  requestQuit: (reason) => requestQuit(reason),
  cleanup: () => disposeAllServerHosts(failureCleanupOptions()),
  exitWithFailure: () => {
    shutdownComplete = true
    app.exit(1)
  },
  onFailure: () => {
    quitting = true
    forceQuit = true
    invalidateServerLifecycle()
  },
  logger,
})
const SMOKE_MODE = smoke.enabled
/** 壳层界面语言（托盘、原生弹窗、通知）：启动时按系统区域初始化，随后同步服务端与用户设置。 */
let shellLang = 'zh'

process.on('uncaughtException', (error) => {
  logger.error('未捕获异常', error)
  if (SMOKE_MODE && !smoke.isFinished()) void smoke.fail(`uncaught-exception ${error?.message ?? error}`)
})
process.on('unhandledRejection', (reason) => {
  logger.error('未处理的 Promise 拒绝', reason)
  if (SMOKE_MODE && !smoke.isFinished()) void smoke.fail(`unhandled-rejection ${reason?.message ?? reason}`)
})

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  logger.warn('检测到已有 AIGC Studio 实例在运行，本次启动直接退出')
  if (SMOKE_MODE) void smoke.fail('another-instance-running')
  app.quit()
} else {
  app.on('second-instance', () => {
    logger.info('收到第二个实例启动请求，聚焦已有窗口')
    showMainWindow(true)
  })
  app.on('activate', () => {
    // macOS：点击 Dock 图标时恢复窗口。
    if (BrowserWindow.getAllWindows().length === 0) {
      recreateMainWindow({ showOnReady: true })
      return
    }
    showMainWindow(true)
  })
  app.on('window-all-closed', onWindowAllClosed)
  app.on('before-quit', onBeforeQuit)
  app
    .whenReady()
    .then(startApp)
    .catch((error) => failStart(error))
}

// ── 启动 ──────────────────────────────────────────────────────────────────

async function startApp() {
  app.setAppUserModelId(IS_DEV ? DEV_APP_USER_MODEL_ID : APP_USER_MODEL_ID)
  shellLang = detectPreferredLang({ locale: safeAppLocale(), env: process.env })
  const dataDir = resolveDataDir()
  initShellLogger({ dataDir })
  bundleManager = createBundleManager({
    dataDir,
    shellVersion: app.getVersion(),
    shellAppPath: safeAppPath(),
    shellAbi: SHELL_ABI,
    logger: createLogger('bundle-manager'),
  })
  const startupBundle = bundleManager.resolveStartupBundle()
  if (startupBundle.isHot) {
    logger.info(`启用热更新业务包 v${startupBundle.version}（dir=${startupBundle.bundleDir}）`)
  }
  const bundleCleanupTimer = setTimeout(() => {
    void bundleManager?.cleanupOldBundles?.()
  }, HOT_STARTUP_CLEANUP_DELAY_MS)
  bundleCleanupTimer.unref?.()
  const mode = detectLoadMode()
  loadMode = mode.mode
  activeDevServerUrl = mode.url ?? DEV_SERVER_URL
  // 更新形态必须先于本地服务启动判定：NSIS 安装态要把「主进程独占更新」告诉服务端。
  updatePolicy = resolveInstallForm({
    isPackaged: app.isPackaged,
    platform: process.platform,
    env: process.env,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
  })
  logger.info(
    `AIGC Studio 启动（dev=${IS_DEV} loadMode=${loadMode} appPath=${safeAppPath()} dataDir=${dataDir} ` +
      `updateForm=${updatePolicy.form} canAutoUpdate=${updatePolicy.canAutoUpdate} log=${logger.filePath() || '(未启用文件日志)'}）`,
  )
  smoke.start()

  // 1) 拉起本地服务并等待 ready 行
  const ready = await bootServer()
  currentBootstrap = buildBootstrap(ready)
  logger.info(`bootstrap 已生成 apiBaseUrl=${currentBootstrap.apiBaseUrl || '(相对路径)'}`)

  // 2) 渲染进程请求补充鉴权头（兜底 <img> 等无法自带 Header 的资源读取；须在建窗口前注册）
  installLocalAuthHeaderInjection()

  // 2.5) 应用内更新：创建更新器并注册 IPC（首次检查延迟 10 秒，不阻塞窗口）
  await initUpdater()
  if (bundleManager?.hasPending?.()) {
    scheduleHotCommit(bundleManager.getActiveVersion())
  }
  if (startupBundle.rollbackNotice) {
    updater?.onHotRollback?.(startupBundle.rollbackNotice)
  }

  // 3) 原生桥 + 主窗口 + 托盘
  nativeBridge = registerNativeBridge({
    getMainWindow: () => mainWindow,
    getLang: () => shellLang,
    onSetLocale: (lang) => syncShellLanguage(lang),
    onQuitRequest: () => requestQuit('渲染进程请求退出'),
    onMinimizeToTray: () => hideToTray('渲染进程请求最小化到托盘'),
    onExportDiagnostics: () => exportDiagnosticsBundle(),
    onRendererError: ({ kind, message, stack, source }) => {
      logger.error(
        `[renderer:${kind}] ${message}${source ? ` (${source})` : ''}${stack ? ` | ${stack}` : ''}`,
      )
    },
    logger: createLogger('native-bridge'),
  })
  if (!IS_DEV) {
    // 生产态隐藏默认菜单栏（开发态保留，便于用快捷键打开 DevTools）。
    Menu.setApplicationMenu(null)
  }
  createMainWindow()
  ensureTray()

  // 3) 首次状态 + 定时轮询（供托盘文案与防烧额度判断）
  await refreshShellLanguageFromServer()
  await refreshServerState()
  startStatePolling()
  logger.info('启动完成')
}

/**
 * 决定窗口加载方式：
 *  - 打包后：production（本地服务托管 dist/web）；
 *  - 未打包且显式设置 VITE_DEV_SERVER_URL：dev-server（npm run dev 走这条）；
 *  - 未打包且 dist/web/index.html 存在：production（便于无 Vite、直接 `npx electron .` 自检）；
 *  - 否则回退 dev-server（默认 5173，期望开发者已启动 Vite）。
 */
function detectLoadMode() {
  if (app.isPackaged) return { mode: 'production' }
  const explicit = process.env.VITE_DEV_SERVER_URL
  if (typeof explicit === 'string' && explicit.trim()) {
    return { mode: 'dev-server', url: explicit.trim() }
  }
  try {
    if (existsSync(join(resolveWebDist(), 'index.html'))) return { mode: 'production' }
  } catch {
    // ignore
  }
  return { mode: 'dev-server', url: DEV_SERVER_URL }
}

/** 前端静态产物目录：AIGC_STUDIO_WEB_DIST 覆盖，否则热更新目录或 <appPath>/dist/web。 */
function resolveWebDist() {
  const override = process.env.AIGC_STUDIO_WEB_DIST
  if (typeof override === 'string' && override.trim()) return resolvePath(override.trim())
  const activeBundle = bundleManager?.getActiveBundleDir?.()
  if (activeBundle) return join(activeBundle, 'dist', 'web')
  return join(safeAppPath(), 'dist', 'web')
}

/** 应用全局数据目录：AIGC_STUDIO_DATA_DIR 覆盖，否则 Electron 默认 userData（%APPDATA%\aigc-studio）。 */
function resolveDataDir() {
  const override = process.env.AIGC_STUDIO_DATA_DIR
  if (typeof override === 'string' && override.trim()) return resolvePath(override.trim())
  try {
    return app.getPath('userData')
  } catch {
    return join(APP_ROOT, '.aigc-studio-data')
  }
}

function safeAppPath() {
  try {
    return app.getAppPath()
  } catch {
    return APP_ROOT
  }
}

function safeAppLocale() {
  try {
    return app.getLocale() || ''
  } catch {
    return ''
  }
}

function syncShellLanguage(lang) {
  const normalized = normalizeUiLang(lang)
  if (!normalized || normalized === shellLang) return
  shellLang = normalized
  updateTray()
}

async function refreshShellLanguageFromServer() {
  const host = serverHost
  if (!host?.isReady()) return
  try {
    const payload = await host.request('/api/app-settings', { timeoutMs: STATE_POLL_TIMEOUT_MS })
    const serverLang = payload?.settings?.ui?.lang
    if (serverLang) syncShellLanguage(serverLang)
  } catch {
    // 服务尚未就绪或版本不匹配时保持初始探测语言
  }
}

/** 定位 server/standalone.js：支持 AIGC_STUDIO_SERVER_ENTRY 覆盖（离线冒烟/排障用）。 */
function resolveServerEntry() {
  const override = process.env.AIGC_STUDIO_SERVER_ENTRY
  if (typeof override === 'string' && override.trim()) {
    const value = override.trim()
    const resolved = isAbsolute(value) ? value : resolvePath(process.cwd(), value)
    logger.info(`使用 AIGC_STUDIO_SERVER_ENTRY 指定的服务入口：${resolved}`)
    return resolved
  }
  const activeBundle = bundleManager?.getActiveBundleDir?.()
  if (activeBundle) {
    const bundleEntry = join(activeBundle, 'server', 'standalone.js')
    if (existsSync(bundleEntry)) return bundleEntry
  }
  const candidates = []
  try {
    candidates.push(join(app.getAppPath(), 'server', 'standalone.js'))
  } catch {
    // ignore
  }
  candidates.push(join(APP_ROOT, 'server', 'standalone.js'))
  if (app.isPackaged) {
    // asar:false 时打包产物就在 resources/app 下，这里作为兜底候选。
    candidates.push(join(process.resourcesPath, 'app', 'server', 'standalone.js'))
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`找不到本地服务入口 server/standalone.js（已尝试：${candidates.join('、')}）`)
}

/**
 * 解析服务 Token：
 *  - 环境变量显式指定时优先且保持稳定（开发态 Vite 代理与主进程必须用同一个 Token；
 *    服务重启也沿用，避免代理鉴权失效）；
 *  - 否则每次启动/重启都生成新的 32 字节随机 hex（生产态安全默认）。
 */
function resolveServerToken() {
  const fromEnv = process.env.AIGC_STUDIO_TOKEN
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  return randomBytes(32).toString('hex')
}

/** 环境变量里的端口：undefined 表示未指定（生产态随机）；0 表示让服务自己挑随机端口。 */
function readEnvPort() {
  const raw = process.env.AIGC_STUDIO_PORT
  if (raw === undefined || raw === null || String(raw).trim() === '') return null
  const value = Number(String(raw).trim())
  if (!Number.isInteger(value) || value < 0 || value > 65535) return null
  return value
}

/**
 * 端口计划：显式环境变量优先；否则直接传 0 让服务自己 bind 后再从 ready 行回报。
 *
 * 不在主进程预探测端口，避免「探测到空闲 → 关闭 → 子进程 bind」之间被其它进程抢占的 TOCTOU 窗口。
 * 0 仍作为唯一的回退（服务端支持，失败时由启动重试/错误处理兜底）。
 */
async function planServerPorts() {
  const envPort = readEnvPort()
  if (envPort !== null) return [envPort]
  return [0]
}

/**
 * 借助系统钥匙串 / DPAPI（Electron safeStorage）初始化或解封本地凭据主密钥。
 * 供子进程以 AES-256-GCM 加密存放 `credentials/llm.json`，避免 Windows 下明文落盘。
 */
let cachedCredentialKey = null
function resolveCredentialKey(dataDir) {
  if (cachedCredentialKey !== null) return cachedCredentialKey
  try {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
      cachedCredentialKey = ''
      return ''
    }
    const credDir = join(dataDir, 'credentials')
    const keyFile = join(credDir, 'master.safe')
    if (existsSync(keyFile)) {
      const decrypted = safeStorage.decryptString(readFileSync(keyFile))
      if (/^[0-9a-f]{64}$/i.test(decrypted)) {
        cachedCredentialKey = decrypted
        return decrypted
      }
    }
    const fresh = randomBytes(32).toString('hex')
    mkdirSync(credDir, { recursive: true })
    writeFileSync(keyFile, safeStorage.encryptString(fresh))
    cachedCredentialKey = fresh
    return fresh
  } catch (error) {
    logger.warn(`safeStorage 主密钥初始化失败，退回 0600 文件存储：${error?.message ?? error}`)
    cachedCredentialKey = ''
    return ''
  }
}

/** 组装服务子进程环境变量（§2.1）。 */
function buildServerEnv({ port, token }) {
  const dataDir = resolveDataDir()
  const credentialKey = resolveCredentialKey(dataDir)
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    AIGC_STUDIO_HOSTED: '1',
    AIGC_STUDIO_PORT: String(port),
    AIGC_STUDIO_TOKEN: token,
    AIGC_STUDIO_DATA_DIR: dataDir,
    AIGC_STUDIO_WEB_DIST: resolveWebDist(),
    AIGC_STUDIO_SHELL_VERSION: app.getVersion(),
    AIGC_STUDIO_BUNDLE_VERSION: bundleManager?.getActiveVersion?.() || app.getVersion(),
    AIGC_STUDIO_SHELL_ABI: String(SHELL_ABI),
    ...(app.isPackaged ? { AIGC_STUDIO_BUNDLED_SD_DIR: join(process.resourcesPath, 'local-gpu') } : {}),
    ...(app.isPackaged ? { AIGC_STUDIO_BUNDLED_MODELS_DIR: join(process.resourcesPath, 'builtin-models') } : {}),
    // 开发态（Vite 5173 页面）放宽 Origin 校验，排障时渲染进程可能直连本地服务。
    AIGC_STUDIO_DEV: process.env.AIGC_STUDIO_DEV ?? (loadMode === 'dev-server' ? '1' : '0'),
    // 未打包运行（npm run dev / npx electron .）一律不上报匿名遥测：本机重复启动与
    // 半成品任务会污染生产 D1 的真实用户分布；打包安装版才计入统计。本地账本不受影响。
    AIGC_STUDIO_TELEMETRY_DISABLED: process.env.AIGC_STUDIO_TELEMETRY_DISABLED ?? (app.isPackaged ? '0' : '1'),
    AIGC_STUDIO_TELEMETRY_ENV: process.env.AIGC_STUDIO_TELEMETRY_ENV ?? (app.isPackaged ? 'prod' : 'dev'),
    // 打包态：更新由主进程（electron-updater + 热更新通道）独占，服务端只读检查器不再发重复请求。
    ...((updatePolicy?.canAutoUpdate || updatePolicy?.canHotUpdate) ? { AIGC_STUDIO_UPDATE_OWNER: 'electron' } : {}),
    ...(credentialKey ? { AIGC_STUDIO_CREDENTIAL_KEY: credentialKey } : {}),
    ...(safeAppLocale() ? { AIGC_STUDIO_LOCALE: safeAppLocale() } : {}),
  }
  // 首次启动的默认工作区：只在调用方显式指定时透传，其余交给服务的 <userData>/workspace 兜底。
  const workspace = process.env.AIGC_STUDIO_WORKSPACE
  if (typeof workspace === 'string' && workspace.trim()) {
    env.AIGC_STUDIO_WORKSPACE = resolvePath(workspace.trim())
  }
  return env
}

function serverStartCancelledError() {
  const error = new Error('本地服务启动已取消：应用正在退出')
  error.code = 'SERVER_START_CANCELLED'
  return error
}

function isServerLifecycleCurrent(generation) {
  return generation === serverLifecycleGeneration && !quitting && !shutdownComplete && !forceQuit
}

function invalidateServerLifecycle() {
  serverLifecycleGeneration += 1
}

/** 启动失败清理：已 ready 的服务仍按正常退出预算收尾，未 ready 的子进程才用短预算。 */
function failureCleanupOptions() {
  const hasReadyHost = [...ownedServerHosts].some((host) => host.isReady())
  return hasReadyHost
    ? { timeoutMs: SHUTDOWN_TIMEOUT_MS, hardTimeoutMs: SHUTDOWN_TIMEOUT_MS + 1_000 }
    : { timeoutMs: FAILED_START_STOP_TIMEOUT_MS, hardTimeoutMs: FAILED_START_CLEANUP_TIMEOUT_MS }
}

/**
 * 有界释放单个 ServerHost：dispose 内部已有时限，这里再加硬上限，防止 taskkill 异常导致 CI 挂住。
 */
async function disposeServerHost(host, options = {}) {
  if (!host) return true
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS
  const hardTimeoutMs = options.hardTimeoutMs ?? timeoutMs + 1_000
  let timer = null
  const disposed = Promise.resolve()
    .then(() => host.dispose({ timeoutMs }))
    .then(() => true)
    .catch((error) => {
      logger.warn(`释放本地服务实例时出错：${error?.message ?? error}`)
      return true
    })
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(1, hardTimeoutMs))
  })
  let completed = false
  try {
    completed = await Promise.race([disposed, timedOut])
  } finally {
    clearTimeout(timer)
    ownedServerHosts.delete(host)
  }
  if (!completed) {
    host.removeAllListeners()
    logger.error(`释放本地服务实例超过 ${hardTimeoutMs}ms，停止等待（子进程清理可能未完成）`)
  }
  return completed
}

/** 清空当前进程拥有的本地服务实例；调用方必须先递增生命周期代次以阻止新实例产生。 */
async function disposeAllServerHosts(options = {}) {
  const hosts = [...ownedServerHosts]
  serverHost = null
  if (hosts.length === 0) return
  await Promise.all(hosts.map((host) => disposeServerHost(host, options)))
}

/** 启动（或重启）本地服务；生产态端口被占时自动回退到随机端口。 */
async function bootServer(options = {}) {
  const generation = options.generation ?? serverLifecycleGeneration
  const serverEntry = resolveServerEntry()
  const ports = await planServerPorts()
  let lastError = null
  for (let index = 0; index < ports.length; index += 1) {
    if (!isServerLifecycleCurrent(generation)) throw serverStartCancelledError()
    const port = ports[index]
    const token = resolveServerToken()
    const serverEnv = buildServerEnv({ port, token })
    logger.info(
      `拉起本地服务：port=${port === 0 ? '随机' : port} dev=${serverEnv.AIGC_STUDIO_DEV} webDist=${serverEnv.AIGC_STUDIO_WEB_DIST} tokenLength=${token.length}`,
    )
    const host = new ServerHost({
      serverEntry,
      cwd: bundleManager?.getActiveBundleDir?.() || safeAppPath(),
      env: serverEnv,
      logger: serverLogger,
    })
    ownedServerHosts.add(host)
    host.onEvent((event) => handleServerEvent(event))
    let readyReached = false
    try {
      const ready = await host.start()
      readyReached = true
      if (!isServerLifecycleCurrent(generation)) throw serverStartCancelledError()
      serverHost = host
      return ready
    } catch (error) {
      host.removeAllListeners()
      await disposeServerHost(
        host,
        readyReached
          ? { timeoutMs: SHUTDOWN_TIMEOUT_MS, hardTimeoutMs: SHUTDOWN_TIMEOUT_MS + 1_000 }
          : { timeoutMs: FAILED_START_STOP_TIMEOUT_MS, hardTimeoutMs: FAILED_START_CLEANUP_TIMEOUT_MS },
      )
      if (error?.code === 'SERVER_START_CANCELLED' || !isServerLifecycleCurrent(generation)) {
        throw serverStartCancelledError()
      }
      lastError = error
      logger.warn(`本地服务启动失败（端口=${port === 0 ? '随机' : port}）：${error.message}`)
    }
  }
  throw lastError ?? new Error('本地服务启动失败')
}

/** 服务事件统一入口：维护状态缓存、处理异常退出重启。 */
function handleServerEvent(event) {
  if (event.type === 'ready') {
    scheduleRestartCounterReset()
    if (bundleManager?.hasPending?.()) {
      scheduleHotCommit(bundleManager.getActiveVersion())
    }
    return
  }
  if (event.type === 'crashed') {
    // 服务已死：清空状态缓存，避免「窗口关闭被拦截」误判。
    latestState = null
    latestProbe = null
    updateTray()
    if (bundleManager?.hasPending?.()) {
      clearHotStableTimer()
      const attempts = bundleManager.recordPendingCrash()
      if (attempts >= HOT_MAX_PENDING_ATTEMPTS) {
        const rollback = bundleManager.rollbackPending('crash_in_stable_window')
        restartAttempts = 0
        if (rollback?.rollbackNotice) {
          updater?.onHotRollback?.(rollback.rollbackNotice)
        }
      }
    }
    scheduleServerRestart(event)
  }
}

/** 生成窗口/bootstrap 使用的地址与 Token。 */
function buildBootstrap(ready) {
  return {
    // dev-server：渲染进程由 Vite 托管，apiBaseUrl 留空走相对路径 → Vite 代理 /api（避免跨源 CORS，
    // 本地服务按规范不实现 CORS）。production：窗口与 API 同源，直接用服务 origin。
    apiBaseUrl: loadMode === 'dev-server' ? '' : ready.origin,
    authToken: ready.token,
  }
}

/** 把 bootstrap 编码进 additionalArguments（base64 JSON，避免空格/转义问题）。 */
function encodeBootstrapArg(bootstrap) {
  const json = JSON.stringify({
    apiBaseUrl: bootstrap?.apiBaseUrl ?? '',
    authToken: bootstrap?.authToken ?? '',
  })
  return `--aigc-bootstrap=${Buffer.from(json, 'utf8').toString('base64')}`
}

/**
 * 给渲染进程发往**本地服务**的请求自动补 Bearer Token（主进程侧兜底）。
 *
 * 为什么需要：`<img src="/api/file?...">` 这类被浏览器接管的资源请求无法由 JS 附加
 * Authorization 头。服务端已支持同源 HttpOnly Session Cookie（主通道），这里按窗口会话
 * 再补一层兜底：即使 Cookie 因分区/隐私设置/将来换协议的缘故不可用，图片与媒体读取也能通过。
 *
 * 安全边界：
 *  - 只对 `currentBootstrap.apiBaseUrl`（当前服务 origin）下的请求注入，绝不外发给其它端口或外部站点；
 *  - 已存在的 Authorization（例如 web 层 fetch 自己带的）不覆盖；
 *  - 每次请求都读最新的 `currentBootstrap`，服务重启换 Token 后自动生效（只注册一次监听）。
 */
function installLocalAuthHeaderInjection() {
  try {
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = { ...details.requestHeaders }
      const base = String(currentBootstrap.apiBaseUrl || '').replace(/\/+$/, '')
      const token = currentBootstrap.authToken
      if (!base || !token || !String(details.url || '').startsWith(`${base}/`)) {
        callback({ requestHeaders: headers })
        return
      }
      const hasAuthorization = Object.keys(headers).some((key) => key.toLowerCase() === 'authorization')
      if (!hasAuthorization) headers.authorization = `Bearer ${token}`
      callback({ requestHeaders: headers })
    })
    logger.info('已注册本地请求鉴权头注入（仅当前服务 origin）')
  } catch (error) {
    // 注入失败不影响 Cookie 主通道，只记录日志。
    logger.warn(`注册本地请求鉴权头注入失败：${error?.message ?? error}`)
  }
}

// ── 窗口 ──────────────────────────────────────────────────────────────────

/** 生产态加载地址：服务 origin + '/'；开发态加载 Vite 开发服务器。 */
function resolveWindowTarget() {
  if (loadMode === 'dev-server') return activeDevServerUrl
  if (currentBootstrap.apiBaseUrl) return `${currentBootstrap.apiBaseUrl}/`
  const origin = serverHost?.ready()?.origin
  if (origin) return `${origin}/`
  return 'about:blank'
}

function createMainWindow(options = {}) {
  const { bounds = null, maximized = false, showOnReady = true } = options
  // 无边框窗口：系统标题栏与窗口按钮全部由渲染层自绘（web/studio/WindowControls.jsx），
  // 顶栏即标题栏（CSS -webkit-app-region）。macOS 没有右侧窗口按钮，改用 hiddenInset
  // 保留左上角交通灯，渲染层按平台让出左侧空间并不再重复画一套按钮。
  const isMac = process.platform === 'darwin'
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    show: false,
    title: 'AIGC Studio',
    backgroundColor: '#0b0d12',
    autoHideMenuBar: true,
    icon: createWindowIcon(),
    // 交通灯垂直对齐 58px 顶栏的中心（tab 区 18px 外壳留白 + 29px 半高 - 8px 半高）。
    ...(isMac
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 20, y: 38 } }
      : { frame: false }),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      // bootstrap 经 argv 同步传给 preload（见文件头说明）。
      additionalArguments: [encodeBootstrapArg(currentBootstrap)],
    },
  })
  if (bounds) {
    try {
      win.setBounds(bounds)
    } catch {
      // 屏幕变化导致越界时忽略，使用默认尺寸
    }
  }

  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return
    if (showOnReady) win.show()
    if (maximized) win.maximize()
  })

  // 窗口状态广播：最大化 / 全屏 / 焦点变化后，自绘按钮要立刻在「最大化 ↔ 还原」之间切换。
  // 双击拖动条最大化由 Chromium 直接处理，这里同样能收到 maximize 事件。
  const sendWindowState = () => {
    if (win.isDestroyed()) return
    win.webContents.send('aigc:window-state', {
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen(),
      focused: win.isFocused(),
    })
  }
  for (const eventName of [
    'maximize',
    'unmaximize',
    'enter-full-screen',
    'leave-full-screen',
    'restore',
    'focus',
    'blur',
  ]) {
    win.on(eventName, sendWindowState)
  }

  win.on('close', onWindowClose)
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  // 外链一律走系统浏览器；窗口内不允许导航到站点外地址。
  win.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalUrl(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (isInternalUrl(url)) return
    event.preventDefault()
    void openExternalUrl(url)
  })
  win.webContents.on('did-finish-load', () => {
    logger.info(`窗口加载完成 url=${win.webContents.getURL()}`)
    if (SMOKE_MODE) smoke.onWindowLoaded(win)
  })
  // 渲染进程控制台转发到壳层日志：开发/冒烟全量记录，生产打包态只记 warning/error，
  // 并过滤 ResizeObserver 高频无害噪声，保证打包后白屏与运行时异常有第一手现场。
  win.webContents.on('console-message', (...args) => {
    const detail = args[0]
    let level = 'log'
    let message = ''
    if (detail && typeof detail === 'object' && 'message' in detail) {
      level = detail.level ?? 'log'
      message = String(detail.message ?? '')
    } else if (typeof args[2] === 'string') {
      level = args[1] ?? 'log'
      message = args[2]
    }
    if (!shouldLogRendererConsole({ isDev: IS_DEV, isSmoke: SMOKE_MODE, level, message })) return
    const isErr = level === 'error' || level === 3
    const isWarn = level === 'warning' || level === 'warn' || level === 2
    if (isErr) logger.error(`[renderer:error] ${message}`)
    else if (isWarn) logger.warn(`[renderer:warn] ${message}`)
    else logger.info(`[renderer:${level}] ${message}`)
  })
  win.webContents.on('preload-error', (_event, preloadPath, error) => {
    logger.error(`preload 执行失败 path=${preloadPath}`, error)
    if (SMOKE_MODE) void smoke.fail(`preload-error ${error?.message ?? error}`)
  })
  win.webContents.on('did-fail-load', (_event, code, description, validatedUrl, isMainFrame) => {
    logger.error(`窗口加载失败 code=${code} desc=${description} url=${validatedUrl} mainFrame=${isMainFrame}`)
    // -3 = ERR_ABORTED（窗口重建/导航被取代），不属于加载失败；子 frame 失败也不影响首屏。
    if (SMOKE_MODE && isMainFrame !== false && code !== -3) {
      void smoke.fail(`window-load-failed code=${code} desc=${description} url=${validatedUrl}`)
    }
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    logger.error(`渲染进程退出 reason=${details?.reason} exitCode=${details?.exitCode}`)
  })

  mainWindow = win
  const target = resolveWindowTarget()
  logger.info(`创建主窗口，加载 ${target}`)
  win.loadURL(target).catch((error) => {
    logger.error(`loadURL 失败：${error?.message ?? error}`)
  })
  return win
}

/** 重建窗口（服务重启后 Token 变化，additionalArguments 无法热更新，只能新建窗口）。 */
function recreateMainWindow(options = {}) {
  const { showOnReady = true } = options
  suppressWindowAllClosed += 1
  try {
    const old = mainWindow
    let bounds = null
    let maximized = false
    let wasVisible = true
    if (old && !old.isDestroyed()) {
      bounds = old.getBounds()
      maximized = old.isMaximized()
      wasVisible = old.isVisible()
      old.removeListener('close', onWindowClose)
      old.destroy()
    }
    mainWindow = null
    const win = createMainWindow({ bounds, maximized, showOnReady: showOnReady && wasVisible })
    // closed / window-all-closed 可能异步派发，下一拍再解除抑制。
    setImmediate(() => {
      suppressWindowAllClosed = Math.max(0, suppressWindowAllClosed - 1)
    })
    return win
  } catch (error) {
    suppressWindowAllClosed = Math.max(0, suppressWindowAllClosed - 1)
    throw error
  }
}

/** 判断是否站内地址（用于拦截窗口导航）。 */
function isInternalUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl))
    if (loadMode === 'dev-server') return parsed.origin === new URL(activeDevServerUrl).origin
    const origin = currentBootstrap.apiBaseUrl || serverHost?.ready()?.origin
    return Boolean(origin) && parsed.origin === new URL(origin).origin
  } catch {
    return false
  }
}

async function openExternalUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl))
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
    await shell.openExternal(parsed.toString())
  } catch (error) {
    logger.warn(`打开外部链接失败：${error?.message ?? error}`)
  }
}

function showMainWindow(focus = true) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    recreateMainWindow({ showOnReady: true })
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  if (focus) mainWindow.focus()
}

/** 隐藏到托盘（防烧额度主路径）。 */
function hideToTray(reason) {
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  win.hide()
  logger.info(`${reason}；窗口已隐藏，托盘继续保活`)
}

/**
 * 窗口 close 处理器（同步，读缓存，绝不阻塞）：
 * 云端会话/任务仍活跃 → 阻止关闭 + 隐藏到托盘 + 桌面通知；否则放行由 Electron 正常关停。
 */
function onWindowClose(event) {
  if (forceQuit || quitting || shutdownComplete) return
  if (!isSessionActive(latestState)) {
    logger.info('窗口关闭：无活跃云端会话/任务，允许退出')
    return
  }
  event.preventDefault()
  logger.info('窗口关闭被拦截：云端会话/任务仍活跃，防烧额度')
  if (tray && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide()
    showDesktopNotification({
      title: shellText(shellLang, 'notify.background.title'),
      body: shellText(shellLang, 'notify.background.body'),
      logger,
    })
    return
  }
  // 托盘不可用（部分 Linux 桌面）时的兜底：让用户明确选择。
  if (closeConfirmOpen) return
  closeConfirmOpen = true
  void confirmQuitWhileSessionActive()
    .then((quitAnyway) => {
      if (quitAnyway) requestQuit('用户在会话活跃时确认退出')
    })
    .finally(() => {
      closeConfirmOpen = false
    })
}

async function confirmQuitWhileSessionActive() {
  const options = {
    type: 'warning',
    title: shellText(shellLang, 'dialog.activeSession.title'),
    message: shellText(shellLang, 'dialog.activeSession.message'),
    detail: shellText(shellLang, 'dialog.activeSession.detail'),
    buttons: [shellText(shellLang, 'dialog.activeSession.back'), shellText(shellLang, 'dialog.activeSession.quit')],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
  try {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
    const result = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
    return result.response === 1
  } catch (error) {
    logger.warn(`防烧额度确认框打开失败：${error?.message ?? error}`)
    return false
  }
}

function onWindowAllClosed() {
  if (quitting || shutdownComplete) return
  if (suppressWindowAllClosed > 0 || serverRestarting) {
    logger.info('所有窗口暂时为空（窗口重建/服务重启进行中），保持应用运行')
    return
  }
  if (process.platform === 'darwin') return // macOS 常驻 Dock，由 activate 恢复窗口
  if (!forceQuit && isSessionActive(latestState)) {
    // 有活跃会话但窗口已销毁（例如渲染进程崩溃）：留在托盘，等待用户手动恢复或彻底退出。
    logger.info('所有窗口已关闭，但云端会话仍活跃：驻留托盘')
    return
  }
  app.quit()
}

// ── 托盘 ──────────────────────────────────────────────────────────────────

function ensureTray() {
  if (tray) return
  tray = createTray({
    getSnapshot: () => latestState,
    getProbe: () => latestProbe,
    getLang: () => shellLang,
    onShow: () => showMainWindow(true),
    onExportDiagnostics: () => exportDiagnosticsBundle(),
    onQuit: () => requestQuit('托盘「彻底退出」'),
    logger: createLogger('tray'),
  })
  if (tray) {
    updateTray()
    logger.info('系统托盘已创建')
  }
}

/**
 * 收集脱敏诊断包并弹出保存对话框（托盘、日志抽屉与 ErrorBoundary 共用）。
 * 本地服务未就绪或异常时仍可离线导出壳层日志、Host 日志与本地账本。
 */
async function exportDiagnosticsBundle() {
  flushShellLoggerSync()
  const dataDir = resolveDataDir()
  let stateSnapshot = latestState
  let logsPayload = null
  const host = serverHost
  if (host?.isReady()) {
    const [stateRes, logsRes] = await Promise.allSettled([
      host.request('/api/state', { timeoutMs: 2_500 }),
      host.request('/api/logs?since=0', { timeoutMs: 2_500 }),
    ])
    if (stateRes.status === 'fulfilled' && stateRes.value && typeof stateRes.value === 'object') {
      stateSnapshot = stateRes.value
    }
    if (logsRes.status === 'fulfilled' && logsRes.value && typeof logsRes.value === 'object') {
      logsPayload = logsRes.value
    }
  }
  const archive = await buildDiagnosticArchive({
    dataDir,
    appVersion: bundleManager?.getActiveVersion?.() || app.getVersion?.() || '',
    shellVersion: app.getVersion?.() || '',
    bundleVersion: bundleManager?.getActiveVersion?.() || app.getVersion?.() || '',
    shellAbi: SHELL_ABI,
    hotUpdateActive: Boolean(bundleManager?.getActiveBundleDir?.()),
    blacklistedBundles: bundleManager?.getBlacklisted?.() ?? [],
    updatePolicy,
    latestState: stateSnapshot,
    latestProbe,
    serverHealth: host?.health?.() ?? null,
    logsPayload,
  })
  let defaultDir = ''
  try {
    defaultDir = app.getPath('desktop')
  } catch {
    defaultDir = dataDir
  }
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  const saveOptions = {
    title: shellText(shellLang, 'dialog.exportDiagnostics.title'),
    defaultPath: join(defaultDir, archive.filename),
    filters: [{ name: shellText(shellLang, 'dialog.exportDiagnostics.filterZip'), extensions: ['zip'] }],
  }
  const picked = parent
    ? await dialog.showSaveDialog(parent, saveOptions)
    : await dialog.showSaveDialog(saveOptions)
  if (picked.canceled || !picked.filePath) {
    return { ok: false, canceled: true }
  }
  writeFileSync(picked.filePath, archive.buffer)
  logger.info(`诊断包已导出 path=${picked.filePath} files=${archive.included.length}`)
  try {
    shell.showItemInFolder(picked.filePath)
  } catch {
    // ignore
  }
  return { ok: true, canceled: false, path: picked.filePath, included: archive.included }
}

function updateTray() {
  if (!tray) return
  try {
    tray.refresh(latestState, latestProbe)
  } catch (error) {
    logger.warn(`刷新托盘状态失败：${error?.message ?? error}`)
  }
}

// ── 应用内更新（M2.8 阶段 B） ──────────────────────────────────────────────

/** 实时读取一次 `/api/state`；失败也返回带时间戳的明确状态，调用方不能拿旧缓存冒充新结果。 */
async function queryServerState() {
  const host = serverHost
  if (!host?.isReady()) return { ok: false, at: Date.now() }
  try {
    const payload = await host.request('/api/state', { timeoutMs: STATE_POLL_TIMEOUT_MS })
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      logger.warn('实时读取 /api/state 返回了非对象快照，拒绝据此安装更新')
      return { ok: false, at: Date.now() }
    }
    latestState = payload
    return { ...payload, at: Date.now(), ok: true }
  } catch (error) {
    logger.warn(`实时读取 /api/state 失败：${error?.message ?? error}`)
    return { ok: false, at: Date.now() }
  }
}

/**
 * 创建更新器并注册 IPC（幂等：每次进程只调用一次）。
 *
 * 初始化顺序（规格 §3.3）：判定形态 → 仅在 `canAutoUpdate` 时创建 electron-updater →
 * 注册 IPC → 启动后延迟 10 秒首次检查 → 之后每 6 小时复查。
 */
async function runColdFallbackCheck({ source, mirrorUrl }) {
  try {
    const checker = createUpdateChecker({
      currentVersion: bundleManager?.getActiveVersion?.() || app.getVersion(),
      enabled: true,
      source: source === 'custom' ? 'custom' : 'github',
      mirrorUrl: mirrorUrl || '',
      allowInsecure: Boolean(updatePolicy?.forcedDev),
    })
    const snap = await checker.check({ force: true })
    checker.dispose()
    return snap
  } catch (error) {
    return { error: { code: 'offline', message: String(error?.message ?? error ?? '') } }
  }
}

async function initUpdater() {
  if (!updatePolicy) return
  if (updatePolicy.canAutoUpdate || updatePolicy.canHotUpdate) {
    try {
      updater = await createUpdater({
        policy: updatePolicy,
        bundleManager,
        currentVersion: app.getVersion(),
        log: createLogger('updater'),
        getSettings: async () => {
          const host = serverHost
          if (!host?.isReady()) return null
          const payload = await host.request('/api/app-settings', { timeoutMs: STATE_POLL_TIMEOUT_MS })
          return payload?.settings?.update ?? null
        },
        // 安装护栏：每次点击都重新拉一次 /api/state（2.5s 超时），不信 5 秒前的缓存。
        getServerState: queryServerState,
        checkColdFallback: updatePolicy.canColdUpdate ? null : runColdFallbackCheck,
        onHotInstallReady: (version) => applyHotUpdate(version),
        onInstallReady: () => {
          // 不在这里 quitAndInstall：先让 before-quit 的 shutdown() 完整走完。
          pendingInstall = true
          forceQuit = true
          logger.info('更新已就绪：进入退出流程（shutdown → quitAndInstall）')
          app.quit()
        },
        onStateChange: (state) => broadcastUpdaterState(state),
        onCheckResult: (result) => {
          const host = serverHost
          if (!host?.isReady()) return
          void host.request('/api/telemetry-event', {
            method: 'POST',
            body: { event: 'update_check_result', props: result },
            timeoutMs: 3_000,
          }).catch(() => {})
        },
      })
    } catch (error) {
      logger.warn(`更新器初始化失败，降级为只读：${error?.message ?? error}`)
      updater = null
    }
  }
  registerUpdaterIpc({
    getMainWindow: () => mainWindow,
    getUpdater: () => updater,
    getUpdatePolicy: () => updatePolicy,
    getServerHost: () => serverHost,
    onStateChange: broadcastUpdaterState,
    logger,
    stateTimeoutMs: STATE_POLL_TIMEOUT_MS,
    currentVersion: bundleManager?.getActiveVersion?.() || app.getVersion(),
    shellVersion: app.getVersion(),
    shellAbi: SHELL_ABI,
  })
  updater?.start()
}

function clearHotStableTimer() {
  if (hotStableTimer) {
    clearTimeout(hotStableTimer)
    hotStableTimer = null
  }
}

function scheduleHotCommit(version) {
  clearHotStableTimer()
  if (!bundleManager?.hasPending?.()) return
  hotStableTimer = setTimeout(() => {
    hotStableTimer = null
    if (quitting || shutdownComplete || !serverHost?.isReady()) return
    if (bundleManager?.commitPending?.(version)) {
      void bundleManager.cleanupOldBundles?.()
      updater?.onHotCommitted?.(version)
    }
  }, HOT_STABLE_WINDOW_MS)
  hotStableTimer.unref?.()
}

/** 不退壳热重启：优雅停止旧 ServerHost → 切换热更新目录 → 拉起新服务并重载窗口，失败自动回滚。 */
async function applyHotUpdate(version) {
  if (hotApplyInFlight || quitting || shutdownComplete || forceQuit) {
    return { ok: false, reason: 'busy' }
  }
  if (!bundleManager) return { ok: false, reason: 'unsupported_form' }
  hotApplyInFlight = true
  const generation = serverLifecycleGeneration
  stopStatePolling()
  clearHotStableTimer()
  if (restartTimer) {
    clearTimeout(restartTimer)
    restartTimer = null
  }
  if (stableTimer) {
    clearTimeout(stableTimer)
    stableTimer = null
  }
  serverRestarting = true
  try {
    bundleManager.beginPendingApply(version)
    await disposeAllServerHosts({
      timeoutMs: SHUTDOWN_TIMEOUT_MS,
      hardTimeoutMs: SHUTDOWN_TIMEOUT_MS + 1_000,
    })
    if (!isServerLifecycleCurrent(generation)) return { ok: false, reason: 'cancelled' }

    try {
      const ready = await bootServer({ generation })
      if (!isServerLifecycleCurrent(generation)) return { ok: false, reason: 'cancelled' }
      currentBootstrap = buildBootstrap(ready)
      recreateMainWindow({ showOnReady: true })
      await refreshShellLanguageFromServer()
      await refreshServerState()
      startStatePolling()
      restartAttempts = 0
      scheduleHotCommit(version)
      logger.info(`热更新 v${version} 已切换并重启本地服务`)
      return { ok: true, version }
    } catch (bootError) {
      if (bootError?.code === 'SERVER_START_CANCELLED' || !isServerLifecycleCurrent(generation)) {
        return { ok: false, reason: 'cancelled' }
      }
      logger.error(`热更新 v${version} 启动失败，执行自动回滚：${bootError?.message ?? bootError}`)
      const rollback = bundleManager.rollbackPending('boot_failed')
      if (!isServerLifecycleCurrent(generation)) return { ok: false, reason: 'cancelled' }
      const fallbackReady = await bootServer({ generation })
      currentBootstrap = buildBootstrap(fallbackReady)
      recreateMainWindow({ showOnReady: true })
      await refreshShellLanguageFromServer()
      await refreshServerState()
      startStatePolling()
      restartAttempts = 0
      if (rollback?.rollbackNotice) {
        updater?.onHotRollback?.(rollback.rollbackNotice)
      }
      return { ok: false, rolledBack: true, rollbackNotice: rollback?.rollbackNotice ?? null }
    }
  } finally {
    hotApplyInFlight = false
    if (isServerLifecycleCurrent(generation)) serverRestarting = false
  }
}

// ── 状态轮询（/api/state） ─────────────────────────────────────────────────

async function refreshServerState() {
  if (statePollPromise) return statePollPromise
  const host = serverHost
  if (!host || !host.isReady()) {
    latestProbe = null
    updateTray()
    return
  }
  statePollPromise = refreshServerStateOnce(host)
  try {
    await statePollPromise
  } finally {
    statePollPromise = null
  }
}

async function refreshServerStateOnce(host) {
  const startedAt = Date.now()
  try {
    const payload = await host.request('/api/state', { timeoutMs: STATE_POLL_TIMEOUT_MS })
    latestState = payload
    latestProbe = {
      ok: true,
      at: Date.now(),
      durationMs: Date.now() - startedAt,
      sessionState: payload?.session?.state ?? payload?.session?.status ?? 'unknown',
    }
  } catch (error) {
    latestProbe = {
      ok: false,
      at: Date.now(),
      durationMs: Date.now() - startedAt,
      error: error?.message ?? String(error),
    }
    logger.warn(`读取 /api/state 失败：${error?.message ?? error}`)
  }
  updateTray()
}

function startStatePolling() {
  stopStatePolling()
  statePollTimer = setInterval(() => {
    void refreshServerState()
  }, STATE_POLL_INTERVAL_MS)
  // 轮询不应单独阻止进程退出。
  statePollTimer.unref?.()
}

function stopStatePolling() {
  if (!statePollTimer) return
  clearInterval(statePollTimer)
  statePollTimer = null
}

// ── 崩溃重启 ──────────────────────────────────────────────────────────────

function scheduleRestartCounterReset() {
  if (stableTimer) clearTimeout(stableTimer)
  stableTimer = setTimeout(() => {
    stableTimer = null
    if (!serverHost?.isReady()) return
    if (restartAttempts > 0) logger.info('本地服务已稳定运行，重启计数清零')
    restartAttempts = 0
  }, RESTART_COUNTER_RESET_MS)
  stableTimer.unref?.()
}

function scheduleServerRestart(event = {}) {
  if (quitting || shutdownComplete || forceQuit) return
  if (restartAttempts >= MAX_SERVER_RESTARTS) {
    logger.error(`本地服务已连续异常退出，自动重启达到上限（${MAX_SERVER_RESTARTS} 次）`)
    showDesktopNotification({
      title: shellText(shellLang, 'notify.serverFailed.title'),
      body: shellText(shellLang, 'notify.serverFailed.body'),
      logger,
    })
    updateTray()
    return
  }
  const attempt = restartAttempts + 1
  const delayMs = RESTART_DELAYS_MS[Math.min(restartAttempts, RESTART_DELAYS_MS.length - 1)]
  restartAttempts = attempt
  const detail = `code=${event.code ?? 'unknown'} signal=${event.signal ?? 'none'}`
  logger.warn(`本地服务异常退出（${detail}），${delayMs}ms 后进行第 ${attempt}/${MAX_SERVER_RESTARTS} 次重启`)
  if (restartTimer) clearTimeout(restartTimer)
  restartTimer = setTimeout(() => {
    restartTimer = null
    void restartServer()
  }, delayMs)
  restartTimer.unref?.()
}

async function restartServer() {
  if (quitting || shutdownComplete || forceQuit) return
  const generation = serverLifecycleGeneration
  serverRestarting = true
  try {
    const old = serverHost
    serverHost = null
    if (old) {
      old.removeAllListeners()
      await disposeServerHost(old, {
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
        hardTimeoutMs: SHUTDOWN_TIMEOUT_MS + 1_000,
      })
    }
    if (!isServerLifecycleCurrent(generation)) return
    const ready = await bootServer({ generation })
    if (!isServerLifecycleCurrent(generation)) {
      const booted = serverHost
      serverHost = null
      if (booted) await disposeServerHost(booted)
      return
    }
    currentBootstrap = buildBootstrap(ready)
    // bootServer 与这里之间没有异步点；再检查一次，确保退出事件不会让重启继续重建窗口。
    if (!isServerLifecycleCurrent(generation)) return
    logger.info(`本地服务重启成功 origin=${ready.origin}，重建窗口以更新 Token`)
    recreateMainWindow({ showOnReady: true })
    await refreshServerState()
    if (!isServerLifecycleCurrent(generation)) return
    scheduleRestartCounterReset()
  } catch (error) {
    if (error?.code === 'SERVER_START_CANCELLED' || !isServerLifecycleCurrent(generation)) return
    logger.error(`本地服务重启失败：${error?.message ?? error}`)
    scheduleServerRestart({ code: null, signal: null })
  } finally {
    // 退出/启动失败已接管生命周期时保持抑制，避免 window-all-closed 在 shutdown 期间二次 app.quit()。
    if (isServerLifecycleCurrent(generation)) serverRestarting = false
  }
}

// ── 退出 ──────────────────────────────────────────────────────────────────

function requestQuit(reason = '用户请求退出') {
  logger.info(`请求退出应用：${reason}`)
  forceQuit = true
  invalidateServerLifecycle()
  app.quit()
}

function onBeforeQuit(event) {
  if (shutdownComplete) return
  event.preventDefault()
  if (quitting) return
  quitting = true
  invalidateServerLifecycle()
  void finishQuitFlow()
}

async function verifyAndReleaseCloudInventoryBeforeQuit() {
  if (SMOKE_MODE) return true
  const host = serverHost
  if (!host?.isReady()) return true
  const inv = latestState?.cloudInventory
  const hasPaidConfigured = Boolean(
    inv?.providers?.salad?.configured
    || inv?.providers?.vast?.configured
    || latestState?.salad?.hasApiKey
    || latestState?.vast?.hasApiKey
    || hasActiveCloudInventory(latestState)
    || hasUnverifiedCloudInventory(latestState),
  )
  if (!hasPaidConfigured) return true

  let releaseResult = null
  try {
    releaseResult = await host.request('/api/cloud/inventory/destroy', {
      method: 'POST',
      body: { all: true },
      timeoutMs: 12_000,
    })
  } catch (error) {
    logger.warn(`退出前销毁/复核云端付费实例失败：${error?.message ?? error}`)
    releaseResult = {
      ok: false,
      failed: [],
      remaining: activeCloudInventoryItems(latestState),
      unverifiedProviders: ['salad', 'vast'],
      error: error?.message ?? String(error),
    }
  }
  if (releaseResult?.inventory) {
    latestState = { ...(latestState || {}), cloudInventory: releaseResult.inventory }
    updateTray()
  }
  if (releaseResult?.ok === true) {
    if (Array.isArray(releaseResult.destroyed) && releaseResult.destroyed.length > 0) {
      logger.info(`退出前已确认销毁云端付费实例 count=${releaseResult.destroyed.length}`)
    }
    return true
  }

  const remaining = Array.isArray(releaseResult?.remaining) ? releaseResult.remaining : []
  const failed = Array.isArray(releaseResult?.failed) ? releaseResult.failed : []
  const unverified = Array.isArray(releaseResult?.unverifiedProviders) ? releaseResult.unverifiedProviders : []
  const lines = []
  for (const item of remaining) {
    lines.push(`• ${item.provider}: ${item.resourceId} (${item.status || 'running'})`)
  }
  for (const item of failed) {
    if (!remaining.some((r) => r.provider === item.provider && r.resourceId === item.resourceId)) {
      lines.push(`• ${item.provider}: ${item.resourceId} — ${item.error || '删除失败'}`)
    }
  }
  if (unverified.length > 0) {
    lines.push(
      resolveShellLang(shellLang) === 'en'
        ? `Unverified cloud control plane: ${unverified.join(', ')}`
        : `以下云厂商控制面未能连通核验：${unverified.join('、')}`,
    )
  }
  const consoleUrl =
    remaining[0]?.consoleUrl
    || failed[0]?.consoleUrl
    || releaseResult?.inventory?.providers?.salad?.consoleUrl
    || releaseResult?.inventory?.providers?.vast?.consoleUrl
    || 'https://portal.salad.com/'

  const lang = resolveShellLang(shellLang)
  const detailText = lines.length > 0
    ? lines.join('\n')
    : (releaseResult?.error || (lang === 'en' ? 'Unable to verify cloud instances.' : '无法确认云端实例是否已销毁。'))
  try {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
    const options = {
      type: 'warning',
      title: shellText(lang, 'dialog.cloudBillingQuit.title'),
      message: shellText(lang, 'dialog.cloudBillingQuit.message'),
      detail: detailText,
      buttons: [
        shellText(lang, 'dialog.cloudBillingQuit.back'),
        shellText(lang, 'dialog.cloudBillingQuit.console'),
        shellText(lang, 'dialog.cloudBillingQuit.quit'),
      ],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }
    const picked = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
    if (picked.response === 1) {
      await openExternalUrl(consoleUrl)
      return false
    }
    return picked.response === 2
  } catch (error) {
    logger.warn(`云端计费退出警告框打开失败：${error?.message ?? error}`)
    return false
  }
}

async function finishQuitFlow() {
  const canProceedQuit = await verifyAndReleaseCloudInventoryBeforeQuit()
  if (!canProceedQuit) {
    logger.info('用户取消退出（云端付费实例尚未确认释放），返回工作台')
    quitting = false
    forceQuit = false
    showMainWindow(true)
    return
  }
  // 「退出时安装」：每次退出都实时读一次 /api/state，不依赖最多滞后 5 秒的轮询缓存。
  // 查询失败时保守地本次不装，防止在云端会话仍活跃或状态不明时退出。
  if (!pendingInstall && updater) {
    const state = updater.getState()
    if (state?.installOnQuit === true && state?.status === 'downloaded') {
      const serverState = await queryServerState()
      const blocker = serverState.ok ? inspectInstallBlockers(serverState) : null
      if (!serverState.ok) {
        logger.warn('退出时安装已暂缓：无法实时确认云端状态，本次只退出不安装')
      } else if (blocker && (blocker.kind === 'cloud' || blocker.kind === 'queue')) {
        logger.warn(`退出时安装已暂缓：仍有活跃云端会话或任务（kind=${blocker.kind}），本次只退出不安装`)
      } else if (state.updateKind === 'hot' && state.latest) {
        bundleManager?.scheduleActivateOnNextLaunch?.(state.latest)
      } else {
        pendingInstall = true
        logger.info('退出时安装：准备在 shutdown 完成后执行 quitAndInstall')
      }
    }
  }
  logger.info('开始退出流程：停止状态轮询并关停本地服务（最多 15 秒，服务自身硬预算 10 秒）')
  try {
    await shutdown()
  } catch (error) {
    logger.error('退出流程出错', error)
  } finally {
    shutdownComplete = true
    // 安装动作必须排在 shutdown 之后，且不能再调用 app.quit() 与安装器争抢退出流程。
    if (pendingInstall) {
      pendingInstall = false
      const launched = updater?.quitAndInstall?.() === true
      logger.info(`quitAndInstall 已触发 launched=${launched}`)
      if (!launched) app.quit()
    } else {
      app.quit()
    }
  }
}

async function shutdown() {
  stopStatePolling()
  clearHotStableTimer()
  if (restartTimer) {
    clearTimeout(restartTimer)
    restartTimer = null
  }
  if (stableTimer) {
    clearTimeout(stableTimer)
    stableTimer = null
  }
  if (tray) {
    try {
      tray.destroy()
    } catch {
      // ignore
    }
    tray = null
  }
  // 更新器只清定时器，不能在这里 quitAndInstall（安装由 before-quit 的 finally 统一执行）。
  // 注意不要置空 updater：同一个 finally 里还要用它执行 quitAndInstall。
  try {
    updater?.dispose?.()
  } catch {
    // ignore
  }
  nativeBridge?.dispose?.()
  nativeBridge = null

  // 若有活跃会话，给渲染进程 / 服务日志留一句明确记录（服务自身负责尽力关机与持久化）。
  if (isSessionActive(latestState)) {
    logger.warn('退出时云端会话/任务仍活跃：服务将尽力关机并持久化会话记录')
  }

  const hosts = [...ownedServerHosts]
  serverHost = null
  if (hosts.length === 0) {
    logger.info('没有运行中的本地服务，直接退出')
    return
  }
  const startedAt = Date.now()
  logger.info(`正在停止本地服务（实例数=${hosts.length}）…`)
  // 内部保证最多等待 timeoutMs：stdin EOF → 12 秒宽限期 → 进程树强杀。
  // 并行释放旧实例与启动中实例；生命周期代次已递增，不会再产生新的 host。
  await Promise.all(
    hosts.map((host) =>
      disposeServerHost(host, {
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
        hardTimeoutMs: SHUTDOWN_TIMEOUT_MS + 1_000,
      }),
    ),
  )
  logger.info(`本地服务已停止，用时 ${Date.now() - startedAt}ms`)
}

async function failStart(error) {
  if (startupFailureHandled) return
  startupFailureHandled = true
  logger.error('应用启动失败', error)
  if (SMOKE_MODE) {
    await smoke.fail(`startup-failed ${error?.message ?? error}`)
    return
  }
  try {
    const lang = resolveShellLang(shellLang)
    dialog.showErrorBox(
      shellText(lang, 'dialog.startFailed.title'),
      `${error?.message ?? error}\n\n${shellText(lang, 'dialog.startFailed.logPrefix')}${logger.filePath() || shellText(lang, 'dialog.startFailed.logDisabled')}`,
    )
  } catch {
    // 无 GUI 会话时忽略
  }
  quitting = true
  forceQuit = true
  invalidateServerLifecycle()
  try {
    await disposeAllServerHosts(failureCleanupOptions())
  } catch (cleanupError) {
    logger.warn(`启动失败后清理本地服务出错：${cleanupError?.message ?? cleanupError}`)
  }
  shutdownComplete = true
  app.quit()
}

// ── 无人值守自检（SMOKE） ────────────────────────────────────────────────────
