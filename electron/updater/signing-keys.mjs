/**
 * 热更新清单校验与 Ed25519 非对称验签（纯 Node，不依赖 Electron）。
 *
 * 契约（docs/plans/HOT_AND_COLD_UPDATE_PLAN.md §2.2 / §2.3）：
 *  - 待签载荷固定为 9 行 LF 拼接纯文本（buildCanonicalManifestPayload），杜绝 JSON 键序歧义；
 *  - 禁止在 manifest 中信任任何绝对 URL，下载地址永远按 (source, mirrorUrl, bundle.tag, bundle.fileName) 拼装；
 *  - 生产态必须使用内置公钥强制验签；仅 `AIGC_STUDIO_UPDATE_DEV=1` 且显式注入 `AIGC_STUDIO_HOT_PUBKEY` 时
 *    允许本地联调公钥覆盖。
 */

import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'

import { isSafeArtifactName, isSha512Base64 } from '../../server/update-source.js'
import { normalizeMirrorUrl, normalizeReleaseNotes } from '../../shared/update-state.js'
import { normalizeVersion } from '../../shared/version.js'
import {
  DEFAULT_HOT_MANIFEST_URL,
  GITHUB_HOT_RELEASE_BASE,
  HOT_BUNDLE_MAX_BYTES,
  HOT_MANIFEST_MAX_BYTES,
  HOT_TAG_PATTERN,
} from './shell-abi.mjs'

export const HOT_SIGNING_DEFAULT_KEY_ID = 'k1'

/**
 * 内置 Ed25519 公钥表（SPKI PEM）。
 *
 * 密钥生成与轮换：
 *   node tools/build-hot-bundle.mjs --keygen
 * 生成的私钥存入 GitHub Actions Secret `HOT_UPDATE_SIGNING_PRIVATE_KEY`（绝不入库），
 * 对应的公钥填入此处对应 keyId 下随壳层冷包分发。
 */
export const HOT_SIGNING_PUBLIC_KEYS = Object.freeze({
  k1: 'MCowBQYDK2VwAyEAuMF9bOLYWLFelc/CxfyJKN0Wnn8KBOUXV1beahY4fqw=',
})

const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizePemInput(raw) {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\\n/g, '\n').trim()
}

function parsePublicKey(raw) {
  const text = normalizePemInput(raw)
  if (!text) return null
  try {
    if (text.includes('-----BEGIN')) {
      const key = createPublicKey(text)
      return key.asymmetricKeyType === 'ed25519' ? key : null
    }
    if (BASE64_PATTERN.test(text)) {
      const key = createPublicKey({
        key: Buffer.from(text, 'base64'),
        format: 'der',
        type: 'spki',
      })
      return key.asymmetricKeyType === 'ed25519' ? key : null
    }
    return null
  } catch {
    return null
  }
}

function parsePrivateKey(raw) {
  const text = normalizePemInput(raw)
  if (!text) return null
  try {
    if (text.includes('-----BEGIN')) {
      const key = createPrivateKey(text)
      return key.asymmetricKeyType === 'ed25519' ? key : null
    }
    if (BASE64_PATTERN.test(text)) {
      const key = createPrivateKey({
        key: Buffer.from(text, 'base64'),
        format: 'der',
        type: 'pkcs8',
      })
      return key.asymmetricKeyType === 'ed25519' ? key : null
    }
    return null
  } catch {
    return null
  }
}

/**
 * 构造规范化待签载荷（9 行 LF 拼接，不含尾随换行）。
 * 客户端验签与 `tools/build-hot-bundle.mjs` 签名共用本纯函数。
 *
 * @param {object} manifest
 * @returns {string}
 */
export function buildCanonicalManifestPayload(manifest) {
  return [
    manifest?.schema,
    manifest?.channel,
    manifest?.version,
    manifest?.minShellAbi,
    manifest?.maxShellAbi,
    manifest?.bundle?.tag,
    manifest?.bundle?.fileName,
    manifest?.bundle?.size,
    manifest?.bundle?.sha512,
  ]
    .map((value) => String(value ?? ''))
    .join('\n')
}

/**
 * 校验并归一 `hot-manifest.json`。
 *
 * @param {unknown} raw 字符串（JSON 文本）或已解析对象
 * @returns {{ ok: true, value: object } | { ok: false, code: 'feed_invalid', message: string }}
 */
