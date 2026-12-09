/**
 * 会话控制域：宿主状态派生、会话启停、换新实例重排、任务取消、环境探测与配额、
 * 打开产物目录。
 *
 * 依赖入参：{ t, host, ui, alive }。host 是宿主状态桥（state / error / refresh），
 * ui 提供 error 与 toast 通道，alive 是统一的卸载边界。
 * startSession 的 presetId 由组合层从表单取当前预设传入，避免与表单域循环依赖。
 */

import React from 'react'

import { TIMEOUTS } from '../../../shared/contract.js'

import {
  useCancelJobMutation,
  useQueueActionMutation,
  useRevealOutputMutation,
  useRunProbeMutation,
  useStartSessionMutation,
  useStopSessionMutation,
} from '../../query/useComputeMutations.ts'
import { normalizeError } from '../../query/errors.ts'
import { formatText } from '../../logic/format.js'
import { pendingJobsOf, stateJobs } from '../../logic/jobs.js'
import { probeOutcomeOf } from '../../logic/probe.js'
import { transportOf } from '../../logic/probe.js'
import {
  queuePolicyOf,
  queueRoundKeyOf,
  queueStalledMinutesOf,
} from '../../logic/queue.js'
import { computeStatusOf } from '../../logic/status.js'
import { updateOf } from '../../logic/update.js'

