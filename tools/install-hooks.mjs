#!/usr/bin/env node
/**
 * 安装本地 git hooks（`npm install` / `npm ci` 的 prepare 阶段自动执行）。
 *
 * 为什么要包一层：直接把 `lefthook install` 放进 prepare，会在这些场景把安装过程弄挂——
 *   - 从 tarball / 无 .git 的目录安装（某些打包与容器构建）；
 *   - 只装生产依赖（`npm ci --omit=dev`）时没有 lefthook 可执行文件；
 *   - CI 里 `git config core.hooksPath` 已被别的工具占用。
 * 本脚本在这些情况下安静退出（exit 0），不阻断安装；真正的门禁仍有 CI 兜底。
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function skip(reason) {
  console.log(`[hooks] 跳过安装：${reason}`)
  process.exit(0)
}

if (!existsSync(join(ROOT, '.git'))) skip('当前目录不是 git 仓库')
// CI 不需要本地钩子（门禁本就在 workflow 里跑），跳过以免在托管 runner 上多跑一步。
if (process.env.CI) skip('CI 环境不安装本地钩子')

let cli
try {
  const require = createRequire(import.meta.url)
  cli = require.resolve('lefthook/bin/index.js')
} catch {
  skip('未安装 lefthook（可能使用了 --omit=dev）')
}

const result = spawnSync(process.execPath, [cli, 'install'], { cwd: ROOT, stdio: 'inherit' })
if (result.status !== 0) {
  // 本地钩子只是「提前发现」，不属于构建产物；安装失败绝不能把 `npm ci` 变成红灯，
  // 否则又是一个「改一行工具脚本，CI 全挂」的来源。真正的门禁仍由 CI 执行。
  console.log(`[hooks] lefthook install 失败（status=${result.status}），跳过；CI 仍会执行完整门禁`)
}
process.exit(0)
