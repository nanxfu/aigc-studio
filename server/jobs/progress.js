/**
 * JobQueue progress responsibilities.
 *
 * Extracted from queue.js; every function receives the queue instance explicitly.
 */

import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TIMEOUTS } from '../../shared/contract.js'
import { cloudPresetOfConfig } from '../../shared/image-providers.js'
import { generationPreviewOf } from '../../shared/generation-preview.js'
import { saveJobOutput } from '../output.js'
import { resolveOutputPath } from '../paths.js'
import { laneOf } from './scheduler.js'
import { providerMetaOf } from '../providers/index.js'
import {
  cancelRemoteJob,
  deleteArtifact,
  downloadArtifact,
  openEvents,
  submitGenerate,
  waitForJob,
} from '../remote.js'
import { JobCancelled, isCancellation, isoNow } from './errors.js'
import { sessionStateOf } from './protocol.js'

export function stageCodeOf(queue, job) {
  if (job.status === 'waiting-session' && job.modelPreparation) return 'preparing-model'
  if (job.status === 'running' && job.remoteStage) return job.remoteStage
  if (job.status === 'running' && job.localStage === 'loading') return 'loading'
  if (job.status === 'waiting-session') {
    return job.sessionState === 'warming' ? 'loading' : 'waiting-session'
  }
  if (job.status === 'running' || job.status === 'done' || job.status === 'failed')
    return job.status
  if (job.status === 'cancelled') return 'cancelled'
  return 'queued'
}

function normalizeRemoteDownload(raw) {
  if (!raw || typeof raw !== 'object') return null
  const file = typeof raw.file === 'string' ? raw.file.trim() : ''
  const bytesDone = Number(raw.bytes_done ?? raw.bytesDone)
  const bytesTotal = Number(raw.bytes_total ?? raw.bytesTotal)
  const speedBps = Number(raw.speed_bps ?? raw.speedBps)
  const etaSec = Number(raw.eta_sec ?? raw.etaSec)
  const percent = Number(raw.percent)
  if (!file && !Number.isFinite(bytesDone) && !Number.isFinite(bytesTotal)) return null
  return {
    file,
    bytesDone: Number.isFinite(bytesDone) && bytesDone >= 0 ? Math.round(bytesDone) : 0,
    bytesTotal: Number.isFinite(bytesTotal) && bytesTotal >= 0 ? Math.round(bytesTotal) : 0,
    speedBps: Number.isFinite(speedBps) && speedBps >= 0 ? Math.round(speedBps) : 0,
    etaSec: Number.isFinite(etaSec) && etaSec >= 0 ? Math.round(etaSec) : null,
    percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : null,
    resumed: raw.resumed === true,
  }
}

export function progressOf(queue, job) {
  if (job.status !== 'running') return null
  const total = Math.max(1, Math.round(Number(job.progress?.total ?? job.params?.count) || 1))
  const done = Math.round(Number(job.progress?.done) || 0)
  const step = Number(job.progress?.step)
  const steps = Number(job.progress?.steps)
  const download = normalizeRemoteDownload(job.progress?.download)
  return {
    done: Math.min(total, Math.max(0, done)),
    total,
    ...(Number.isFinite(step) && Number.isFinite(steps) && steps > 0
      ? {
          step: Math.max(0, Math.min(Math.round(step), Math.round(steps))),
          steps: Math.round(steps),
        }
      : {}),
    ...(download ? { download } : {}),
  }
}

export function captureProvenance(queue, job, { cloud = false } = {}) {
  if (cloud) {
    const cloudPreset = cloudPresetOfConfig(queue.imageApiConfig(), job.presetId)
    job.device = cloudPreset?.cloud?.vendor ?? null
    job.deviceCount = null
    return
  }
  const snapshot = queue.session.snapshot()
  job.device =
    snapshot && typeof snapshot.device === 'string' && snapshot.device.trim()
      ? snapshot.device.trim()
      : null
  job.deviceCount = Number.isFinite(snapshot?.deviceCount) ? snapshot.deviceCount : null
}

export function remoteCapabilities(queue) {
  const caps =
    typeof queue.session?.capabilities === 'function' ? queue.session.capabilities() : null
  return caps && typeof caps === 'object' ? caps : null
}

export function remoteBinaryEnabled(queue) {
  const meta = providerMetaOf(queue.session?.provider?.id)
  if (!meta?.binary) return false
  const modes = queue.remoteCapabilities()?.result_modes
  return Array.isArray(modes) && modes.includes('binary')
}

export function remoteEventsEnabled(queue) {
  const meta = providerMetaOf(queue.session?.provider?.id)
  if (!meta?.events) return false
  return queue.remoteCapabilities()?.events === true
}

