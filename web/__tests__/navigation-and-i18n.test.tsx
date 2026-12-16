import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { en as enDict } from '../dict/en.js'
import { zh as zhDict } from '../dict/zh.js'
import { fallbackTranslate } from '../i18n.js'
import { createStudioQueryClient } from '../query/client.ts'
import { CommandPalette } from '../studio/CommandPalette.jsx'
import { OnboardingDemo } from '../studio/onboarding/OnboardingDemo.jsx'
import { PanelModeTabs } from '../studio/PanelModeTabs.jsx'
import { VastPreflightModal } from '../studio/VastPreflightModal.jsx'

const tEn = fallbackTranslate('en')
const tZh = fallbackTranslate('zh')

const CJK = /[\u4e00-\u9fff]/

const api = vi.hoisted(() => ({
  previewVastHosts: vi.fn(),
  previewSaladGpus: vi.fn(),
}))

vi.mock('../api/providers.ts', () => ({
  previewVastHosts: api.previewVastHosts,
  previewSaladGpus: api.previewSaladGpus,
}))

describe('CommandPalette localization', () => {
  function renderPalette(t: (key: string) => string, extra: Record<string, unknown> = {}) {
    const openWorkshop = vi.fn()
    const utils = render(
      <CommandPalette
        open
        onClose={vi.fn()}
        t={t}
        ui={{
          view: 'studio',
          setView: vi.fn(),
          setPanelMode: vi.fn(),
          openSettings: vi.fn(),
          openLogs: vi.fn(),
        }}
        form={{ selectPreset: vi.fn() }}
        compute={{ presets: [] }}
        library={{ selected: null, gallery: [] }}
        actions={{ reroll: vi.fn(), openWorkshop, ...extra }}
        onNewDraft={vi.fn()}
      />,
    )
    return { openWorkshop, ...utils }
  }

  it('renders every visible command in English without leaking Chinese copy', () => {
    const { container } = renderPalette(tEn)
    const labels = Array.from(container.querySelectorAll('.ofs-cmd-label')).map((n) => n.textContent || '')
    const groups = Array.from(container.querySelectorAll('.ofs-cmd-group')).map((n) => n.textContent || '')
    expect(labels.length).toBeGreaterThan(4)
    expect([...labels, ...groups].filter((text) => CJK.test(text))).toEqual([])
  })

  it('offers a workshop command that opens the workshop with the selected work', async () => {
    const user = userEvent.setup()
    const selected = { image: { path: 'outputs/a.png' } }
    const openWorkshop = vi.fn()
    render(
      <CommandPalette
        open
        onClose={vi.fn()}
        t={tEn}
        ui={{ view: 'studio', setView: vi.fn(), setPanelMode: vi.fn(), openSettings: vi.fn(), openLogs: vi.fn() }}
        form={{ selectPreset: vi.fn() }}
        compute={{ presets: [] }}
        library={{ selected, gallery: [] }}
        actions={{ reroll: vi.fn(), openWorkshop }}
        onNewDraft={vi.fn()}
      />,
    )
    const input = screen.getByRole('textbox')
    await user.type(input, 'workshop')
    await user.keyboard('{Enter}')
    expect(openWorkshop).toHaveBeenCalledWith(selected)
  })

  it('uses the same key set in both languages', () => {
    const zh = fallbackTranslate('zh')
    const en = fallbackTranslate('en')
    for (const key of [
      'studio.command.group.view',
      'studio.command.action.workshop',
      'studio.command.switchModel',
      'studio.ratio.hint.16x9',
    ]) {
      expect(zh(key)).not.toBe(key)
      expect(en(key)).not.toBe(key)
    }
  })
})

