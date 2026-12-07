import { fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CommandPalette } from '../studio/CommandPalette.jsx'
import { Gallery } from '../studio/Gallery.jsx'
import { Toast } from '../studio/Toast.jsx'
import {
  clearAutosavedDraft,
  readAutosavedDraft,
  writeAutosavedDraft,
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

    render(<Harness />)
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

    render(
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

    render(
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

  it('persists and clears autosaved draft cleanly', () => {
    writeAutosavedDraft({ prompt: 'warm studio portrait', negative: 'blurry', seed: '42' })
    expect(readAutosavedDraft()).toEqual({
      prompt: 'warm studio portrait',
      negative: 'blurry',
      seed: '42',
    })
    clearAutosavedDraft()
    expect(readAutosavedDraft()).toBeNull()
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

    render(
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
    const { container } = render(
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
})