/** 远端 Worker 是否声明 `POST /cancel`；旧 Worker 缺该能力位时保持合作式取消。 */
export function remoteSupportsCancel(queue) {
  return queue.remoteCapabilities()?.cancel === true
}

/**
 * 任务级信号：队列生命周期信号 + 本任务的独立 AbortController。
 *
 * 云厂商取消要立刻打断在途 HTTP；本机 / Worker 取消则在 `/cancel` 受理后中断轮询。
 * 旧 Worker 不支持取消时调用方不会 abort 任务控制器，因此仍是合作式语义。
 */
export function jobSignalOf(queue, job) {
  const scoped = job?.abortController?.signal
  const base = queue.abortController.signal
  if (!scoped || scoped === base) return base
  return AbortSignal.any([scoped, base])
}

export function remoteSupportsQuantization(queue, name) {
  if (!name) return true
  const caps = queue.remoteCapabilities()
  if (!caps) return true
  const formats = Array.isArray(caps.quantization) ? caps.quantization : []
  return formats.includes(name)
}

export function remoteSupportsMesh3dTexture(queue, modelId) {
  const caps = queue.remoteCapabilities()
  // PBR 是 M4.4b 新能力；旧 Worker 没有 capabilities 时无法证明已装 devel
  // 容器，带贴图任务必须失败关闭，几何白模仍沿用旧兼容路径。
  if (!caps) return false
  const mesh3d = caps.mesh3d && typeof caps.mesh3d === 'object' ? caps.mesh3d : null
  if (!mesh3d || mesh3d.pbr === false) return false
  const models = Array.isArray(mesh3d.models) ? mesh3d.models : []
  if (models.length > 0) {
    return models.some((item) => item && item.id === modelId && item.texture === true)
  }
  return mesh3d.pbr === true
}

export function artifactDirOf(queue, job) {
  return join(tmpdir(), 'aigc-studio', 'artifacts', String(job.id))
}

export function artifactExtensionOf(queue, item, job) {
  const file = typeof item?.artifact_file === 'string' ? item.artifact_file.trim() : ''
  const dot = file.lastIndexOf('.')
  if (dot !== -1) {
    const ext = file.slice(dot + 1).toLowerCase()
    if (/^[a-z0-9]{1,8}$/.test(ext)) return ext
  }
  const mediaType = String(item?.media_type ?? '').toLowerCase()
  if (
    item?.mediaType === 'spatial3dgs' ||
    job?.mediaType === 'spatial3dgs'
  ) {
    if (String(item?.ext ?? '').toLowerCase() === 'ply') return 'ply'
    return 'spz'
  }
  if (
    mediaType === 'model/gltf-binary' ||
    item?.mediaType === 'mesh3d' ||
    job?.mediaType === 'mesh3d'
  ) {
    return 'glb'
  }
  if (mediaType === 'video/webm') return 'webm'
  if (mediaType === 'video/mp4' || item?.mediaType === 'video' || job?.mediaType === 'video') {
    return 'mp4'
  }
  return 'png'
}

export async function fetchArtifacts(queue, job, remoteJobId, items, { endpoint, token, signal }) {
  const transferStartedAt = Date.now()
  const list = Array.isArray(items) ? items : []
  const dir = queue.artifactDirOf(job)
  await mkdir(dir, { recursive: true })
  const output = []
  let e2eeSession = queue.e2ee ? await queue.e2ee.session() : null
  for (const [position, item] of list.entries()) {
    if (!item || typeof item !== 'object') {
      output.push(item)
      continue
    }
    if (
      (typeof item.image_b64 === 'string' && item.image_b64) ||
      (typeof item.glb_b64 === 'string' && item.glb_b64) ||
      (typeof item.spz_b64 === 'string' && item.spz_b64) ||
      (typeof item.ply_b64 === 'string' && item.ply_b64) ||
      (typeof item.video_b64 === 'string' && item.video_b64)
    ) {
      output.push(item)
      continue
    }
    const sha256 = typeof item.sha256 === 'string' ? item.sha256 : ''
    if (!sha256) {
      output.push(item)
      continue
    }
    const index = Number.isInteger(item.index) ? item.index : position
    const destPath = join(dir, `${remoteJobId}-${index}.${queue.artifactExtensionOf(item, job)}`)
    const liveEndpoint = () => queue.session?.connection?.()?.endpoint || endpoint
    if (queue.e2ee) e2eeSession = await queue.e2ee.session()
    await downloadArtifact(liveEndpoint(), token, remoteJobId, index, {
      destPath,
      sha256,
      signal,
      ctx: queue.ctx,
      getEndpoint: liveEndpoint,
      e2eeSession,
      e2ee: queue.e2ee,
      plainBytes: Number(item.bytes) || 0,
    })
    // 阅后即焚：字节已通过 sha256 校验落到本地盘，远端那份不再需要。异步发起，
    // 失败（老 Worker 回 501、代理改写状态码、网络抖动）只留 debug，不阻断出图——
    // 不等待它，避免把隧道 RTT 叠加到串行下载的关键路径上。
    void deleteArtifact(liveEndpoint(), token, remoteJobId, index, {
      ctx: queue.ctx,
      getEndpoint: liveEndpoint,
    })
    output.push({ ...item, tempPath: destPath })
  }
  job.transferMs = (job.transferMs || 0) + Math.max(0, Date.now() - transferStartedAt)
  return output
}