describe('PanelModeTabs creation switcher', () => {
  it('keeps 生图 / 视频 / 3D visible in 3D mode and switches back in one click', async () => {
    const user = userEvent.setup()
    const switchCreationMode = vi.fn()
    render(
      <PanelModeTabs
        t={tZh}
        mode="mesh3d"
        setMode={vi.fn()}
        creationMode="mesh3d"
        switchCreationMode={switchCreationMode}
        hasVideo
      />,
    )

    const switcher = screen.getByRole('tablist', { name: tZh('studio.creationTypes') })
    expect(switcher).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /3D/ })).toHaveAttribute('aria-selected', 'true')

    await user.click(screen.getByRole('tab', { name: tZh('studio.creationType.image') }))
    expect(switchCreationMode).toHaveBeenCalledWith('image')
  })

  it('hides the video mode when no video preset is available', () => {
    render(
      <PanelModeTabs
        t={tZh}
        mode="form"
        setMode={vi.fn()}
        creationMode="image"
        switchCreationMode={vi.fn()}
        hasVideo={false}
      />,
    )
    expect(screen.queryByRole('tab', { name: tZh('studio.creationType.video') })).toBeNull()
  })

  it('keeps the form/chat tabs in 2D mode', () => {
    render(
      <PanelModeTabs
        t={tZh}
        mode="form"
        setMode={vi.fn()}
        creationMode="image"
        switchCreationMode={vi.fn()}
        hasVideo
      />,
    )
    expect(screen.getByRole('tab', { name: tZh('studio.rail.modeForm') })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: tZh('studio.rail.modeChat') })).toBeInTheDocument()
  })
})

describe('VastPreflight risk badges', () => {
  it('marks cost-trap hosts orange from their code, in English', async () => {
    const host = {
      offerId: 1,
      hostId: 1,
      gpuName: 'RTX 4090',
      vramGb: 24,
      score: 90,
      breakdown: { cost: 80, coldStart: 90, compute: 90, reliability: 90, storage: 70 },
      tags: [
        { code: 'storage-trap', label: '停机盘费偏高' },
        { code: 'free-traffic', label: '免流量费' },
      ],
      estimate: { effectiveSessionCost: 0.4, dphTotal: 0.4, coldStartSec: 50, inetDownCostPerGb: 0, downloadCost: 0 },
    }
    api.previewVastHosts.mockResolvedValue({
      ok: true,
      data: {
        preview: {
          ok: true,
          candidates: [host],
          workload: { id: '2d-light', diskGb: 40 },
          hint: null,
        },
      },
    })
    render(
      <QueryClientProvider client={createStudioQueryClient()}>
        <VastPreflightModal
          t={tEn}
          open
          request={{
            preset: { id: 'sdxl-lightning', label: 'SDXL Lightning', mediaType: 'image' },
            body: { presetId: 'sdxl-lightning', width: 1024, height: 1024, count: 1 },
          }}
          vastConfig={{}}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />
      </QueryClientProvider>,
    )
    await waitFor(() =>
      expect(
        document.querySelectorAll('.ofs-vast-preflight-tags .ofs-settings-block-badge').length,
      ).toBeGreaterThan(0),
    )
    const badges = Array.from(
      document.querySelectorAll('.ofs-vast-preflight-tags .ofs-settings-block-badge'),
    )
    const trap = badges.find((node) => node.textContent?.includes(tEn('studio.vastPreflight.tag.storage-trap')))
    const free = badges.find((node) => node.textContent?.includes(tEn('studio.vastPreflight.tag.free-traffic')))
    expect(trap).toHaveClass('is-warn')
    expect(free).not.toHaveClass('is-warn')
    expect(badges.map((node) => node.textContent).join(' ')).not.toMatch(CJK)
  })
})

describe('Dictionary key parity & OnboardingDemo responsiveness', () => {
  it('keeps zh and en dictionaries with identical key sets', () => {
    const zhKeys = Object.keys(zhDict).sort()
    const enKeys = Object.keys(enDict).sort()
    expect(zhKeys).toEqual(enKeys)
  })

  it('responds immediately to dimension toggles without a fake pointer and composes distinct outputs', () => {
    const { container } = render(
      <OnboardingDemo t={tZh} feature="polish" reducedMotion={false} settled={false} />,
    )

    expect(container.querySelector('.ofs-onboarding-demo-cursor')).toBeNull()

    const lightBtn = screen.getByRole('button', { name: tZh('onboarding.demo.dimension.light') })
    const moodBtn = screen.getByRole('button', { name: tZh('onboarding.demo.dimension.mood') })

    // Click immediately before 4500ms playback completes
    fireEvent.click(lightBtn)
    const status = screen.getByRole('status')
    const afterLight = status.textContent || ''
    expect(afterLight).toContain('soft afternoon light from the side')

    fireEvent.click(moodBtn)
    const afterLightAndMood = status.textContent || ''
    expect(afterLightAndMood).toContain('warm cozy atmosphere')
    expect(afterLightAndMood).not.toEqual(afterLight)
  })
})
