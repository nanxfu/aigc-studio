/**
 * ColabProvider：把 Colab（Pro）接成第二个 ComputeProvider。
 *
 * 与 Kaggle 的差异（M0 实测结论，见 docs/COLAB_BACKEND_RESEARCH.md §6）：
 *  - 申请实例是 `assign(accelerator)`，几秒就绪，没有排队；释放是 `unassign`；
 *  - 没有 ntfy：daemon 把 ready 地址写进 `/content/.aigc-studio_endpoint.json`，
 *    Host 经 Jupyter Contents API 读取；
 *  - 必须靠 Kernel WebSocket 心跳保活（30s），另有 60s TFE ping 与约 20min 的
 *    代理令牌刷新；这些节流与防重入都在本类内部完成，定时器仍由 SessionManager 驱动；
 *  - 单卡设备、工作目录 `/content`、无 `/kaggle/working`。
 *
 * 契约见 `lib/providers/provider.js`：`pollEndpoint` 单拍非阻塞；`run.signal` abort 或
 * `teardown()` 时立即关闭 WS 并释放实例。
 */

import { buildRemoteLauncher } from '../kernel.js'
import { META_DIR } from '../paths.js'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { rememberAssignment, rememberAssignmentRequest, forgetAssignment, recordedAssignments } from './assignments.js'
import {
  PENDING_CLEANUP_MAX_ATTEMPTS,
  clearPendingCleanup,
  isPendingCleanupExpired,
  readPendingCleanup,
} from '../session/pending-cleanup.js'
import { TIMEOUTS } from '../../shared/contract.js'
import { ProviderError, isRetryablePushError, providerFailureCode, remoteBootFailureCode } from '../providers/provider.js'

const COLAB_RETRY_DELAYS_MS = Object.freeze([1500, 4500])

