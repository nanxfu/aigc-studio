import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'

import { fallbackTranslate } from '../i18n.js'
import { createStudioQueryClient } from '../query/client.ts'
import { CommandPalette } from '../studio/CommandPalette.jsx'
import { PromptCompareModal } from '../studio/rail/PromptCompareModal.jsx'
import { SaladPreflightModal } from '../studio/SaladPreflightModal.jsx'

const t = fallbackTranslate('en')

const api = vi.hoisted(() => ({
  previewSaladGpus: vi.fn(),
}))

vi.mock('../api/providers.ts', () => ({
  previewSaladGpus: api.previewSaladGpus,
  previewVastHosts: vi.fn(),
}))

function saladPreview() {
  return {
    ok: true,
    data: {
      preview: {
        ok: true,
        candidates: [
          {
            id: 'rtx4090',
            gpuName: 'RTX 4090',
            pricePerHour: 0.42,
            availableNodes: 4,
            countries: ['US'],
            vramGb: 24,
          },
        ],
        quota: { ok: true, replicasUsed: 0, replicasQuota: 5 },
        hint: null,
      },
    },
  }
}

function renderSalad(onCancel = vi.fn()) {
  render(
    <SaladShell onCancel={onCancel} />,
  )
  return onCancel
}

function SaladShell({ onCancel }: { onCancel: () => void }) {
  return (
    <QueryClientProvider client={createStudioQueryClient()}>
      <SaladPreflightModal
        t={t}
        open
        request={{
          body: { presetId: 'sdxl-lightning', variantId: 'fast', count: 1, width: 1024, height: 1024 },
          preset: { id: 'sdxl-lightning', label: 'SDXL Lightning', mediaType: 'image' },
        }}
        saladConfig={{ tier: 'medium' }}
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />
    </QueryClientProvider>
  )
}

describe('SaladPreflightModal focus trap', () => {
  it('moves focus into the dialog on open and returns it to the opener on unmount', async () => {
    api.previewSaladGpus.mockResolvedValue(saladPreview())
    const opener = document.createElement('button')
    opener.textContent = 'opener'
    document.body.appendChild(opener)
    opener.focus()
    expect(document.activeElement).toBe(opener)

    const { unmount } = render(
      <SaladShell onCancel={vi.fn()} />,
    )

    const dialog = await screen.findByRole('dialog')
    const close = within(dialog).getAllByRole('button', { name: t('studio.vastPreflight.cancel') })[0]
    await waitFor(() => expect(close).toHaveFocus())

    unmount()
    expect(opener).toHaveFocus()
    opener.remove()
  })

  it('closes on Escape', async () => {
    api.previewSaladGpus.mockResolvedValue(saladPreview())
    const onCancel = renderSalad()
    await screen.findByRole('dialog')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('wraps Tab from the last focusable back to the first inside the panel', async () => {
    api.previewSaladGpus.mockResolvedValue(saladPreview())
    renderSalad()
    const dialog = await screen.findByRole('dialog')
    const focusables = dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input, select, textarea')
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    last.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
  })
})

describe('CommandPalette focus trap', () => {
  function renderPalette(onClose = vi.fn()) {
    render(
      <CommandPalette
        open
        onClose={onClose}
        t={t}
        ui={{ view: 'studio', setView: vi.fn(), setPanelMode: vi.fn(), openSettings: vi.fn(), openLogs: vi.fn() }}
        form={{ selectPreset: vi.fn() }}
        compute={{ presets: [] }}
        actions={{ reroll: vi.fn() }}
        onNewDraft={vi.fn()}
      />,
    )
    return onClose
  }

  it('focuses the search input on open and closes on Escape', async () => {
    const onClose = renderPalette()
    const input = screen.getByRole('textbox')
    await waitFor(() => expect(input).toHaveFocus())

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps Tab inside the dialog', async () => {
    renderPalette()
    const dialog = screen.getByRole('dialog')
    const input = screen.getByRole('textbox')
    await waitFor(() => expect(input).toHaveFocus())

    const items = dialog.querySelectorAll<HTMLElement>('button')
    const last = items[items.length - 1]
    last.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(input)
  })

  it('plays symmetric exit presence before unmounting when motion is enabled and unmounts immediately under reduced motion', () => {
    vi.useFakeTimers()
    const prevMatchMedia = window.matchMedia
    try {
      window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia
      const { rerender } = render(
        <PromptCompareModal
          t={t}
          open
          onClose={vi.fn()}
          originPrompt="a"
          prompt="b"
          maxLength={200}
          patchForm={vi.fn()}
          onRestoreOrigin={vi.fn()}
        />,
      )
      expect(document.body.querySelector('.ofs-prompt-compare')).not.toBeNull()

      rerender(
        <PromptCompareModal
          t={t}
          open={false}
          onClose={vi.fn()}
          originPrompt="a"
          prompt="b"
          maxLength={200}
          patchForm={vi.fn()}
          onRestoreOrigin={vi.fn()}
        />,
      )
      expect(document.body.querySelector('.ofs-prompt-compare')).toHaveAttribute('data-exiting', 'true')
      act(() => {
        vi.advanceTimersByTime(180)
      })
      expect(document.body.querySelector('.ofs-prompt-compare')).toBeNull()

      window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia
      rerender(
        <PromptCompareModal
          t={t}
          open
          onClose={vi.fn()}
          originPrompt="a"
          prompt="b"
          maxLength={200}
          patchForm={vi.fn()}
          onRestoreOrigin={vi.fn()}
        />,
      )
      expect(document.body.querySelector('.ofs-prompt-compare')).not.toBeNull()
      rerender(
        <PromptCompareModal
          t={t}
          open={false}
          onClose={vi.fn()}
          originPrompt="a"
          prompt="b"
          maxLength={200}
          patchForm={vi.fn()}
          onRestoreOrigin={vi.fn()}
        />,
      )
      expect(document.body.querySelector('.ofs-prompt-compare')).toBeNull()
    } finally {
      window.matchMedia = prevMatchMedia
      vi.useRealTimers()
    }
  })
})
