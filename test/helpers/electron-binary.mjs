/**
 * Electron 二进制解析：CI 与本地安装方式不同时给出同一个判定口径。
 *
 * 背景（CI 反复失败的真实原因之一）：`ci.yml` 为了让 `npm ci` 更快设置了
 * `ELECTRON_SKIP_BINARY_DOWNLOAD=1`，此时 `node_modules/electron` 里的 `install.js`
 * 不会把 `dist/electron` 落盘，`node_modules/electron/path.txt` 也可能缺省。
 * 之前 `test/check-client-lightbox.mjs` 直接拼 `node_modules/electron/dist/electron`
 * 并 spawn，于是 CI 得到 `ENOENT`（spawn electron）而不是干净跳过。
 *
 * 这里统一三件事：
 *  1. 优先读 `node_modules/electron` 的默认导出（即 `path.txt` 指向的可执行文件），
 *     兼容 npm 重新解包后的实际路径，而不是硬编码 `dist/electron`；
 *  2. 二进制不存在时返回 `null`，调用方据此 SKIP 并返回 0（与 `smoke-image.mjs` 的既有约定一致）；
 *  3. 显式暴露 `skipped` 原因，便于日志里说明“为什么没跑”，避免静默放过。
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

/** 仓库根目录（`test/helpers/` 的上两级）。 */
export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

/** 各平台 `node_modules/electron/dist` 下的可执行文件名。 */
function distBinaryPath() {
  const name =
    process.platform === 'win32'
      ? 'electron.exe'
      : process.platform === 'darwin'
        ? 'Electron.app/Contents/MacOS/Electron'
        : 'electron'
  return join(ROOT, 'node_modules', 'electron', 'dist', name)
}

/**
 * 解析可用的 Electron 可执行文件。
 *
 * @returns {{ binary: string | null, reason: string }}
 *   `binary` 为可执行文件的绝对路径；不可用时为 `null`，`reason` 给出面向日志的原因。
 */
export function resolveElectronBinary() {
  const fromPackage = readPackageBinary()
  if (fromPackage && existsSync(fromPackage)) return { binary: fromPackage, reason: '' }

  const fromDist = distBinaryPath()
  if (existsSync(fromDist)) return { binary: fromDist, reason: '' }

  const skipRequested = /^(1|true|yes|on)$/i.test(
    String(process.env.ELECTRON_SKIP_BINARY_DOWNLOAD ?? '').trim(),
  )
  const reason = skipRequested
    ? 'ELECTRON_SKIP_BINARY_DOWNLOAD 已设置，electron 二进制未下载'
    : `未找到 Electron 二进制（尝试 ${fromPackage ?? 'node_modules/electron 默认导出'} 与 ${fromDist}）`
  return { binary: null, reason }
}

/** 读取 `node_modules/electron` 的默认导出（即 `path.txt` 指向的可执行文件绝对路径）。 */
function readPackageBinary() {
  try {
    const resolved = require('electron')
    return typeof resolved === 'string' && resolved ? resolved : null
  } catch {
    return null
  }
}
