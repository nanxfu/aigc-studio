/** Offline, fixed-provider planning. No hardware probing, downloads or sessions.
 * Host owns the execution boundary in server/runtime-plans.js. */
import { localGpuAssetOf } from './local-gpu-assets.js'
import { normalizeVersion, versionSatisfies } from './version-requirements.js'

const error = (code, message, reasons = []) => ({ ok: false, code, message, reasons })
const present = (value) => value !== undefined && value !== null && value !== ''
const VALIDATION_RANK = Object.freeze({ registered: 0, cli: 1, product: 2, recommended: 3 })

function validationPolicyAllows(policy, minimumValidation) {
  const actual = VALIDATION_RANK[policy?.validation?.level] ?? -1
  const minimum = VALIDATION_RANK[minimumValidation] ?? VALIDATION_RANK.recommended
  return actual >= minimum && (policy.validation.level !== 'recommended' || policy.autoRecommend === true)
}

/** A runtime declares either an exact `version` or a `minVersion` lower bound. */
export function versionMatches(actual, runtime = {}) {
  if (typeof runtime.minVersion === 'string') {
    return versionSatisfies(actual, { minVersion: runtime.minVersion })
  }
  if (typeof runtime.version === 'string') {
    return versionSatisfies(actual, { version: runtime.version })
  }
  return normalizeVersion(actual) !== null
}

export function runtimePlanFilesOf(model, plan) {
  const files = new Map()
  for (const component of plan.components) {
    const ref = component.asset
    if (ref.kind === 'local-file') {
      const file = localGpuAssetOf(ref.presetId, ref.variantId)?.files.find((item) => item.key === ref.key)
      if (file) files.set(`sha256:${file.sha256}`, { ...file, assetId: `sha256:${file.sha256}` })
    } else {
      const source = model.editions.find((edition) => edition.id === ref.editionId).source
      for (const file of source.files) {
        if (!ref.paths.some((prefix) => file.path === prefix || file.path.startsWith(`${prefix}/`))) continue
        // Git blob identifiers include a header; keep their algorithm explicit.
        const assetId = `${file.hash.algorithm}:${file.hash.value}`
        files.set(assetId, { assetId, bytes: file.bytes, hash: file.hash, path: file.path,
          url: `https://huggingface.co/${source.repo}/resolve/${source.revision}/${file.path}` })
      }
    }
  }
  return [...files.values()]
}

/** Reuse the exact scope predicate for plan resolution and provider-aware size
 * policy. Evidence remains the only source of validated device/capability facts. */
export function runtimePlanEvidenceMatches(model, plan, request = {}, environment = {}, evidence) {
  if (!evidence) return false
  const operation = request.operation || 'generate'
  const referenceCount = request.referenceCount ?? 0
  return evidence.planDigest === plan.digest
    && evidence.runtimeVersion === plan.runtime.version
    && evidence.deviceClass === environment.deviceClass
    && evidence.backends.includes(environment.backend)
    && evidence.operations.includes(operation)
    && (!evidence.loading || Object.entries(evidence.loading).every(([key, value]) => environment.loading?.[key] === value))
    && (referenceCount === 0 || evidence.operations.includes('reference'))
    && referenceCount <= evidence.maxReferences
    && (!request.transparent || evidence.transparent)
    && (request.adapters || []).every((adapter) => evidence.adapters.includes(adapter))
    && ['steps', 'cfg'].every((field) => {
      const value = request[field] ?? plan.sampling[field]
      return evidence.sampling?.[field] && value >= evidence.sampling[field].min && value <= evidence.sampling[field].max
    })
    && ['width', 'height'].every((field) => evidence.sizes.includes(request[field] ?? model.size))
}

