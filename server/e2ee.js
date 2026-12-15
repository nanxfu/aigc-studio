/**
 * 应用层端到端加密（E2EE v1）的 Host 侧实现：X25519 + HKDF-SHA256 + AES-256-GCM。
 *
 * 与 `worker/transport/e2ee.py` 是同一份线缆契约的两端。这里只用 `node:crypto`
 * 的 `createDiffieHellman`/`createHmac`/`createCipheriv`，零新增 npm 依赖——
 * Electron 打包体积与离线安装都不该为这一层付出代价。
 *
 * 前向保密：会话密钥来自双方临时 X25519 私钥，auth_token 只用来给公钥做 HMAC
 * 签名（防网关替换公钥），不参与密钥派生。网关拿到 token 与历史密文也解不开。
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'

import { httpText } from './net.js'

export const E2EE_PROTOCOL = 'v1'
export const HEADER_PROTOCOL = 'x-aigc-e2ee'
export const HEADER_KID = 'x-aigc-e2ee-kid'
export const HEADER_SALT = 'x-aigc-e2ee-salt'
export const HEADER_CHUNK = 'x-aigc-e2ee-chunk'
export const HEADER_PLAIN_BYTES = 'x-aigc-e2ee-plain-bytes'

export const CHUNK_PLAIN = 1024 * 1024
export const TAG_BYTES = 16
export const NONCE_BYTES = 12

// 32 字节 raw X25519 公钥的 DER 前缀（RFC 8410 SubjectPublicKeyInfo）。
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const WORKER_SIG_PREFIX = 'aigc-e2ee-v1:worker:'
const HOST_SIG_PREFIX = 'aigc-e2ee-v1:host:'

export class E2eeError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'E2eeError'
    this.code = code
    this.status = status
  }
}

function b64(raw) {
  return Buffer.from(raw).toString('base64')
}

function unb64(text, what, expected = null) {
  // Node 的 base64 解码对垃圾输入是静默截断而不是抛错，所以长度校验才是真正的
  // 合法性检查；这里不做 try/catch，避免写出一个永远不会触发的分支。
  const raw = Buffer.from(String(text ?? ''), 'base64')
  if (raw.length === 0) throw new E2eeError('e2ee_invalid', `${what} 为空`, 400)
  if (expected !== null && raw.length !== expected) {
    throw new E2eeError('e2ee_invalid', `${what} 长度应为 ${expected} 字节，实际 ${raw.length}`, 400)
  }
  return raw
}

function publicKeyFromRaw(raw) {
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

/** 生成临时 X25519 密钥对，返回 32 字节 raw 公私钥。 */
export function generateKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return {
    publicRaw: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32),
    privateKey,
  }
}

export function signWorkerPublicKey(authToken, publicRaw) {
  return createHmac('sha256', String(authToken)).update(WORKER_SIG_PREFIX, 'utf8').update(publicRaw).digest()
}

export function signHostPublicKey(authToken, publicRaw) {
  return createHmac('sha256', String(authToken)).update(HOST_SIG_PREFIX, 'utf8').update(publicRaw).digest()
}

export function verifyWorkerPublicKey(authToken, publicRaw, signature) {
  const expected = signWorkerPublicKey(authToken, publicRaw)
  const provided = Buffer.from(String(signature ?? ''), 'base64')
  if (provided.length !== expected.length) return false
  return timingSafeEqual(provided, expected)
}

/**
 * 从 DH 共享秘密派生上下行两把独立密钥。
 * 与 Python 侧逐字节一致：salt = SHA256(token)，info = "aigc-e2ee-v1:<label>:<kid>"。
 */
export function deriveKeys(shared, authToken, kid) {
  const salt = createHash('sha256').update(String(authToken)).digest()
  const expand = (label) =>
    Buffer.from(
      hkdfSync('sha256', shared, salt, Buffer.concat([Buffer.from(`aigc-e2ee-v1:${label}:`), Buffer.from(kid, 'ascii')]), 32),
    )
  return { c2s: expand('c2s'), s2c: expand('s2c') }
}

