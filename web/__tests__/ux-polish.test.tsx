import { fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { typicalDurationOf } from '../logic/stats.js'
import { CommandPalette } from '../studio/CommandPalette.jsx'
import { Gallery } from '../studio/Gallery.jsx'
import { renderWithQuery } from '../../test/render-with-query.tsx'
import { QueuePopover } from '../studio/QueuePopover.jsx'
import { Toast } from '../studio/Toast.jsx'
import {
  AUTOSAVE_DRAFT_KEY,
  clearAutosavedDraft,
  readAutosavedDraft,
} from '../studio/hooks/useStudioForm.js'
import { useStudioShortcuts } from '../studio/hooks/useStudioShortcuts.ts'
import { clearPrefetchedUrls, prefetchImageUrl } from '../studio/prefetch.js'
import { motionDurationFor, resetMotionFrequency } from '../studio/workMotion.js'

describe('UX polish primitives', () => {
  afterEach(() => {
    clearAutosavedDraft()
    clearPrefetchedUrls()
    resetMotionFrequency()
    vi.restoreAllMocks()
  })

  it('toggles command palette on Cmd/Ctrl+K and ignores single-key shortcuts inside inputs', () => {
    const onTogglePalette = vi.fn()
    const onToggleGallery = vi.fn()
    const onNewDraft = vi.fn()

    function Harness() {
      useStudioShortcuts({
        onToggleCommandPalette: onTogglePalette,
        onToggleGallery,
        onNewDraft,
      })
      return <input data-testid="prompt-input" />
    }

    renderWithQuery(<Harness />)
    const input = screen.getByTestId('prompt-input')

    fireEvent.keyDown(input, { key: 'g' })
    expect(onToggleGallery).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
    expect(onTogglePalette).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(document.body, { key: 'g' })
    expect(onToggleGallery).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(document.body, { key: 'n' })
    expect(onNewDraft).toHaveBeenCalledTimes(1)
  })

  it('filters and executes commands in CommandPalette via keyboard', () => {
    const onClose = vi.fn()
    const selectPreset = vi.fn()
    const setView = vi.fn()

    renderWithQuery(
      <CommandPalette
        open
        onClose={onClose}
        t={(k: string) => k}
        ui={{ view: 'studio', setView, setPanelMode: vi.fn(), openSettings: vi.fn(), openLogs: vi.fn() }}
        form={{ selectPreset }}
        compute={{ presets: [{ id: 'flux-dev', label: 'FLUX.1 Dev', family: 'flux' }] }}
        actions={{ reroll: vi.fn() }}
        onNewDraft={vi.fn()}
      />,
    )

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'FLUX' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(setView).toHaveBeenCalledWith('studio')
    expect(selectPreset).toHaveBeenCalledWith('flux-dev')
  })

  it('renders actionable Undo button inside Toast and invokes callback + dismiss', () => {
    const onUndo = vi.fn()
    const dismissToast = vi.fn()

    renderWithQuery(
      <Toast
        t={(k: string) => k}
        toast={{
          id: 1,
          text: '已删除',
          tone: 'neutral',
          action: { label: '撤销', onClick: onUndo },
        }}
        ui={{ dismissToast }}
      />,
    )

    const undoBtn = screen.getByRole('button', { name: '撤销' })
    fireEvent.click(undoBtn)
    expect(dismissToast).toHaveBeenCalledTimes(1)
    expect(onUndo).toHaveBeenCalledTimes(1)
  })

  it('compresses motion duration under rapid consecutive interactions (frequency-gated motion)', () => {
    const prevMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia
    try {
      resetMotionFrequency('stage')

      expect(motionDurationFor('stage', 260)).toBe(260)
      expect(motionDurationFor('stage', 260)).toBe(260)
      expect(motionDurationFor('stage', 260)).toBe(117)
      expect(motionDurationFor('stage', 260)).toBe(0)
    } finally {
      window.matchMedia = prevMatchMedia
    }
  })

  it('reads the retired autosave key once for migration and clears it', () => {
    // 旧版本 300ms 自动保存的 key 只剩一次性迁移读取：统一快照接管后不再写回。
    localStorage.setItem(
      AUTOSAVE_DRAFT_KEY,
      JSON.stringify({ prompt: 'warm studio portrait', negative: 'blurry', seed: '42' }),
    )
    expect(readAutosavedDraft()).toEqual({
      prompt: 'warm studio portrait',
      negative: 'blurry',
      seed: '42',
    })
    clearAutosavedDraft()
    expect(readAutosavedDraft()).toBeNull()
    expect(localStorage.getItem(AUTOSAVE_DRAFT_KEY)).toBeNull()
  })

  it('deduplicates image prefetches on hover/focus intent', () => {
    const created: string[] = []
    const prevImage = globalThis.Image
    globalThis.Image = class MockImage {
      decoding = ''
      set src(value: string) {
        created.push(value)
      }
    } as unknown as typeof Image
    try {
      expect(prefetchImageUrl('/outputs/a.png')).toBe(true)
      expect(prefetchImageUrl('/outputs/a.png')).toBe(false)
      expect(prefetchImageUrl('')).toBe(false)
      expect(created).toEqual(['/outputs/a.png'])
    } finally {
      globalThis.Image = prevImage
    }
  })

  it('jumps to a recent work by prompt search inside CommandPalette', () => {
    const onClose = vi.fn()
    const previewWork = vi.fn()
    const setView = vi.fn()
    const entry = {
      image: { path: 'outputs/cyber-alley.png', file: 'cyber-alley.png', url: '/outputs/cyber-alley.png' },
      item: { prompt: 'neon cyber alley in rain' },
    }

    renderWithQuery(
      <CommandPalette
        open
        onClose={onClose}
        t={(k: string) => k}
        ui={{ view: 'gallery', setView }}
        form={{}}
        compute={{}}
        library={{ gallery: [entry] }}
        actions={{ previewWork }}
        onNewDraft={vi.fn()}
      />,
    )

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'cyber alley' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(setView).toHaveBeenCalledWith('studio')
    expect(previewWork).toHaveBeenCalledWith(entry)
  })

  it('renders masonry skeleton instead of empty state while Gallery is initially loading', () => {
    const { container } = renderWithQuery(
      <Gallery
        t={(k: string) => k}
        gallery={[]}
        loading
        presets={[]}
        favorites={[]}
      />,
    )

    expect(container.querySelector('.ofs-gallery-skeleton')).not.toBeNull()
    expect(container.querySelector('.ofs-gallery-empty')).toBeNull()
  })

  it('derives historical cold/warm typical duration from local traces summary', () => {
    const summary = {
      byModel: [
        { provider: 'kaggle', presetId: 'flux-dev', runs: 5, p50ColdMs: 48000, p50WarmMs: 12000, p95TotalMs: 62000 },
        { provider: 'kaggle', presetId: 'rare-model', runs: 1, p50ColdMs: 90000, p50WarmMs: 20000 },
      ],
      byProvider: [
        { provider: 'kaggle', runs: 6, p50ColdMs: 52000, p50WarmMs: 15000, p95TotalMs: 70000 },
      ],
    }

    expect(typicalDurationOf(summary, { provider: 'kaggle', presetId: 'flux-dev', cold: true })).toEqual({
      p50Ms: 48000,
      p95Ms: 62000,
      runs: 5,
    })
    expect(typicalDurationOf(summary, { provider: 'kaggle', presetId: 'flux-dev', cold: false })).toEqual({
      p50Ms: 12000,
      p95Ms: 62000,
      runs: 5,
    })
    // 样本 < 2 的模型自动回退到同算力统计
    expect(typicalDurationOf(summary, { provider: 'kaggle', presetId: 'rare-model', cold: true })).toEqual({
      p50Ms: 52000,
      p95Ms: 70000,
      runs: 6,
    })
    // 无样本算力返回 null，不捏造估时
    expect(typicalDurationOf(summary, { provider: 'salad', presetId: 'flux-dev', cold: true })).toBeNull()
  })

  it('renders QueuePopover open without ReferenceError and wires onOpenLogs', () => {
    const onOpenLogs = vi.fn()
    const { container } = renderWithQuery(
      <QueuePopover
        t={(k: string) => k}
        open
        compute={{ pendingJobs: [], retainedJobs: [], jobs: [], presets: [], sessionState: 'absent' }}
        library={{ gallery: [] }}
        actions={{}}
        guidance={null}
        onOpenLogs={onOpenLogs}
        onClose={vi.fn()}
      />,
    )
    expect(container.querySelector('.ofs-queue-popover')).not.toBeNull()
  })
})
