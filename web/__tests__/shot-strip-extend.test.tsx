import { fireEvent, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithQuery } from '../../test/render-with-query.tsx'
import { useShotStripStore } from '../stores/useShotStripStore.ts'
import { Stage } from '../studio/Stage.jsx'
import { ShotStrip } from '../studio/stage/ShotStrip.tsx'
import { DraftCard } from '../studio/filmstrip/DraftCard.jsx'
import { Filmstrip } from '../studio/Filmstrip.jsx'
import { useStudioDraftSync } from '../studio/hooks/useStudioDraftSync.ts'

const t = (key: string, vars?: Record<string, unknown>) =>
  vars ? `${key} ${JSON.stringify(vars)}` : key

beforeEach(() => {
  // jsdom 没实现 scrollTo；灵感墙挂载后会调用一次。
  Element.prototype.scrollTo = vi.fn()
  useShotStripStore.getState().closeAndClear()
})

function entryOf(path: string) {
  return {
    image: {
      path,
      url: `/api/file?path=${path}`,
      mediaType: 'video',
      width: 1280,
      height: 720,
      duration: 5,
    },
    item: { prompt: path },
  }
}

function shot(path: string) {
  return {
    path,
    url: `/api/file?path=${path}`,
    width: 1280,
    height: 720,
    duration: 5,
    prompt: path,
    sourceImage: '',
    createdAt: '',
    entry: entryOf(path),
  }
}

function stripProps(overrides: Record<string, unknown> = {}) {
  return {
    t,
    open: true,
    shots: [],
    activePath: '',
    sequentialPlaying: false,
    extendBusy: false,
    concatBusy: false,
    draft: null,
    onOpen: vi.fn(),
    onExtend: vi.fn(),
    onPickShots: vi.fn(),
    onSelectShot: vi.fn(),
    onMoveShot: vi.fn(),
    onRemoveShot: vi.fn(),
    onOpenDraft: vi.fn(),
    onDismissDraft: vi.fn(),
    onToggleSequential: vi.fn(),
    onConcat: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  }
}

function renderStage({
  references,
  mode = 'new_draft',
  pendingJobs = [],
  blankDraft = null,
  selected = null,
}: {
  references: any[]
  mode?: string
  pendingJobs?: Array<Record<string, any>>
  blankDraft?: Record<string, any> | null
  selected?: Record<string, any> | null
}) {
  const ui = {
    view: 'studio',
    panelMode: 'form',
    zoom: false,
    compareOpen: false,
    setZoom: vi.fn(),
    setCompareOpen: vi.fn(),
    copyPath: vi.fn(),
    showToast: vi.fn(),
    notify: vi.fn(),
  }
  const form = {
    form: { mediaType: 'video', presetId: '', references },
    ratioId: '16:9',
    draftView: null,
    useInspiration: vi.fn(),
    applyInspirationItem: vi.fn(),
    blankDraft,
    reopenBlankDraft: vi.fn(() => true),
  }
  const library = {
    workspaceMode: mode,
    newDraftJobId: '',
    newDraftCard: { explicit: true, pending: false },
    selected,
    gallery: [
      {
        image: { path: 'outputs/source.png', url: '/api/file?path=outputs/source.png' },
        item: {},
      },
    ],
    items: [],
    isFavorite: () => false,
    toggleFavorite: vi.fn(),
    markNewDraftSubmitted: vi.fn(),
    focusDraft: vi.fn(),
  }
  const actions = {
    previewWork: vi.fn(),
    reroll: vi.fn(),
    focusNewDraft: vi.fn(),
    openImageTool: vi.fn(),
  }

  const utils = renderWithQuery(
    <Stage
      t={t}
      ui={ui}
      compute={{
        activeJob: null,
        pendingJobs,
        presets: [],
        provider: 'local-gpu',
        status: { stopped: false },
      }}
      form={form}
      library={library}
      imageTool={{ activeTool: null, editorOpen: false, target: null }}
      actions={actions}
    />,
  )
  return { ...utils, ui, form, library, actions }
}