export function validateHotManifest(raw) {
  let doc = raw
  if (typeof raw === 'string') {
    if (!raw.trim())
      return {
        ok: false,
        code: 'feed_invalid',
        message: 'hot-manifest.json 为空',
      }
    if (Buffer.byteLength(raw, 'utf8') > HOT_MANIFEST_MAX_BYTES) {
      return {
        ok: false,
        code: 'feed_invalid',
        message: 'hot-manifest.json 体积超过上限',
      }
    }
    try {
      doc = JSON.parse(raw)
    } catch (error) {
      return {
        ok: false,
        code: 'feed_invalid',
        message: `hot-manifest.json 不是合法 JSON：${String(error?.message ?? error).slice(0, 120)}`,
      }
    }
  }

  if (!isPlainObject(doc)) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json 顶层必须是对象',
    }
  }
  if (doc.schema !== 1) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: `不支持的 hot-manifest schema：${doc.schema}`,
    }
  }
  if (doc.channel !== 'stable') {
    return {
      ok: false,
      code: 'feed_invalid',
      message: `不支持的更新通道：${doc.channel}`,
    }
  }

  const version = normalizeVersion(typeof doc.version === 'string' ? doc.version : '')
  if (!version) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json 缺少合法 version',
    }
  }

  const minShellAbi = Number(doc.minShellAbi)
  const maxShellAbi = Number(doc.maxShellAbi)
  if (
    !Number.isInteger(minShellAbi) ||
    !Number.isInteger(maxShellAbi) ||
    minShellAbi < 1 ||
    maxShellAbi < minShellAbi
  ) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json minShellAbi/maxShellAbi 非法',
    }
  }

  if (!isPlainObject(doc.bundle)) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json 缺少 bundle 对象',
    }
  }
  const tag = typeof doc.bundle.tag === 'string' ? doc.bundle.tag.trim() : ''
  if (!HOT_TAG_PATTERN.test(tag)) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json bundle.tag 非法',
    }
  }
  const fileName = typeof doc.bundle.fileName === 'string' ? doc.bundle.fileName : ''
  if (!isSafeArtifactName(fileName)) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json bundle.fileName 非法',
    }
  }
  const size = Number(doc.bundle.size)
  if (!Number.isInteger(size) || size <= 0 || size > HOT_BUNDLE_MAX_BYTES) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json bundle.size 非法或超限',
    }
  }
  const sha512 = typeof doc.bundle.sha512 === 'string' ? doc.bundle.sha512.trim() : ''
  if (!isSha512Base64(sha512)) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json bundle.sha512 非法',
    }
  }

  if (!isPlainObject(doc.signature)) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json 缺少 signature 对象',
    }
  }
  if (doc.signature.alg !== 'ed25519') {
    return {
      ok: false,
      code: 'feed_invalid',
      message: `不支持的签名算法：${doc.signature.alg}`,
    }
  }
  const keyId = typeof doc.signature.keyId === 'string' ? doc.signature.keyId.trim() : ''
  if (!KEY_ID_PATTERN.test(keyId)) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json signature.keyId 非法',
    }
  }
  const sigValue = typeof doc.signature.value === 'string' ? doc.signature.value.trim() : ''
  if (!sigValue || sigValue.length > 256 || !BASE64_PATTERN.test(sigValue)) {
    return {
      ok: false,
      code: 'feed_invalid',
      message: 'hot-manifest.json signature.value 非法',
    }
  }

  const releaseDateRaw =
    typeof doc.releaseDate === 'string' ? doc.releaseDate.trim().slice(0, 64) : ''
  const releaseDate =
    releaseDateRaw && Number.isFinite(Date.parse(releaseDateRaw))
      ? new Date(releaseDateRaw).toISOString()
      : null
  const releaseName =
    typeof doc.releaseName === 'string' && doc.releaseName.trim()
      ? doc.releaseName.trim().slice(0, 120)
      : null

  return {
    ok: true,
    value: {
      schema: 1,
      channel: 'stable',
      version,
      minShellAbi,
      maxShellAbi,
      releaseDate,
      releaseName,
      releaseNotes: normalizeReleaseNotes(doc.releaseNotes),
      bundle: {
        tag,
        fileName,
        size,
        sha512,
      },
      signature: {
        alg: 'ed25519',
        keyId,
        value: sigValue,
      },
    },
  }
}

/**
 * 使用 Ed25519 私钥为规范化清单生成签名并附着 `signature` 段。
 *
 * @param {object} manifest
 * @param {string} privateKeyPem
 * @param {string} [keyId='k1']
 * @returns {object}
 */
