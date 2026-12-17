/**
 * 会话状态的形状与状态写入规则（SessionManager 的数据层）。
 *
 * 边界：只放「会话快照长什么样、怎么做拷贝、失败状态怎么写」这类纯数据逻辑；
 * 不放定时器、不放 I/O、不 import 任何宿主服务。
 *
 * 字段仍直接挂在 SessionManager 实例上（`createSessionFields` 由构造器 Object.assign 进去）：
 * 既有测试断言 `session.timers` / `session.kernelFolder` / `session.stoppedByUser` 等字段，
 * 改成访问器会改变对象形状，因此保持「字段在实例上、定义在模块里」。
 */

import { PROTOCOL, PROVIDER_IDS, SETTINGS } from '../../shared/contract.js'

const TUNNEL_PROVIDERS = new Set(PROTOCOL.daemon.tunnelProviders)

/** 视为「正在跑的会话状态」；start() 命中时直接返回当前快照。 */
export const ACTIVE_STATES = new Set(['provisioning', 'connecting', 'warming', 'ready', 'stopping'])

export function isoNow() {
  return new Date().toISOString()
}

/** ready 事件 / /health 上报的隧道提供方；不在契约取值域内一律按 null 处理。 */
export function normalizeTunnelProvider(value) {
  return typeof value === 'string' && TUNNEL_PROVIDERS.has(value) ? value : null
}

/** 把毫秒时长格式化成给用户看的文案（45 分钟 / 90 秒）。 */
export function formatDuration(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000))
  return seconds < 90 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`
}

/** 空会话快照（字段顺序保持不变；idleTimeoutSec / idleSeconds 来自会话配置与远端心跳）。 */
export function emptySession(options = {}) {
  return {
    state: 'absent',
    phase: null,
    detail: null,
    provisionProgress: null,
    presetId: null,
    kernelId: null,
    kernelUrl: null,
    kernelStatus: null,
    endpointUrl: null,
    device: null,
    deviceCount: null,
    // 最近一次 /health 上报的显存总量（MB），供性能账本记录设备规格。
    vramTotalMb: null,
    // 按时计费算力源（如 Vast.ai）的当前实例小时单价（USD/h），其他来源为 null。
    hourlyCost: null,
    // 本轮启动计时起点（进入 provisioning 的第一拍）与「已写过 session 埋点」标记：
    // 每轮 start 都会整体替换 session，因此天然随轮次重置（见 session.js 的 emitSessionTrace）。
    provisionStartedAt: 0,
    remoteStartedAt: 0,
    attemptId: null,
    provisionAttempt: 1,
    maxProvisionAttempts: 1,
    lastRemoteStage: null,
    lastRemoteHeartbeatAt: 0,
    sessionTraceEmitted: false,
    modelId: null,
    tunnelProvider: null,
    startedAt: null,
    readyAt: null,
    lastProbeAt: null,
    idleTimeoutSec: options.idleTimeoutSec,
    // 远端 /health 上报的「已空闲秒数」（M3.4 倒计时展示）；未上报过时为 null。
    idleSeconds: null,
    // 算力来源：顶栏据此切换展示（Colab 显示 CCU 余额，Kaggle 显示每周配额，
    // Worker 型显示连接状态）。取值域来自契约的已知来源表，未知值回退默认来源。
    provider: PROVIDER_IDS.includes(options.provider) ? options.provider : SETTINGS.defaultProvider,
    // Colab 账户级用量：{ balance, rate, assignments }，由 provider 保活时顺带刷新。
    providerUsage: null,
    error: null,
  }
}

/** 对外快照：浅拷贝 + error 深拷贝，调用方改不到内部状态。 */
export function snapshotOf(session) {
  const value = { ...session }
  value.error = session.error ? { ...session.error } : null
  value.provisionProgress = session.provisionProgress ? { ...session.provisionProgress } : null
  if (session.runtimePlan) value.runtimePlan = { ...session.runtimePlan }
  return value
}

/** SessionManager 的实例字段初始值。 */
export function createSessionFields(options) {
  return {
    timers: new Set(),
    kernelFolder: null,
    secret: { token: null, topic: null },
    session: emptySession(options),
    starting: null,
    startingEpoch: null,
    // 启动代次：start / stop / dispose 递增，用于作废在飞的异步流程。
    epoch: 0,
    // 用户主动 stop 后置位，直到用户再次 start（面板「唤起」）才清除。
    // JobQueue 据此拒绝为排队任务自动拉起新的 Kernel。
    stoppedByUser: false,
    // 本地会话记录的异步写入链与节流时间（见 ./persistence.js）；
    // disposeCleanup 是卸载时的收尾承诺（补清理记录落盘 + 本地记录清理），仅测试等待用。
    persistChain: Promise.resolve(),
    lastPersistAt: 0,
    disposeCleanup: null,
    restoring: null,
    healthMisses: 0,
    healthLossStartedAt: 0,
    reconnectAttempts: 0,
    livenessCheck: null,
    recoveringFromReady: false,
    recoveryStartedAt: 0,
    // 恢复窗口续期：每次向 Kaggle 确认 Kernel 仍 RUNNING 续一轮（见 session.js 的
    // renewRecoveryWindow）；recoveryBeganAt 记录整段恢复的起点，用于失败文案。
    recoveryRenewals: 0,
    recoveryBeganAt: 0,
    requeueing: false,
    disposed: false,
  }
}

/** 写入失败状态：文本截断规则与 error 结构保持不变。 */
export function writeFailure(session, code, message) {
  const text = String(message ?? '未知错误')
  session.state = 'error'
  session.phase = null
  session.detail = text.split('\n')[0].slice(0, 200)
  session.error = { code, message: text.slice(0, 800) }
}