describe('video draft stage with a locked opening frame', () => {
  it('shows the locked frame and continuation context instead of the inspiration wall', () => {
    const { container } = renderStage({
      references: [{ path: 'outputs/frames/last.png', url: '/api/file?path=outputs/frames/last.png' }],
    })

    expect(container.querySelector('.ofs-figure--inspire')).toBeNull()
    expect(container.querySelector('.ofs-video-draft-stage')).not.toBeNull()
    expect(container.querySelector('.ofs-video-draft-first-frame')).not.toBeNull()
    // 单纯锁帧（无续写草稿卡）按「图生视频草稿」交代上下文与下一步。
    expect(container.textContent).toContain('studio.video.i2vDraftContext')
    expect(container.textContent).toContain('studio.video.i2vDraftNextHint')
    // 单首帧时不重复展示第二枚「首帧已锁定」pill。
    expect(container.querySelectorAll('.ofs-video-draft-pill').length).toBe(1)
  })

  it('shows the first+last frame badge only when a closing frame is also locked', () => {
    const { container } = renderStage({
      references: [
        { path: 'outputs/frames/first.png', url: '/api/file?path=outputs/frames/first.png' },
        { path: 'outputs/frames/last.png', url: '/api/file?path=outputs/frames/last.png' },
      ],
    })

    expect(container.querySelectorAll('.ofs-video-draft-pill').length).toBe(2)
    expect(container.textContent).toContain('studio.video.draftFramesFirstLast')
  })

  it('keeps the inspiration wall for a video draft without a locked frame', () => {
    const { container } = renderStage({ references: [] })

    expect(container.querySelector('.ofs-video-draft-stage')).toBeNull()
    expect(container.querySelector('.ofs-figure--inspire')).not.toBeNull()
    // 空视频草稿（无已有接力链与草稿卡）不挂出无效的「从尾帧续写」入口条。
    expect(container.querySelector('.ofs-shot-bar')).toBeNull()
  })
})

describe('ShotStrip collapsed entry bar', () => {
  it('collapsed strip is a single-line bar with exactly the two entry intents', () => {
    const onExtend = vi.fn()
    const onOpen = vi.fn()
    const { container } = renderWithQuery(
      <ShotStrip {...stripProps({ open: false, shots: [], onExtend, onOpen })} />,
    )

    expect(container.querySelector('.ofs-shot-strip')).toBeNull()
    expect(container.querySelector('.ofs-shot-bar')).not.toBeNull()
    expect(container.textContent).toContain('studio.video.extendNext')
    expect(container.textContent).toContain('studio.video.concatOpen')
    // 收起态绝不出现空的大框或说明书式文案。
    expect(container.textContent).not.toContain('studio.video.stripIntro')

    // 「多段拼接…」只展开工作台（当前视频自动成为 #1），不直接弹选片窗。
    const openBar = container.querySelectorAll('.ofs-shot-bar-actions .ofs-shot-btn')[1]
    fireEvent.click(openBar as Element)
    expect(onOpen).toHaveBeenCalledTimes(1)
    fireEvent.click(container.querySelector('.ofs-shot-btn.is-primary') as Element)
    expect(onExtend).toHaveBeenCalledTimes(1)
  })

  it('collapsed bar keeps the strip count when a chain survives a gallery round-trip', () => {
    const { container } = renderWithQuery(
      <ShotStrip {...stripProps({ open: false, shots: [shot('outputs/a/01.mp4'), shot('outputs/b/01.mp4')] })} />,
    )

    expect(container.querySelector('.ofs-shot-bar-meta')?.textContent).toContain('studio.video.shotStripCount')
  })
})

