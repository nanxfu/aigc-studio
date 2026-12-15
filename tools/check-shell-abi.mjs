#!/usr/bin/env node
/**
 * SHELL_ABI 与冷更新层边界校验（Phase 1）。
 *
 * 默认模式（热更新发布门禁）：
 *   对比上一个冷更 Tag（`v*`）与当前 `HEAD` 的文件变更：
 *   只要触及冷更新层路径（`electron/**`、`build/**`、`licenses/**`、`electron-builder.yml`、
 *   `tools/prepare-local-gpu-engine.mjs` 或 `package.json` 依赖/Electron/engines 字段），
 *   即刻退出 1 阻断纯热更发布，提示改走 `v*` 完整冷更新流程。
 *
 * 审计模式（`--cold-check`）：
 *   当冷更新层路径相对基线发生变更时，校验 `SHELL_ABI` 是否已严格递增。
 *
 * 用法：
 *   node tools/check-shell-abi.mjs
 *   node tools/check-shell-abi.mjs --base v0.24.1
 *   node tools/check-shell-abi.mjs --cold-check --base v0.24.1
 */

import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  COLD_LAYER_EXACT_PATHS,
  COLD_LAYER_PREFIXES,
  COLD_PACKAGE_FIELDS,
  SHELL_ABI,
} from '../electron/updater/shell-abi.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const COLD_TAG_PATTERN = /^v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/

function parseArgs(argv) {
  const options = {
    base: '',
    head: 'HEAD',
    coldCheck: false,
    quiet: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--cold-check') {
      options.coldCheck = true
      continue
    }
    if (arg === '--quiet') {
      options.quiet = true
      continue
    }
    if (arg === '--base' || arg === '--head') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) throw new Error(`${arg} 需要一个引用名`)
      if (arg === '--base') options.base = value.trim()
      if (arg === '--head') options.head = value.trim()
      index += 1
      continue
    }
    throw new Error(`未知参数：${arg}`)
  }
  return options
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

/**
 * 判断 `package.json` 的冷更新层关键字段（依赖 / electron / main / engines）是否变化。
 * 仅改动 `version` / `description` / `scripts` 不算冷更新层变更。
 *
 * @param {object | null} basePkg
 * @param {object | null} headPkg
 * @returns {string[]} 发生变化的字段名
 */
export function diffColdPackageFields(basePkg, headPkg) {
  if (!basePkg || !headPkg) return ['package.json']
  const changed = []
  for (const field of COLD_PACKAGE_FIELDS) {
    if (stableStringify(basePkg[field] ?? null) !== stableStringify(headPkg[field] ?? null)) {
      changed.push(`package.json#${field}`)
    }
  }
  const baseElectron = basePkg?.devDependencies?.electron ?? null
  const headElectron = headPkg?.devDependencies?.electron ?? null
  if (baseElectron !== headElectron) {
    changed.push('package.json#devDependencies.electron')
  }
  return changed
}

/**
 * 分类变更文件路径：返回命中的冷更新层条目（不包含需要进一步解包的 `package.json` 细节，除非传入 pkg 对比）。
 *
 * @param {string[]} changedPaths
 * @param {{ basePkg?: object | null, headPkg?: object | null }} [pkgDiff]
 * @returns {{ coldPaths: string[], hotOnly: boolean }}
 */
export function classifyChangedPaths(changedPaths, pkgDiff = {}) {
  const coldPaths = []
  for (const rawPath of changedPaths) {
    const path = String(rawPath ?? '').replace(/\\/g, '/').trim()
    if (!path) continue
    if (COLD_LAYER_EXACT_PATHS.includes(path)) {
      coldPaths.push(path)
      continue
    }
    if (COLD_LAYER_PREFIXES.some((prefix) => path.startsWith(prefix))) {
      coldPaths.push(path)
      continue
    }
    if (path === 'package.json') {
      if (pkgDiff.basePkg || pkgDiff.headPkg) {
        const fields = diffColdPackageFields(pkgDiff.basePkg ?? null, pkgDiff.headPkg ?? null)
        coldPaths.push(...fields)
      } else {
        coldPaths.push('package.json')
      }
    }
  }
  return { coldPaths, hotOnly: coldPaths.length === 0 }
}

/** 从 `electron/updater/shell-abi.mjs` 源码中解析 `SHELL_ABI` 整数。 */
export function parseShellAbiSource(source) {
  const match = /export\s+const\s+SHELL_ABI\s*=\s*(\d+)/.exec(String(source ?? ''))
  return match ? Number.parseInt(match[1], 10) : null
}