function jsonAad(method, route, kid, resource = '') {
  return Buffer.from(`${String(method).toUpperCase()}:${route}:${kid}${resource ? `:${resource}` : ''}`, 'utf8')
}

function chunkNonce(salt, index) {
  const counter = Buffer.alloc(NONCE_BYTES)
  let value = BigInt(index)
  for (let offset = NONCE_BYTES - 1; offset >= 0; offset -= 1) {
    counter[offset] = Number(value & 0xffn)
    value >>= 8n
  }
  const nonce = Buffer.alloc(NONCE_BYTES)
  for (let i = 0; i < NONCE_BYTES; i += 1) nonce[i] = salt[i] ^ counter[i]
  return nonce
}

function artifactAad(kid, jobId, index, chunkIndex, isLast) {
  return Buffer.from(
    `artifact:${kid}:${jobId}:${index}:${chunkIndex}${isLast ? ':final' : ''}`,
    'utf8',
  )
}

export function artifactSalt(s2cKey, jobId, index) {
  return createHmac('sha256', s2cKey).update(`artifact-salt:${jobId}:${index}`).digest().subarray(0, NONCE_BYTES)
}

export function ciphertextLength(plainLen, chunk = CHUNK_PLAIN) {
  if (plainLen <= 0) return 0
  const full = Math.floor(plainLen / chunk)
  const rem = plainLen % chunk
  return full * (chunk + TAG_BYTES) + (rem ? rem + TAG_BYTES : 0)
}

/**
 * Host 侧 E2EE 会话。
 *
 * 生命周期挂在一次远端会话上：`SessionManager` 换 token / endpoint 时丢弃旧对象，
 * 旧 kid 在 Worker 侧自然过期（45 分钟 TTL 或 8 会话淘汰）。
 */
export class E2eeSession {
  constructor({ kid, c2s, s2c, privateKey, workerPublicRaw }) {
    this.kid = kid
    this.c2s = c2s
    this.s2c = s2c
    this.privateKey = privateKey
    this.workerPublicRaw = workerPublicRaw
    this.createdAt = Date.now()
  }

  static async handshake({ endpoint, token, ctx = null, fetchImpl = globalThis.fetch, timeoutMs = 10000, headers = {} }) {
    if (typeof fetchImpl !== 'function') throw new E2eeError('e2ee_unavailable', '当前运行环境没有 fetch', 0)
    const health = await getJson(endpointUrl(endpoint, '/health'), { token, ctx, fetchImpl, timeoutMs, headers })
    const advert = health?.e2ee
    if (!advert || advert.version !== E2EE_PROTOCOL) return null
    const workerPublicRaw = unb64(advert.pub, 'worker.pub', 32)
    if (!verifyWorkerPublicKey(token, workerPublicRaw, advert.sig)) {
      // 公钥签名不对 = 网关替换 / token 不匹配。不能降级明文：那正好把攻击者
      // 想要的结果还给他。上层按「会话不可用」处理。
      throw new E2eeError('e2ee_sig_invalid', 'Worker 公钥签名校验失败，疑似中间人', 0)
    }
    const { publicRaw, privateKey } = generateKeyPair()
    const hostSig = signHostPublicKey(token, publicRaw)
    const reply = await postJson(endpointUrl(endpoint, '/e2ee/handshake'), {
      token,
      ctx,
      fetchImpl,
      timeoutMs,
      headers,
      body: { version: E2EE_PROTOCOL, pub: b64(publicRaw), sig: b64(hostSig) },
    })
    if (!reply?.ok || typeof reply.kid !== 'string' || !reply.kid) {
      throw new E2eeError('e2ee_handshake_failed', 'Worker 拒绝了 E2EE 握手', 0)
    }
    const shared = diffieHellman({ privateKey, publicKey: publicKeyFromRaw(workerPublicRaw) })
    const { c2s, s2c } = deriveKeys(shared, token, reply.kid)
    return new E2eeSession({ kid: reply.kid, c2s, s2c, privateKey, workerPublicRaw })
  }

