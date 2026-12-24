/**
 * 流式下载到文件（协议 v2 的二进制产物通道）。
 *
 * 为什么不用 `httpText`：它把响应整体读进内存再解码，`maxBytes` 会在超大图/视频上
 * 直接截断；而 base64 JSON 还会再放大 33%。这里把响应体按块写盘，边下边算 sha256，
 * 并支持单段 Range 续传——隧道抖动时从断点继续，不必重下整张。
 *
 * 通道策略与 `server/net.js` 一致：先 fetch（Node 20 原生流式），失败再降级本机 curl。
 * curl 兜底用 `-C -` 续传、`-K` 0600 临时配置文件传敏感请求头（不进 argv），下载完成后
 * 统一读文件算 sha256，调用方拿到的返回形状与 fetch 通道一致。
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { createLogger } from './log.js'

const log = createLogger({ scope: 'net-stream' })

const DEFAULT_TIMEOUT_MS = 60000
const DEFAULT_STALL_TIMEOUT_MS = 20000
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024
const DEFAULT_PART_SIZE = 16 * 1024 * 1024
const DEFAULT_MIN_PARALLEL_BYTES = 16 * 1024 * 1024
const DEFAULT_PART_RETRIES = 8
const DEFAULT_SLOW_THRESHOLD_BPS = 256 * 1024
const DEFAULT_SLOW_WINDOW_MS = 15000

function errorType(error) {
  return String(error?.name ?? error?.code ?? (error instanceof Error ? 'Error' : typeof error))
}

function combineSignals(timeoutMs, ...signals) {
  const active = [AbortSignal.timeout(timeoutMs), ...signals.filter(Boolean)]
  return active.length === 1 ? active[0] : AbortSignal.any(active)
}

function createStallController(stallTimeoutMs, parentSignal) {
  const controller = new AbortController()
  let timer = null
  const clear = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
  const bump = () => {
    clear()
    if (!(stallTimeoutMs > 0)) return
    timer = setTimeout(() => {
      const err = new Error('下载停滞超时')
      err.streamReason = 'download_stalled'
      controller.abort(err)
    }, stallTimeoutMs)
    timer.unref?.()
  }
  const onParentAbort = () => {
    clear()
    controller.abort(parentSignal.reason)
  }
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason)
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }
  const dispose = () => {
    clear()
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
  }
  return { signal: controller.signal, abort: (reason) => controller.abort(reason), bump, dispose }
}

function resolveHeaders(baseHeaders, url, headerResolver) {
  const merged = { ...(baseHeaders ?? {}) }
  if (typeof headerResolver === 'function') {
    Object.assign(merged, headerResolver(String(url)) ?? {})
  }
  return merged
}

/** 转义 curl `-K` 配置值：去换行防注入，转义反斜杠与双引号。 */
function escapeCurlConfigValue(value) {
  return String(value ?? '')
    .replace(/[\r\n]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
}

function buildCurlHeaderConfig(headers) {
  const lines = []
  for (const [name, value] of Object.entries(headers ?? {})) {
    const cleanName = String(name ?? '').replace(/[\r\n:]/g, '').trim()
    if (!cleanName || value === undefined || value === null) continue
    lines.push(`header = "${escapeCurlConfigValue(`${cleanName}: ${value}`)}"`)
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

async function fileSizeOf(path) {
  try {
    const info = await stat(path)
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
}

/** 把已有前缀喂进 hash，供续传时计算整文件 sha256。 */
async function hashExisting(path, hash) {
  const stream = createReadStream(path)
  for await (const chunk of stream) hash.update(chunk)
}

/** 追加/覆盖写入响应体，同时更新 hash 与进度回调。 */
async function writeBody(body, { destPath, append, hash, maxBytes, baseBytes = 0, totalBytes = 0, onProgress, onChunk }) {
  await mkdir(dirname(destPath), { recursive: true })
  let written = 0
  await pipeline(body, async function* (chunks) {
    for await (const chunk of chunks) {
      written += chunk.length
      if (baseBytes + written > maxBytes) {
        throw Object.assign(new Error(`产物超过体积上限（${Math.round(maxBytes / 1024 / 1024)}MB）`), {
          code: 'artifact_failed',
          retryable: false,
        })
      }
      onChunk?.(chunk.length, baseBytes + written)
      hash.update(chunk)
      yield chunk
      onProgress?.(baseBytes + written, totalBytes)
    }
  }, createWriteStream(destPath, { flags: append ? 'a' : 'w' }))
  return written
}

async function viaFetch(url, {
  headers,
  baseHeaders = null,
  headerResolver = null,
  rejectHtml = false,
  destPath,
  timeoutMs,
  stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  signal,
  maxBytes,
  onProgress,
  onChunk,
}) {
  const stall = createStallController(stallTimeoutMs, signal)
  stall.bump()
  try {
    let currentUrl = String(url)
    let res
    for (let hop = 0; hop <= 10; hop += 1) {
      const hopHeaders =
        typeof headerResolver === 'function'
          ? resolveHeaders(baseHeaders ?? headers, currentUrl, headerResolver)
          : headers
      if (headers?.range && !hopHeaders.range) hopHeaders.range = headers.range
      res = await fetch(currentUrl, {
        method: 'GET',
        headers: hopHeaders,
        ...(typeof headerResolver === 'function' ? { redirect: 'manual' } : {}),
        signal: combineSignals(timeoutMs, stall.signal),
      })
      if (
        typeof headerResolver === 'function' &&
        res.status >= 300 &&
        res.status < 400 &&
        hop < 10
      ) {
        const location = res.headers.get('location')
        if (location) {
          await res.body?.cancel?.().catch(() => {})
          currentUrl = new URL(location, currentUrl).toString()
          continue
        }
      }
      break
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      let remoteCode = ''
      try {
        const parsed = text ? JSON.parse(text) : null
        if (typeof parsed?.error?.code === 'string' && parsed.error.code) remoteCode = parsed.error.code
      } catch {}
      const error = new Error(`artifact ${res.status}${text ? `：${text.slice(0, 200)}` : ''}`)
      error.status = res.status
      const retryAfter = res.headers.get('retry-after')
      if (retryAfter) error.retryAfter = retryAfter
      if (remoteCode) error.code = remoteCode
      throw error
    }
    const contentType = String(res.headers.get('content-type') || '').toLowerCase()
    if (rejectHtml && contentType.includes('text/html')) {
      await res.body?.cancel?.().catch(() => {})
      throw Object.assign(new Error('下载返回了 HTML 页面而非模型权重'), {
        status: 403,
        htmlPage: true,
        retryable: false,
      })
    }
    stall.bump()
    const hash = createHash('sha256')
    let prefix = 0
    if (res.status === 206) {
      // 只有调用方明确要求续传、且服务端真的回 206 时才保留已有前缀；
      // 服务端忽略 Range 回 200 时从头写，避免把整文件追加成两倍大。
      prefix = await fileSizeOf(destPath)
      if (prefix > 0) await hashExisting(destPath, hash)
    }
    const contentLength = Number(res.headers.get('content-length'))
    const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? prefix + contentLength : 0
    const body = res.body ? Readable.fromWeb(res.body) : Readable.from([])
    const written = await writeBody(body, {
      destPath,
      append: prefix > 0,
      hash,
      maxBytes,
      baseBytes: prefix,
      totalBytes,
      onProgress,
      onChunk: (chunkLen, total) => {
        stall.bump()
        onChunk?.(chunkLen, total, stall)
      },
    })
    return {
      status: res.status,
      bytes: prefix + written,
      sha256: hash.digest('hex'),
      etag: res.headers.get('etag') ?? null,
      via: 'fetch',
    }
  } finally {
    stall.dispose()
  }
}

export function buildCurlInvocation({
  url,
  destPath,
  timeoutMs,
  platform = process.platform,
  headerConfigPath = '',
}) {
  const argv = [
    '-sS',
    '-L',
    '--fail',
    '--retry',
    '3',
    '--retry-delay',
    '2',
    '--speed-time',
    '20',
    '--speed-limit',
    '1024',
    '--max-time',
    String(Math.ceil(timeoutMs / 1000)),
    '-o',
    destPath,
    // 断点续传：已有文件时 curl 自动从当前长度继续；服务端不支持 Range 时 curl 会重下。
    '-C',
    '-',
  ]
  if (platform === 'win32') argv.push('--ssl-no-revoke')
  if (headerConfigPath) argv.push('-K', headerConfigPath)
  argv.push(String(url))
  return {
    command: platform === 'win32' ? 'curl.exe' : 'curl',
    argv,
  }
}

async function viaCurl(ctx, url, { headers, destPath, timeoutMs, signal, maxBytes, onProgress }) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
  }
  const headerConfig = buildCurlHeaderConfig(headers)
  let tempDir = null
  let headerConfigPath = ''
  if (headerConfig) {
    tempDir = await mkdtemp(join(tmpdir(), 'aigc-curl-'))
    headerConfigPath = join(tempDir, 'headers.cfg')
    await writeFile(headerConfigPath, headerConfig, { encoding: 'utf8', mode: 0o600 })
  }
  const { command, argv } = buildCurlInvocation({ url, destPath, timeoutMs, headerConfigPath })

  let child = null
  let abort = null
  try {
    await mkdir(dirname(destPath), { recursive: true })
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
    }
    child = spawn(command, argv, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
      if (stderr.length > 4000) stderr = stderr.slice(-4000)
    })
    abort = () => child.kill()
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('close', resolve)
    })
    if (code !== 0) {
      const error = new Error(`curl 下载失败（exit ${code}）：${stderr.trim().slice(-300)}`)
      error.code = 'artifact_failed'
      const httpStatus = stderr.match(/returned error:\s*(\d{3})/)?.[1]
      if (httpStatus) error.status = Number(httpStatus)
      throw error
    }
    const bytes = await fileSizeOf(destPath)
    if (bytes > maxBytes) {
      await rm(destPath, { force: true })
      throw Object.assign(new Error(`产物超过体积上限（${Math.round(maxBytes / 1024 / 1024)}MB）`), {
        code: 'artifact_failed',
        retryable: false,
      })
    }
    onProgress?.(bytes)
    const hash = createHash('sha256')
    await hashExisting(destPath, hash)
    return { status: 200, bytes, sha256: hash.digest('hex'), etag: null, via: 'curl' }
  } finally {
    if (child && abort) signal?.removeEventListener('abort', abort)
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

function parseContentRangeTotal(header) {
  const match = String(header ?? '').match(/bytes\s+\d+-\d+\/(\d+)/i)
  if (!match) return 0
  const total = Number(match[1])
  return Number.isFinite(total) && total > 0 ? total : 0
}

function isRetryableSwitchError(error) {
  if (!error) return false
  if (error.streamReason === 'download_stalled' || error.streamReason === 'download_slow') return true
  const status = error.status
  if (typeof status === 'number') {
    return status === 408 || status === 429 || status >= 500
  }
  return error.code !== 'artifact_failed' && error.streamReason !== 'range_unsupported'
}

async function probeRangeSupport(urls, { headers, headerResolver, signal, timeoutMs }) {
  for (let i = 0; i < urls.length; i += 1) {
    const targetUrl = urls[i]
    const reqHeaders = resolveHeaders(headers, targetUrl, headerResolver)
    delete reqHeaders.range
    reqHeaders.range = 'bytes=0-0'
    try {
      const res = await fetch(targetUrl, {
        method: 'GET',
        headers: reqHeaders,
        signal: combineSignals(Math.min(timeoutMs, 15000), signal),
      })
      await res.body?.cancel?.().catch(() => {})
      if (res.status === 206) {
        const totalBytes = parseContentRangeTotal(res.headers.get('content-range'))
        if (totalBytes > 0) return { supported: true, totalBytes, urlIndex: i }
      }
      if (res.ok) return { supported: false, urlIndex: i }
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        if (i === urls.length - 1) return { supported: false, urlIndex: i }
      }
    } catch (error) {
      if (signal?.aborted) throw error
    }
  }
  return { supported: false, urlIndex: 0 }
}

