/** Shared, side-effect-free image size policy helpers.
 *
 * `sizeRange` is the model's supported execution envelope. The product-wide
 * `LIMITS` remains an outer safety boundary, so a model may advertise future
 * native capacity without making every request accept it before runtime plans
 * and hardware have been validated.
 */

import { LIMITS } from './contract.js'

export const GENERATION_SIZE_TIERS = Object.freeze([
  Object.freeze({ id: '1k', targetPixels: 1024 * 1024 }),
  Object.freeze({ id: '1.5k', targetPixels: 2048 * 1024 }),
  Object.freeze({ id: '2k', targetPixels: 2048 * 2048 }),
])

export const GENERATION_RATIOS = Object.freeze({
  '1:1': Object.freeze({ width: 1, height: 1 }),
  '16:9': Object.freeze({ width: 16, height: 9 }),
  '9:16': Object.freeze({ width: 9, height: 16 }),
  '4:3': Object.freeze({ width: 4, height: 3 }),
  '3:4': Object.freeze({ width: 3, height: 4 }),
  '3:2': Object.freeze({ width: 3, height: 2 }),
  '2:3': Object.freeze({ width: 2, height: 3 }),
  '21:9': Object.freeze({ width: 21, height: 9 }),
})

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0
}

function alignDown(value, step) {
  return Math.max(step, Math.floor(value / step) * step)
}

/**
 * Apply a validated runtime-plan size policy without creating a second size
 * registry. A null policy deliberately returns the original preset so callers
 * keep using the conservative model-wide execution range.
 */
export function applyRuntimeSizePolicy(preset = {}, sizePolicy = null) {
  if (!sizePolicy || typeof sizePolicy !== 'object' || Array.isArray(sizePolicy)) return preset
  const base = preset && typeof preset === 'object' ? preset : {}
  const current = base.executionSizeRange && typeof base.executionSizeRange === 'object'
    ? base.executionSizeRange
    : base.sizeRange && typeof base.sizeRange === 'object'
      ? base.sizeRange
      : {}
  const range = {
    min: positiveInteger(Number(sizePolicy.min)) ? Number(sizePolicy.min) : current.min,
    max: positiveInteger(Number(sizePolicy.max)) ? Number(sizePolicy.max) : current.max,
    maxPixels: positiveInteger(Number(sizePolicy.maxPixels)) ? Number(sizePolicy.maxPixels) : current.maxPixels,
    step: positiveInteger(Number(sizePolicy.step))
      ? Number(sizePolicy.step)
      : positiveInteger(Number(current.step)) ? Number(current.step) : base.sizeStep,
  }
  const recommendedMaxPixels = positiveInteger(Number(sizePolicy.recommendedMaxPixels))
    ? Number(sizePolicy.recommendedMaxPixels)
    : positiveInteger(Number(base.recommendedMaxPixels))
      ? Number(base.recommendedMaxPixels)
      : null
  return {
    ...base,
    executionSizeRange: range,
    ...(recommendedMaxPixels ? { recommendedMaxPixels } : {}),
  }
}

function canonicalSizeVariantOf(preset, width, height) {
  const variants = Array.isArray(preset?.sizeVariants) ? preset.sizeVariants : []
  const candidates = variants
    .map((variant) => ({
      width: positiveInteger(Number(variant?.width)) ? Number(variant.width) : 0,
      height: positiveInteger(Number(variant?.height)) ? Number(variant.height) : 0,
    }))
    .filter((variant) => variant.width > 0 && variant.height > 0)
  if (!candidates.length) return null
  const targetRatio = Math.max(1, Number(width) || 1024) / Math.max(1, Number(height) || 1024)
  const targetArea = Math.max(1, Number(width) || 0) * Math.max(1, Number(height) || 0)
  let best = candidates[0]
  let bestRatioDistance = Number.POSITIVE_INFINITY
  let bestAreaDistance = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    const ratioDistance = Math.abs(Math.log((candidate.width / candidate.height) / targetRatio))
    const areaDistance = Math.abs(Math.log((candidate.width * candidate.height) / targetArea))
    if (ratioDistance < bestRatioDistance - 1e-12
      || (Math.abs(ratioDistance - bestRatioDistance) <= 1e-12 && areaDistance < bestAreaDistance)) {
      best = candidate
      bestRatioDistance = ratioDistance
      bestAreaDistance = areaDistance
    }
  }
  return best
}

