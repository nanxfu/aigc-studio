import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  InspirationResourceCard,
  InspirationResourceDetailView,
} from '../studio/stage/InspirationResourceCard.jsx'

const queryMock = vi.hoisted(() => ({
  data: null as Record<string, unknown> | null,
}))

vi.mock('../query/useInspirationQueries.ts', () => ({
  useInspirationResourceQuery: () => ({
    data: queryMock.data,
    isLoading: false,
    isError: false,
  }),
}))

const dict: Record<string, string> = {
  'studio.inspire.resourceTriggers': '触发词',
  'studio.inspire.resourceCopyTriggers': '复制全部触发词',
  'studio.inspire.resourceCopied': '已复制',
  'studio.inspire.resourceBack': '返回',
  'studio.inspire.resourceOpenSource': '打开来源',
  'studio.inspire.resourceDetail': '详情',
  'studio.inspire.resourceNoPoster': '暂无预览图',
  'studio.inspire.resourceWeight': '权重 {weight}',
  'studio.inspire.resourceDownloads': '下载',
  'studio.inspire.resourceFavorites': '收藏',
  'studio.inspire.resourceRating': '评分',
  'studio.inspire.resourceDescription': '简介',
  'studio.inspire.resourceGallery': '示例图',
}

const t = (key: string) => dict[key] || key

describe('InspirationResourceCard & DetailView trigger rendering', () => {
  const writeText = vi.fn().mockResolvedValue(undefined)

  afterEach(() => {
    queryMock.data = null
    writeText.mockClear()
    vi.restoreAllMocks()
  })

  it('renders short tag triggers as compact chips in the detail view', () => {
    queryMock.data = {
      modelName: 'Ink Style',
      versionName: 'v1',
      baseModel: 'SDXL',
      type: 'LORA',
      trainedWords: ['cyber_ink, neon rim light', 'glowing eyes'],
      gallery: [],
      stats: {},
    }

    const { container } = render(
      <InspirationResourceDetailView
        target={{ kind: 'lora', resource: { modelVersionId: '101' } }}
        t={t}
        onBack={vi.fn()}
      />,
    )

    expect(container.querySelector('.ofs-inspire-res-triggers.is-expanded')).not.toBeNull()
    expect(container.querySelector('.ofs-inspire-res-trigger-list')).toBeNull()
    expect(screen.getByRole('button', { name: 'cyber_ink' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'neon rim light' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'glowing eyes' })).toBeInTheDocument()
  })

  it('renders mixed/parenthesized triggers as ordered rows without splitting inside parens or collapsing text on copy', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const phrases = [
      'Medium Pectoral Muscles.',
      'Large Pectoral Muscle. Big Pectoral Muscles.',
      'His chest size is (AVGMALECHST, MALECHEST-AVERAGE, AVERAGEMALECHESTPECTORALSIZE)',
      'His chest size is (Oversized, OVRSZDMLECHST, OVERSIZEDMALECHESTPECTORALSIZE)',
    ]
    queryMock.data = {
      modelName: 'Chest Slider',
      versionName: 'v1',
      baseModel: 'SDXL',
      type: 'LORA',
      trainedWords: phrases,
      gallery: [],
      stats: {},
    }

    const { container } = render(
      <InspirationResourceDetailView
        target={{ kind: 'lora', resource: { modelVersionId: '202' } }}
        t={t}
        onBack={vi.fn()}
      />,
    )

    expect(container.querySelector('.ofs-inspire-res-trigger-list')).not.toBeNull()
    expect(container.querySelector('.ofs-inspire-res-triggers.is-expanded')).toBeNull()

    const rows = Array.from(container.querySelectorAll('.ofs-inspire-res-trigger-row'))
    expect(rows.map((el) => el.textContent)).toEqual(phrases)

    fireEvent.click(rows[2])
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(phrases[2])
      expect(rows[2].classList.contains('is-copied')).toBe(true)
    })
    // 复制后仍保留完整原文，避免行高塌陷抖动
    expect(rows[2].textContent).toBe(phrases[2])
    expect(rows[2].getAttribute('aria-label')).toContain('已复制')
  })

  it('keeps micro-card trigger limit at 3 without splitting inside parentheses', () => {
    const phrases = [
      'His chest size is (AVGMALECHST, MALECHEST-AVERAGE)',
      'Second phrase',
      'Third phrase',
      'Fourth phrase',
    ]
    queryMock.data = {
      modelName: 'Chest Slider',
      trainedWords: phrases,
    }

    const { container } = render(
      <InspirationResourceCard resource={{ modelVersionId: '202', triggers: phrases }} t={t} />,
    )

    const chips = Array.from(container.querySelectorAll('.ofs-inspire-res-trigger'))
    expect(chips.map((el) => el.textContent)).toEqual(phrases.slice(0, 3))
  })
})
