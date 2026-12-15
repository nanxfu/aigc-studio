#!/usr/bin/env node
/**
 * Release Notes 解析与检查工具。
 *
 * 约定：每个正式版本的用户向更新说明放在 `docs/releases/vX.Y.Z.md`。
 *  - 本地发版前：`node tools/resolve-release-notes.mjs --tag v0.20.1 --check`
 *  - CI 发版中：`node tools/resolve-release-notes.mjs --tag "$GITHUB_REF_NAME" --path-only`
 *    找到非空正文时输出相对路径并退出 0；未找到时输出空串（`--require` 下退出 1）。
 */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizeVersion } from '../shared/version.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PKG_PATH = join(ROOT, 'package.json')
const RELEASES_DIR = join(ROOT, 'docs', 'releases')

function parseArgs(argv) {
  const options = { tag: '', require: false, pathOnly: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--require' || arg === '--check') {
      options.require = true
      continue
    }
    if (arg === '--path-only') {
      options.pathOnly = true
      continue
    }
    if (arg === '--tag') {
      const value = argv[index + 1]
      if (!value || value.startsWith('-')) throw new Error('--tag 需要一个版本号，例如 v0.20.1')
      options.tag = value
      index += 1
      continue
    }
    if (arg.startsWith('--tag=')) {
      options.tag = arg.slice('--tag='.length)
      continue
    }
    throw new Error(`未知参数：${arg}`)
  }
  return options
}

/** 去掉 HTML 注释与空白后判断是否仍有实际正文内容。 */
export function hasReleaseNotesBody(markdown) {
  if (typeof markdown !== 'string') return false
  const stripped = markdown.replace(/<!--[\s\S]*?-->/g, '').trim()
  return stripped.length > 0
}

/** 根据版本或 Tag 推导 `docs/releases/vX.Y.Z.md` 的相对路径。 */
export function releaseNotesRelPath(tagOrVersion) {
  const raw = String(tagOrVersion ?? '').trim().replace(/^(?:hot-)?[vV](?=[0-9])/, '')
  const version = normalizeVersion(raw)
  return version ? `docs/releases/v${version}.md` : null
}

async function resolveTag(explicitTag) {
  if (explicitTag) return explicitTag
  if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME) {
    return process.env.GITHUB_REF_NAME
  }
  const pkg = JSON.parse(await readFile(PKG_PATH, 'utf8'))
  return typeof pkg?.version === 'string' ? `v${pkg.version.trim()}` : ''
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[release-notes] ${error.message}`)
    return 2
  }
  if (options.help) {
    console.log('用法：node tools/resolve-release-notes.mjs [--tag vX.Y.Z] [--check|--require] [--path-only]')
    return 0
  }

  const tag = await resolveTag(options.tag)
  const relPath = releaseNotesRelPath(tag)
  if (!relPath) {
    console.error(`[release-notes] 无法解析合法版本号：${JSON.stringify(tag)}`)
    return options.require ? 1 : 0
  }

  const filePath = join(RELEASES_DIR, relPath.slice('docs/releases/'.length))
  let content = ''
  try {
    content = await readFile(filePath, 'utf8')
  } catch {
    if (options.require) {
      console.error(`[release-notes] 缺少用户更新说明：${relPath}（可从 docs/releases/TEMPLATE.md 复制）`)
      return 1
    }
    if (!options.pathOnly) {
      console.log(`[release-notes] 未找到 ${relPath}，发版将回退到 GitHub --generate-notes`)
    }
    return 0
  }

  if (!hasReleaseNotesBody(content)) {
    if (options.require) {
      console.error(`[release-notes] ${relPath} 正文为空（仅包含注释或空白）`)
      return 1
    }
    if (!options.pathOnly) {
      console.log(`[release-notes] ${relPath} 正文为空，发版将回退到 GitHub --generate-notes`)
    }
    return 0
  }

  if (options.pathOnly) {
    process.stdout.write(`${relPath}\n`)
    return 0
  }

  console.log(`[release-notes] OK ${relPath}`)
  return 0
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isEntry) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`[release-notes] 未预期错误：${error?.stack ?? error}`)
      process.exitCode = 1
    })
}
