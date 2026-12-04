/**
 * Pure Hires Fix normalization shared by the renderer and Host.
 *
 * The target width/height remain the final image dimensions. The Worker owns
 * stage-1 sizing because it also has the selected model's step and execution
 * range; this helper only normalizes the user's plan and derives the base size
 * for display / validation.
 */

import { LIMITS } from './contract.js'

const POSITIVE_SCALES = new Set((LIMITS.hiresFix?.scales || [1.5, 2]).map(Number))
const TILED_MODES = new Set(LIMITS.hiresFix?.tiledModes || ['auto', 'on', 'off'])

function clampFinite(value, min, max, fallback) {
  const number = Number(value)
  const raw = Number.isFinite(number) ? number : fallback
  return Math.min(max, Math.max(min, raw))
}

function align(value, step) {
  const size = Math.max(step, Math.round(Number(value) / step) * step)
  return size
}

/**
 * Normalize a Hires Fix request. Disabled / absent plans return null so old
 * request bodies remain byte-for-byte compatible.
 */
export function normalizeHiresFix(value, { enabled = true } = {}) {
  if (value === false || value === null || value === undefined || value === '') return null
  const body = typeof value === 'object' && !Array.isArray(value) ? value : {}
  if (body.enabled === false || enabled === false) return null
  const rawScale = Number(body.scale)
  const scale = POSITIVE_SCALES.has(rawScale) ? rawScale : Number(LIMITS.hiresFix.defaultScale) || 2
  const spec = LIMITS.hiresFix.strength
  const rawStrength = Number(body.strength)
  const strength = Number.isFinite(rawStrength) ? rawStrength : spec.default
  const aligned = spec.min + Math.round((Math.min(spec.max, Math.max(spec.min, strength)) - spec.min) / spec.step) * spec.step
  const tiledInput = body.tiled === true ? 'on' : body.tiled === false ? 'off' : body.tiled
  const tiled = TILED_MODES.has(tiledInput) ? tiledInput : (LIMITS.hiresFix.defaultTiled || 'auto')
  return {
    enabled: true,
    scale,
    strength: Math.round(Math.min(spec.max, Math.max(spec.min, aligned)) * 100) / 100,
    tiled,
  }
}

/**
 * Derive the stage-1 canvas used by Hires Fix. This mirrors the Worker's
 * alignment semantics and is intended for summaries / preflight only.
 */
export function hiresFixBaseSize(width, height, {
  scale = LIMITS.hiresFix.defaultScale,
  step = LIMITS.width.step,
  min = LIMITS.width.min,
  max = LIMITS.width.max,
  maxPixels = LIMITS.size.maxPixels,
} = {}) {
  const division = POSITIVE_SCALES.has(Number(scale)) ? Number(scale) : Number(LIMITS.hiresFix.defaultScale)
  const sizeStep = [8, 16, 32].includes(Number(step)) ? Number(step) : LIMITS.width.step
  let w = align(Math.max(sizeStep, Math.floor(Number(width) / division / sizeStep) * sizeStep), sizeStep)
  let h = align(Math.max(sizeStep, Math.floor(Number(height) / division / sizeStep) * sizeStep), sizeStep)
  w = Math.max(min, Math.min(max, w))
  h = Math.max(min, Math.min(max, h))
  const pixelScale = Math.min(1, Math.sqrt(Math.max(1, maxPixels) / (w * h)))
  if (pixelScale < 1) {
    w = Math.max(min, Math.floor(w * pixelScale / sizeStep) * sizeStep)
    h = Math.max(min, Math.floor(h * pixelScale / sizeStep) * sizeStep)
  }
  return { width: w, height: h }
}

/** Describe whether automatic tiling will run for a normalized plan. */
export function hiresFixWillTile(plan, width, height) {
  const normalized = normalizeHiresFix(plan)
  if (!normalized) return false
  if (normalized.tiled === 'on') return true
  if (normalized.tiled === 'off') return false
  return Number(width) * Number(height) > Number(LIMITS.hiresFix.tiledAbovePixels || 2 * 1024 * 1024)
}

/** Compact output for request summaries and toasts. */
export function hiresFixLabelOf(plan, width, height) {
  const normalized = normalizeHiresFix(plan)
  if (!normalized) return ''
  return `Hires Fix ${normalized.scale}× · ${normalized.strength.toFixed(2)} · ${
    hiresFixWillTile(normalized, width, height) ? '分块' : '整图'
  }`
}

export const HIRES_FIX_CONTRACT = LIMITS.hiresFix
