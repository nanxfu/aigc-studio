import { createHash } from 'node:crypto'
import { runtimePlanFilesOf } from '../shared/runtime-plans.js'
import { LOCAL_GPU_ENGINES } from '../shared/local-gpu-assets.js'

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  return JSON.stringify(value)
}

/** Hash resolved execution content, including the reused asset table. Release
 * priority, measurements, aliases and presentation compatibility fields are not
 * execution. */
export function runtimePlanDigest(model, plan) {
  const { digest, compatibility, presentation, ...execution } = plan
  const edition = model.editions.find((item) => item.id === plan.editionId)
  const engineAssets = plan.runtime.engine === 'sd-cpp'
    ? plan.runtime.backends.map((backend) => LOCAL_GPU_ENGINES[backend]) : null
  return createHash('sha256').update(canonical({ modelId: model.id, edition, execution, engineAssets, files: runtimePlanFilesOf(model, plan) })).digest('hex')
}

export function stampRuntimePlans(model) {
  if (!model.runtimePlans) return model
  return { ...model, runtimePlans: model.runtimePlans.map((plan) => ({ ...plan, digest: runtimePlanDigest(model, plan) })) }
}

/** Append-only digest ledger: a changed execution must get a new revision.
 * Old entries stay in the ledger when a plan is retired or revised. */
export function extendRuntimePlanLock(models, previous = {}) {
  const next = { ...previous }
  for (const model of models) for (const plan of model.runtimePlans || []) {
    const key = `${model.id}/${plan.id}@${plan.revision}`
    const digest = runtimePlanDigest(model, plan)
    if (previous[key] && previous[key] !== digest) throw new Error(`${key}: execution changed without a new plan revision`)
    next[key] = digest
  }
  return Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)))
}
