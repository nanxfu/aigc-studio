/**
 * 应用全局数据目录与路径归一。
 *
 * @module server/app-config/paths
 */

import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** 默认全局数据目录：Windows `%APPDATA%\aigc-studio`、macOS Application Support、Linux XDG。 */
export function defaultDataDir(env = process.env) {
  if (typeof env.AIGC_STUDIO_DATA_DIR === 'string' && env.AIGC_STUDIO_DATA_DIR.trim()) {
    return resolve(env.AIGC_STUDIO_DATA_DIR.trim())
  }
  if (process.platform === 'win32') {
    const base = typeof env.APPDATA === 'string' && env.APPDATA ? env.APPDATA : join(homedir(), 'AppData', 'Roaming')
    return join(base, 'aigc-studio')
  }
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'aigc-studio')
  const base = typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(homedir(), '.config')
  return join(base, 'aigc-studio')
}

/** 绝对路径归一：非字符串 / 空串 / 含 NUL / 相对路径一律返回 null。 */
export function normalizeAbsolutePath(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.includes('\0') || !isAbsolute(text)) return null
  return resolve(text)
}
