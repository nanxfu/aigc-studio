/**
 * 更新器运行形态判定与安装策略（纯函数，不依赖 Electron API）。
 *
 * 判定顺序固定（docs/M2_8_RELEASE_AND_UPDATER_SPEC.md §3.1），不允许用
 * `app.isPackaged` 一个条件打天下：
 *   便携版 → Linux AppImage → 开发态 → 解压版 → macOS 未签名 → NSIS 安装版 → 兜底
 *
 * 输入全部由主进程传入，测试可以在 Node 里直接跑，不需要启动 Electron：
 *   { isPackaged, platform, env, execPath, resourcesPath, hasUpdateConfig }
 *
 * `hasUpdateConfig` 缺省时用 `resourcesPath/app-update.yml` 是否存在判断；
 * 单测显式传布尔值，避免依赖磁盘。
 */

import { existsSync } from 'node:fs'
import { posix, win32 } from 'node:path'

import {
  canInstallNow,
  classifyUpdateError,
  normalizeMirrorUrl,
} from '../../shared/update-state.js'
import { DISABLE_HOT_UPDATE_ENV } from './bundle-manager.mjs'

/** 开发态联调开关：显式设置后才允许创建 updater（配合本地 generic feed）。 */
export const DEV_UPDATE_ENV = 'AIGC_STUDIO_UPDATE_DEV'
/** 开发态本地 feed 地址（仅允许 https 或回环 http）。 */
export const DEV_UPDATE_FEED_ENV = 'AIGC_STUDIO_UPDATE_FEED'

/** 打包后 resources 目录里的更新配置文件名（electron-builder 生成）。 */
export const APP_UPDATE_CONFIG = 'app-update.yml'

function envValue(env, name) {
  const value = env?.[name]
  return typeof value === 'string' ? value.trim() : ''
}

function hasOwn(obj, key) {
  return Boolean(obj) && Object.hasOwn(obj, key)
}

/**
 * 选路径实现：必须按**输入平台**解析，不能用宿主 `node:path` 的默认实现。
 *
 * 事故背景：CI 在 Linux 上跑 `test/update-policy.mjs` 时传入的是 Windows 路径
 * `D:\build\win-unpacked\AIGC Studio.exe`，而宿主 `dirname()` 把整个字符串当成一个
 * 文件名（反斜杠不是 POSIX 分隔符），于是解压版被判成 `nsis`；`join()` 还会拼出
 * `C:\...\resources/app-update.yml` 这种混用斜杠的路径。判定结果因此随宿主机漂移。
 *
 * 平台明确时以平台为准；平台未知（理论上不会发生，resolveInstallForm 会兜底为
 * process.platform）时再看路径样本里有反斜杠/盘符就按 win32 解析。
 */
function pathImplFor(platform, samplePath = '') {
  const effectivePlatform = typeof platform === 'string' && platform ? platform : process.platform
  if (effectivePlatform === 'win32') return win32
  if (effectivePlatform !== 'posix' && effectivePlatform !== 'linux' && effectivePlatform !== 'darwin') {
    return /^[a-zA-Z]:[\\/]/.test(samplePath) || samplePath.includes('\\') ? win32 : posix
  }
  return posix
}

/** 便携版判定：electron-builder portable target 注入的环境变量。 */
export function isPortableRun(env = {}) {
  return Boolean(envValue(env, 'PORTABLE_EXECUTABLE_FILE') || envValue(env, 'PORTABLE_EXECUTABLE_DIR'))
}

/** Linux AppImage 判定：AppImage runtime 注入 `APPIMAGE`。 */
export function isAppImageRun(env = {}) {
  return Boolean(envValue(env, 'APPIMAGE'))
}

/** 解压版判定：`app.isPackaged` 且可执行文件位于 `win-unpacked`。 */
export function isUnpackedRun({ isPackaged, execPath, platform } = {}) {
  if (!isPackaged || typeof execPath !== 'string' || !execPath.trim()) return false
  const pathImpl = pathImplFor(platform, execPath)
  return pathImpl.basename(pathImpl.dirname(execPath)).toLowerCase() === 'win-unpacked'
}

