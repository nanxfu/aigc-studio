
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LIMITS, MESH3D, OUTPAINT_ENGINE, SPATIAL3DGS, UPSCALE, VIDEO, WORKSHOP } from '../../shared/contract.js'
import { hiresFixBaseSize } from '../../shared/hires-fix.js'
import { applyLoraTriggerPrompt, } from '../../shared/game-styles.js'
import { cloudPresetOfConfig, imageApiVendorOf, } from '../../shared/image-providers.js'
import { generateCloudImage } from '../image-api.js'
import { saveJobOutput } from '../output.js'
import { resolveOutputPath, } from '../paths.js'
import { LANE_CONCURRENCY, TERMINAL_STATUS, dependenciesReady, laneOf, pickNext, isTransientError, runtimeAffinityOf } from './scheduler.js'
import { presetById } from '../presets.js'
import { resolveHostRuntimePlan, runtimePlanIdentity, runtimePlanRequestOf } from '../runtime-plans.js'
import { isCloudApiProvider, } from '../providers/index.js'
import { logText } from '../redact.js'
import { cancelRemoteJob, submitGenerate, } from '../remote.js'
import { generateCloudVideo as requestCloudVideo, probeMp4Size } from '../video-api.js'
import { JobCancelled, describeJobError, errorKind, isCancellation, isoNow } from './errors.js'
import {
  resolveControlPayload as loadControlPayload,
  resolveReferenceImagesPayload as loadReferenceImagesPayload,
  resolveReferencePayload as loadReferencePayload,
} from './reference-loader.js'
import { WORKSHOP_TOOLS, loraWireSpec, normalizeMesh3dResults, normalizeSpatial3dgsResults, normalizeVideoResults, normalizeWorkshopResults, providerGateOf, SESSION_STAGE, sessionStateOf, usesPresetTool } from './protocol.js'
import { emitRunTrace, jobSignalOf, traceMetricsOf } from './progress.js'


function localGpuModelKey(job) {
  return `${job?.presetId ?? ''}::${job?.variantId ?? ''}`
}

function needsLocalGpuPreparation(queue, job) {
  return laneOf(job) === 'local-gpu'
    && usesPresetTool(job?.tool ?? 'generate')
    && typeof queue.options.prepareLocalGpuModel === 'function'
}

function isLocalGpuJobReady(queue, job) {
  if (!needsLocalGpuPreparation(queue, job)) return true
  if (job._localModelPrepared === true) return true
  if (typeof queue.options.isLocalGpuModelReady === 'function') {
    return Boolean(queue.options.isLocalGpuModelReady(job.presetId, job.variantId, job))
  }
  return false
}

function scheduleLocalGpuPreparations(queue) {
  const now = Date.now()
  const preparingKeys = new Set(
    queue.pending
      .filter(job => needsLocalGpuPreparation(queue, job) && job.preparationController)
      .map(localGpuModelKey),
  )
  for (const job of queue.pending) {
    if (!needsLocalGpuPreparation(queue, job) || job.status !== 'queued') continue
    if ((job.retryAt && job.retryAt > now) || !dependenciesReady(job, queue.jobs)) continue
    if (isLocalGpuJobReady(queue, job)) continue
    const key = localGpuModelKey(job)
    if (preparingKeys.has(key)) continue
    preparingKeys.add(key)
    void prepareLocalGpuJob(queue, job)
  }
}

async function prepareLocalGpuJob(queue, job) {
  const controller = new AbortController()
  const prepStartedAt = Date.now()
  job.preparationController = controller
  job.status = 'waiting-session'
  job.stage = '准备本机模型'
  job.modelPreparation = { phase: 'checking', downloadedBytes: 0, totalBytes: 0 }
  queue.changed()
  try {
    await queue.options.prepareLocalGpuModel(job.presetId, job.variantId, {
      job,
      signal: AbortSignal.any([controller.signal, queue.abortController.signal]),
      onProgress: progress => {
        if (job.cancelRequested || queue.disposed) return
        job.modelPreparation = progress
        queue.changed()
      },
    })
    if (queue.disposed || job.cancelRequested || job.status === 'cancelled') return
    delete job.preparationController
    delete job.modelPreparation
    const modelKey = localGpuModelKey(job)
    job._localModelPrepared = true
    job.prepareMs = (Number.isFinite(job.prepareMs) ? job.prepareMs : 0) + Math.max(0, Date.now() - prepStartedAt)
    job.preparedAt = isoNow()
    job.status = 'queued'
    job.stage = '排队中'
    for (const peer of queue.pending) {
      if (peer !== job && needsLocalGpuPreparation(queue, peer) && localGpuModelKey(peer) === modelKey) {
        peer._localModelPrepared = true
      }
    }
    queue.changed()
    void queue.runNext('local-gpu')
  } catch (error) {
    delete job.preparationController
    delete job.modelPreparation
    if (queue.disposed || job.cancelRequested || job.status === 'cancelled') return
    const modelKey = localGpuModelKey(job)
    const preparedError = describeJobError(error, queue.session.snapshot(), {
      started: false,
      stoppedByUser: queue.session.stoppedByUser === true,
    })
    const failedPeers = [
      job,
      ...queue.pending.filter(
        (peer) =>
          peer !== job &&
          peer.status === 'queued' &&
          needsLocalGpuPreparation(queue, peer) &&
          localGpuModelKey(peer) === modelKey,
      ),
    ]
    const finishedAt = isoNow()
    for (const target of failedPeers) {
      target.status = 'failed'
      target.stage = '失败'
      target.finishedAt = finishedAt
      target.error = { ...preparedError }
      queue.dropFromPending(target)
      try {
        const metrics = traceMetricsOf(target, [], { startedAt: null })
        if (metrics) emitRunTrace(queue, target, metrics, 'failed')
      } catch {}
      queue.log.warn(
        `job_failed jobId=${target.id} code=${target.error.code} promptLen=${target.params.prompt.length} message=${logText(target.error.message)}`,
      )
      queue.wakeWaiters(target.id)
    }
    queue.cascadeDependencies()
    queue.trim()
    queue.changed({ immediate: true })
    void queue.runNext('local-gpu')
  } finally {
    delete job.preparationController
    delete job.modelPreparation
  }
}

export async function runNext(queue, targetLane) {
  if (queue.disposed || queue.staging || queue.paused || queue.suppressDispatch || queue.pending.length === 0) return
  queue.cascadeDependencies()
  for (const lane of targetLane ? [targetLane] : Object.keys(LANE_CONCURRENCY)) {
    if (lane === 'local-gpu' && queue.options.prepareLocalGpuModel) {
      scheduleLocalGpuPreparations(queue)
    }
    const active = queue.runningByLane.get(lane)
    while (active.size < LANE_CONCURRENCY[lane] && !queue.paused && !queue.disposed) {
      const session = queue.options.getSessionForLane?.(lane) ?? queue.primarySession
      const job = pickNext(queue.pending, lane, { jobs: queue.jobs, affinityBatching: queue.affinityBatching,
        session: session.snapshot?.(), previous: queue.previousByLane.get(lane),
        isLocalModelReady: lane === 'local-gpu' && queue.options.prepareLocalGpuModel
          ? candidate => isLocalGpuJobReady(queue, candidate)
          : null })
      if (!job) break
      queue.dropFromPending(job)
      active.add(job)
      void queue.executionContext.run({ session }, () => queue.executeJob(job))
    }
  }
  queue.changed()
}


