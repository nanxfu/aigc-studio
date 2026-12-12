import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { queryWrapper, renderWithQuery } from '../../test/render-with-query.tsx'
import { fallbackTranslate } from '../i18n.js'
import { buildImageToolBody } from '../logic/imageTool.js'
import { imageToolControlAvailable, imageToolControlEnd } from '../logic/control.js'
import { useImageTool } from '../studio/hooks/useImageTool.js'
import { ToolSubmitBar } from '../studio/stage/ToolSubmitBar.jsx'

const api = vi.hoisted(() => ({ submit: vi.fn(), weight: vi.fn(), prepare: vi.fn() }))
vi.mock('../api/core.ts', () => ({ submitGenerate: api.submit }))
vi.mock('../api/controlNet.ts', () => ({ fetchControlNetWeight: api.weight, prepareControlNetWeight: api.prepare }))
vi.mock('../api/localModels.ts', () => ({ fetchLocalLoraCards: vi.fn(async () => ({ ok: true, cards: [] })) }))
const t = fallbackTranslate('en')
const preset = { id: 'test-sdxl', label: 'SDXL', pipeline: { loader: 'sdxl' }, supportsImg2Img: true,
  supportsInpaint: true, supportsControlNet: true, size: 1024, steps: 4, cfg: 1.5 }
const control = { mode: 'lineart', image: 'data:image/png;base64,AAAA', strength: 0.65, end: 0.75 }
const session = { state: 'ready', provider: 'kaggle', capabilities: { control_img2img: true } }
const target = { image: { path: 'outputs/a.png', width: 1024, height: 1024 }, item: { prompt: 'portrait' } }

