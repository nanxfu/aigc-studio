/**
 * 远端算力 Provider 契约：把「向某个平台申请 GPU、拿到推理地址、保活、释放」收敛成一个接口。
 *
 * 为什么需要这一层：会话状态机（`lib/session.js`）里原本混着 Kaggle 的 kernel 推送、
 * ntfy 会合、Kernel 状态轮询与关机通知。这些动作的**时序**是通用的，**实现**却完全是
 * 平台细节。Colab 的申请方式、会合通道、保活手段都不同，只有把它们挡在接口后面，
 * 状态机才不必为第二个平台再加一套分支。
 *
 * 设计约束（写在这里是为了让后续实现不再重复讨论）：
 *  1. **单拍非阻塞**：`pollEndpoint` / `checkAlive` 每次只做一次探测，未就绪返回 null 或
 *     `{ alive:false }`，由 `SessionManager.every()` 决定节奏。provider 内部不得自建定时器
 *     —— 否则 stop/dispose 换代时无法确定性掐断，Colab 会留下空烧 CCU 的心跳。
 *  2. **abort 即释放**：`run.signal` 触发 abort 或调用 `teardown()` 时，provider 必须立即
 *     关闭自己持有的长连接（Colab 的 Kernel WebSocket、隧道进程句柄），不能等下一次轮询。
 *  3. **句柄可序列化**：`provision` 返回的 handle 会进入会话记录，必须是纯数据。
 *     token 不进 handle（由 SessionManager 单独保管/落盘）。
 *  4. **失败只抛 ProviderError**：code 使用契约登记的阶段错误码，状态机据此写错误态；
 *     provider 不直接改会话状态。
 */

import { PROVIDERS } from '../../shared/contract.js'

/**
 * 会话失败码：状态机据此写 error 状态，客户端按 `error.code.*` 文案展示。
 *
 * M3.0 新增 worker 型失败码（M3.1 起由私有 Worker 真正抛出）：
 *  - worker_unreachable：地址不通 / DNS / 拒绝，用户检查地址、容器、防火墙、SSH 隧道；
 *  - worker_unauthorized：Token 缺失或错误；
 *  - protocol_mismatch：Host↔Worker 协议主版本不一致，升级 Worker 或客户端；
 *  - capability_missing：Worker 缺少所需工具/加载器；
 *  - artifact_failed：二进制产物下载或哈希校验失败（可重试）。
 */
export const PROVIDER_ERROR_CODES = [
  'auth_required',
  'credentials_invalid',
  'api_rate_limited',
  'quota_exceeded',
  'provider_network_error',
  'instance_allocation_failed',
  'script_build_failed',
  'script_push_failed',
  'slug_conflict',
  'remote_start_failed',
  'remote_start_timeout',
  'dependency_install_failed',
  'dependency_install_timeout',
  'cleanup_failed',
  'tunnel_unreachable',
  'missing_runtime',
  'model_load_failed',
  'sd_server_crash',
  'model_unregistered',
  'insufficient_disk',
  'disk_probe_failed',
  'gpu_not_detected',
  'device_probe_failed',
  'path_permission_denied',
  'push_failed',
  'gpu_unavailable',
  'queue_timeout',
  'tunnel_timeout',
  'health_failed',
  'remote_error',
  'session_ended',
  'worker_unreachable',
  'worker_unauthorized',
  'protocol_mismatch',
  'capability_missing',
  'local_model_missing',
  'artifact_failed',
]

/** 瞬态推送/建机错误：允许短退避重试；鉴权、配额、脚本构建、确定性参数错误绝不重试。 */
const RETRYABLE_PUSH_CODES = new Set([
  'api_rate_limited',
  'provider_network_error',
  'instance_allocation_failed',
])

export function isRetryablePushError(code, context = null) {
  if (typeof code !== 'string') return false
  if (RETRYABLE_PUSH_CODES.has(code)) return true
  if (code === 'script_push_failed' && context) {
    const status = Number(context.status ?? context.code)
    if (Number.isFinite(status) && status >= 500 && status <= 599) return true
    const text = [context.output, context.body, context.message].filter(Boolean).join(' ')
    if (/(\b5\d\d\b|temporar(?:y|ily)|unavailable|bad gateway|gateway timeout|socket hang up|econnreset|try again)/i.test(text)) {
      return true
    }
  }
  return false
}