export function generateTimeoutError(queue, job, cause = null) {
  if (job?.provider === 'local-gpu') {
    const message = cause?.stalled
      ? `本机 GPU 连续 ${Math.round((cause.stallTimeoutMs || 360_000) / 1000)} 秒没有步数推进，已中止本次生成。可适当降低分辨率、步数或检查显存占用后重试。`
      : `本机 GPU 单张生成超过 ${Math.round(queue.generationBudgetMs(job) / 1000)} 秒仍未完成，已中止本次生成。可适当降低分辨率或步数后重试。`
    return Object.assign(new Error(message), {
      code: 'generate_timeout',
      stalled: Boolean(cause?.stalled),
    })
  }
  return Object.assign(
    new Error(
      `等待单张远端结果超过 ${Math.round(queue.generationBudgetMs(job) / 1000)} 秒，结果尚未确认，远端可能仍在处理。请查看运行日志后再决定是否重新生成。`,
    ),
    { code: 'generate_timeout' },
  )
}

export function generationBudgetMs(queue, job) {
  if (job?.provider === 'local-gpu') {
    // 生产默认（>= 10 分钟）下本机所有模型统一给足 60 分钟总预算，改由 stallTimeoutMs 捕获真正卡死，
    // 避免 Chroma 等重型模型在慢速稳定推进时撞上 600s 硬超时；测试传入较小 generateTimeoutMs 时仍尊重覆盖。
    if (
      /^quality-q[48]$/.test(job.variantId || '') ||
      queue.options.generateTimeoutMs >= TIMEOUTS.remoteJobMs
    ) {
      return Math.max(queue.options.generateTimeoutMs, 60 * 60 * 1000)
    }
  }
  if (job?.tool === 'video' && queue.options.generateTimeoutMs >= TIMEOUTS.remoteJobMs) {
    // 自托管开源视频首跑需冷下载 13–43 GB 权重再推理 1–5 分钟，10 分钟默认预算容易在下载+去噪期误判超时。
    return Math.max(queue.options.generateTimeoutMs, 30 * 60 * 1000)
  }
  return queue.options.generateTimeoutMs
}

