import { describe, expect, it } from 'vitest'

import { evaluateDeviceCapability, matchGpuProfile } from '../../shared/gpu-benchmark.js'
import { localGpuAllModelAssets } from '../../shared/local-gpu-ui.js'
import { localGpuRecommendationsOf } from '../studio/onboarding/localGpuRecommendations.js'

function hardwareFor(presetId: string) {
  const profile = matchGpuProfile({ presetId })
  return { evaluation: evaluateDeviceCapability(profile) }
}

describe('localGpuRecommendationsOf', () => {
  it('shows a short list of open, available fast models that fit the detected GPU', () => {
    const recommendations = localGpuRecommendationsOf(hardwareFor('rtx-4070-12g'))

    expect(recommendations).toHaveLength(3)
    expect(recommendations.map((item) => item.presetId)).toEqual([
      'flux2-klein-4b',
      'realvisxl-lightning',
      'z-image-turbo',
    ])
    expect(
      recommendations.every((item) => ['ready', 'tight'].includes(item.fit?.verdict || '')),
    ).toBe(true)
    expect(recommendations.every((item) => item.mode === 'fast')).toBe(true)
  })

  it('selects a lower-memory fast variant when the larger one leaves little headroom', () => {
    const recommendations = localGpuRecommendationsOf(hardwareFor('rtx-4060-8g'))
    const realvis = recommendations.find((item) => item.presetId === 'realvisxl-lightning')

    expect(realvis?.precision).toBe('Q8_0')
    expect(realvis?.minVramMb).toBeLessThan(8 * 1024)
  })

  it('keeps the current variant selected and brings it into the recommendation list', () => {
    const current = localGpuAllModelAssets().find(
      (item) =>
        item.presetId === 'realvisxl-lightning' &&
        item.precision === 'Q8_0' &&
        item.mode === 'fast',
    )
    expect(current).toBeDefined()

    const recommendations = localGpuRecommendationsOf(hardwareFor('rtx-4070-12g'), current?.key)

    expect(recommendations.find((item) => item.presetId === 'realvisxl-lightning')).toMatchObject({
      key: current?.key,
      presetId: 'realvisxl-lightning',
      precision: 'Q8_0',
    })
  })

  it('returns no recommendations until a hardware memory profile is available', () => {
    expect(localGpuRecommendationsOf(null)).toEqual([])
    expect(
      localGpuRecommendationsOf({ evaluation: { profile: { vramGb: 0 }, modelStatuses: [] } }),
    ).toEqual([])
  })
})
