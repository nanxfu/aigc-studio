import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithQuery } from '../../test/render-with-query.tsx'
import { fallbackTranslate } from '../i18n.js'
import { InpaintPanel } from '../studio/rail/InpaintPanel.tsx'
import { MaskEditor } from '../studio/stage/MaskEditor.jsx'
import { ToolSubmitBar } from '../studio/stage/ToolSubmitBar.tsx'
import { getStudioDomNode } from '../studio/studioDomRefs.js'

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
    resetStrength: vi.fn(),
    onCountChange: vi.fn(),
    onSeedChange: vi.fn(),
    onStepsChange: vi.fn(),
    onCfgChange: vi.fn(),
    onNegativePromptChange: vi.fn(),
    onResetNegativePrompt: vi.fn(),
    onToolLoraChange: vi.fn(),
    onSubmit: vi.fn(),
    onExit: vi.fn(),
    onStash: vi.fn(),
    onClearToolLora: vi.fn(),
    canSubmit: true,
    submitting: false,
    blockedKey: '',
    loraConflict: false,
    strengthMax: 1,
    target: { prompt: 'original portrait' },
    mask: { coverage: 0.2 },
  }
}

function InpaintControls(input: ReturnType<typeof props>) {
  return (
    <InpaintPanel
      t={t}
      imageTool={{
        ...input,
        toolPresets: input.presets,
        submitBlockedKey: input.blockedKey,
        selectPreset: input.onPresetChange,
        setPrompt: input.onPromptChange,
        setStrength: input.onStrengthChange,
        resetStrength: input.resetStrength,
        setCount: input.onCountChange,
        setSeed: input.onSeedChange,
        setSteps: input.onStepsChange,
        setCfg: input.onCfgChange,
        setNegativePrompt: input.onNegativePromptChange,
        resetNegativePrompt: input.onResetNegativePrompt,
        setToolLora: input.onToolLoraChange,
        clearToolLora: input.onClearToolLora,
        submit: input.onSubmit,
        closeTool: input.onStash,
        discardTool: input.onExit,
      }}
    />
  )
}

