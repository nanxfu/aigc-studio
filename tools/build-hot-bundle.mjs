#!/usr/bin/env node
/**
 * 热更新业务包打包与 Ed25519 签名工具（Phase 1）。
 *
 * 将 `dist/web/`、`server/`、`shared/`、`models/`、`worker/`、`mcp/`、`package.json`
 * 打包为确定性压缩包 `release/aigc-studio-bundle-<version>.tar.gz`，
 * 并使用 `HOT_UPDATE_SIGNING_PRIVATE_KEY` 生成与签名 `release/hot-manifest.json`。
 *
 * 用法：
 *   node tools/build-hot-bundle.mjs
 *   node tools/build-hot-bundle.mjs --version 0.25.1 --out-dir release
 *   node tools/build-hot-bundle.mjs --keygen
 */

import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizeReleaseNotes, UPDATE_CHANNEL } from '../shared/update-state.js'
import { normalizeVersion } from '../shared/version.js'
import {
  HOT_BUNDLE_MAX_BYTES,
  HOT_BUNDLE_ROOT_DIRS,
  HOT_BUNDLE_ROOT_FILES,
  HOT_TAG_PATTERN,
  SHELL_ABI,
} from '../electron/updater/shell-abi.mjs'
import { HOT_SIGNING_DEFAULT_KEY_ID, signHotManifest } from '../electron/updater/signing-keys.mjs'
import { collectHotBundleEntries, createTarGz } from '../electron/updater/tar.mjs'
import { hasReleaseNotesBody, releaseNotesRelPath } from './resolve-release-notes.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function parseArgs(argv) {
  const options = {
    root: ROOT,
    outDir: join(ROOT, 'release'),
    version: '',
    tag: '',
    notesPath: '',
    keyId: HOT_SIGNING_DEFAULT_KEY_ID,
    privateKey: '',
    minShellAbi: SHELL_ABI,
    maxShellAbi: SHELL_ABI,
    keygen: false,
    quiet: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--keygen') {
      options.keygen = true
      continue
    }
    if (arg === '--quiet') {
      options.quiet = true
      continue
    }
    const readVal = () => {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) throw new Error(`${arg} 需要一个值`)
      index += 1
      return value
    }
    if (arg === '--root') options.root = resolve(ROOT, readVal())
    else if (arg === '--out-dir') options.outDir = resolve(ROOT, readVal())
    else if (arg === '--version') options.version = readVal().trim()
    else if (arg === '--tag') options.tag = readVal().trim()
    else if (arg === '--notes') options.notesPath = resolve(ROOT, readVal())
    else if (arg === '--key-id') options.keyId = readVal().trim()
    else if (arg === '--private-key') options.privateKey = readVal()
    else if (arg === '--min-shell-abi') options.minShellAbi = Number(readVal())
    else if (arg === '--max-shell-abi') options.maxShellAbi = Number(readVal())
    else throw new Error(`未知参数：${arg}`)
  }
  return options
}

function printHelp() {
  console.log(`用法：node tools/build-hot-bundle.mjs [选项]

选项：
  --out-dir <目录>          产物输出目录（默认 release/）
  --root <目录>             仓库根目录（默认当前仓库）
  --version <版本>          热更版本号（默认读取 package.json.version）
  --tag <tag>               Release Tag（默认 hot-v<version>）
  --notes <文件>            更新说明 Markdown（默认 docs/releases/v<version>.md）
  --key-id <id>             签名公钥 ID（默认 k1）
  --private-key <PEM或路径> Ed25519 私钥（默认读环境变量 HOT_UPDATE_SIGNING_PRIVATE_KEY）
  --min-shell-abi <n>       最小兼容壳层 ABI（默认 ${SHELL_ABI}）
  --max-shell-abi <n>       最大兼容壳层 ABI（默认 ${SHELL_ABI}）
  --keygen                  生成一组新的 Ed25519 密钥对并打印配置指引
  --quiet                   仅输出错误
  -h, --help                显示帮助`)
}

/** 生成一组 Ed25519 PKCS8/SPKI PEM 密钥对（供首次配置或密钥轮换）。 */
export function generateEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString().trim(),
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString().trim(),
  }
}

async function resolvePrivateKeyInput(rawInput) {
  const value = String(rawInput || process.env.HOT_UPDATE_SIGNING_PRIVATE_KEY || '').trim()
  if (!value) {
    throw new Error('缺少签名私钥：请设置环境变量 HOT_UPDATE_SIGNING_PRIVATE_KEY 或传 --private-key')
  }
  if (value.includes('-----BEGIN')) return value
  const maybeFile = await stat(value).catch(() => null)
  if (maybeFile?.isFile()) {
    return (await readFile(value, 'utf8')).trim()
  }
  return value
}

