/**
 * 热更新本地包管理器（纯 Node，不依赖 Electron API，可在纯 Node 单测中完整回归）。
 *
 * 职责（docs/plans/HOT_AND_COLD_UPDATE_PLAN.md §3 & §4）：
 *  - 管理 `<dataDir>/bundles/` 目录：原子写入 `state.json`、`staging/` 临时解压、版本目录 `v<version>/`；
 *  - 通过目录联接（Windows Junction / POSIX symlink）将 `<bundleDir>/node_modules` 桥接到壳层
 *    `<shellAppPath>/node_modules`，使 Node ESM 解析在不修改源码的前提下透明找到壳层依赖；
 *  - 维护 `pending` 30 秒健康窗口与自动回滚 / 拉黑状态机（`attempts >= 2` 或启动失败立即回滚）；
 *  - 冷更新升级（`shellVersion >= active` 或 `shellAbi` 变更）后自动停用并清理过期热更目录；
 *  - 支持应急开关 `AIGC_STUDIO_DISABLE_HOT_UPDATE=1` 一键回退至内置壳层基线。
 */

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { isNewerVersion, normalizeVersion } from '../../shared/version.js'
import { SHELL_ABI } from './shell-abi.mjs'
import { extractTarGz } from './tar.mjs'

export const BUNDLE_STATE_FILE = 'state.json'
export const BUNDLE_STAGING_DIR = 'staging'
export const HOT_STABLE_WINDOW_MS = 30_000
export const HOT_MAX_PENDING_ATTEMPTS = 2
export const HOT_STARTUP_CLEANUP_DELAY_MS = 15_000
export const DISABLE_HOT_UPDATE_ENV = 'AIGC_STUDIO_DISABLE_HOT_UPDATE'

const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} }

function createDefaultState(shellAbi) {
  return {
    schema: 1,
    shellAbi,
    active: null,
    previous: null,
    pending: null,
    activateOnNextLaunch: null,
    blacklisted: [],
  }
}

function normalizeState(raw, shellAbi) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.schema !== 1) {
    return createDefaultState(shellAbi)
  }
  const blacklisted = Array.isArray(raw.blacklisted)
    ? [...new Set(raw.blacklisted.map((v) => normalizeVersion(v)).filter(Boolean))]
    : []
  const active = normalizeVersion(raw.active)
  const previous = normalizeVersion(raw.previous)
  const activateOnNextLaunch = normalizeVersion(raw.activateOnNextLaunch)
  let pending = null
  if (raw.pending && typeof raw.pending === 'object' && !Array.isArray(raw.pending)) {
    const pVer = normalizeVersion(raw.pending.version)
    if (pVer) {
      const attempts = Number.isInteger(raw.pending.attempts) && raw.pending.attempts >= 0
        ? raw.pending.attempts
        : 0
      const startedAt = typeof raw.pending.startedAt === 'string' ? raw.pending.startedAt : ''
      pending = { version: pVer, attempts, startedAt }
    }
  }
  return {
    schema: 1,
    shellAbi: Number.isInteger(raw.shellAbi) && raw.shellAbi >= 1 ? raw.shellAbi : shellAbi,
    active,
    previous: previous && previous !== active ? previous : null,
    pending,
    activateOnNextLaunch,
    blacklisted,
  }
}

/** 原子写入 JSON（临时文件 → fsync → rename），避免断电或强杀损坏状态指针。 */
function writeJsonAtomicSync(filePath, data) {
  const dir = join(filePath, '..')
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  const text = `${JSON.stringify(data, null, 2)}\n`
  const fd = openSync(tmpPath, 'w', 0o600)
  try {
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmpPath, filePath)
}