function issuesOf(model, plan, request, environment, legacy, { minimumValidation = 'recommended' } = {}) {
  const reasons = []
  const unknown = []
  const add = (code, message) => reasons.push({ code, message })
  const uncertain = (code, message) => unknown.push({ code, message })
  const edition = model.editions.find((item) => item.id === plan.editionId)
  const capability = plan.capabilities
  const operation = request.operation || 'generate'
  const referenceCount = request.referenceCount ?? 0
  if (!capability.operations.includes(operation)) add('operation_unsupported', `方案不支持 ${operation}`)
  if (referenceCount > 0) {
    if (!capability.operations.includes('reference')) add('references_unsupported', '方案不支持模型原生参考图')
    else if (capability.maxReferences === null) uncertain('references_unknown', '参考图能力尚未验证')
    else if (referenceCount > capability.maxReferences) add('reference_limit', `方案最多支持 ${capability.maxReferences} 张参考图`)
  }
  if (request.transparent === true && capability.transparent !== true) {
    if (capability.transparent === null) uncertain('transparent_unknown', '透明输出尚未验证')
    else add('transparent_unsupported', '方案不支持透明输出')
  }
  for (const adapter of request.adapters || []) {
    if (capability.adapters === null) uncertain('adapters_unknown', '适配器能力尚未验证')
    else if (!capability.adapters.includes(adapter)) add('adapter_unsupported', `方案不支持适配器 ${adapter}`)
  }
  if (request.commercial === true && edition.licenseKind === 'restricted') add('license_restricted', '模型许可不允许本次商业用途')
  if (edition.gated && !environment.licenseAccepted) add('license_acceptance_required', '需要接受模型许可并配置访问权限')
  const sampling = plan.sampling
  if (present(request.steps)) {
    const range = sampling.stepRange
    if (!Number.isInteger(request.steps) || (range
      ? request.steps < range.min || request.steps > range.max || (request.steps - range.min) % range.step !== 0
      : request.steps !== sampling.steps)) add('steps_unsupported', '采样步数不在所选档位范围内')
  }
  if (present(request.cfg)) {
    const range = sampling.cfgRange
    if (!Number.isFinite(request.cfg) || (range ? request.cfg < range.min || request.cfg > range.max : request.cfg !== sampling.cfg)) add('cfg_unsupported', 'CFG 不在所选档位范围内')
  }
  for (const dimension of ['width', 'height']) {
    const value = request[dimension]
    const range = plan.requirements.sizeRange
    if (present(value) && (range ? !Number.isInteger(value) || value < range.min || value > range.max || value % range.step !== 0
      : !plan.requirements.sizes.includes(value))) add('size_unsupported', '输出尺寸不在方案已维护的范围内')
  }
  if (!environment.backend) uncertain('backend_unknown', '尚未确定运行后端')
  else if (!plan.runtime.backends.includes(environment.backend)) add('backend_mismatch', '当前运行后端不兼容')
  if (!environment.engine || !environment.engineVersion) uncertain('engine_unknown', '尚未确定运行引擎版本')
  else if (environment.engine !== plan.runtime.engine || !versionMatches(environment.engineVersion, plan.runtime)) add('engine_mismatch', '当前运行引擎版本不兼容')
  if (environment.configSupported === false) add('loading_config_unsupported', '当前额外引擎参数尚未纳入固定执行方案')
  if (environment.maintainedPlans === false) add('worker_capability_missing', '当前 Worker 尚不支持固定执行方案，请更新后重试')
  const gpu = plan.requirements.gpu
  if (!Array.isArray(environment.gpus) || environment.gpus.length === 0) uncertain('gpu_unknown', '尚未获得实际 GPU 信息')
  else {
    if (environment.gpus.length < gpu.count) add('gpu_count', `方案需要 ${gpu.count} 张 GPU`)
    if (gpu.perCardVramMb === null) uncertain('vram_requirement_unknown', '每卡显存需求尚未验证')
    else if (environment.gpus.filter((card) => Number.isFinite(card.freeVramMb) && card.freeVramMb >= gpu.perCardVramMb).length < gpu.count) {
      if (environment.gpus.some((card) => !Number.isFinite(card.freeVramMb))) uncertain('vram_unknown', '可用显存未知')
      else add('vram_insufficient', '每卡可用显存不足；多卡显存不能直接相加')
    }
  }
  const ready = new Set(environment.readyAssetIds || [])
  const missingFiles = runtimePlanFilesOf(model, plan).filter((file) => !ready.has(file.assetId))
  const downloadBytes = missingFiles.reduce((sum, file) => sum + file.bytes, 0)
  for (const [field, available] of [['ramMb', environment.ramMb], ['diskBytes', environment.freeDiskBytes]]) {
    const required = field === 'diskBytes' ? Math.max(plan.requirements.diskBytes ?? 0, downloadBytes) : plan.requirements[field]
    if (field === 'diskBytes' && Number.isFinite(available) && available < downloadBytes) add('diskBytes_insufficient', '可用磁盘不足以保存待下载文件')
    else if (plan.requirements[field] === null) uncertain(`${field}_requirement_unknown`, `${field} 需求尚未验证`)
    else if (!Number.isFinite(available)) uncertain(`${field}_unknown`, `当前 ${field} 未知`)
    else if (available < required) add(`${field}_insufficient`, `当前 ${field} 不足`)
  }
  const policy = model.runtimePolicy[plan.id]
  if (!policy.allowNewJobs) add('plan_retired', '方案已停止接受新任务')
  if (!legacy) {
    if (!validationPolicyAllows(policy, minimumValidation)) add('not_validated', '方案尚未通过当前用途所需的验收等级')
    else if (!policy.validation.evidence.some((evidence) => (
      runtimePlanEvidenceMatches(model, plan, request, environment, evidence)
    ))) {
      add('evidence_scope', '现有验收证据未覆盖当前设备或操作需求')
    }
  }
  return { reasons, unknown, missingFiles, downloadBytes }
}