function sleepWithAbort(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError('stale', '启动已取消'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(new ProviderError('stale', '启动已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
import {
  KernelSocket,
  ProbeError,
  accessToken,
  assign,
  ccuInfo,
  createKernel,
  listAssignments,
  readFileText,
  tfeKeepAlive,
  unassign,
  uploadFile,
  readCredentials,
  credentialAccount,
  isColabAuthError,
  listKernels,
  lookupAssignment,
} from './client.js'
import { createColabProxyBridge } from './proxy-bridge.js'

const BOOTSTRAP_PATH = '/content/imagen_bootstrap.py'
const BRIDGE_AGENT_PATH = '/content/imagen_bridge_agent.py'
/** 容器内 agent 从 `/content` 导入：与启动器同目录，Kernel 重启后仍可重新加载。 */
const BRIDGE_AGENT_SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'worker', 'colab_bridge_agent.py')
const ENDPOINT_FILE = `/content/${META_DIR}_endpoint.json`
const DAEMON_LOG = '/content/imagen-daemon.log'
const BEAT_INTERVAL_MS = 30_000
const PING_INTERVAL_MS = 60_000
const TOKEN_REFRESH_MS = 20 * 60_000
const BEAT_CODE = `open('/content/${META_DIR}_beat','w').write(str(__import__('time').time()))`

/** 启动远端桥 agent（独立 Kernel 内的后台线程池）。 */
const START_BRIDGE_AGENT_CODE = `
import sys, importlib
from pathlib import Path
sys.path.insert(0, str(Path('/content')))
_agent = importlib.import_module('imagen_bridge_agent')
_agent.start(%d)
print('BRIDGE_AGENT_READY')
`

/**
 * 数据面回退开关：只有显式 `AIGC_STUDIO_COLAB_TUNNEL=cloudflare` 才走旧隧道。
 * 非法值不回退（否则一次笔误就把 cloudflared 下载放回冷启动路径）。
 */
export function colabTunnelMode(env = process.env) {
  return String(env.AIGC_STUDIO_COLAB_TUNNEL ?? '').trim().toLowerCase() === 'cloudflare'
    ? 'cloudflare'
    : 'none'
}

/** 启动器命令行：脱离 Kernel 会话常驻，输出落到文件，Host 可随时读回。 */
const START_DAEMON_CODE = `
import subprocess, sys, threading, json
from pathlib import Path
Path('${ENDPOINT_FILE}').unlink(missing_ok=True)
_log = open('${DAEMON_LOG}', 'w')
_proc = subprocess.Popen([sys.executable, '-u', '${BOOTSTRAP_PATH}'],
                         stdout=_log, stderr=subprocess.STDOUT, start_new_session=True)
def _watch_daemon(proc):
    code = proc.wait()
    if code != 0:
        path = Path('${ENDPOINT_FILE}')
        # Keep a more specific error already written by the daemon/launcher.
        try:
            if json.loads(path.read_text()).get('type') == 'error':
                return
        except Exception:
            pass
        path.write_text(json.dumps({'type': 'error', 'code': 'remote_start_failed',
                                    'message': 'Colab daemon exited (code=%s)' % code}))
threading.Thread(target=_watch_daemon, args=(_proc,), daemon=True).start()
print(_proc.pid)
`

export class ColabProvider {
  /**
   * @param {object} input
   * @param {object} input.ctx
   * @param {object} input.log
   * @param {object} [input.manager] SessionManager（补清理与落盘需要）
   * @param {object} [input.options] 复用 SessionManager 的 options（colabGpu / trustedTunnelDomains）
   */
  constructor({ ctx, log, manager = null, options = {} }) {
    this.id = 'colab'
    this.ctx = ctx
    this.log = log
    this.manager = manager
    this.options = options
    this.sessionPolicy = Object.freeze({
      startsBootImmediately: true,
      provisionTimeoutCode: 'remote_start_timeout',
      enforceRemoteStartTimeout: true,
      restorePolicy: 'attach',
    })
    this.sessions = new Map()
    this.lastHandle = null
    this.keepAliveInFlight = null
    // 同一 assignment 的建桥单飞：两个 bridge 各自幂等仍会各建一个 Kernel，直接翻倍计费。
    this.bridgeStarts = new Map()
    this.lastBeatAt = 0
    this.lastPingAt = 0
    this.lastRefreshAt = 0
    this.authHint = 'Colab 尚未授权：请在指引卡或设置抽屉里点击「登录 Google / Colab」完成授权'
    this.sessionLabels = {
      provisioning: '正在连接 Colab 实例',
      handshake: '已连接 Colab，正在等待 Worker 握手',
      waitingEndpoint: 'Colab 实例创建中，等待远端 Worker 就绪',
      stoppedProvisioning: '已停止 Colab 实例申请并请求释放；释放失败时下次启动会继续补清理',
      stoppedWorker: '已停止 Colab 实例并结束计费',
    }
    // M0 实测：1.4MB 结果经 Cloudflare 隧道约 13s，默认 8s 轮询必然超时。
    this.jobRequestTimeoutMs = 30_000
  }

  /* ------------------------------------------------------------ 内部工具 */

  /** 把 token / assignment 归一成 client 需要的形状；令牌可能已被刷新。 */
  #assignmentOf(handle) {
    return {
      endpoint: handle.assignmentEndpoint,
      accelerator: handle.accelerator,
      runtimeProxyInfo: {
        url: handle.proxyUrl,
        token: handle.proxyToken,
        tokenExpiresInSeconds: handle.proxyTokenExpiresInSeconds,
      },
    }
  }

  /**
   * 公开的 assignment 视图：live 工具（tools/colab/*）与服务端内部共用同一份归一逻辑，
   * 避免工具里手拼 runtimeProxyInfo 与真实取数漂移。
   */
  assignmentOf(handle) {
    return this.#assignmentOf(handle)
  }

  async #token() {
    try {
      return await accessToken({ log: this.log })
    } catch (error) {
      const missing = error?.code === 'auth_required'
      throw new ProviderError(missing ? 'auth_required' : isColabAuthError(error) ? 'credentials_invalid' : providerFailureCode(error, 'credentials_invalid'),
        isColabAuthError(error) ? this.authHint : '暂时无法访问 Colab 凭据或网络，请稍后重试', { cause: error })
    }
  }

  /** 代理令牌约 1 小时过期：临近过期时重新拉一次 assignments。 */
  async #refreshProxyIfNeeded(handle, { force = false } = {}) {
    const now = Date.now()
    if (!force && handle.proxyTokenExpiresAt && handle.proxyTokenExpiresAt - now > 5 * 60_000) return false
    const list = await listAssignments(await this.#token())
    const hit = list.find((item) => item.endpoint === handle.assignmentEndpoint)
    if (!hit) throw new ProviderError('session_ended', 'Colab 实例已不在 assignments 列表中（可能已被回收）')
    handle.proxyUrl = hit.runtimeProxyInfo?.url || handle.proxyUrl
    handle.proxyToken = hit.runtimeProxyInfo?.token || handle.proxyToken
    handle.proxyTokenExpiresInSeconds = hit.runtimeProxyInfo?.tokenExpiresInSeconds
    handle.proxyTokenExpiresAt = Date.now() + Number(hit.runtimeProxyInfo?.tokenExpiresInSeconds ?? 3600) * 1000
    this.lastRefreshAt = Date.now()
    this.log.info(`colab_proxy_token_refreshed ttl=${handle.proxyTokenExpiresInSeconds}s`)
    return true
  }

  #sessionOf(handle) {
    return handle?.assignmentEndpoint ? this.sessions.get(handle.assignmentEndpoint) : null
  }

  /** 一次 WS 心跳；连接已断则重连（Kernel 仍在时不必重建）。 */
  async #beat(handle, { signal = null } = {}) {
    const session = this.#sessionOf(handle)
    if (!session) throw new ProviderError('session_ended', 'Colab 会话已释放')
    if (session.beatInFlight) return session.beatInFlight
    const beat = this.#executeBeat(handle, session, signal)
    session.beatInFlight = beat
    try { return await beat } finally { if (session.beatInFlight === beat) session.beatInFlight = null }
  }

  async #executeBeat(handle, session, signal) {
    if (!session.socket || session.socket.closed || session.socket.ws?.readyState !== 1) {
      await this.#refreshProxyIfNeeded(handle)
      if (this.#sessionOf(handle) !== session) throw new ProviderError('session_ended', 'Colab 会话已释放')
      if (!handle.kernelId) {
        const kernels = await listKernels(this.#assignmentOf(handle))
        // 保活不执行用户代码；无现存 Kernel 时可建一个空 Kernel。
        handle.kernelId = kernels[0]?.id ?? await createKernel(this.#assignmentOf(handle))
      }
      session.socket?.close()
      session.socket = new KernelSocket(this.#assignmentOf(handle), handle.kernelId, { log: this.log })
      await session.socket.connect({ retries: 2, signal })
      if (this.#sessionOf(handle) !== session) {
        session.socket.close()
        throw new ProviderError('session_ended', 'Colab 会话已释放')
      }
    }
    await session.socket.execute(BEAT_CODE, { timeoutMs: 25000 })
    this.lastBeatAt = Date.now()
    return true
  }

  /* -------------------------------------------------------- 契约方法 */

  async provision(run, options) {
    const { daemonConfig, onProgress = () => {}, colabGpu = null, colabHighRam = false } = options
    // 注意：不能复用 Kaggle 的 accelerator（NvidiaTeslaT4 之类），Colab 只认 T4/L4/A100。
    // 优先用本次会话读到的实时设置，构造时的 options 只作兜底。
    const gpu = String(colabGpu || this.options.colabGpu || 'L4').toUpperCase()
    const token = await this.#token()
    const accountId = credentialAccount(await readCredentials())
    // 未释放的旧 VM 先清理，失败时阻止继续分配，避免重试累积费用。
    if (!await this.cleanupAssignments()) {
      throw new ProviderError('cleanup_failed', this.#cleanupFailureMessage())
    }
    await this.#assertAccount(accountId)
    if (run.signal?.aborted || run.isCurrent?.() === false) throw new ProviderError('stale', '启动已取消')

    onProgress({ phase: 'push', detail: `正在申请 Colab ${gpu} 实例`, persist: false })
    const maxPushRetries = Number.isInteger(options.pushMaxRetries)
      ? Math.max(0, options.pushMaxRetries)
      : TIMEOUTS.colabPushMaxRetries
    const retryDelays = Array.isArray(options.pushRetryDelaysMs)
      ? options.pushRetryDelaysMs
      : COLAB_RETRY_DELAYS_MS
    let assignment
    let requestId = ''
    for (let attempt = 0; attempt <= maxPushRetries; attempt += 1) {
      requestId = randomUUID()
      rememberAssignmentRequest(this.ctx, { requestId, accelerator: gpu, highRam: Boolean(colabHighRam), accountId })
      try {
        assignment = await assign({
          token,
          accelerator: gpu,
          highRam: Boolean(colabHighRam),
          log: this.log,
          signal: run.signal,
          nbh: requestId,
        })
        break
      } catch (error) {
        if (!error.assignmentUncertain) await forgetAssignment(this.ctx, requestId)
        if (error instanceof ProbeError && error.status === 400) {
          throw new ProviderError('quota_exceeded', `账号没有 ${gpu} 的配额或权益：先换一档 GPU 再试`)
        }
        if (run.signal?.aborted || run.isCurrent?.() === false) throw new ProviderError('stale', '启动已取消')
        const code = providerFailureCode(error, 'instance_allocation_failed')
        if (attempt < maxPushRetries && !error.assignmentUncertain && isRetryablePushError(code, error)) {
          const baseDelay = retryDelays[attempt] ?? retryDelays[retryDelays.length - 1] ?? 1500
          const delayMs = baseDelay > 0 ? baseDelay + Math.floor(Math.random() * Math.min(400, baseDelay)) : 0
          this.log?.warn?.(`colab_assign_retry attempt=${attempt + 1}/${maxPushRetries} code=${code} delayMs=${delayMs}`)
          await sleepWithAbort(delayMs, run.signal)
          continue
        }
        throw new ProviderError(code, `申请 Colab 实例失败：${error?.message ?? error}`, { cause: error })
      }
    }

    const handle = {
      kind: 'colab',
      assignmentEndpoint: assignment.endpoint,
      accelerator: gpu,
      machineShape: assignment.machineShape ?? null,
      proxyUrl: assignment.runtimeProxyInfo?.url,
      proxyToken: assignment.runtimeProxyInfo?.token,
      proxyTokenExpiresInSeconds: assignment.runtimeProxyInfo?.tokenExpiresInSeconds,
      proxyTokenExpiresAt: Date.now() + Number(assignment.runtimeProxyInfo?.tokenExpiresInSeconds ?? 3600) * 1000,
      kernelId: null,
      endpointUrl: null,
      accountId,
    }

    this.lastHandle = handle
    let failureStage = 'script_build_failed'
    try {
      rememberAssignment(this.ctx, handle)
      await forgetAssignment(this.ctx, requestId)
      if (run.signal?.aborted || run.isCurrent?.() === false) throw new ProviderError('stale', '启动已取消')
      onProgress({ phase: 'push', detail: '实例就绪，正在上传远端代码', persist: false })
      const tunnelMode = colabTunnelMode()
      const launcher = await buildRemoteLauncher({
        config: {
          ...daemonConfig,
          // Colab 没有 ntfy：改成把 ready 事件写到文件，Host 经 Contents 读取。
          ntfy_topic: '',
          work_dir: '/content',
          endpoint_file: ENDPOINT_FILE,
          // 数据面：none 时 daemon 不起任何隧道进程，端口由内核分配并经 ready 落盘。
          tunnel_mode: tunnelMode,
          // 端口不再对外承诺：让内核分配，避免与 Jupyter 8080 或旧固定端口冲突。
          ...(tunnelMode === 'none' ? { port: 0 } : {}),
        },
      })
      failureStage = 'script_push_failed'
      await uploadFile(this.#assignmentOf(handle), BOOTSTRAP_PATH, launcher, { signal: run.signal })
      if (tunnelMode === 'none') {
        // 桥 agent 独立上传：Kernel 里 import 它，与 daemon 的 ZIP 包互不影响。
        const agentSource = await readFile(BRIDGE_AGENT_SOURCE, 'utf8')
        await uploadFile(this.#assignmentOf(handle), BRIDGE_AGENT_PATH, agentSource, { signal: run.signal })
      }
      this.log.info(`colab_tunnel_mode mode=${tunnelMode}`)

      onProgress({ phase: 'queue', detail: '代码已上传，正在启动远端 daemon', persist: false })
      failureStage = 'remote_start_failed'
      handle.kernelId = await createKernel(this.#assignmentOf(handle))
      onProgress({ phase: 'queue', kernelId: handle.kernelId, detail: '远端代码已启动，等待 Worker 就绪', persist: false })
      const socket = new KernelSocket(this.#assignmentOf(handle), handle.kernelId, { log: this.log })
      this.sessions.set(handle.assignmentEndpoint, { socket, handle })
      rememberAssignment(this.ctx, handle)
      await socket.connect({ signal: run.signal })
      await socket.execute(START_DAEMON_CODE, { timeoutMs: 90000 })
      if (run.signal?.aborted || run.isCurrent?.() === false) throw new ProviderError('stale', '启动已取消')
      onProgress({ phase: 'queue', detail: '远端 daemon 已启动，等待 Worker 就绪', persist: false })
      return handle
    } catch (error) {
      // 启动半途失败：立刻释放实例，别让它空烧 CCU。
      await this.teardown(run, handle, { reason: 'provision_failed' }).catch(() => {})
      if (run.signal?.aborted || run.isCurrent?.() === false) throw new ProviderError('stale', '启动已取消')
      throw error instanceof ProviderError
        ? error
        : new ProviderError(providerFailureCode(error, failureStage), `启动 Colab 远端失败：${error?.message ?? error}`, { cause: error })
    }
  }

  /** 单拍：读 daemon 写下的 ready 文件；未就绪返回 null。 */
  async pollEndpoint(run, handle) {
    if (!handle?.assignmentEndpoint) return null
    await this.#refreshProxyIfNeeded(handle)
    // 启动慢（装依赖）时也要保活：借这一拍顺手补一次心跳，内部有 30s 节流。
    void this.#beatIfDue(handle).catch((error) => this.log.debug('colab_beat_skip', String(error?.message ?? error)))

    const text = await readFileText(this.#assignmentOf(handle), ENDPOINT_FILE).catch(() => null)
    if (!text) return null
    let payload = null
    try {
      payload = JSON.parse(text)
    } catch {
      return null
    }
    if (payload?.type === 'stage' && typeof payload.stage === 'string' && payload.stage.trim()) {
      run.session.lastRemoteStage = payload.stage.trim().slice(0, 48)
      run.session.lastRemoteHeartbeatAt = Date.now()
      run.session.remoteStartedAt ||= Date.now()
      return null
    }
    if (payload?.type === 'error') {
      throw new ProviderError(remoteBootFailureCode(String(payload.code), payload.message), String(payload.message || '远端启动失败').slice(0, 700))
    }
    if (!payload?.endpoint) return null
    if (payload.provider === 'colab_local') {
      // 回退模式不建桥：provider 不是 colab_local 时保持原有返回逻辑。
      return this.#startLocalBridge(handle, payload, run)
    }
    handle.endpointUrl = payload.endpoint
    return { endpointUrl: payload.endpoint, channel: payload.provider ?? 'cloudflare' }
  }

  /**
   * colab_local：在 Host 起回环桥，endpointUrl 指向本机。
   *
   * 幂等：同一 assignment 只建一次（`bridgeStarts` 单飞 + bridge.start() 自身幂等），
   * 否则每 10s 一拍就会多建一个 Kernel、直接翻倍计费。
   */
  async #startLocalBridge(handle, payload, run) {
    const endpoint = handle.assignmentEndpoint
    // 复用已建好的桥：url 存在 session 上（bridge 实例本身不持有对外地址）。
    const session0 = this.sessions.get(endpoint)
    if (session0?.bridge && session0.bridgeUrl) {
      handle.endpointUrl = session0.bridgeUrl
      return { endpointUrl: session0.bridgeUrl, channel: 'colab_local' }
    }
    const remotePort = Number(payload.port)
    if (!Number.isInteger(remotePort) || remotePort <= 0) {
      throw new ProviderError('tunnel_unreachable', 'Colab ready 事件缺少有效端口，无法建立本机桥')
    }

    let start = this.bridgeStarts.get(endpoint)
    if (!start) {
      start = (async () => {
        const assignment = this.#assignmentOf(handle)
        const kernelId = handle.bridgeKernelId ?? await createKernel(assignment)
        handle.bridgeKernelId = kernelId
        const bridge = createColabProxyBridge({
          remotePort,
          log: this.log,
          // 断线重连前先刷新代理令牌：令牌约 1 小时过期，重连时往往正好跨过窗口。
          refreshProxy: () => this.#refreshProxyIfNeeded(handle, { force: true }),
          createKernelSocket: async () => {
            const socket = new KernelSocket(this.#assignmentOf(handle), kernelId, { log: this.log })
            await socket.connect({ retries: 2, signal: run?.signal })
            await socket.execute(START_BRIDGE_AGENT_CODE.replace('%d', String(remotePort)), { timeoutMs: 60000 })
            return socket
          },
        })
        const started = await bridge.start()
        const session = this.sessions.get(endpoint) ?? { handle }
        this.sessions.set(endpoint, { ...session, handle, bridge, bridgeKernelId: kernelId, bridgeUrl: started.url, remotePort })
        return started
      })()
      this.bridgeStarts.set(endpoint, start)
      start.catch(async () => {
        // 建桥失败要清掉单飞键，否则这一拍之后永远不会重试。
        this.bridgeStarts.delete(endpoint)
        // 半途失败可能已经建了 Kernel / 连了 WS：显式关掉，别把连接和配额留在远端。
        const stale = this.sessions.get(endpoint)
        await stale?.bridge?.close().catch(() => {})
        try {
          stale?.socket?.close()
        } catch {}
        if (stale?.bridge) this.sessions.delete(endpoint)
        handle.bridgeKernelId = null
        this.log.warn('colab_bridge_start_failed', endpoint)
      })
    }
    let started
    try {
      started = await start
    } catch (error) {
      if (run?.signal?.aborted || run?.isCurrent?.() === false) throw new ProviderError('stale', '启动已取消')
      throw new ProviderError(providerFailureCode(error, 'tunnel_unreachable'), `Colab 本机桥连接失败：${error?.message ?? error}`, { cause: error })
    }
    handle.endpointUrl = started.url
    return { endpointUrl: started.url, channel: 'colab_local' }
  }

  /** 单拍存活探测：实例是否仍在 assignments 中。 */
  async checkAlive(run, handle) {
    if (!handle?.assignmentEndpoint) return { alive: false, status: 'GONE' }
    const list = await listAssignments(await this.#token())
    if (!list.some((item) => item.endpoint === handle.assignmentEndpoint)) {
      return { alive: false, missing: true, status: 'GONE' }
    }
    await this.#beatIfDue(handle).catch(() => {})
    return { alive: true, status: 'RUNNING' }
  }

  /**
   * 保活：30s WS 心跳 / 60s TFE ping / 20min 令牌刷新。
   * 由 SessionManager 的 every() 高频调用（10s 一拍），这里按时间戳自节流并防重入。
   */
  keepAlive(run, handle) {
    if (!handle?.assignmentEndpoint) return Promise.resolve({ ok: false, detail: 'no-handle' })
    if (this.keepAliveInFlight) return this.keepAliveInFlight
    this.keepAliveInFlight = this.#doKeepAlive(handle)
      .catch((error) => {
        this.log.debug('colab_keepalive_failed', String(error?.message ?? error))
        return { ok: false, detail: String(error?.message ?? error) }
      })
      .finally(() => {
        this.keepAliveInFlight = null
      })
    return this.keepAliveInFlight
  }

  async #doKeepAlive(handle) {
    const now = Date.now()
    await this.#assertAccount(handle.accountId)
    let usage = null
    if (now - this.lastRefreshAt > TOKEN_REFRESH_MS) {
      await this.#refreshProxyIfNeeded(handle, { force: true }).catch(() => false)
      // 顺带刷新账户余额：20 分钟一次，足够状态栏展示，也不至于频繁打 Google 接口。
      usage = await ccuInfo(await this.#token()).catch(() => null)
      handle.usage = usage
        ? { balance: usage.currentBalance, rate: usage.consumptionRateHourly, assignments: usage.assignmentsCount }
        : null
    }
    if (now - this.lastPingAt > PING_INTERVAL_MS) {
      this.lastPingAt = now
      await tfeKeepAlive({ token: await this.#token().catch(() => ''), endpoint: handle.assignmentEndpoint }).catch(() => null)
    }
    if (now - this.lastBeatAt > BEAT_INTERVAL_MS) await this.#beatIfDue(handle)
    return { ok: true, usage: handle.usage ?? null }
  }

  /** 30s 节流的心跳（pollEndpoint / checkAlive 也会调用，避免只为保活多开一拍）。 */
  async #beatIfDue(handle) {
    if (Date.now() - this.lastBeatAt < BEAT_INTERVAL_MS) return false
    return this.#beat(handle)
  }

  /** 释放：先断 WS 再 unassign；幂等，404/410 视为已释放。 */
  async teardown(run, handle = null, { reason = 'stop' } = {}) {
    const target = handle?.assignmentEndpoint ? handle : this.lastHandle
    const endpoint = target?.assignmentEndpoint
    const session = endpoint ? this.sessions.get(endpoint) : null
    if (session) {
      // 顺序：本地桥 → WS（beat socket 与独立 bridge socket）→ unassign。
      // 先关桥能让新请求立刻拿到 502，而不是打进一个马上要消失的实例。
      try {
        await session.bridge?.close()
      } catch (error) {
        this.log.debug('colab_bridge_close_failed', String(error?.message ?? error))
      }
      if (session.bridge) this.bridgeStarts.delete(endpoint)
      try {
        session.socket.close()
      } catch {}
      this.sessions.delete(endpoint)
    }
    if (!endpoint) return { ok: true, detail: 'no-assignment' }
    const recorded = (await recordedAssignments(this.ctx)).find(record => record.endpoint === endpoint)
    const accountId = target.accountId ?? recorded?.accountId
    // 先同步记录责任，即便之后断网或进程退出也不丢失。
    try { rememberAssignment(this.ctx, target, { cleanup: true }) } catch (error) {
      this.log.warn('colab_cleanup_record_failed', String(error?.message ?? error))
    }
    try {
      await this.#assertAccount(accountId)
      await unassign({ token: await this.#token(), endpoint, log: this.log })
    } catch (error) {
      const status = error instanceof ProbeError ? error.status : 0
      if (status === 404 || status === 410) {
        this.log.info(`colab_unassign_missing endpoint=${endpoint} reason=${reason}`)
      } else {
        this.log.warn(`colab_unassign_failed endpoint=${endpoint} reason=${reason} detail=${error?.message ?? error}`)
        return { ok: false, detail: String(error?.message ?? error) }
      }
    }
    await forgetAssignment(this.ctx, endpoint)
    const pending = await readPendingCleanup(this.ctx)
    if (pending?.provider === 'colab' && pending.handle?.assignmentEndpoint === endpoint) await clearPendingCleanup(this.ctx)
    if (this.lastHandle?.assignmentEndpoint === endpoint) this.lastHandle = null
    return { ok: true }
  }

  /** 释放未确认时，状态机按阶段决定中止切换或保留错误现场。 */
  releaseFailure(result, { phase = '' } = {}) {
    if (result?.ok !== false) return null
    const detail = 'Colab 实例释放未确认，请重试关机；实例可能仍在计费'
    return {
      label: 'Colab',
      detail,
      abandonDetail: '原 Colab 实例释放未确认，请重试关机后切换来源',
      abandonError: 'Colab 实例尚未释放，已停止切换算力来源',
      stopDetail: detail,
    }
  }

  /** 卸载/关机时从会话记录取回尚未进入 this.handle 的实例句柄。 */
  handleFromRecord(record) {
    return record?.provider === 'colab' ? (record.handle ?? null) : null
  }

  /** 启动已经作废：补一次 teardown，避免已申请的 Colab 实例继续计费。 */
  async cleanupRejectedProvision(manager, handle) {
    return this.teardown(manager, handle, { reason: 'abandoned_start' })
  }

  /** 落盘所需的补清理记录；没有 assignment 时返回 null（不写无意义记录）。 */
  buildPendingCleanupRecord(session = {}, secret = {}) {
    const handle = this.lastHandle
    if (!handle?.assignmentEndpoint) return null
    return {
      version: 2,
      provider: 'colab',
      savedAt: new Date().toISOString(),
      handle: { assignmentEndpoint: handle.assignmentEndpoint, kernelId: handle.kernelId },
      endpointUrl: session?.endpointUrl ?? null,
      kernelId: handle.kernelId ?? null,
      attempts: 0,
      accountId: handle.accountId ?? null,
    }
  }

  /** 重启补清理：只凭记录释放实例（不需要 daemon token，也不要求 endpointUrl 已就绪）。 */
  async cleanupPending(record) {
    const mgr = this.manager
    if (!record || record.provider !== 'colab') return null
    const endpoint = record.handle?.assignmentEndpoint ?? record.assignmentEndpoint
    if (!endpoint) return null

    if (isPendingCleanupExpired(record)) {
      mgr?.log.warn(`pending_cleanup_discard reason=expired provider=colab endpoint=${endpoint}`)
      await clearPendingCleanup(mgr.ctx)
      return false
    }
    if (record.attempts >= PENDING_CLEANUP_MAX_ATTEMPTS) {
      mgr?.log.warn(`pending_cleanup_discard reason=max_attempts provider=colab endpoint=${endpoint}`)
      await clearPendingCleanup(mgr.ctx)
      return false
    }

    try {
      await this.#assertAccount(record.accountId)
      await unassign({ token: await this.#token(), endpoint, log: this.log })
    } catch (error) {
      const status = error instanceof ProbeError ? error.status : 0
      if (status === 404 || status === 410) {
        await forgetAssignment(this.ctx, endpoint)
        await clearPendingCleanup(mgr.ctx)
        return true
      }
      const attempts = record.attempts + 1
      this.log.warn(`colab_pending_cleanup_retry endpoint=${endpoint} attempts=${attempts}`)
      try {
        const { writePendingCleanup } = await import('../session/pending-cleanup.js')
        await writePendingCleanup(mgr.ctx, { ...record, attempts })
      } catch {}
      return false
    }

    mgr?.log.info(`pending_cleanup_done provider=colab endpoint=${endpoint}`)
    await forgetAssignment(this.ctx, endpoint)
    await clearPendingCleanup(mgr.ctx)
    await mgr?.clearPersistedSession().catch(() => {})
    return true
  }

  /** 恢复：按记录里的 assignment 重新接管实例（不重新申请），并尽量重连 Kernel WS。 */
  async attach(record) {
    const endpoint = record?.handle?.assignmentEndpoint
    if (!endpoint) return null
    if ((await recordedAssignments(this.ctx)).some(item => item.endpoint === endpoint && item.cleanup)) return null
    await this.#assertAccount(record.handle?.accountId)
    const list = await listAssignments(await this.#token())
    const hit = list.find((item) => item.endpoint === endpoint)
    if (!hit) return null
    const handle = {
      kind: 'colab',
      assignmentEndpoint: endpoint,
      kernelId: record.handle?.kernelId ?? record.kernelId ?? null,
      proxyUrl: hit.runtimeProxyInfo?.url,
      proxyToken: hit.runtimeProxyInfo?.token,
      proxyTokenExpiresInSeconds: hit.runtimeProxyInfo?.tokenExpiresInSeconds,
      proxyTokenExpiresAt: Date.now() + Number(hit.runtimeProxyInfo?.tokenExpiresInSeconds ?? 3600) * 1000,
      // colab_local 的地址是随机回环端口，记录里已被抹成 null：由重建的桥重新给出。
      endpointUrl: record.endpointUrl ?? null,
      accountId: record.handle?.accountId ?? credentialAccount(await readCredentials()),
    }
    handle.usage = await ccuInfo(await this.#token()).then((info) => ({
      balance: info.currentBalance,
      rate: info.consumptionRateHourly,
      assignments: info.assignmentsCount,
    })).catch(() => null)
    this.lastHandle = handle
    rememberAssignment(this.ctx, handle)
    // 无论 WS 是否连上都要登记：后续 #beat 看到 socket 为空/已关闭会重连，
    // 否则重启后保活链路永远接不上。
    let socket = null
    if (handle.kernelId) {
      socket = new KernelSocket(this.#assignmentOf(handle), handle.kernelId, { log: this.log })
      await socket.connect({ retries: 2 }).catch(() => {})
    }
    this.sessions.set(endpoint, { socket, handle })
    // colab_local：重读 endpoint_file 拿端口，重建桥并登记。端口只有这一个真相源，
    // 不从记录里读（Worker 重启后端口会变）。失败就走 releaseRecord，不留僵尸会话。
    if (record.tunnelProvider === 'colab_local') {
      const payload = await readFileText(this.#assignmentOf(handle), ENDPOINT_FILE)
        .then((text) => JSON.parse(text))
        .catch(() => null)
      if (!payload || payload.provider !== 'colab_local') return null
      await this.#startLocalBridge(handle, payload, { signal: null, isCurrent: () => true })
    }
    return handle
  }

  /** 会话记录里的 Colab 实例释放（2b 实装恢复前的兜底）：只需要 assignment endpoint。 */
  async releaseRecord(record) {
    const endpoint = record?.handle?.assignmentEndpoint
    if (!endpoint) return false
    return (await this.teardown(null, { ...record.handle, assignmentEndpoint: endpoint }, { reason: 'restore_failed' })).ok
  }

  async #assertAccount(accountId) {
    if (accountId && credentialAccount(await readCredentials()) !== accountId) {
      throw new ProviderError('auth_required', '请登录创建此实例的 Google 账号后释放 Colab 实例')
    }
  }

  #cleanupFailureMessage() {
    if (this.lastCleanupIssue === 'account_mismatch') {
      return '请登录创建旧 Colab 实例的原 Google 账号并释放实例后再重试'
    }
    if (this.lastCleanupIssue === 'unconfirmed_request') {
      return '上次 Colab 申请状态尚未确认，请检查网络或到 Colab 网页确认无残留实例后重试'
    }
    return '旧 Colab 实例尚未释放，请检查网络或原账号后重试'
  }

  /** 启动前孤儿资源清理：只清理未登记到当前待恢复会话的残留 assignment。 */
  async cleanupOrphans({ session = null } = {}) {
    return this.cleanupAssignments({
      preserveEndpoint: session?.provider === 'colab' ? session.handle?.assignmentEndpoint : null,
    })
  }

  /** 启动时清理无恢复记录的 VM；每个实例独立记录，失败不会覆盖其它清理责任。 */
  async cleanupAssignments({ preserveEndpoint = null } = {}) {
    const records = await recordedAssignments(this.ctx)
    let ok = true
    let issue = null
    const markIssue = (next) => {
      ok = false
      // 优先级：账号不匹配 > 已有实例释放失败 > 申请状态未确认
      if (!issue || next === 'account_mismatch' || (next === 'unreleased_endpoint' && issue === 'unconfirmed_request')) {
        issue = next
      }
    }
    for (const record of records) {
      if (!record.cleanup && record.endpoint === preserveEndpoint) continue
      if (record.requestId) {
        try {
          await this.#assertAccount(record.accountId)
          const lookup = await lookupAssignment({
            token: await this.#token(),
            nbh: record.requestId,
            accelerator: record.accelerator,
            highRam: record.highRam,
          })
          if (lookup.status === 'unassigned') {
            this.log.info(`colab_assignment_not_created requestId=${record.requestId.slice(0, 8)}`)
            await forgetAssignment(this.ctx, record.requestId)
            continue
          }
          if (lookup.status !== 'assigned' || !lookup.assignment) {
            this.log.warn('colab_assignment_unconfirmed 请在 Colab 网页确认上次申请状态后重试')
            markIssue('unconfirmed_request')
            continue
          }
          const found = lookup.assignment
          if (found.endpoint === preserveEndpoint && records.some(item => item.endpoint === found.endpoint && !item.cleanup)) {
            await forgetAssignment(this.ctx, record.requestId)
            continue
          }
          const handle = { assignmentEndpoint: found.endpoint, accountId: record.accountId }
          rememberAssignment(this.ctx, handle, { cleanup: true })
          await forgetAssignment(this.ctx, record.requestId)
          if (!(await this.teardown(null, handle, { reason: 'uncertain_assignment' })).ok) markIssue('unreleased_endpoint')
        } catch (error) {
          if (error instanceof ProviderError && ['auth_required', 'credentials_invalid'].includes(error.code)) {
            markIssue('account_mismatch')
          } else {
            this.log.warn(`colab_assignment_lookup_failed detail=${error?.message ?? error}`)
            markIssue('unconfirmed_request')
          }
        }
        continue
      }
      const result = await this.teardown(null, {
        assignmentEndpoint: record.endpoint, kernelId: record.kernelId, accountId: record.accountId,
      }, { reason: 'recorded_cleanup' })
      if (!result.ok) {
        markIssue(result.detail?.includes('Google 账号') ? 'account_mismatch' : 'unreleased_endpoint')
      }
    }
    this.lastCleanupIssue = ok ? null : issue
    return ok
  }

  async readLogs(run, handle = {}) {
    const target = handle.assignmentEndpoint ? handle : this.lastHandle
    if (!target) return null
    const text = await readFileText(this.#assignmentOf(target), DAEMON_LOG).catch(() => null)
    return text ? text.slice(-4000) : null
  }
}

/** 工厂入口：与 server/providers/ 其余来源保持同一种注册形态。 */
export function createColabProvider(input = {}) {
  return new ColabProvider(input)
}

export default createColabProvider