export async function runRemoteImage(
  queue,
  job,
  payload,
  { endpoint, token, total, done, remainingMs, prefetched = null, onReadyForPrefetch = null },
) {
  const signal = jobSignalOf(queue, job)
  delete job.remoteStage
  delete job.remotePhase
  delete job.preview
  job.progress = { done, total }
  const liveEndpoint = () => queue.session?.connection?.()?.endpoint || endpoint
  // 提交前已收到取消：不再向远端提交一张注定被丢弃的图。
  if (job.cancelRequested || queue.disposed) throw new JobCancelled()
  // A local submit may prepare a private HF/URL LoRA or switch the sd-server model.
  const submitMs =
    job.provider === 'local-gpu' ? Math.min(remainingMs, 35 * 60 * 1000) : TIMEOUTS.remoteSubmitMs
  const submitStartedAt = Date.now()
  const hasLora = Boolean(payload?.pipeline?.lora || payload?.pipeline?.styleLora)
  if (!prefetched?.job_id && job.provider === 'local-gpu' && hasLora && done === 0) {
    job.stage = '准备本机 LoRA'
    queue.changed?.()
  }
  const submitted = prefetched?.job_id
    ? prefetched
    : await submitGenerate(endpoint, token, payload, submitMs, queue.ctx, signal, { e2ee: queue.e2ee })
  if (job.stage === '准备本机 LoRA') {
    job.stage = total > 1 ? `生成中 ${Math.min(done + 1, total)}/${total}` : '生成中'
    queue.changed?.()
  }
  job.remoteJobId = submitted.job_id
  // 非逐张循环路径（upscale / 3D / 视频 / 工坊）也注册同一套在途取消钩子。
  if (
    typeof job.cancelInFlight !== 'function'
    && (job.provider === 'local-gpu' || queue.remoteSupportsCancel?.() === true)
  ) {
    job.cancelInFlight = () => {
      const targetEndpoint = liveEndpoint()
      return cancelRemoteJob(
        targetEndpoint, token, job.remoteJobId, 5000, queue.ctx,
        { e2ee: queue.e2ee, connection: { endpoint: targetEndpoint, token } },
      )
    }
  }
  if (job.cancelRequested || queue.disposed) {
    // 取消发生在提交返回之前：立刻撤回刚创建的远端任务，随后按取消收敛。
    const targetEndpoint = liveEndpoint()
    await cancelRemoteJob(targetEndpoint, token, job.remoteJobId, 5000, queue.ctx, {
      e2ee: queue.e2ee,
      connection: { endpoint: targetEndpoint, token },
    }).catch(() => {})
    throw new JobCancelled()
  }

  let prefetchTriggered = false
  const maybeTriggerPrefetch = (step, steps, phase) => {
    if (prefetchTriggered || typeof onReadyForPrefetch !== 'function') return
    if (job.cancelRequested || queue.disposed) return
    const pastHalf =
      Number.isFinite(step) &&
      Number.isFinite(steps) &&
      steps > 0 &&
      step >= Math.max(1, Math.ceil(steps * 0.5))
    if (pastHalf || phase === 'finalizing') {
      prefetchTriggered = true
      onReadyForPrefetch()
    }
  }

  // SSE 进度（协议 v2）：只降低延迟，任务终态仍以 /job 为准；断流或旧 Worker 静默回退轮询。
  // 一个宿主 job 会拆成多张远端 job，事件按 remoteJobId 过滤，避免上一张的步数串到下一张。
  let stream = null
  const completion = new AbortController()
  let active = true
  const phaseRank = {
    'remote-queued': 0,
    loading: 1,
    running: 2,
    finalizing: 3,
  }
  const advancePhase = (phase) => {
    if (typeof phase !== 'string' || !phase) return
    if (phase.startsWith('video:')) {
      job.remotePhase = phase
      const mapped = phase === 'video:download' ? 'loading' : 'running'
      if ((phaseRank[job.remoteStage] ?? -1) <= phaseRank[mapped]) job.remoteStage = mapped
      return
    }
    const stage = phase === 'queued' ? 'remote-queued' : phase
    if (stage in phaseRank && (phaseRank[job.remoteStage] ?? -1) <= phaseRank[stage])
      job.remoteStage = stage
  }
  const receivePreview = (value) => {
    const preview = generationPreviewOf(value)
    if (preview && (!job.preview || preview.step > job.preview.step)) job.preview = preview
  }
  if (queue.remoteEventsEnabled()) {
    let sseE2eeSession = null
    let canOpenEvents = true
    if (queue.e2ee) {
      try {
        sseE2eeSession = await queue.e2ee.session()
      } catch (error) {
        // E2EE 握手或验签异常时不回退建立明文 SSE 连接；终态与报错交由 waitForJob 接管。
        canOpenEvents = false
        queue.log?.debug?.(`SSE 跳过建立（E2EE 不可用）：${String(error?.message ?? error).slice(0, 120)}`)
      }
    }
    if (canOpenEvents) {
      stream = openEvents(endpoint, token, {
        signal,
        e2eeSession: sseE2eeSession,
      onEvent: (event) => {
        if (!active || event?.event !== 'job' || event?.data?.id !== submitted.job_id) return
        if (['done', 'failed', 'cancelled'].includes(event.data.status)) completion.abort()
        receivePreview(event.data.preview)
        const eventPhase = event.data.phase
        if (
          ['queued', 'loading', 'running', 'finalizing'].includes(eventPhase) ||
          (typeof eventPhase === 'string' && eventPhase.startsWith('video:'))
        ) {
          advancePhase(eventPhase)
        }
        const download = normalizeRemoteDownload(event.data?.progress?.download)
        const step = Number(event.data?.progress?.step)
        const steps = Number(event.data?.progress?.steps)
        const hasSteps = Number.isFinite(step) && Number.isFinite(steps) && steps > 0
        if (!hasSteps && !download) return
        const current = job.progress ?? { done, total }
        job.progress = {
          ...current,
          ...(hasSteps
            ? {
                step: Math.max(
                  current.step || 0,
                  Math.max(0, Math.min(Math.round(step), Math.round(steps))),
                ),
                steps: Math.round(steps),
              }
            : {}),
          ...(download
            ? { download }
            : eventPhase && eventPhase !== 'video:download'
              ? { download: null }
              : {}),
        }
      },
      onError: () => {},
      })
      void stream.ready.catch(() => {
        // 401/404/网络失败：SSE 只是加速通道，失败不改变任务路径。
      })
    }
  }

  let response
  const localStallTimeoutMs =
    job.provider === 'local-gpu' && queue.options.generateTimeoutMs >= TIMEOUTS.remoteJobMs
      ? (queue.options.localStallTimeoutMs ?? 6 * 60 * 1000)
      : 0
  try {
    response = await waitForJob(liveEndpoint(), token, submitted.job_id, {
      getEndpoint: liveEndpoint,
      timeoutMs: Math.max(1, remainingMs - (Date.now() - submitStartedAt)),
      stallTimeoutMs: localStallTimeoutMs,
      // 测试可把这些时序调小；生产不传时由 waitForJob 回落到 contract 默认值。
      // provider 可声明自己的单次轮询超时（Colab 大响应经隧道更慢，8s 不够）。
      requestMs: queue.session?.provider?.jobRequestTimeoutMs,
      // 本机 GPU 走 127.0.0.1 回环，无网络隧道开销；缩短轮询间隔消除张间 0~2s 空等。
      pollMs: queue.options.pollMs ?? (job.provider === 'local-gpu' ? 250 : job.provider === 'colab' ? 1000 : undefined),
      completionSignal: completion.signal,
      failureGraceMs: queue.options.pollFailureGraceMs,
      backoffMaxMs: queue.options.pollBackoffMaxMs,
      resumeMaxAttempts: queue.options.resumeMaxAttempts,
      ctx: queue.ctx,
      signal,
      e2ee: queue.e2ee,
      // 隧道重建超过容忍窗口后，用同一张的幂等键重投：命中则接回原 job，不重复入队。
      resubmit: async () => {
        const resumed = await submitGenerate(
          liveEndpoint(),
          token,
          payload,
          submitMs,
          queue.ctx,
          signal,
          { e2ee: queue.e2ee },
        )
        job.remoteJobId = resumed.job_id
        queue.log.warn(
          `remote_resume jobId=${job.id} remoteJobId=${resumed.job_id} tool=${job.tool ?? 'generate'} ` +
            `index=${done + 1}/${total}`,
        )
        return resumed.job_id
      },
      onProgress: (snapshot) => {
        receivePreview(snapshot?.preview)
        const phase =
          snapshot?.phase ||
          (snapshot?.status === 'queued'
            ? 'queued'
            : Number(snapshot?.progress?.steps) > 0 || snapshot?.load_seconds != null
              ? 'running'
              : '')
        if (
          ['queued', 'loading', 'running', 'finalizing'].includes(phase) ||
          (typeof phase === 'string' && phase.startsWith('video:'))
        ) {
          advancePhase(phase)
        }
        // 当前张尚未落盘时不能提前把「正在生成」推进到下一张。
        const completed = done
        if (snapshot?.status === 'done') job.remoteStage = 'finalizing'
        // stage 文本保持旧语义（done+1 表示「正在出第几张」），结构化 progress 给准确完成数。
        // 步数优先取本次 /job 快照（协议 v2 的 progress.step/steps）：这样即使 SSE 被代理
        // 100 秒超时切断（RunPod HTTP proxy）或旧 daemon 不支持 SSE，轮询也能驱动步数进度。
        const snapshotStep = Number(snapshot?.progress?.step)
        const snapshotSteps = Number(snapshot?.progress?.steps)
        const step = Number.isFinite(snapshotStep) ? snapshotStep : job.progress?.step
        const steps =
          Number.isFinite(snapshotSteps) && snapshotSteps > 0 ? snapshotSteps : job.progress?.steps
        const download = normalizeRemoteDownload(snapshot?.progress?.download)
        job.progress = {
          done: completed,
          total,
          ...(Number.isFinite(steps) && steps > 0
            ? {
                step: Math.max(
                  job.progress?.step || 0,
                  Math.max(0, Math.min(Math.round(step ?? 0), Math.round(steps))),
                ),
                steps: Math.round(steps),
              }
            : {}),
          ...(download ? { download } : {}),
        }
        maybeTriggerPrefetch(
          job.progress?.step,
          job.progress?.steps,
          snapshot?.status === 'done' ? 'finalizing' : phase,
        )
        job.stage =
          snapshot?.status === 'done'
            ? '正在接收结果'
            : total > 1
              ? `生成中 ${Math.min(completed + 1, total)}/${total}`
              : '生成中'
      },
    })
  } catch (error) {
    if (error?.code === 'generate_timeout') {
      if (job.provider === 'local-gpu' && job.remoteJobId) {
        const targetEndpoint = liveEndpoint()
        await cancelRemoteJob(targetEndpoint, token, job.remoteJobId, 5000, queue.ctx, {
          e2ee: queue.e2ee,
          connection: { endpoint: targetEndpoint, token },
        }).catch(() => {})
      }
      throw queue.generateTimeoutError(job, error)
    }
    if (isCancellation(error) || job.cancelRequested) throw new JobCancelled()
    throw error
  } finally {
    active = false
    stream?.close()
  }
  applyRemoteMetrics(job, response)
  const workerSeconds = Number(response?.execution_seconds)
  if (response?.execution_seconds != null && Number.isFinite(workerSeconds) && workerSeconds >= 0) {
    job.pollOverheadMs = (job.pollOverheadMs || 0) +
      Math.max(0, Date.now() - submitStartedAt - Math.round(workerSeconds * 1000))
  }
  if (queue.disposed) {
    throw Object.assign(new Error('插件已卸载'), { code: 'disposed' })
  }
  return response
}

