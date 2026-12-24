/**
 * 热更新清单检查、流式下载与 SHA-512 校验（纯 Node，不依赖 Electron）。
 *
 * 契约（docs/plans/HOT_AND_COLD_UPDATE_PLAN.md §2.3 / §5.3）：
 *  1. 拉取 `hot-manifest.json`（8 秒超时、`Cache-Control: no-cache`、≤ 64 KiB）；
 *  2. 立即执行 schema 校验与 Ed25519 验签——验签失败直接报错 `signature`，绝不发起压缩包下载；
 *  3. 校对 `minShellAbi <= currentShellAbi <= maxShellAbi`、`isNewerVersion(version, activeVersion)` 与黑名单；
 *  4. 流式下载 `aigc-studio-bundle-<version>.tar.gz` 到 staging 临时文件，按 1% / 500ms 节流回报进度，
 *     校验实际字节大小与 SHA-512，不匹配即删临时文件并报错 `checksum`；
 *  5. 交由 `BundleManager.stageAndExtract()` 解压并建立 `node_modules` 联接。
 */

import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { isNewerVersion } from '../../shared/version.js'
import { BUNDLE_STAGING_DIR } from './bundle-manager.mjs'
import {
  HOT_BUNDLE_MAX_BYTES,
  HOT_MANIFEST_MAX_BYTES,
  isShellAbiCompatible,
} from './shell-abi.mjs'
import {
  resolveHotBundleDownloadUrl,
  resolveHotManifestUrl,
  verifyHotManifest,
} from './signing-keys.mjs'

export const HOT_MANIFEST_TIMEOUT_MS = 8_000
export const HOT_BUNDLE_DOWNLOAD_TIMEOUT_MS = 120_000

const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} }

function makeCodedError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

/**
 * 创建热更新检查与下载器。
 *
 * @param {object} options
 * @param {object} options.bundleManager
 * @param {typeof globalThis.fetch} [options.fetchImpl=globalThis.fetch]
 * @param {Record<string, string | undefined>} [options.env=process.env]
 * @param {object} [options.logger]
 */
