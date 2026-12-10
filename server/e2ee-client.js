/**
 * Host 侧 E2EE 会话管理器：按 `(endpoint, token)` 懒握手并缓存会话。
 *
 * 为什么要有这一层而不是在 `remote.js` 里直接建会话：一次任务会打十几个请求
 * （提交、轮询、SSE、逐张下载），每次重新握手既慢又会让 Worker 的 8 会话表
 * 被同一个 Host 挤爆。这里保证「同一连接只握手一次」，并在 409 时重建。
 */

import { createHash } from 'node:crypto'
import { open, rm, stat } from 'node:fs/promises'

import {
  CHUNK_PLAIN,
  E2EE_PROTOCOL,
  E2eeSession,
  HEADER_KID,
  HEADER_PROTOCOL,
  TAG_BYTES,
  alignCipherOffset,
} from './e2ee.js'
import { createLogger } from './log.js'

const log = createLogger({ scope: 'e2ee' })
const CHUNK_CIPHER = CHUNK_PLAIN + TAG_BYTES

// 握手失败后的冷却期：Worker 公钥签名不对（配置错、网关篡改）时，每个请求都重试
// 握手既慢又像在打自己的服务。60 秒内的重复尝试直接用上一次的失败结论。
const HANDSHAKE_FAILURE_COOLDOWN_MS = 60_000

/**
 * 把遗留的密文截到块边界。
 *
 * 服务端对未对齐的 `Range` 起点会**向下对齐**再发（GCM 只能整块认证），如果不先截，
 * 已存在的半个块尾部会和补发的整块拼在一起，文件从那一刻起就永久损坏。
 *
 * @returns {Promise<number>} 截断后的密文长度
 */
export async function alignCipherFile(cipherPath) {
  const info = await stat(cipherPath).catch(() => null)
  if (!info || info.size === 0) return 0
  const { offset } = alignCipherOffset(info.size)
  if (offset === info.size) return info.size
  const handle = await open(cipherPath, 'r+').catch(() => null)
  if (!handle) return info.size
  try {
    await handle.truncate(offset)
  } finally {
    await handle.close().catch(() => {})
  }
  return offset
}

/**
 * @param {object} options
 * @param {() => ({endpoint?: string|null, token?: string|null})} options.getConnection
 * @param {number} [options.timeoutMs]
 */
export function createE2eeClient({ getConnection, timeoutMs = 10000 }) {
  let cacheKey = ''
  let session = null
  let unsupported = false
  let failedUntil = 0
  let pending = null

  function connection() {
    const value = getConnection?.() ?? {}
    return { endpoint: String(value.endpoint ?? '').replace(/\/+$/, ''), token: String(value.token ?? '') }
  }

  function keyOf({ endpoint, token }) {
    return `${endpoint}\u0000${token}`
  }

  async function handshake() {
    const { endpoint, token } = connection()
    if (!endpoint || !token) return null
    const key = keyOf({ endpoint, token })
    if (key === cacheKey && (session || unsupported)) return session
    if (key === cacheKey && Date.now() < failedUntil) return null
    let built = null
    try {
      built = await E2eeSession.handshake({ endpoint, token, timeoutMs })
    } catch (error) {
      cacheKey = key
      failedUntil = Date.now() + HANDSHAKE_FAILURE_COOLDOWN_MS
      log.debug(`e2ee 握手失败（${HANDSHAKE_FAILURE_COOLDOWN_MS / 1000}s 内不再重试）`, String(error?.message ?? error).slice(0, 160))
      throw error
    }
    cacheKey = key
    session = built
    unsupported = built === null
    failedUntil = 0
    if (built) log.debug(`e2ee_session ready kid=${built.kid}`)
    return built
  }

  return {
    /** 当前连接是否已启用 E2EE（懒握手；老 Worker 返回 false，保持明文协议）。 */
    async enabled() {
      try {
        return (await this.session()) !== null
      } catch {
        return false
      }
    },

    async session() {
      if (pending) return pending
      pending = handshake()
      try {
        return await pending
      } finally {
        pending = null
      }
    },

    /** 收到 409 e2ee_rehandshake 后丢弃旧会话，下一次请求会重新握手。 */
    invalidate() {
      session = null
      cacheKey = ''
      unsupported = false
      failedUntil = 0
    },

    headers() {
      if (!session) return {}
      return { [HEADER_PROTOCOL]: E2EE_PROTOCOL, [HEADER_KID]: session.kid }
    },

    /** 封一个 JSON 请求体；没有会话时返回 null（调用方走明文）。 */
    seal(route, payload, resource = '') {
      if (!session) return null
      return session.sealJson('POST', route, payload, resource)
    },

    open(route, envelope, resource = '') {
      if (!session) return envelope
      if (!envelope || envelope.e2ee !== E2EE_PROTOCOL) {
        throw new Error('响应未加密：Worker 与 Host 的 E2EE 状态不一致')
      }
      return session.openJson(envelope, 'GET', route, resource)
    },

    artifactSalt(jobId, index) {
      return session ? session.artifactSalt(jobId, index) : null
    },
  }
}

