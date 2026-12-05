/**
 * Electron 二进制解析：CI 与本地安装方式不同时给出同一个判定口径。
 *
 * 背景（CI 反复失败的真实原因之一）：`ci.yml` 为了让 `npm ci` 更快设置了
 * `ELECTRON_SKIP_BINARY_DOWNLOAD=1`，此时 `node_modules/electron` 里的 `install.js`
 * 不会把 `dist/electron` 落盘，`node_modules/electron/path.txt` 也可能缺省。
 * 之前 `test/check-client-lightbox.mjs` 直接拼 `node_modules/electron/dist/electron`
 * 并 spawn，于是 CI 得到 `ENOENT`（spawn electron）而不是干净跳过。
 *
 * 千万不要 `require('electron')`：该包的 `index.js` 在这条路径上会**按需下载二进制**
 * （打印 "Downloading Electron binary..."，并忽略 ELECTRON_SKIP_BINARY_DOWNLOAD——那个变量
 * 只控制 install.js 的静默）。一旦在 CI 里触发，就会真的下载一个 Linux electron，随后因
 * `chrome-sandbox` 权限（要求 root + 4755）直接 FATAL，测试从「应该 SKIP」变成「真失败」。
 * 这里只做纯文件系统探测：
 *  1. 读 `node_modules/electron/path.txt`（install.js 写下的可执行文件名）拼出绝对路径；
 *  2. 读不到或文件不存在，再尝试各平台 `dist/` 的默认名；
 *  3. 都没有就返回 `null`，调用方 SKIP 并返回 0，并给出可读原因。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
  const fromPathFile = readPathFileBinary()
  if (fromPathFile) return { binary: fromPathFile, reason: '' }

  const fromDist = distBinaryPath()
  if (existsSync(fromDist)) return { binary: fromDist, reason: '' }

  const skipRequested = /^(1|true|yes|on)$/i.test(
    String(process.env.ELECTRON_SKIP_BINARY_DOWNLOAD ?? '').trim(),
  )
  const reason = skipRequested
    ? 'ELECTRON_SKIP_BINARY_DOWNLOAD 已设置，electron 二进制未下载'
    : `未找到 Electron 二进制（path.txt 与 ${fromDist} 均不可用）`
  return { binary: null, reason }
}

/**
 * 读 `node_modules/electron/path.txt`（install.js 写入的可执行文件名），返回存在的绝对路径。
 * 纯文件读取，不 require 包，避免触发按需下载。
 */
function readPathFileBinary() {
  try {
    const name = readFileSync(join(ROOT, 'node_modules', 'electron', 'path.txt'), 'utf8').trim()
    if (!name) return null
    const candidate = join(ROOT, 'node_modules', 'electron', 'dist', name)
    return existsSync(candidate) ? candidate : null
  } catch {
    return null
  }
}