/**
 * 把 `/job` 快照里的可选性能字段写进 job（供看板与云端遥测取用）。
 *
 * 全部字段都是向后兼容的可选扩展：旧 Worker 不回报时保持默认（加载 0 / 下载 undefined / 显存 null），
 * 非法值（负值 / NaN）一律忽略，绝不让脏数据污染聚合。
 */
export function applyRemoteMetrics(job, response) {
  if (!job || typeof job !== 'object') return job
  const remoteSeconds = Number(response?.execution_seconds)
  if (response?.execution_seconds != null && Number.isFinite(remoteSeconds) && remoteSeconds >= 0) {
    job.remoteExecutionMs = (job.remoteExecutionMs || 0) + Math.round(remoteSeconds * 1000)
  }
  // Worker 回报的模型加载耗时（秒）：多图任务按次累加（热机复用为 0，避免第 2 张覆盖第 1 张）。
  // 兼容视频 / 3D 远端结果把 load_seconds / loadSeconds 写在 results[0] 或其 report 内的情况。
  const firstResult = Array.isArray(response?.results) ? response.results[0] : null
  const fallbackLoad =
    firstResult?.load_seconds ??
    firstResult?.report?.loadSeconds ??
    firstResult?.execution_report?.loadSeconds
  const rawLoad =
    response?.load_seconds !== undefined && response?.load_seconds !== null
      ? response.load_seconds
      : fallbackLoad
  const loadSeconds = Number(rawLoad)
  const rawDownloadSeconds = Number(response?.download_seconds)
  const download = Number.isFinite(rawDownloadSeconds) && rawDownloadSeconds >= 0 ? rawDownloadSeconds : 0
  if (Number.isFinite(loadSeconds) && loadSeconds >= 0) {
    // ensure_pipeline measures download + construction. Native sd-cpp has no
    // download_seconds; split each remote response before accumulating a batch.
    const exclusiveLoad = Math.max(0, loadSeconds - download)
    job.loadSeconds =
      Math.round(((Number.isFinite(job.loadSeconds) ? job.loadSeconds : 0) + exclusiveLoad) * 1000) /
      1000
  }
  if (typeof response?.cold_start === 'boolean') {
    job.coldStart = job.coldStart === true || response.cold_start
  }
  // 下载耗时（协议扩展，缓存命中为 0）：与加载耗时分开记账，看板据此拆出「下载」段。
  if (response?.download_seconds !== undefined && response?.download_seconds !== null) {
    const downloadSeconds = Number(response.download_seconds)
    if (Number.isFinite(downloadSeconds) && downloadSeconds >= 0)
      job.downloadSeconds = (job.downloadSeconds || 0) + downloadSeconds
  }
  // 显存峰值（协议 v2 可选字段，旧 Worker 缺省时保持 null）。
  const peakVram = Number(response?.peak_vram_mb ?? response?.gpu_memory?.max_allocated_mb)
  if (Number.isFinite(peakVram) && peakVram > 0) job.peakVramMb = Math.max(job.peakVramMb || 0, Math.round(peakVram))
  return job
}

