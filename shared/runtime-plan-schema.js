/** Maintenance contract, deliberately independent of generated presets and Node APIs. */
export const RUNTIME_PLAN_SCHEMA_VERSION = 1
export const PLAN_OPERATIONS = ['generate', 'reference', 'img2img', 'inpaint', 'outpaint']
export const PLAN_VALIDATION_LEVELS = ['registered', 'cli', 'product', 'recommended']

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value) => typeof value === 'string' && value.trim().length > 0
const positive = (value) => Number.isFinite(value) && value > 0
const fixedRevision = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)

export function validateRuntimePlanModel(model, { providerIds, resolveLocalAsset } = {}) {
  const fields = ['editions', 'generationTiers', 'runtimePlans', 'runtimePolicy']
  if (!fields.some((field) => field in model)) return
  const fail = (path, message) => { throw new Error(`${model.id}.${path}: ${message}`) }
  const require = (test, path, message) => { if (!test) fail(path, message) }
  const list = (value, path, allowed = null, empty = false) => {
    require(Array.isArray(value) && (empty || value.length > 0), path, 'expected array')
    require(value.every(text) && new Set(value).size === value.length, path, 'expected unique nonempty strings')
    if (allowed) require(value.every((item) => allowed.includes(item)), path, 'unknown reference/value')
  }
  const records = (value, path) => {
    require(Array.isArray(value) && value.length > 0, path, 'expected nonempty array')
    const ids = new Set()
    for (const item of value) {
      require(object(item) && text(item.id), path, 'missing id')
      require(!ids.has(item.id), path, `duplicate id ${item.id}`)
      ids.add(item.id)
    }
    return [...ids]
  }
  const nullableNumber = (value, path) => require(value === null || positive(value), path, 'expected positive number or explicit null')
  const versionRequirement = (value) => {
    if (typeof value === 'string') return /^\d+(?:\.\d+)+$/.test(value)
    if (!object(value)) return false
    const exact = typeof value.version === 'string' && /^\d+(?:\.\d+)+$/.test(value.version)
    const minimum = typeof value.minVersion === 'string' && /^\d+(?:\.\d+)+$/.test(value.minVersion)
    return exact !== minimum && (!exact || !('minVersion' in value)) && (!minimum || !('version' in value))
  }
  const editionIds = records(model.editions, 'editions')
  const tierIds = records(model.generationTiers, 'generationTiers')
  records(model.runtimePlans, 'runtimePlans')
  require(model.runtimePlanSchemaVersion === RUNTIME_PLAN_SCHEMA_VERSION, 'runtimePlanSchemaVersion', 'unsupported version')
  require(!model.variants, 'variants', 'top-level variants are retired; declare runtimePlans[].presentation instead')
  for (const edition of model.editions) {
    const path = `editions.${edition.id}`
    require(text(edition.license) && ['open', 'restricted'].includes(edition.licenseKind) && typeof edition.gated === 'boolean', path, 'license, licenseKind and gated required')
    require(object(edition.source) && text(edition.source.repo) && fixedRevision(edition.source.revision), `${path}.source`, 'repository and immutable 40-character revision required')
    require(Array.isArray(edition.source.files) && edition.source.files.length > 0, `${path}.source.files`, 'file manifest required')
    const seen = new Set()
    for (const file of edition.source.files) {
      require(text(file.path) && !file.path.startsWith('/') && !file.path.split('/').includes('..') && !seen.has(file.path), path, 'invalid/duplicate file path')
      seen.add(file.path)
      require(positive(file.bytes) && Number.isSafeInteger(file.bytes), path, 'file byte count required')
      require(object(file.hash) && ['sha256', 'git-sha1'].includes(file.hash.algorithm), path, 'file hash required')
      require(new RegExp(`^[a-f0-9]{${file.hash.algorithm === 'sha256' ? 64 : 40}}$`).test(file.hash.value), path, 'invalid file hash')
    }
  }
  require(tierIds.every((id) => ['default', 'fast', 'quality'].includes(id)), 'generationTiers', 'unknown tier')
  require(tierIds.length === 1 ? tierIds[0] === 'default' : tierIds.length === 2 && tierIds.includes('fast') && tierIds.includes('quality'), 'generationTiers', 'single default tier or fast/quality pair required')
  require(model.generationTiers.filter((tier) => tier.default === true).length === 1, 'generationTiers', 'exactly one explicit default required')
  for (const tier of model.generationTiers) {
    list(tier.editions, `generationTiers.${tier.id}.editions`, editionIds)
    require(typeof tier.default === 'boolean' && text(tier.label?.zh) && text(tier.label?.en) && text(tier.description?.zh) && text(tier.description?.en), `generationTiers.${tier.id}`, 'default and bilingual label/description required')
  }
  const aliases = new Set()
  const presentationIds = new Set()
  for (const plan of model.runtimePlans) {
    const path = `runtimePlans.${plan.id}`
    require(Number.isSafeInteger(plan.revision) && plan.revision > 0, path, 'positive revision required')
    require(editionIds.includes(plan.editionId), `${path}.editionId`, 'unknown edition')
    list(plan.tierIds, `${path}.tierIds`, tierIds)
    for (const tierId of plan.tierIds) require(model.generationTiers.find((tier) => tier.id === tierId).editions.includes(plan.editionId), path, 'edition not allowed by tier')
    list(plan.providerIds, `${path}.providerIds`, providerIds)
    require(object(plan.runtime) && ['sd-cpp', 'diffusers'].includes(plan.runtime.engine)
      && ((typeof plan.runtime.version === 'string' && /^(?:\d+\.\d+\.\d+|master-\d+-[a-f0-9]{7,40})$/.test(plan.runtime.version))
        || (plan.runtime.version === undefined && typeof plan.runtime.minVersion === 'string' && /^\d+\.\d+\.\d+$/.test(plan.runtime.minVersion)))
      && !(plan.runtime.version !== undefined && plan.runtime.minVersion !== undefined), `${path}.runtime`, 'engine and fixed version or minimum version required')
    require(text(plan.runtime.loader) && object(plan.runtime.options), `${path}.runtime`, 'loader and explicit loading options required')
    if (plan.runtime.options.dependencyVersions !== undefined) {
      const pins = plan.runtime.options.dependencyVersions
      require(object(pins) && Object.entries(pins).every(([name, version]) =>
        ['torch', 'torchvision', 'transformers', 'accelerate', 'peft'].includes(name)
        && versionRequirement(version)), `${path}.runtime.options.dependencyVersions`, 'supported dependency versions required')
    }
    list(plan.runtime.backends, `${path}.runtime.backends`, ['cuda', 'vulkan'])
    require(plan.providerIds.includes('local-gpu') ? plan.providerIds.length === 1 && plan.runtime.engine === 'sd-cpp' : plan.runtime.engine === 'diffusers', path, 'provider/engine mismatch')
    require(Array.isArray(plan.components) && plan.components.length > 0, `${path}.components`, 'component references required')
    const roles = new Set()
    for (const component of plan.components) {
      require(object(component) && text(component.role) && text(component.precision) && !roles.has(component.role), path, 'unique role and component precision required')
      roles.add(component.role)
      if (component.asset?.kind === 'local-file') {
        require(component.asset.presetId === model.id, path, 'local asset must belong to the same model')
        const asset = resolveLocalAsset?.(component.asset.presetId, component.asset.variantId)
        const file = asset?.files?.find((item) => item.key === component.asset.key)
        require(file && positive(file.bytes) && /^[a-f0-9]{64}$/.test(file.sha256) && /\/resolve\/[a-f0-9]{40}\//.test(file.url), path, 'missing or unpinned local asset')
      } else {
        require(component.asset?.kind === 'edition-files' && editionIds.includes(component.asset.editionId), path, 'unknown component asset')
        list(component.asset.paths, `${path}.components.paths`)
        const edition = model.editions.find((item) => item.id === component.asset.editionId)
        require(component.asset.paths.every((prefix) => edition.source.files.some((file) => file.path === prefix || file.path.startsWith(`${prefix}/`))), path, 'component has no manifest files')
      }
    }
    require(roles.has('diffusion') && roles.has('vae') && roles.has('textEncoder'), path, 'diffusion, textEncoder and vae required (embedded components may reference the same file)')
    const sampling = plan.sampling
    require(object(sampling) && Number.isInteger(sampling.steps) && sampling.steps > 0 && sampling.steps <= 60 && Number.isFinite(sampling.cfg) && sampling.cfg >= 0 && sampling.cfg <= 20, `${path}.sampling`, 'valid steps and CFG required')
    for (const [field, current] of [['stepRange', sampling.steps], ['cfgRange', sampling.cfg]]) {
      const range = sampling[field]
      require(range === null || object(range), `${path}.sampling.${field}`, 'range or explicit null required')
      if (range) {
        require(Number.isFinite(range.min) && Number.isFinite(range.max) && range.min >= (field === 'stepRange' ? 1 : 0) && range.max <= (field === 'stepRange' ? 60 : 20) && range.min <= current && current <= range.max, path, 'sampling outside range')
        if (field === 'stepRange') require(Number.isInteger(range.min) && Number.isInteger(range.max) && Number.isInteger(range.step) && range.step > 0 && (current - range.min) % range.step === 0, path, 'invalid step interval')
      }
    }
    require(sampling.scheduler === null || object(sampling.scheduler), path, 'explicit scheduler required')
    const capabilities = plan.capabilities
    require(object(capabilities), `${path}.capabilities`, 'required')
    list(capabilities.operations, `${path}.capabilities.operations`, PLAN_OPERATIONS)
    require(capabilities.maxReferences === null || Number.isInteger(capabilities.maxReferences) && capabilities.maxReferences >= 0, path, 'maxReferences required')
    require(!capabilities.operations.includes('reference') || capabilities.maxReferences === null || capabilities.maxReferences > 0, path, 'reference capability requires positive limit')
    require(capabilities.transparent === null || typeof capabilities.transparent === 'boolean', path, 'explicit transparent capability required')
    require(capabilities.adapters === null || Array.isArray(capabilities.adapters), path, 'explicit adapter capability required')
    if (capabilities.adapters !== null) list(capabilities.adapters, `${path}.capabilities.adapters`, null, true)
    const requirements = plan.requirements
    require(object(requirements) && object(requirements.gpu), `${path}.requirements`, 'GPU topology required')
    require(Number.isInteger(requirements.gpu.count) && requirements.gpu.count > 0 && typeof requirements.gpu.sharding === 'boolean', path, 'GPU count/sharding required')
    require(requirements.gpu.count === 1 || requirements.gpu.sharding, path, 'multi-GPU requires sharding')
    for (const [field, value] of [['perCardVramMb', requirements.gpu.perCardVramMb], ['ramMb', requirements.ramMb], ['diskBytes', requirements.diskBytes]]) nullableNumber(value, `${path}.requirements.${field}`)
    require(['estimated', 'measured', 'unknown'].includes(requirements.basis), path, 'requirement basis required')
    list(requirements.sizes?.map(String), `${path}.requirements.sizes`)
    require(requirements.sizes.every((size) => Number.isInteger(size) && size > 0), path, 'invalid sizes')
    if (requirements.sizeRange !== undefined) {
      const range = requirements.sizeRange
      require(object(range) && Number.isInteger(range.min) && Number.isInteger(range.max)
        && Number.isInteger(range.step) && range.min > 0 && range.min <= range.max && range.step > 0
        && requirements.sizes.every(size => size >= range.min && size <= range.max && size % range.step === 0),
      `${path}.requirements.sizeRange`, 'invalid dimension range')
      if (range.maxPixels !== undefined) {
        require(Number.isSafeInteger(range.maxPixels) && range.maxPixels >= range.min * range.min
          && range.maxPixels <= range.max * range.max,
        `${path}.requirements.sizeRange.maxPixels`, 'invalid pixel budget')
      }
    }
    const compatibility = plan.compatibility
    require(text(plan.legacyVariantId) && object(compatibility), path, 'legacy mapping required')
    list(compatibility.aliases, `${path}.compatibility.aliases`)
    require(compatibility.aliases.includes(plan.legacyVariantId), path, 'legacy id must be an alias')
    const presentation = plan.presentation
    if (presentation !== undefined) {
      require(object(presentation) && text(presentation.id), `${path}.presentation`, 'presentation id required')
      require(presentation.id !== 'full', `${path}.presentation.id`, 'full is reserved for the base preset')
      require(!presentationIds.has(presentation.id), `${path}.presentation.id`, `duplicate presentation id ${presentation.id}`)
      presentationIds.add(presentation.id)
      require(compatibility.aliases.includes(presentation.id), `${path}.presentation.id`, 'presentation id must be a compatibility alias')
      require(object(presentation.label) && text(presentation.label.zh) && text(presentation.label.en), `${path}.presentation.label`, 'bilingual label required')
      require(text(presentation.precision), `${path}.presentation.precision`, 'precision required')
      require(presentation.mode === undefined || ['fast', 'quality'].includes(presentation.mode), `${path}.presentation.mode`, 'unknown mode')
      require(presentation.precisionTier === undefined || ['full', 'q8', 'q4'].includes(presentation.precisionTier), `${path}.presentation.precisionTier`, 'unknown precision tier')
      require(presentation.tier === undefined || ['fast', 'usable'].includes(presentation.tier), `${path}.presentation.tier`, 'unknown product tier')
      require(positive(presentation.downloadGb), `${path}.presentation.downloadGb`, 'positive download size required')
      nullableNumber(presentation.peakVramMb, `${path}.presentation.peakVramMb`)
      require(object(presentation.pipeline) && text(presentation.pipeline.loader), `${path}.presentation.pipeline`, 'legacy pipeline required')
    }
    for (const provider of plan.providerIds) for (const alias of compatibility.aliases) {
      const key = `${provider}:${alias}`
      require(!aliases.has(key), path, `ambiguous historical alias ${key}`)
      aliases.add(key)
    }
    require(object(model.runtimePolicy?.[plan.id]), path, 'release policy required')
    const policy = model.runtimePolicy[plan.id]
    require(typeof policy.allowNewJobs === 'boolean' && typeof policy.autoRecommend === 'boolean' && Number.isFinite(policy.priority), path, 'release policy fields required')
    require(PLAN_VALIDATION_LEVELS.includes(policy.validation?.level) && Array.isArray(policy.validation?.evidence), path, 'validation level and evidence required')
    if (policy.validation.historicalEvidence !== undefined) {
      require(Array.isArray(policy.validation.historicalEvidence), path, 'historical evidence must be an array')
      for (const evidence of policy.validation.historicalEvidence) {
        require(text(evidence.record) && ['partial', 'different-runtime'].includes(evidence.identityMatch)
          && ['positive', 'negative', 'mixed'].includes(evidence.outcome) && text(evidence.scope), path, 'historical evidence identity and outcome required')
        list(evidence.gaps, `${path}.historicalEvidence.gaps`)
        require(evidence.planDigest === undefined, path, 'historical evidence cannot invent a plan digest')
      }
    }
    for (const evidence of policy.validation.evidence) {
      require(text(evidence.record) && /^[a-f0-9]{64}$/.test(evidence.planDigest) && text(evidence.runtimeVersion) && text(evidence.deviceClass), path, 'evidence identity/scope required')
      list(evidence.backends, `${path}.evidence.backends`, plan.runtime.backends)
      list(evidence.operations, `${path}.evidence.operations`, capabilities.operations)
      require(Array.isArray(evidence.sizes) && evidence.sizes.length > 0 && evidence.sizes.every((size) => requirements.sizes.includes(size)), path, 'evidence sizes required')
      require(Number.isInteger(evidence.maxReferences) && evidence.maxReferences >= 0 && typeof evidence.transparent === 'boolean', path, 'evidence capability scope required')
      require(object(evidence.sampling), path, 'evidence sampling scope required')
      for (const field of ['steps', 'cfg']) {
        const range = evidence.sampling[field]
        require(object(range) && Number.isFinite(range.min) && Number.isFinite(range.max) && range.min >= 0 && range.min <= range.max, path, 'invalid evidence sampling scope')
      }
      list(evidence.adapters, `${path}.evidence.adapters`, capabilities.adapters || [], true)
      if (evidence.loading !== undefined) {
        require(object(evidence.loading) && Object.keys(evidence.loading).length > 0, path, 'evidence loading scope required')
        require(Object.keys(evidence.loading).every(key => ['paramsBackend', 'vaeTiling', 'threads'].includes(key)), path, 'unknown evidence loading option')
        if ('paramsBackend' in evidence.loading) require(['auto', 'disk', 'cpu'].includes(evidence.loading.paramsBackend), path, 'invalid evidence parameter backend')
        if ('vaeTiling' in evidence.loading) require(typeof evidence.loading.vaeTiling === 'boolean', path, 'invalid evidence VAE tiling')
        if ('threads' in evidence.loading) require(Number.isInteger(evidence.loading.threads) && evidence.loading.threads >= 0, path, 'invalid evidence thread count')
      }
    }
    if (policy.autoRecommend) require(policy.allowNewJobs && policy.validation.level === 'recommended' && policy.validation.evidence.length > 0, path, 'unverified plan cannot be an automatic default')
  }
  require(Object.keys(model.runtimePolicy).every((id) => model.runtimePlans.some((plan) => plan.id === id)), 'runtimePolicy', 'unknown plan')
  for (const tier of model.generationTiers) require(model.runtimePlans.some((plan) => plan.tierIds.includes(tier.id)), 'generationTiers', 'tier has no runtime plans')
}

/** Product-facing variant metadata is stored in the plan that owns its execution. */
export function variantProfilesOf(model) {
  if (!model || typeof model !== 'object') return undefined
  const variants = (model.runtimePlans ?? []).filter((plan) => plan.presentation).map((plan) => {
    const { steps, cfg, stepRange, cfgRange } = plan.sampling
    const presentation = plan.presentation
    const profile = {
      ...presentation,
      providers: [...plan.providerIds],
      runtime: plan.runtime.engine,
    }
    if ('steps' in presentation) profile.steps = steps
    if ('cfg' in presentation) profile.cfg = cfg
    if ('stepRange' in presentation) profile.stepRange = stepRange
    if ('cfgRange' in presentation) profile.cfgRange = cfgRange
    return profile
  })
  return variants.length ? variants : undefined
}