/**
 * 解析运行形态。
 *
 * @param {object} input
 * @param {boolean} input.isPackaged
 * @param {string} [input.platform]
 * @param {Record<string, string | undefined>} [input.env]
 * @param {string} [input.execPath]
 * @param {string} [input.resourcesPath]
 * @param {boolean} [input.hasUpdateConfig]
 * @returns {{
 *   form: string,
 *   mode: 'electron-updater' | 'readonly',
 *   canAutoUpdate: boolean,
 *   canColdUpdate: boolean,
 *   canHotUpdate: boolean,
 *   reason: string | null,
 *   forcedDev: boolean,
 *   feedUrl: string,
 *   updateConfigPath: string | null,
 * }}
 */
export function resolveInstallForm(input = {}) {
  const isPackaged = input.isPackaged === true
  const platform = typeof input.platform === 'string' && input.platform ? input.platform : process.platform
  const env = input.env ?? {}
  const execPath = typeof input.execPath === 'string' ? input.execPath : ''
  const resourcesPath = typeof input.resourcesPath === 'string' ? input.resourcesPath : ''
  const pathImpl = pathImplFor(platform, resourcesPath)
  const updateConfigPath = resourcesPath ? pathImpl.join(resourcesPath, APP_UPDATE_CONFIG) : null
  const hasUpdateConfig = hasOwn(input, 'hasUpdateConfig')
    ? input.hasUpdateConfig === true
    : Boolean(updateConfigPath && existsSync(updateConfigPath))
  const hotDisabled = envValue(env, DISABLE_HOT_UPDATE_ENV) === '1'

  const readonly = (form, reason = null, { canHotUpdate = false } = {}) => ({
    form,
    mode: 'readonly',
    canAutoUpdate: false,
    canColdUpdate: false,
    canHotUpdate: !hotDisabled && canHotUpdate,
    reason,
    forcedDev: false,
    feedUrl: '',
    updateConfigPath,
  })

  // 1) 便携版：冷更走只读提示；业务热更运行在 userData，完全支持。
  if (isPortableRun(env)) return readonly('portable', 'portable', { canHotUpdate: true })

  // 2) Linux AppImage：本阶段只读（等有 Linux 构建与实测后再放开）。
  if (isAppImageRun(env)) return readonly('linux-appimage', 'appimage')

  // 3) 开发态：默认不初始化更新器；显式开关 + 合法本地 feed 才允许联调。
  if (!isPackaged) {
    const forced = envValue(env, DEV_UPDATE_ENV) === '1'
    if (!forced) return readonly('dev', 'dev')
    const feedUrl = normalizeMirrorUrl(envValue(env, DEV_UPDATE_FEED_ENV), { allowInsecure: true })
    if (!feedUrl) return readonly('dev', 'dev_feed_missing')
    return {
      form: 'dev',
      mode: 'electron-updater',
      canAutoUpdate: true,
      canColdUpdate: true,
      canHotUpdate: !hotDisabled,
      reason: null,
      forcedDev: true,
      feedUrl,
      updateConfigPath,
    }
  }

  // 4) 解压版：没有安装器接管，保持只读。
  if (isUnpackedRun({ isPackaged, execPath, platform })) return readonly('unpacked', 'unpacked')

  // 5) macOS 未签名：冷更受限，但支持 userData 业务热更新。
  if (platform === 'darwin') return readonly('mac-unsigned', 'mac_unsigned', { canHotUpdate: true })

  // 6) NSIS 安装版：冷更 + 热更双轨全开，且必须带 app-update.yml。
  if (platform === 'win32') {
    if (!hasUpdateConfig) return readonly('unsupported', 'missing_update_config')
    return {
      form: 'nsis',
      mode: 'electron-updater',
      canAutoUpdate: true,
      canColdUpdate: true,
      canHotUpdate: !hotDisabled,
      reason: null,
      forcedDev: false,
      feedUrl: '',
      updateConfigPath,
    }
  }

  // 7) 兜底：未知安装形态。
  return readonly('unsupported', 'unsupported_platform')
}

/** 镜像 URL 是否可用于当前运行态（生产只允许 https）。 */
export function isMirrorUrlAllowed(raw, { dev = false } = {}) {
  const normalized = normalizeMirrorUrl(raw, { allowInsecure: dev })
  return normalized === null ? null : normalized
}

export { canInstallNow, classifyUpdateError }