export async function persistResult(queue, job, results, { startedAt, modelId }) {
  if (queue.disposed) {
    throw Object.assign(new Error('插件已卸载'), { code: 'disposed' })
  }
  const persistStartedAt = Date.now()
  const output = await saveJobOutput(queue.ctx, job, results)
  job.persistMs = Math.max(0, Date.now() - persistStartedAt)
  job.finishedAt = isoNow()
  job.seconds = Math.round((Date.now() - startedAt) / 100) / 10
  if (queue.disposed) {
    throw Object.assign(new Error('插件已卸载'), { code: 'disposed' })
  }
  job.output = output
  job.modelId = modelId ?? job.modelId
  job.status = 'done'
  job.error = null
  job.stage = '完成'
  job.sessionState = queue.session.snapshot().state
  const metrics = traceMetricsOf(job, results, { startedAt })
  emitRunTrace(queue, job, metrics, 'done')
  queue.options.onJobTelemetry?.('generate_done', {
    tool: job.tool ?? 'generate',
    provider: job.provider ?? '',
    presetId: job.presetId ?? '',
    device: job.device ?? '',
    count: job.output?.images?.length ?? job.params?.count ?? 1,
    seconds: job.seconds ?? 0,
    coldStart: metrics.coldStart,
    queueWaitMs: metrics.queueWaitMs,
    downloadMs: metrics.downloadMs,
    loadMs: metrics.loadMs,
    inferMs: metrics.inferMs,
    totalMs: metrics.totalMs,
    peakVramMb: metrics.peakVramMb,
    source: job.source ?? 'studio',
    transferMs: metrics.transferMs,
    pollOverheadMs: metrics.pollOverheadMs,
  })
}

