import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithQuery } from '../../test/render-with-query.tsx'
import { fallbackTranslate } from '../i18n.js'
import { ToolSubmitBar } from '../studio/stage/ToolSubmitBar.jsx'

const api = vi.hoisted(() => ({ cards: vi.fn() }))
vi.mock('../api/localModels.ts', () => ({ fetchLocalLoraCards: api.cards }))

const t = fallbackTranslate('en')
const preset = {
  id: 'test-sdxl',
  label: 'SDXL',
  pipeline: { loader: 'sdxl' },
  steps: 25,
  cfg: 5,
  stepRange: { min: 18, max: 40 },
  cfgRange: { min: 3, max: 9 },
}

function props() {
  return {
    t,
    tool: { id: 'inpaint', labelKey: 'studio.imageTool.inpaint' },
    presets: [preset],
    presetId: preset.id,
    effectivePreset: preset,
    provider: 'kaggle',
    prompt: '',
    strength: 0.6,
    count: 1,
    seed: '',
    steps: 25,
    cfg: 5,
    negativePrompt: 'blurry',
    negativeActive: true,
    negativePromptEdited: false,
    styleLora: null,
    onPresetChange: vi.fn(),
    onPromptChange: vi.fn(),
    onStrengthChange: vi.fn(),
    onCountChange: vi.fn(),
    onSeedChange: vi.fn(),
    onStepsChange: vi.fn(),
    onCfgChange: vi.fn(),
    onNegativePromptChange: vi.fn(),
    onResetNegativePrompt: vi.fn(),
    onToolLoraChange: vi.fn(),
    onSubmit: vi.fn(),
    onExit: vi.fn(),
    canSubmit: true,
  }
}