describe('ShotStrip expanded workbench', () => {
  it('single shot owns one tail slot with extend + pick, and no reorder arrows', () => {
    const onExtend = vi.fn()
    const onPickShots = vi.fn()
    const { container } = renderWithQuery(
      <ShotStrip
        {...stripProps({ shots: [shot('outputs/a/01.mp4')], onExtend, onPickShots })}
      />,
    )

    const slot = container.querySelector('.ofs-shot-tail-slot')
    expect(slot).not.toBeNull()
    // 末端槽永远是「从 #N 尾帧续写」+「从作品库选片段」两个并列动作。
    const actions = slot?.querySelectorAll('.ofs-shot-tail-action') ?? []
    expect(actions.length).toBe(2)
    expect(actions[0]?.textContent).toContain('studio.video.stripSlotNext')
    expect(actions[1]?.textContent).toContain('studio.video.stripSlotPick')

    fireEvent.click(actions[0] as Element)
    expect(onExtend).toHaveBeenCalledTimes(1)
    // 传入的来源永远是链尾那一段，而不是当前舞台正在播放的视频。
    expect((onExtend.mock.calls[0] as unknown[])[0]).toMatchObject({ path: 'outputs/a/01.mp4' })

    // 单段没有调序箭头，没有误导性的 reroll，也不提前露出不可用的连播/拼接按钮。
    expect(container.querySelector('.ofs-shot-card-controls .ofs-shot-mini')?.getAttribute('title')).toBe(
      'studio.video.removeShot',
    )
    expect(container.textContent).not.toContain('studio.action.reroll')
    expect(container.textContent).not.toContain('studio.video.previewAll')
    expect(container.textContent).not.toContain('studio.video.concatExport')
  })

  it('two shots unlock sequencing, concat and reorder arrows', () => {
    const onExtend = vi.fn()
    const { container } = renderWithQuery(
      <ShotStrip
        {...stripProps({
          shots: [shot('outputs/a/01.mp4'), shot('outputs/b/01.mp4')],
          activePath: 'outputs/a/01.mp4',
          onExtend,
        })}
      />,
    )

    expect(container.textContent).toContain('studio.video.previewAll')
    expect(container.textContent).toContain('studio.video.concatExport')
    const firstCard = container.querySelector('.ofs-shot-card')
    const miniTitles = [...(firstCard?.querySelectorAll('.ofs-shot-mini') ?? [])].map((node) =>
      node.getAttribute('title'),
    )
    expect(miniTitles).toEqual([
      'studio.video.moveLeft',
      'studio.video.moveRight',
      'studio.video.removeShot',
    ])

    // 链尾滑槽仍然只有双动作；续写来源固定是链尾最后一段（而不是当前预览）。
    const tail = container.querySelectorAll('.ofs-shot-tail-action')[0]
    expect(tail?.textContent).toContain('studio.video.stripSlotNext')
    fireEvent.click(tail as Element)
    expect((onExtend.mock.calls[0] as unknown[])[0]).toMatchObject({ path: 'outputs/b/01.mp4' })
  })

  it('draft card sits at the strip tail and takes over the tail slot', () => {
    const onOpenDraft = vi.fn()
    const { container } = renderWithQuery(
      <ShotStrip
        {...stripProps({
          shots: [shot('outputs/a/01.mp4')],
          draft: { number: 2, url: '/api/file?path=outputs/frames/last.png', status: 'draft' },
          onOpenDraft,
        })}
      />,
    )

    const card = container.querySelector('.ofs-shot-card.is-draft')
    expect(card).not.toBeNull()
    expect(card?.querySelector('.ofs-shot-index')?.textContent).toBe('#2')
    expect(card?.textContent).toContain('studio.video.draftBadge')
    expect(container.querySelector('.ofs-shot-tail-slot')).toBeNull()
    expect(container.querySelectorAll('.ofs-shot-arrow').length).toBe(1)

    fireEvent.click(card?.querySelector('.ofs-shot-thumb-btn') as Element)
    expect(onOpenDraft).toHaveBeenCalledTimes(1)
  })

  it('draft mode keeps the chain as a pure view: no tail slot, no dismiss button', () => {
    const { container } = renderWithQuery(
      <ShotStrip
        {...stripProps({
          shots: [shot('outputs/a/01.mp4')],
          draft: { number: 2, url: '/api/file?path=outputs/frames/last.png', status: 'generating' },
          mode: 'draft',
        })}
      />,
    )

    expect(container.querySelector('.ofs-shot-tail-slot')).toBeNull()
    expect(container.querySelector('.ofs-shot-card.is-draft')).not.toBeNull()
    expect(container.textContent).toContain('studio.video.draftCardEditing')
    expect(container.querySelector('.ofs-shot-card-controls.is-draft')?.textContent).not.toContain('×')
  })

  it('exit action clears the chain through the store action', () => {
    const onClose = vi.fn()
    const { container } = renderWithQuery(
      <ShotStrip {...stripProps({ shots: [shot('outputs/a/01.mp4')], onClose })} />,
    )

    fireEvent.click(container.querySelector('.ofs-shot-btn.is-quiet') as Element)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('ShotStrip external video banner', () => {
  it('banner offers append to end and a quiet replace when the chain is fresh', () => {
    const onAppend = vi.fn()
    const onReplace = vi.fn()
    const { container } = renderWithQuery(
      <ShotStrip
        {...stripProps({
          shots: [shot('outputs/a/01.mp4')],
          external: {
            label: 'outputs/c/01.mp4',
            onAppend,
            onReplace,
            requireConfirm: false,
          },
        })}
      />,
    )

    const banner = container.querySelector('.ofs-shot-external')
    expect(banner?.textContent).toContain('studio.video.externalBanner')
    expect(banner?.textContent).toContain('studio.video.externalAppend')

    const buttons = banner?.querySelectorAll('.ofs-shot-mini-btn') ?? []
    const replaceBtn = buttons[1] as Element
    expect(replaceBtn.textContent).toBe('studio.video.externalReplace')
    expect(replaceBtn.classList.contains('is-danger-quiet')).toBe(true)
    expect(replaceBtn.classList.contains('is-danger')).toBe(false)

    fireEvent.click(buttons[0] as Element)
    fireEvent.click(replaceBtn)
    expect(onAppend).toHaveBeenCalledTimes(1)
    expect(onReplace).toHaveBeenCalledTimes(1)
  })

  it('banner demands an explicit confirmation when replacing a ≥2 shot chain and resets across distinct paths', () => {
    const onReplace = vi.fn()
    const { container, rerender } = renderWithQuery(
      <ShotStrip
        {...stripProps({
          shots: [shot('outputs/a/01.mp4'), shot('outputs/b/01.mp4')],
          external: {
            path: 'outputs/c/01.mp4',
            label: 'same prompt',
            onAppend: vi.fn(),
            onReplace,
            requireConfirm: true,
          },
        })}
      />,
    )

    const replaceBtn = container.querySelectorAll('.ofs-shot-mini-btn')[1] as Element
    // 第一下只进入确认态，不动旧链。
    expect(replaceBtn.textContent).toBe('studio.video.externalReplace')
    expect(replaceBtn.classList.contains('is-danger-quiet')).toBe(true)
    fireEvent.click(replaceBtn)
    expect(onReplace).not.toHaveBeenCalled()
    expect(replaceBtn.textContent).toBe('studio.video.externalReplaceConfirm')
    expect(replaceBtn.classList.contains('is-danger')).toBe(true)
    expect(replaceBtn.getAttribute('aria-pressed')).toBe('true')

    // 换到另一个同 label 但不同 path 的链外视频时，确认态必须复位。
    rerender(
      <ShotStrip
        {...stripProps({
          shots: [shot('outputs/a/01.mp4'), shot('outputs/b/01.mp4')],
          external: {
            path: 'outputs/d/01.mp4',
            label: 'same prompt',
            onAppend: vi.fn(),
            onReplace,
            requireConfirm: true,
          },
        })}
      />,
    )
    expect(replaceBtn.textContent).toBe('studio.video.externalReplace')
    expect(replaceBtn.classList.contains('is-danger-quiet')).toBe(true)

    // 再次进入确认态并第二下才真正替换。
    fireEvent.click(replaceBtn)
    expect(onReplace).not.toHaveBeenCalled()
    fireEvent.click(replaceBtn)
    expect(onReplace).toHaveBeenCalledTimes(1)
  })
})

describe('useShotStripStore', () => {
  it('openWithShot starts the chain with #1 and keeps an existing chain untouched', () => {
    const store = useShotStripStore.getState()
    store.openWithShot(entryOf('outputs/a/01.mp4'))
    expect(useShotStripStore.getState().open).toBe(true)
    expect(useShotStripStore.getState().shots.map((item) => item.path)).toEqual(['outputs/a/01.mp4'])

    useShotStripStore.getState().openWithShot(entryOf('outputs/b/01.mp4'))
    expect(useShotStripStore.getState().shots.map((item) => item.path)).toEqual(['outputs/a/01.mp4'])
  })

  it('addShots appends in picker order, dedupes, and ignores non-video entries', () => {
    useShotStripStore.getState().openWithShot(entryOf('outputs/a/01.mp4'))
    const added = useShotStripStore
      .getState()
      .addShots([
        entryOf('outputs/b/01.mp4'),
        entryOf('outputs/a/01.mp4'),
        entryOf('outputs/c/01.mp4'),
        { image: { path: 'outputs/still.png', url: '/x.png', mediaType: 'image' }, item: {} },
      ])

    expect(added).toBe(2)
    expect(useShotStripStore.getState().shots.map((item) => item.path)).toEqual([
      'outputs/a/01.mp4',
      'outputs/b/01.mp4',
      'outputs/c/01.mp4',
    ])
  })

  it('replaceWithShot clears shots and draft; removeShot falls back to collapsed on an empty chain', () => {
    useShotStripStore.getState().openWithShot(entryOf('outputs/a/01.mp4'))
    useShotStripStore.getState().setDraft({
      number: 2,
      url: '/frame.png',
      framePath: 'outputs/frames/last.png',
      status: 'draft',
    })
    useShotStripStore.getState().replaceWithShot(entryOf('outputs/z/01.mp4'))

    expect(useShotStripStore.getState().shots.map((item) => item.path)).toEqual(['outputs/z/01.mp4'])
    expect(useShotStripStore.getState().draft).toBeNull()

    useShotStripStore.getState().removeShot('outputs/z/01.mp4')
    expect(useShotStripStore.getState().shots).toHaveLength(0)
    expect(useShotStripStore.getState().open).toBe(false)
  })

  it('normalizes jobId on the strip draft so a generating card can find its job again', () => {
    useShotStripStore.getState().setDraft({
      number: 2,
      url: '/frame.png',
      framePath: 'outputs/frames/last.png',
      status: 'generating',
      jobId: 'job-123',
    })
    expect(useShotStripStore.getState().draft).toMatchObject({ status: 'generating', jobId: 'job-123' })

    // 无 jobId 的草稿仍按普通草稿处理。
    useShotStripStore.getState().setDraft({
      number: 3,
      url: '/frame-2.png',
      framePath: 'outputs/frames/last-2.png',
      status: 'draft',
    })
    expect(useShotStripStore.getState().draft?.jobId).toBeUndefined()
  })

  it('moveShot reorders immutably and closeAndClear resets the whole workbench', () => {
    useShotStripStore.getState().openWithShot(entryOf('outputs/a/01.mp4'))
    useShotStripStore.getState().addShots([entryOf('outputs/b/01.mp4')])
    const before = useShotStripStore.getState().shots
    useShotStripStore.getState().moveShot(0, 1)
    const after = useShotStripStore.getState().shots

    expect(after.map((item) => item.path)).toEqual(['outputs/b/01.mp4', 'outputs/a/01.mp4'])
    expect(before.map((item) => item.path)).toEqual(['outputs/a/01.mp4', 'outputs/b/01.mp4'])

    useShotStripStore.getState().setSequentialPlaying(true)
    useShotStripStore.getState().closeAndClear()
    const state = useShotStripStore.getState()
    expect(state.open).toBe(false)
    expect(state.shots).toEqual([])
    expect(state.draft).toBeNull()
    expect(state.sequentialPlaying).toBe(false)
  })
})

describe('ShotStrip draft card vs. the submitted job', () => {
  const framePath = 'outputs/frames/last.png'
  const frameRef = { path: framePath, url: `/api/file?path=${framePath}` }
  const runningJob = { id: 'job-77', status: 'running', mediaType: 'video', params: { prompt: 'push in' } }

  it('returns to the waiting monitor instead of clearing the first frame when the generating card is clicked', () => {
    useShotStripStore.getState().openWithShot(entryOf('outputs/a/01.mp4'))
    useShotStripStore.getState().setDraft({
      number: 2,
      url: frameRef.url,
      framePath,
      status: 'generating',
      jobId: 'job-77',
    })

    const { container, form, library, actions } = renderStage({
      references: [],
      mode: 'work',
      pendingJobs: [runningJob],
      blankDraft: { form: { mediaType: 'video', references: [frameRef] }, editing: false },
      selected: {
        image: { path: 'outputs/old/01.mp4', url: '/api/file?path=outputs/old/01.mp4', mediaType: 'video' },
        item: { prompt: 'older shot' },
      },
    })

    const card = container.querySelector('.ofs-shot-card.is-draft .ofs-shot-thumb-btn') as Element
    expect(card).not.toBeNull()
    fireEvent.click(card)

    // 生成中：回到等待态（任务聚焦），绝不清空首帧重开草稿。
    expect(library.markNewDraftSubmitted).toHaveBeenCalledWith('job-77')
    expect(form.reopenBlankDraft).toHaveBeenCalled()
    expect(actions.focusNewDraft).not.toHaveBeenCalled()
    // 卡片仍留在接力条上，没有被自动清理 effect 静默销毁。
    expect(container.querySelector('.ofs-shot-card.is-draft')).not.toBeNull()
    expect(useShotStripStore.getState().draft?.framePath).toBe(framePath)
  })

  it('keeps a generating strip draft alive while the user previews an older work', () => {
    useShotStripStore.getState().openWithShot(entryOf('outputs/a/01.mp4'))
    useShotStripStore.getState().setDraft({
      number: 2,
      url: frameRef.url,
      framePath,
      status: 'generating',
      jobId: 'job-77',
    })
    const older = {
      image: { path: 'outputs/old/01.mp4', url: '/api/file?path=outputs/old/01.mp4', mediaType: 'video' },
      item: { prompt: 'older shot' },
    }

    renderStage({
      references: [],
      mode: 'work',
      pendingJobs: [runningJob],
      blankDraft: { form: { mediaType: 'video', references: [] }, editing: false },
      selected: older,
    })

    expect(useShotStripStore.getState().draft?.jobId).toBe('job-77')
    expect(useShotStripStore.getState().draft?.framePath).toBe(framePath)
  })

  it('keeps a failed job pinned to the strip so switching works does not drop it', () => {
    useShotStripStore.getState().openWithShot(entryOf('outputs/a/01.mp4'))
    useShotStripStore.getState().setDraft({
      number: 2,
      url: frameRef.url,
      framePath,
      status: 'draft',
      pinned: true,
    })
    const older = {
      image: { path: 'outputs/old/01.mp4', url: '/api/file?path=outputs/old/01.mp4', mediaType: 'video' },
      item: { prompt: 'older shot' },
    }

    const { container } = renderStage({
      references: [],
      mode: 'work',
      blankDraft: { form: { mediaType: 'video', references: [] }, editing: false },
      selected: older,
    })

    expect(useShotStripStore.getState().draft?.pinned).toBe(true)
    expect(useShotStripStore.getState().draft?.framePath).toBe(framePath)
    expect(container.querySelector('.ofs-shot-card.is-draft')).not.toBeNull()
  })

  it('switches workspace back to new_draft when clicking a draft-state strip card from work mode', () => {
    useShotStripStore.getState().openWithShot(entryOf('outputs/a/01.mp4'))
    useShotStripStore.getState().setDraft({
      number: 2,
      url: frameRef.url,
      framePath,
      status: 'draft',
      pinned: true,
    })

    const { container, form, library } = renderStage({
      references: [],
      mode: 'work',
      blankDraft: { form: { mediaType: 'video', references: [frameRef] }, editing: false },
      selected: {
        image: { path: 'outputs/a/01.mp4', url: '/api/file?path=outputs/a/01.mp4', mediaType: 'video' },
        item: { prompt: 'shot 1' },
      },
    })

    const card = container.querySelector('.ofs-shot-card.is-draft .ofs-shot-thumb-btn') as Element
    expect(card).not.toBeNull()
    fireEvent.click(card)

    expect(form.reopenBlankDraft).toHaveBeenCalled()
    expect(library.focusDraft).toHaveBeenCalled()
  })

  it('releases the strip draft when its job finishes even if blankDraft was overwritten by another draft', () => {
    useShotStripStore.getState().openWithShot(entryOf('outputs/a/01.mp4'))
    useShotStripStore.getState().setDraft({
      number: 2,
      url: frameRef.url,
      framePath,
      status: 'generating',
      jobId: 'job-77',
    })

    const settleSubmittedDraft = vi.fn(() => null)
    renderHook(() =>
      useStudioDraftSync({
        t,
        ui: { view: 'studio', panelMode: 'form', showToast: vi.fn() },
        form: {
          form: { prompt: 'unrelated new draft' },
          cleanBaseline: '',
          origin: null,
          workFormDrafts: {},
          blankDraft: { form: { prompt: 'unrelated new draft' }, editing: true },
          dirty: false,
          draftEditing: false,
          settleSubmittedDraft,
          clearWorkDraft: vi.fn(),
        },
        chat: { draft: '' },
        library: {
          workspaceMode: 'new_draft',
          selectedPath: '',
          newDraftExplicit: true,
          newDraftJobId: '',
          completedDraft: null,
          selected: null,
          items: [],
        },
        imageTool: { workDrafts: {}, clearWorkDraft: vi.fn(), workDraftSummary: vi.fn() },
        presets: [],
        jobs: [{ id: 'job-77', status: 'failed' }],
        entryByPath: vi.fn(),
      }),
    )

    expect(settleSubmittedDraft).toHaveBeenCalledWith('job-77', 'failed')
    const settled = useShotStripStore.getState().draft
    expect(settled?.status).toBe('draft')
    expect(settled?.jobId).toBeUndefined()
    expect(settled?.pinned).toBe(true)
    expect(settled?.framePath).toBe(framePath)
  })
})

describe('Filmstrip entry card', () => {
  function renderFilmstrip(newDraftCard: Record<string, unknown>, actions: Record<string, any> = {}) {
    const noop = vi.fn()
    return renderWithQuery(
      <Filmstrip
        t={(key: string) => key}
        ui={{ setView: vi.fn() }}
        compute={{
          pendingJobs: [],
          sessionState: 'ready',
          startSession: noop,
          status: { stopped: false },
          cancelJob: noop,
          cancellingIds: [],
          presets: [],
        }}
        library={{
          workspaceMode: 'new_draft',
          items: [],
          lineage: { roots: [], byPath: {} },
          workDrafts: {},
          newDraftCard,
          historyLoading: false,
          hasMore: false,
          selected: null,
          selectImage: noop,
        }}
        actions={{ focusNewDraft: noop, discardBlankDraft: noop, ...actions }}
        showPendingJobs={false}
      />,
    )
  }

  it('renders exactly one entry card and offers a discard button for an unsent draft', () => {
    const discardBlankDraft = vi.fn()
    const { container } = renderFilmstrip(
      {
        explicit: true,
        pending: false,
        mediaType: 'image',
        width: 1024,
        height: 1024,
        prompt: 'neon alley',
        discardable: true,
      },
      { discardBlankDraft },
    )

    expect(container.querySelectorAll('.ofs-draft-card')).toHaveLength(1)
    const dismiss = container.querySelector('.ofs-draft-dismiss') as Element
    expect(dismiss).not.toBeNull()
    fireEvent.click(dismiss)
    expect(discardBlankDraft).toHaveBeenCalledTimes(1)
  })

  it('hides the discard button and the unsent-draft state while its job is in flight', () => {
    const discardBlankDraft = vi.fn()
    const { container } = renderFilmstrip({
      explicit: true,
      pending: false,
      mediaType: 'video',
      width: 1280,
      height: 720,
      prompt: '',
      draft: false,
      discardable: false,
    }, { discardBlankDraft })

    expect(container.querySelectorAll('.ofs-draft-card')).toHaveLength(1)
    expect(container.querySelector('.ofs-draft-dismiss')).toBeNull()
    expect(container.querySelector('.ofs-draft-card')?.textContent).not.toContain('studio.filmstrip.draftUnsaved')
  })
})

describe('DraftCard entry card', () => {
  const labels = {
    title: '新建绘图',
    hint: '新建绘图',
    active: '正在填写新画布',
    pending: '已提交，等待出图',
    ratio: '{width} × {height}',
    unsaved: '未提交草稿',
    from: '源自此图',
    fromPrompt: '源自：{prompt}',
    video: '视频',
  }

  it('shows the first-frame thumbnail with a video badge and the video spec label', () => {
    const { container } = renderWithQuery(
      <DraftCard
        labels={labels}
        width={1280}
        height={720}
        mediaType="video"
        thumbnailUrl="/api/file?path=outputs/frames/last.png"
        thumbnailName="last.png"
        specLabel="16:9 · 480p"
        ratioHint="16:9"
        prompt="camera slowly pushes in"
        draft
      />,
    )

    const thumb = container.querySelector('.ofs-draft-thumb img') as HTMLImageElement
    expect(thumb).not.toBeNull()
    expect(thumb.getAttribute('src')).toBe('/api/file?path=outputs/frames/last.png')
    expect(container.querySelector('.ofs-draft-media')?.textContent).toBe('视频')
    // 视频规格透传，不再退化成像素尺寸。
    expect(container.querySelector('.ofs-draft-meta')?.textContent).toContain('16:9 · 480p')
    expect(container.querySelector('.ofs-draft-meta')?.textContent).not.toContain('1280')
  })

  it('falls back to a single-line prompt summary when there is no thumbnail', () => {
    const { container } = renderWithQuery(
      <DraftCard
        labels={labels}
        width={1024}
        height={1024}
        prompt={'neon alley,\n  rain   and steam'}
        draft
      />,
    )

    expect(container.querySelector('.ofs-draft-thumb')).toBeNull()
    const state = container.querySelector('.ofs-draft-state')
    expect(state?.textContent).toBe('neon alley, rain and steam')
  })
})