export function signHotManifest(manifest, privateKeyPem, keyId = HOT_SIGNING_DEFAULT_KEY_ID) {
  if (!KEY_ID_PATTERN.test(String(keyId ?? ''))) {
    throw new Error(`非法的 keyId：${keyId}`)
  }
  const privateKey = parsePrivateKey(privateKeyPem)
  if (!privateKey) {
    throw new Error('HOT_UPDATE_SIGNING_PRIVATE_KEY 不是有效的 Ed25519 私钥')
  }
  const payload = buildCanonicalManifestPayload(manifest)
  const sig = sign(null, Buffer.from(payload, 'utf8'), privateKey)
  return {
    ...manifest,
    signature: {
      alg: 'ed25519',
      keyId,
      value: sig.toString('base64'),
    },
  }
}

/**
 * 校验清单结构并验证 Ed25519 签名。
 *
 * @param {unknown} rawManifest
 * @param {{
 *   publicKeys?: Record<string, string>,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {{ ok: true, manifest: object } | { ok: false, code: 'feed_invalid' | 'signature', message: string }}
 */
export function verifyHotManifest(rawManifest, options = {}) {
  const validated = validateHotManifest(rawManifest)
  if (!validated.ok) return validated
  const manifest = validated.value
  const { keyId, value } = manifest.signature

  const env = options.env ?? process.env
  const devPubKey =
    env?.AIGC_STUDIO_UPDATE_DEV === '1' && typeof env?.AIGC_STUDIO_HOT_PUBKEY === 'string'
      ? env.AIGC_STUDIO_HOT_PUBKEY.trim()
      : ''

  let keySource = options.publicKeys?.[keyId]
  if (!options.publicKeys) {
    keySource = devPubKey || HOT_SIGNING_PUBLIC_KEYS[keyId] || ''
  }

  const publicKey = parsePublicKey(keySource)
  if (!publicKey) {
    return {
      ok: false,
      code: 'signature',
      message: `未找到可用的热更新公钥（keyId=${keyId}）`,
    }
  }

  const sigBuffer = Buffer.from(value, 'base64')
  if (sigBuffer.length !== 64) {
    return { ok: false, code: 'signature', message: 'Ed25519 签名长度非法' }
  }

  const payload = buildCanonicalManifestPayload(manifest)
  let valid = false
  try {
    valid = verify(null, Buffer.from(payload, 'utf8'), publicKey, sigBuffer)
  } catch {
    valid = false
  }
  if (!valid) {
    return {
      ok: false,
      code: 'signature',
      message: '热更新清单 Ed25519 验签失败',
    }
  }

  return { ok: true, manifest }
}

/**
 * 解析 `hot-manifest.json` 请求地址。
 *
 * @param {{
 *   source?: 'github' | 'custom',
 *   mirrorUrl?: string,
 *   env?: Record<string, string | undefined>,
 *   allowInsecure?: boolean,
 * }} [options]
 * @returns {string | null}
 */
export function resolveHotManifestUrl({
  source = 'github',
  mirrorUrl = '',
  env = process.env,
  allowInsecure = false,
} = {}) {
  if (source === 'custom') {
    const base = normalizeMirrorUrl(mirrorUrl, { allowInsecure })
    return base ? `${base}/hot-manifest.json` : null
  }
  const devOverride =
    (env?.AIGC_STUDIO_UPDATE_DEV === '1' || allowInsecure) &&
    typeof env?.AIGC_STUDIO_HOT_MANIFEST_URL === 'string'
      ? env.AIGC_STUDIO_HOT_MANIFEST_URL.trim()
      : ''
  if (devOverride) {
    return normalizeMirrorUrl(devOverride, { allowInsecure: true })
  }
  return DEFAULT_HOT_MANIFEST_URL
}

/**
 * 根据更新源与 manifest.bundle 拼装热更压缩包下载地址（不信任清单里的任意绝对 URL）。
 *
 * @param {{
 *   source?: 'github' | 'custom',
 *   mirrorUrl?: string,
 *   bundle: { tag: string, fileName: string },
 *   allowInsecure?: boolean,
 * }} options
 * @returns {string | null}
 */
export function resolveHotBundleDownloadUrl({
  source = 'github',
  mirrorUrl = '',
  bundle,
  allowInsecure = false,
} = {}) {
  if (
    !bundle ||
    !HOT_TAG_PATTERN.test(String(bundle.tag ?? '')) ||
    !isSafeArtifactName(bundle.fileName)
  ) {
    return null
  }
  if (source === 'custom') {
    const base = normalizeMirrorUrl(mirrorUrl, { allowInsecure })
    return base ? `${base}/${encodeURIComponent(bundle.fileName)}` : null
  }
  return `${GITHUB_HOT_RELEASE_BASE}/${encodeURIComponent(bundle.tag)}/${encodeURIComponent(bundle.fileName)}`
}