/** Classify control-plane failures without sending their text to telemetry. */
export function providerFailureCode(error, fallback = 'remote_start_failed') {
  if (['auth_required', 'credentials_invalid', 'provider_network_error', 'slug_conflict'].includes(error?.code)) return error.code
  const text = [error?.body, error?.output, error?.message].filter(Boolean).join(' ') || String(error ?? '')
  const status = Number(error?.status ?? error?.code)
  if (status === 409 || /slug.*(?:conflict|already|exist)|kernel.*already exists|duplicate.*slug/i.test(text)) return 'slug_conflict'
  if (status === 429 || /rate.?limit|too many requests/i.test(text)) return 'api_rate_limited'
  if (status === 412) return 'instance_allocation_failed'
  if (/quota|resource.?exhausted|insufficient.*(?:credit|balance)|配额|权益/i.test(text)) return 'quota_exceeded'
  if (error?.authFailed || status === 401 || status === 403 || /unauthorized|invalid.grant|invalid.*(?:token|credential)|authentication failed/i.test(text)) return 'credentials_invalid'
  if (error?.code === 'ENOENT' || /no module named|command not found|not recognized as|找不到.*(?:kaggle|python)|未安装.*(?:kaggle|python)/i.test(text)) return 'missing_runtime'
  if (/fetch failed|network|ENOTFOUND|ECONN|ETIMEDOUT|timeout|timed out/i.test(text)) return 'provider_network_error'
  return fallback
}

/** Keep registered remote boot causes; unknown payloads identify the boot stage. */
export function remoteBootFailureCode(code, message = '') {
  if (code === 'tunnel_failed') return 'tunnel_timeout'
  if (code === 'unauthorized') return 'credentials_invalid'
  if (code === 'remote_error' || code === 'push_failed') return providerFailureCode({ message }, 'remote_start_failed')
  if (['load_failed', 'model_gated', 'oom', 'gpu_unavailable', 'dependency_install_failed', 'dependency_install_timeout', ...PROVIDER_ERROR_CODES].includes(code)) return code
  return providerFailureCode({ message }, 'remote_start_failed')
}

export function classifyPushErrorKind(code, context = null) {
  const status = Number(context?.failureStatus ?? context?.status ?? context?.code)
  const rawKind = String(context?.errorKind || '').trim()
  if (rawKind) return rawKind.slice(0, 32)
  if (Number.isFinite(status) && status >= 400 && status <= 599) {
    if (status === 401) return 'http_401'
    if (status === 403) return 'http_403'
    if (status === 404) return 'http_404'
    if (status === 409) return 'http_409'
    if (status === 429) return 'http_429'
    if (status >= 500) return 'http_5xx'
    return `http_${status}`
  }
  const text = [context?.output, context?.body, context?.message].filter(Boolean).join(' ')
  if (/timeout|timed out|ETIMEDOUT/i.test(text)) return 'network_timeout'
  if (/fetch failed|network|ENOTFOUND|ECONN|socket hang up/i.test(text)) return 'network_error'
  if (/Kernel push error:/i.test(text)) return 'body_error'
  if (code === 'credentials_invalid') return 'auth_rejected'
  if (code === 'slug_conflict') return 'slug_conflict'
  if (code === 'api_rate_limited') return 'http_429'
  return 'unknown'
}

export class ProviderError extends Error {
  /**
   * @param {string} code 失败码（见 PROVIDER_ERROR_CODES；内部还使用 'stale'）
   * @param {string} message 给用户看的原因
   * @param {{ logsTail?: string | null, kernelId?: string | null, cause?: unknown,
   *           detailCode?: string | null, httpStatus?: number | null }} [context]
   */
  constructor(code, message, { logsTail = null, kernelId = null, cause = null, detailCode = null, httpStatus = null } = {}) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    this.logsTail = logsTail
    this.kernelId = kernelId
    this.cause = cause
    this.detailCode = typeof detailCode === 'string' && detailCode.trim() ? detailCode.trim().slice(0, 64) : null
    this.httpStatus = Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null
  }
}

/**
 * Provider 接口（仅作文档与静态检查用；实现见 ./kaggle.js）。
 *
 * @typedef {object} ComputeProvider
 * @property {'kaggle' | 'colab' | 'salad' | 'private-worker' | 'local-gpu' | 'cloud-api'} id
 * @property {(run: object, options: object) => Promise<object>} provision
 *   申请算力并启动远端 daemon，返回可序列化 handle。
 * @property {(run: object, handle: object) => Promise<{ endpointUrl: string } | null>} pollEndpoint
 *   单拍非阻塞：拿到地址返回 `{ endpointUrl }`，未就绪返回 null。
 * @property {(run: object, handle: object) => Promise<{ alive: boolean, status?: string | null, missing?: boolean, queued?: boolean }>} checkAlive
 * @property {(run: object, handle: object) => Promise<{ ok: boolean, detail?: string }>} keepAlive
 *   只做一次保活动作（Colab：WS beat / TFE ping / 令牌续期）；无保活概念的平台返回 ok。
 * @property {(run: object, handle: object, context?: object) => Promise<{ ok: boolean, detail?: string }>} teardown
 *   释放算力与长连接；必须幂等，重复调用不报错。
 * @property {(record: object) => Promise<boolean | null>} cleanupPending
 *   重启补清理：只凭落盘记录释放上一次进程留下的实例，不依赖会话状态机。
 * @property {(run: object, handle: object, options?: object) => Promise<string | null>} readLogs
 *   可选能力；不支持时返回 null。
 * @property {(result: object, context: { phase: 'abandon'|'stop' }) => object | null} [releaseFailure]
 *   释放未确认时由 provider 给出是否中止切换、展示文案与错误码。
 * @property {object} [sessionLabels] 状态机展示文案（provisioning / handshake / waitingEndpoint / stopped*）。
 * @property {(record: object) => object | null} [handleFromRecord] 从会话记录恢复 provider 私有句柄。
 * @property {(manager: object, handle: object) => Promise<void>} [cleanupRejectedProvision]
 *   启动作废后由 provider 释放已经申请到的实例。
 */