describe('stage ControlNet conditioning', () => {
  beforeEach(() => { api.submit.mockReset(); api.weight.mockReset(); api.prepare.mockReset() })

  it('requires img2img, model support and the current provider handshake', () => {
    expect(imageToolControlAvailable({ toolId: 'img2img', preset, provider: 'kaggle', session })).toBe(true)
    for (const patch of [{ toolId: 'inpaint' }, { preset: { ...preset, supportsControlNet: false } },
      { session: { ...session, provider: 'vast' } }, { session: { ...session, state: 'loading' } },
      { session: { ...session, capabilities: {} } }, { provider: 'cloud-api' }]) {
      expect(imageToolControlAvailable({ toolId: 'img2img', preset, provider: 'kaggle', session, ...patch })).toBe(false)
    }
    expect(imageToolControlAvailable({ toolId: 'img2img', preset, provider: 'local-gpu', localReadiness: { controlImg2img: true } })).toBe(true)
    expect(imageToolControlEnd(0.75, 4, 0.35)).toBe(1)
    expect(imageToolControlEnd(0.85, 25, 0.35)).toBe(0.85)
  })

  it('builds the independent condition and rejects mask or unsupported combinations', () => {
    const input = { tool: 'img2img', preset, targetPath: 'outputs/a.png', prompt: 'portrait', control }
    expect(buildImageToolBody(input)).toMatchObject({ reference: { path: 'outputs/a.png' }, control: { mode: 'lineart', image: control.image } })
    expect(buildImageToolBody({ ...input, tool: 'inpaint' })).toBeNull()
    expect(buildImageToolBody({ ...input, preset: { ...preset, supportsControlNet: false } })).toBeNull()
  })

  it('keeps control in the work LRU and after submission failure without copying the main slot', async () => {
    const form = { presetId: preset.id, prompt: 'left', control: { ...control, mode: 'depth' } }
    const hook = renderHook(() => useImageTool({ t, ui: { showToast: vi.fn(), setError: vi.fn(), fail: vi.fn() },
      presets: [preset], provider: 'kaggle', currentPresetId: preset.id, currentForm: form,
      getRunContext: () => ({ session }) }), { wrapper: queryWrapper() })
    act(() => { hook.result.current.openTool('img2img', target) })
    expect(hook.result.current.control).toBeNull()
    act(() => { hook.result.current.setToolControl(control) })
    expect(hook.result.current.workDrafts['outputs/a.png']).toMatchObject({ control, changed: { params: true } })
    act(() => { hook.result.current.openTool('img2img', { ...target, image: { ...target.image, path: 'outputs/b.png' } }) })
    act(() => { hook.result.current.openTool('img2img', target) })
    expect(hook.result.current.control).toMatchObject(control)
    api.submit.mockResolvedValue({ ok: false, status: 500, code: 'failed', message: 'failed' })
    await act(async () => { expect(await hook.result.current.submit()).toBe(false) })
    expect(api.submit).toHaveBeenCalledWith(expect.objectContaining({ control: expect.objectContaining({ mode: 'lineart' }) }))
    expect(hook.result.current.control).toMatchObject(control)
    expect(form.control.mode).toBe('depth')
  })

  it('blocks restored control on an old backend and allows clearing it', () => {
    const hook = renderHook(() => useImageTool({ t, ui: { showToast: vi.fn() }, presets: [preset], provider: 'kaggle',
      currentPresetId: preset.id, getRunContext: () => ({ session: { ...session, capabilities: {} } }),
      initialWorkDrafts: { 'outputs/a.png': { tool: 'img2img', presetId: preset.id, strength: 0.6, prompt: '', control } } }), { wrapper: queryWrapper() })
    act(() => { hook.result.current.openTool('img2img', target) })
    expect(hook.result.current.canSubmit).toBe(false)
    act(() => { hook.result.current.setToolControl(null) })
    expect(hook.result.current.canSubmit).toBe(true)
  })

  it('blocks submission while the new control image is being prepared', async () => {
    const hook = renderHook(() => useImageTool({ t, ui: { showToast: vi.fn() }, presets: [preset], provider: 'kaggle',
      currentPresetId: preset.id, getRunContext: () => ({ session }) }), { wrapper: queryWrapper() })
    act(() => { hook.result.current.openTool('img2img', target) })
    act(() => { hook.result.current.setToolControlProcessing(true) })
    expect(hook.result.current.canSubmit).toBe(false)
    await act(async () => { expect(await hook.result.current.submit()).toBe(false) })
    expect(api.submit).not.toHaveBeenCalled()
    act(() => { hook.result.current.setToolControlProcessing(false) })
    expect(hook.result.current.canSubmit).toBe(true)
  })

  it('checks local weights before submission and preserves the draft when memory is insufficient', async () => {
    api.weight.mockResolvedValue({ ok: true, data: { controlNet: { controlImg2img: true, ready: true, runnable: false, blockedKey: 'studio.imageTool.controlMemory' } } })
    const localPreset = { ...preset, id: 'realvisxl-lightning', providers: ['local-gpu'] }
    const hook = renderHook(() => useImageTool({ t, ui: { showToast: vi.fn(), setError: vi.fn() }, presets: [localPreset],
      provider: 'local-gpu', currentPresetId: localPreset.id, getRunContext: () => ({ localGpu: { ok: true, modelStates: { [localPreset.id]: { ready: true } } } }) }), { wrapper: queryWrapper() })
    act(() => { hook.result.current.openTool('img2img', target) })
    await waitFor(() => expect(hook.result.current.controlAvailable).toBe(true))
    act(() => { hook.result.current.setToolControl(control) })
    expect(hook.result.current.canSubmit).toBe(false)
    expect(hook.result.current.submitBlockedKey).toBe('studio.imageTool.controlMemory')
    await act(async () => { expect(await hook.result.current.submit()).toBe(false) })
    expect(api.submit).not.toHaveBeenCalled()
    expect(hook.result.current.control).toMatchObject(control)
  })

  it('only renders the compact control row in the allowed tool and disables unready local input', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const props = { t, presets: [preset], presetId: preset.id, effectivePreset: preset, prompt: '', strength: 0.6,
      onPromptChange: vi.fn(), onStrengthChange: vi.fn(), onPresetChange: vi.fn(), canSubmit: true,
      controlAvailable: true, onToolControlChange: onChange }
    const view = renderWithQuery(<ToolSubmitBar {...props} tool={{ id: 'img2img' }} provider="local-gpu" controlReadiness={{ controlImg2img: true, ready: true, runnable: false, blockedKey: 'studio.imageTool.controlMemory' }} />)
    await user.click(screen.getByRole('button', { name: 'Advanced' }))
    expect(screen.getByRole('combobox', { name: 'Control mode' })).toBeDisabled()
    expect(screen.getByText(t('studio.imageTool.controlMemory'))).toBeInTheDocument()
    view.rerender(<ToolSubmitBar {...props} tool={{ id: 'img2img' }} provider="kaggle" control={control} controlEffectiveEnd={1} />)
    expect(screen.getByText('Structure image')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(onChange).toHaveBeenCalledWith(null)
    fireEvent.change(screen.getByRole('slider', { name: 'Control strength' }), { target: { value: '0.8' } })
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ strength: 0.8 }))
    view.rerender(<ToolSubmitBar {...props} tool={{ id: 'inpaint' }} />)
    expect(screen.queryByText('Structure image')).not.toBeInTheDocument()
  })
})
