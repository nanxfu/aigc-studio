import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestQueryClient, queryWrapper } from '../../test/render-with-query.tsx'
import { fallbackTranslate } from '../i18n.js'
import { isImportLockedOf } from '../logic/generate.js'
import { img2imgEntryAvailableOf } from '../logic/preset.js'
import { studioQueryKeys } from '../query/keys.ts'
import { WORK_DRAG_MIME } from '../studio/drag.js'
import { useImageTool } from '../studio/hooks/useImageTool.js'
import { useImg2imgImport } from '../studio/hooks/useImg2imgImport.ts'
import { createStudioNavigation } from '../studio/hooks/useStudioNavigation.ts'
import { createStudioReferenceActions } from '../studio/hooks/useStudioReferenceActions.ts'
import { ReferenceSection } from '../studio/rail/ReferenceSection.jsx'

const api = vi.hoisted(() => ({ importImage: vi.fn(), readFile: vi.fn(), transcode: vi.fn() }))
vi.mock('../api/library.ts', () => ({ importImageFile: api.importImage }))
vi.mock('../studio/imageFile.js', async (original) => ({
  ...(await original<typeof import('../studio/imageFile.js')>()),
  readFileAsDataUrl: api.readFile,
  transcodeWebpDataUrl: api.transcode,
}))

const t = fallbackTranslate('zh')
const preset = {
  id: 'sdxl',
  size: 1024,
  steps: 25,
  cfg: 5,
  supportsReference: false,
  supportsImg2Img: true,
  supportsInpaint: true,
  stepRange: { min: 18, max: 40 },
  cfgRange: { min: 3, max: 9 },
}
const other = { ...preset, id: 'other' }
const entry = {
  image: { path: 'outputs/source.png', url: '/source.png', width: 1024, height: 1024 },
  item: { presetId: other.id, prompt: 'source portrait', params: {} },
}
const importEntry = {
  image: { ...entry.image, path: 'outputs/imported.png' },
  item: {
    source: 'import',
    prompt: 'local.png',
    params: { source: 'import' },
    images: [entry.image],
  },
}
const file = new File(['image'], 'local.png', { type: 'image/png' })
const pngHeader = Buffer.alloc(24)
pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
pngHeader.writeUInt32BE(1024, 16)
pngHeader.writeUInt32BE(1024, 20)
const dataUrl = `data:image/png;base64,${pngHeader.toString('base64')}`