/**
 * 记录属于哪个 provider。
 *
 * v1 记录（M1/M2）没有 `provider` 字段或只有 colab，一律按已知来源归一；
 * v2 记录的 `provider` 已在读取时校验过（未知来源整条记录判无效），这里不会猜成 Kaggle。
 */
/** 会话状态机与健康监视器读取的默认策略（由各 Provider 声明覆盖，公共层不再硬编码平台 ID）。 */
export const DEFAULT_SESSION_POLICY = Object.freeze({
  handlesShutdownInTeardown: false,
  startsBootImmediately: false,
  ownsProvisionTimeout: false,
  autoRequeueOnQueueTimeout: false,
  provisionTimeoutCode: 'queue_timeout',
  unknownHealthErrorCode: 'remote_error',
  enforceRemoteStartTimeout: false,
  warmingLossRecoverable: false,
  maxHealthMissesBeforeReconnect: 5,
  recoveryMode: 'attempts',
  restorePolicy: 'rendezvous',
  workerLabel: '私有',
  heartbeatLostDetail: '远端心跳丢失，正在确认会话状态',
  heartbeatLostRetryDetail: '私有 Worker 心跳丢失，正在重试',
  unauthorizedMessage: '私有 Worker 鉴权失败：请在设置里重新填写 Token 后点「连接」重试',
})

/**
 * 归一化 Provider 的会话策略位：
 *  - 真实 Provider 通过 `provider.sessionPolicy` 自声明；
 *  - 离线单测注入轻量替身（未声明 `sessionPolicy`）时，按契约 `kind` 与历史默认兜底。
 */
export function sessionPolicyOf(provider) {
  const id = typeof provider?.id === 'string' ? provider.id : ''
  const kind = PROVIDERS[id]?.kind ?? provider?.kind ?? 'notebook'
  const legacyDefaults = kind === 'notebook'
    ? {
        enforceRemoteStartTimeout: true,
        restorePolicy: id === 'colab' ? 'attach' : 'rendezvous',
        ...(id === 'kaggle' ? { handlesShutdownInTeardown: true, ownsProvisionTimeout: true, autoRequeueOnQueueTimeout: true } : {}),
        ...(id === 'colab' ? { startsBootImmediately: true, provisionTimeoutCode: 'remote_start_timeout' } : {}),
      }
    : kind === 'cloud-api'
      ? { restorePolicy: 'skip' }
      : {
          restorePolicy: id === 'local-gpu'
            ? 'skip'
            : id === 'vast'
              ? 'destroy'
              : id === 'salad'
                ? 'worker-ephemeral'
                : 'worker-persistent',
          ...(id === 'salad'
            ? {
                warmingLossRecoverable: true,
                recoveryMode: 'window',
                workerLabel: 'Salad',
                heartbeatLostDetail: 'Salad Worker 心跳丢失，正在确认容器状态并重试',
                heartbeatLostRetryDetail: 'Salad Worker 心跳丢失，正在重试',
                unauthorizedMessage: 'Salad Worker 鉴权失败：容器已创建但 Token 不匹配，请停止后重新连接',
              }
            : {}),
          ...(id === 'vast' ? { maxHealthMissesBeforeReconnect: 10, recoveryMode: 'window', workerLabel: 'Vast' } : {}),
          ...(id === 'local-gpu' ? { handlesShutdownInTeardown: true, workerLabel: '本机 GPU', unknownHealthErrorCode: 'sd_server_crash' } : {}),
        }
  const declared = provider?.sessionPolicy && typeof provider.sessionPolicy === 'object' ? provider.sessionPolicy : null
  return {
    ...DEFAULT_SESSION_POLICY,
    ...legacyDefaults,
    ...(declared ?? {}),
  }
}

export function providerIdOf(record) {
  const id = record?.provider
  return typeof id === 'string' && Object.hasOwn(PROVIDERS, id) ? id : 'kaggle'
}
