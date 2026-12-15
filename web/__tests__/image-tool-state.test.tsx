import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { queryWrapper } from '../../test/render-with-query.tsx'
import { useImageTool } from '../studio/hooks/useImageTool.js'

const api = vi.hoisted(() => ({ submit: vi.fn() }))
vi.mock('../api/core.ts', () => ({ submitGenerate: api.submit }))

const preset = {
  id: 'test-sdxl',
  pipeline: { loader: 'sdxl' },
  size: 1024,
  supportsImg2Img: true,
  supportsInpaint: true,
  supportsNegative: true,
  steps: 25,
  cfg: 5,
  stepRange: { min: 18, max: 40 },
  cfgRange: { min: 3, max: 9 },
  negativeHint: 'blurry',
}
const narrow = {
  ...preset,
  id: 'narrow',
  steps: 20,
  cfg: 4,
  stepRange: { min: 18, max: 25 },
  cfgRange: { min: 3, max: 5 },
  negativeHint: 'watermark',
}
const distilled = { ...preset, id: 'distilled', steps: 4, cfg: 0, stepRange: null, cfgRange: null }
const lora = {
  id: 'custom',
  family: 'sdxl',
  repo: 'artist/style',
  weight: 'style.safetensors',
  scale: 0.8,
}
const entry = (path = 'outputs/source.png', params: Record<string, unknown> = {}) => ({
  image: { path, width: 1024, height: 1024 },
  item: { presetId: preset.id, prompt: 'original portrait', params },
})

function setup(
  initialWorkDrafts?: Record<string, unknown>,
  presets = [preset, narrow, distilled],
) {
  const currentForm = {
    presetId: preset.id,
    prompt: 'left prompt',
    steps: 25,
    cfg: 5,
    seed: '999',
    count: 4,
  }
  const originalForm = structuredClone(currentForm)
  const ui = { showToast: vi.fn(), setError: vi.fn(), fail: vi.fn() }
  const hook = renderHook(
    () =>
      useImageTool({
        t: (key: string) => key,
        alive: async (promise: Promise<unknown>) => promise,
        ui,
        presets,
        currentPresetId: preset.id,
        currentForm,
        provider: 'kaggle',
        initialWorkDrafts,
      }),
    { wrapper: queryWrapper() },
  )
  return { ...hook, ui, currentForm, originalForm }
}

