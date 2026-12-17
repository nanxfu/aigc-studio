/**
 * 健康与 Kernel 状态监视器（Health Monitor）：从 `SessionManager` 拆出的心跳探活、
 * 掉线恢复窗口续期、ready 失联判定与 Kernel 状态轮询协作器。
 */

import { TIMEOUTS } from '../../shared/contract.js'
import { instanceLostMessage, isWorkerProvider } from '../providers/index.js'
import { logText } from '../redact.js'
import { remoteBootFailureCode, sessionPolicyOf } from '../providers/provider.js'
import { fetchHealth } from '../remote.js'
import { decideReadyHealthLoss, describeHealthPhase, isKernelEnded, remoteErrorCodeOf } from './health.js'
import { formatDuration, isoNow, normalizeTunnelProvider } from './state.js'

/** 把 `/health` 里的设备、模型与隧道通道写进快照（不涉及 token）。 */
export function applyHealthDetails(mgr, health) {
  mgr.session.lastProbeAt = isoNow()
  // 协议 v2 能力位：只保存对象形态，旧 daemon 缺字段时显式清空，避免沿用上一次会话的
  // binary/SSE 能力去请求一个不支持的远端。
  mgr.remoteCapabilities =
    health?.capabilities && typeof health.capabilities === 'object' ? health.capabilities : null
  mgr.executionEnvironment = health?.execution_environment && typeof health.execution_environment === 'object'
    ? structuredClone(health.execution_environment) : null
  if (health?.device) mgr.session.device = health.device
  if (health?.device_count != null) mgr.session.deviceCount = health.device_count
  // 显存总量（MB）：/health.hardware.vram_total_mb 是协议 v2 的设备规格字段；
  // 旧 daemon 没有时保持 null，看板按「未知」展示，不做推断。
  const vramTotal = Number(health?.hardware?.vram_total_mb)
  if (Number.isFinite(vramTotal) && vramTotal > 0) mgr.session.vramTotalMb = Math.round(vramTotal)
  if (health?.model_id) mgr.session.modelId = health.model_id
  if (health?.idle_timeout_sec) mgr.session.idleTimeoutSec = health.idle_timeout_sec
  // 远端空闲倒计时（M3.4）：只接受有限数字，异常值不覆盖上一次有效值。
  if (health?.idle_seconds != null) {
    const idleSeconds = Number(health.idle_seconds)
    if (Number.isFinite(idleSeconds)) mgr.session.idleSeconds = idleSeconds
  }
  if (health?.tunnel_provider !== undefined) {
    mgr.session.tunnelProvider = normalizeTunnelProvider(health.tunnel_provider)
  }
}

/** 依据 `/health` 的 phase 推进会话状态，并在进入 ready 时切换轮询节奏。 */
export function applyHealthState(mgr, health) {
  if (health?.phase === 'ready') {
    mgr.reconnectAttempts = 0
    if (mgr.session.state !== 'ready') {
      mgr.session.readyAt = mgr.session.readyAt ?? isoNow()
      mgr.transition('ready', { phase: null })
      mgr.session.detail = '就绪'
      mgr.clearTimers()
      mgr.every(() => mgr.pollHealth(), mgr.options.healthyIntervalMs)
      // 保留 Kernel 状态轮询：daemon 空闲退出 / 平台回收后，这是唯一能证明
      // 会话已经结束的信号；没有它 UI 会一直显示「在线」而每张图都失败。
      // Worker 型没有 Kernel，连接状态已由 /health 心跳覆盖。
      if (!isWorkerProvider(mgr.provider.id)) {
        mgr.every(() => mgr.pollKernelStatus(), mgr.options.kernelPollMs)
      }
    }
    return
  }

  if (health?.phase === 'error') {
    const policy = sessionPolicyOf(mgr.provider)
    const fallbackCode = policy.unknownHealthErrorCode || 'remote_error'
    const rawCode = remoteErrorCodeOf(health?.last_error_code)
    const resolvedCode = rawCode === 'remote_error' && fallbackCode !== 'remote_error' ? fallbackCode : rawCode
    mgr.session.detail = describeHealthPhase(health)
    mgr.fail(resolvedCode, `远端进入错误状态：${String(health?.last_error ?? '未知').slice(0, 700)}`)
    return
  }

  mgr.transition('warming', { phase: 'warm' })
  mgr.session.detail = describeHealthPhase(health)
}

