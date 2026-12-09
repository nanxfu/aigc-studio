import { fireEvent } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithQuery } from '../../test/render-with-query.tsx'
import { Stage } from '../studio/Stage.jsx'
import { ShotStrip } from '../studio/stage/ShotStrip.jsx'

const t = (key: string, vars?: Record<string, unknown>) =>
  vars ? `${key} ${JSON.stringify(vars)}` : key

beforeEach(() => {
  // jsdom 没实现 scrollTo；灵感墙挂载后会调用一次。
  Element.prototype.scrollTo = vi.fn()
})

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
    entry: { image: { path, url: `/api/file?path=${path}`, mediaType: 'video' }, item: {} },
  }
}

function stripProps(overrides: Record<string, unknown> = {}) {
  return {
    t,
    shots: [],
    activePath: '',
    currentInStrip: true,
    sequentialPlaying: false,
    extendBusy: false,
    concatBusy: false,
    draft: null,
    onExtend: vi.fn(),
    onAddCurrent: vi.fn(),
    onSelectShot: vi.fn(),
    onMoveShot: vi.fn(),
    onRemoveShot: vi.fn(),
    onRerollShot: vi.fn(),
    onOpenDraft: vi.fn(),
    onDismissDraft: vi.fn(),
    onToggleSequential: vi.fn(),
    onConcat: vi.fn(),
    ...overrides,
  }
}

function renderStage({ references, mode = 'new_draft' }: { references: any[]; mode?: string }) {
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
  }
  const library = {
    workspaceMode: mode,
    newDraftJobId: '',
    newDraftCard: { explicit: true, pending: false },
    selected: null,
    gallery: [
      { image: { path: 'outputs/source.png', url: '/api/file?path=outputs/source.png' }, item: {} },
    ],
    items: [],
    isFavorite: () => false,
    toggleFavorite: vi.fn(),
  }
  const actions = {
    previewWork: vi.fn(),
    reroll: vi.fn(),
    focusNewDraft: vi.fn(),
    openImageTool: vi.fn(),
  }

  return renderWithQuery(
    <Stage
      t={t}
      ui={ui}
      compute={{ activeJob: null, pendingJobs: [], presets: [], provider: 'local-gpu', status: { stopped: false } }}
      form={form}
      library={library}
      imageTool={{ activeTool: null, editorOpen: false, target: null }}
      actions={actions}
    />,
  )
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
  })
})

describe('ShotStrip self-explaining states', () => {
  it('empty strip explains what the strip is for', () => {
    const { container } = renderWithQuery(<ShotStrip {...stripProps()} />)
    expect(container.textContent).toContain('studio.video.stripIntro')
    expect(container.querySelector('.ofs-shot-slot')).toBeNull()
  })

  it('single shot shows a clickable next-slot and no reorder arrows', () => {
    const onExtend = vi.fn()
    const { container } = renderWithQuery(
      <ShotStrip {...stripProps({ shots: [shot('outputs/a/01.mp4')], onExtend })} />,
    )

    expect(container.textContent).toContain('studio.video.stripUnlockHint')
    expect(container.textContent).toContain('studio.video.extendNext')
    const slot = container.querySelector('.ofs-shot-slot')
    expect(slot).not.toBeNull()
    expect(container.querySelectorAll('.ofs-shot-card-controls .ofs-shot-mini').length).toBe(2)
    expect(container.textContent).not.toContain('studio.video.moveLeft')

    fireEvent.click(slot as Element)
    expect(onExtend).toHaveBeenCalledTimes(1)
  })

  it('two shots unlock sequencing, concat and reorder arrows', () => {
    const { container } = renderWithQuery(
      <ShotStrip {...stripProps({ shots: [shot('outputs/a/01.mp4'), shot('outputs/b/01.mp4')] })} />,
    )

    expect(container.textContent).toContain('studio.video.previewAll')
    expect(container.textContent).toContain('studio.video.concatExport')
    const firstCard = container.querySelector('.ofs-shot-card')
    const miniTitles = [...(firstCard?.querySelectorAll('.ofs-shot-mini') ?? [])].map((node) =>
      node.getAttribute('title'),
    )
    expect(miniTitles).toContain('studio.video.moveLeft')
    expect(miniTitles).toContain('studio.video.moveRight')
    expect(container.querySelector('.ofs-shot-slot')).toBeNull()
  })

  it('draft card sits at the strip tail and reopens the draft', () => {
    const onOpenDraft = vi.fn()
    const onDismissDraft = vi.fn()
    const { container } = renderWithQuery(
      <ShotStrip
        {...stripProps({
          shots: [shot('outputs/a/01.mp4')],
          draft: { number: 2, url: '/api/file?path=outputs/frames/last.png', status: 'draft' },
          onOpenDraft,
          onDismissDraft,
        })}
      />,
    )

    const card = container.querySelector('.ofs-shot-card.is-draft')
    expect(card).not.toBeNull()
    expect(card?.querySelector('.ofs-shot-index')?.textContent).toBe('#2')
    expect(card?.textContent).toContain('studio.video.draftBadge')
    expect(container.querySelector('.ofs-shot-slot')).toBeNull()
    expect(container.querySelectorAll('.ofs-shot-arrow').length).toBe(1)

    // 有草稿卡时头部主按钮切为「继续编辑草稿」，避免与底栏草稿卡形成双主入口竞争。
    const primary = container.querySelector('.ofs-shot-btn.is-primary')
    expect(primary?.textContent).toContain('studio.video.resumeDraft')
    expect(container.textContent).not.toContain('studio.video.extendNext')
    fireEvent.click(primary as Element)
    expect(onOpenDraft).toHaveBeenCalledTimes(1)

    fireEvent.click(card?.querySelector('.ofs-shot-thumb-btn') as Element)
    expect(onOpenDraft).toHaveBeenCalledTimes(2)
  })

  it('draft mode hides the extend action so the strip stays a chain view', () => {
    const { container } = renderWithQuery(
      <ShotStrip
        {...stripProps({
          shots: [shot('outputs/a/01.mp4')],
          draft: { number: 2, url: '/api/file?path=outputs/frames/last.png', status: 'draft' },
          mode: 'draft',
        })}
      />,
    )

    expect(container.textContent).not.toContain('studio.video.extendNext')
    expect(container.querySelector('.ofs-shot-card.is-draft')).not.toBeNull()
  })
})