  sealJson(method, route, payload, resource = '') {
    const iv = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.c2s, iv, { authTagLength: TAG_BYTES })
    cipher.setAAD(jsonAad(method, route, this.kid, resource))
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const ct = Buffer.concat([cipher.update(body), cipher.final()])
    return {
      e2ee: E2EE_PROTOCOL,
      kid: this.kid,
      iv: b64(iv),
      tag: b64(cipher.getAuthTag()),
      ct: b64(ct),
    }
  }

  openJson(envelope, method, route, resource = '') {
    if (!envelope || typeof envelope !== 'object') throw new E2eeError('e2ee_invalid', '加密信封不是对象')
    if (envelope.e2ee !== E2EE_PROTOCOL) throw new E2eeError('e2ee_invalid', '加密信封版本不匹配')
    if (String(envelope.kid ?? '') !== this.kid) {
      throw new E2eeError('e2ee_rehandshake', '响应使用了未知的会话 kid', 409)
    }
    const iv = unb64(envelope.iv, 'iv', NONCE_BYTES)
    const tag = unb64(envelope.tag, 'tag', TAG_BYTES)
    const ct = unb64(envelope.ct, 'ct')
    const decipher = createDecipheriv('aes-256-gcm', this.s2c, iv, { authTagLength: TAG_BYTES })
    decipher.setAAD(jsonAad(method, route, this.kid, resource))
    decipher.setAuthTag(tag)
    let raw
    try {
      raw = Buffer.concat([decipher.update(ct), decipher.final()])
    } catch {
      throw new E2eeError('e2ee_decrypt_failed', '响应体解密失败（密文被篡改或密钥不匹配）')
    }
    try {
      return JSON.parse(raw.toString('utf8'))
    } catch {
      throw new E2eeError('e2ee_invalid', '解密后的响应不是合法 JSON')
    }
  }

  artifactSalt(jobId, index) {
    return artifactSalt(this.s2c, jobId, index)
  }

  /**
   * 解密从 `cipherOffset` 开始的一段密文。
   *
   * `cipherOffset` **必须**落在块边界上：GCM 的 tag 覆盖整块明文，从块中间开始
   * 拿到的残缺块无法认证。调用方先用 `alignCipherOffset` 向下对齐再发 Range。
   */
  decryptArtifactChunks({ jobId, index, salt, plainLen, cipherOffset, data }) {
    const chunkCipher = CHUNK_PLAIN + TAG_BYTES
    if (cipherOffset % chunkCipher !== 0) {
      throw new E2eeError('e2ee_invalid', '产物分块起点未对齐到块边界')
    }
    const firstChunk = Math.floor(cipherOffset / chunkCipher)
    const chunks = []
    let cursor = 0
    let chunkIndex = firstChunk
    let plainOffset = firstChunk * CHUNK_PLAIN
    while (cursor < data.length) {
      if (plainOffset >= plainLen) break
      const plainChunkLen = Math.min(CHUNK_PLAIN, plainLen - plainOffset)
      const sealedLen = plainChunkLen + TAG_BYTES
      const take = Math.min(sealedLen, data.length - cursor)
      const piece = data.subarray(cursor, cursor + take)
      // 末块拿不满说明连接在传输中断了：先按「截断」报，不让它混进认证失败里——
      // 两者的处理方式不同（截断可以续传，认证失败必须整份重下）。
      if (take < sealedLen) throw new E2eeError('e2ee_truncated', '产物分块被截断')
      if (piece.length < TAG_BYTES) throw new E2eeError('e2ee_truncated', '产物分块被截断')
      const isLast = plainOffset + plainChunkLen >= plainLen
      const decipher = createDecipheriv('aes-256-gcm', this.s2c, chunkNonce(salt, chunkIndex), {
        authTagLength: TAG_BYTES,
      })
      decipher.setAAD(artifactAad(this.kid, jobId, index, chunkIndex, isLast))
      decipher.setAuthTag(piece.subarray(-TAG_BYTES))
      let plain
      try {
        plain = Buffer.concat([decipher.update(piece.subarray(0, -TAG_BYTES)), decipher.final()])
      } catch {
        throw new E2eeError('e2ee_decrypt_failed', '产物分块认证失败')
      }
      chunks.push(plain)
      cursor += take
      chunkIndex += 1
      plainOffset += plainChunkLen
    }
    return { chunks, firstChunk }
  }
}