function runGit(args, cwd = ROOT) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function resolveLatestColdTag(headRef = 'HEAD', cwd = ROOT) {
  const out = runGit(['tag', '--list', 'v*', `--merged=${headRef}`, '--sort=-v:refname'], cwd)
  const tags = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((tag) => COLD_TAG_PATTERN.test(tag))
  return tags[0] || ''
}

function readGitJson(ref, relPath, cwd = ROOT) {
  try {
    const raw = runGit(['show', `${ref}:${relPath}`], cwd)
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function readGitShellAbi(ref, cwd = ROOT) {
  try {
    const raw = runGit(['show', `${ref}:electron/updater/shell-abi.mjs`], cwd)
    return parseShellAbiSource(raw)
  } catch {
    return null
  }
}

async function readHeadShellAbi(headRef, cwd) {
  if (headRef === 'HEAD') {
    try {
      const raw = await readFile(join(cwd, 'electron', 'updater', 'shell-abi.mjs'), 'utf8')
      return parseShellAbiSource(raw) ?? SHELL_ABI
    } catch {
      return SHELL_ABI
    }
  }
  return readGitShellAbi(headRef, cwd) ?? SHELL_ABI
}

/**
 * 执行 SHELL_ABI 门禁检查。
 *
 * @param {{ base?: string, head?: string, coldCheck?: boolean, cwd?: string }} [options]
 * @returns {Promise<{ ok: boolean, baseTag: string, coldPaths: string[], baseShellAbi: number | null, headShellAbi: number, reason: string }>}
 */
export async function checkShellAbi(options = {}) {
  const cwd = options.cwd ?? ROOT
  const headRef = options.head || 'HEAD'
  const baseTag = options.base || resolveLatestColdTag(headRef, cwd)

  if (!baseTag) {
    return {
      ok: true,
      baseTag: '',
      coldPaths: [],
      baseShellAbi: null,
      headShellAbi: await readHeadShellAbi(headRef, cwd),
      reason: '未找到历史冷更 Tag（v*），跳过基线比对',
    }
  }

  const diffOut = runGit(['diff', '--name-only', `${baseTag}..${headRef}`], cwd)
  const changedPaths = diffOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const basePkg = readGitJson(baseTag, 'package.json', cwd)
  const headPkg = headRef === 'HEAD'
    ? JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
    : readGitJson(headRef, 'package.json', cwd)

  const { coldPaths, hotOnly } = classifyChangedPaths(changedPaths, { basePkg, headPkg })
  const baseShellAbi = readGitShellAbi(baseTag, cwd)
  const headShellAbi = await readHeadShellAbi(headRef, cwd)

  if (hotOnly) {
    return {
      ok: true,
      baseTag,
      coldPaths: [],
      baseShellAbi,
      headShellAbi,
      reason: `相对 ${baseTag} 无冷更新层变更（${changedPaths.length} 个变更文件均属热更新安全层）`,
    }
  }

  if (options.coldCheck) {
    if (baseShellAbi !== null && headShellAbi <= baseShellAbi) {
      return {
        ok: false,
        baseTag,
        coldPaths,
        baseShellAbi,
        headShellAbi,
        reason: `检测到冷更新层变更，但 SHELL_ABI 未递增（base=${baseShellAbi}, head=${headShellAbi}）`,
      }
    }
    return {
      ok: true,
      baseTag,
      coldPaths,
      baseShellAbi,
      headShellAbi,
      reason: `冷更新层已变更且 SHELL_ABI 已确认（base=${baseShellAbi ?? 'none'} -> head=${headShellAbi}）`,
    }
  }

  return {
    ok: false,
    baseTag,
    coldPaths,
    baseShellAbi,
    headShellAbi,
    reason: `检测到相对 ${baseTag} 存在冷更新层变更，禁止走纯热更（hot-v*），请改走完整冷更新（v*）并视接口契约递增 SHELL_ABI`,
  }
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[check-shell-abi] ${error.message}`)
    return 2
  }
  if (options.help) {
    console.log('用法：node tools/check-shell-abi.mjs [--base <tag>] [--head <ref>] [--cold-check] [--quiet]')
    return 0
  }

  const result = await checkShellAbi(options)
  if (!result.ok) {
    console.error(`[check-shell-abi] FAIL ${result.reason}`)
    for (const item of result.coldPaths) {
      console.error(`  - ${item}`)
    }
    return 1
  }
  if (!options.quiet) {
    console.log(`[check-shell-abi] OK ${result.reason} (SHELL_ABI=${result.headShellAbi})`)
  }
  return 0
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isEntry) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`[check-shell-abi] 错误：${error?.message ?? error}`)
      process.exitCode = 1
    })
}