async function readPartsMeta(metaPath, totalBytes, partSize) {
  try {
    const raw = JSON.parse(await readFile(metaPath, 'utf8'))
    if (raw?.totalBytes === totalBytes && raw?.partSize === partSize && Array.isArray(raw.done)) {
      return new Set(raw.done.filter((idx) => Number.isInteger(idx) && idx >= 0))
    }
  } catch {}
  return null
}

function createSpeedMonitor({
  thresholdBps,
  windowMs,
  canSwitch,
  onSlow,
  getBytes,
}) {
  if (!(thresholdBps > 0 && windowMs > 0)) return { stop() {}, reset() {} }
  let samples = [{ at: Date.now(), bytes: getBytes() }]
  const timer = setInterval(() => {
    if (!canSwitch()) return
    const now = Date.now()
    const current = getBytes()
    samples.push({ at: now, bytes: current })
    const cutoff = now - windowMs
    while (samples.length > 2 && samples[1].at <= cutoff) {
      samples.shift()
    }
    const oldest = samples[0]
    const elapsed = now - oldest.at
    if (elapsed < windowMs * 0.9) return
    const bps = ((current - oldest.bytes) * 1000) / elapsed
    if (bps < thresholdBps) {
      samples = [{ at: now, bytes: current }]
      onSlow(bps)
    }
  }, 1000)
  timer.unref?.()
  return {
    reset() {
      samples = [{ at: Date.now(), bytes: getBytes() }]
    },
    stop() {
      clearInterval(timer)
    },
  }
}

