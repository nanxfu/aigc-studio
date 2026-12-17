import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithQuery } from '../../test/render-with-query.tsx'
import { fallbackTranslate } from '../i18n.js'
import { StyleSection } from '../studio/rail/StyleSection.jsx'

const api = vi.hoisted(() => ({
  fetchLoraRecipes: vi.fn(),
  fetchLocalLoraCards: vi.fn(),
  inspectLoraUrl: vi.fn(),
}))

vi.mock('../api/localModels.js', () => ({
  deleteLocalLoraCard: vi.fn(),
  deleteLoraRecipe: vi.fn(),
  fetchLocalLoraCards: api.fetchLocalLoraCards,
  fetchLoraRecipes: api.fetchLoraRecipes,
  importLocalLora: vi.fn(),
  importLocalLoraFromUrl: vi.fn(),
  inspectLoraUrl: api.inspectLoraUrl,
  saveLoraRecipe: vi.fn(),
}))

vi.mock('../runtime.js', () => ({ desktop: () => ({}) }))

const activePreset = {
  id: 'flux2-klein-4b',
  mediaType: 'image',
  pipeline: { loader: 'flux2' },
}

function CustomLoraHarness({
  initialLora,
  onPatch,
  onOpenSettings,
}: {
  initialLora?: Record<string, unknown> | null
  onPatch: (patch: Record<string, unknown>) => void
  onOpenSettings?: (...args: unknown[]) => void
}) {
  const [styleLora, setStyleLora] = useState<Record<string, unknown> | null>(
    initialLora === undefined
      ? {
          id: 'custom',
          source: 'hf',
          family: 'flux2',
          compatibleModes: ['fast', 'quality'],
        }
      : initialLora,
  )
  const patchForm = (patch: Record<string, unknown>) => {
    onPatch(patch)
    if ('styleLora' in patch) {
      setStyleLora((patch.styleLora as Record<string, unknown> | null) ?? null)
    }
  }
  return (
    <StyleSection
      t={fallbackTranslate('en')}
      activePreset={activePreset}
      provider="local-gpu"
      styleLora={styleLora as any}
      patchForm={patchForm}
      onOpenSettings={onOpenSettings}
    />
  )
}

function renderCustomLora(
  initialLora?: Record<string, unknown> | null,
  onOpenSettings?: (...args: unknown[]) => void,
) {
  const patchForm = vi.fn()
  renderWithQuery(
    <CustomLoraHarness
      initialLora={initialLora}
      onPatch={patchForm}
      onOpenSettings={onOpenSettings}
    />,
  )
  return patchForm
}

async function openPicker(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Choose LoRA' }))
}