export async function executeJob(queue, job) {
  let retrying = false

  try {
    queue.bindInput(job)
    // 每个 running 任务一份独立的取消控制器：云厂商取消直接 abort 在途 HTTP；
    // 本机 / 支持 /cancel 的 Worker 在取消受理后 abort 轮询，尽快释放串行槽位。
    job.abortController = new AbortController()
    await queue.runJob(job)
  } catch (error) {
    // 取消路径的收尾在 runJob / cancel() 内完成，这里绝不能把已取消的任务改成 failed：
    // waiting-session 的取消会让 cancel() 先改状态、runJob 稍后才退出，此时 job 已是终态。
    if (job.status === 'cancelled') {
      job.sessionState = sessionStateOf(queue.session)
    } else {
      job.status = 'failed'
      job.stage = '失败'
      job.finishedAt = isoNow()
      job.error = describeJobError(error, queue.session.snapshot(), {
        started: Boolean(job.startedAt),
        stoppedByUser: queue.session.stoppedByUser === true,
      })
      const failure = job.error
      if (!queue.disposed && !job.cancelRequested && job.attempt < job.maxAttempts && isTransientError({ ...job.error, status: error?.status ?? error?.statusCode })) {
        job.attempt += 1
        job.status = 'queued'
        job.stage = `瞬态异常，自动重试中 (${job.attempt}/${job.maxAttempts})`
        job.finishedAt = null
        job.error = null
        job.retryAt = Date.now() + (queue.options.retryDelaysMs?.[job.attempt - 2] ?? (job.attempt === 2 ? 2000 : 5000))
        // Partial results are already durable. Resume the remaining range using a distinct idempotency key.
        const kept = job.output?.images?.length ?? 0
        job.retryKept = kept
        retrying = true
        queue.pending.unshift(job)
        const timer = setTimeout(() => {
          queue.retryTimers.delete(timer)
          delete job.retryAt
          void queue.runNext()
        }, Math.max(0, job.retryAt - Date.now()))
        timer.unref?.()
        queue.retryTimers.add(timer)
      }
      if (retrying) {
        queue.log.info(`job_retry jobId=${job.id} code=${failure.code} attempt=${job.attempt}/${job.maxAttempts}`)
      } else {
        // 性能账本：只有最终失败才记（瞬态重试在上面的分支已跳过），
        // 手动关机折叠出的 stopped 单独记为 canceled，与看板状态口径一致。
        try {
          const metrics = traceMetricsOf(job, [], { startedAt: job.startedAt ? Date.parse(job.startedAt) : null })
          if (metrics) emitRunTrace(queue, job, metrics, failure.code === 'stopped' ? 'canceled' : 'failed')
        } catch {}
        // 用户手动关机会把底层 session_absent / session_timeout 折叠成 stopped：
        // 单独记一条 canceled_by_stop，便于在 Host 日志里区分「关机取消」和「真实失败」。
        if (failure.code === 'stopped') {
          queue.log.warn(`canceled_by_stop jobId=${job.id} promptLen=${job.params.prompt.length}`)
        } else {
          const elapsedBase = job.startedAt ? Date.parse(job.startedAt) : Date.parse(job.createdAt ?? '')
          queue.options.onJobTelemetry?.('generate_fail', {
            tool: job.tool ?? 'generate',
            provider: job.provider ?? '',
            presetId: job.presetId ?? '',
            errorCode: failure.code ?? 'unknown',
            elapsedMs: Number.isFinite(elapsedBase) ? Math.max(0, Date.now() - elapsedBase) : 0,
            source: job.source ?? 'studio',
          })
        }
        queue.log.warn(
          `job_failed jobId=${job.id} code=${failure.code} promptLen=${job.params.prompt.length} message=${logText(failure.message)}`,
        )
      }
    }
  } finally {
    if (TERMINAL_STATUS.has(job.status)) delete job.preview
    // Finish per-attempt cleanup before making the slot available again.
    await queue.cleanupArtifacts(job)
    delete job.abortController
    delete job.cancelInFlight
    delete job.partialResults
    delete job.remoteJobId
    // 守卫：cancel() 可能已经释放槽位并启动了下一个任务，此时 queue.running 不再属于本任务，
    // 不能在这里清掉别人的占位。
    queue.runningByLane.get(laneOf(job)).delete(job)
    if (job.status === 'done') {
      queue.previousByLane.set(laneOf(job), {
        provider: job.provider,
        presetId: job.presetId,
        variantId: job.variantId,
        ...runtimeAffinityOf(job),
      })
    }
    // 收尾路径统一唤醒等待者：正常路径此时已是终态；dispose / 异常路径也返回当前快照，
    // 不把 waitFor 调用方挂死。放在 runNext 里而不是 runJob 内，保证成功与失败只有一处接管。
    queue.cascadeDependencies()
    queue.trim()
    if (TERMINAL_STATUS.has(job.status)) {
      delete job.retryAt
      delete job.retryKept
    }
    queue.changed({ immediate: true })
    if (!retrying) queue.wakeWaiters(job.id)
    if (!queue.disposed) void queue.runNext()
  }
}