async function parallelFetch(urls, startUrlIndex, totalBytes, {
  headers,
  headerResolver,
  destPath,
  concurrency,
  partSize,
  timeoutMs,
  stallTimeoutMs,
  slowThresholdBps,
  slowWindowMs,
  partRetries,
  signal,
  maxBytes,
  onProgress,
  onSourceSwitch,
  onSlow,
}) {
  if (totalBytes > maxBytes) {
    throw Object.assign(new Error(`产物超过体积上限（${Math.round(maxBytes / 1024 / 1024)}MB）`), {
      code: 'artifact_failed',
      retryable: false,
    })
  }
  await mkdir(dirname(destPath), { recursive: true })
  const metaPath = `${destPath}.parts.json`
  const parts = []
  for (let start = 0, index = 0; start < totalBytes; start += partSize, index += 1) {
    const end = Math.min(totalBytes - 1, start + partSize - 1)
    parts.push({ index, start, end, size: end - start + 1 })
  }

  const existingBytes = await fileSizeOf(destPath)
  let doneSet = existingBytes > 0 ? await readPartsMeta(metaPath, totalBytes, partSize) : null
  if (!doneSet && existingBytes > 0 && existingBytes <= totalBytes) {
    // 兼容旧版单流续传留下的 .part 前缀：已写满的完整分片直接复用
    const fullParts = Math.floor(existingBytes / partSize)
    doneSet = new Set()
    for (let i = 0; i < fullParts && i < parts.length; i += 1) doneSet.add(i)
  }
  if (!doneSet) doneSet = new Set()

  let completedBytes = 0
  const pending = []
  for (const part of parts) {
    if (doneSet.has(part.index)) completedBytes += part.size
    else pending.push(part)
  }

  const inFlightBytes = new Map()
  let lastReported = completedBytes
  const report = () => {
    let activeBytes = 0
    for (const v of inFlightBytes.values()) activeBytes += v
    const total = Math.min(totalBytes, completedBytes + activeBytes)
    if (total > lastReported) {
      lastReported = total
      onProgress?.(total, totalBytes)
    }
  }
  onProgress?.(completedBytes, totalBytes)

  const fh = await open(destPath, existingBytes > 0 ? 'r+' : 'w+')
  let metaChain = Promise.resolve()
  const persistMeta = () => {
    const payload = JSON.stringify({ totalBytes, partSize, done: [...doneSet] })
    metaChain = metaChain.then(() => writeFile(metaPath, payload, 'utf8')).catch(() => {})
    return metaChain
  }

  let urlIndex = startUrlIndex
  const activeControllers = new Set()
  const switchSource = (reason) => {
    if (urlIndex + 1 >= urls.length) return false
    const from = urls[urlIndex]
    urlIndex += 1
    const to = urls[urlIndex]
    log.info(`切换下载源 (${reason})：${from} -> ${to}`)
    onSourceSwitch?.({ from, to, reason })
    for (const ctrl of activeControllers) {
      const err = new Error('切换镜像源重试')
      err.streamReason = 'download_slow'
      ctrl.abort(err)
    }
    return true
  }

  let slowNotified = false
  const monitor = createSpeedMonitor({
    thresholdBps: slowThresholdBps,
    windowMs: slowWindowMs,
    canSwitch: () => urlIndex + 1 < urls.length || (typeof onSlow === 'function' && !slowNotified),
    getBytes: () => lastReported,
    onSlow: (bps) => {
      if (urlIndex + 1 < urls.length) {
        log.warn(`下载速度过低（${Math.round(bps / 1024)} KB/s），自动切换加速源`)
        switchSource('slow_speed')
        return
      }
      if (!slowNotified) {
        slowNotified = true
        log.warn(`备用下载源速度仍过低（${Math.round(bps / 1024)} KB/s），继续等待或建议检查代理/网络`)
        onSlow?.({ url: urls[urlIndex], bps: Math.round(bps) })
      }
    },
  })

  const queue = pending.map((part) => ({ part, attempts: 0 }))
  let fatalError = null

  const runPart = async (part, assignedUrlIndex) => {
    const targetUrl = urls[assignedUrlIndex]
    const reqHeaders = resolveHeaders(headers, targetUrl, headerResolver)
    reqHeaders.range = `bytes=${part.start}-${part.end}`
    const partAbort = new AbortController()
    activeControllers.add(partAbort)
    const stall = createStallController(stallTimeoutMs, combineSignals(timeoutMs, signal, partAbort.signal))
    stall.bump()
    inFlightBytes.set(part.index, 0)
    try {
      const res = await fetch(targetUrl, {
        method: 'GET',
        headers: reqHeaders,
        signal: stall.signal,
      })
      if (res.status !== 206) {
        await res.body?.cancel?.().catch(() => {})
        if (res.ok) {
          throw Object.assign(new Error('服务端不支持分片 Range'), { streamReason: 'range_unsupported' })
        }
        const err = new Error(`artifact ${res.status}`)
        err.status = res.status
        throw err
      }
      stall.bump()
      const body = res.body ? Readable.fromWeb(res.body) : Readable.from([])
      let partWritten = 0
      for await (const chunk of body) {
        const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (partWritten + piece.length > part.size) {
          throw Object.assign(new Error('分片响应超出预期大小'), { code: 'artifact_failed' })
        }
        await fh.write(piece, 0, piece.length, part.start + partWritten)
        partWritten += piece.length
        stall.bump()
        inFlightBytes.set(part.index, partWritten)
        report()
      }
      if (partWritten !== part.size) {
        throw Object.assign(new Error(`分片不完整：${partWritten}/${part.size}`), { streamReason: 'download_stalled' })
      }
      inFlightBytes.delete(part.index)
      completedBytes += part.size
      doneSet.add(part.index)
      report()
      await persistMeta()
    } finally {
      inFlightBytes.delete(part.index)
      activeControllers.delete(partAbort)
      stall.dispose()
    }
  }

  try {
    const workerCount = Math.max(1, Math.min(concurrency, queue.length || 1))
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (!fatalError) {
        if (signal?.aborted) throw signal.reason
        const item = queue.shift()
        if (!item) return
        const usedIndex = urlIndex
        try {
          await runPart(item.part, usedIndex)
        } catch (error) {
          if (signal?.aborted) throw error
          if (error?.streamReason === 'range_unsupported' || error?.code === 'artifact_failed') {
            fatalError = error
            throw error
          }
          const switched = error?.streamReason === 'download_slow' || (usedIndex === urlIndex && isRetryableSwitchError(error) && switchSource(error?.streamReason || error?.code || 'error'))
          if (!switched && item.attempts >= partRetries) {
            fatalError = error
            throw error
          }
          item.attempts += switched ? 0 : 1
          queue.unshift(item)
          if (!switched) await new Promise((r) => setTimeout(r, Math.min(2000, 300 * item.attempts)))
        }
      }
    }))
    await metaChain
    await fh.sync().catch(() => {})
  } finally {
    monitor.stop()
    await fh.close().catch(() => {})
  }

  await rm(metaPath, { force: true }).catch(() => {})
  const hash = createHash('sha256')
  await hashExisting(destPath, hash)
  return {
    status: 206,
    bytes: totalBytes,
    sha256: hash.digest('hex'),
    etag: null,
    via: 'fetch-parallel',
  }
}