describe('custom LoRA editor', () => {
  beforeEach(() => {
    api.fetchLoraRecipes.mockResolvedValue({ ok: true, recipes: [] })
    api.fetchLocalLoraCards.mockResolvedValue({ ok: true, cards: [] })
    api.inspectLoraUrl.mockReset()
  })

  it('distinguishes Hugging Face fields from remote URL inspection', async () => {
    const user = userEvent.setup()
    renderCustomLora()
    await openPicker(user)

    expect(screen.getByRole('textbox', { name: 'HF LoRA repo (owner/repo)' })).toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: /Remote URL/i }))

    expect(
      screen.getByRole('textbox', { name: 'Paste Civitai / HuggingFace / ModelScope URL' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Read card' })).toBeDisabled()
    expect(
      screen.queryByRole('textbox', { name: 'HF LoRA repo (owner/repo)' }),
    ).not.toBeInTheDocument()
  })

  it('discards a slow URL inspection after the user edits the URL', async () => {
    const user = userEvent.setup()
    const patchForm = renderCustomLora()
    await openPicker(user)
    await user.click(screen.getByRole('radio', { name: /Remote URL/i }))
    patchForm.mockClear()

    const urlInput = screen.getByRole('textbox', {
      name: 'Paste Civitai / HuggingFace / ModelScope URL',
    })
    await user.type(urlInput, 'https://civitai.com/models/123')
    let resolveInspection!: (result: unknown) => void
    api.inspectLoraUrl.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInspection = resolve
        }),
    )
    await user.click(screen.getByRole('button', { name: 'Read card' }))

    fireEvent.change(urlInput, { target: { value: 'https://civitai.com/models/456' } })
    resolveInspection({
      ok: true,
      cards: [],
      inspected: {
        repo: 'alice/old-style',
        weight: 'old.safetensors',
        downloadUrl: 'https://civitai.com/api/download/models/123',
      },
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Read card' })).toBeEnabled())
    expect(patchForm).not.toHaveBeenCalledWith(
      expect.objectContaining({ styleLora: expect.anything() }),
    )
  })

  it('removes a legacy Civitai card from the library when recheck reveals it is a checkpoint', async () => {
    const user = userEvent.setup()
    const legacyCard = {
      cardId: 'remote:legacy',
      provider: 'civitai',
      source: 'url',
      url: 'https://civitai.com/models/964011/homosimile-xl-pony-illustrious-noobai',
      downloadUrl: 'https://civitai.com/api/download/models/3016374',
      name: 'HomoSimile XL',
      family: 'sdxl',
      ready: true,
      card: { ok: true },
    }
    api.fetchLocalLoraCards.mockResolvedValue({ ok: true, cards: [legacyCard] })
    const patchForm = renderCustomLora()
    const completion = deferredInspection()
    api.inspectLoraUrl.mockReturnValue(completion.promise)
    await openPicker(user)
    await waitFor(() => expect(api.fetchLocalLoraCards).toHaveBeenCalled())
    await user.click(screen.getByRole('tab', { name: /My Cards/i }))
    const card = await screen.findByRole('button', { name: /HomoSimile XL/i })
    await user.click(card)
    expect(api.inspectLoraUrl).toHaveBeenCalledTimes(1)
    completion.resolve({
      ok: false,
      reason: 'checkpoint',
      message: 'This is a base checkpoint, not a LoRA.',
    })
    await screen.findByText('This is a base checkpoint, not a LoRA.')
    expect(screen.queryByRole('button', { name: /HomoSimile XL/i })).not.toBeInTheDocument()
    expect(patchForm).not.toHaveBeenCalledWith(
      expect.objectContaining({ styleLora: expect.anything() }),
    )
  })

  it('toggles multiple training triggers interactively without clobbering existing ones', async () => {
    const user = userEvent.setup()
    renderCustomLora({
      id: 'custom',
      source: 'url',
      name: 'Cyber Ink',
      family: 'flux2',
      scale: 0.75,
      trigger: 'cyber_ink',
      weightRange: { min: 0.6, max: 0.9 },
      card: {
        ok: true,
        family: 'flux2',
        dim: 32,
        alpha: 16,
        triggers: ['cyber_ink', 'neon_rim', 'halftone'],
        requiredTriggers: ['cyber_ink'],
        weightRange: { min: 0.6, max: 0.9 },
        summary: 'Graphic ink linework with crisp halftone shading.',
      },
    })
    await openPicker(user)

    const triggerInput = screen.getByRole('textbox', { name: 'Optional trigger word' })
    expect(triggerInput).toHaveValue('cyber_ink')

    await user.click(screen.getByRole('button', { name: 'neon_rim' }))
    expect(triggerInput).toHaveValue('cyber_ink, neon_rim')

    await user.click(screen.getByRole('button', { name: 'cyber_ink' }))
    expect(triggerInput).toHaveValue('neon_rim')
  })

  it('renders visual style gallery cards with sample imagery and category filtering', async () => {
    const user = userEvent.setup()
    renderCustomLora(null)
    await user.click(screen.getByRole('button', { name: 'Style' }))
    await openPicker(user)

    expect(screen.getByRole('radio', { name: /Pixel Art/i })).toBeInTheDocument()
    const pixelImg = screen.getByAltText('Pixel Art') as HTMLImageElement
    expect(pixelImg.getAttribute('src')).toBe('/lora-samples/pixel-art.webp')

    await user.click(screen.getByRole('button', { name: 'Photorealism' }))
    expect(screen.getByRole('radio', { name: /Realism Detail/i })).toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: /Pixel Art/i })).not.toBeInTheDocument()
  })

  it('portals the picker modal to .ofs-root outside .ofs-panel so panel transforms cannot clip it', async () => {
    const user = userEvent.setup()
    const { container } = renderWithQuery(
      <div className="ofs-root">
        <aside className="ofs-panel">
          <CustomLoraHarness initialLora={null} onPatch={vi.fn()} />
        </aside>
      </div>,
    )
    await user.click(screen.getByRole('button', { name: 'Style' }))
    await openPicker(user)

    const dialog = screen.getByRole('dialog')
    const root = container.querySelector('.ofs-root')
    const panel = container.querySelector('.ofs-panel')
    expect(root?.contains(dialog)).toBe(true)
    expect(panel?.contains(dialog)).toBe(false)
  })

  it('shows Civitai API Key settings shortcut when URL inspection fails with auth_required', async () => {
    const user = userEvent.setup()
    const onOpenSettings = vi.fn()
    renderCustomLora(undefined, onOpenSettings)
    await openPicker(user)
    await user.click(screen.getByRole('radio', { name: /Remote URL/i }))

    const urlInput = screen.getByRole('textbox', {
      name: 'Paste Civitai / HuggingFace / ModelScope URL',
    })
    await user.type(urlInput, 'https://civitai.com/models/999')
    api.inspectLoraUrl.mockResolvedValue({
      ok: false,
      status: 401,
      code: 'auth_required',
      reason: 'auth_required',
      message: 'Civitai API Key required',
    })
    await user.click(screen.getByRole('button', { name: 'Read card' }))

    const jumpBtn = await screen.findByRole('button', {
      name: 'Open settings for Civitai API Key',
    })
    await user.click(jumpBtn)
    expect(onOpenSettings).toHaveBeenCalledWith(null, 'compute', { field: 'civitaiApiKey' })
  })

  it('prefers available and locally ready custom preset when switching to match incompatible LoRA family', async () => {
    const user = userEvent.setup()
    const selectPreset = vi.fn()
    const sdxlLightning = {
      id: 'sdxl-lightning',
      label: 'SDXL Lightning',
      mediaType: 'image',
      pipeline: { loader: 'sdxl' },
      providers: ['kaggle', 'colab'],
    }
    const customSdxl = {
      id: 'custom:local-pony',
      label: 'Local Pony Ref',
      isCustom: true,
      customMeta: { storageMode: 'reference', localPath: '/models/pony.safetensors' },
      mediaType: 'image',
      pipeline: { loader: 'sdxl' },
      providers: ['local-gpu'],
    }
    renderWithQuery(
      <StyleSection
        t={fallbackTranslate('en')}
        activePreset={activePreset}
        presets={[sdxlLightning, customSdxl]}
        selectPreset={selectPreset}
        provider="local-gpu"
        styleLora={{
          id: 'custom',
          source: 'hf',
          repo: 'owner/sdxl-lora',
          weight: 'style.safetensors',
          family: 'sdxl',
          compatibleModes: ['fast', 'quality'],
        } as any}
        patchForm={vi.fn()}
      />,
    )
    await openPicker(user)
    const switchBtn = await screen.findByRole('button', { name: /Local Pony Ref/i })
    await user.click(switchBtn)
    expect(selectPreset).toHaveBeenCalledWith(customSdxl)
  })
})

function deferredInspection() {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
