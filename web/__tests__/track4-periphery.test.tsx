import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { fallbackTranslate } from '../i18n.js'
import { meteredSessionOf } from '../logic/status.js'
import { createStudioQueryClient } from '../query/client.ts'
import { VastPreflightModal } from '../studio/VastPreflightModal.jsx'

const tEn = fallbackTranslate('en')
const tZh = fallbackTranslate('zh')

const api = vi.hoisted(() => ({
  previewVastHosts: vi.fn(),
  previewSaladGpus: vi.fn(),
}))

vi.mock('../api/providers.ts', () => ({
  previewVastHosts: api.previewVastHosts,
  previewSaladGpus: api.previewSaladGpus,
}))

function hostOf(offerId: number, overrides: Record<string, unknown> = {}) {
  return {
    offerId,
    hostId: offerId,
    gpuName: `RTX ${4090 + offerId}`,
    vramGb: 24,
    score: 90 - offerId,
    reliability: 0.99,
    geolocation: 'US',
    tags: [],
    estimate: {
      effectiveSessionCost: 0.3 + offerId * 0.1,
      dphTotal: 0.3 + offerId * 0.1,
      coldStartSec: 40 + offerId * 20,
      inetDownCostPerGb: 0,
      inetDownMbps: 1000,
      downloadCost: 0,
    },
    ...overrides,
  }
}

function renderVast() {
  return render(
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
}

describe('metered session readout', () => {
  it('reads rate and uptime only for running metered sessions', () => {
    const startedAt = new Date(Date.now() - 12 * 60 * 1000).toISOString()
    expect(
      meteredSessionOf({ provider: 'vast', state: 'ready', hourlyCost: 0.38, startedAt }, Date.now()),
    ).toMatchObject({ provider: 'vast', hourlyCost: 0.38 })
    expect(meteredSessionOf({ provider: 'kaggle', state: 'ready', hourlyCost: 0.38, startedAt })).toBeNull()
    expect(meteredSessionOf({ provider: 'vast', state: 'ready', startedAt })).toBeNull()
  })
})

describe('Vast preflight curation', () => {
  it('shows three curated machines first and reveals the rest on demand', async () => {
    api.previewVastHosts.mockResolvedValue({
      ok: true,
      data: {
        preview: {
          ok: true,
          candidates: [hostOf(1), hostOf(2), hostOf(3), hostOf(4)],
          recommended: { offerId: 2 },
          workload: { id: '2d-light', diskGb: 40 },
          hint: null,
        },
      },
    })
    const user = userEvent.setup()
    renderVast()

    const showAll = await screen.findByRole('button', { name: /Show all machines/i })
    const cardsBefore = document.querySelectorAll('.ofs-vast-preflight-card')
    expect(cardsBefore).toHaveLength(3)
    // 首屏不展开硬件明细。
    expect(document.querySelector('.ofs-vast-preflight-inspector')).toBeNull()

    await user.click(showAll)
    await waitFor(() =>
      expect(document.querySelectorAll('.ofs-vast-preflight-card')).toHaveLength(4),
    )
    expect(document.querySelector('.ofs-vast-preflight-inspector')).not.toBeNull()
  })
})

describe('download stall copy', () => {
  it('names the stall and the recovery path in both languages', () => {
    expect(tZh('studio.stage.downloadStalled')).toContain('下载已停滞')
    expect(tZh('studio.stage.samplingStalled')).toContain('采样')
    expect(tEn('studio.stage.downloadStalled')).toMatch(/stalled/i)
    expect(tEn('studio.stage.samplingStalled')).toMatch(/longer than expected/i)
  })
})
