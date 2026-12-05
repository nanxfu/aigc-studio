/** Host boundary for opt-in maintained execution. Legacy-only requests retain
 * their executor; a tier or replay identity opts into binding and verification.
 * Client-supplied execution content is never trusted. */
import {
  resolveRuntimePlan,
  runtimePlanEvidenceMatches,
  runtimePlanFilesOf,
} from '../shared/runtime-plans.js'

const fail = (code, message, reasons = []) => ({ ok: false, code, message, reasons })
const present = value => value !== undefined && value !== null && value !== ''
const identityKeys = ['modelId', 'generationTier', 'editionId', 'planId', 'planRevision', 'planDigest', 'providerId']
const withoutRuntimeSizePolicy = (result) => (
  result && typeof result === 'object' && !Object.hasOwn(result, 'sizePolicy')
    ? { ...result, sizePolicy: null }
    : result
)

export function runtimePlanIdentity(binding) {
  return binding ? Object.fromEntries(identityKeys.map(key => [key, binding[key]])) : null
}

export function runtimePlanRequestOf(request = {}) {
  const reference = request.reference
  const refs = request.references
  return { ...request,
    operation: request.tool === 'outpaint' ? 'outpaint' : reference ? (reference.mask || reference.maskB64 ? 'inpaint' : 'img2img') : 'generate',
    referenceCount: Array.isArray(refs) ? refs.length : 0,
    adapters: request.lora && request.lora.id !== 'none' ? [request.lora.id || request.lora.assetId || request.lora.repo || 'custom'] : [],
  }
}

export function resolveHostRuntimePlan(model, request, providerId, environment = {}, {
  minimumValidation = 'recommended',
} = {}) {
  if (model?.requiresRuntimePlan && request.generationTier === undefined && request.runtimePlan === undefined) {
    const tier = model.generationTiers.find(item => item.default)
    request = { ...request, generationTier: tier.id, variantId: request.variantId || 'full' }
  }
  if (request.generationTier === undefined && request.runtimePlan === undefined) return { ok: true, binding: null }
  if (!model?.runtimePlans?.length) return fail('invalid_request', '该模型尚未迁移到执行方案维护表')
  if (request.generationTier !== undefined && (typeof request.generationTier !== 'string' || !request.generationTier.trim())) {
    return fail('invalid_request', 'generationTier 必须是非空档位标识')
  }
  let selectedRequest = { ...request }
  if (request.runtimePlan !== undefined) {
    const expected = request.runtimePlan
    if (!expected || typeof expected !== 'object' || Array.isArray(expected)
      || !identityKeys.every(key => key === 'planRevision' ? Number.isInteger(expected[key]) && expected[key] > 0 : typeof expected[key] === 'string' && expected[key])) {
      return fail('invalid_request', 'runtimePlan 必须包含完整的历史方案身份')
    }
    const plan = model.runtimePlans.find(item => item.id === expected.planId && item.revision === expected.planRevision && item.digest === expected.planDigest)
    if (!plan || expected.modelId !== model.id || expected.providerId !== providerId || expected.editionId !== plan.editionId
      || !plan.providerIds.includes(providerId) || !plan.tierIds.includes(expected.generationTier)) {
      return fail('invalid_request', '历史执行方案已不可用或与本次模型/来源不一致，请明确选择当前方案')
    }
    if (present(request.generationTier) && request.generationTier.trim() !== expected.generationTier) return fail('invalid_request', '历史执行方案与 generationTier 冲突')
    if (present(request.variantId) && !plan.compatibility.aliases.includes(request.variantId)) return fail('invalid_request', '历史执行方案与 variantId 冲突')
    selectedRequest = { ...request, generationTier: expected.generationTier, variantId: plan.legacyVariantId }
  }
  const resolved = resolveRuntimePlan(model, selectedRequest, { ...environment, providerId }, { minimumValidation })
  if (!resolved.ok) {
    const messages = [...new Set((resolved.reasons || []).flatMap(item => item.reasons || [item]).map(item => item.message).filter(Boolean))]
    return fail('invalid_request', [resolved.message, ...messages].join('；'), [{ code: resolved.code, reasons: resolved.reasons }])
  }
  const capabilityUnknowns = resolved.public.reasons.filter(item => ['references_unknown', 'transparent_unknown', 'adapters_unknown'].includes(item.code))
  if (capabilityUnknowns.length) return fail('capability_missing', capabilityUnknowns.map(item => item.message).join('；'), capabilityUnknowns)
  // Automatic selection cannot proceed on unknown resources. An explicit legacy
  // choice/replay retains its existing resource policy, with uncertainty recorded.
  if (!resolved.public.compatibilityOnly && resolved.public.status === 'unknown') {
    return fail('invalid_request', '当前环境或资源尚未验证，无法自动选择执行方案', resolved.public.reasons)
  }
  // A paid container must not be rented to discover that its image cannot verify
  // the plan. Enable this only after its deployed image has been accepted.
  if (providerId === 'salad') return fail('capability_missing', 'Salad 镜像尚未验收固定执行方案；请继续使用现有显式精度请求')
  const plan = model.runtimePlans.find(item => item.id === resolved.internal.planId)
  const edition = model.editions.find(item => item.id === plan.editionId)
  const pipeline = plan.runtime.engine === 'diffusers' ? {
    loader: plan.runtime.loader,
    base: edition.source.repo,
    // Frozen plan identity for the Worker report; never trust a later request
    // to describe which plan actually produced this result.
    planId: plan.id,
    planDigest: plan.digest,
    ...structuredClone(plan.runtime.options),
    ...(plan.sampling.scheduler ? { scheduler: structuredClone(plan.sampling.scheduler) } : {}),
    // The Worker consumes this manifest before any prefetch or mounted source.
    maintainedPlan: {
      engine: plan.runtime.engine,
      ...(plan.runtime.version !== undefined ? { version: plan.runtime.version } : { minVersion: plan.runtime.minVersion }),
      repo: edition.source.repo, revision: edition.source.revision,
      files: structuredClone(edition.source.files),
      gpu: structuredClone(plan.requirements.gpu),
    },
    downloadGb: runtimePlanFilesOf(model, plan).reduce((sum, file) => sum + file.bytes, 0) / 1024 ** 3,
  } : null
  const binding = {
    ...resolved.internal, generationTier: resolved.public.generationTier,
    capabilities: structuredClone(plan.capabilities), files: runtimePlanFilesOf(model, plan),
    compatibilityOnly: resolved.public.compatibilityOnly,
    uncertainties: structuredClone(resolved.public.reasons), pipeline,
  }
  return { ok: true, public: resolved.public, binding }
}

