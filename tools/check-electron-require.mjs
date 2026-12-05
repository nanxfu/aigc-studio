#!/usr/bin/env node
/**
 * 守卫：除了 `tools/dev.mjs`（它确实要启动 Electron），仓库代码不得 `require('electron')`。
 *
 * 原因（真实事故）：`node_modules/electron/index.js` 的默认导出在二进制缺失时会**同步下载**
 * electron（打印 "Downloading Electron binary..."），且不受 ELECTRON_SKIP_BINARY_DOWNLOAD 控制
 * ——该变量只管 install.js 的静默。CI 里一旦触发，就会下载一个 Linux electron，随后因
 * chrome-sandbox 权限（要求 root + 4755）FATAL，测试从「应 SKIP」变成「真失败」。
 *
 * 需要二进制路径的测试/工具，请改用 `test/helpers/electron-binary.mjs`（纯文件探测）。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'release', 'build', '.git', '.tmp',
  'bench-results', '.impeccable', '.screenshots', '.aigc', '.aigc-studio',
  '.aigc-studio-data', 'outputs', '.codebase-memory', 'site',
])
const EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])
// 允许直接引用 electron 的路径：
//  - `electron/` 是 Electron 运行时自身（主进程 / preload / 托盘 / 渲染页），require 是正常用法；
//  - `tools/dev.mjs` 负责启动桌面壳；
//  - `test/helpers/lightbox-browser.cjs` 是真正跑在 Electron 里的测试脚本；
//  - 本守卫自身含有匹配模式串。
const ALLOW_PREFIXES = ['electron/', 'tools/dev.mjs', 'test/helpers/lightbox-browser.cjs', 'tools/check-electron-require.mjs']
const BARE_REQUIRE = /require\(\s*['"]electron['"]\s*\)/
const IMPORT_RE = /(?:^|[^\w.])import\s+(?:[\w*{}\s,]+?\s+from\s+)?['"]electron['"]/
const ELECTRON_SUBPATH_RE = /require\(\s*['"]electron\/[^'"]+['"]\s*\)/

/** 收集待检查的源文件。 */
function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, out)
    } else if (entry.isFile() && EXTENSIONS.has(extname(entry.name)) && !entry.name.endsWith('.generated.js')) {
      out.push(full)
    }
  }
  return out
}

const violations = []
for (const file of walk(ROOT)) {
  const rel = relative(ROOT, file).replaceAll('\\', '/')
  // tools/.preview 是历史快照目录，不是活代码。
  if (rel.startsWith('tools/.preview/')) continue
  if (ALLOW_PREFIXES.some((allowed) => rel === allowed || rel.startsWith(allowed))) continue
  if (!statSync(file).isFile()) continue
  // 去掉整行注释，避免文档里提到 require('electron') 被误判。
  const source = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trimStart()
      return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*')
    })
    .join('\n')
  if (BARE_REQUIRE.test(source) || IMPORT_RE.test(source) || ELECTRON_SUBPATH_RE.test(source)) {
    violations.push(rel)
  }
}

if (violations.length > 0) {
  console.error('FAIL 以下文件直接依赖 electron 包（会触发二进制按需下载）：')
  for (const file of violations) console.error(`  - ${file}`)
  console.error('\n改用 test/helpers/electron-binary.mjs 做纯文件探测（确需启动壳的仅限 tools/dev.mjs）。')
  process.exit(1)
}
console.log('通过：没有绕过 electron-binary.mjs 的 electron 包引用')
