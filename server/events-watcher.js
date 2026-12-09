/**
 * 后端内存状态变化观察器（Wave 1.3 SSE 桥接层）。
 *
 * 仅在有活跃 SSE 订阅者时以轻量内存摘要比对 `session.snapshot()` 与 `queue.list()`，
 * 零磁盘 IO、零网络请求；仅在状态或进度真正发生变化时通过 `eventBus.emit()` 推送
 * `compute.state`、`job.updated`、`job.progress`、`job.completed`、`job.failed` 与 `library.changed`。
 */

const WATCH_INTERVAL_MS = 450

function sessionDigestOf(session) {
  try {
    const snap = session?.snapshot?.()
    if (!snap || typeof snap !== 'object') return { key: '', payload: null }
    const key = [
      snap.provider ?? '',
      snap.state ?? '',
      snap.phase ?? '',
      snap.ready === true ? '1' : '0',
      snap.message ?? '',
      snap.error?.code ?? '',
    ].join('|')
    return {
      key,
      payload: {
        provider: snap.provider ?? '',
        phase: snap.phase ?? snap.state ?? '',
        ready: snap.state === 'ready' || snap.ready === true,
        message: snap.message ?? snap.error?.message ?? '',
      },
    }
  } catch {
    return { key: '', payload: null }
  }
}

function downloadDigestKeyOf(download) {
  if (!download || typeof download !== 'object') return ''
  return [
    download.file ?? '',
    download.bytesDone ?? download.bytes_done ?? '',
    download.bytesTotal ?? download.bytes_total ?? '',
    download.percent ?? '',
    download.speedBps ?? download.speed_bps ?? '',
    download.etaSec ?? download.eta_sec ?? '',
  ].join(':')
}

function modelPrepDigestKeyOf(prep) {
  if (!prep || typeof prep !== 'object') return ''
  return [
    prep.phase ?? '',
    prep.downloadedBytes ?? '',
    prep.totalBytes ?? '',
    prep.speedBps ?? '',
    prep.etaSec ?? '',
    prep.file ?? '',
  ].join(':')
}

function jobDigestOf(job) {
  const step = Number(job?.progress?.step ?? 0)
  const totalSteps = Number(job?.progress?.steps ?? 0)
  const done = Number(job?.progress?.done ?? 0)
  const total = Number(job?.progress?.total ?? 0)
  const progress =
    totalSteps > 0 ? Math.min(1, Math.max(0, step / totalSteps)) : job?.status === 'done' ? 1 : 0
  const previewUrl = typeof job?.preview?.url === 'string' ? job.preview.url : ''
  const stageCode = typeof job?.stageCode === 'string' ? job.stageCode : ''
  const download =
    job?.progress?.download && typeof job.progress.download === 'object'
      ? { ...job.progress.download }
      : null
  const modelPreparation =
    job?.modelPreparation && typeof job.modelPreparation === 'object'
      ? { ...job.modelPreparation }
      : null
  const downloadKey = downloadDigestKeyOf(download)
  const prepKey = modelPrepDigestKeyOf(modelPreparation)
  return {
    id: String(job?.id ?? ''),
    status: String(job?.status ?? ''),
    stage: String(job?.stage ?? ''),
    stageCode,
    step,
    totalSteps,
    done,
    total,
    progress,
    download,
    modelPreparation,
    downloadKey,
    prepKey,
    preview: job?.status === 'running' ? (job?.preview ?? null) : null,
    error: job?.error ?? null,
    key: `${job?.status ?? ''}|${stageCode}|${job?.stage ?? ''}|${done}/${total}|${step}/${totalSteps}|${previewUrl}|${downloadKey}|${prepKey}|${job?.error?.code ?? ''}`,
  }
}

export function createEventsWatcher({ eventBus, session, queue, intervalMs = WATCH_INTERVAL_MS } = {}) {
  if (!eventBus) return { dispose() {} }
  let lastSessionKey = ''
  const lastJobs = new Map()
  let timer = null

  function tick() {
    if (eventBus.clientCount() === 0) return

    const sessionDigest = sessionDigestOf(session)
    if (sessionDigest.key && sessionDigest.key !== lastSessionKey) {
      const hadPrev = lastSessionKey !== ''
      lastSessionKey = sessionDigest.key
      if (hadPrev && sessionDigest.payload) {
        eventBus.emit('compute.state', sessionDigest.payload)
      }
    }

    let jobs = []
    try {
      jobs = Array.isArray(queue?.list?.(30)) ? queue.list(30) : []
    } catch {
      jobs = []
    }

    const seen = new Set()
    for (const raw of jobs) {
      const next = jobDigestOf(raw)
      if (!next.id) continue
      seen.add(next.id)
      const prev = lastJobs.get(next.id)
      if (!prev) {
        lastJobs.set(next.id, next)
        continue
      }
      if (prev.key === next.key) continue
      lastJobs.set(next.id, next)

      const payload = {
        jobId: next.id,
        status: next.status,
        progress: next.progress,
        step: next.step,
        totalSteps: next.totalSteps,
        done: next.done,
        total: next.total,
        stage: next.stage,
        stageCode: next.stageCode,
        download: next.download,
        modelPreparation: next.modelPreparation,
        preview: next.preview,
        error: next.error,
      }

      const transferChanged = next.downloadKey !== prev.downloadKey || next.prepKey !== prev.prepKey
      const inFlight = next.status === 'running' || next.status === 'waiting-session'

      if (next.status === 'done' && prev.status !== 'done') {
        eventBus.emit('job.completed', payload)
        eventBus.emit('library.changed', { action: 'added' })
      } else if ((next.status === 'failed' || next.status === 'cancelled') && prev.status !== next.status) {
        eventBus.emit('job.failed', payload)
      } else if (
        (inFlight && transferChanged) ||
        (next.status === 'running' &&
          (next.step !== prev.step ||
            next.stage !== prev.stage ||
            next.stageCode !== prev.stageCode ||
            next.done !== prev.done ||
            next.preview?.url !== prev.preview?.url))
      ) {
        eventBus.emit('job.progress', payload)
      } else {
        eventBus.emit('job.updated', payload)
      }
    }

    for (const id of [...lastJobs.keys()]) {
      if (!seen.has(id)) lastJobs.delete(id)
    }
  }

  timer = setInterval(tick, intervalMs)
  timer.unref?.()

  return {
    tick,
    dispose() {
      if (timer) {
        clearInterval(timer)
        timer = null
      }
      lastJobs.clear()
    },
  }
}