function setup() {
  const fields = { presetId: preset.id, prompt: 'left prompt', references: [], steps: 25, cfg: 5 }
  const form = {
    form: fields,
    activePreset: preset,
    dirty: false,
    draftEditing: false,
    addReference: vi.fn(() => ({ ok: true })),
    removeReference: vi.fn(),
    parkDraft: vi.fn(),
    patchForm: vi.fn(),
    selectPreset: vi.fn(),
    applyRecall: vi.fn(),
  }
  const ui = {
    showToast: vi.fn(),
    setError: vi.fn(),
    fail: vi.fn(),
    setView: vi.fn(),
    setPanelMode: vi.fn(),
    setZoom: vi.fn(),
    setCompareOpen: vi.fn(),
  }
  const library = { gallery: [entry], items: [], selectImage: vi.fn(), workspaceMode: 'new_draft' }
  const onEndWorkDrag = vi.fn()
  const parentDrop = vi.fn()
  function useHarness() {
    const imageTool = useImageTool({
      t,
      alive: async (promise: Promise<unknown>) => promise,
      ui,
      presets: [preset, other],
      currentPresetId: preset.id,
      currentForm: fields,
      provider: 'kaggle',
    })
    const nav = createStudioNavigation({
      t,
      alive: async <T,>(promise: Promise<T>) => promise,
      importImage: vi.fn(),
      concatVideos: vi.fn(),
      ui,
      form,
      library,
      imageTool,
      presets: [preset, other],
      provider: 'kaggle',
      importLocked: false,
      removeQueueJob: vi.fn(),
      dismissFinishedJobsForEntry: vi.fn(),
      dismissFinishedJobsForPath: vi.fn(),
    })
    const actions = createStudioReferenceActions({
      t,
      ui,
      form,
      library,
      imageTool,
      presets: [preset, other],
      provider: 'kaggle',
      importLocked: false,
      entryByPath: nav.entryByPath,
      openImageTool: nav.openImageTool,
      captureStagePrintRect: () => null,
      triggerReferenceFly: vi.fn(),
    })
    const importer = useImg2imgImport({
      t,
      showToast: ui.showToast,
      onImported: actions.openImg2imgFromReference,
    })
    return { imageTool, actions, importer }
  }
  let current: ReturnType<typeof useHarness> | undefined
  function Harness() {
    current = useHarness()
    return (
      <div className="ofs-root" onDrop={parentDrop}>
        <ReferenceSection
          t={t}
          references={fields.references}
          referenceSupported={false}
          img2imgAvailable={img2imgEntryAvailableOf(form.activePreset)}
          img2imgBusy={current.importer.busy}
          works={library.gallery}
          draggingWork={{ path: entry.image.path, entry }}
          onEndWorkDrag={onEndWorkDrag}
          actions={{ ...current.actions, uploadImg2imgFiles: current.importer.uploadFiles }}
        />
      </div>
    )
  }
  const client = createTestQueryClient()
  const rendered = render(<Harness />, { wrapper: queryWrapper(client) })
  function state() {
    if (!current) throw new Error('Harness not rendered')
    return current
  }
  return { ...rendered, state, fields, form, ui, library, client, onEndWorkDrag, parentDrop }
}

beforeEach(() => {
  vi.clearAllMocks()
  api.importImage.mockReset().mockResolvedValue({ ok: true, data: { entry: importEntry } })
  api.readFile.mockReset().mockResolvedValue(dataUrl)
  api.transcode.mockReset().mockResolvedValue(dataUrl)
})

describe('left rail redraw capabilities and reference fallback', () => {
  it.each([
    [preset, true],
    [null, false],
    [{ ...preset, supportsReference: true }, false],
    [{ ...preset, supportsReference: undefined }, false],
    [{ ...preset, supportsImg2Img: false }, false],
    [{ ...preset, inpaintOnly: true }, false],
    [{ ...preset, mediaType: 'video' }, false],
    [{ ...preset, category: 'video' }, false],
    [{ ...preset, mediaType: 'mesh3d' }, false],
    [{ ...preset, category: 'mesh3d' }, false],
  ])('checks the current model capabilities (%j)', (model, expected) => {
    expect(img2imgEntryAvailableOf(model)).toBe(expected)
  })

  it('hides an unsupported empty section and keeps video mode out of the single-image entry', () => {
    const props = { t, references: [], referenceSupported: false, actions: {} }
    const { container, rerender } = render(<ReferenceSection {...props} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<ReferenceSection {...props} img2imgAvailable mode="video" />)
    expect(container).toBeEmptyDOMElement()
  })

  it('keeps native reference slots and the existing unsupported-reference downgrade button', async () => {
    const user = userEvent.setup()
    const referenceToImg2img = vi.fn()
    const props = {
      t,
      references: [entry],
      img2imgAvailable: true,
      actions: { referenceToImg2img },
    }
    const { container, rerender } = render(<ReferenceSection {...props} referenceSupported />)
    expect(container.querySelector('.ofs-ref-cell')).toBeTruthy()
    expect(container.querySelector('.ofs-img2img-entry')).toBeNull()
    rerender(<ReferenceSection {...props} referenceSupported={false} />)
    await user.click(screen.getByRole('button', { name: '改用整图重绘' }))
    expect(referenceToImg2img).toHaveBeenCalledOnce()
    expect(container.querySelector('.ofs-ref-cell')).toBeTruthy()
    expect(container.querySelector('.ofs-img2img-entry')).toBeNull()
  })
})