/** Request: generationTier and/or historical variantId, operation and capabilities.
 * Environment: explicit providerId, actual engine/backend/GPU facts and cache.
 * A legacy mapping can be inspected even if unvalidated; it is never a recommendation. */
export function resolveRuntimePlan(model, request = {}, environment = {}, { minimumValidation = 'recommended' } = {}) {
  if (!model?.runtimePlans?.length) return error('unmaintained_model', '该模型尚未迁移到执行方案维护表')
  if (!environment.providerId || typeof environment.providerId !== 'string') return error('invalid_request', '必须固定本次算力来源')
  if (!Object.hasOwn(VALIDATION_RANK, minimumValidation)) return error('invalid_request', '未知执行方案验收等级')
  for (const field of ['generationTier', 'variantId']) {
    if (request[field] !== undefined && request[field] !== null && typeof request[field] !== 'string') return error('invalid_request', `${field} 必须是字符串`)
  }
  if (request.referenceCount !== undefined && (!Number.isInteger(request.referenceCount) || request.referenceCount < 0)) return error('invalid_request', 'referenceCount 必须为非负整数')
  if (request.adapters !== undefined && (!Array.isArray(request.adapters) || !request.adapters.every((id) => typeof id === 'string' && id))) return error('invalid_request', 'adapters 必须为标识数组')
  for (const field of ['transparent', 'commercial']) if (request[field] !== undefined && typeof request[field] !== 'boolean') return error('invalid_request', `${field} 必须为布尔值`)
  const tierId = request.generationTier?.trim() || null
  const variantId = request.variantId?.trim() || null
  const tier = model.generationTiers.find((item) => item.id === (tierId || model.generationTiers.find((item) => item.default).id))
  if (!tier) return error('unknown_tier', '未知出图档位')
  // Both fields absent retain historical full semantics. Explicit auto is also
  // mapped through the historical table; it does not authorize a new default.
  const legacy = variantId !== null || tierId === null
  let candidates = model.runtimePlans.filter((plan) => plan.providerIds.includes(environment.providerId))
  if (legacy) {
    candidates = candidates.filter((plan) => plan.compatibility.aliases.includes(variantId || 'full'))
    if (candidates.length === 0) return error('legacy_variant_unavailable', '旧精度选择不支持当前模型或来源')
    if (tierId && !candidates.some((plan) => plan.tierIds.includes(tierId))) return error('tier_variant_conflict', 'generationTier 与 variantId 冲突')
  } else candidates = candidates.filter((plan) => plan.tierIds.includes(tier.id))
  if (!candidates.length) return error('no_candidate', '当前来源没有该档位的执行方案')
  const evaluated = candidates.map((plan) => ({
    plan,
    ...issuesOf(model, plan, request, environment, legacy, { minimumValidation }),
  }))
  const available = evaluated.filter((item) => item.reasons.length === 0).sort((a, b) => (
    a.unknown.length - b.unknown.length
    || model.runtimePolicy[a.plan.id].priority - model.runtimePolicy[b.plan.id].priority
    || a.downloadBytes - b.downloadBytes
    || a.plan.id.localeCompare(b.plan.id)
  ))
  if (!available.length) return error('no_runnable_plan', '当前算力无法运行所选模型与档位', evaluated.map(({ plan, reasons }) => ({ planId: plan.id, reasons })))
  const { plan, unknown, downloadBytes, missingFiles } = available[0]
  const status = unknown.length ? 'unknown' : downloadBytes > 0 ? 'needs-download' : 'ready'
  return {
    ok: true,
    public: {
      modelId: model.id, generationTier: tierId || plan.tierIds[0], providerId: environment.providerId,
      status, compatibilityOnly: legacy, capabilities: structuredClone(plan.capabilities),
      downloadBytes, waitSeconds: null, cost: null, reasons: unknown,
      actions: status === 'unknown' ? ['inspect-environment'] : status === 'needs-download' ? ['download'] : ['generate'],
    },
    internal: {
      modelId: model.id, editionId: plan.editionId, planId: plan.id, planRevision: plan.revision,
      planDigest: plan.digest, providerId: environment.providerId, legacyVariantId: plan.legacyVariantId,
      runtime: structuredClone(plan.runtime), components: structuredClone(plan.components),
      sampling: { ...structuredClone(plan.sampling), ...(present(request.steps) ? { steps: request.steps } : {}), ...(present(request.cfg) ? { cfg: request.cfg } : {}) },
      requirements: structuredClone(plan.requirements), missingFiles,
    },
  }
}
