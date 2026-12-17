import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { PRESETS } from '../../shared/models.js'
import { renderWithQuery } from '../../test/render-with-query.tsx'
import { zh as ZH_DICT } from '../dict/zh.js'
import { FrameSection } from '../studio/rail/FrameSection.jsx'

const SDXL_LIGHTNING = PRESETS.find((item) => item.id === 'sdxl-lightning')

function t(key) {
  return ZH_DICT[key] || key
}

afterEach(() => {
  cleanup()
})

describe('FrameSection 清晰度档位与提示文案', () => {
  it('SDXL Lightning 支持精修时在 3:4 画幅开放 1K / 1.5K / 2K 且不误报不可用提示', () => {
    renderWithQuery(
      <FrameSection
        t={t}
        width={1256}
        height={1672}
        frameSizeText="1256×1672"
        ratioId="3:4"
        preset={SDXL_LIGHTNING}
        hiresFix={{ enabled: true, scale: 2, strength: 0.35, tiled: 'auto' }}
        hiresFixAvailable
        applyRatio={() => {}}
        applyResolutionTier={() => {}}
        applyCustomSize={() => {}}
      />,
    )

    expect(screen.getByRole('button', { name: /1K/ })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: /1\.5K/ })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: /2K/ })).not.toBeDisabled()
    expect(screen.queryByText(/暂未开放/)).toBeNull()
    expect(screen.getByText(ZH_DICT['studio.rail.sizeTier.hiresFixActive'])).toBeInTheDocument()
  })

  it('不支持精修的运行后端会明确点名 1.5K / 2K 暂未开放，不展示精修启用提示', () => {
    renderWithQuery(
      <FrameSection
        t={t}
        width={880}
        height={1176}
        frameSizeText="880×1176"
        ratioId="3:4"
        preset={SDXL_LIGHTNING}
        hiresFix={null}
        hiresFixAvailable={false}
        applyRatio={() => {}}
        applyResolutionTier={() => {}}
        applyCustomSize={() => {}}
      />,
    )

    expect(screen.getByRole('button', { name: /1\.5K/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /2K/ })).toBeDisabled()
    expect(screen.getByText('当前模型或运行后端暂未开放 1.5K / 2K，尺寸将保持在可执行范围内。')).toBeInTheDocument()
    expect(screen.queryByText(ZH_DICT['studio.rail.sizeTier.hiresFixActive'])).toBeNull()
    expect(screen.queryByText(ZH_DICT['studio.rail.sizeTier.hiresFixHint'])).toBeNull()
  })

  it('仅开放 1.5K 精修时明确提示暂未开放 2K，且 1K 选中时不误显已启用精修', () => {
    const cappedSdxl = { ...SDXL_LIGHTNING, hiresFixMaxPixels: 2_097_152 }
    const { rerender } = renderWithQuery(
      <FrameSection
        t={t}
        width={880}
        height={1176}
        frameSizeText="880×1176"
        ratioId="3:4"
        preset={cappedSdxl}
        hiresFix={{ enabled: true, scale: 2, strength: 0.35, tiled: 'auto' }}
        hiresFixAvailable
        applyRatio={() => {}}
        applyResolutionTier={() => {}}
        applyCustomSize={() => {}}
      />,
    )

    expect(screen.getByText('当前模型或运行后端暂未开放 2K，尺寸将保持在可执行范围内。')).toBeInTheDocument()
    expect(screen.getByText(ZH_DICT['studio.rail.sizeTier.hiresFixHint'])).toBeInTheDocument()
    expect(screen.queryByText(ZH_DICT['studio.rail.sizeTier.hiresFixActive'])).toBeNull()

    rerender(
      <FrameSection
        t={t}
        width={1256}
        height={1672}
        frameSizeText="1256×1672"
        ratioId="3:4"
        preset={cappedSdxl}
        hiresFix={{ enabled: true, scale: 2, strength: 0.35, tiled: 'auto' }}
        hiresFixAvailable
        applyRatio={() => {}}
        applyResolutionTier={() => {}}
        applyCustomSize={() => {}}
      />,
    )

    expect(screen.getByText('当前模型或运行后端暂未开放 2K，尺寸将保持在可执行范围内。')).toBeInTheDocument()
    expect(screen.getByText(ZH_DICT['studio.rail.sizeTier.hiresFixActive'])).toBeInTheDocument()
  })
})
