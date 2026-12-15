#!/usr/bin/env node
/**
 * 本地 pre-push 门禁：只在推送 `v*` 版本 Tag 时拦截校验，平时推分支零开销跳过。
 *
 * 校验三件事：
 *  1. Tag、package.json、shared/contract.js 三处版本号一致（tools/check-release-version.mjs）；
 *  2. 存在非空的用户向更新说明 `docs/releases/vX.Y.Z.md`（tools/resolve-release-notes.mjs --require）；
 *  3. 该更新说明已提交进被推送的 Tag 对象中（避免本地写了文件却忘了 git add/commit）。
 *
 * 用法：
 *  - 由 lefthook pre-push 自动调用（读取 git pre-push stdin）；
 *  - 手动自检：`node tools/prepush-release-tag.mjs --tag v0.20.1`
 */

import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { releaseNotesRelPath } from './resolve-release-notes.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const ZERO_SHA = '0000000000000000000000000000000000000000'
const RELEASE_TAG_REF = /^refs\/tags\/((?:hot-)?v[0-9][^\s]*)$/

function parseExplicitTag(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--tag') return argv[index + 1] ?? ''
    if (arg.startsWith('--tag=')) return arg.slice('--tag='.length)
  }
  return ''
}

/** 从 git pre-push 标准输入解析正在推送的 `v*` Tag（删除 Tag 的推送直接跳过）。 */
export function parsePushedReleaseTags(stdinText) {
  const tags = []
  if (typeof stdinText !== 'string' || !stdinText.trim()) return tags
  for (const rawLine of stdinText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const [localRef, localSha, remoteRef] = line.split(/\s+/)
    if (!localRef || !localSha || localRef === '(delete)' || localSha === ZERO_SHA) continue
    const match = RELEASE_TAG_REF.exec(remoteRef || localRef) ?? RELEASE_TAG_REF.exec(localRef)
    if (match) tags.push({ tag: match[1], sha: localSha })
  }
  return tags
}

async function readStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function runNodeScript(relScript, args) {
  try {
    execFileSync(process.execPath, [join(ROOT, relScript), ...args], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    return true
  } catch {
    return false
  }
}

function isFileCommittedInRef(sha, relPath) {
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}:${relPath}`], {
      cwd: ROOT,
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

async function main() {
  const explicitTag = parseExplicitTag(process.argv.slice(2))
  const targets = explicitTag
    ? [{ tag: explicitTag, sha: '' }]
    : parsePushedReleaseTags(await readStdin())

  if (targets.length === 0) return 0

  for (const { tag, sha } of targets) {
    console.log(`[pre-push:release-tag] 检测到推送版本 Tag ${tag}，开始发版门禁检查…`)
    const versionOk = runNodeScript('tools/check-release-version.mjs', ['--tag', tag])
    const notesOk = runNodeScript('tools/resolve-release-notes.mjs', ['--tag', tag, '--require'])
    if (!versionOk || !notesOk) {
      console.error(`[pre-push:release-tag] 已拦截推送 ${tag}：请先对齐版本号并补齐用户更新说明。`)
      return 1
    }
    const relPath = releaseNotesRelPath(tag)
    if (sha && relPath && !isFileCommittedInRef(sha, relPath)) {
      console.error(
        `[pre-push:release-tag] 已拦截推送 ${tag}：${relPath} 尚未提交到该 Tag 指向的 commit（请 git add / commit 后重新打 Tag）。`,
      )
      return 1
    }
    if (tag.startsWith('hot-v')) {
      const abiOk = runNodeScript('tools/check-shell-abi.mjs', ['--head', sha || tag])
      if (!abiOk) {
        console.error(`[pre-push:release-tag] 已拦截推送 ${tag}：检测到冷更新层变更，禁止走纯热更（hot-v*）。`)
        return 1
      }
    }
  }

  return 0
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isEntry) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`[pre-push:release-tag] 未预期错误：${error?.stack ?? error}`)
      process.exitCode = 1
    })
}