function safeReadJsonSync(filePath) {
  try {
    const text = readFileSync(filePath, 'utf8')
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * 检查热更新目录是否包含最小完整运行文件（package.json / server/standalone.js / dist/web/index.html）。
 *
 * @param {string} bundleDir
 * @returns {boolean}
 */
export function isBundleDirValid(bundleDir) {
  if (!bundleDir || typeof bundleDir !== 'string') return false
  return (
    existsSync(join(bundleDir, 'package.json')) &&
    existsSync(join(bundleDir, 'server', 'standalone.js')) &&
    existsSync(join(bundleDir, 'dist', 'web', 'index.html'))
  )
}

/**
 * 为热更目录桥接 `node_modules`（Windows 用 Directory Junction，无需管理员权限；POSIX 用 dir symlink）。
 *
 * @param {string} bundleDir
 * @param {string} shellNodeModulesDir
 * @param {string} [platform=process.platform]
 * @returns {boolean}
 */
export function ensureNodeModulesLink(bundleDir, shellNodeModulesDir, platform = process.platform) {
  if (!shellNodeModulesDir || !existsSync(shellNodeModulesDir)) return false
  const linkPath = join(bundleDir, 'node_modules')
  let needsCreate = true
  try {
    const stat = lstatSync(linkPath)
    if (stat.isSymbolicLink()) {
      try {
        if (realpathSync(linkPath) === realpathSync(shellNodeModulesDir)) {
          needsCreate = false
        }
      } catch {
        needsCreate = true
      }
    }
    if (needsCreate) {
      rmSync(linkPath, { recursive: true, force: true })
    }
  } catch {
    needsCreate = true
  }
  if (!needsCreate) return true
  const linkType = platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(shellNodeModulesDir, linkPath, linkType)
  return true
}

/**
 * 创建热更新包管理器。
 *
 * @param {object} options
 * @param {string} options.dataDir `<userData>` 数据目录
 * @param {string} options.shellVersion 当前壳层内置版本号
 * @param {string} options.shellAppPath 壳层应用目录（含 `node_modules/`）
 * @param {number} [options.shellAbi=SHELL_ABI]
 * @param {string} [options.bundlesDir] 覆盖 bundles 目录（测试用）
 * @param {string} [options.platform=process.platform]
 * @param {Record<string, string | undefined>} [options.env=process.env]
 * @param {object} [options.logger]
 * @param {() => number} [options.now]
 */
export function createBundleManager(options = {}) {
  const log = options.logger ?? NOOP_LOG
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const platform = options.platform || process.platform
  const env = options.env ?? process.env
  const shellAbi = Number.isInteger(options.shellAbi) && options.shellAbi >= 1 ? options.shellAbi : SHELL_ABI
  const shellVersion = normalizeVersion(options.shellVersion) || '0.0.0'
  const shellAppPath = String(options.shellAppPath || '')
  const shellNodeModulesDir = shellAppPath ? join(shellAppPath, 'node_modules') : ''
  const bundlesDir = options.bundlesDir || join(String(options.dataDir || ''), 'bundles')
  const stagingRoot = join(bundlesDir, BUNDLE_STAGING_DIR)
  const statePath = join(bundlesDir, BUNDLE_STATE_FILE)

  let state = createDefaultState(shellAbi)
  let activeBundleDir = null
  let activeVersion = shellVersion
  let lastRollbackNotice = null

  function bundleDirOf(version) {
    return version ? join(bundlesDir, `v${version}`) : ''
  }

  function persistState() {
    writeJsonAtomicSync(statePath, state)
  }

  function syncActiveMemory() {
    if (
      state.active &&
      isNewerVersion(state.active, shellVersion) &&
      !state.blacklisted.includes(state.active) &&
      isBundleDirValid(bundleDirOf(state.active))
    ) {
      activeBundleDir = bundleDirOf(state.active)
      activeVersion = state.active
    } else {
      activeBundleDir = null
      activeVersion = shellVersion
    }
  }

  function isHotUpdateDisabled() {
    return env?.[DISABLE_HOT_UPDATE_ENV] === '1'
  }

  /**
   * 启动期解析本次应激活的热更新目录，处理冷包覆盖、挂起激活、崩溃计数与自动回滚。
   */
  function resolveStartupBundle() {
    lastRollbackNotice = null
    if (isHotUpdateDisabled()) {
      activeBundleDir = null
      activeVersion = shellVersion
      log.warn(`检测到 ${DISABLE_HOT_UPDATE_ENV}=1，已强制停用热更新并回退壳层基线`)
      return {
        bundleDir: null,
        version: shellVersion,
        isHot: false,
        disabled: true,
        pendingVersion: null,
        blacklisted: [],
        rollbackNotice: null,
      }
    }

    const raw = safeReadJsonSync(statePath)
    state = normalizeState(raw, shellAbi)
    let dirty = false

    // 1) 冷更新升级或 shellAbi 变化：立即停用旧热更，避免新壳层倒退跑旧代码。
    const abiMismatch = state.shellAbi !== shellAbi
    const activeStale = state.active && !isNewerVersion(state.active, shellVersion)
    if (abiMismatch || activeStale) {
      log.info(
        `冷更新基线已高于或不再兼容旧热更（shell=${shellVersion} shellAbi=${shellAbi} ` +
          `stateActive=${state.active ?? 'none'} stateAbi=${state.shellAbi}），重置热更状态`,
      )
      state = createDefaultState(shellAbi)
      dirty = true
    }

    // 2) 「退出时应用更新」：把延迟激活目标提升为 pending（仅在仍然比壳层新且未拉黑时）。
    if (state.activateOnNextLaunch) {
      const nextVer = state.activateOnNextLaunch
      state.activateOnNextLaunch = null
      dirty = true
      if (
        isNewerVersion(nextVer, shellVersion) &&
        !state.blacklisted.includes(nextVer) &&
        isBundleDirValid(bundleDirOf(nextVer))
      ) {
        if (state.active && state.active !== nextVer && isNewerVersion(state.active, shellVersion)) {
          state.previous = state.active
        }
        state.active = nextVer
        state.pending = {
          version: nextVer,
          attempts: 0,
          startedAt: new Date(now()).toISOString(),
        }
        log.info(`启动激活退出时预设的热更新包：v${nextVer}`)
      } else {
        log.warn(`退出时预设的热更新包不可用或已过期，忽略：v${nextVer}`)
      }
    }

    // 3) 检查挂起的 pending：连续 2 次未能熬过 30 秒健康期则自动回滚并拉黑。
    if (state.pending) {
      const pVer = state.pending.version
      const invalidPending =
        state.pending.attempts >= HOT_MAX_PENDING_ATTEMPTS ||
        !isNewerVersion(pVer, shellVersion) ||
        state.blacklisted.includes(pVer) ||
        !isBundleDirValid(bundleDirOf(pVer))

      if (invalidPending) {
        if (!state.blacklisted.includes(pVer)) state.blacklisted.push(pVer)
        const prev = state.previous
        const canRestorePrev =
          prev &&
          prev !== pVer &&
          isNewerVersion(prev, shellVersion) &&
          !state.blacklisted.includes(prev) &&
          isBundleDirValid(bundleDirOf(prev))
        state.active = canRestorePrev ? prev : null
        state.previous = null
        state.pending = null
        dirty = true
        lastRollbackNotice = {
          from: pVer,
          to: state.active || shellVersion,
          reason: 'startup_failed',
        }
        log.warn(`热更新 v${pVer} 启动验证失败，已自动回滚至 ${lastRollbackNotice.to} 并拉黑该版本`)
      } else {
        state.pending.attempts += 1
        dirty = true
      }
    }

    // 4) 若当前 active 目录已被外部破坏或删除，清理指针回退基线。
    if (state.active && (!isNewerVersion(state.active, shellVersion) || !isBundleDirValid(bundleDirOf(state.active)))) {
      log.warn(`热更新目录无效或已缺失，回退壳层基线：v${state.active}`)
      state.active = null
      state.pending = null
      dirty = true
    }

    if (dirty && (raw !== null || state.active || state.pending || state.blacklisted.length > 0)) {
      try {
        persistState()
      } catch (error) {
        log.warn(`持久化热更新启动状态失败：${error?.message ?? error}`)
      }
    }

    syncActiveMemory()
    if (activeBundleDir && shellNodeModulesDir) {
      try {
        ensureNodeModulesLink(activeBundleDir, shellNodeModulesDir, platform)
      } catch (error) {
        log.warn(`修复热更新 node_modules 联接失败，回退壳层基线：${error?.message ?? error}`)
        activeBundleDir = null
        activeVersion = shellVersion
      }
    }

    return {
      bundleDir: activeBundleDir,
      version: activeVersion,
      isHot: Boolean(activeBundleDir),
      disabled: false,
      pendingVersion: state.pending?.version ?? null,
      blacklisted: [...state.blacklisted],
      rollbackNotice: lastRollbackNotice,
    }
  }

  /**
   * 解压热更新 `.tar.gz` 到 `staging/`，校验完整后原子移入 `v<version>/` 并建立 `node_modules` 联接。
   *
   * @param {{ version: string, tgzPath: string }} input
   * @returns {Promise<{ version: string, bundleDir: string, files: number, totalBytes: number }>}
   */
  async function stageAndExtract({ version: rawVersion, tgzPath }) {
    const version = normalizeVersion(rawVersion)
    if (!version || !isNewerVersion(version, shellVersion)) {
      throw new Error(`热更新版本号无效或不高于当前壳层：${rawVersion} (shell=${shellVersion})`)
    }
    const stageDir = join(stagingRoot, `${version}-${randomBytes(4).toString('hex')}`)
    mkdirSync(stagingRoot, { recursive: true })
    let extracted
    try {
      extracted = await extractTarGz(tgzPath, stageDir)
      if (!isBundleDirValid(stageDir)) {
        throw new Error('热更新包缺少必需运行文件（package.json / server/standalone.js / dist/web/index.html）')
      }
      if (shellNodeModulesDir && existsSync(shellNodeModulesDir)) {
        ensureNodeModulesLink(stageDir, shellNodeModulesDir, platform)
      }
      const targetDir = bundleDirOf(version)
      if (existsSync(targetDir)) {
        if (activeBundleDir && targetDir === activeBundleDir) {
          throw new Error(`目标热更目录正在运行中，拒绝覆盖：v${version}`)
        }
        await rm(targetDir, { recursive: true, force: true })
      }
      renameSync(stageDir, targetDir)
      return {
        version,
        bundleDir: targetDir,
        files: extracted.files,
        totalBytes: extracted.totalBytes,
      }
    } catch (error) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  /** 开始热切换：记录 pending 与 previous，更新内存激活目录指针。 */
  function beginPendingApply(rawVersion) {
    const version = normalizeVersion(rawVersion)
    if (!version || !isBundleDirValid(bundleDirOf(version))) {
      throw new Error(`待应用的热更新目录无效：${rawVersion}`)
    }
    if (shellNodeModulesDir && existsSync(shellNodeModulesDir)) {
      ensureNodeModulesLink(bundleDirOf(version), shellNodeModulesDir, platform)
    }
    if (
      state.active &&
      state.active !== version &&
      isNewerVersion(state.active, shellVersion) &&
      !state.blacklisted.includes(state.active)
    ) {
      state.previous = state.active
    }
    state.active = version
    state.activateOnNextLaunch = null
    state.pending = {
      version,
      attempts: 1,
      startedAt: new Date(now()).toISOString(),
    }
    persistState()
    syncActiveMemory()
    return { version, bundleDir: activeBundleDir }
  }

  /** 30 秒健康期满：提交 pending 为正式 active。 */
  function commitPending(rawVersion) {
    const version = normalizeVersion(rawVersion)
    if (!state.pending || (version && state.pending.version !== version)) return false
    const committed = state.pending.version
    state.active = committed
    state.pending = null
    persistState()
    syncActiveMemory()
    log.info(`热更新 v${committed} 已通过稳定期校验并正式提交`)
    return true
  }

  /** 在 pending 健康期内发生异常退出时累加尝试次数，返回最新次数。 */
  function recordPendingCrash() {
    if (!state.pending) return 0
    state.pending.attempts += 1
    persistState()
    return state.pending.attempts
  }

  /**
   * 立即回滚当前 pending 版本并拉黑。
   *
   * @param {string} [reason='boot_failed']
   */
  function rollbackPending(reason = 'boot_failed') {
    if (!state.pending) return null
    const badVersion = state.pending.version
    if (!state.blacklisted.includes(badVersion)) {
      state.blacklisted.push(badVersion)
    }
    const prev = state.previous
    const canRestorePrev =
      prev &&
      prev !== badVersion &&
      isNewerVersion(prev, shellVersion) &&
      !state.blacklisted.includes(prev) &&
      isBundleDirValid(bundleDirOf(prev))
    state.active = canRestorePrev ? prev : null
    state.previous = null
    state.pending = null
    persistState()
    syncActiveMemory()
    lastRollbackNotice = {
      from: badVersion,
      to: activeBundleDir ? activeVersion : shellVersion,
      reason,
    }
    log.warn(`热更新 v${badVersion} 回滚完成（reason=${reason}），当前激活：${lastRollbackNotice.to}`)
    return {
      rolledBackTo: state.active,
      activeVersion,
      bundleDir: activeBundleDir,
      rollbackNotice: lastRollbackNotice,
    }
  }

  /** 标记「退出时应用更新」：写入 activateOnNextLaunch，下次冷启动时切入。 */
  function scheduleActivateOnNextLaunch(rawVersion) {
    const version = normalizeVersion(rawVersion)
    if (!version || !isNewerVersion(version, shellVersion) || !isBundleDirValid(bundleDirOf(version))) {
      return false
    }
    state.activateOnNextLaunch = version
    persistState()
    log.info(`已预约下次启动应用热更新：v${version}`)
    return true
  }

  /** 异步清理历史旧版本与残留 staging 目录（Windows EBUSY/EPERM 不阻塞）。 */
  async function cleanupOldBundles() {
    const keepDirs = new Set()
    for (const v of [state.active, state.previous, state.pending?.version, state.activateOnNextLaunch]) {
      if (v && isNewerVersion(v, shellVersion)) keepDirs.add(`v${v}`)
    }

    const errors = []
    if (existsSync(stagingRoot)) {
      let entries = []
      try {
        entries = readdirSync(stagingRoot, { withFileTypes: true })
      } catch {
        entries = []
      }
      for (const entry of entries) {
        const target = join(stagingRoot, entry.name)
        try {
          await rm(target, { recursive: true, force: true })
        } catch (error) {
          errors.push({ path: target, code: error?.code || 'ERR' })
        }
      }
    }

    if (existsSync(bundlesDir)) {
      let entries = []
      try {
        entries = readdirSync(bundlesDir, { withFileTypes: true })
      } catch {
        entries = []
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === BUNDLE_STAGING_DIR) continue
        if (!entry.name.startsWith('v')) continue
        if (keepDirs.has(entry.name)) continue
        const target = join(bundlesDir, entry.name)
        try {
          await rm(target, { recursive: true, force: true })
        } catch (error) {
          errors.push({ path: target, code: error?.code || 'ERR' })
        }
      }
    }
    if (errors.length > 0) {
      log.debug(`清理旧热更目录部分条目被占用（将在下次启动重试）：${errors.map((e) => e.code).join(',')}`)
    }
    return { cleaned: true, lockedCount: errors.length }
  }

  return {
    bundlesDir,
    statePath,
    getState: () => ({
      ...state,
      pending: state.pending ? { ...state.pending } : null,
      blacklisted: [...state.blacklisted],
    }),
    getActiveBundleDir: () => activeBundleDir,
    getActiveVersion: () => activeVersion,
    getShellVersion: () => shellVersion,
    getShellAbi: () => shellAbi,
    getBlacklisted: () => [...state.blacklisted],
    getLastRollbackNotice: () => lastRollbackNotice,
    hasPending: () => Boolean(state.pending),
    isHotUpdateDisabled,
    isBundleReady: (version) => isBundleDirValid(bundleDirOf(normalizeVersion(version))),
    resolveStartupBundle,
    stageAndExtract,
    beginPendingApply,
    commitPending,
    recordPendingCrash,
    rollbackPending,
    scheduleActivateOnNextLaunch,
    cleanupOldBundles,
  }
}
