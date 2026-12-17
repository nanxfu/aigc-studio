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

  it('shows inline download errors, confirms managed deletion, and folds in cloud-api mode', async () => {
    const deleteCalls = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/custom-models/delete')) {
        deleteCalls.push(JSON.parse(String(init?.body || '{}')))
        return new Response(JSON.stringify({ ok: true, removed: true, models: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/api/custom-models')) {
        return new Response(
          JSON.stringify({
            ok: true,
            models: [
              {
                id: 'managed-err',
                presetId: 'custom:managed-err',
                name: 'Broken Download Model',
                archetype: 'sdxl',
                storageMode: 'managed',
                ready: false,
                missingFile: false,
                sizeBytes: 6_500_000_000,
                download: { phase: 'error', downloadedBytes: 0, totalBytes: 6_500_000_000, error: 'HTTP 403 denied' },
              },
              {
                id: 'wan-cloud',
                presetId: 'custom:wan-cloud',
                name: 'Cloud Wan Custom',
                archetype: 'wan22',
                storageMode: 'managed',
                ready: false,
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
      { id: 'realvisxl-lightning', label: 'RealVisXL V5', short: 'RealVisXL', family: 'SDXL', providers: ['local-gpu'] },
      {
        id: 'custom:managed-err',
        customCardId: 'managed-err',
        isCustom: true,
        label: 'Broken Download Model',
        short: 'Broken Download Model',
        family: 'SDXL',
        providers: ['local-gpu', 'vast'],
        customMeta: { storageMode: 'managed', sizeBytes: 6_500_000_000 },
      },
      {
        id: 'custom:wan-cloud',
        customCardId: 'wan-cloud',
        isCustom: true,
        label: 'Cloud Wan Custom',
        short: 'Cloud Wan Custom',
        family: 'Wan',
        mediaType: 'video',
        providers: ['vast', 'salad'],
        customMeta: { storageMode: 'managed' },
      },
    ]

    const { unmount } = renderWithQuery(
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

    expect(await screen.findByText('HTTP 403 denied')).toBeInTheDocument()
    expect(screen.getByText('studio.customModels.retryDownload')).toBeInTheDocument()
    expect(screen.getByText('studio.customModels.badgeCloudOnly')).toBeInTheDocument()

    // 删除按钮必须先展开确认条，不会立即触发 delete 请求
    const trashButtons = screen.getAllByTitle('studio.customModels.delete')
    fireEvent.click(trashButtons[0])
    expect(deleteCalls).toHaveLength(0)
    expect(screen.getByText('studio.customModels.removeCardOnly')).toBeInTheDocument()
    fireEvent.click(screen.getByText('studio.customModels.removeCardOnly'))
    await waitFor(() => expect(deleteCalls).toEqual([{ id: 'managed-err', deleteFiles: false }]))
    unmount()

    renderWithQuery(
      <ModelCardPicker
        t={t}
        isEn={false}
        presets={presets}
        value="realvisxl-lightning"
        defaultPreset="realvisxl-lightning"
        provider="cloud-api"
        open={true}
        onOpenChange={() => {}}
        onChange={() => {}}
      />,
    )
    expect(await screen.findByText('studio.customModels.cloudApiFoldTitle')).toBeInTheDocument()
  })

  it('inspects a URL, switches HF candidates, and saves a custom model in CustomModelModal', async () => {
    const hfOrigin = 'https://' + 'huggingface.co'
    let savedPayload = null
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/custom-models/inspect')) {
        return new Response(
          JSON.stringify({
            ok: true,
            inspected: {
              id: 'hf-org-q4',
              name: 'model-q4',
              archetype: 'sdxl',
              subtype: 'Illustrious',
              sourceType: 'huggingface',
              storageMode: 'managed',
              format: 'gguf',
              fileName: 'model-q4.gguf',
              downloadUrl: `${hfOrigin}/org/repo/resolve/main/model-q4.gguf`,
              sizeBytes: 3_000_000_000,
              triggers: ['anime'],
              candidates: [
                {
                  path: 'model-q4.gguf',
                  format: 'gguf',
                  sizeBytes: 3_000_000_000,
                  sha256: '1'.repeat(64),
                  url: `${hfOrigin}/org/repo/resolve/main/model-q4.gguf`,
                },
                {
                  path: 'model-q8.gguf',
                  format: 'gguf',
                  sizeBytes: 6_000_000_000,
                  sha256: '2'.repeat(64),
                  url: `${hfOrigin}/org/repo/resolve/main/model-q8.gguf`,
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/custom-models')) {
        savedPayload = JSON.parse(String(init?.body || '{}'))
        return new Response(
          JSON.stringify({
            ok: true,
            model: { id: 'hf-model-q8', presetId: 'custom:hf-model-q8', name: 'model-q8' },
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
        requiredFamily="sdxl"
        onClose={() => {}}
        onSaved={onSaved}
      />,
    )

    expect(screen.getByText('studio.customModels.requiredFamilyHint')).toBeInTheDocument()
    const input = screen.getByPlaceholderText('studio.customModels.urlPlaceholder')
    fireEvent.change(input, { target: { value: `${hfOrigin}/org/repo` } })
    fireEvent.click(screen.getByText('studio.customModels.inspect'))

    expect(await screen.findByDisplayValue('model-q4')).toBeInTheDocument()
    const select = screen.getByLabelText('studio.customModels.candidatesLabel')
    fireEvent.change(select, { target: { value: `${hfOrigin}/org/repo/resolve/main/model-q8.gguf` } })
    expect(await screen.findByDisplayValue('model-q8')).toBeInTheDocument()

    fireEvent.click(screen.getByText('studio.customModels.save'))
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(savedPayload?.card?.fileName).toBe('model-q8.gguf')
    expect(savedPayload?.card?.sha256).toBe('2'.repeat(64))
  })

  it('switches import tabs with arrow keys and exposes one selected tab stop', () => {
    renderWithQuery(
      <CustomModelModal
        open={true}
        t={t}
        onClose={() => {}}
      />,
    )

    const urlTab = screen.getByRole('tab', { name: 'studio.customModels.tabUrl' })
    const localTab = screen.getByRole('tab', { name: 'studio.customModels.tabLocal' })

    expect(urlTab).toHaveAttribute('tabindex', '0')
    expect(localTab).toHaveAttribute('tabindex', '-1')
    fireEvent.keyDown(urlTab, { key: 'ArrowRight' })
    expect(localTab).toHaveAttribute('aria-selected', 'true')
    expect(localTab).toHaveAttribute('tabindex', '0')
    expect(urlTab).toHaveAttribute('tabindex', '-1')
    expect(localTab).toHaveFocus()
  })
})
