import { SPATIAL3DGS } from '../../shared/contract.js'
import { WORKSHOP_TOOLS } from './validator.js'

export const LANE_CONCURRENCY = Object.freeze({
  'remote-gpu': 1, 'local-gpu': 1, 'local-workshop': 2, 'cloud-api': 3,
})
export const TERMINAL_STATUS = new Set(['done', 'failed', 'cancelled'])

export function laneOf(job) {
  if ((WORKSHOP_TOOLS.includes(job.tool) || job.tool === SPATIAL3DGS.op) && job.execution === 'local') {
    return 'local-workshop'
  }
  if (job.provider === 'cloud-api') return 'cloud-api'
  return job.provider === 'local-gpu' ? 'local-gpu' : 'remote-gpu'
}

export function dependenciesReady(job, jobs) {
  return (job.dependsOn ?? []).every(id => jobs.find(item => item.id === id)?.status === 'done')
}

const HIGH_RES_PIXELS = 1_200_000

export function runtimeAffinityOf(job) {
  const width = Number(job?.params?.width)
  const height = Number(job?.params?.height)
  return {
    hasControl: Boolean(job?.control),
    highResolution: Number.isFinite(width) && Number.isFinite(height) && width * height > HIGH_RES_PIXELS,
  }
}

export function pickNext(pending, lane, { jobs, affinityBatching = true, session = null, previous = null, now = Date.now(), isLocalModelReady = null }) {
  const candidates = pending.filter(job => laneOf(job) === lane && job.status === 'queued'
    && (!job.retryAt || job.retryAt <= now) && dependenciesReady(job, jobs))
  const eligible = lane === 'local-gpu' && typeof isLocalModelReady === 'function'
    ? candidates.filter(job => isLocalModelReady(job))
    : candidates
  if (!eligible.length) return null
  const priority = Math.max(...eligible.map(job => job.priority ?? 0))
  const peers = eligible.filter(job => (job.priority ?? 0) === priority)
  if (priority > 0 || !affinityBatching || !['remote-gpu', 'local-gpu'].includes(lane)) return peers[0]
  const ready = session?.state === 'ready'
    ? (previous?.provider === session.provider ? previous : session)
    : previous
  if (!ready) return peers[0]
  const sameVariant = peers.filter(job => job.provider === ready.provider && job.presetId === ready.presetId
    && (job.variantId ?? null) === (ready.variantId ?? null))
  if (sameVariant.length > 0) {
    if (lane === 'local-gpu' && typeof ready.hasControl === 'boolean') {
      const exactRuntime = sameVariant.find(job => {
        const affinity = runtimeAffinityOf(job)
        return affinity.hasControl === ready.hasControl
          && (typeof ready.highResolution !== 'boolean' || affinity.highResolution === ready.highResolution)
      })
      if (exactRuntime) return exactRuntime
    }
    return sameVariant[0]
  }
  return peers.find(job => job.provider === ready.provider && job.presetId === ready.presetId)
    ?? peers[0]
}

export function hasDependencyCycle(items) {
  const visiting = new Set(), visited = new Set()
  const byId = new Map(items.map(job => [job.id, job]))
  function visit(id) {
    if (visiting.has(id)) return true
    if (visited.has(id) || !byId.has(id)) return false
    visiting.add(id)
    if ((byId.get(id).dependsOn ?? []).some(visit)) return true
    visiting.delete(id)
    visited.add(id)
    return false
  }
  return items.some(job => visit(job.id))
}

export function isTransientError(error) {
  const code = String(error?.code ?? '')
  const message = String(error?.message ?? '')
  if (/cancel|stopped|disposed|invalid|auth|unauthorized|forbidden|oom|out.of.memory|quota|billing|balance|unsupported|not.configured|content.policy/i.test(`${code} ${message}`)) return false
  if ([429, 502, 503, 504].includes(Number(error?.status ?? error?.statusCode))) return true
  return /^(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|UND_ERR_CONNECT_TIMEOUT|network_error|fetch_failed|remote_unavailable|health_failed|worker_unreachable)$/.test(code)
    || /\b(429|502|503|504)\b|fetch failed|network.*(timeout|error)|socket hang up|connection reset|网络.*超时/i.test(message)
}