/**
 * 把已下载的密文文件解密成明文目标文件，并返回明文 SHA256。
 *
 * 只处理**完整块**：密文不足全文长度时按「未下载完」抛可重试错误；密文停在块
 * 中间时由 `alignCipherOffset` 把续传起点对齐回块首（见 `server/remote.js`）。
 *
 * @param {object} params
 * @param {E2eeSession} params.session
 * @param {string} params.jobId
 * @param {number} params.index
 * @param {string} params.cipherPath
 * @param {string} params.destPath
 * @param {number} params.plainLen
 */
export async function decryptArtifactFile({ session, jobId, index, cipherPath, destPath, plainLen }) {
  const info = await stat(cipherPath).catch(() => null)
  const available = info?.size ?? 0
  if (available === 0) {
    const error = new Error('产物密文为空')
    error.code = 'artifact_failed'
    throw error
  }
  const salt = session.artifactSalt(jobId, index)
  const expected = ciphertextLengthFor(plainLen)
  if (available > expected) {
    // 比声明的明文还长：说明服务端换了产物或响应被拼接，不能拿它继续。
    const error = new Error('产物密文长度超过声明值')
    error.code = 'artifact_failed'
    throw error
  }
  const hash = createHash('sha256')
  const reader = await open(cipherPath, 'r')
  const writer = await open(destPath, 'w')
  let written = 0
  try {
    let chunkIndex = 0
    let plainOffset = 0
    while (plainOffset < plainLen) {
      // 两个偏移不能混用：GCM 每块多 16 字节 tag，第 2 块起密文偏移比明文偏移
      // 恰好大 chunkIndex * 16。拿明文偏移去 seek 会读到上一块的 tag 和下一块的
      // 头几个字节，认证必然失败。
      const cipherOffset = chunkIndex * CHUNK_CIPHER
      const plainChunkLen = Math.min(CHUNK_PLAIN, plainLen - plainOffset)
      const sealedLen = plainChunkLen + TAG_BYTES
      if (cipherOffset + sealedLen > available) {
        const error = new Error(`产物尚未下载完整（${plainOffset}/${plainLen} 字节）`)
        error.code = 'artifact_failed'
        error.retryable = true
        throw error
      }
      const sealed = Buffer.allocUnsafe(sealedLen)
      const { bytesRead } = await reader.read(sealed, 0, sealedLen, cipherOffset)
      if (bytesRead !== sealedLen) {
        const error = new Error(`产物密文读取不完整（${bytesRead}/${sealedLen} 字节）`)
        error.code = 'artifact_failed'
        error.retryable = true
        throw error
      }
      const { chunks: [plain] } = session.decryptArtifactChunks({
        jobId,
        index,
        salt,
        plainLen,
        cipherOffset,
        data: sealed,
      })
      await writer.write(plain)
      hash.update(plain)
      written += plain.length
      plainOffset += plainChunkLen
      chunkIndex += 1
    }
  } catch (error) {
    await rm(destPath, { force: true }).catch(() => {})
    if (error?.code === 'artifact_failed' && error?.retryable === true) {
      // 密文可能停在块中间：把尾巴截掉，下一轮 Range 从这里接着下。
      // 不截掉的话服务端会从半个 tag 继续发，永远拼不出可认证的块。
      const { offset: aligned } = alignCipherOffset(available)
      const handle = await open(cipherPath, 'r+').catch(() => null)
      if (handle) {
        await handle.truncate(aligned).catch(() => {})
        await handle.close()
      }
    }
    throw error
  } finally {
    await reader.close().catch(() => {})
    await writer.close().catch(() => {})
  }
  return { sha256: hash.digest('hex'), bytes: written }
}

function ciphertextLengthFor(plainLen) {
  if (plainLen <= 0) return 0
  const full = Math.floor(plainLen / CHUNK_PLAIN)
  const rem = plainLen % CHUNK_PLAIN
  return full * CHUNK_CIPHER + (rem ? rem + TAG_BYTES : 0)
}
