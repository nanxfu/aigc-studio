/**
 * 桌面壳层日志（electron/ 进程专用）。
 *
 * 职责边界：只记录壳层视角的事件（服务子进程启停、窗口生命周期、托盘、崩溃重启），
 * 不接管本地服务的业务日志（服务自己写 <dataDir>/logs/）。
 *
 * 输出目标：
 *  - 终端：info/debug 走 stdout，warn/error 走 stderr（开发态与冒烟脚本据此观察关键行）；
 *  - 文件：<dataDir>/logs/electron.log，超过 5 MB 轮转为 electron.log.1（只保留一份历史）。
 *
 * 写入策略：高频调用只入内存缓冲，按时间/条数/字节阈值异步落盘；正常路径不做同步 I/O。
 * 退出时（exit / SIGINT / SIGTERM / SIGHUP）同步冲刷剩余缓冲，避免最后几行丢失。
 * 任何写入失败都静默忽略：日志不能影响应用主流程。
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { appendFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_LOG_BYTES = 5 * 1024 * 1024
const MAX_MESSAGE_CHARS = 4000
/** 定时冲刷：既限制进程崩溃时的丢失窗口，也避免每行一次异步 I/O。 */
const FLUSH_INTERVAL_MS = 1_000
/** 运行期阈值：缓冲到这个量级立即安排一次异步冲刷。 */
const FLUSH_THRESHOLD_BYTES = 64 * 1024
const FLUSH_THRESHOLD_LINES = 256
/** 单次异步写入上限：保证轮转判断能按 5 MB 边界切批，而不是一次跨过阈值。 */
const MAX_BATCH_BYTES = 1024 * 1024

let logFilePath = ''
/** 待写入文件的整行（含结尾换行）。 */
let buffer = []
let bufferedBytes = 0
/** 当前 electron.log 的字节数；init 时读取，之后随成功写入递增。 */
let currentFileBytes = 0
let flushTimer = null
let flushInFlight = null
let flushAgain = false
let exitHooksInstalled = false

/**
 * 初始化壳层日志文件路径（幂等）。
 *
 * @param {{ dataDir?: string }} [options]
 * @returns {string} 日志文件绝对路径；初始化失败时为空串。
 */
export function initShellLogger({ dataDir } = {}) {
  if (!dataDir || typeof dataDir !== 'string') return ''
  try {
    const dir = join(dataDir, 'logs')
    mkdirSync(dir, { recursive: true })
    const nextPath = join(dir, 'electron.log')
    if (logFilePath && logFilePath !== nextPath) flushShellLoggerSync()
    logFilePath = nextPath
    currentFileBytes = fileSizeSync(nextPath)
    rotateIfNeededSync(nextPath)
    // 轮转后当前文件已不存在；只有未轮转时才沿用上面的真实大小。
    if (existsSync(nextPath)) currentFileBytes = fileSizeSync(nextPath)
    else currentFileBytes = 0
    startFlushTimer()
    installExitHooks()
    return logFilePath
  } catch {
    logFilePath = ''
    return ''
  }
}

/** 当前日志文件路径（未初始化时为空串）。 */
export function shellLogPath() {
  return logFilePath
}

/**
 * 异步冲刷所有缓冲行。多次调用共享同一次落盘，保证行顺序且不会并发写同一文件。
 *
 * @returns {Promise<void>}
 */
export function flushShellLogger() {
  if (!logFilePath) return Promise.resolve()
  if (flushInFlight) {
    flushAgain = true
    return flushInFlight
  }
  flushInFlight = drainBuffer()
    .finally(() => {
      flushInFlight = null
      if (flushAgain) {
        flushAgain = false
        void flushShellLogger()
      }
    })
  return flushInFlight
}

/**
 * 同步冲刷剩余缓冲。只用于 exit / 信号处理，不在正常日志热路径调用。
 */
export function flushShellLoggerSync() {
  if (!logFilePath || buffer.length === 0) return
  const batch = buffer.join('')
  const bytes = Buffer.byteLength(batch)
  buffer = []
  bufferedBytes = 0
  try {
    rotateIfNeededSync(logFilePath, bytes)
    appendFileSync(logFilePath, batch, 'utf8')
    currentFileBytes += bytes
  } catch {
    // 日志落盘失败不影响应用退出。
  }
}

function fileSizeSync(file) {
  try {
    return existsSync(file) ? statSync(file).size : 0
  } catch {
    return 0
  }
}

async function fileSizeAsync(file) {
  try {
    const info = await stat(file)
    return info.size
  } catch {
    return 0
  }
}

