import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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

function CustomLoraHarness({ onPatch }: { onPatch: (patch: Record<string, unknown>) => void }) {
  const [styleLora, setStyleLora] = useState({
    id: 'custom',
    source: 'hf',
    family: 'flux2',
    compatibleModes: ['fast', 'quality'],
  })
  const patchForm = (patch: Record<string, unknown>) => {
    onPatch(patch)
    if (patch.styleLora && typeof patch.styleLora === 'object') {
      setStyleLora(patch.styleLora as typeof styleLora)
    }
  }
  return (
    <StyleSection
      t={fallbackTranslate('en')}
      activePreset={activePreset}
      provider="local-gpu"
      styleLora={styleLora as any}
      patchForm={patchForm}
    />
  )
}

function renderCustomLora() {
  const patchForm = vi.fn()
  render(<CustomLoraHarness onPatch={patchForm} />)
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
    await user.selectOptions(screen.getByRole('combobox', { name: 'LoRA source' }), 'url')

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
    await user.selectOptions(screen.getByRole('combobox', { name: 'LoRA source' }), 'url')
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
})