async function resolveNotes(rootDir, version, explicitNotesPath) {
  const candidate = explicitNotesPath || (() => {
    const rel = releaseNotesRelPath(version)
    return rel ? join(rootDir, rel) : ''
  })()
  if (!candidate) return null
  try {
    const raw = await readFile(candidate, 'utf8')
    if (!hasReleaseNotesBody(raw)) return null
    return normalizeReleaseNotes(raw)
  } catch {
    return null
  }
}

/**
 * 构建并签名热更新产物。
 *
 * @param {object} options
 * @returns {Promise<{ bundlePath: string, manifestPath: string, manifest: object, sha256: string }>}
 */
export async function buildHotBundle(options = {}) {
  const rootDir = resolve(options.root ?? ROOT)
  const outDir = resolve(options.outDir ?? join(rootDir, 'release'))
  const pkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'))
  const rawVersion = options.version || pkg.version
  const version = normalizeVersion(rawVersion)
  if (!version) throw new Error(`无效版本号：${rawVersion}`)

  const tag = options.tag || `hot-v${version}`
  if (!HOT_TAG_PATTERN.test(tag)) {
    throw new Error(`热更新 Tag 格式非法（必须匹配 hot-vX.Y.Z）：${tag}`)
  }

  const minShellAbi = Number(options.minShellAbi ?? SHELL_ABI)
  const maxShellAbi = Number(options.maxShellAbi ?? SHELL_ABI)
  if (!Number.isInteger(minShellAbi) || !Number.isInteger(maxShellAbi) || minShellAbi < 1 || maxShellAbi < minShellAbi) {
    throw new Error(`非法的 shellAbi 范围：${minShellAbi}..${maxShellAbi}`)
  }

  const webEntry = await stat(join(rootDir, 'dist', 'web', 'index.html')).catch(() => null)
  if (!webEntry?.isFile()) {
    throw new Error('缺少 dist/web/index.html，请先执行 npm run build:web')
  }

  const privateKeyPem = await resolvePrivateKeyInput(options.privateKey)
  const entries = await collectHotBundleEntries(rootDir, {
    dirs: HOT_BUNDLE_ROOT_DIRS,
    files: HOT_BUNDLE_ROOT_FILES,
  })
  const archive = createTarGz(entries)
  if (archive.length > HOT_BUNDLE_MAX_BYTES) {
    throw new Error(`热更新包体积超限：${archive.length} bytes > ${HOT_BUNDLE_MAX_BYTES} bytes`)
  }

  const sha512 = createHash('sha512').update(archive).digest('base64')
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const fileName = `${pkg.name || 'aigc-studio'}-bundle-${version}.tar.gz`
  const releaseNotes = await resolveNotes(rootDir, version, options.notesPath)

  const unsignedManifest = {
    schema: 1,
    channel: UPDATE_CHANNEL,
    version,
    minShellAbi,
    maxShellAbi,
    releaseDate: options.releaseDate || new Date().toISOString(),
    releaseName: tag,
    releaseNotes,
    bundle: {
      tag,
      fileName,
      size: archive.length,
      sha512,
    },
  }
  const manifest = signHotManifest(unsignedManifest, privateKeyPem, options.keyId || HOT_SIGNING_DEFAULT_KEY_ID)

  await mkdir(outDir, { recursive: true })
  const bundlePath = join(outDir, fileName)
  const manifestPath = join(outDir, 'hot-manifest.json')
  await writeFile(bundlePath, archive)
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  return { bundlePath, manifestPath, manifest, sha256, fileCount: entries.length }
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[hot-bundle] ${error.message}`)
    return 2
  }
  if (options.help) {
    printHelp()
    return 0
  }
  if (options.keygen) {
    const { publicKeyPem, privateKeyPem } = generateEd25519Keypair()
    console.log('=== Ed25519 Hot Update Keypair ===')
    console.log('\n1. 将下方公钥填入 electron/updater/signing-keys.mjs 的 HOT_SIGNING_PUBLIC_KEYS.k1：')
    console.log(publicKeyPem)
    console.log('\n2. 将下方私钥存入 GitHub Actions Secret `HOT_UPDATE_SIGNING_PRIVATE_KEY`（切勿提交到仓库）：')
    console.log(privateKeyPem)
    return 0
  }

  const result = await buildHotBundle(options)
  if (!options.quiet) {
    console.log(
      `[hot-bundle] OK version=${result.manifest.version} files=${result.fileCount} ` +
        `size=${result.manifest.bundle.size} keyId=${result.manifest.signature.keyId}`,
    )
    console.log(`[hot-bundle] bundle=${result.bundlePath}`)
    console.log(`[hot-bundle] manifest=${result.manifestPath}`)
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
      console.error(`[hot-bundle] 失败：${error?.message ?? error}`)
      process.exitCode = 1
    })
}