/**
 * 恢复窗口续期：确认 Kernel 仍 RUNNING 时续一轮。
 *
 * @returns {boolean} true=已续期；false=不在恢复期或续期轮数用尽
 */
function renewRecoveryWindow(mgr) {
  if (!mgr.recoveringFromReady || mgr.recoveryStartedAt === 0) return false
  if (mgr.recoveryRenewals >= mgr.options.recoveryMaxRenewals) return false
  mgr.recoveryRenewals += 1
  mgr.recoveryStartedAt = Date.now()
  mgr.log.info(
    `recovery_renewed attempt=${mgr.recoveryRenewals}/${mgr.options.recoveryMaxRenewals} ` +
      `kernelStatus=${mgr.session.kernelStatus ?? 'unknown'}`,
  )
  return true
}

/** 执行一次 `/health` 检查并驱动健康/掉线状态推进。 */
export async function checkHealth(mgr) {
  if (mgr.disposed || !mgr.session.endpointUrl) return
  const policy = sessionPolicyOf(mgr.provider)
  if (!mgr.session.readyAt && policy.enforceRemoteStartTimeout &&
    mgr.session.remoteStartedAt > 0 && Date.now() - mgr.session.remoteStartedAt > mgr.options.remoteStartTimeoutMs) {
    const stage = mgr.session.lastRemoteStage || 'none'
    const hbAt = Number(mgr.session.lastRemoteHeartbeatAt) || 0
    const hbText = hbAt > 0 ? `，距上次心跳 ${Math.round((Date.now() - hbAt) / 1000)} 秒` : ''
    mgr.fail('remote_start_timeout', `远端已启动，但安装依赖或加载模型超时（最后阶段：${stage}${hbText}）；请查看远端日志后重试`)
    return
  }
  const epoch = mgr.epoch
  let health
  try {
    health = await fetchHealth(mgr.session.endpointUrl, mgr.secret.token, undefined, mgr.ctx)
    if (!mgr.canPoll(epoch)) return
    mgr.healthMisses = 0
    mgr.healthLossStartedAt = 0
    mgr.healthEpoch += 1
    mgr.failedTunnelEndpoints?.delete(mgr.session.endpointUrl)
    mgr.recoveringFromReady = false
    mgr.recoveryStartedAt = 0
    mgr.recoveryRenewals = 0
    mgr.recoveryBeganAt = 0
  } catch (error) {
    if (!mgr.canPoll(epoch)) return
    // 心跳失败是预期内的网络事件，按 debug 记录，避免代理抖动时刷屏。
    mgr.log.debug('健康检查失败', logText(error?.message ?? error, 200))
    mgr.healthMisses += 1
    if (policy.warmingLossRecoverable && mgr.session.readyAt) {
      // 下载、CPU 卸载推理和网关切换都可能暂时阻塞 /health。按失联时长恢复，
      // 不以几次快速重试判死，更不能在 warming 时退回冷启动/reallocate 路径。
      mgr.healthLossStartedAt ||= Date.now()
      mgr.session.detail = policy.heartbeatLostDetail
      if (mgr.healthMisses >= TIMEOUTS.readyHealthMissesBeforeCheck) {
        void handleReadyHealthLoss(mgr, epoch, mgr.healthEpoch)
      }
      return
    }
    if (mgr.session.state === 'ready') {
      // ready 之后心跳丢失不能只改文案：先确认 Kernel 是否还活着，
      // 再决定「重取隧道地址」还是「判定会话结束」（否则 UI 会一直显示在线）。
      if (mgr.healthMisses >= TIMEOUTS.readyHealthMissesBeforeCheck) {
        mgr.log.warn(
          `ready_heartbeat_lost misses=${mgr.healthMisses} kernelStatus=${mgr.session.kernelStatus ?? 'unknown'}，开始确认会话状态`,
        )
        void handleReadyHealthLoss(mgr, epoch, mgr.healthEpoch)
      } else {
        mgr.session.detail = '远端心跳丢失，正在确认会话状态'
      }
      return
    }
    if (mgr.recoveringFromReady) {
      // 从 ready 失联恢复出来的连接仍握手失败：只要 Kernel 仍 RUNNING，Kernel 状态
      // 轮询就会持续续期恢复窗口，续期用尽才判定会话失效。
      if (mgr.recoveryWindowExpired()) {
        mgr.log.warn(
          `recovery_handshake_timeout renewals=${mgr.recoveryRenewals}/${mgr.options.recoveryMaxRenewals} ` +
            `elapsedMs=${Date.now() - mgr.recoveryBeganAt} kernelStatus=${mgr.session.kernelStatus ?? 'unknown'}`,
        )
        mgr.fail(
          'health_failed',
          `重新获取隧道地址后仍无法握手，且恢复窗口续期已用尽（已等待 ` +
            `${formatDuration(Date.now() - mgr.recoveryBeganAt)}，Kernel 状态 ` +
            `${mgr.session.kernelStatus ?? '未知'}），请点「唤醒」重试`,
        )
        return
      }
      mgr.session.detail = '重新获取隧道地址后仍在重试握手'
    } else if (mgr.healthMisses >= policy.maxHealthMissesBeforeReconnect) {
      // 隧道可能重建：记录当前失效地址冷却时间，回到等待上报状态重新取地址。
      // Vast SSH 隧道 ConnectTimeout=15s 且容器 Worker 启动需数秒，给足 10 次（~25s）避免 12s 误判打断。
      const lostUrl = mgr.session.endpointUrl
      if (lostUrl && mgr.failedTunnelEndpoints) {
        const prev = mgr.failedTunnelEndpoints.get(lostUrl)?.count || 0
        const nextCount = prev + 1
        const cooldownMs = Math.min(45000, 10000 * nextCount)
        mgr.failedTunnelEndpoints.set(lostUrl, { count: nextCount, nextRetryAt: Date.now() + cooldownMs })
      }
      mgr.log.warn(
        `tunnel_lost misses=${mgr.healthMisses} kernelStatus=${mgr.session.kernelStatus ?? 'unknown'}，重新会合隧道地址`,
      )
      mgr.healthMisses = 0
      mgr.session.endpointUrl = null
      mgr.transition('connecting', { phase: 'tunnel' })
      mgr.session.detail = '隧道失联，正在重新获取地址'
      mgr.watch()
    } else if (mgr.healthMisses >= 3) {
      mgr.session.detail = '远端心跳丢失，正在重连'
    }
    return
  }

  const wasReady = mgr.session.state === 'ready'
  applyHealthDetails(mgr, health)
  applyHealthState(mgr, health)
  // 进入 ready 是关键节点（轮询节奏切换），立即落盘；其余信息按 60s 节流。
  if (mgr.session.state === 'ready' && !wasReady) mgr.persistSession({ force: true })
  else if (mgr.session.state !== 'error') mgr.persistSession()
}