/**
 * 下载 URL 到 `destPath`。
 *
 * 续传语义：调用方传 `resume: true` 时，若目标文件已存在则发 `Range: bytes=<size>-`；
 * 服务端回 206 才追加，回 200 视为不支持续传并从头覆盖。
 *
 * @param {object|null} ctx 宿主上下文（当前只用于日志；保留与 net.js 一致的签名）
 * @param {string|URL} url
 * @param {object} options
 * @param {string} options.destPath 目标文件（目录自动创建）
 * @param {object} [options.headers]
 * @param {(url:string)=>object} [options.headerResolver]
 * @param {string[]} [options.fallbackUrls]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.stallTimeoutMs]
 * @param {number} [options.slowThresholdBps]
 * @param {number} [options.slowWindowMs]
 * @param {number} [options.concurrency]
 * @param {number} [options.partSize]
 * @param {number} [options.minParallelBytes]
 * @param {number} [options.partRetries]
 * @param {AbortSignal} [options.signal]
 * @param {boolean} [options.resume]
 * @param {number} [options.maxBytes]
 * @param {(bytes:number)=>void} [options.onProgress]
 * @param {(info:{from:string,to:string,reason:string})=>void} [options.onSourceSwitch]
 * @returns {Promise<{status:number,bytes:number,sha256:string,etag:string|null,via:string}>}
 */