describe('single image entry to the stage tool', () => {
  it('selects a saved work immediately, keeps the current model, and leaves the form untouched', async () => {
    const user = userEvent.setup()
    const { state, fields, form, library } = setup()
    const original = structuredClone(fields)
    await user.click(screen.getByRole('button', { name: '从作品选择' }))
    await user.click(within(screen.getByRole('dialog')).getByTitle('source portrait'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(state().imageTool).toMatchObject({
      editorOpen: true,
      presetId: preset.id,
      target: { path: entry.image.path },
    })
    expect(library.selectImage).not.toHaveBeenCalled()
    expect(api.importImage).not.toHaveBeenCalled()
    expect(form.addReference).not.toHaveBeenCalled()
    expect(form.applyRecall).not.toHaveBeenCalled()
    expect(form.patchForm).not.toHaveBeenCalled()
    expect(fields).toEqual(original)
  })

  it('imports a selected local image via Query, invalidates history, and opens the stage without a slot', async () => {
    const user = userEvent.setup()
    const { state, container, form, fields, client, library } = setup()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const original = structuredClone(fields)
    const input = container.querySelector<HTMLInputElement>('input[type=file]')
    if (!input) throw new Error('File input missing')
    const click = vi.spyOn(input, 'click')
    await user.click(screen.getByRole('button', { name: '导入图片' }))
    expect(click).toHaveBeenCalledOnce()
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(state().imageTool.editorOpen).toBe(true))
    expect(api.importImage).toHaveBeenCalledWith({
      data: dataUrl,
      name: 'local.png',
      purpose: undefined,
    })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: studioQueryKeys.history() })
    expect(state().imageTool.presetId).toBe(preset.id)
    expect(state().imageTool.target?.path).toBe(importEntry.image.path)
    expect(isImportLockedOf(importEntry)).toBe(true)
    expect(library.selectImage).not.toHaveBeenCalled()
    expect(library.workspaceMode).toBe('new_draft')
    expect(form.addReference).not.toHaveBeenCalled()
    expect(fields).toEqual(original)
    expect(container.querySelector('.ofs-ref-cell')).toBeNull()
  })

  it('accepts a local file drop and prevents it from bubbling to other import targets', async () => {
    const { state, parentDrop } = setup()
    const zone = screen.getByRole('group', { name: '垫图重绘' })
    fireEvent.dragEnter(zone, { dataTransfer: { types: ['Files'] } })
    expect(zone).toHaveClass('is-drop-ready')
    fireEvent.drop(zone, { dataTransfer: { types: ['Files'], files: [file] } })
    await waitFor(() => expect(state().imageTool.editorOpen).toBe(true))
    expect(api.importImage).toHaveBeenCalledOnce()
    expect(parentDrop).not.toHaveBeenCalled()
  })

  it('accepts an existing work drag by path without importing it', () => {
    const { state, onEndWorkDrag, form } = setup()
    fireEvent.drop(screen.getByRole('group', { name: '垫图重绘' }), {
      dataTransfer: { types: [WORK_DRAG_MIME], getData: () => entry.image.path },
    })
    expect(state().imageTool).toMatchObject({
      editorOpen: true,
      target: { path: entry.image.path },
    })
    expect(onEndWorkDrag).toHaveBeenCalledOnce()
    expect(api.importImage).not.toHaveBeenCalled()
    expect(form.addReference).not.toHaveBeenCalled()
  })

  it('keeps an edited text-to-image form active when opening a bare imported work', () => {
    const { state, form, fields, library } = setup()
    form.dirty = true
    form.draftEditing = true
    const original = structuredClone(fields)
    act(() => {
      expect(state().actions.openImg2imgFromReference(importEntry)).toBe(true)
    })
    expect(state().imageTool).toMatchObject({
      editorOpen: true,
      target: { path: importEntry.image.path, prompt: '' },
    })
    expect(library.workspaceMode).toBe('new_draft')
    expect(library.selectImage).not.toHaveBeenCalled()
    expect(form.parkDraft).not.toHaveBeenCalled()
    expect(form.applyRecall).not.toHaveBeenCalled()
    expect(fields).toEqual(original)
  })

  it('retains work edits while explicitly using the current rail model over the saved tool model', () => {
    const { state } = setup()
    act(() => {
      state().imageTool.openTool('img2img', entry)
    })
    act(() => {
      state().imageTool.selectPreset(other.id)
      state().imageTool.setPrompt('saved edit')
      state().imageTool.setCount(3)
      state().imageTool.setSeed('42')
      state().imageTool.setSteps(32)
      state().imageTool.setCfg(7)
    })
    act(() => {
      state().imageTool.closeTool()
    })
    act(() => {
      expect(state().actions.openImg2imgFromReference(entry)).toBe(true)
    })
    expect(state().imageTool).toMatchObject({
      editorOpen: true,
      presetId: preset.id,
      prompt: 'saved edit',
      count: 3,
      seed: '42',
      steps: 32,
      cfg: 7,
    })
  })

  it('keeps the original fallback action and its default tool restoration behavior', () => {
    const { state, fields, library } = setup()
    act(() => {
      state().imageTool.openTool('img2img', entry)
    })
    act(() => {
      state().imageTool.selectPreset(other.id)
      state().imageTool.setPrompt('saved edit')
    })
    Object.assign(fields, { references: [entry] })
    act(() => {
      expect(state().actions.referenceToImg2img()).toBe(true)
    })
    expect(state().imageTool).toMatchObject({ presetId: other.id, prompt: 'saved edit' })
    expect(library.selectImage).toHaveBeenCalledWith(entry)
  })

  it('rejects invalid assets and unavailable models before touching the form or stage', () => {
    const { state, form, library } = setup()
    for (const target of [
      null,
      '../bad.png',
      { image: { path: 'outputs/clip.mp4', mediaType: 'video' } },
    ]) {
      act(() => {
        expect(state().actions.openImg2imgFromReference(target)).toBe(false)
      })
    }
    form.activePreset = { ...preset, supportsImg2Img: false }
    act(() => {
      expect(state().actions.openImg2imgFromReference(entry)).toBe(false)
    })
    expect(library.selectImage).not.toHaveBeenCalled()
    expect(form.addReference).not.toHaveBeenCalled()
    expect(state().imageTool.editorOpen).toBe(false)
  })
})