/**
 * ready 阶段连续心跳失败后的恢复决策执行：
 *  - Kernel 已结束（COMPLETE / ERROR / CANCEL_ACKNOWLEDGED）→ 立刻结束会话；
 *  - Kernel 仍 RUNNING → 认为隧道可能重建，清空 endpointUrl 回会合点重取一次；
 *  - 重新会合后再失败 → health_failed，不再无限抖动。
 */
export async function handleReadyHealthLoss(mgr, expectedEpoch = mgr.epoch, healthToken = mgr.healthEpoch) {
  if (mgr.livenessCheck) return mgr.livenessCheck
  const epoch = expectedEpoch
  const policy = sessionPolicyOf(mgr.provider)
  const recoverable = () => mgr.session.state === 'ready'
    || (policy.warmingLossRecoverable && mgr.session.state === 'warming' && Boolean(mgr.session.readyAt))
  if (!mgr.canPoll(epoch) || !recoverable() || healthToken !== mgr.healthEpoch) return null
  mgr.livenessCheck = (async () => {
    try {
      const kernelId = mgr.session.kernelId
      const result = await mgr.provider.checkAlive(mgr, mgr.handle).catch((error) => {
        mgr.log.debug('查询实例状态失败（按未知处理）', logText(error?.message ?? error, 200))
        return null
      })
      // 恢复竞态守卫：若等待期间 checkHealth() 已恢复 /health（healthEpoch 递增），禁止拆掉已恢复会话。
      if (!mgr.canPoll(epoch) || !recoverable() || healthToken !== mgr.healthEpoch) return
      // 实例已被回收（Kaggle Kernel 删除 / Colab assignment 消失）：没有可恢复的对象，
      // 直接按会话结束收敛，不要再去会合点空等。
      if (result && result.alive === false) {
        mgr.log.warn(`provider_instance_gone kernelId=${kernelId ?? 'none'} provider=${mgr.provider.id}`)
        if (isWorkerProvider(mgr.provider.id)) {
          // 长驻 Worker 没有「实例被回收」这一说：连不上或 Token 失效都是连接层问题，
          // 用 worker_unreachable / worker_unauthorized 让界面给出可执行的修复动作。
          const code = result.status === 'worker_unauthorized' ? 'worker_unauthorized' : 'worker_unreachable'
          const message = code === 'worker_unauthorized'
            ? policy.unauthorizedMessage
            : instanceLostMessage(mgr.provider.id)
          mgr.fail(code, message)
          return
        }
        mgr.fail('session_ended', instanceLostMessage(mgr.provider.id))
        return
      }
      const status = result?.status ?? null
      if (status) {
        mgr.session.kernelStatus = status
        mgr.persistSession()
      }

      // Worker 型：地址固定，没有「回会合点重新取地址」这一步。心跳丢失只做两件事：
      // 继续按 tick 重试 /health，连续失败到上限后判 health_failed。
      // 若 checkAlive 已经确认不可达（alive:false），上面已按 session_ended 收敛。
      if (isWorkerProvider(mgr.provider.id)) {
        if (result?.endpointUrl && result.endpointUrl !== mgr.session.endpointUrl) {
          mgr.healthLossStartedAt ||= Date.now()
          const lostForMs = Date.now() - mgr.healthLossStartedAt
          if (lostForMs < mgr.options.recoveryTimeoutMs) {
            mgr.log.info(`worker_endpoint_updated provider=${mgr.provider.id} endpoint=${result.endpointUrl}`)
            mgr.session.endpointUrl = result.endpointUrl
            mgr.persistSession({ force: true })
            mgr.healthMisses = 0
            mgr.reconnectAttempts = 0
            mgr.session.detail = '远端隧道已重建，正在恢复心跳'
            mgr.startHealthLoop()
            return
          }
        }
        if (policy.recoveryMode === 'window') {
          const label = policy.workerLabel
          mgr.healthLossStartedAt ||= Date.now()
          const lostForMs = Date.now() - mgr.healthLossStartedAt
          if (lostForMs >= mgr.options.recoveryTimeoutMs) {
            mgr.log.warn(`${mgr.provider.id}_heartbeat_timeout elapsedMs=${lostForMs} status=${status ?? 'unknown'}`)
            mgr.fail('health_failed', `${label} Worker 连续 ${formatDuration(lostForMs)} 无法连接` +
              `（实例状态 ${status ?? '未知'}），恢复窗口已用尽，正在释放实例；请重新连接`)
            return
          }
          mgr.healthMisses = 0
          mgr.session.detail = `${label} Worker 暂时失联（${status ?? '状态未知'}），正在等待恢复`
          mgr.startHealthLoop()
          return
        }
        mgr.reconnectAttempts += 1
        if (mgr.reconnectAttempts > TIMEOUTS.reconnectMaxAttempts) {
          mgr.log.warn(`worker_heartbeat_giveup attempts=${mgr.reconnectAttempts} status=${status ?? 'unknown'}`)
          mgr.fail(
            'health_failed',
            policy.warmingLossRecoverable
              ? `${policy.workerLabel} Worker 心跳连续丢失：容器可能被抢占或网关仍在切换；请点「连接」重新创建实例`
              : `私有 Worker 心跳连续丢失（地址仍为 ${mgr.session.endpointUrl ?? '未知'}）：请检查 Worker 日志与网络后点「连接」重试`,
          )
          return
        }
        mgr.healthMisses = 0
        mgr.session.detail = policy.heartbeatLostRetryDetail
        mgr.startHealthLoop()
        return
      }

      const action = decideReadyHealthLoss(status, mgr.reconnectAttempts, TIMEOUTS.reconnectMaxAttempts)
      if (action === 'ended') {
        const logs = await mgr.provider.logs(kernelId).catch((error) => {
          mgr.log.debug('拉取 Kernel 日志失败（只影响结束原因文案）', logText(error?.message ?? error, 200))
          return null
        })
        if (!mgr.canPoll(epoch) || mgr.session.state !== 'ready' || healthToken !== mgr.healthEpoch) return
        mgr.log.warn(`kernel_ended status=${status ?? 'unknown'} reconnectAttempts=${mgr.reconnectAttempts}`)
        const tail = logs?.tail ? `\n${logs.tail.slice(-400)}` : ''
        if (status === 'ERROR') {
          mgr.fail('remote_start_failed', `Kernel 已结束（ERROR），远端异常退出${tail}`, { logsTail: logs?.tail })
        } else {
          mgr.fail('session_ended', `Kernel 已结束（${status}），点「唤醒」可重新启动会话${tail}`, {
            logsTail: logs?.tail,
          })
        }
        return
      }
      if (action === 'giveUp') {
        mgr.log.warn(`heartbeat_giveup status=${status ?? 'unknown'} reconnectAttempts=${mgr.reconnectAttempts}`)
        mgr.fail(
          'health_failed',
          `远端心跳连续丢失，且 Kernel 状态为 ${status ?? '未知'}；隧道可能已失效，请点「唤醒」重试`,
        )
        return
      }
      mgr.reconnectAttempts += 1
      mgr.healthMisses = 0
      mgr.recoveringFromReady = true
      // 新一轮恢复：重置续期窗口与已经等待的总时长（后续靠 Kernel 状态轮询续期）。
      mgr.recoveryStartedAt = Date.now()
      mgr.recoveryRenewals = 0
      mgr.recoveryBeganAt = mgr.recoveryStartedAt
      mgr.session.endpointUrl = null
      mgr.log.warn(
        `tunnel_reconnect attempt=${mgr.reconnectAttempts} kernelStatus=${status ?? 'unknown'}，重新会合隧道地址`,
      )
      mgr.transition('connecting', { phase: 'tunnel' })
      mgr.session.detail = '远端心跳丢失，正在重新获取隧道地址'
      mgr.watch()
    } finally {
      mgr.livenessCheck = null
    }
  })()
  return mgr.livenessCheck
}