describe('image tool advanced controls', () => {
  beforeEach(() => {
    api.cards.mockReset()
    api.cards.mockResolvedValue({ ok: true, cards: [] })
  })

  it('starts collapsed and exposes a quiet changed-parameter count without fetching hidden controls', async () => {
    const user = userEvent.setup()
    renderWithQuery(<InpaintControls {...props()} count={3} seed="42" />)
    const toggle = screen.getByRole('button', { name: /Advanced/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText(/1 customized/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Generate 3 images' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Seed' })).not.toBeInTheDocument()
    expect(api.cards).not.toHaveBeenCalled()
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('textbox', { name: 'Seed' })).toHaveValue('42')
    await user.click(toggle)
    expect(screen.queryByRole('textbox', { name: 'Seed' })).not.toBeInTheDocument()
  })

  it('renders advanced settings inline and keeps them open while selecting count', async () => {
    const user = userEvent.setup()
    renderWithQuery(<InpaintControls {...props()} />)
    const toggle = screen.getByRole('button', { name: /Advanced/ })
    await user.click(toggle)
    expect(screen.getByRole('group', { name: 'Advanced' })).toHaveClass('ofs-param-stack')
    await user.click(screen.getByRole('button', { name: 'Generate 3 images' }))
    expect(screen.getByRole('textbox', { name: 'Seed' })).toBeInTheDocument()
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
    renderWithQuery(<InpaintControls {...handlers} negativePromptEdited />)
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    await user.click(screen.getByRole('button', { name: 'Generate 4 images' }))
    expect(handlers.onCountChange).toHaveBeenCalledWith(4)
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
    await user.click(screen.getByRole('button', { name: 'Negative prompt' }))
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
      <InpaintControls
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
      <InpaintControls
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
    expect(handlers.onResetNegativePrompt).not.toHaveBeenCalled()
    expect(handlers.onToolLoraChange).toHaveBeenCalledWith(null)
    await user.click(screen.getByRole('button', { name: 'Negative prompt' }))
    await user.click(screen.getByRole('button', { name: 'Use model default' }))
    expect(handlers.onResetNegativePrompt).toHaveBeenCalledOnce()
  })

  it('hides unsupported sampling and negative controls for distilled models and keeps inpaint advanced controls', async () => {
    const user = userEvent.setup()
    renderWithQuery(
      <InpaintControls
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
    const { client } = renderWithQuery(<InpaintControls {...props()} />)
    // 共享测试外壳默认 gcTime=0；这里按真实应用保留已经读取的卡片缓存。
    client.setDefaultOptions({ queries: { retry: false, gcTime: 60_000 } })
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    await waitFor(() => expect(api.cards).toHaveBeenCalledOnce())
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    await user.click(screen.getByRole('button', { name: /Advanced/ }))
    expect(api.cards).toHaveBeenCalledOnce()
  })

  it('shows cross-model LoRA conflicts with a clear action even while advanced controls are collapsed', () => {
    const handlers = props()
    renderWithQuery(<InpaintControls {...handlers} loraConflict canSubmit={false} />)
    expect(screen.getByRole('status')).toHaveTextContent(
      t('studio.style.crossModelInline').split('{model}')[0],
    )
    expect(screen.getByRole('button', { name: 'Redraw' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: t('studio.style.removeForEdit') }))
    expect(handlers.onClearToolLora).toHaveBeenCalledOnce()
  })

  it('returns to creation while retaining the editable draft', () => {
    const handlers = props()
    renderWithQuery(<InpaintControls {...handlers} />)
    fireEvent.click(screen.getByRole('button', { name: 'Back to creation' }))
    expect(handlers.onStash).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument()
    expect(handlers.onExit).not.toHaveBeenCalled()
  })

  it('uses the original prompt on demand and submits with Ctrl/Cmd+Enter without intercepting IME', () => {
    const handlers = props()
    renderWithQuery(<InpaintControls {...handlers} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use original prompt' }))
    expect(handlers.onPromptChange).toHaveBeenCalledWith('original portrait')
    const textbox = screen.getByRole('textbox', { name: 'Redraw content' })
    fireEvent.keyDown(textbox, { key: 'Enter' })
    fireEvent.keyDown(textbox, { key: 'Enter', ctrlKey: true, isComposing: true })
    expect(handlers.onSubmit).not.toHaveBeenCalled()
    fireEvent.keyDown(textbox, { key: 'Enter', ctrlKey: true })
    fireEvent.keyDown(textbox, { key: 'Enter', metaKey: true })
    expect(handlers.onSubmit).toHaveBeenCalledTimes(2)
    expect(getStudioDomNode('toolSubmit')).toBe(screen.getByRole('button', { name: 'Redraw' }))
  })

  it('shows the empty-mask reason and ignores submit shortcuts while blocked', () => {
    const handlers = props()
    renderWithQuery(
      <InpaintControls {...handlers} canSubmit={false} blockedKey="studio.imageTool.maskEmpty" />,
    )
    expect(screen.getByRole('button', { name: 'Redraw' })).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent(t('studio.imageTool.maskEmpty'))
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Redraw content' }), {
      key: 'Enter',
      ctrlKey: true,
    })
    expect(handlers.onSubmit).not.toHaveBeenCalled()
  })

  it.each([
    [0.45, 'subtle'],
    [0.46, 'structure'],
    [0.75, 'structure'],
    [0.76, 'replace'],
    [0.9, 'replace'],
    [0.91, 'redraw'],
  ])('describes strength %s as %s', (strength, tier) => {
    renderWithQuery(<InpaintControls {...props()} strength={Number(strength)} />)
    expect(screen.getByText(t(`studio.imageTool.strength.${tier}`))).toBeInTheDocument()
  })

  it('restores the recommended strength from its local fieldset action', () => {
    const handlers = props()
    renderWithQuery(<InpaintControls {...handlers} strengthAuto={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use recommendation' }))
    expect(handlers.resetStrength).toHaveBeenCalledOnce()
  })

  it('keeps outpaint submission at the stage without inpaint advanced controls', () => {
    renderWithQuery(
      <ToolSubmitBar {...props()} metaLabel="New area {percent}%" metaPercent={0.3} />,
    )
    expect(screen.queryByRole('button', { name: /Advanced/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Images' })).not.toBeInTheDocument()
    expect(screen.getByText('New area 30%')).toBeInTheDocument()
  })
})

describe('mask canvas interaction', () => {
  // Snapshots keep a small representative pixel buffer. Drawing, clearing and
  // putImageData change that buffer, so undo/redo assertions inspect real content.
  const contexts = new WeakMap<
    HTMLCanvasElement,
    {
      pixels: Uint8ClampedArray
      getImageData: ReturnType<typeof vi.fn>
      putImageData: ReturnType<typeof vi.fn>
    }
  >()
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      let context = contexts.get(this)
      if (!context) {
        const state = {
          pixels: new Uint8ClampedArray(4096),
          getImageData: vi.fn(),
          putImageData: vi.fn(),
        }
        state.getImageData.mockImplementation(() => ({ data: state.pixels.slice() }))
        state.putImageData.mockImplementation((snapshot: { data: Uint8ClampedArray }) => {
          state.pixels = snapshot.data.slice()
        })
        const ctx = {
          ...state,
          get pixels() {
            return state.pixels
          },
          set pixels(value: Uint8ClampedArray) {
            state.pixels = value
          },
          save: vi.fn(),
          restore: vi.fn(),
          beginPath: vi.fn(),
          arc: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          fill: () => {
            state.pixels.fill(255)
          },
          stroke: () => {
            state.pixels.fill(255)
          },
          clearRect: () => {
            state.pixels.fill(0)
          },
          fillRect: vi.fn(),
          drawImage: vi.fn(),
        }
        context = ctx
        contexts.set(this, context)
      }
      return context as unknown as CanvasRenderingContext2D
    } as typeof HTMLCanvasElement.prototype.getContext)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
      `data:image/png;base64,${btoa('mask')}`,
    )
  })
  afterEach(() => vi.restoreAllMocks())

  function canvasProps() {
    return {
      t,
      tool: { id: 'inpaint', form: 'canvas' },
      target: { path: 'image.png', width: 1024, height: 1024 },
      onStash: vi.fn(),
      onExit: vi.fn(),
      onMaskApply: vi.fn(),
      onMaskClear: vi.fn(),
    }
  }

  it('stashes once when Escape is pressed on the focused canvas, preserving the mask', () => {
    const handlers = canvasProps()
    renderWithQuery(<MaskEditor {...handlers} mask={{ data: btoa('mask'), coverage: 0.2 }} />)
    const canvas = screen.getByRole('application')
    canvas.focus()
    fireEvent.keyDown(canvas, { key: 'Escape' })
    expect(handlers.onStash).toHaveBeenCalledOnce()
    expect(handlers.onExit).not.toHaveBeenCalled()
    expect(handlers.onMaskClear).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Stash mask' })).not.toBeInTheDocument()
  })

  it('dismisses canvas disclosures before stashing and returns focus to their trigger', () => {
    const handlers = canvasProps()
    const { container } = renderWithQuery(<MaskEditor {...handlers} />)
    const disclosure = container.querySelector('.ofs-mask-more') as HTMLDetailsElement
    const trigger = disclosure.querySelector('summary') as HTMLElement
    disclosure.open = true
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(disclosure.open).toBe(false)
    expect(trigger).toHaveFocus()
    expect(handlers.onStash).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('application'), { key: 'Escape' })
    expect(handlers.onStash).toHaveBeenCalledOnce()
  })

  it('keeps native Space activation for tool controls and closes disclosures on outside input', () => {
    const { container } = renderWithQuery(<MaskEditor {...canvasProps()} />)
    const trigger = container.querySelector('.ofs-mask-more summary') as HTMLElement
    const disclosure = trigger.parentElement as HTMLDetailsElement
    const allowed = fireEvent.keyDown(trigger, { key: ' ', code: 'Space' })
    expect(allowed).toBe(true)
    expect(container.querySelector('.ofs-mask-stage')).not.toHaveClass('is-panning')
    disclosure.open = true
    fireEvent.pointerDown(screen.getByRole('application'))
    expect(disclosure.open).toBe(false)
  })

  it('restores snapshots with undo and both redo shortcuts, and clears redo after a new edit', () => {
    const handlers = canvasProps()
    renderWithQuery(<MaskEditor {...handlers} />)
    const canvas = screen.getByRole('application') as HTMLCanvasElement
    const context = contexts.get(canvas)
    fireEvent.keyDown(canvas, { key: 'Enter' })
    expect(handlers.onMaskApply).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(context?.pixels.every((value) => value === 0)).toBe(true)
    expect(handlers.onMaskClear).toHaveBeenCalled()
    fireEvent.keyDown(canvas, { key: 'z', metaKey: true, shiftKey: true })
    expect(context?.pixels.every((value) => value === 255)).toBe(true)
    fireEvent.keyDown(canvas, { key: 'z', ctrlKey: true })
    fireEvent.keyDown(canvas, { key: 'y', ctrlKey: true })
    expect(context?.pixels.every((value) => value === 255)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Clear mask' }))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    expect(context?.pixels.every((value) => value === 0)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    fireEvent.keyDown(canvas, { key: 'Enter' })
    expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled()
  })

  it('exposes explicit brush modes, hide toggle and zoom controls without changing the saved mask', () => {
    const handlers = canvasProps()
    const { container } = renderWithQuery(<MaskEditor {...handlers} />)
    fireEvent.click(screen.getByRole('button', { name: 'Eraser' }))
    expect(container.querySelector('.ofs-mask-cursor')).toHaveClass('is-eraser')
    fireEvent.keyDown(document, { key: 'e' })
    expect(screen.getByRole('button', { name: 'Eraser' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Brush' }))
    expect(container.querySelector('.ofs-mask-cursor')).not.toHaveClass('is-eraser')
    fireEvent.click(screen.getByRole('button', { name: 'Hide mask' }))
    expect(screen.getByRole('application')).toHaveClass('is-hidden')
    fireEvent.keyDown(document, { key: 'h' })
    expect(screen.getByRole('application')).not.toHaveClass('is-hidden')
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByRole('button', { name: '115%' })).toBeInTheDocument()
    expect(handlers.onMaskApply).not.toHaveBeenCalled()
    expect(handlers.onMaskClear).not.toHaveBeenCalled()
  })

  it('offers the previous submitted mask only on an empty canvas and warns about large coverage', () => {
    const handlers = canvasProps()
    const lastSubmittedMask = { data: btoa('previous mask'), coverage: 0.3 }
    const { rerender } = renderWithQuery(
      <MaskEditor {...handlers} lastSubmittedMask={lastSubmittedMask} />,
    )
    expect(screen.getByRole('button', { name: 'Restore last mask' })).toBeInTheDocument()
    rerender(
      <MaskEditor {...handlers} lastSubmittedMask={lastSubmittedMask} mask={lastSubmittedMask} coverage={0.7} />,
    )
    expect(screen.queryByRole('button', { name: 'Restore last mask' })).not.toBeInTheDocument()
    expect(screen.getByText(t('studio.mask.largeCoverage'))).toBeInTheDocument()
  })

  it('resets undo and redo when switching works, and keeps letter shortcuts out of text inputs', () => {
    const handlers = canvasProps()
    const { rerender } = renderWithQuery(
      <><textarea aria-label="prompt" /><MaskEditor {...handlers} /></>,
    )
    const canvas = screen.getByRole('application')
    fireEvent.keyDown(canvas, { key: 'Enter' })
    fireEvent.keyDown(canvas, { key: 'z', ctrlKey: true })
    expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'prompt' }), { key: 'y', ctrlKey: true })
    expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled()
    rerender(<MaskEditor {...handlers} target={{ ...handlers.target, path: 'other.png' }} />)
    expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })
})
