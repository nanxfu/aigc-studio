import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CustomModelModal } from '../studio/modelPicker/CustomModelModal.jsx'
import { ModelCardPicker } from '../studio/ModelCardPicker.jsx'

const t = (key) => key

function renderWithQuery(ui) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

describe('Custom models UI', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders custom models directly in ModelCardPicker', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/custom-models')) {
        return new Response(
          JSON.stringify({
            ok: true,
            models: [
              {
                id: 'local-wai-ref',
                presetId: 'custom:local-wai-ref',
                name: 'WAI Local Ref',
                archetype: 'sdxl',
                storageMode: 'reference',
                ready: true,
                missingFile: false,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const presets = [
      {
        id: 'realvisxl-lightning',
        label: 'RealVisXL V5',
        short: 'RealVisXL',
        family: 'SDXL',
        providers: ['local-gpu'],
      },
      {
        id: 'custom:local-wai-ref',
        customCardId: 'local-wai-ref',
        isCustom: true,
        label: 'WAI Local Ref',
        short: 'WAI Local Ref',
        family: 'SDXL',
        providers: ['local-gpu'],
        customMeta: { storageMode: 'reference', localPath: 'D:\\Models\\wai.safetensors' },
      },
    ]

    renderWithQuery(
      <ModelCardPicker
        t={t}
        isEn={false}
        presets={presets}
        value="realvisxl-lightning"
        defaultPreset="realvisxl-lightning"
        provider="local-gpu"
        open={true}
        onOpenChange={() => {}}
        onChange={() => {}}
      />,
    )

    expect((await screen.findAllByText('WAI Local Ref')).length).toBeGreaterThan(0)
    expect(screen.getByText('studio.customModels.groupTitle')).toBeInTheDocument()
  })

  it('inspects a URL and saves a custom model in CustomModelModal', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/custom-models/inspect')) {
        return new Response(
          JSON.stringify({
            ok: true,
            inspected: {
              id: 'civitai-123',
              name: 'My Custom Illustrious',
              archetype: 'sdxl',
              subtype: 'Illustrious',
              sourceType: 'civitai',
              storageMode: 'managed',
              format: 'safetensors',
              sizeBytes: 6900000000,
              triggers: ['anime'],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/custom-models')) {
        return new Response(
          JSON.stringify({
            ok: true,
            model: { id: 'civitai-123', presetId: 'custom:civitai-123', name: 'My Custom Illustrious' },
            models: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const onSaved = vi.fn()
    renderWithQuery(
      <CustomModelModal
        open={true}
        t={t}
        provider="vast"
        onClose={() => {}}
        onSaved={onSaved}
      />,
    )

    const input = screen.getByPlaceholderText('studio.customModels.urlPlaceholder')
    fireEvent.change(input, { target: { value: 'https://civitai.com/models/123' } })
    fireEvent.click(screen.getByText('studio.customModels.inspect'))

    expect(await screen.findByDisplayValue('My Custom Illustrious')).toBeInTheDocument()
    fireEvent.click(screen.getByText('studio.customModels.save'))

    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledTimes(1)
    })
    expect(fetchSpy).toHaveBeenCalled()
  })
})
