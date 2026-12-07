import { beforeEach, describe, expect, it } from 'vitest'
import {
  useDraftStore,
  useFormStore,
  useStageStore,
  useUiStore,
  useWorkshopStore,
} from '../stores/index.ts'

describe('web/stores (5 domain Zustand stores)', () => {
  beforeEach(() => {
    useFormStore.getState().reset()
    useDraftStore.getState().reset()
    useStageStore.getState().reset()
    useWorkshopStore.getState().reset()
    useUiStore.getState().reset()
  })

  it('useFormStore manages prompt, reference limits, and styleLocked across newCreation', () => {
    const store = useFormStore.getState()
    store.patchForm({ prompt: 'cyberpunk alley', presetId: 'flux2-klein-4b' })
    store.addReference({ id: 'r1', path: 'outputs/a.png' }, 2)
    store.addReference({ id: 'r2', path: 'outputs/b.png' }, 2)
    store.addReference({ id: 'r3', path: 'outputs/c.png' }, 2)
    expect(useFormStore.getState().form.references).toHaveLength(2)

    store.setStyleLora({ id: 'pixel-art', label: '像素风' }, true)
    useFormStore.getState().newCreation()
    const after = useFormStore.getState().form
    expect(after.prompt).toBe('')
    expect(after.references).toHaveLength(0)
    expect(after.styleLora?.id).toBe('pixel-art')
  })

  it('useFormStore atomically hydrates and commits session slices without stale mirrors', () => {
    useFormStore.getState().hydrateSession({
      form: { ...useFormStore.getState().form, prompt: 'initial', presetId: 'sdxl-lightning' },
      cleanBaseline: '{"prompt":"initial"}',
      origin: { path: 'outputs/1.png', prompt: 'initial', patch: {} },
    })
    expect(useFormStore.getState().form.prompt).toBe('initial')
    expect(useFormStore.getState().origin?.path).toBe('outputs/1.png')

    useFormStore.getState().commitSession({
      form: { ...useFormStore.getState().form, prompt: 'updated' },
      origin: null,
    })
    const snap = useFormStore.getState().snapshotSession()
    expect(snap.form.prompt).toBe('updated')
    expect(snap.origin).toBeNull()
    expect(snap.cleanBaseline).toBe('{"prompt":"initial"}')
  })

  it('useDraftStore tracks active drafts and recallTarget', () => {
    const store = useDraftStore.getState()
    store.openDraft(
      { id: 'd1', prompt: 'forest', presetId: 'flux2-klein-4b', width: 1024, height: 1024, createdAt: 1 },
      { type: 'work', id: 'w1', path: 'outputs/w1.png' },
    )
    expect(useDraftStore.getState().active).toBe(true)
    expect(useDraftStore.getState().recallTarget?.path).toBe('outputs/w1.png')

    useDraftStore.getState().removeDraft('d1')
    expect(useDraftStore.getState().drafts).toHaveLength(0)
    expect(useDraftStore.getState().active).toBe(false)
  })

  it('useStageStore clamps zoom and resets viewport/mask on work switch', () => {
    useStageStore.getState().selectWork('outputs/1.png')
    useStageStore.getState().setZoom(99)
    expect(useStageStore.getState().zoom).toBe(8)
    useStageStore.getState().setZoom(0.01)
    expect(useStageStore.getState().zoom).toBe(0.1)

    useStageStore.getState().setMode('inpaint')
    useStageStore.getState().patchMask({ hasStrokes: true, size: 64 })
    expect(useStageStore.getState().mask.active).toBe(true)
    expect(useStageStore.getState().mask.hasStrokes).toBe(true)

    useStageStore.getState().selectWork('outputs/2.png')
    expect(useStageStore.getState().zoom).toBe(1)
    expect(useStageStore.getState().mask.hasStrokes).toBe(false)
  })

  it('useWorkshopStore updates tool and nested post-processing params independently', () => {
    useWorkshopStore.getState().setOpen(true)
    useWorkshopStore.getState().setTool('pbr')
    useWorkshopStore.getState().patchPbr({ model: 'chord', steps: 8 })
    useWorkshopStore.getState().patchPixel({ cell: 32 })

    const state = useWorkshopStore.getState()
    expect(state.open).toBe(true)
    expect(state.tool).toBe('pbr')
    expect(state.pbr.model).toBe('chord')
    expect(state.pbr.steps).toBe(8)
    expect(state.pixel.cell).toBe(32)
  })

  it('useUiStore toggles drawers and bounds toast queue', () => {
    useUiStore.getState().toggleDrawer('settings')
    expect(useUiStore.getState().activeDrawer).toBe('settings')
    useUiStore.getState().toggleDrawer('settings')
    expect(useUiStore.getState().activeDrawer).toBe(null)

    for (let i = 0; i < 8; i += 1) {
      useUiStore.getState().pushToast(`msg-${i}`, 'info')
    }
    expect(useUiStore.getState().toasts).toHaveLength(5)
    expect(useUiStore.getState().toasts[4]?.message).toBe('msg-7')
  })
})
