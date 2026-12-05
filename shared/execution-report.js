/** Normalized "what actually ran" report attached to completed generations.
 *
 * The Worker is authoritative when it can report its loaded pipeline; the
 * Host falls back to the frozen runtime plan for older Workers.  Keep the
 * shape small and free of secrets: no tokens, URLs or local filesystem paths.
 */

import { normalizeVersion } from './version-requirements.js'

export const EXECUTION_REPORT_KEYS = [
  'engine', 'engineVersion', 'precision', 'backend', 'offload', 'downgraded', 'planId', 'planDigest',
  'offloadStrategy', 'groupBlocksPerGroup', 'layerwiseCasting', 'memoryFallback',
]

const text = (value, limit = 160) => typeof value === 'string' && value.trim()
  ? value.trim().slice(0, limit) : null
const bool = (value) => (typeof value === 'boolean' ? value : null)
const version = (value) => {
  const normalized = normalizeVersion(value)
  return normalized ? normalized.text.slice(0, 80) : null
}

/** Normalize a report from a Worker result or a clustered runtime plan. */
export function normalizeExecutionReport(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const engine = ['diffusers', 'sd-cpp', 'cloud-api'].includes(value.engine) ? value.engine : null
  const report = {
    engine,
    engineVersion: version(value.engineVersion),
    precision: text(value.precision, 40),
    backend: text(value.backend, 24),
    offload: bool(value.offload),
    downgraded: value.downgraded === true,
    ...(text(value.offloadStrategy, 40) ? { offloadStrategy: text(value.offloadStrategy, 40) } : {}),
    ...(Number.isSafeInteger(value.groupBlocksPerGroup) && value.groupBlocksPerGroup > 0
      ? { groupBlocksPerGroup: value.groupBlocksPerGroup }
      : {}),
    ...(text(value.layerwiseCasting, 60) ? { layerwiseCasting: text(value.layerwiseCasting, 60) } : {}),
    ...(text(value.memoryFallback, 120) ? { memoryFallback: text(value.memoryFallback, 120) } : {}),
    ...(text(value.planId) ? { planId: text(value.planId) } : {}),
    ...(/^[a-f0-9]{64}$/.test(value.planDigest || '') ? { planDigest: value.planDigest } : {}),
  }
  return report
}

/** Build the fallback report from a runtime plan binding and environment. */
export function executionReportOf(runtimePlan, environment = null) {
  if (!runtimePlan || typeof runtimePlan !== 'object') return null
  const runtime = runtimePlan.runtime && typeof runtimePlan.runtime === 'object' ? runtimePlan.runtime : {}
  const components = Array.isArray(runtimePlan.components) ? runtimePlan.components : []
  const diffusion = components.find((item) => item?.role === 'diffusion')
  return normalizeExecutionReport({
    engine: runtime.engine,
    engineVersion: runtime.version ?? runtime.minVersion ?? environment?.engineVersion ?? null,
    precision: diffusion?.precision ?? null,
    backend: Array.isArray(runtime.backends) ? runtime.backends[0] : null,
    offload: runtime.options?.cpuOffload === true ? true : runtime.options?.cpuOffload === false ? false : null,
    downgraded: false,
    planId: runtimePlan.planId ?? null,
    planDigest: runtimePlan.planDigest ?? null,
  })
}