export async function httpStream(ctx, url, options = {}) {
  const destPath = String(options.destPath ?? '')
  if (!destPath) throw new Error('httpStream 缺少 destPath')
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS
  const stallTimeoutMs = options.stallTimeoutMs !== undefined
    ? Number(options.stallTimeoutMs)
    : DEFAULT_STALL_TIMEOUT_MS
  const maxBytes = Number(options.maxBytes) || DEFAULT_MAX_BYTES
  const concurrency = Math.max(1, Number(options.concurrency) || 1)
  const partSize = Number(options.partSize) || DEFAULT_PART_SIZE
  const minParallelBytes = Number(options.minParallelBytes) || DEFAULT_MIN_PARALLEL_BYTES
  const partRetries = options.partRetries !== undefined ? Number(options.partRetries) : DEFAULT_PART_RETRIES
  const slowThresholdBps = options.slowThresholdBps !== undefined
    ? Number(options.slowThresholdBps)
    : DEFAULT_SLOW_THRESHOLD_BPS
  const slowWindowMs = options.slowWindowMs !== undefined
    ? Number(options.slowWindowMs)
    : DEFAULT_SLOW_WINDOW_MS

  const urls = [...new Set([String(url), ...(options.fallbackUrls ?? []).map(String)].filter(Boolean))]
  const baseHeaders = { ...(options.headers ?? {}) }

  if (concurrency > 1 && maxBytes >= minParallelBytes) {
    let probe = { supported: false, totalBytes: 0, urlIndex: 0 }
    try {
      probe = await probeRangeSupport(urls, {
        headers: baseHeaders,
        headerResolver: options.headerResolver,
        signal: options.signal,
        timeoutMs,
      })
    } catch (probeError) {
      if (options.signal?.aborted) throw probeError
      log.warn('分片探测失败，回退单流', `${errorType(probeError)}：${String(probeError?.message ?? probeError).slice(0, 200)}`)
    }
    if (probe.supported && probe.totalBytes >= minParallelBytes) {
      try {
        return await parallelFetch(urls, probe.urlIndex, probe.totalBytes, {
          headers: baseHeaders,
          headerResolver: options.headerResolver,
          destPath,
          concurrency,
          partSize,
          timeoutMs,
          stallTimeoutMs,
          slowThresholdBps,
          slowWindowMs,
          partRetries,
          signal: options.signal,
          maxBytes,
          onProgress: options.onProgress,
          onSourceSwitch: options.onSourceSwitch,
          onSlow: options.onSlow,
        })
      } catch (parallelError) {
        // 一旦已进入分片写盘，绝不回退到单流覆写/追加，保留 .part 与 .parts.json 供重试续传
        if (parallelError?.streamReason !== 'range_unsupported') throw parallelError
        log.warn('服务端拒绝分片 Range，回退单流', String(parallelError?.message ?? parallelError))
      }
    }
  }

  let fetchError = null
  for (let i = 0; i < urls.length; i += 1) {
    const activeUrl = urls[i]
    const reqHeaders = resolveHeaders(baseHeaders, activeUrl, options.headerResolver)
    const existing = options.resume ? await fileSizeOf(destPath) : 0
    if (existing > 0) reqHeaders.range = `bytes=${existing}-`

    let currentBytes = existing
    let slowCtrl = null
    let slowNotified = false
    const hasFallback = urls.length > i + 1
    const monitor = hasFallback || typeof options.onSlow === 'function'
      ? createSpeedMonitor({
          thresholdBps: slowThresholdBps,
          windowMs: slowWindowMs,
          canSwitch: () => Boolean(slowCtrl) && (hasFallback || !slowNotified),
          getBytes: () => currentBytes,
          onSlow: (bps) => {
            if (hasFallback) {
              const err = new Error('下载速度过低，切换加速源')
              err.streamReason = 'download_slow'
              slowCtrl?.abort(err)
              return
            }
            if (!slowNotified) {
              slowNotified = true
              options.onSlow?.({ url: activeUrl, bps: Math.round(bps) })
            }
          },
        })
      : null

    try {
      return await viaFetch(activeUrl, {
        headers: reqHeaders,
        baseHeaders,
        headerResolver: options.headerResolver,
        rejectHtml: options.rejectHtml === true,
        destPath,
        timeoutMs,
        stallTimeoutMs,
        signal: options.signal,
        maxBytes,
        onProgress: options.onProgress,
        onChunk: (_len, total, stall) => {
          currentBytes = total
          slowCtrl = stall
        },
      })
    } catch (initialError) {
      fetchError = initialError
      if (options.signal?.aborted) throw fetchError
      // 416：本地文件已不小于远端资源（上次其实已下完），删掉重下一次，避免永久卡在坏前缀。
      if (fetchError?.status === 416 && existing > 0) {
        await rm(destPath, { force: true }).catch(() => {})
        const retryHeaders = { ...reqHeaders }
        delete retryHeaders.range
        try {
          return await viaFetch(activeUrl, {
            headers: retryHeaders,
            baseHeaders,
            headerResolver: options.headerResolver,
            rejectHtml: options.rejectHtml === true,
            destPath,
            timeoutMs,
            stallTimeoutMs,
            signal: options.signal,
            maxBytes,
            onProgress: options.onProgress,
          })
        } catch (retryError) {
          if (options.signal?.aborted) throw retryError
          fetchError = retryError
        }
      }
      if (i + 1 < urls.length && isRetryableSwitchError(fetchError)) {
        log.info(`切换下载源 (${fetchError?.streamReason || fetchError?.code || fetchError?.status || 'error'})：${activeUrl} -> ${urls[i + 1]}`)
        options.onSourceSwitch?.({ from: activeUrl, to: urls[i + 1], reason: fetchError?.streamReason || fetchError?.code || 'error' })
        continue
      }
      break
    } finally {
      monitor?.stop()
    }
  }

  // 确定性不可重试错误（如体积超限、校验失败）与 4xx HTTP 语义错误不降级：换通道只会得到同一个结果。
  if (fetchError?.retryable === false) throw fetchError
  if (fetchError?.status && fetchError.status !== 408 && fetchError.status !== 429 && fetchError.status < 500) throw fetchError
  if (typeof options.beforeCurlFallback === 'function') {
    await options.beforeCurlFallback(destPath).catch(() => {})
  }
  let lastCurlError = fetchError
  for (let i = 0; i < urls.length; i += 1) {
    const fallbackTarget = urls[i]
    log.warn('fetch 下载失败，降级 curl', `${errorType(lastCurlError)}：${String(lastCurlError?.message ?? lastCurlError).slice(0, 200)}`)
    try {
      return await viaCurl(ctx, fallbackTarget, {
        headers: resolveHeaders(baseHeaders, fallbackTarget, options.headerResolver),
        destPath,
        timeoutMs,
        signal: options.signal,
        maxBytes,
        onProgress: options.onProgress,
      })
    } catch (curlError) {
      if (options.signal?.aborted || curlError?.code === 'artifact_failed' && !/curl 下载失败/.test(curlError?.message ?? '')) {
        throw curlError
      }
      lastCurlError = curlError
    }
  }
  throw lastCurlError
}