export async function runJob(queue, job) {
  let startedAt = null
  try {
    if (laneOf(job) === 'remote-gpu') {
      if (queue.releasingAutoSession) await queue.releasingAutoSession
      if (queue.startingSession) await queue.startingSession
    }
    if (job.cancelRequested) throw new JobCancelled()

    if ((WORKSHOP_TOOLS.includes(job.tool) || job.tool === SPATIAL3DGS.op) && job.execution === 'local') {
      await queue.runLocalWorkshop(job)
      return
    }

    const desiredProvider = job.provider
    if (job.runtimePlan && !job.runtimePlan.compatibilityOnly && queue.options.inspectRuntimeEnvironment) {
      const environment = await queue.options.inspectRuntimeEnvironment(desiredProvider, presetById(job.presetId))
      if (job.cancelRequested) throw new JobCancelled()
      const runtimePreset = presetById(job.presetId)
      const runtimeBase = job.params.hiresFix
        ? hiresFixBaseSize(job.params.width, job.params.height, {
            scale: job.params.hiresFix.scale,
            step: runtimePreset.sizeStep,
            min: runtimePreset.executionSizeRange?.min ?? runtimePreset.sizeRange?.min ?? LIMITS.width.min,
            max: Math.min(
              runtimePreset.executionSizeRange?.max ?? runtimePreset.sizeRange?.max ?? LIMITS.width.max,
              LIMITS.width.max,
            ),
            maxPixels: runtimePreset.executionSizeRange?.maxPixels
              ?? runtimePreset.sizeRange?.maxPixels
              ?? LIMITS.size.maxPixels,
          })
        : null
      const checked = resolveHostRuntimePlan(runtimePreset, {
        ...runtimePlanRequestOf({
          ...job.params,
          ...(runtimeBase ? { width: runtimeBase.width, height: runtimeBase.height } : {}),
          tool: job.tool,
          reference: job.reference,
          references: job.references,
        }),
        generationTier: job.runtimePlan.generationTier,
      }, desiredProvider, environment)
      if (!checked.ok) throw Object.assign(new Error(checked.message), { code: checked.code })
      if (checked.binding.planDigest !== job.runtimePlan.planDigest) throw Object.assign(new Error('当前环境已不满足排队时固定的方案，请重新准备后提交'), { code: 'invalid_request' })
    }
    if (job.cancelRequested) throw new JobCancelled()
    const cloud = isCloudApiProvider(desiredProvider)
    if (desiredProvider === 'local-gpu' && usesPresetTool(job.tool ?? 'generate') && queue.options.prepareLocalGpuModel) {
      const controller = new AbortController()
      job.preparationController = controller
      job.status = 'waiting-session'
      job.stage = '准备本机模型'
      job.modelPreparation = { phase: 'checking', downloadedBytes: 0, totalBytes: 0 }
      queue.changed()
      try {
        await queue.options.prepareLocalGpuModel(job.presetId, job.variantId, {
          job,
          signal: AbortSignal.any([controller.signal, queue.abortController.signal]),
          onProgress: progress => {
            if (job.cancelRequested || queue.disposed) return
            job.modelPreparation = progress
            queue.changed()
          },
        })
      } finally {
        delete job.preparationController
        delete job.modelPreparation
      }
      if (job.cancelRequested) throw new JobCancelled()
    }
    if (usesPresetTool(job.tool ?? 'generate') && desiredProvider) {
      const localGpuPresets = typeof queue.options.getLocalGpuPresets === 'function'
        ? queue.options.getLocalGpuPresets()
        : []
      const gate = providerGateOf(presetById(job.presetId), desiredProvider, { localGpuPresets })
      if (gate) throw Object.assign(new Error(gate.message), { code: gate.code })
    }

    if (cloud) {
      // 商业生图 API 走无状态 HTTPS 请求：无需唤醒或打断后台正在运行的 Colab / Kaggle GPU 会话。
      job.sessionState = 'ready'
    } else {
      const startTrackedSession = async (presetId, opts) => {
        if (queue.startingSession) await queue.startingSession
        if (job.cancelRequested) throw new JobCancelled()
        const startPromise = Promise.resolve(queue.session.start(presetId, opts))
        const tracked = startPromise.catch(() => {}).finally(() => {
          if (queue.startingSession === tracked) queue.startingSession = null
        })
        queue.startingSession = tracked
        await startPromise
      }
      if (queue.session.isReady) {
        // 队列串行执行；只有当前任务已结束、轮到新任务时才按它入队时的来源换源。
        const activeProvider = queue.session.snapshot()?.provider
        if (desiredProvider && activeProvider && desiredProvider !== activeProvider) {
          queue.log.info(`session_provider_switch jobId=${job.id} from=${activeProvider} to=${desiredProvider}`)
          job.status = 'waiting-session'
          job.stage = '准备远端会话'
          await startTrackedSession(job.presetId, {
            initiator: WORKSHOP_TOOLS.includes(job.tool) || job.tool === MESH3D.op || job.tool === SPATIAL3DGS.op ? 'workshop-job' : 'job',
            provider: job.provider,
            variantId: job.variantId,
            runtimePlanBinding: job.runtimePlan,
            vastSelection: job.vastSelection ?? null,
            saladSelection: job.saladSelection ?? null,
          })
          if (job.cancelRequested) throw new JobCancelled()
          job.sessionState = queue.session.snapshot().state
          await queue.waitSessionReady(job)
        } else {
          job.sessionState = 'ready'
        }
      } else {
        job.status = 'waiting-session'
        job.stage = '准备远端会话'
        const waitStartedAt = Date.now()
        queue.log.info(
          `wait_session_start jobId=${job.id} autoStart=${job.autoStart !== false} promptLen=${job.params.prompt.length}`,
        )
        try {
          // 用户手动「关机」后，关机前已在排队的旧任务不得自动把 Kernel 拉起来（否则关机按钮形同虚设）；
          // 但用户在关机之后主动新提交的任务（带 wakeIfStopped 或 Vast 选机确认）允许直接唤醒算力。
          const stoppedAt = Number(queue.session.stoppedByUserAt) || 0
          const submittedAfterStop = !stoppedAt || (Number(job.submittedAtMs) || 0) >= stoppedAt
          if (queue.session.stoppedByUser === true && !(job.wakeIfStopped === true && submittedAfterStop)) {
            throw Object.assign(
              new Error('会话已被手动关闭，未自动启动新的 Kernel；请先在面板点「唤醒」后再试'),
              { code: 'stopped' },
            )
          }
          if (job.autoStart) {
            await startTrackedSession(job.presetId, {
              initiator: WORKSHOP_TOOLS.includes(job.tool) || job.tool === MESH3D.op || job.tool === SPATIAL3DGS.op ? 'workshop-job' : 'job',
              provider: job.provider,
              variantId: job.variantId,
              runtimePlanBinding: job.runtimePlan,
              vastSelection: job.vastSelection ?? null,
              saladSelection: job.saladSelection ?? null,
            })
            // start() 可能耗时（推送 Kernel）；返回后立刻检查取消标记，别再进入等待循环。
            if (job.cancelRequested) throw new JobCancelled()
          }
          job.sessionState = queue.session.snapshot().state
          await queue.waitSessionReady(job)
          queue.log.info(
            `wait_session_done jobId=${job.id} elapsedMs=${Date.now() - waitStartedAt} state=${sessionStateOf(queue.session)}`,
          )
        } catch (error) {
          if (isCancellation(error)) {
            queue.log.info(`wait_session_cancelled jobId=${job.id} elapsedMs=${Date.now() - waitStartedAt}`)
          } else {
            queue.log.warn(
              `wait_session_done jobId=${job.id} elapsedMs=${Date.now() - waitStartedAt} ` +
                `state=${sessionStateOf(queue.session)} code=${errorKind(error)} message=${logText(error?.message)}`,
            )
          }
          throw error
        }
      }

      // 等待中的旧会话刚进入 ready 也要检查，避免只覆盖入队时已经 ready 的情况。
      if (usesPresetTool(job.tool ?? 'generate') && queue.session.needsReplacementFor?.(job.presetId, {
        provider: desiredProvider, variantId: job.variantId,
      })) {
        queue.log.info(`session_resources_upgrade jobId=${job.id} provider=${desiredProvider} presetId=${job.presetId}`)
        job.status = 'waiting-session'
        job.stage = '正在为新模型调整容器资源'
        await queue.session.start(job.presetId, {
          initiator: 'job', provider: desiredProvider, variantId: job.variantId,
          runtimePlanBinding: job.runtimePlan, replace: true,
          vastSelection: job.vastSelection ?? null,
          saladSelection: job.saladSelection ?? null,
        })
        if (job.cancelRequested) throw new JobCancelled()
        await queue.waitSessionReady(job)
      }
      const { endpoint, token } = queue.session.connection()
      if (!endpoint || !token) {
        throw Object.assign(new Error('远端连接不可用'), { code: 'session_absent' })
      }
      if (!cloud && (WORKSHOP_TOOLS.includes(job.tool) || job.tool === MESH3D.op || job.tool === SPATIAL3DGS.op)) {
        await queue.session.markWorkshopUse?.()
      }
    }

    // 出处快照：任务可能在会话切换来源前后执行，落盘时以「真正出图的那次来源」为准。
    queue.captureProvenance(job, { cloud })
    if (job.runtimePlan) job.executionEnvironment = queue.session.executionEnvironment ? structuredClone(queue.session.executionEnvironment) : null
    if (usesPresetTool(job.tool ?? 'generate') && job.provider) {
      const localGpuPresets = typeof queue.options.getLocalGpuPresets === 'function'
        ? queue.options.getLocalGpuPresets()
        : []
      const gate = providerGateOf(presetById(job.presetId), job.provider, { localGpuPresets })
      if (gate) throw Object.assign(new Error(gate.message), { code: gate.code })
    }
    if (job.quantizationScheme && !queue.remoteSupportsQuantization(job.quantizationScheme)) {
      throw Object.assign(
        new Error(
          `远端 Worker 不支持 ${job.quantizationScheme} 精度档：请升级 Worker 镜像或切回满血 BF16`,
        ),
        { code: 'invalid_request' },
      )
    }
    startedAt = Date.now()
    job.status = 'running'
    job.stage = '生成中'
    job.startedAt = isoNow()

    // 远端载荷构造与传输都在本队列的 generate 里，远端协议细节不进路由层。
    const generateStartedAt = Date.now()
    queue.log.info(
      `remote_generate_start jobId=${job.id} tool=${job.tool ?? 'generate'} presetId=${job.presetId} ` +
        `provider=${job.provider ?? 'unknown'} device=${job.device ?? 'unknown'} ` +
        `count=${job.params.count} timeoutMs=${queue.generationBudgetMs(job)}`,
    )
    let generated
    try {
      generated = cloud ? await queue.generateCloud(job) : await queue.generate(job)
    } catch (error) {
      if (isCancellation(error)) {
        queue.log.info(
          `remote_generate_cancelled jobId=${job.id} tool=${job.tool ?? 'generate'} elapsedMs=${Date.now() - generateStartedAt}`,
        )
      } else {
        queue.log.warn(
          `remote_generate_failed jobId=${job.id} tool=${job.tool ?? 'generate'} elapsedMs=${Date.now() - generateStartedAt} ` +
            `count=${job.params.count} code=${errorKind(error)} message=${logText(error?.message)}`,
        )
      }
      throw error
    }
    const { results, modelId } = generated
    queue.log.info(
      `remote_generate_done jobId=${job.id} tool=${job.tool ?? 'generate'} elapsedMs=${Date.now() - generateStartedAt} ` +
        `images=${results.length} cancelled=${generated.cancelled === true}`,
    )

    if (generated.cancelled) {
      await queue.finalizeCancelled(job, { startedAt, results, modelId })
      return
    }
    await queue.persistResult(job, results, { startedAt, modelId })
    queue.log.info(
      `job_done jobId=${job.id} seconds=${job.seconds} images=${job.output?.images?.length ?? results.length}`,
    )
  } catch (error) {
    if (!isCancellation(error)) throw error
    // 取消失败在中途时，已完成的张数挂在 job.partialResults 上；收尾照常落盘。
    await queue.finalizeCancelled(job, {
      startedAt,
      results: Array.isArray(job.partialResults) ? job.partialResults : [],
    })
  }
}


export async function runLocalWorkshop(queue, job) {
  const localEngine = queue.options.localWorkshop
    ?? (job.tool === WORKSHOP.pbr.op ? queue.options.localPbr : null)
  if (typeof localEngine?.run !== 'function') {
    throw Object.assign(new Error('本机 CUDA 执行器不可用，请切换云端。'), { code: 'invalid_request' })
  }
  const controller = new AbortController()
  job.localAbortController = controller
  const signal = AbortSignal.any([controller.signal, queue.abortController.signal])
  job.status = 'running'
  job.localStage = 'loading'
  const label = job.tool === SPATIAL3DGS.op
    ? '3D 高斯视差'
    : job.tool === WORKSHOP.cutout.op
      ? '抠图'
      : job.tool === WORKSHOP.depth.op
        ? '深度'
        : job.tool === WORKSHOP.relight.op
          ? '重打光'
          : '材质拆解'
  job.stage = `准备本机${label}`
  job.startedAt = isoNow()
  job.deviceCount = 1
  job.sessionState = 'ready'
  const startedAt = Date.now()
  let tempSourceDir = null
  try {
    let sourceAbsolute = null
    if (job.reference?.path) {
      const source = await resolveOutputPath(queue.ctx, job.reference.path)
      if (!source) throw Object.assign(new Error('源图不存在'), { code: 'invalid_path' })
      sourceAbsolute = source.absolute
    } else if (typeof job.reference?.imageB64 === 'string' && job.reference.imageB64) {
      tempSourceDir = await mkdtemp(join(tmpdir(), 'aigc-local-src-'))
      sourceAbsolute = join(tempSourceDir, 'input.png')
      await writeFile(sourceAbsolute, Buffer.from(job.reference.imageB64, 'base64'))
    } else {
      throw Object.assign(new Error('源图不存在'), { code: 'invalid_path' })
    }
    const generated = await localEngine.run({
      op: job.tool,
      model: job.tool === SPATIAL3DGS.op
        ? (job.spatial3dgsModel ?? job.presetId ?? SPATIAL3DGS.defaultModel)
        : (job.workshopModel ?? job.presetId),
      sourcePath: sourceAbsolute,
      steps: job.workshopSteps,
      options: job.tool === SPATIAL3DGS.op
        ? {
            format: job.spatial3dgsFormat || SPATIAL3DGS.defaultFormat,
            precision: job.spatial3dgsPrecision || SPATIAL3DGS.defaultPrecision,
          }
        : job.workshopOptions,
      signal,
      onEvent(event) {
        job.localStage = event.stage === 'inferring' ? 'running' : 'loading'
        job.stage = event.stage === 'inferring' ? `本机${label}中` : `准备本机${label}`
      },
    })
    if (job.cancelRequested || queue.disposed) throw new JobCancelled()
    job.device = generated.device ?? null
    const results = job.tool === SPATIAL3DGS.op
      ? normalizeSpatial3dgsResults(generated.results)
      : normalizeWorkshopResults(generated.results, job.tool, {
          ldi: job.workshopOptions?.ldi === true,
        })
    await queue.persistResult(job, results, { startedAt, modelId: generated.modelId })
  } catch (error) {
    if (signal.aborted || isCancellation(error)) {
      await queue.finalizeCancelled(job, { startedAt, results: [] })
    } else throw error
  } finally {
    if (tempSourceDir) await rm(tempSourceDir, { recursive: true, force: true }).catch(() => {})
    delete job.localAbortController
  }
}