describe('image tool advanced controls', () => {
  beforeEach(() => {
    api.cards.mockReset()
    api.cards.mockResolvedValue({ ok: true, cards: [] })
  })

  it('starts collapsed and exposes a quiet changed-parameter count without fetching hidden controls', async () => {
    const user = userEvent.setup()
    renderWithQuery(<ToolSubmitBar {...props()} count={3} seed="42" />)
    const toggle = screen.getByRole('button', { name: /Advanced/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('button', { name: /1 customized/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Generate 3 images' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Seed' })).not.toBeInTheDocument()
    expect(api.cards).not.toHaveBeenCalled()
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('textbox', { name: 'Seed' })).toHaveValue('42')
    await user.click(toggle)
    expect(screen.queryByRole('textbox', { name: 'Seed' })).not.toBeInTheDocument()
  })

  it('keeps advanced settings anchored to the trigger and closes on Escape or outside click', async () => {
    const user = userEvent.setup()
    renderWithQuery(<ToolSubmitBar {...props()} />)
    const toggle = screen.getByRole('button', { name: /Advanced/ })
    await user.click(toggle)
    expect(screen.getByRole('group', { name: 'Advanced' })).toHaveClass('ofs-tool-advanced')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('textbox', { name: 'Seed' })).not.toBeInTheDocument()
    await user.click(toggle)
    await user.click(screen.getByRole('button', { name: 'Redraw' }))
    expect(screen.queryByRole('textbox', { name: 'Seed' })).not.toBeInTheDocument()
  })

  it('forwards count, seed, sampling, negative prompt and LoRA changes through the inpaint submit bar', async () => {
    const user = userEvent.setup()
    const handlers = props()
    const card = {
      name: 'Ink Style',
      family: 'sdxl',
      source: 'hf',
      repo: 'artist/ink',
      weight: 'ink.safetensors',
      scale: 0.7,
    }
    api.cards.mockResolvedValue({
      ok: true,
      cards: [card, { ...card, name: 'Wrong family', family: 'flux2' }],
    })
    renderWithQuery(<ToolSubmitBar {...handlers} negativePromptEdited />)
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    await user.click(screen.getByRole('button', { name: 'Generate 4 images' }))
    expect(handlers.onCountChange).toHaveBeenCalledWith(4)
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Seed' }), { target: { value: '123' } })
    expect(handlers.onSeedChange).toHaveBeenCalledWith('123')
    await user.click(screen.getByRole('button', { name: 'Draw and lock a seed' }))
    const rolled = Number(handlers.onSeedChange.mock.calls.at(-1)?.[0])
    expect(Number.isInteger(rolled)).toBe(true)
    expect(rolled).toBeGreaterThanOrEqual(0)
    fireEvent.change(screen.getByRole('slider', { name: 'Steps' }), { target: { value: '30' } })
    fireEvent.change(screen.getByRole('slider', { name: 'Guidance · CFG' }), {
      target: { value: '6' },
    })
    expect(handlers.onStepsChange).toHaveBeenCalledWith('30')
    expect(handlers.onCfgChange).toHaveBeenCalledWith('6')
    fireEvent.change(screen.getByRole('textbox', { name: 'Negative prompt' }), {
      target: { value: '' },
    })
    expect(handlers.onNegativePromptChange).toHaveBeenCalledWith('')
    await user.click(screen.getByRole('button', { name: 'Use model default' }))
    expect(handlers.onResetNegativePrompt).toHaveBeenCalledOnce()
    const option = await screen.findByRole('option', { name: 'Ink Style' })
    fireEvent.change(screen.getByRole('combobox', { name: 'Style LoRA' }), {
      target: { value: option.getAttribute('value') },
    })
    expect(handlers.onToolLoraChange).toHaveBeenCalledWith(
      expect.objectContaining({ repo: 'artist/ink', scale: 0.7 }),
    )
    expect(screen.queryByRole('option', { name: 'Wrong family' })).not.toBeInTheDocument()
  })

  it('restores random seed and clears the currently mounted LoRA', async () => {
    const user = userEvent.setup()
    const handlers = props()
    renderWithQuery(
      <ToolSubmitBar
        {...handlers}
        seed="42"
        styleLora={{ id: 'custom', repo: 'artist/ink', weight: 'ink.safetensors' }}
      />,
    )
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    await user.click(screen.getByRole('button', { name: 'Back to random' }))
    expect(handlers.onSeedChange).toHaveBeenCalledWith('')
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(handlers.onToolLoraChange).toHaveBeenCalledWith(null)
  })

  it('restores all advanced values to the active model recommendations', async () => {
    const user = userEvent.setup()
    const handlers = props()
    renderWithQuery(
      <ToolSubmitBar
        {...handlers}
        count={3}
        seed="42"
        steps={30}
        cfg={6}
        negativePromptEdited
        styleLora={{ id: 'custom', repo: 'artist/ink', weight: 'ink.safetensors' }}
      />,
    )
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    await user.click(screen.getByRole('button', { name: 'Restore model defaults' }))
    expect(handlers.onCountChange).not.toHaveBeenCalled()
    expect(handlers.onSeedChange).toHaveBeenCalledWith('')
    expect(handlers.onStepsChange).toHaveBeenCalledWith('25')
    expect(handlers.onCfgChange).toHaveBeenCalledWith('5')
    expect(handlers.onResetNegativePrompt).toHaveBeenCalledOnce()
    expect(handlers.onToolLoraChange).toHaveBeenCalledWith(null)
  })

  it('hides unsupported sampling and negative controls for distilled models and keeps inpaint advanced controls', async () => {
    const user = userEvent.setup()
    renderWithQuery(
      <ToolSubmitBar
        {...props()}
        tool={{ id: 'inpaint', labelKey: 'studio.imageTool.inpaint' }}
        effectivePreset={{ ...preset, stepRange: null, cfgRange: null }}
        negativeActive={false}
      />,
    )
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    expect(screen.queryByRole('slider', { name: 'Steps' })).not.toBeInTheDocument()
    expect(screen.queryByRole('slider', { name: 'Guidance · CFG' })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Negative prompt' })).not.toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Images' })).toBeInTheDocument()
  })

  it('reuses the existing LoRA query cache on reopen', async () => {
    const user = userEvent.setup()
    const { client } = renderWithQuery(<ToolSubmitBar {...props()} />)
    // 共享测试外壳默认 gcTime=0；这里按真实应用保留已经读取的卡片缓存。
    client.setDefaultOptions({ queries: { retry: false, gcTime: 60_000 } })
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    await waitFor(() => expect(api.cards).toHaveBeenCalledOnce())
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    expect(api.cards).toHaveBeenCalledOnce()
  })
})