/** 写一条本地性能账本记录（云端遥测由 onJobTelemetry 另行裁剪上报）。 */
export function emitRunTrace(queue, job, metrics, status) {
  if (typeof queue.options.onTrace !== 'function') return
  try {
    queue.options.onTrace({
      type: 'run',
      provider: job.provider ?? '',
      vendor: job.vendor ?? '',
      tool: job.tool ?? 'generate',
      presetId: job.presetId ?? '',
      variantId: job.variantId ?? '',
      device: job.device ?? '',
      width: job.params?.width ?? null,
      height: job.params?.height ?? null,
      steps: job.params?.steps ?? null,
      count: job.output?.images?.length ?? job.params?.count ?? 1,
      status,
      coldStart: metrics.coldStart === true,
      queueWaitMs: metrics.queueWaitMs,
      downloadMs: metrics.downloadMs,
      loadMs: metrics.loadMs,
      inferMs: metrics.inferMs,
      execMs: metrics.execMs,
      transferMs: metrics.transferMs,
      pollOverheadMs: metrics.pollOverheadMs,
      workerOverheadMs: metrics.workerOverheadMs,
      persistMs: metrics.persistMs,
      totalMs: metrics.totalMs,
      peakVramMb: metrics.peakVramMb,
      source: job.source ?? 'studio',
      errorCode: job.error?.code ?? '',
    })
  } catch {}
}

/**
 * 任务分段耗时（看板与云端遥测共用同一口径）。
 *
 * - queueWaitMs：入队 → 真正开始执行（含等待会话就绪）；
 * - loadMs：Worker 本次回报的模型加载耗时；缺省 0（热机复用）；
 * - inferMs：results[].seconds 求和，不含下载 / 加载 / 回传；
 * - execMs：本机模型准备 + 开始执行 → 产物落盘；totalMs：入队 → 产物落盘；
 * - coldStart：显式冷启标记，旧 Worker 回退到 loadMs > 1000 或下载耗时。
 */