/** Resolve the executable size policy by intersecting model and global limits. */
export function generationSizePolicyOf(preset = {}, { hiresFix = false } = {}) {
  const range = preset && typeof preset.executionSizeRange === 'object'
    ? preset.executionSizeRange
    : preset && typeof preset.sizeRange === 'object'
      ? preset.sizeRange
      : {}
  const globalMaxPixels = Number(LIMITS.size?.maxPixels) || LIMITS.width.max * LIMITS.height.max
  const step = positiveInteger(Number(range.step))
    ? Number(range.step)
    : positiveInteger(Number(preset?.sizeStep)) ? Number(preset.sizeStep) : LIMITS.width.step
  const minimum = positiveInteger(Number(range.min)) ? Number(range.min) : LIMITS.width.min
  if (hiresFix) {
    const hiresMaxPixels = positiveInteger(Number(preset?.hiresFixMaxPixels))
      ? Math.min(globalMaxPixels, Number(preset.hiresFixMaxPixels))
      : globalMaxPixels
    return Object.freeze({
      min: Math.max(LIMITS.width.min, minimum),
      max: LIMITS.width.max,
      maxPixels: hiresMaxPixels,
      step,
      recommendedMaxPixels: null,
    })
  }
  return Object.freeze({
    min: Math.max(LIMITS.width.min, minimum),
    max: Math.min(LIMITS.width.max, positiveInteger(Number(range.max)) ? Number(range.max) : LIMITS.width.max),
    maxPixels: Math.min(globalMaxPixels, positiveInteger(Number(range.maxPixels)) ? Number(range.maxPixels) : globalMaxPixels),
    step,
    recommendedMaxPixels: positiveInteger(Number(preset?.recommendedMaxPixels))
      ? Number(preset.recommendedMaxPixels)
      : null,
  })
}

/**
 * Clamp a requested image while preserving its aspect ratio. Axes are aligned
 * first, then the pair is scaled to the tighter edge/pixel limit.
 */
export function normalizeGenerationSize(width, height, preset = {}, {
  preferRecommended = false,
  hiresFix = false,
} = {}) {
  const policy = generationSizePolicyOf(preset, { hiresFix })
  const maxPixels = preferRecommended && policy.recommendedMaxPixels
    ? Math.min(policy.maxPixels, policy.recommendedMaxPixels)
    : policy.maxPixels
  const fallback = positiveInteger(Number(preset?.size)) ? Number(preset.size) : 1024
  const rawWidth = Number(width)
  const rawHeight = Number(height)
  const fixed = canonicalSizeVariantOf(preset, rawWidth, rawHeight)
  if (fixed) {
    return {
      ...fixed,
      changed: fixed.width !== rawWidth || fixed.height !== rawHeight,
      edgeLimited: false,
      pixelLimited: false,
      canonical: true,
      policy,
    }
  }
  let nextWidth = Math.max(policy.min, positiveInteger(Math.round(rawWidth)) ? Math.round(rawWidth) : fallback)
  let nextHeight = Math.max(policy.min, positiveInteger(Math.round(rawHeight)) ? Math.round(rawHeight) : fallback)
  nextWidth = Math.max(policy.step, Math.round(nextWidth / policy.step) * policy.step)
  nextHeight = Math.max(policy.step, Math.round(nextHeight / policy.step) * policy.step)

  const edgeLimited = Math.max(nextWidth, nextHeight) > policy.max
  const pixelLimited = nextWidth * nextHeight > maxPixels
  const edgeScale = Math.min(1, policy.max / Math.max(nextWidth, nextHeight))
  const pixelScale = Math.min(1, Math.sqrt(maxPixels / (nextWidth * nextHeight)))
  const scale = Math.min(edgeScale, pixelScale)
  if (scale < 1) {
    nextWidth = Math.max(policy.min, alignDown(nextWidth * scale, policy.step))
    nextHeight = Math.max(policy.min, alignDown(nextHeight * scale, policy.step))
  }

  while (nextWidth * nextHeight > maxPixels && Math.max(nextWidth, nextHeight) > policy.min) {
    const larger = nextWidth >= nextHeight ? 'width' : 'height'
    if (larger === 'width') nextWidth = Math.max(policy.min, nextWidth - policy.step)
    else nextHeight = Math.max(policy.min, nextHeight - policy.step)
  }

  return {
    width: nextWidth,
    height: nextHeight,
    changed: nextWidth !== Number(width) || nextHeight !== Number(height),
    edgeLimited,
    pixelLimited,
    canonical: false,
    policy,
  }
}

