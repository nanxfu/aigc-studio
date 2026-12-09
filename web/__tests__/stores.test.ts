import { beforeEach, describe, expect, it } from 'vitest'
import { useFormStore, useUiStore } from '../stores/index.ts'

describe('web/stores (client state sources)', () => {
  beforeEach(() => {
    useFormStore.getState().reset()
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

  it('useUiStore owns view, panel mode, and drawer state as the single source', () => {
    const store = useUiStore.getState()
    expect(store.view).toBe('studio')
    expect(store.panelMode).toBe('form')

    store.setView('gallery')
    store.setPanelMode('chat')
    store.openSettings('compute', { provider: 'local-gpu' })
    expect(useUiStore.getState()).toMatchObject({
      view: 'gallery',
      panelMode: 'chat',
      settingsOpen: true,
      settingsTab: 'compute',
      settingsTarget: { provider: 'local-gpu' },
    })

    store.closeSettings()
    expect(useUiStore.getState().settingsOpen).toBe(false)
    expect(useUiStore.getState().settingsTarget).toBe(null)
  })

  it('useUiStore keeps one toast at a time and tracks guidance dismissal separately', () => {
    useUiStore.getState().showToast({
      id: 1,
      text: '已复制',
      tone: 'success',
      action: null,
      durationMs: 2600,
    })
    useUiStore.getState().showToast({
      id: 2,
      text: '已删除',
      tone: 'neutral',
      action: { label: '撤销', onClick: () => {} },
      durationMs: 5200,
    })
    expect(useUiStore.getState().toast?.id).toBe(2)
    expect(useUiStore.getState().toast?.action?.label).toBe('撤销')

    useUiStore.getState().setError({ code: 'host_down', message: 'Host 离线', id: 1 })
    useUiStore.getState().dismissGuidance('guide-1')
    expect(useUiStore.getState().error).toBe(null)
    expect(useUiStore.getState().guidanceDismissedIds).toEqual(['guide-1'])

    useUiStore.getState().dismissToast()
    expect(useUiStore.getState().toast).toBe(null)
  })

  it('useUiStore reset clears workspace-scoped transient UI but keeps theme and language', () => {
    useUiStore.getState().setTheme('dark')
    useUiStore.getState().setLang('en')
    useUiStore.getState().setQueueOpen(true)
    useUiStore.getState().setDraggingWork({ path: 'outputs/a.png', entry: null })

    useUiStore.getState().reset()
    expect(useUiStore.getState()).toMatchObject({
      queueOpen: false,
      draggingWork: null,
      zoomOpen: false,
      compareOpen: false,
      settingsOpen: false,
      view: 'studio',
      panelMode: 'form',
      theme: 'system',
      lang: 'zh',
    })
  })
})
