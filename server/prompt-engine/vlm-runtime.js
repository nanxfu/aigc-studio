/**
 * 端侧无审查 VLM 进程托管（llama.cpp `llama-server`）。
 *
 * 为什么需要这一层：
 *  - 复盘是低频按需动作（2–5 秒可接受），但 1.5–2.5 GB 权重常驻显存会直接和生图抢资源，
 *    因此进程只在用户点「检查提示词生效度」时拉起，空闲计时到点自行退出；
 *  - 生图开始前必须让路：宿主队列非空时 `shouldYield()` 返回原因，这里主动卸载，
 *    保证 `sd-server` / Diffusers 永远拿得到完整显存；
 *  - 对外只暴露 OpenAI 兼容的 `/v1/chat/completions` 视觉接口，换基模只换权重登记项。
 *
 * 退出顺序：先停空闲计时器，再发终止信号，超时未退才杀进程树；任何路径都不阻塞应用退出。
 *
 * @module server/prompt-engine/vlm-runtime
 */

import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { vlmTierEntries, VLM_DEFAULT_TIER } from '../../shared/local-models.js'
import { createLogger } from '../log.js'

const execFileAsync = promisify(execFile)
const defaultLog = createLogger({ scope: 'prompt-vlm' })

const START_TIMEOUT_MS = 120_000
const HEALTH_TIMEOUT_MS = 4_000
const DEFAULT_IDLE_MS = 120_000
/** 权重加载失败最多自动重试一次；再失败就把错误交给调用方收敛。 */
const MAX_RESTARTS = 1
const LOG_LIMIT = 400

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null) return true
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)
    child.once('exit', onExit)
  })
}

async function killTree(child, log) {
  if (!child?.pid) return
  try {
    if (process.platform === 'win32') {
      await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        timeout: 8_000,
        windowsHide: true,
      })
      return
    }
    child.kill('SIGKILL')
  } catch (error) {
    log?.debug?.(`结束 llama-server 进程树失败（忽略）：${error?.message ?? error}`)
  }
}

/**
 * 组装 `llama-server` 启动参数（纯函数，离线测试直接断言）。
 *
 * - `-ngl 999` 让 Vulkan 后端尽可能地卸载全部层；显存不足时后端自身回落 CPU，不需要宿主猜层数；
 * - `--ctx-size` 固定 8192：整图 + 最多 24 条从句 + JSON 输出远超默认 4096，
 *   而 Qwen3-VL 的视觉 token 在 1024×1024 下约 1.2k，留足余量避免静默截断；
 * - `--jinja` 必须开启：mmproj 的多模态占位符由模型自带 chat template 展开，
 *   关掉后视觉张量不会进入上下文，模型会退化成纯文本并一律回 "no image"；
 * - 日志走 `-lv 1`（只留 warning 以上）而不是 `--log-level`：该 flag 在 b7042 上不存在，
 *   传了会直接 `invalid argument` 退出。
 */
export function buildVlmServerArgs({ serverPath, modelPath, mmprojPath, port, threads = 0, idleMs = DEFAULT_IDLE_MS }) {
  if (!serverPath) throw new Error('缺少 llama-server 可执行文件路径')
  const args = [
    '--model',
    modelPath,
    '--mmproj',
    mmprojPath,
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--ctx-size',
    '8192',
    '--gpu-layers',
    '999',
    '--parallel',
    '1',
    '--jinja',
    '--no-warmup',
    '--no-webui',
    '--verbosity',
    '1',
    // llama-server 自带的会话空闲回收：即便宿主崩溃，后端也不会永久占着显存。
    '--timeout',
    String(Math.max(30, Math.ceil(idleMs / 1000))),
  ]
  if (threads > 0) args.push('--threads', String(threads))
  return args
}

/** 行缓冲日志环：只保留尾部若干行，供错误信息与排障使用。 */
class LineRing {
  constructor(limit = LOG_LIMIT) {
    this.limit = limit
    this.lines = []
    this.pending = ''
  }

  push(chunk) {
    const text = this.pending + String(chunk ?? '')
    const parts = text.split(/\r?\n/)
    this.pending = parts.pop() ?? ''
    for (const line of parts) {
      if (line.trim()) this.lines.push(line.slice(0, 800))
    }
    if (this.lines.length > this.limit) this.lines.splice(0, this.lines.length - this.limit)
  }

  tail(count = 12) {
    return this.lines.slice(-count).join(' | ')
  }
}

/**
 * VLM 服务托管单例。
 *
 * `ensureRunning()` 是唯一的拉起入口：并发调用共享同一个启动 Promise，
 * 避免两个复盘请求同时 spawn 出两个 1.5 GB 进程把显存打爆。
 */