describe('local redraw import failures and pending operations', () => {
  it('transcodes WebP once and imports only the first image from a multi-file drop', async () => {
    const { state } = setup()
    const webpHeader = Buffer.alloc(30)
    webpHeader.write('RIFF', 0)
    webpHeader.write('WEBP', 8)
    webpHeader.write('VP8X', 12)
    webpHeader.writeUIntLE(1023, 24, 3)
    webpHeader.writeUIntLE(1023, 27, 3)
    const webpUrl = `data:image/webp;base64,${webpHeader.toString('base64')}`
    api.readFile.mockResolvedValueOnce(webpUrl)
    await act(async () => {
      expect(
        await state().importer.uploadFiles([
          new File(['webp'], 'local.webp', { type: 'image/webp' }),
          file,
        ]),
      ).toBe(true)
    })
    expect(api.transcode).toHaveBeenCalledWith(
      webpUrl,
      expect.objectContaining({ maxBytes: expect.any(Number) }),
    )
    expect(api.importImage).toHaveBeenCalledOnce()
    expect(api.importImage).toHaveBeenCalledWith(
      expect.objectContaining({ data: dataUrl, name: 'local.webp' }),
    )
  })

  it('preserves an existing tool draft when file reading fails', async () => {
    const { state, ui } = setup()
    act(() => {
      state().imageTool.openTool('img2img', entry)
    })
    act(() => {
      state().imageTool.setPrompt('keep this edit')
    })
    api.readFile.mockRejectedValueOnce(new Error('File unavailable'))
    await act(async () => {
      expect(await state().importer.uploadFiles([file])).toBe(false)
    })
    expect(ui.showToast).toHaveBeenCalledWith(t('studio.import.failed'))
    expect(api.importImage).not.toHaveBeenCalled()
    expect(state().imageTool).toMatchObject({
      editorOpen: true,
      prompt: 'keep this edit',
      target: { path: entry.image.path },
    })
  })

  it('does not import invalid files and leaves the stage unopened', async () => {
    const { state, ui } = setup()
    await act(async () => {
      expect(
        await state().importer.uploadFiles([
          new File(['pdf'], 'input.pdf', { type: 'application/pdf' }),
        ]),
      ).toBe(false)
    })
    expect(ui.showToast).toHaveBeenCalledWith(t('studio.import.invalidType'))
    expect(api.readFile).not.toHaveBeenCalled()
    expect(api.importImage).not.toHaveBeenCalled()
    expect(state().imageTool.editorOpen).toBe(false)
  })

  it('shows an import failure, clears busy state, and allows retry without changing reference slots', async () => {
    const { state, ui, form } = setup()
    api.importImage.mockResolvedValueOnce({
      ok: false,
      status: 500,
      code: 'failed',
      message: 'failed',
    })
    await act(async () => {
      expect(await state().importer.uploadFiles([file])).toBe(false)
    })
    expect(ui.showToast).toHaveBeenCalledWith(t('studio.import.failed'))
    expect(state().importer.busy).toBe(false)
    expect(state().imageTool.editorOpen).toBe(false)
    await act(async () => {
      expect(await state().importer.uploadFiles([file])).toBe(true)
    })
    expect(state().imageTool.editorOpen).toBe(true)
    expect(form.addReference).not.toHaveBeenCalled()
  })

  it('blocks duplicate imports and work selection while an upload is pending', async () => {
    const { state } = setup()
    let resolveImport: ((value: unknown) => void) | undefined
    api.importImage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveImport = resolve
      }),
    )
    let pending: Promise<boolean> | undefined
    act(() => {
      pending = state().importer.uploadFiles([file])
    })
    await waitFor(() => expect(api.importImage).toHaveBeenCalledOnce())
    expect(screen.getByRole('button', { name: '导入图片' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '从作品选择' })).toBeDisabled()
    await act(async () => {
      expect(await state().importer.uploadFiles([file])).toBe(false)
    })
    fireEvent.drop(screen.getByRole('group', { name: '垫图重绘' }), {
      dataTransfer: { types: [WORK_DRAG_MIME], getData: () => entry.image.path },
    })
    expect(state().imageTool.editorOpen).toBe(false)
    await act(async () => {
      resolveImport?.({ ok: true, data: { entry } })
      await pending
    })
    expect(api.importImage).toHaveBeenCalledOnce()
    expect(state().imageTool.editorOpen).toBe(true)
  })

  it('uses the latest completion callback and ignores completion after unmount', async () => {
    const first = vi.fn(() => true)
    const latest = vi.fn(() => true)
    const { result, rerender, unmount } = renderHook(
      ({ onImported }) => useImg2imgImport({ t, showToast: vi.fn(), onImported }),
      { initialProps: { onImported: first }, wrapper: queryWrapper() },
    )
    let resolveImport: ((value: unknown) => void) | undefined
    api.importImage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveImport = resolve
      }),
    )
    let pending: Promise<boolean> | undefined
    act(() => {
      pending = result.current.uploadFiles([file])
    })
    await waitFor(() => expect(api.importImage).toHaveBeenCalledOnce())
    rerender({ onImported: latest })
    await act(async () => {
      resolveImport?.({ ok: true, data: { entry } })
      await pending
    })
    expect(first).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledWith(entry)
    latest.mockClear()
    api.importImage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveImport = resolve
      }),
    )
    act(() => {
      pending = result.current.uploadFiles([file])
    })
    await waitFor(() => expect(api.importImage).toHaveBeenCalledTimes(2))
    unmount()
    resolveImport?.({ ok: true, data: { entry } })
    expect(await pending).toBe(false)
    expect(latest).not.toHaveBeenCalled()
  })
})