describe('image tool draft isolation', () => {
  beforeEach(() => api.submit.mockReset())

  it('inherits work negative prompt and LoRA in the inpaint editor, with clean defaults for count and seed', () => {
    const { result, currentForm, originalForm } = setup()
    act(() => {
      result.current.openTool(
        'inpaint',
        entry(undefined, { negativePrompt: 'bad hands', lora, steps: 30, cfg: 6 }),
      )
    })
    expect(result.current).toMatchObject({
      count: 1,
      seed: '',
      negativePrompt: 'bad hands',
      negativePromptEdited: true,
      styleLora: lora,
      steps: 30,
      cfg: 6,
    })
    expect(result.current.workDrafts).toEqual({})
    act(() => {
      result.current.applyMask({ data: btoa('mask'), coverage: 0.2 })
      result.current.setCount(3)
      result.current.setSeed('42')
      result.current.setSteps(35)
      result.current.setCfg(8)
    })
    expect(currentForm).toEqual(originalForm)
  })

  it('clamps sampling on model switches, preserves handwritten negatives and follows defaults after reset', () => {
    const { result } = setup()
    act(() => {
      result.current.openTool('inpaint', entry())
    })
    expect(result.current.negativePrompt).toBe('blurry')
    act(() => {
      result.current.setSteps(40)
      result.current.setCfg(9)
      result.current.setNegativePrompt('my words')
    })
    act(() => {
      result.current.selectPreset('narrow')
    })
    expect(result.current).toMatchObject({ steps: 25, cfg: 5, negativePrompt: 'my words' })
    act(() => {
      result.current.resetNegativePrompt()
    })
    expect(result.current.negativePrompt).toBe('watermark')
    act(() => {
      result.current.setNegativePrompt('')
      result.current.selectPreset(preset.id)
    })
    expect(result.current.negativePrompt).toBe('')
    act(() => {
      result.current.selectPreset('distilled')
    })
    expect(result.current).toMatchObject({ steps: 4, cfg: 0, negativeActive: false })
  })

  it('keeps top bar model and precision selections in the isolated image-tool draft', () => {
    const variantPreset = {
      ...preset,
      id: 'variant-model',
      precisionOptions: [
        { id: 'fast', mode: 'fast', steps: 6, cfg: 1 },
        {
          id: 'quality',
          mode: 'quality',
          steps: 30,
          cfg: 5.5,
          stepRange: { min: 20, max: 50 },
          cfgRange: { min: 4, max: 7 },
        },
      ],
    }
    const { result, currentForm, originalForm } = setup(undefined, [preset, narrow, distilled, variantPreset])
    act(() => {
      result.current.openTool('inpaint', entry())
    })
    act(() => {
      result.current.selectPreset(variantPreset, { variantId: 'quality' })
    })
    expect(result.current).toMatchObject({
      presetId: 'variant-model',
      variantId: 'quality',
      steps: 30,
      cfg: 5.5,
    })
    expect(currentForm).toEqual(originalForm)
  })

  it('returns redraw strength to the model recommendation and automatic mode', () => {
    const { result } = setup()
    act(() => {
      result.current.openTool('inpaint', entry())
      result.current.setStrength(0.45)
    })
    expect(result.current).toMatchObject({ strength: 0.45, strengthAuto: false })
    act(() => {
      result.current.resetStrength()
    })
    expect(result.current).toMatchObject({ strength: 0.8, strengthAuto: true })
  })

  it('persists parameter-only edits in the work LRU and restores them across work switches and sessions', () => {
    const first = setup()
    act(() => {
      first.result.current.openTool('inpaint', entry())
    })
    act(() => {
      first.result.current.setCount(4)
      first.result.current.setSeed('123')
      first.result.current.setNegativePrompt('custom')
      first.result.current.setSteps(32)
      first.result.current.setCfg(7)
      first.result.current.setToolLora(lora)
    })
    const saved = first.result.current.workDrafts
    expect(saved['outputs/source.png']).toMatchObject({
      changed: { params: true },
      count: 4,
      seed: '123',
      negativePromptEdited: true,
      styleLora: lora,
    })
    act(() => {
      first.result.current.openTool('inpaint', entry('outputs/other.png'))
    })
    act(() => {
      first.result.current.openTool('inpaint', entry())
    })
    expect(first.result.current).toMatchObject({
      count: 4,
      seed: '123',
      steps: 32,
      cfg: 7,
      negativePrompt: 'custom',
      styleLora: lora,
    })
    first.unmount()
    const second = setup(saved)
    act(() => {
      second.result.current.openTool('inpaint', entry())
    })
    expect(second.result.current).toMatchObject({
      count: 4,
      seed: '123',
      negativePromptEdited: true,
      styleLora: lora,
    })
  })

  it('submits all parameters through Query and retains them after failure until successful retry', async () => {
    const { result, ui } = setup()
    act(() => {
      result.current.openTool('inpaint', entry())
    })
    act(() => {
      result.current.applyMask({ data: btoa('mask'), coverage: 0.2 })
      result.current.setCount(3)
      result.current.setSeed('42')
      result.current.setNegativePrompt('bad hands')
      result.current.setSteps(30)
      result.current.setCfg(7)
      result.current.setToolLora(lora)
    })
    api.submit.mockResolvedValueOnce({ ok: false, status: 500, code: 'failed', message: 'failed' })
    await act(async () => {
      expect(await result.current.submit()).toBe(false)
    })
    expect(ui.fail).toHaveBeenCalled()
    expect(result.current).toMatchObject({
      editorOpen: false,
      count: 3,
      seed: '42',
      steps: 30,
      cfg: 7,
      negativePrompt: 'bad hands',
      styleLora: lora,
    })
    expect(api.submit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        count: 3,
        seed: 42,
        steps: 30,
        cfg: 7,
        negativePrompt: 'bad hands',
        lora: expect.objectContaining({ repo: 'artist/style' }),
      }),
    )
    act(() => {
      result.current.openTool('inpaint', entry())
    })
    api.submit.mockResolvedValueOnce({ ok: true, data: { id: 'job-1' } })
    await act(async () => {
      expect(await result.current.submit()).toBe(true)
    })
    expect(result.current.workDrafts).toEqual({})
    expect(result.current).toMatchObject({ count: 1, seed: '', styleLora: null })
  })

  it('keeps incompatible LoRA visible after switching model and blocks submission until cleared', () => {
    const { result } = setup()
    act(() => {
      result.current.openTool('inpaint', entry())
    })
    act(() => {
      result.current.applyMask({ data: btoa('mask'), coverage: 0.2 })
      result.current.setToolLora({ id: 'pixel-art' })
    })
    expect(result.current.loraConflict).toBe(true)
    expect(result.current.canSubmit).toBe(false)
    act(() => {
      result.current.clearToolLora()
    })
    expect(result.current.canSubmit).toBe(true)
  })

  it('blocks empty masks, stashes painted drafts and discards only on explicit request', async () => {
    const { result, ui } = setup()
    act(() => {
      result.current.openTool('inpaint', entry())
    })
    expect(result.current.canSubmit).toBe(false)
    expect(result.current.submitBlockedKey).toBe('studio.imageTool.maskEmpty')
    await act(async () => {
      expect(await result.current.submit()).toBe(false)
    })
    expect(api.submit).not.toHaveBeenCalled()
    expect(ui.showToast).toHaveBeenCalledWith('studio.imageTool.maskEmpty')
    act(() => {
      result.current.applyMask({ data: btoa('mask'), coverage: 0.2 })
    })
    act(() => {
      result.current.closeTool()
    })
    expect(result.current.mask?.coverage).toBe(0.2)
    act(() => {
      result.current.openTool('inpaint', entry())
    })
    expect(result.current.canSubmit).toBe(true)
    act(() => {
      result.current.clearMask()
    })
    expect(result.current.canSubmit).toBe(false)
    act(() => {
      result.current.discardTool()
    })
    expect(result.current.workDrafts).toEqual({})
    expect(result.current.mask).toBeNull()
  })

  it('remembers submitted masks for the source and derived works without overriding drafts, and clears on workspace switch', async () => {
    const { result } = setup()
    const mask = { data: btoa('last mask'), coverage: 0.3 }
    act(() => {
      result.current.openTool('inpaint', entry())
    })
    act(() => {
      result.current.applyMask(mask)
    })
    api.submit.mockResolvedValueOnce({ ok: true, data: { id: 'job-mask' } })
    await act(async () => {
      expect(await result.current.submit()).toBe(true)
    })
    act(() => {
      result.current.openTool('inpaint', entry())
    })
    expect(result.current.mask).toBeNull()
    expect(result.current.lastSubmittedMask).toMatchObject(mask)
    act(() => {
      result.current.openTool(
        'inpaint',
        entry('derived.png', { reference: { path: 'outputs/source.png' } }),
      )
    })
    expect(result.current.lastSubmittedMask).toMatchObject(mask)
    act(() => {
      result.current.openTool('inpaint', {
        ...entry('history-derived.png'),
        item: { ...entry().item, sourceImage: 'outputs/source.png' },
      })
    })
    expect(result.current.lastSubmittedMask).toMatchObject(mask)
    act(() => {
      result.current.applyMask({ data: btoa('draft mask'), coverage: 0.1 })
    })
    expect(result.current.lastSubmittedMask).toBeNull()
    act(() => {
      result.current.resetWorkspace()
    })
    act(() => {
      result.current.openTool('inpaint', entry())
    })
    expect(result.current.lastSubmittedMask).toBeNull()
  })

  it('keeps negativePromptEdited false for default or cross-model empty negatives so SDXL keeps its hint', () => {
    const { result } = setup()
    // 1. 跨模型（如 FLUX 空负向词）进入 SDXL img2img：不视为手写，沿用 SDXL 推荐负向词
    act(() => {
      result.current.openTool('inpaint', {
        image: { path: 'outputs/flux.png', width: 1024, height: 1024 },
        item: {
          presetId: 'flux2-klein-4b',
          prompt: 'flux portrait',
          params: { negativePrompt: '' },
        },
      })
    })
    expect(result.current).toMatchObject({
      negativePrompt: 'blurry',
      negativePromptEdited: false,
    })

    // 2. 同底座但原作品负向词等于模型默认推荐词：不误标为手写
    act(() => {
      result.current.openTool(
        'inpaint',
        entry('outputs/default-neg.png', { negativePrompt: 'blurry' }),
      )
    })
    expect(result.current).toMatchObject({
      negativePrompt: 'blurry',
      negativePromptEdited: false,
    })

    // 3. 同底座且原作品为自定义负向词：正常继承并标记已编辑
    act(() => {
      result.current.openTool(
        'inpaint',
        entry('outputs/custom-neg.png', { negativePrompt: 'extra fingers' }),
      )
    })
    expect(result.current).toMatchObject({
      negativePrompt: 'extra fingers',
      negativePromptEdited: true,
    })
  })
})