function selectedPlanSizePolicyOf(model, plan, request, environment) {
  const policy = model.runtimePolicy?.[plan.id]
  if (!policy || !['product', 'recommended'].includes(policy.validation?.level)) return null
  if (!Number.isSafeInteger(plan.requirements?.gpu?.perCardVramMb)
    || plan.requirements.gpu.perCardVramMb <= 0) return null
  const range = plan.requirements?.sizeRange
  if (!range || typeof range !== 'object' || Array.isArray(range)) return null
  const evidence = policy.validation.evidence.filter((item) => (
    runtimePlanEvidenceMatches(model, plan, request, environment, item)
  ))
  if (evidence.length === 0) return null
  const evidenceMaxEdge = Math.max(...evidence.flatMap((item) => item.sizes))
  const nativeMaxEdge = Number(model.sizeRange?.max)
  const max = Math.min(range.max, evidenceMaxEdge, Number.isFinite(nativeMaxEdge) ? nativeMaxEdge : range.max)
  const min = Math.max(range.min, Number(model.sizeRange?.min) || range.min)
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max < min) return null
  const nativeMaxPixels = Number(model.sizeRange?.maxPixels)
  const declaredMaxPixels = Number(range.maxPixels)
  if (!Number.isSafeInteger(declaredMaxPixels) || declaredMaxPixels <= 0) return null
  const evidenceMaxPixels = evidenceMaxEdge * evidenceMaxEdge
  const maxPixels = Math.min(
    max * max,
    evidenceMaxPixels,
    declaredMaxPixels,
    Number.isSafeInteger(nativeMaxPixels) && nativeMaxPixels > 0 ? nativeMaxPixels : max * max,
  )
  if (!Number.isSafeInteger(maxPixels) || maxPixels < min * min) return null
  return {
    min,
    max,
    maxPixels,
    step: range.step,
    recommendedMaxPixels: maxPixels,
  }
}

/** A side-effect-free preview may report unknown resources; execution rejects
 * them for automatic selection. Neither path trusts environment from the body. */
export function previewHostRuntimePlan(model, request, providerId, environment = {}) {
  if (request.generationTier !== undefined && (typeof request.generationTier !== 'string' || !request.generationTier.trim())) {
    return withoutRuntimeSizePolicy(fail('invalid_request', 'generationTier 必须是非空档位标识'))
  }
  const normalized = runtimePlanRequestOf(request)
  const resolved = resolveHostRuntimePlan(model, normalized, providerId, environment, {
    minimumValidation: 'product',
  })
  if (resolved.ok && resolved.binding) {
    const plan = model.runtimePlans.find((item) => item.id === resolved.binding.planId)
    return {
      ok: true,
      plan: resolved.public,
      runtimePlan: runtimePlanIdentity(resolved.binding),
      sizePolicy: selectedPlanSizePolicyOf(model, plan, normalized, { ...environment, providerId }),
    }
  }
  if (request.runtimePlan !== undefined) return withoutRuntimeSizePolicy(resolved)
  const pure = resolveRuntimePlan(model, normalized, { ...environment, providerId }, {
    minimumValidation: 'product',
  })
  if (!pure.ok) return withoutRuntimeSizePolicy({ ...pure, code: 'invalid_request' })
  if (pure.public.status !== 'unknown' && !resolved.ok) return withoutRuntimeSizePolicy(resolved)
  return {
    ok: true,
    plan: pure.public,
    runtimePlan: runtimePlanIdentity({ ...pure.internal, generationTier: pure.public.generationTier }),
    sizePolicy: null,
  }
}

/** Binding supplied internally by the queue: compare identity, then use its
 * frozen content. Do not reselect against current policy or environment. */
export function validateRuntimePlanBinding(binding, modelId, providerId, variantId) {
  if (!binding || binding.modelId !== modelId || binding.providerId !== providerId || binding.legacyVariantId !== variantId
    || !/^[a-f0-9]{64}$/.test(binding.planDigest || '') || !Number.isInteger(binding.planRevision)) {
    throw Object.assign(new Error('执行方案与模型、来源或精度不一致'), { code: 'invalid_request' })
  }
}