export function traceMetricsOf(job, results = [], { startedAt = null } = {}) {
  const createdAt = Date.parse(job.createdAt ?? '')
  const preparedAt = Date.parse(job.preparedAt ?? '')
  const executionStartedAt = Number.isFinite(startedAt)
    ? startedAt
    : Date.parse(job.startedAt ?? '')
  const finishedAt = Date.now()
  const rawLoadMs = Number.isFinite(job.loadSeconds) ? Math.max(0, Math.round(job.loadSeconds * 1000)) : 0
  const prepareMs =
    Number.isFinite(job.prepareMs) && job.prepareMs > 0 ? Math.round(job.prepareMs) : null
  const rawDownloadMs = Number.isFinite(job.downloadSeconds)
    ? Math.max(0, Math.round(job.downloadSeconds * 1000)) + (prepareMs || 0)
    : prepareMs
  const inferSeconds = Array.isArray(results)
    ? results.reduce((sum, item) => {
        const raw = item?.seconds ?? item?.elapsed_seconds
        const value = Number(raw)
        return sum + (Number.isFinite(value) && value > 0 ? value : 0)
      }, 0)
    : 0
  const execMs = Number.isFinite(executionStartedAt)
    // Local preparation precedes startedAt. Include it so exec = total - queue
    // remains consistent with the download segment and preparedAt queue base.
    ? Math.max(0, finishedAt - executionStartedAt) + (prepareMs || 0)
    : null
  const downloadMs = rawDownloadMs === null ? null : Math.min(rawDownloadMs, execMs ?? rawDownloadMs)
  const loadMs = Math.min(rawLoadMs, execMs === null ? rawLoadMs : Math.max(0, execMs - (downloadMs || 0)))
  const rawInferMs = Math.round(inferSeconds * 1000)
  // Legacy elapsed_seconds may cover the whole execution. Bound such values
  // only after splitting download and construction; never double-count loading.
  const nonInferExecMs = loadMs + (Number.isFinite(downloadMs) && downloadMs > 0 ? downloadMs : 0)
  const inferMs = execMs === null ? rawInferMs : Math.min(rawInferMs, Math.max(0, execMs - nonInferExecMs))
  const totalMs = Number.isFinite(createdAt) ? Math.max(0, finishedAt - createdAt) : execMs
  const queueBaseAt =
    Number.isFinite(preparedAt) && (!Number.isFinite(createdAt) || preparedAt >= createdAt)
      ? preparedAt
      : createdAt
  const queueWaitMs =
    Number.isFinite(queueBaseAt) && Number.isFinite(executionStartedAt)
      ? Math.max(0, executionStartedAt - queueBaseAt)
      : null
  const hasDownload = Number.isFinite(downloadMs) && downloadMs > 0
  // 优先采信引擎/桥接层显式回报的 coldStart（区分真正冷启与 params=disk 热机复用）；
  // 旧 Worker 缺省时回落到 loadMs > 1s 或权重下载口径。
  const coldStart =
    typeof job.coldStart === 'boolean' ? job.coldStart || hasDownload : loadMs > 1000 || hasDownload
  return {
    queueWaitMs,
    ...(prepareMs !== null ? { prepareMs } : {}),
    downloadMs,
    loadMs,
    inferMs,
    execMs,
    transferMs: Number.isFinite(job.transferMs) ? job.transferMs : null,
    // Includes submit/response transport plus polling delay; excludes Worker execution.
    pollOverheadMs: Number.isFinite(job.pollOverheadMs) ? job.pollOverheadMs : null,
    workerOverheadMs: Number.isFinite(job.remoteExecutionMs)
      ? Math.max(0, job.remoteExecutionMs - rawLoadMs - (job.downloadSeconds || 0) * 1000 - rawInferMs) : null,
    persistMs: Number.isFinite(job.persistMs) ? job.persistMs : null,
    totalMs,
    peakVramMb: Number.isFinite(job.peakVramMb) ? job.peakVramMb : null,
    coldStart,
  }
}

export async function retainedResults(queue, job) {
  if ((job.params.count ?? 1) <= 1 || !job.output?.images?.length) return []
  const retained = []
  for (const image of job.output.images) {
    const source = await resolveOutputPath(queue.ctx, image.path)
    if (!source)
      throw Object.assign(new Error('已保留产物不存在，请手动重新提交'), {
        code: 'invalid_path',
      })
    retained.push({
      tempPath: source.absolute,
      seed: image.seed,
      width: image.width,
      height: image.height,
      seconds: image.seconds,
    })
  }
  return retained
}

export async function finalizeCancelled(
  queue,
  job,
  { startedAt = null, results = [], modelId = null } = {},
) {
  job.cancelRequested = true
  if (job.status === 'cancelled') {
    job.sessionState = sessionStateOf(queue.session)
    if (job.finishedAt == null) job.finishedAt = isoNow()
    queue.wakeWaiters(job.id)
    return
  }

  const completed = Array.isArray(results) ? results : []
  job.finishedAt = isoNow()
  if (Number.isFinite(startedAt)) job.seconds = Math.round((Date.now() - startedAt) / 100) / 10
  if (completed.length > 0 && !queue.disposed) {
    job.output = await saveJobOutput(queue.ctx, job, completed)
    job.modelId = modelId ?? job.modelId
  }
  job.status = 'cancelled'
  job.stage = '已取消'
  job.error = null
  job.sessionState = sessionStateOf(queue.session)
  emitRunTrace(queue, job, traceMetricsOf(job, completed, { startedAt }), 'canceled')
  // 只记结构化摘要（jobId/张数），不记 prompt / negativePrompt 正文。
  queue.log.info(
    `job_cancelled jobId=${job.id} disposition=cooperative images=${job.output?.images?.length ?? 0} ` +
      `total=${job.params.count}`,
  )
  if (!queue.runningByLane.get(laneOf(job)).has(job)) queue.wakeWaiters(job.id)
}