export function createHotUpdater(options = {}) {
  const bundleManager = options.bundleManager
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  const env = options.env ?? process.env
  const log = options.logger ?? NOOP_LOG

  if (!bundleManager) throw new Error('createHotUpdater 需要 bundleManager')

  /**
   * 请求并验证 `hot-manifest.json`。
   *
   * @param {{
   *   source?: 'github' | 'custom',
   *   mirrorUrl?: string,
   *   activeVersion: string,
   *   allowInsecure?: boolean,
   * }} input
   */
  async function check({ source = 'github', mirrorUrl = '', activeVersion, allowInsecure = false } = {}) {
    if (bundleManager.isHotUpdateDisabled?.()) {
      return { status: 'disabled', manifest: null }
    }
    const url = resolveHotManifestUrl({ source, mirrorUrl, env, allowInsecure })
    if (!url) {
      return { status: 'unavailable', reason: 'invalid_url', manifest: null }
    }

    let response
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: { 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(HOT_MANIFEST_TIMEOUT_MS),
      })
    } catch (error) {
      return { status: 'network_error', error, manifest: null }
    }

    if (response.status === 404) {
      return { status: 'unavailable', reason: 'http_404', manifest: null }
    }
    if (!response.ok) {
      return {
        status: 'network_error',
        error: Object.assign(new Error(`HTTP ${response.status}`), { status: response.status }),
        manifest: null,
      }
    }

    const contentLength = Number(response.headers?.get?.('content-length'))
    if (Number.isFinite(contentLength) && contentLength > HOT_MANIFEST_MAX_BYTES) {
      throw makeCodedError('feed_invalid', 'hot-manifest.json 体积超过上限')
    }

    const rawText = await response.text()
    if (Buffer.byteLength(rawText, 'utf8') > HOT_MANIFEST_MAX_BYTES) {
      throw makeCodedError('feed_invalid', 'hot-manifest.json 体积超过上限')
    }

    // Cloudflare Pages 缺文件时会以 HTTP 200 返回 SPA index.html，且 _headers 可能覆盖 Content-Type 为 JSON；
    // 识别 HTML 回退页并视为“无热更新清单”，避免阻塞后续冷更新检查。
    if (/^\s*(?:<!doctype\s+html|<html[\s>])/i.test(rawText)) {
      return { status: 'unavailable', reason: 'html_fallback', manifest: null }
    }

    // 验签在任何下载之前执行；签名错误属于高危异常，直接抛出阻断，不回退静默忽略。
    const verified = verifyHotManifest(rawText, { env })
    if (!verified.ok) {
      throw makeCodedError(verified.code, verified.message)
    }
    const manifest = verified.manifest

    if (!isShellAbiCompatible(manifest.minShellAbi, manifest.maxShellAbi, bundleManager.getShellAbi())) {
      log.info(
        `热更新 v${manifest.version} 不兼容当前壳层 ABI` +
          `（require=${manifest.minShellAbi}..${manifest.maxShellAbi} current=${bundleManager.getShellAbi()}）`,
      )
      return { status: 'abi_incompatible', manifest }
    }

    if (!isNewerVersion(manifest.version, activeVersion)) {
      return { status: 'up-to-date', manifest }
    }

    const blacklisted = bundleManager.getBlacklisted?.() ?? []
    if (blacklisted.includes(manifest.version)) {
      log.warn(`热更新 v${manifest.version} 位于本机黑名单，已跳过`)
      return { status: 'blacklisted', manifest }
    }

    return { status: 'available', manifest }
  }

  /**
   * 流式下载热更压缩包、校验字节大小与 SHA-512，并解压暂存至 `<bundlesDir>/v<version>/`。
   *
   * @param {{
   *   manifest: object,
   *   source?: 'github' | 'custom',
   *   mirrorUrl?: string,
   *   allowInsecure?: boolean,
   *   onProgress?: (progress: { percent: number, transferred: number, total: number, bytesPerSecond: number }) => void,
   * }} input
   */
  async function download({
    manifest,
    source = 'github',
    mirrorUrl = '',
    allowInsecure = false,
    onProgress = null,
  } = {}) {
    if (!manifest?.bundle) throw makeCodedError('feed_invalid', '缺少热更新包清单')
    if (manifest.bundle.size > HOT_BUNDLE_MAX_BYTES) {
      throw makeCodedError('feed_invalid', '热更新压缩包体积超过 64 MiB 上限')
    }
    const downloadUrl = resolveHotBundleDownloadUrl({
      source,
      mirrorUrl,
      bundle: manifest.bundle,
      allowInsecure,
    })
    if (!downloadUrl) throw makeCodedError('feed_invalid', '无法拼装合法的热更新包下载地址')

    const stagingRoot = join(bundleManager.bundlesDir, BUNDLE_STAGING_DIR)
    mkdirSync(stagingRoot, { recursive: true })
    const tempPath = join(
      stagingRoot,
      `dl-${manifest.version}-${process.pid}-${randomBytes(4).toString('hex')}.tar.gz`,
    )

    try {
      const response = await fetchImpl(downloadUrl, {
        method: 'GET',
        headers: { 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(HOT_BUNDLE_DOWNLOAD_TIMEOUT_MS),
      })
      if (!response.ok) {
        const err = new Error(`下载热更新包失败（HTTP ${response.status}）`)
        err.status = response.status
        throw err
      }

      const expectedSize = manifest.bundle.size
      const headerSize = Number(response.headers?.get?.('content-length'))
      const total = Number.isFinite(headerSize) && headerSize > 0 ? headerSize : expectedSize
      if (total > HOT_BUNDLE_MAX_BYTES) {
        throw makeCodedError('feed_invalid', '热更新响应体大小超过上限')
      }

      const hash = createHash('sha512')
      let transferred = 0
      const startedAt = Date.now()
      const writer = createWriteStream(tempPath, { mode: 0o600 })

      const writeChunk = (chunk) =>
        new Promise((resolve, reject) => {
          writer.write(chunk, (err) => (err ? reject(err) : resolve()))
        })

      try {
        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader()
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            const buf = Buffer.from(value)
            transferred += buf.length
            if (transferred > HOT_BUNDLE_MAX_BYTES || transferred > expectedSize) {
              throw makeCodedError('checksum', '热更新包实际下载大小超出声明大小')
            }
            hash.update(buf)
            await writeChunk(buf)
            const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000)
            onProgress?.({
              percent: expectedSize > 0 ? Math.min(100, (transferred / expectedSize) * 100) : 0,
              transferred,
              total: expectedSize,
              bytesPerSecond: Math.round(transferred / elapsedSec),
            })
          }
        } else {
          const buf = Buffer.from(await response.arrayBuffer())
          transferred = buf.length
          if (transferred > HOT_BUNDLE_MAX_BYTES || transferred !== expectedSize) {
            throw makeCodedError('checksum', '热更新包大小与清单声明不一致')
          }
          hash.update(buf)
          await writeChunk(buf)
          onProgress?.({ percent: 100, transferred, total: expectedSize, bytesPerSecond: transferred })
        }
      } finally {
        await new Promise((resolve) => writer.end(resolve))
      }

      if (transferred !== expectedSize) {
        throw makeCodedError('checksum', `热更新包字节大小不一致（expected=${expectedSize} actual=${transferred}）`)
      }
      const actualSha512 = hash.digest('base64')
      if (actualSha512 !== manifest.bundle.sha512) {
        throw makeCodedError('checksum', '热更新包 sha512 checksum mismatch')
      }

      const staged = await bundleManager.stageAndExtract({
        version: manifest.version,
        tgzPath: tempPath,
      })
      return staged
    } finally {
      await rm(tempPath, { force: true }).catch(() => {})
    }
  }

  return {
    check,
    download,
  }
}