function endpointUrl(endpoint, pathname) {
  const url = new URL(String(endpoint))
  const prefix = url.pathname.replace(/\/+$/, '')
  const suffix = pathname.startsWith('/') ? pathname : `/${pathname}`
  url.pathname = `${prefix}${suffix}`
  url.search = ''
  url.hash = ''
  return url
}

async function requestJson(url, { method = 'GET', token, ctx = null, fetchImpl = globalThis.fetch, timeoutMs, headers = {}, body = null }) {
  const reqHeaders = { ...headers, authorization: `Bearer ${token}`, accept: 'application/json' }
  if (body !== null) reqHeaders['content-type'] = 'application/json'
  const encodedBody = body !== null ? JSON.stringify(body) : null

  if (fetchImpl === globalThis.fetch && ctx != null) {
    const result = await httpText(ctx, url, {
      method,
      headers: reqHeaders,
      body: encodedBody,
      timeoutMs,
    })
    return { ok: result.ok, status: result.status ?? 0, text: result.text ?? '' }
  }

  const response = await fetchImpl(url, {
    method,
    headers: reqHeaders,
    ...(encodedBody !== null ? { body: encodedBody } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text().catch(() => '')
  return { ok: response.ok, status: response.status, text }
}

async function getJson(url, { token, ctx = null, fetchImpl, timeoutMs, headers = {} }) {
  const result = await requestJson(url, { method: 'GET', token, ctx, fetchImpl, timeoutMs, headers })
  if (!result.ok) throw new E2eeError('e2ee_health_failed', `health ${result.status || 'request failed'}`, result.status)
  try {
    return result.text ? JSON.parse(result.text) : null
  } catch {
    throw new E2eeError('e2ee_health_failed', `health 返回非 JSON（HTTP ${result.status}）`, result.status)
  }
}

async function postJson(url, { token, ctx = null, fetchImpl, timeoutMs, headers = {}, body }) {
  const result = await requestJson(url, { method: 'POST', token, ctx, fetchImpl, timeoutMs, headers, body })
  let parsed = null
  try {
    parsed = result.text ? JSON.parse(result.text) : null
  } catch {
    throw new E2eeError('e2ee_invalid', `握手响应不是 JSON（HTTP ${result.status}）`, result.status)
  }
  if (!result.ok) {
    const code = typeof parsed?.error?.code === 'string' && parsed.error.code ? parsed.error.code : 'e2ee_handshake_failed'
    const message = parsed?.error?.message || `Worker 拒绝了 E2EE 握手（HTTP ${result.status}）`
    throw new E2eeError(code, message, result.status)
  }
  return parsed
}

/**
 * 密文环境下 `Range` 起点必须向下对齐到块首。
 * @returns {{offset:number, skip:number, firstChunk:number, firstPlain:number}}
 *   `offset` 是发请求用的密文偏移，`firstPlain` 是对应块首的明文偏移。
 */
export function alignCipherOffset(cipherOffset) {
  const chunkCipher = CHUNK_PLAIN + TAG_BYTES
  const firstChunk = Math.floor(cipherOffset / chunkCipher)
  return {
    offset: firstChunk * chunkCipher,
    skip: cipherOffset - firstChunk * chunkCipher,
    firstChunk,
    firstPlain: firstChunk * CHUNK_PLAIN,
  }
}