export function useSessionControl({ t, host, ui }) {
  const [probeReport, setProbeReport] = React.useState(null)
  const startMutation = useStartSessionMutation()
  const stopMutation = useStopSessionMutation()
  const cancelMutation = useCancelJobMutation()
  const revealMutation = useRevealOutputMutation()
  const probeMutation = useRunProbeMutation()
  const queueMutation = useQueueActionMutation()
  // 取消中的任务：mutation 是同步串行的，但每个 id 的「界面置灰」要单独记。
  const cancellingRef = React.useRef(new Set())
  const [, forceCancellingRender] = React.useReducer((n) => n + 1, 0)
  const cancellingIds = [...cancellingRef.current]

  const state = host.state
  const session = (state && state.session) || null
  // 访问方式只影响展示与失败归类：旧宿主 / 旧快照缺字段时按契约默认的 cli 处理。
  const kaggleTransport = transportOf(state)
  const sessionState = (session && session.state) || 'absent'
  // 待执行队列：第 1 个是真正在跑（或等云端）的任务，其余按提交顺序排队。
  // 进度文案、舞台与底部胶片条都按这个顺序取「当前任务」，排队任务才不会被误当成进行中。
  const pendingJobs = pendingJobsOf(state)
  const activeJob = pendingJobs[0] ?? null
  // 焦点任务：进行中优先，其次最近完成的，再次列表首个（历史任务的异常也要能出指引）。
  const focusedJob = activeJob || (state && state.lastJob) || stateJobs(state)[0] || null
  // 排队分级阈值来自 /state.queuePolicy；旧宿主不下发时用契约默认值兜底。
  const queuePolicy = queuePolicyOf(state)
  // 算力来源：设置值为准，旧宿主缺字段时回落到会话自带的来源；
  // 状态文案在 computeStatusOf 内部再按「会话事实优先」归一（见 sessionProviderOf）。
  const provider = (state && state.provider) || (session && session.provider) || ''
  // 云端展示状态（胶囊 / 状态条 / 弹层 / 对话页徽章共用）。
  // now 每次渲染取当前时刻：过渡态下 Studio 的 useNow 每秒触发重渲染，慢档提示会按时出现。
  const status = computeStatusOf(t, { session, provider, queuePolicy, now: Date.now() })
  // 插件自身版本提示：只在「npm 上有更高版本」时非空（数据由宿主检查并缓存）。
  const update = updateOf(state)
  // 排队轮次键：10 分钟横幅按它去重，重排（新 startedAt）后可再次触发。
  const queue = {
    ...(state?.queue ?? {}),
    policy: queuePolicy,
    level: status.queueLevel,
    waitMs: status.queueWaitMs,
    key: queueRoundKeyOf(session),
    stalledMinutes: queueStalledMinutesOf(queuePolicy),
  }

  // 任务离开活动队列（已取消/已完成）后撤掉本地「取消中」标记；
  // 只要 pendingJobs 没变化就不更新状态，避免每次宿主轮询都触发一次重渲染。
  const pendingJobsRef = React.useRef(pendingJobs)
  pendingJobsRef.current = pendingJobs
  const pendingJobIdsKey = pendingJobs.map((job) => job.id).join(',')
  React.useEffect(() => {
    void pendingJobIdsKey
    const activeIds = new Set(pendingJobsRef.current.map((job) => job.id))
    let changed = false
    for (const id of [...cancellingRef.current]) {
      if (!activeIds.has(id)) {
        cancellingRef.current.delete(id)
        changed = true
      }
    }
    if (changed) forceCancellingRender()
  }, [pendingJobIdsKey])

  // 宿主状态轮询失败：当前已有更具体的错误时保留它，否则借现有 error/指引通道提示；
  // 按 code+message 去重，避免每 10 秒把同一失败重复弹一遍。
  // 轮询恢复后要把这次网络错误撤掉——否则一张「Failed to fetch」卡片会一直挂在界面上。
  const hostErrorKeyRef = React.useRef('')
  const hostErrorCodeRef = React.useRef('')
  React.useEffect(() => {
    if (!host.error) {
      if (!hostErrorCodeRef.current) return
      const code = hostErrorCodeRef.current
      hostErrorKeyRef.current = ''
      hostErrorCodeRef.current = ''
      ui.setError((prev) => (prev && prev.code === code ? null : prev))
      return
    }
    const key = `${host.error.code}|${host.error.message ?? ''}`
    if (hostErrorKeyRef.current === key) return
    hostErrorKeyRef.current = key
    hostErrorCodeRef.current = host.error.code
    ui.setError((prev) => prev || { code: host.error.code, message: host.error.message ?? '' })
  }, [host.error, ui.setError])

  /**
   * 启动会话的公共请求：busy 或同一 tick 内重复点击都不再发请求；
   * options 原样交给资源层（forceNew / replace / variantId），旧宿主忽略未知字段即可。
   * 失败一律走现有 ui.fail 指引通道，客户端不吞错。
   */
  async function requestStart(presetId, options) {
    if (startMutation.isPending) return
    try {
      const data = await startMutation.mutateAsync({ presetId, options })
      if (data?.ok === false) {
        const error = data.session?.error
        ui.fail(error?.code || 'session_error', error?.message)
      } else ui.setError(null)
      host.refresh()
      return data?.ok !== false
    } catch (cause) {
      const failure = normalizeError(cause)
      ui.fail(failure.code, failure.message)
      host.refresh()
      return false
    }
  }

  /** 唤醒 / 接管当前会话（默认优先接管仍在排队或运行的原 Kernel）。 */
  function startSession(presetId, options = {}) {
    return requestStart(presetId, options)
  }

  /**
   * 换新实例重排：Host 删除排不上的旧 Kernel 并推送新 Kernel（forceNew + replace）。
   * options 里的 variantId 一并透传，重排后的实例仍按当前精度档选卡。
   * 旧 Host 不认识 replace 时只按普通启动处理，不产生额外错误提示。
   */
  function requeueSession(presetId, options = {}) {
    return requestStart(presetId, { ...options, forceNew: true, replace: true })
  }

  async function stopSession() {
    if (stopMutation.isPending) return
    try {
      await stopMutation.mutateAsync()
      host.refresh()
    } catch (cause) {
      const failure = normalizeError(cause)
      ui.fail(failure.code, failure.message)
      host.refresh()
    }
  }

  /**
   * 取消任务：queued / waiting-session 立即出队；running 合作式停止（当前这张画完后停）。
   * 失败走错误/指引通道并撤掉本地「取消中」标记，成功立刻刷新宿主快照。
   */
  async function cancelJob(id) {
    const target = typeof id === 'string' ? id.trim() : ''
    if (!target || cancellingRef.current.has(target)) return
    cancellingRef.current.add(target)
    forceCancellingRender()
    let data
    try {
      data = await cancelMutation.mutateAsync(target)
    } catch (cause) {
      cancellingRef.current.delete(target)
      forceCancellingRender()
      const failure = normalizeError(cause)
      ui.fail(failure.code, failure.message)
      return
    }
    const job = data.job
    const disposition = data.disposition
    // 任务在点击前已经收敛：不谎报「已取消」，刷新快照让卡片自然消失。
    if (disposition === 'already-finished') {
      host.refresh()
      return
    }
    const images = Array.isArray(job && job.output && job.output.images) ? job.output.images.length : 0
    const progressDone = Number(job && job.progress && job.progress.done)
    // 已经出完的图会保留：合作式停止时 output 还没落盘，已完成的张数在 progress.done 里。
    const kept = images > 0 ? images : Number.isFinite(progressDone) && progressDone > 0 ? Math.floor(progressDone) : 0
    if (kept > 0) ui.showToast(formatText(t('studio.toast.cancelPartial'), { done: kept }))
    else ui.showToast(t('studio.toast.cancelled'))
    host.refresh()
  }

  /** 在系统文件管理器里打开产物目录。 */
  async function openFolder() {
    try {
      await revealMutation.mutateAsync()
    } catch {
      ui.showToast(t('studio.toast.revealFailed'))
    }
  }

  async function runProbe(options = {}) {
    const silent = Boolean(options && options.silent)
    if (probeMutation.isPending) return
    // Host 的 /probe 会串行调用 kaggle CLI，首次检查约 20~30 秒；45 秒兜底，避免无限等待。
    const outcome = await probeMutation.mutateAsync({ timeoutMs: TIMEOUTS.clientProbeMs })
    if (!outcome.probe) {
      setProbeReport({ status: outcome.status, message: outcome.message, probe: null })
      if (!silent) {
        ui.showToast(outcome.status === 'timeout' ? t('studio.probe.timeout') : t('studio.probe.failed'))
      }
      return
    }
    const probeData = outcome.probe
    if (probeData.provider === 'colab') {
      const detail = Array.isArray(probeData.notes) && probeData.notes.length > 0 ? probeData.notes[0] : ''
      const ok = outcome.ok
      setProbeReport({ status: ok ? 'ok' : 'failed', message: detail, probe: probeData })
      if (!silent) {
        if (ok) ui.showToast(t('studio.probe.ok'))
        else if (probeData.auth && probeData.auth.errorCode === 'auth_required') ui.fail('auth_required', detail)
        else ui.showToast(t('studio.probe.failed'))
      }
      host.refresh()
      return
    }
    const resolved = probeOutcomeOf({ ok: outcome.ok, probe: outcome.probe }, { transport: kaggleTransport })
    if (resolved.ok) {
      setProbeReport({ status: 'ok', message: '', probe: resolved.probe })
      if (!silent) {
        if (ui.error && (ui.error.code === 'cli_missing' || ui.error.code === 'auth_required')) ui.setError(null)
        ui.showToast(t('studio.probe.ok'))
      }
    } else {
      setProbeReport({ status: 'failed', message: resolved.detail, probe: resolved.probe })
      if (!silent) {
        if (resolved.code === 'cli_missing' || resolved.code === 'auth_required') {
          ui.fail(resolved.code, resolved.detail)
        } else {
          ui.showToast(t('studio.probe.failed'))
        }
      }
    }
    host.refresh()
  }

  return {
    session,
    sessionState,
    kaggleTransport,
    status,
    queue,
    update,
    pendingJobs,
    activeJob,
    focusedJob,
    quota: (state && state.probe && state.probe.quota) || null,
    probe: (state && state.probe) || null,
    probeAt: (state && state.probeAt) || 0,
    colabUsage: (state && state.colabUsage) || null,
    colabUsageAt: (state && state.colabUsageAt) || 0,
    colabProbe: (state && state.colabProbe) || null,
    // 私有 Worker 脱敏摘要（endpointUrl + tokenConfigured），顶栏展示连接目标用。
    worker: (state && state.privateWorker) || null,
    busy: startMutation.isPending ? 'start' : stopMutation.isPending ? 'stop' : '',
    probing: probeMutation.isPending,
    probeReport,
    startSession,
    requeueSession,
    stopSession,
    cancelJob,
    queueAction: async (kind, body) => {
      let data
      try {
        data = await queueMutation.mutateAsync({ kind, body })
      } catch (cause) {
        const failure = normalizeError(cause)
        ui.fail(failure.code, failure.message)
        return false
      }
      if (data.rejected.length) ui.fail(data.rejected[0].code, data.rejected[0].message)
      await host.refresh()
      return true
    },
    cancellingIds,
    runProbe,
    silentProbe: () => runProbe({ silent: true }),
    openFolder,
  }
}