/** Compute an area-anchored tier while preserving any numeric aspect ratio. */
export function tierGenerationSizeForAspect(aspect, tierId, preset = {}, {
  allowHiresFix = false,
  hiresFix = false,
} = {}) {
  const tierIndex = GENERATION_SIZE_TIERS.findIndex((item) => item.id === tierId)
  const tier = GENERATION_SIZE_TIERS[tierIndex]
  const targetAspect = Number(aspect)
  if (!(targetAspect > 0) || !tier) return null
  const policy = generationSizePolicyOf(preset, { hiresFix })
  const fittedTier = (candidate) => normalizeGenerationSize(
    Math.sqrt(candidate.targetPixels * targetAspect),
    Math.sqrt(candidate.targetPixels / targetAspect),
    preset,
    { preferRecommended: true, hiresFix },
  )
  const fitted = fittedTier(tier)
  const previous = tierIndex > 0 ? fittedTier(GENERATION_SIZE_TIERS[tierIndex - 1]) : null
  const fittedArea = fitted.width * fitted.height
  const previousArea = previous ? previous.width * previous.height : 0
  const offersMorePixels = tier.id === '1k' || fittedArea > previousArea * 1.05
  const recommendedLimit = policy.recommendedMaxPixels || policy.maxPixels
  const withinBudget = tier.targetPixels <= recommendedLimit
    && fittedArea <= recommendedLimit
    && tier.targetPixels <= policy.maxPixels
  const nativeAvailable = tier.id === '1k' || (withinBudget && offersMorePixels)
  let hiresSize = null
  let hiresFixRequired = false
  if (!nativeAvailable && allowHiresFix && tier.id !== '1k' && positiveInteger(Number(preset.hiresFixMaxPixels))) {
    const hiresNormalized = normalizeGenerationSize(
      Math.sqrt(tier.targetPixels * targetAspect),
      Math.sqrt(tier.targetPixels / targetAspect),
      preset,
      { hiresFix: true },
    )
    const hiresArea = hiresNormalized.width * hiresNormalized.height
    const previousResolved = tierIndex > 0
      ? tierGenerationSizeForAspect(targetAspect, GENERATION_SIZE_TIERS[tierIndex - 1].id, preset, {
          allowHiresFix,
          hiresFix,
        })
      : null
    const previousResolvedArea = previousResolved ? previousResolved.width * previousResolved.height : 0
    if (hiresArea > previousResolvedArea * 1.05) {
      hiresSize = { width: hiresNormalized.width, height: hiresNormalized.height }
      hiresFixRequired = true
    }
  }
  const available = nativeAvailable || hiresFixRequired
  return {
    ...fitted,
    ...(hiresSize || {}),
    ratioId: '',
    tierId,
    targetPixels: tier.targetPixels,
    available,
    nativeAvailable,
    hiresFixRequired,
    recommended: available,
  }
}

/** Compute the area-anchored dimensions for one contract ratio and size tier. */
export function tierGenerationSize(ratioId, tierId, preset = {}, options = {}) {
  const ratio = GENERATION_RATIOS[ratioId]
  if (!ratio) return null
  const result = tierGenerationSizeForAspect(ratio.width / ratio.height, tierId, preset, options)
  return result ? { ...result, ratioId } : null
}

/** Pick the tier whose target area is nearest to the current image. */
export function generationTierIdForSize(width, height, preset = {}, {
  availableOnly = false,
  allowHiresFix = false,
} = {}) {
  const area = Math.max(1, Number(width) || 0) * Math.max(1, Number(height) || 0)
  let best = GENERATION_SIZE_TIERS[0].id
  let distance = Infinity
  for (const tier of GENERATION_SIZE_TIERS) {
    const sample = tierGenerationSize('1:1', tier.id, preset, { allowHiresFix })
    if (!sample || (availableOnly && !sample.available)) continue
    const current = Math.abs(Math.log(area / (sample.width * sample.height)))
    if (current < distance) {
      best = tier.id
      distance = current
    }
  }
  return best
}

/** Recompute one ratio while preserving the closest available size tier. */
export function generationSizeForRatio(ratioId, preset = {}, width, height, options = {}) {
  const tierId = generationTierIdForSize(width, height, preset, {
    availableOnly: true,
    allowHiresFix: options.allowHiresFix === true,
  })
  return tierGenerationSize(ratioId, tierId, preset, options)
}

/** Return the closest contract ratio using a small tolerance for aligned pixels. */
export function generationRatioIdOf(width, height, tolerance = 0.025) {
  const w = Number(width)
  const h = Number(height)
  if (!(w > 0 && h > 0)) return ''
  const actual = w / h
  let best = ''
  let distance = Infinity
  for (const [id, ratio] of Object.entries(GENERATION_RATIOS)) {
    const target = ratio.width / ratio.height
    const current = Math.abs(actual - target) / target
    if (current < distance) {
      best = id
      distance = current
    }
  }
  return distance <= tolerance ? best : ''
}
