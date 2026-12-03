/** Persisted execution choices and capability suggestions shared by workshop tools. */

import { isWorkshopCloudProvider } from '../../../shared/workshop-compute.js'

export const EXECUTION_PREF_KEYS = Object.freeze({
  cutout: 'aigc-studio.workshop.cutout.execution',
  pbr: 'aigc-studio.workshop.pbr.execution',
  depth: 'aigc-studio.workshop.depth.execution',
  relight: 'aigc-studio.workshop.relight.execution',
})

export const CUTOUT_TIER_KEY = 'aigc-studio.workshop.cutout.tier'
export const CUTOUT_MODEL_KEY = 'aigc-studio.workshop.cutout.model'
export const DEPTH_MODEL_KEY = 'aigc-studio.workshop.depth.localModel'
export const EDGE_DEPTH_MODEL_KEY = 'workshop.depth.edgeModel'

export function readStoredChoice(key, allowed) {
  try {
    const value = typeof window !== 'undefined' ? window.localStorage?.getItem(key) : ''
    return allowed.includes(value) ? value : ''
  } catch {
    return ''
  }
}

export function writeStoredChoice(key, value) {
  try {
    if (typeof window !== 'undefined') window.localStorage?.setItem(key, value)
  } catch {}
}

/**
 * Default execution:
 *  - explicit user choice wins;
 *  - a cloud provider with an uncached model starts in the cloud to avoid a
 *    silent multi-GB download;
 *  - otherwise follow the hardware recommendation.
 */
export function executionOf(capability, preference, provider) {
  if (!capability?.localEligible) return 'cloud'
  if (preference === 'local' || preference === 'cloud') return preference
  if (isWorkshopCloudProvider(provider) && capability.needsDownload === true) return 'cloud'
  return capability.recommended === 'local' ? 'local' : 'cloud'
}

export function suggestionOf(capability, execution, preference, provider) {
  return Boolean(
    capability?.localEligible
    && execution === 'cloud'
    && !preference
    && isWorkshopCloudProvider(provider),
  )
}
