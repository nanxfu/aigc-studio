import { evaluateDeviceCapability } from '../../../shared/gpu-benchmark.js'
import { localGpuAllModelAssets } from '../../../shared/local-gpu-ui.js'
import { publicPresets } from '../../../shared/model-catalog.js'

const MAX_RECOMMENDATIONS = 3

const FIT_HINTS = Object.freeze({
  'realvisxl-lightning': 0.18,
  'flux2-klein-4b': 0.24,
  'z-image-turbo': 0.25,
  'qwen-image-2.1': 0.28,
  'flux2-klein-9b': 0.3,
})

/** Pick a small set of downloadable fast models that fit the detected memory budget. */
export function localGpuRecommendationsOf(hardware, currentKey = '') {
  const profile = hardware?.evaluation?.profile
  const budgetMb = Math.round((Number(profile?.vramGb) || 0) * 1024)
  if (budgetMb <= 0) return []

  const presets = new Map(
    publicPresets()
      .filter((preset) => preset.providers?.includes('local-gpu'))
      .map((preset) => [preset.id, preset]),
  )
  const modelStatuses = Array.isArray(hardware.evaluation.modelStatuses)
    ? hardware.evaluation.modelStatuses
    : evaluateDeviceCapability(profile).modelStatuses
  const benchmarkById = new Map(modelStatuses.map((item) => [item.id, item]))
  const assetsByPreset = new Map()

  for (const asset of localGpuAllModelAssets()) {
    const preset = presets.get(asset.presetId)
    const minVramMb = Number(asset.minVramMb) || 0
    if (
      !preset ||
      preset.licenseKind !== 'open' ||
      asset.available === false ||
      asset.mode !== 'fast' ||
      minVramMb <= 0 ||
      minVramMb > budgetMb
    )
      continue
    const candidates = assetsByPreset.get(asset.presetId) || []
    candidates.push({
      ...asset,
      modelLabel: preset.label,
      modelShort: preset.short || preset.label,
      minVramMb,
      fit: benchmarkById.get(asset.presetId) || null,
      downloaded: Boolean(
        hardware.localGpu?.models?.[asset.key]?.ready ||
          hardware.localGpu?.modelStates?.[asset.key]?.ready,
      ),
    })
    assetsByPreset.set(asset.presetId, candidates)
  }

  const recommendations = [...assetsByPreset.values()]
    .map((candidates) => {
      // Prefer the most precise variant that still leaves roughly one fifth of memory free.
      const comfortableBudgetMb = budgetMb * (1 - (FIT_HINTS[candidates[0].presetId] || 0.2))
      const comfortable = candidates.filter((item) => item.minVramMb <= comfortableBudgetMb)
      const current = candidates.find((item) => item.key === currentKey)
      const choices = comfortable.length ? comfortable : candidates
      const choicesByFit = [...choices].sort((a, b) => {
        const fitRank = (item) =>
          item.fit?.verdict === 'ready' ? 0 : item.fit?.verdict === 'tight' ? 1 : 2
        const readiness = fitRank(a) - fitRank(b)
        return readiness || b.minVramMb - a.minVramMb
      })
      return current || choicesByFit[0]
    })
    .filter((item) => item.fit && ['ready', 'tight'].includes(item.fit.verdict))
    .sort((a, b) => {
      if (a.downloaded !== b.downloaded) return a.downloaded ? -1 : 1
      const fitRank = (item) =>
        item.fit?.verdict === 'ready' ? 0 : item.fit?.verdict === 'tight' ? 1 : 2
      const readiness = fitRank(a) - fitRank(b)
      if (readiness) return readiness
      const aSeconds = Number(a.fit?.estSeconds)
      const bSeconds = Number(b.fit?.estSeconds)
      if (Number.isFinite(aSeconds) && Number.isFinite(bSeconds) && aSeconds !== bSeconds) {
        return aSeconds - bSeconds
      }
      return a.minVramMb - b.minVramMb
    })
  const current = recommendations.find((item) => item.key === currentKey)
  const selected = recommendations.slice(0, MAX_RECOMMENDATIONS)
  if (current && !selected.some((item) => item.key === current.key)) {
    selected[selected.length - 1] = current
  }
  return selected
}
