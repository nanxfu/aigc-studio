/**
 * 受控子进程服务：可执行文件定位、受限内存输出捕获、超时与 Windows 进程树强杀。
 */

import { type ChildProcess, execFile, spawn as spawnProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'

import { createLogger } from '../log.js'

const execFileAsync = promisify(execFile)
const defaultLog = createLogger({ scope: 'subprocess' })

const LOCATE_TIMEOUT_MS = 10_000
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const DEFAULT_GRACE_MS = 2000

export function createOutputCapture(maxBytes = DEFAULT_MAX_OUTPUT_BYTES) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_OUTPUT_BYTES
  let buffer = Buffer.alloc(0)
  let truncated = false
  let totalBytes = 0

  return {
    maxBytes: limit,
    get bytes() {
      return totalBytes
    },
    get truncated() {
      return truncated
    },
    push(chunk: Buffer | string | null | undefined) {
      if (!chunk || chunk.length === 0) return
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      totalBytes += data.length
      if (truncated) return
      const room = limit - buffer.length
      if (data.length <= room) {
        buffer = Buffer.concat([buffer, data])
        return
      }
      if (room > 0) buffer = Buffer.concat([buffer, data.subarray(0, room)])
      truncated = true
    },
    readFrom(offset = 0) {
      const text = buffer.toString('utf8')
      const marker = truncated ? `\n[output truncated: total ${totalBytes} bytes, kept ${buffer.length}]` : ''
      const sliced = offset > 0 ? text.slice(offset) : text
      return { text: `${sliced}${marker}`, truncated, bytes: buffer.length, nextOffset: text.length }
    },
  }
}

export async function resolveExecutable(name: string): Promise<string> {
  const command = typeof name === 'string' ? name.trim() : ''
  if (!command) throw new Error('可执行文件名不能为空')
  if (command.includes('\0')) throw new Error('可执行文件名含有非法字符')

  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    const absolute = resolve(command)
    if (existsSync(absolute)) return absolute
    throw new Error(`找不到可执行文件：${command}`)
  }

  const locator = process.platform === 'win32' ? 'where' : 'which'
  try {
    const { stdout } = await execFileAsync(locator, [command], {
      windowsHide: true,
      timeout: LOCATE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    })
    const found = String(stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== '')
    if (found && existsSync(found)) return found
    throw new Error(`${locator} 未返回有效路径`)
  } catch (error) {
    throw new Error(`找不到可执行文件：${command}（${String((error as Error)?.message ?? error).slice(0, 200)}）`)
  }
}

function forceKillTree(child: ChildProcess | null | undefined): void {
  if (!child || child.exitCode !== null || !child.pid) return
  if (process.platform === 'win32') {
    const killer = spawnProcess('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    killer.on('error', () => {})
    return
  }
  try {
    child.kill('SIGKILL')
  } catch {}
}

function normalizeStdio(stdio: any) {
  const input = stdio && typeof stdio === 'object' ? stdio : {}
  const readChannel = (channel: any, fallbackBytes: number) => {
    if (channel === 'ignore') return { mode: 'ignore' as const, maxBytes: fallbackBytes }
    if (channel === 'pipe') return { mode: 'pipe' as const, maxBytes: fallbackBytes }
    if (channel && typeof channel === 'object') {
      return { mode: 'pipe' as const, maxBytes: Number(channel.maxBytes) || fallbackBytes }
    }
    return { mode: 'pipe' as const, maxBytes: fallbackBytes }
  }
  return {
    stdin: input.stdin === 'pipe' ? ('pipe' as const) : ('ignore' as const),
    stdout: readChannel(input.stdout, DEFAULT_MAX_OUTPUT_BYTES),
    stderr: readChannel(input.stderr, DEFAULT_MAX_OUTPUT_BYTES),
  }
}

export function spawnSubprocess(options: Record<string, any> = {}) {
  const argv: string[] =
    Array.isArray(options.argv) && options.argv.length > 0
      ? options.argv.map((item: unknown) => String(item))
      : [String(options.command ?? options.exe ?? ''), ...(Array.isArray(options.args) ? options.args : [])].filter(
          Boolean,
        )
  if (argv.length === 0 || !argv[0]) throw new Error('spawn 需要 argv 或 command')

  const cwd = typeof options.cwd === 'string' && options.cwd ? options.cwd : process.cwd()
  const stdio = normalizeStdio(options.stdio)
  const graceMs = Number.isFinite(options.graceMs) && options.graceMs >= 0 ? options.graceMs : DEFAULT_GRACE_MS
  const env = options.env && typeof options.env === 'object' ? { ...process.env, ...options.env } : process.env

  const stdoutCapture = createOutputCapture(stdio.stdout.maxBytes)
  const stderrCapture = createOutputCapture(stdio.stderr.maxBytes)
  const child = spawnProcess(argv[0], argv.slice(1), {
    cwd,
    env,
    windowsHide: true,
    stdio: [stdio.stdin, stdio.stdout.mode, stdio.stderr.mode],
  })

  let abortedBySignal = false
  let killTimer: ReturnType<typeof setTimeout> | null = null
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null
  let settled = false

  const onAbort = () => {
    if (abortedBySignal) return
    abortedBySignal = true
    try {
      child.kill('SIGTERM')
    } catch {}
    killTimer = setTimeout(() => forceKillTree(child), graceMs)
    killTimer.unref?.()
  }

  const externalSignal = options.signal as AbortSignal | undefined
  if (externalSignal) {
    if (externalSignal.aborted) onAbort()
    else externalSignal.addEventListener('abort', onAbort, { once: true })
  }
  if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
    timeoutTimer = setTimeout(onAbort, options.timeoutMs)
    timeoutTimer.unref?.()
  }

  if (child.stdout) child.stdout.on('data', (chunk) => stdoutCapture.push(chunk))
  if (child.stderr) child.stderr.on('data', (chunk) => stderrCapture.push(chunk))

  const done = new Promise<{ exitCode: number; signal: NodeJS.Signals | null; error?: Error }>(
    (resolveDone, rejectDone) => {
      const finish = (payload: { exitCode: number; signal: NodeJS.Signals | null; error?: Error }) => {
        if (settled) return
        settled = true
        if (killTimer) clearTimeout(killTimer)
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (abortedBySignal) {
          rejectDone(
            Object.assign(new Error(payload.error?.message ?? '子进程已被中止'), { code: 'ABORTED', ...payload }),
          )
          return
        }
        resolveDone(payload)
      }
      child.on('error', (error) => {
        finish({ exitCode: -1, signal: null, error })
      })
      child.on('close', (code, signal) => {
        finish({ exitCode: typeof code === 'number' ? code : -1, signal: signal ?? null })
      })
    },
  )
  done.catch(() => {})

  options.onSpawn?.(child)

  return {
    pid: child.pid ?? -1,
    child,
    done,
    wait() {
      return done
    },
    kill(signal: NodeJS.Signals | number = 'SIGTERM') {
      try {
        return child.kill(signal)
      } catch {
        return false
      }
    },
    get exitCode() {
      return typeof child.exitCode === 'number' ? child.exitCode : null
    },
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    collected: { stdout: stdoutCapture, stderr: stderrCapture },
  }
}

export function createSubprocessService({ log = defaultLog }: { log?: any } = {}) {
  return {
    resolveExecutable,
    spawn(options: Record<string, any>) {
      try {
        return spawnSubprocess(options)
      } catch (error) {
        log.debug?.('spawn 失败', String((error as Error)?.message ?? error).slice(0, 300))
        throw error
      }
    },
  }
}