export class VlmRuntime {
  constructor({
    log = defaultLog,
    idleMs = DEFAULT_IDLE_MS,
    threads = 0,
    startTimeoutMs = START_TIMEOUT_MS,
    env = process.env,
  } = {}) {
    this.log = log
    this.idleMs = clampInt(idleMs, 10_000, 3_600_000, DEFAULT_IDLE_MS)
    this.threads = clampInt(threads, 0, 128, 0)
    this.startTimeoutMs = startTimeoutMs
    this.env = env
    this.child = null
    this.port = null
    this.baseUrl = ''
    this.status = 'idle'
    this.lastError = null
    this.tier = ''
    this.spec = null
    this.startPromise = null
    this.idleTimer = null
    this.logs = new LineRing()
    this.stopping = false
    this.restarts = 0
  }

  get alive() {
    return Boolean(this.child && this.child.exitCode === null)
  }

  get pid() {
    return this.child?.pid ?? null
  }

  /** 触碰空闲计时器：每次成功推理后顺延回收时间。 */
  touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (!this.idleMs || !this.alive) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.log?.info?.('llama-server 空闲回收，释放显存')
      void this.stop().catch(() => {})
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  /**
   * 确保服务在跑。
   *
   * @param {{ serverPath: string, modelPath: string, mmprojPath: string, tier?: string }} spec
   */
  async ensureRunning(spec) {
    const next = {
      serverPath: String(spec?.serverPath ?? ''),
      modelPath: String(spec?.modelPath ?? ''),
      mmprojPath: String(spec?.mmprojPath ?? ''),
      tier: String(spec?.tier ?? VLM_DEFAULT_TIER),
    }
    if (!next.serverPath || !next.modelPath || !next.mmprojPath) {
      throw Object.assign(new Error('VLM 运行时缺少可执行文件或权重路径'), { code: 'vlm_not_installed' })
    }
    if (this.alive && this.status === 'ready' && this.spec && this.specKeyOf(this.spec) === this.specKeyOf(next)) {
      this.touch()
      return this.info()
    }
    if (this.startPromise) return this.startPromise
    // 换了模型档位：先彻底停掉旧进程，两个权重集绝不共存。
    if (this.alive) await this.stop()
    this.startPromise = this.startInternal(next).finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  specKeyOf(spec) {
    return [spec.serverPath, spec.modelPath, spec.mmprojPath].join('|')
  }

  appendLog(chunk) {
    this.logs.push(chunk)
  }

  async startInternal(spec) {
    this.stopping = false
    this.status = 'starting'
    this.lastError = null
    this.spec = spec
    this.tier = spec.tier
    const port = await findFreePort()
    const args = buildVlmServerArgs({
      serverPath: spec.serverPath,
      modelPath: spec.modelPath,
      mmprojPath: spec.mmprojPath,
      port,
      threads: this.threads,
      idleMs: this.idleMs,
    })
    this.log?.info?.(
      `spawn_vlm_server model=${spec.modelPath} mmproj=${spec.mmprojPath} port=${port} tier=${spec.tier}`,
    )
    const child = spawn(spec.serverPath, args, {
      cwd: dirname(spec.serverPath),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(this.env ?? {}), LLAMA_ARG_HOST: '127.0.0.1' },
    })
    this.child = child
    this.port = port
    this.baseUrl = `http://127.0.0.1:${port}`
    child.stdout?.on('data', (chunk) => this.appendLog(chunk))
    child.stderr?.on('data', (chunk) => this.appendLog(chunk))
    child.once('error', (error) => {
      if (this.child !== child) return
      this.lastError = error?.message ?? String(error)
      this.status = 'error'
      this.child = null
      this.log?.warn(`llama-server 启动失败：${this.lastError}`)
    })
    child.once('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = null
      if (this.stopping) {
        this.status = 'stopped'
        return
      }
      this.status = 'error'
      this.lastError = `llama-server 意外退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`
      const tail = this.logs.tail(15)
      this.log?.warn(tail ? `${this.lastError} | tail=${tail}` : this.lastError)
      if (this.restarts < MAX_RESTARTS) {
        this.restarts += 1
        this.log?.warn(`llama-server 自动重启 ${this.restarts}/${MAX_RESTARTS}`)
        void this.ensureRunning(spec).catch(() => {})
      }
    })
    await this.waitUntilServing()
    this.status = 'ready'
    this.restarts = 0
    this.touch()
    return this.info()
  }

  async waitUntilServing() {
    const deadline = Date.now() + this.startTimeoutMs
    let lastError = null
    while (Date.now() < deadline) {
      if (!this.alive) throw new Error(this.lastError ?? 'llama-server 进程已退出')
      try {
        const response = await fetch(`${this.baseUrl}/health`, {
          signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        })
        if (response.ok) {
          const payload = await response.json().catch(() => null)
          // llama-server 在权重就绪前回 503 {"status":"loading model"}；
          // 只有显式 ok 或 status=ok 才算真正可推理。
          if (payload?.status === 'ok' || payload?.ok === true || payload === null) return payload
          lastError = `权重加载中（${payload?.status ?? 'unknown'}）`
        } else {
          lastError = `健康检查 HTTP ${response.status}`
        }
      } catch (error) {
        lastError = error?.message ?? String(error)
      }
      await sleep(400)
    }
    const detail = this.logs.tail(6)
    await this.stop().catch(() => {})
    throw new Error(
      `llama-server 启动超时：${lastError ?? '未知错误'}${detail ? `（日志：${detail}）` : ''}`,
    )
  }

  /**
   * 发一次视觉 chat completion，返回助手正文。
   *
   * 只取 `choices[0].message.content`；上游任何形状偏差都抛错，由上层降级，
   * 绝不把残缺响应当成“没有漏画”。
   */
  async chat({
    imageDataUrl,
    systemPrompt,
    userPrompt,
    maxTokens = 2048,
    temperature = 0,
    timeoutMs = 120_000,
    grammar = '',
  }) {
    if (!this.alive || this.status !== 'ready') {
      throw Object.assign(new Error('llama-server 未运行'), { code: 'vlm_not_running' })
    }
    const body = {
      model: 'local',
      temperature,
      max_tokens: clampInt(maxTokens, 64, 8192, 2048),
      stream: false,
      ...(grammar ? { grammar } : {}),
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userPrompt },
            { type: 'image_url', image_url: { url: imageDataUrl } },
          ],
        },
      ],
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('llama-server 推理超时')), timeoutMs)
    try {
      const response = await fetch(`${this.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) {
        throw new Error(`llama-server 返回 HTTP ${response.status}：${text.slice(0, 300)}`)
      }
      let payload = null
      try {
        payload = JSON.parse(text)
      } catch {
        throw new Error(`llama-server 返回了非 JSON 响应：${text.slice(0, 200)}`)
      }
      const content = payload?.choices?.[0]?.message?.content
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error('llama-server 返回了空正文')
      }
      this.touch()
      return content
    } finally {
      clearTimeout(timer)
    }
  }

  info() {
    return {
      status: this.status,
      pid: this.pid,
      port: this.port,
      endpointUrl: this.baseUrl,
      tier: this.tier,
      modelPath: this.spec?.modelPath ?? '',
    }
  }

  async stop() {
    this.stopping = true
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const child = this.child
    if (!child) {
      this.status = 'stopped'
      return { ok: true }
    }
    try {
      child.kill('SIGTERM')
      const exited = await waitForExit(child, 3_000)
      if (!exited) await killTree(child, this.log)
    } catch (error) {
      this.log?.warn(`停止 llama-server 失败：${error?.message ?? error}`)
    }
    this.child = null
    this.status = 'stopped'
    return { ok: true }
  }

  /**
   * 生图前让路：队列有活或显存准备中时立即卸载。
   * 返回是否真的停过进程，便于上层记录一次明确的日志。
   */
  async yieldToGeneration(shouldYield) {
    let reason = false
    try {
      reason = typeof shouldYield === 'function' ? shouldYield() : false
    } catch {
      reason = false
    }
    if (!reason || !this.alive) return false
    this.log?.info?.(`llama-server 为生图让路（${reason}）`)
    await this.stop()
    return true
  }
}

/**
 * 解压 llama.cpp 发行包到 `<models>/vlm-engine/`。
 *
 * 发行包是 GitHub Release 的 zip。Node 的 `node:zlib` 只有 gzip/deflate，没有 zip 容器，
 * 因此复用仓库既有的做法（`server/local-gpu/engine.js`）：调用系统 `tar.exe`。
 * Windows 自带的是 bsdtar，原生识别 zip；Windows 10 1803 起随系统提供。
 *
 * 只保留运行所需文件：`llama-server.exe` + 全部 DLL + 许可证。其余 CLI / bench
 * 可执行文件（约 25 MB）不解压落地，既省空间也避免用户误执行。
 */
export async function extractVlmEngine(zipPath, targetDir) {
  const { mkdtemp, copyFile, readdir, rm } = await import('node:fs/promises')
  const { basename, join: joinPath } = await import('node:path')
  const tarBin = process.platform === 'win32'
    ? joinPath(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
  const staging = await mkdtemp(joinPath(targetDir, '.extract-'))
  try {
    await execFileAsync(tarBin, ['-xf', zipPath, '-C', staging], { windowsHide: true, timeout: 180_000 })
    const entries = await readdir(staging, { withFileTypes: true })
    let copied = 0
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const name = entry.name
      const keep = name === 'llama-server.exe'
        || name.toLowerCase().endsWith('.dll')
        || name.startsWith('LICENSE')
      if (!keep) continue
      await copyFile(joinPath(staging, name), joinPath(targetDir, basename(name)))
      copied += 1
    }
    if (copied === 0) {
      throw new Error(`运行时压缩包内没有可用文件：${zipPath}`)
    }
    return targetDir
  } finally {
    // 解压中间目录无论成败都清掉，避免在模型目录里留下几十 MB 残渣。
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

export const __test = { LineRing, buildVlmServerArgs, findFreePort, waitForExit }