/** 轮询一次 Kaggle Kernel 状态并驱动结束判定或恢复窗口续期。 */
export async function checkKernelStatus(mgr) {
  if (mgr.disposed || !mgr.session.kernelId) return
  const epoch = mgr.epoch
  const kernelId = mgr.session.kernelId
  const result = await mgr.provider.status(kernelId).catch((error) => {
    mgr.log.debug('轮询 Kernel 状态失败（下一拍重试）', logText(error?.message ?? error, 200))
    return null
  })
  if (!mgr.canPoll(epoch)) return
  // Kernel 已不存在（删除 / 被平台回收）：按会话结束收敛，不再无限重试状态查询。
  if (result?.missing) {
    mgr.log.warn(`kernel_missing kernelId=${kernelId} state=${mgr.session.state}`)
    mgr.fail('session_ended', 'Kernel 已不存在（可能已被删除或回收），点「唤醒」可重新启动会话')
    return
  }
  if (!result?.ok) return
  if (result.status && result.status !== mgr.session.kernelStatus) {
    mgr.log.debug(`kernel_status ${mgr.session.kernelStatus ?? 'null'} -> ${result.status}`)
    mgr.session.kernelStatus = result.status
    if (result.status === 'RUNNING') mgr.session.remoteStartedAt = Date.now()
    // Kernel 状态是恢复时判断「要不要清理远端」的关键依据，变化时按节流落盘。
    mgr.persistSession()
  }

  // 恢复期向 Kaggle 确认 Kernel 仍 RUNNING：续期恢复窗口，隧道重建稍久也不判死。
  if (mgr.recoveringFromReady && result.status === 'RUNNING') renewRecoveryWindow(mgr)

  if (!isKernelEnded(result.status)) return

  const logs = await mgr.provider.logs(kernelId).catch((error) => {
    mgr.log.debug('拉取 Kernel 日志失败（只影响结束原因文案）', logText(error?.message ?? error, 200))
    return null
  })
  if (!mgr.canPoll(epoch)) return
  mgr.log.warn(`kernel_ended status=${result.status} state=${mgr.session.state}`)

  const tail = logs?.tail ? `\n${logs.tail.slice(-400)}` : ''
  // ready 状态下结束通常是空闲退出或远端崩溃；其余阶段结束说明启动没成功。
  if (result.status !== 'ERROR' && mgr.session.state === 'ready') {
    mgr.fail('session_ended', `Kernel 已结束（${result.status}），点「唤醒」可重新启动会话${tail}`, {
      logsTail: logs?.tail,
    })
  } else {
    mgr.fail(remoteBootFailureCode(null, logs?.tail), `Kernel 已结束（${result.status}）${tail}`, { logsTail: logs?.tail })
  }
}