export async function waitSessionReady(queue, job) {
  const deadline = Date.now() + queue.options.sessionWaitMs
  const pollMs = Math.max(5, Number(queue.options.sessionPollMs) || 1000)
  // 只跟随任务入队时的来源；查看/保存其他来源不迁移已有任务。
  let lastSwitchedTo = null
  while (true) {
    if (queue.disposed) throw Object.assign(new Error('插件已卸载'), { code: 'disposed' })
    if (job.cancelRequested) throw new JobCancelled()
    const snapshot = queue.session.snapshot()
    const state = snapshot?.state ?? 'unknown'
    const desiredProvider = job.provider
    if (
      job.autoStart !== false
      && desiredProvider
      && snapshot?.provider
      && snapshot.provider !== desiredProvider
      && lastSwitchedTo !== desiredProvider
    ) {
      lastSwitchedTo = desiredProvider
      queue.log.info(
        `wait_session_provider_switch jobId=${job.id} from=${snapshot.provider} to=${desiredProvider}`,
      )
      await queue.session.start(job.presetId, {
        initiator: WORKSHOP_TOOLS.includes(job.tool) || job.tool === MESH3D.op ? 'workshop-job' : 'job',
        provider: job.provider,
        variantId: job.variantId,
        runtimePlanBinding: job.runtimePlan,
      })
      if (job.cancelRequested) throw new JobCancelled()
      continue
    }
    job.sessionState = state
    job.stage = SESSION_STAGE[state] ?? job.stage
    if (state === 'ready') return snapshot
    if (state === 'error') {
      throw Object.assign(new Error(snapshot?.error?.message ?? '会话失败'), {
        code: snapshot?.error?.code ?? 'session_error',
      })
    }
    if (state === 'absent' || state === 'stopping') {
      throw Object.assign(new Error('会话未启动'), { code: 'session_absent' })
    }
    if (Date.now() >= deadline) {
      throw Object.assign(new Error('等待会话就绪超时'), { code: 'session_timeout' })
    }
    await new Promise((resolve) => {
      const signal = queue.abortController.signal
      if (signal.aborted) return resolve()
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, pollMs)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}


export function taskPayload(queue, job, preset, index, reference = null, referenceImages = null, resultMode = 'inline') {
  const params = job.params
  const isModernOutpaint =
    job.tool === 'outpaint'
    && preset?.id === OUTPAINT_ENGINE.presetId
    && Boolean(reference?.image_b64)
    && !reference?.mask_b64
  const selectedPipeline = job.runtimePlan?.pipeline ?? (
    job.variantPipeline && typeof job.variantPipeline === 'object'
      ? job.variantPipeline
      : preset.pipeline)
  const styleLora = !isModernOutpaint && params.lora && typeof params.lora === 'object'
    ? params.lora
    : null
  const pipeline = isModernOutpaint
    ? { ...selectedPipeline, lora: OUTPAINT_ENGINE.lora }
    : styleLora
      ? {
          ...selectedPipeline,
          styleLora: loraWireSpec(styleLora),
          ...(selectedPipeline.loader === 'flux2' && styleLora.source !== 'local' ? { lora: {
            repo: styleLora.repo,
            weight: styleLora.weight,
            scale: styleLora.scale,
          } } : {}),
        }
      : selectedPipeline
  const prompt = isModernOutpaint
    ? (params.prompt ? `${OUTPAINT_ENGINE.prompt}, ${params.prompt}` : OUTPAINT_ENGINE.prompt)
    : styleLora
      ? applyLoraTriggerPrompt(params.prompt, styleLora.trigger)
      : params.prompt
  const payload = {
    pipeline,
    presetId: preset?.id ?? null,
    ...(job.variantId ? { variantId: job.variantId } : {}),
    ...(job.runtimePlan ? { runtimePlan: runtimePlanIdentity(job.runtimePlan) } : {}),
    modelId: job.runtimePlan?.pipeline?.base ?? preset?.repo ?? preset?.id ?? null,
    jobId: `${job.id}${job.attempt > 1 ? `-a${job.attempt}` : ''}-${String(index + 1).padStart(2, '0')}`,
    tasks: [
      {
        name: String(index + 1).padStart(2, '0'),
        prompt,
        negative_prompt: isModernOutpaint ? '' : params.negativePrompt,
        // 同批多张按序号递增 seed；超过契约上界时环形回绕，避免远端按 seed>max 直接 400。
        seed: (params.seed + index) % LIMITS.seed.max,
        width: params.width,
        height: params.height,
        steps: params.steps,
        cfg: params.cfg,
      },
    ],
  }
  if (isModernOutpaint) {
    // 现代扩图（Klein 4B + Outpaint LoRA）：纯绿画布走原生 referenceImages，不走蒙版/strength。
    payload.referenceImages = [{ image_b64: reference.image_b64 }]
  } else {
    if (reference) payload.reference = reference
    // 原生参考生图（Phase C1）：job 级 referenceImages 数组，一张（或多张）参考图跑整批；
    // 逐项只含 image_b64（没有 strength / 蒙版），远端按 loader 白名单与契约边界再校验一次。
    if (referenceImages) payload.referenceImages = referenceImages
    // SDXL ControlNet Union：Host 只下发已归一化的控制图与参数，远端按同一份契约再校验。
    if (job.control) {
      payload.control = {
        mode: job.control.mode,
        image_b64: job.control.imageB64,
        strength: job.control.strength,
        end: job.control.end,
        invert: job.control.invert,
      }
    }
  }
  if (params.hiresFix && typeof params.hiresFix === 'object') {
    payload.hiresFix = { ...params.hiresFix }
  }
  // M3 轨道 A：云端 Diffusers 默认开启白盒像素级词归因（显存保护由 Worker 按分辨率自动降级关闭）。
  payload.returnAttribution = true
  // M5.2：开启轻量潜变量快照，使复盘时可直接执行单步因果差分（零落盘模式下驻留内存 LRU）。
  payload.probeLatents = true
  // 协议 v2：binary 时远端只回元数据，Host 用 GET /artifact 下载；旧 daemon 忽略该字段。
  if (resultMode === 'binary') payload.result_mode = 'binary'
  const isCivitaiHost = (rawUrl) => {
    try {
      const host = new URL(String(rawUrl || '')).hostname.toLowerCase()
      return host === 'civitai.com' || host === 'www.civitai.com' || host === 'civitai.red' || host === 'www.civitai.red'
    } catch {
      return false
    }
  }
  if (job.provider !== 'local-gpu') {
    const loraUrl = String(styleLora?.downloadUrl || styleLora?.url || '')
    const baseUrl = String(pipeline?.singleFileUrl || '')
    if (isCivitaiHost(loraUrl) || isCivitaiHost(baseUrl)) {
      const civitaiKey = String(queue.options?.getCivitaiApiKey?.() || '').trim()
      if (civitaiKey) payload.civitai_api_key = civitaiKey
    }
  }
  return payload
}


export async function resolveReferencePayload(queue, job) {
  return loadReferencePayload(queue.ctx, job.reference, { jobId: job.id, tool: job.tool, log: queue.log })
}


export async function resolveReferenceImagesPayload(queue, job) {
  return loadReferenceImagesPayload(queue.ctx, job.references, { jobId: job.id, log: queue.log })
}


export function imageApiConfig(queue) {
  try {
    const value = queue.options.getImageApiConfig()
    return value && typeof value === 'object' ? value : null
  } catch (error) {
    queue.log.warn(`image_api_config_failed message=${logText(error?.message ?? error)}`)
    return null
  }
}


export function resolveCloudVendorCall(queue, config, preset) {
  const vendorId = preset?.cloud?.vendor || config?.vendor || ''
  const vendorMeta = imageApiVendorOf(vendorId)
  const keys = config?.keys && typeof config.keys === 'object' ? config.keys : null
  const rawKey = keys && typeof keys[vendorId] === 'string'
    ? keys[vendorId]
    : vendorId === config?.vendor
      ? config?.apiKey
      : ''
  const apiKey = typeof rawKey === 'string' ? rawKey.trim() : ''
  let baseUrl = ''
  if (vendorId === 'custom') {
    baseUrl = config?.customBaseUrl || (config?.vendor === 'custom' ? config?.baseUrl : '') || ''
  } else if (vendorId === config?.vendor && config?.baseUrl) {
    baseUrl = config.baseUrl
  } else {
    baseUrl = vendorMeta?.baseUrl || ''
  }
  return {
    vendor: vendorId,
    vendorLabel: vendorMeta?.label || vendorId || '商业生图 API',
    model: preset?.cloud?.model || '',
    baseUrl,
    apiKey,
  }
}


export async function generateCloud(queue, job) {
  const config = queue.imageApiConfig()
  if (!config) {
    throw Object.assign(
      new Error('尚未填写商业 API 的 Key：请到 设置 → 云端算力 → 商业 API 配置后再试'),
      { code: 'image_api_not_configured' },
    )
  }
  const preset = cloudPresetOfConfig(config, job.presetId)
  if (!preset) {
    throw Object.assign(new Error('商业 API 模型不可用：请重新选择可用的云端模型'), {
      code: 'image_api_unsupported',
    })
  }
  if (queue.options.imageModelCatalog?.availability(preset)?.status === 'unavailable') {
    throw Object.assign(new Error(`${preset.label} 当前账号不可用，请刷新模型列表或切换其他可用模型`), {
      code: preset.mediaType === 'video' ? 'video_api_unsupported' : 'image_api_unsupported',
    })
  }
  const vendorCall = queue.resolveCloudVendorCall(config, preset)
  if (!vendorCall.apiKey) {
    throw Object.assign(
      new Error(`尚未填写 ${vendorCall.vendorLabel} 的 API Key：请到 设置 → 云端算力 → 商业 API 配置后再试`),
      { code: 'image_api_not_configured' },
    )
  }
  // 视频走独立的提交 / 轮询 / 下载链路；落盘仍复用 saveJobOutput。
  if (preset.mediaType === 'video') {
    return queue.generateCloudVideo(job, { preset, vendorCall })
  }
  // 云厂商没有远端任务可撤销：用任务级 AbortController 直接打断在途 HTTP。
  const signal = jobSignalOf(queue, job)
  const params = job.params
  const isOutpaint = job.tool === 'outpaint'
  const referenceImages = isOutpaint && job.reference?.imageB64
    ? [{ image_b64: job.reference.imageB64 }]
    : (Array.isArray(job.references) && job.references.length > 0
        ? await queue.resolveReferenceImagesPayload(job)
        : null)
  const capabilities = isOutpaint && preset.cloud.outpaint
    ? {
        ...preset.cloud,
        maxEdge: preset.cloud.outpaint.maxEdge,
        maxPixels: preset.cloud.outpaint.maxPixels,
        supportsOutpaint: true,
      }
    : preset.cloud
  const total = Math.max(1, Math.min(Number(params.count) || 1, preset.cloud.maxCount || 1))
  const results = await queue.retainedResults(job)
  // 收尾路径（runJob 的取消 catch）从这里取已完成张数，避免取消丢掉上一张。
  job.partialResults = results
  job.progress = { done: 0, total }
  const deadline = Date.now() + queue.generationBudgetMs(job)

  for (let index = results.length; index < total; index += 1) {
    if (job.cancelRequested || queue.disposed) break
    if (Date.now() > deadline) throw queue.generateTimeoutError(job)
    job.progress = { done: results.length, total }
    job.stage = total > 1 ? `生成中 ${Math.min(results.length + 1, total)}/${total}` : '生成中'
    let image
    try {
      image = await generateCloudImage({
        config: {
          vendor: vendorCall.vendor,
          model: vendorCall.model,
          baseUrl: vendorCall.baseUrl,
          apiKey: vendorCall.apiKey,
        },
        request: {
          prompt: params.prompt,
          negativePrompt: params.negativePrompt,
          width: params.width,
          height: params.height,
          steps: params.steps,
          cfg: params.cfg,
          // 同批多张按序号递增 seed；模型不支持种子时由适配层自动忽略。
          seed: (params.seed + index) % LIMITS.seed.max,
          referenceImages,
          capabilities,
          outpaint: isOutpaint,
        },
        signal,
        log: queue.log,
      })
    } catch (error) {
      if (isCancellation(error) || signal.aborted || error?.name === 'AbortError') {
        break
      }
      queue.options.imageModelCatalog?.observeFailure(preset, error)
      if (results.length && !queue.disposed) job.output = await saveJobOutput(queue.ctx, job, results)
      throw error
    }
    results.push({
      image_b64: image.buffer.toString('base64'),
      width: image.width,
      height: image.height,
      seed: image.seed,
      seconds: image.seconds,
    })
    job.progress = { done: results.length, total }
    queue.log.info(
      `image_api_done jobId=${job.id} index=${results.length}/${total} vendor=${preset.cloud.vendor} ` +
        `model=${preset.cloud.model} seconds=${image.seconds}`,
    )
  }
  return {
    results,
    modelId: preset.repo,
    cancelled: job.cancelRequested === true || queue.disposed,
  }
}


export async function generateCloudVideo(queue, job, { preset, vendorCall }) {
  const signal = jobSignalOf(queue, job)
  const params = job.params
  job.progress = { done: 0, total: 1 }
  job.stage = '提交视频任务'
  const references = await queue.resolveReferenceImagesPayload(job)
  const frames = Array.isArray(references)
    ? references
      .map((item) => (typeof item?.image_b64 === 'string' ? item.image_b64 : ''))
      .filter(Boolean)
    : []
  const tempDir = queue.artifactDirOf(job)
  let video
  try {
    video = await requestCloudVideo({
      config: {
        vendor: vendorCall.vendor,
        model: vendorCall.model,
        baseUrl: vendorCall.baseUrl,
        apiKey: vendorCall.apiKey,
      },
      request: {
        prompt: params.prompt,
        negativePrompt: params.negativePrompt,
        width: params.width,
        height: params.height,
        duration: params.duration,
        resolution: params.resolution,
        ratio: params.ratio,
        seed: params.seed,
        frames,
      },
      tempDir,
      signal,
      log: queue.log,
      onProgress: ({ phase }) => {
        if (phase && phase !== job.stage) job.stage = phase
      },
    })
  } catch (error) {
    if (isCancellation(error) || signal.aborted || error?.name === 'AbortError') {
      return { results: [], modelId: preset.repo, cancelled: true }
    }
    queue.options.imageModelCatalog?.observeFailure(preset, error)
    throw error
  }
  job.progress = { done: 1, total: 1 }
  queue.log.info(
    `video_api_done jobId=${job.id} vendor=${preset.cloud.vendor} model=${preset.cloud.model} ` +
      `seconds=${video.seconds} bytes=${video.bytes} duration=${video.duration ?? 'fixed'}`,
  )
  return {
    results: [{
      tempPath: video.tempPath,
      mediaType: 'video',
      ext: video.ext,
      width: video.width,
      height: video.height,
      duration: video.duration,
      seed: video.seed,
      seconds: video.seconds,
    }],
    modelId: preset.repo,
    cancelled: job.cancelRequested === true || queue.disposed,
  }
}


export async function generate(queue, job) {
  const { endpoint, token } = queue.session.connection()
  if (!endpoint || !token) throw Object.assign(new Error('远端连接不可用'), { code: 'session_absent' })
  const signal = jobSignalOf(queue, job)

  const params = job.params
  const tool = job.tool ?? 'generate'
  // 高清放大、图生 3D（含 PBR 烘焙）、开源视频与工坊 GPU 算子都固定只出一份
  // （远端是独立分支，不按 count 拆批）。
  const total = tool === 'upscale' || tool === MESH3D.op || tool === MESH3D.paint.op
    || tool === SPATIAL3DGS.op || tool === 'video' || WORKSHOP_TOOLS.includes(tool)
    ? 1
    : params.count
  const results = await queue.retainedResults(job)
  // 取消 / 中止时 runJob 的收尾从这份引用取已完成的张数。
  job.partialResults = results
  let modelId = null
  // 参考图只在进入生成时解析一次：多张出图共用同一张垫图（不重复读盘 / 编码）。
  const referencePayload = await queue.resolveReferencePayload(job)
  // 原生参考图同理：整批 count 共用一个 referenceImages 数组（读盘 + base64 只做一次）。
  const referenceImagesPayload = await queue.resolveReferenceImagesPayload(job)
  // ControlNet 控制图：支持从历史作品的 control.png 路径回读 base64，整批复用一次。
  if (job.control && !job.control.imageB64) {
    const resolvedControl = await loadControlPayload(queue.ctx, job.control, { jobId: job.id, log: queue.log })
    if (resolvedControl?.image_b64) job.control.imageB64 = resolvedControl.image_b64
  }
  // 进入远端调用即给出 0/N 的结构化进度，客户端不用等第一次轮询才有进度数据。
  job.progress = { done: 0, total }
  // 协议 v2：能力协商通过才请求二进制产物；旧 daemon 自动回退 inline（行为不变）。
  const binary = queue.remoteBinaryEnabled()
  // 每个远端 job 有完整等待窗口；下载和前面几张不会吃掉后续图片的预算。
  const deadline = Date.now() + queue.generationBudgetMs(job)

  if (tool === 'upscale') {
    // 源图在入队时已校验；执行阶段读盘失败会走 resolveReferencePayload 的 invalid_path。
    if (!referencePayload?.image_b64) {
      throw Object.assign(new Error('高清放大缺少源图'), { code: 'invalid_request' })
    }
    // 合作式中止点：还没提交远端任务时取消，直接按 cancelled 收尾（与逐张循环的 break 同义）。
    if (job.cancelRequested || queue.disposed) {
      return { results, modelId: null, cancelled: true }
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw queue.generateTimeoutError(job)

    // 远端只接受 tool + 源图：不读 pipeline / tasks / strength（幂等键与逐张提交同规则）。
    const payload = {
      tool: 'upscale',
      modelId: UPSCALE.id,
      jobId: `${job.id}${job.attempt > 1 ? `-a${job.attempt}` : ''}-01`,
      reference: { image_b64: referencePayload.image_b64 },
    }
    if (binary) payload.result_mode = 'binary'
    const response = await queue.runRemoteImage(job, payload, { endpoint, token, total, done: 0, remainingMs })
    const prepared = binary
      ? await queue.fetchArtifacts(job, job.remoteJobId, response.results, { endpoint, token, signal })
      : response.results
    results.push(...(Array.isArray(prepared) ? prepared : []))
    modelId = response.model_id ?? UPSCALE.id
    job.progress = { done: results.length, total }
    return { results, modelId, cancelled: job.cancelRequested === true || queue.disposed }
  }

  if (tool === MESH3D.op) {
    // 图生 3D（M4.4a）：与 upscale 同构的独立分支——1 个任务、不读扩散 pipeline；
    const remoteTools = queue.remoteCapabilities()?.tools
    if (Array.isArray(remoteTools) && !remoteTools.includes(MESH3D.op)) {
      throw Object.assign(new Error('当前 Worker 未提供 3D 几何生成，请更新 Worker 后重试'), { code: 'load_failed' })
    }
    const meshModelId = job.mesh3dModel ?? job.presetId
    const offeredModels = queue.remoteCapabilities()?.mesh3d?.models
    if (Array.isArray(offeredModels) && offeredModels.length > 0 && !offeredModels.some((item) => item?.id === meshModelId)) {
      throw Object.assign(new Error(`当前 Worker 未提供 ${meshModelId}；请连接支持该模型的 Worker 或选择已有模型`), { code: 'load_failed' })
    }
    if (meshModelId === 'trellis2-4b' && (!Array.isArray(offeredModels) || !offeredModels.some((item) => item?.id === meshModelId))) {
      throw Object.assign(new Error('TRELLIS.2 需要 Worker 明确上报该模型能力，请连接独立 TRELLIS.2 Worker'), { code: 'load_failed' })
    }
    if (job.mesh3dTexture === true && !queue.remoteSupportsMesh3dTexture(job.mesh3dModel ?? job.presetId)) {
      throw Object.assign(
        new Error('当前 Worker 仅支持几何白模；带贴图的 PBR 需要切换到 24GB+ 3D devel Worker'),
        { code: 'load_failed' },
      )
    }
    // 远端载荷固定为 `{ tool, model, reference:{image_b64}, mesh3d:{model,targetFaces,texture} }`，
    // 返回 1 个 `.glb`（inline 走 `glb_b64`，binary 走 `/artifact`）。
    if (!referencePayload?.image_b64) {
      throw Object.assign(new Error('图生 3D 缺少源图'), { code: 'invalid_request' })
    }
    if (job.cancelRequested || queue.disposed) {
      return { results, modelId: null, cancelled: true }
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw queue.generateTimeoutError(job)

    const meshModel = job.mesh3dModel ?? job.presetId
    const payload = {
      tool: MESH3D.op,
      // 与工坊算子同一口径：顶层 model 与 mesh3d.model 同时下发（daemon 校验两者一致），
      // 顶层 model 用于日志 / 展示，mesh3d 块承载网格参数。
      model: meshModel,
      jobId: `${job.id}${job.attempt > 1 ? `-a${job.attempt}` : ''}-01`,
      reference: { image_b64: referencePayload.image_b64 },
      mesh3d: {
        model: meshModel,
        targetFaces: Number.isFinite(job.mesh3dTargetFaces)
          ? job.mesh3dTargetFaces
          : MESH3D.targetFaces.default,
        texture: job.mesh3dTexture === true,
        // 种子与分辨率档位参与远端采样器初始化：缺字段时远端退回 0 / 512，
        // 但那时「带回参数」已经不可复现，所以这里显式下发 Host 记下的值。
        seed: Number.isFinite(job.mesh3dSeed) ? job.mesh3dSeed : 0,
        resolution: Number.isFinite(job.mesh3dResolution) ? job.mesh3dResolution : MESH3D.resolution,
        // 多视图模型激活后，back / side 两槽按契约的 views 顺序随主视图一起下发。
        ...(Array.isArray(job.mesh3dViews) && job.mesh3dViews.length > 0
          ? { views: job.mesh3dViews.map((item) => ({ view: item.view, image_b64: item.imageB64 })) }
          : {}),
      },
    }
    // 协议 v2：binary 时远端只回元数据，Host 用 GET /artifact 下载；旧 daemon 忽略该字段。
    if (binary) payload.result_mode = 'binary'
    const response = await queue.runRemoteImage(job, payload, { endpoint, token, total, done: 0, remainingMs })
    const prepared = binary
      ? await queue.fetchArtifacts(job, job.remoteJobId, response.results, { endpoint, token, signal })
      : response.results
    // 结果归一：数量必须为 1 并补齐 mediaType，落盘侧据此写 01.glb。
    results.push(...normalizeMesh3dResults(prepared))
    modelId = response.model_id ?? job.modelId
    job.progress = { done: results.length, total }
    return { results, modelId, cancelled: job.cancelRequested === true || queue.disposed }
  }

  if (tool === SPATIAL3DGS.op) {
    const caps = queue.remoteCapabilities()
    const remoteTools = caps?.tools
    if (!Array.isArray(remoteTools) || !remoteTools.includes(SPATIAL3DGS.op)) {
      throw Object.assign(
        new Error('当前 Worker 未提供 3DGS 单图视差生成，请更新 Worker 后重试'),
        { code: 'load_failed' },
      )
    }
    const modelIdSelected = job.spatial3dgsModel ?? job.presetId ?? SPATIAL3DGS.defaultModel
    const offeredModels = caps?.spatial3dgs?.models
    if (
      Array.isArray(offeredModels) &&
      offeredModels.length > 0 &&
      !offeredModels.some((item) => item?.id === modelIdSelected)
    ) {
      throw Object.assign(
        new Error(`当前 Worker 未提供 ${modelIdSelected} 3DGS 模型`),
        { code: 'load_failed' },
      )
    }
    if (!referencePayload?.image_b64) {
      throw Object.assign(new Error('单图 3DGS 缺少源图'), { code: 'invalid_request' })
    }
    if (job.cancelRequested || queue.disposed) {
      return { results, modelId: null, cancelled: true }
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw queue.generateTimeoutError(job)

    const format = job.spatial3dgsFormat || SPATIAL3DGS.defaultFormat
    const precision = job.spatial3dgsPrecision || SPATIAL3DGS.defaultPrecision
    const payload = {
      tool: SPATIAL3DGS.op,
      model: modelIdSelected,
      jobId: `${job.id}${job.attempt > 1 ? `-a${job.attempt}` : ''}-01`,
      reference: { image_b64: referencePayload.image_b64 },
      spatial3dgs: {
        model: modelIdSelected,
        format,
        precision,
      },
    }
    if (binary) payload.result_mode = 'binary'
    const response = await queue.runRemoteImage(job, payload, { endpoint, token, total, done: 0, remainingMs })
    const prepared = binary
      ? await queue.fetchArtifacts(job, job.remoteJobId, response.results, { endpoint, token, signal })
      : response.results
    results.push(...normalizeSpatial3dgsResults(prepared))
    modelId = response.model_id ?? job.modelId
    job.progress = { done: results.length, total }
    return { results, modelId, cancelled: job.cancelRequested === true || queue.disposed }
  }

  if (tool === MESH3D.paint.op) {
    // 已有网格的 PBR 烘焙（Phase 2）：与生成同构的独立分支，但几何由 Host 上传。
    const caps = queue.remoteCapabilities()
    const remoteTools = caps?.tools
    if (!Array.isArray(remoteTools) || !remoteTools.includes(MESH3D.paint.op)) {
      throw Object.assign(
        new Error('当前 Worker 未提供 3D 贴图烘焙，请更新到最新 3d-devel Worker 后重试'),
        { code: 'load_failed' },
      )
    }
    const meshSupport = caps?.mesh3d
    if (!meshSupport || meshSupport.pbr !== true) {
      throw Object.assign(
        new Error('当前 Worker 仅支持几何白模；贴图烘焙需要 24GB+ 3D devel Worker'),
        { code: 'load_failed' },
      )
    }
    if (!referencePayload?.image_b64) {
      throw Object.assign(new Error('贴图烘焙缺少参考图'), { code: 'invalid_request' })
    }
    const meshUpload = job.mesh3dPaintMeshB64
    if (typeof meshUpload !== 'string' || !meshUpload) {
      throw Object.assign(new Error('贴图烘焙缺少待贴图的网格'), { code: 'invalid_request' })
    }
    if (job.cancelRequested || queue.disposed) {
      return { results, modelId: null, cancelled: true }
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw queue.generateTimeoutError(job)

    const payload = {
      tool: MESH3D.paint.op,
      model: MESH3D.paint.model,
      jobId: `${job.id}${job.attempt > 1 ? `-a${job.attempt}` : ''}-01`,
      reference: { image_b64: referencePayload.image_b64 },
      mesh3d: {
        model: MESH3D.paint.model,
        targetFaces: Number.isFinite(job.mesh3dTargetFaces)
          ? job.mesh3dTargetFaces
          : MESH3D.targetFaces.default,
        seed: Number.isFinite(job.mesh3dSeed) ? job.mesh3dSeed : 0,
        mesh_b64: meshUpload,
        maxMeshBytes: MESH3D.paint.maxMeshBytes,
      },
    }
    if (binary) payload.result_mode = 'binary'
    const response = await queue.runRemoteImage(job, payload, { endpoint, token, total, done: 0, remainingMs })
    const prepared = binary
      ? await queue.fetchArtifacts(job, job.remoteJobId, response.results, { endpoint, token, signal })
      : response.results
    results.push(...normalizeMesh3dResults(prepared))
    modelId = response.model_id ?? job.modelId
    job.progress = { done: results.length, total }
    return { results, modelId, cancelled: job.cancelRequested === true || queue.disposed }
  }

  if (tool === 'video') {
    // 开源视频生成（WP4）：对齐 mesh3d 独立远端分支，fail-closed 校验 /health.capabilities.video.models。
    const caps = queue.remoteCapabilities()
    const remoteTools = caps?.tools
    if (!caps || !Array.isArray(remoteTools) || !remoteTools.includes('video')) {
      throw Object.assign(
        new Error('当前算力 Worker 不支持 tool=video 开源视频推理，请切换至 24GB+ 云卡或视频专用镜像'),
        { code: 'video_worker_unsupported' },
      )
    }
    const videoPreset = presetById(job.presetId)
    const offeredVideoModels = Array.isArray(caps?.video?.models) ? caps.video.models : []
    const isCustomVideo = Boolean(videoPreset?.isCustom && videoPreset?.video?.customBackboneUrl)
    let workerVideoModel = job.presetId
    if (!offeredVideoModels.includes(job.presetId)) {
      const fallbackModel = isCustomVideo && videoPreset?.video?.backend === 'wan22'
        ? offeredVideoModels.find((id) => id === 'wan22-rapid-aio-nsfw')
          || offeredVideoModels.find((id) => id.startsWith('wan22-'))
        : null
      if (!fallbackModel) {
        throw Object.assign(
          new Error(`当前 Worker 未提供视频模型 ${job.presetId}，请切换至支持该模型的云卡或视频镜像`),
          { code: 'video_worker_unsupported' },
        )
      }
      workerVideoModel = fallbackModel
    }
    if (job.cancelRequested || queue.disposed) {
      return { results, modelId: null, cancelled: true }
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw queue.generateTimeoutError(job)
    const firstFrameB64 = referenceImagesPayload?.[0]?.image_b64 || referencePayload?.image_b64 || null
    const lastFrameB64 = referenceImagesPayload?.[1]?.image_b64 || null
    const batchPlan = queue.queueStats?.()?.batchPlan
    const preencodePrompts = Array.isArray(batchPlan?.preencodePrompts)
      ? batchPlan.preencodePrompts
          .filter((entry) => entry && entry.presetId === job.presetId && entry.prompt && entry.prompt !== params.prompt)
          .slice(0, 32)
          .map((entry) => ({
            prompt: entry.prompt,
            negative_prompt: entry.negativePrompt || params.negativePrompt || '',
          }))
      : []

    const checkpointsPayload =
      params.checkpoints && (params.checkpoints.highNoise || params.checkpoints.lowNoise)
        ? {
            ...(params.checkpoints.highNoise ? { high_noise: params.checkpoints.highNoise } : {}),
            ...(params.checkpoints.lowNoise ? { low_noise: params.checkpoints.lowNoise } : {}),
          }
        : null

    const payload = {
      tool: 'video',
      modelId: job.presetId,
      presetId: job.presetId,
      jobId: `${job.id}${job.attempt > 1 ? `-a${job.attempt}` : ''}-01`,
      prompt: params.prompt,
      negativePrompt: params.negativePrompt || '',
      ...(firstFrameB64
        ? { reference: { image_b64: firstFrameB64, ...(lastFrameB64 ? { last_image_b64: lastFrameB64 } : {}) } }
        : {}),
      ...(videoPreset?.pipeline?.videoAssets ? { pipeline: { videoAssets: videoPreset.pipeline.videoAssets } } : {}),
      video: {
        model: workerVideoModel,
        backend: videoPreset?.video?.backend || 'wan22',
        mode: params.videoMode || VIDEO.native.defaultMode,
        width: params.width,
        height: params.height,
        fps: params.videoFps || VIDEO.native.fps.default,
        num_frames: params.videoNumFrames || VIDEO.native.numFrames.default,
        seed: params.seed,
        loras: {
          high_noise: Array.isArray(params.loras?.highNoise) ? params.loras.highNoise : [],
          low_noise: Array.isArray(params.loras?.lowNoise) ? params.loras.lowNoise : [],
        },
        ...(checkpointsPayload ? { checkpoints: checkpointsPayload } : {}),
        ...(videoPreset?.video?.customBackboneUrl ? { custom_backbone_url: videoPreset.video.customBackboneUrl } : {}),
        ...(params.quantTier ? { quant_tier: params.quantTier } : {}),
        ...(params.videoAudio?.enabled
          ? {
              audio: {
                enabled: true,
                backend: params.videoAudio.backend || 'mmaudio',
                ...(params.videoAudio.preset ? { preset: params.videoAudio.preset } : {}),
                variant: params.videoAudio.variant || 'large_44k_v2',
                prompt: params.videoAudio.prompt || '',
                negative_prompt: params.videoAudio.negativePrompt || '',
                steps: params.videoAudio.steps ?? 25,
                cfg_strength: params.videoAudio.cfgStrength ?? 4.5,
                ...(params.videoAudio.seed != null ? { seed: params.videoAudio.seed } : {}),
                ...(params.videoAudio.checkpoint ? { checkpoint: params.videoAudio.checkpoint } : {}),
              },
            }
          : {}),
        privacy_mode: params.privacyMode === true,
        ...(params.nsfwRoute ? { nsfw_route: params.nsfwRoute } : {}),
        ...(preencodePrompts.length > 0 ? { preencode_prompts: preencodePrompts } : {}),
      },
    }
    if (binary) payload.result_mode = 'binary'
    if (job.provider !== 'local-gpu') {
      const isCivitaiUrl = (raw) => {
        try {
          const host = new URL(String(raw || '')).hostname.toLowerCase()
          return host === 'civitai.com' || host === 'www.civitai.com' || host === 'civitai.red' || host === 'www.civitai.red'
        } catch {
          return false
        }
      }
      const videoLoras = [
        ...(Array.isArray(params.loras?.highNoise) ? params.loras.highNoise : []),
        ...(Array.isArray(params.loras?.lowNoise) ? params.loras.lowNoise : []),
      ]
      const backboneUrl = String(videoPreset?.video?.customBackboneUrl || '')
      if (
        isCivitaiUrl(backboneUrl)
        || videoLoras.some((entry) => isCivitaiUrl(entry?.downloadUrl || entry?.url || entry?.repo))
      ) {
        const civitaiKey = String(queue.options?.getCivitaiApiKey?.() || '').trim()
        if (civitaiKey) payload.civitai_api_key = civitaiKey
      }
    }

    const response = await queue.runRemoteImage(job, payload, { endpoint, token, total, done: 0, remainingMs })
    const prepared = binary
      ? await queue.fetchArtifacts(job, job.remoteJobId, response.results, { endpoint, token, signal })
      : response.results
    const normalized = normalizeVideoResults(prepared)
    for (const item of normalized) {
      if (item.tempPath) {
        try {
          const buf = await readFile(item.tempPath)
          const probed = probeMp4Size(buf)
          if (probed) {
            item.width = probed.width
            item.height = probed.height
          }
        } catch {
          // 探测失败保留 Worker 申报宽高，不阻断归档
        }
      }
      if (!Number.isFinite(item.duration) && Number.isFinite(params.duration)) {
        item.duration = params.duration
      }
    }
    results.push(...normalized)
    modelId = response.model_id ?? job.presetId
    job.progress = { done: results.length, total }
    return { results, modelId, cancelled: job.cancelRequested === true || queue.disposed }
  }

  if (WORKSHOP_TOOLS.includes(tool)) {
    // 工坊 GPU 算子（M4.2a / M4.2b）：与 upscale 同构的独立分支——1 个任务、不读扩散
    // pipeline；远端载荷固定为 `{ tool, model, reference:{image_b64}, workshop:{model,steps} }`。
    // remove-bg 返回 1 个 channel='cutout' 结果，pbr 返回 4 个固定顺序的通道结果。
    if (!referencePayload?.image_b64) {
      throw Object.assign(new Error('工坊算子缺少源图'), { code: 'invalid_request' })
    }
    if (job.cancelRequested || queue.disposed) {
      return { results, modelId: null, cancelled: true }
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw queue.generateTimeoutError(job)

    const workshopModel = job.workshopModel ?? job.presetId
    const workshopSteps = Number.isFinite(job.workshopSteps) ? job.workshopSteps : 0
    const workshopOptions = job.workshopOptions && typeof job.workshopOptions === 'object'
      ? job.workshopOptions
      : undefined
    const payload = {
      tool,
      // 模型 id（Host 契约里的 'rmbg-2.0' / 'birefnet' / 'marigold' / 'chord'）与
      // workshop 块同时下发：daemon 按 workshop 块做白名单与步数校验，model 用于展示/日志。
      model: workshopModel,
      jobId: `${job.id}${job.attempt > 1 ? `-a${job.attempt}` : ''}-01`,
      reference: { image_b64: referencePayload.image_b64 },
      workshop: {
        model: workshopModel,
        steps: workshopSteps,
        ...(workshopOptions ? { options: workshopOptions } : {}),
      },
    }
    // 协议 v2：binary 时远端只回元数据，Host 用 GET /artifact 下载；旧 daemon 忽略该字段。
    if (binary) payload.result_mode = 'binary'
    const response = await queue.runRemoteImage(job, payload, { endpoint, token, total, done: 0, remainingMs })
    const prepared = binary
      ? await queue.fetchArtifacts(job, job.remoteJobId, response.results, { endpoint, token, signal })
      : response.results
    // 结果归一：把 channel 按契约顺序排好（inline / binary 两种 result_mode 都覆盖，
    // binary 时 daemon 元数据缺 channel 也能按 artifact 顺序映射回来），再交给 saveJobOutput。
    results.push(...normalizeWorkshopResults(prepared, tool, {
      ldi: workshopOptions?.ldi === true,
    }))
    modelId = response.model_id ?? job.modelId
    job.progress = { done: results.length, total }
    return { results, modelId, cancelled: job.cancelRequested === true || queue.disposed }
  }

  const preset = presetById(job.presetId)
  if (job.control && queue.remoteCapabilities()?.control !== true) {
    throw Object.assign(
      new Error('当前 Worker 未上报 ControlNet 能力，请更新 Worker 镜像后重试'),
      { code: 'capability_missing' },
    )
  }
  if (job.control && job.reference && queue.remoteCapabilities()?.control_img2img !== true) {
    throw Object.assign(new Error('当前后端未上报 ControlNet 整图重绘组合能力，请更新后端后重试'), { code: 'capability_missing' })
  }
  if (job.runtimePlan && queue.remoteCapabilities()?.maintained_plans !== true) {
    throw Object.assign(new Error('当前 Worker 不支持固定执行方案，请更新 Worker 后重试'), { code: 'capability_missing' })
  }
  if (job.params.lora && job.provider !== 'local-gpu' && preset.pipeline.loader !== 'flux2' && queue.remoteCapabilities()?.style_lora !== true) {
    throw Object.assign(new Error('当前 Worker 镜像尚不支持此模型的风格 LoRA，请更新 Worker 镜像后重试'), { code: 'capability_missing' })
  }
  // 本机 GPU 多张生成支持 depth=1 预提交：当前张采样过半后把下一张提前送入 sd-server 队列，
  // 让当前张的 PNG 编码 / 回传 / 落盘与下一张推理无缝重叠，消除张间 GPU 掉底。
  const enableLocalPrefetch = job.provider === 'local-gpu' && total > 1
  let prefetched = null
  const cancelPrefetched = async () => {
    if (!prefetched) return
    const pendingPrefetch = prefetched
    prefetched = null
    try {
      const submitted = await pendingPrefetch.promise
      if (submitted?.job_id) {
        await cancelRemoteJob(endpoint, token, submitted.job_id, 5000, queue.ctx, {
          e2ee: queue.e2ee,
          connection: { endpoint, token },
        })
      }
    } catch {
      // best-effort：预提交本身失败或取消失败不影响主流程收敛。
    }
  }
  // 手动取消要同时撤回「当前张」与尚未消费的预提交张；旧 Worker 不支持 /cancel
  // 时不注册钩子，保持一张跑完再停的合作式语义。
  if (job.provider === 'local-gpu' || queue.remoteSupportsCancel()) {
    job.cancelInFlight = async () => {
      await cancelPrefetched()
      if (job.remoteJobId) {
        await cancelRemoteJob(endpoint, token, job.remoteJobId, 5000, queue.ctx, {
          e2ee: queue.e2ee,
          connection: { endpoint, token },
        })
      }
    }
  }
  try {
    for (let index = results.length; index < total; index += 1) {
      // 合作式中止点：一张开始前检查取消标记，置位后剩余张数不再提交。
      if (job.cancelRequested || queue.disposed) break

      const remainingMs = queue.generationBudgetMs(job)
      job.progress = { done: results.length, total }
      job.stage = total > 1 ? `生成中 ${Math.min(results.length + 1, total)}/${total}` : '生成中'

      const payload = prefetched && prefetched.index === index
        ? prefetched.payload
        : queue.taskPayload(job, preset, index, referencePayload, referenceImagesPayload, binary ? 'binary' : 'inline')
      let preSubmitted = null
      if (prefetched && prefetched.index === index) {
        const pendingPrefetch = prefetched
        prefetched = null
        try {
          preSubmitted = await pendingPrefetch.promise
        } catch {
          // 预提交失败时静默回退到常规提交，不误杀当前张。
          preSubmitted = null
        }
      }
      const hasNext = enableLocalPrefetch && index + 1 < total
      const onReadyForPrefetch = hasNext
        ? () => {
            if (prefetched || job.cancelRequested || queue.disposed) return
            const nextIndex = index + 1
            const nextPayload = queue.taskPayload(job, preset, nextIndex, referencePayload, referenceImagesPayload, binary ? 'binary' : 'inline')
            const submitMs = Math.min(queue.generationBudgetMs(job), 35 * 60 * 1000)
            const promise = submitGenerate(endpoint, token, nextPayload, submitMs, queue.ctx, signal, {
              e2ee: queue.e2ee,
            })
            promise.catch(() => {})
            prefetched = { index: nextIndex, payload: nextPayload, promise }
          }
        : undefined
      try {
        const response = await queue.runRemoteImage(job, payload, {
          endpoint,
          token,
          total,
          done: results.length,
          remainingMs,
          ...(preSubmitted ? { prefetched: preSubmitted } : {}),
          ...(onReadyForPrefetch ? { onReadyForPrefetch } : {}),
        })

        const prepared = binary
          ? await queue.fetchArtifacts(job, job.remoteJobId, response.results, { endpoint, token, signal })
          : response.results
        // Older local bridges omit per-image seeds. The submitted task remains
        // the authoritative fallback for each separately generated image.
        results.push(...(Array.isArray(prepared) ? prepared.map(item => ({
          ...item, seed: item.seed ?? payload.tasks[0].seed,
        })) : []))
        modelId = response.model_id ?? modelId ?? preset.repo
        // Keep the final sampling progress while receiving/saving this image.
        // runRemoteImage resets it before the next remote task starts.
        job.progress = { ...job.progress, done: results.length, total }
        job.stage = total > 1 ? `生成中 ${Math.min(results.length + 1, total)}/${total}` : '生成中'
      } catch (error) {
        await cancelPrefetched()
        // 取消 / 中止：已经接回的图片留在 results，由 runJob 的取消收尾统一落盘；
        // 被中止的当前张不进入 results，也不当作失败或瞬态重试。
        if (isCancellation(error) || job.cancelRequested || queue.disposed) break
        // 后续图片失败也保留已经接回的图片，临时产物在 runNext 收尾前仍可读取。
        if (results.length > 0 && !queue.disposed) {
          job.finishedAt = isoNow()
          job.seconds = Math.round((Date.now() - Date.parse(job.startedAt)) / 100) / 10
          job.output = await saveJobOutput(queue.ctx, job, results)
          job.modelId = modelId ?? job.modelId
        }
        throw error
      }
    }
  } finally {
    await cancelPrefetched()
  }

  return { results, modelId, cancelled: job.cancelRequested === true || queue.disposed }
}