function rotateIfNeededSync(file, pendingBytes = 0) {
  try {
    if (!existsSync(file)) return
    const size = statSync(file).size
    if (size === 0 || size + pendingBytes <= MAX_LOG_BYTES) return
    const history = `${file}.1`
    rmSync(history, { force: true })
    renameSync(file, history)
  } catch {
    // 轮转失败只影响历史留存，不影响继续写日志。
  }
}

async function rotateIfNeededAsync(file, pendingBytes) {
  if (currentFileBytes === 0) return
  if (currentFileBytes + pendingBytes <= MAX_LOG_BYTES) return
  const history = `${file}.1`
  try {
    await rm(history, { force: true })
    await rename(file, history)
    currentFileBytes = 0
  } catch {
    // 文件被外部删除/占用时继续尝试追加；下次以真实大小重新判断。
    currentFileBytes = await fileSizeAsync(file)
  }
}

async function drainBuffer() {
  while (buffer.length > 0) {
    let batch = ''
    let batchBytes = 0
    while (buffer.length > 0 && batchBytes < MAX_BATCH_BYTES) {
      const next = buffer[0]
      const nextBytes = Buffer.byteLength(next)
      if (batchBytes > 0 && batchBytes + nextBytes > MAX_BATCH_BYTES) break
      buffer.shift()
      batch += next
      batchBytes += nextBytes
    }
    bufferedBytes = Math.max(0, bufferedBytes - batchBytes)
    try {
      await rotateIfNeededAsync(logFilePath, batchBytes)
      await appendFile(logFilePath, batch, 'utf8')
      currentFileBytes += batchBytes
    } catch {
      // 单批失败直接丢弃，避免磁盘故障时缓冲无限增长。
    }
  }
}

function startFlushTimer() {
  if (flushTimer) return
  flushTimer = setInterval(() => {
    void flushShellLogger()
  }, FLUSH_INTERVAL_MS)
  flushTimer.unref?.()
}

function installExitHooks() {
  if (exitHooksInstalled) return
  exitHooksInstalled = true
  process.once('exit', () => flushShellLoggerSync())

  const signalNumbers = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }
  const signals = process.platform === 'win32' ? ['SIGINT'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const signal of signals) {
    const handler = () => {
      flushShellLoggerSync()
      // 若有其他业务监听器负责优雅关机（如 15 秒会话停机预算），只刷盘不抢杀进程。
      if (process.listenerCount(signal) > 1) return
      process.removeListener(signal, handler)
      try {
        process.kill(process.pid, signal)
      } catch {
        process.exit(128 + (signalNumbers[signal] ?? 1))
      }
    }
    process.on(signal, handler)
  }
}

function format(level, scope, message, error) {
  let text = String(message ?? '')
  if (error instanceof Error) text += ` | ${error.stack || error.message}`
  else if (error !== undefined) text += ` | ${String(error)}`
  if (text.length > MAX_MESSAGE_CHARS) text = `${text.slice(0, MAX_MESSAGE_CHARS)}…(截断)`
  return `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${text}`
}

function enqueueFileLine(line) {
  if (!logFilePath) return
  const text = `${line}\n`
  buffer.push(text)
  bufferedBytes += Buffer.byteLength(text)
  if (bufferedBytes >= FLUSH_THRESHOLD_BYTES || buffer.length >= FLUSH_THRESHOLD_LINES) {
    // setImmediate 让突发日志合并成一次写入，同时不阻塞当前调用栈。
    setImmediate(() => {
      void flushShellLogger()
    })
  }
}

function sink(level, line) {
  // 终端输出：打包后的 GUI 进程可能没有可用 stdout/stderr，写入失败直接忽略。
  try {
    if (level === 'error' || level === 'warn') process.stderr.write(`${line}\n`)
    else process.stdout.write(`${line}\n`)
  } catch {
    // ignore
  }
  enqueueFileLine(line)
}

/**
 * 创建一个带作用域名的日志器。
 *
 * @param {string} [scope]
 * @returns {{ debug: Function, info: Function, warn: Function, error: Function, filePath: Function }}
 */
export function createLogger(scope = 'app') {
  return {
    debug(message, error) {
      sink('debug', format('debug', scope, message, error))
    },
    info(message, error) {
      sink('info', format('info', scope, message, error))
    },
    warn(message, error) {
      sink('warn', format('warn', scope, message, error))
    },
    error(message, error) {
      sink('error', format('error', scope, message, error))
    },
    filePath() {
      return logFilePath
    },
  }
}
