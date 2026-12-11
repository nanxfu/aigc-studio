import { fireEvent, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { renderWithQuery } from '../../test/render-with-query.tsx'
import { useAttributionStore } from '../studio/editor/attributionStore.ts'
import { Stage } from '../studio/Stage.jsx'

const api = vi.hoisted(() => ({
  fetchOutputAttribution: vi.fn(),
  evaluateOutputPrompt: vi.fn(),
}))

vi.mock('../api/core.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/core.ts')>()
  return {
    ...actual,
    fetchOutputAttribution: api.fetchOutputAttribution,
    evaluateOutputPrompt: api.evaluateOutputPrompt,
  }
})

afterEach(() => {
  api.fetchOutputAttribution.mockReset()
  api.evaluateOutputPrompt.mockReset()
  useAttributionStore.getState().reset()
})

function aborted(signal?: AbortSignal) {
  return new Promise((_, reject) => {
    const rejectNow = () => reject(new DOMException('aborted', 'AbortError'))
    if (signal?.aborted) {
      rejectNow()
      return
    }
    signal?.addEventListener('abort', rejectNow, { once: true })
  })
}

function stageElement(path: string) {
  const selected = {
    image: {
      path,
      url: `/api/file?path=${path}`,
      file: path.split('/').pop(),
      width: 1024,
      height: 1024,
      mediaType: 'image',
    },
    item: { prompt: 'a quiet room, rain on glass' },
  }
  const t = (key: string) => `t:${key}`
  const ui = {
    view: 'studio',
    panelMode: 'form',
    zoom: false,
    setZoom: vi.fn(),
    copyPath: vi.fn(),
    compareOpen: false,
    setCompareOpen: vi.fn(),
    notify: vi.fn(),
    showToast: vi.fn(),
    fail: vi.fn(),
  }
  const compute = {
    activeJob: null,
    pendingJobs: [],
    sessionState: 'ready',
    presets: [],
    provider: 'local-gpu',
    status: { stopped: false },
  }
  const form = {
    form: { width: 1360, height: 760, presetId: 'sdxl-lightning', references: [] },
    ratioId: '16:9',
    useInspiration: vi.fn(),
    applyInspirationItem: vi.fn(),
    draftView: null,
  }
  const library = {
    workspaceMode: 'work',
    newDraftJobId: '',
    newDraftCard: { active: false, explicit: false, pending: false },
    selected,
    gallery: [selected],
    items: [],
    isFavorite: () => false,
    toggleFavorite: vi.fn(),
  }
  return (
    <Stage
      t={t}
      ui={ui}
      compute={compute}
      form={form}
      library={library}
      imageTool={{ activeTool: null, editorOpen: false, target: null }}
      actions={{
        openImageTool: vi.fn(),
        reroll: vi.fn(),
        useAsReference: vi.fn(),
        previewWork: vi.fn(),
      }}
    />
  )
}

function renderStage(path: string) {
  return renderWithQuery(stageElement(path))
}

function pendingAttribution() {
  let signal: AbortSignal | undefined
  const wait = (nextSignal?: AbortSignal) => {
    signal = nextSignal
    return aborted(nextSignal)
  }
  api.fetchOutputAttribution.mockImplementation((_path: string, next?: AbortSignal) => wait(next))
  api.evaluateOutputPrompt.mockImplementation(({ signal: next }: { signal?: AbortSignal }) => wait(next))
  return () => signal
}

describe('Stage prompt attribution', () => {
  it('keeps the attribution button disabled while the request is in flight', async () => {
    const signalOf = pendingAttribution()
    const { getByLabelText } = renderStage('outputs/source.png')

    fireEvent.click(getByLabelText('t:studio.attribution.inspect'))
    await waitFor(() =>
      expect(getByLabelText('t:studio.attribution.evaluating')).toBeDisabled(),
    )
    fireEvent.click(getByLabelText('t:studio.attribution.evaluating'))

    expect(api.fetchOutputAttribution).toHaveBeenCalledTimes(1)
    expect(api.evaluateOutputPrompt).toHaveBeenCalledTimes(1)
    expect(signalOf()?.aborted).toBe(false)
  })

  it('aborts the in-flight requests when the selected image changes', async () => {
    const signalOf = pendingAttribution()
    const view = renderStage('outputs/source.png')

    fireEvent.click(view.getByLabelText('t:studio.attribution.inspect'))
    await waitFor(() => expect(signalOf()).toBeTruthy())

    view.rerender(stageElement('outputs/next.png'))
    await waitFor(() => expect(signalOf()?.aborted).toBe(true))
    await waitFor(() => expect(view.getByLabelText('t:studio.attribution.inspect')).toBeEnabled())
    expect(api.fetchOutputAttribution).toHaveBeenCalledTimes(1)
  })

  it('offers an explicit cancel that aborts immediately', async () => {
    const signalOf = pendingAttribution()
    const { getByLabelText } = renderStage('outputs/source.png')

    fireEvent.click(getByLabelText('t:studio.attribution.inspect'))
    const cancel = await waitFor(() => getByLabelText('t:studio.attribution.cancel'))
    fireEvent.click(cancel)

    expect(signalOf()?.aborted).toBe(true)
    await waitFor(() =>
      expect(getByLabelText('t:studio.attribution.inspect')).toBeEnabled(),
    )
  })

  it('shows HUD pill in inspect mode, keeps left-click zoom, and supports hover preview + Alt+click pick', async () => {
    const mapTopLeft = new Uint8Array(64 * 64)
    const mapBottomRight = new Uint8Array(64 * 64)
    mapTopLeft[0] = 240
    mapBottomRight[63 * 64 + 63] = 220
    const toB64 = (arr: Uint8Array) => Buffer.from(arr).toString('base64')

    useAttributionStore.getState().setInspectResult({
      imagePath: 'outputs/source.png',
      sourcePrompt: 'a quiet room, rain on glass',
      attribution: {
        v: 1,
        method: 'daam',
        grid: 64,
        width: 1024,
        height: 1024,
        stepsUsed: 20,
        prompt: 'a quiet room, rain on glass',
        tokens: [
          { text: 'a quiet room', from: 0, to: 12, peak: 0.94, map: toB64(mapTopLeft) },
          { text: 'rain on glass', from: 14, to: 27, peak: 0.72, map: toB64(mapBottomRight) },
        ],
      },
      postAnnotations: [],
      mode: 'whitebox_only',
      inspectMode: true,
    })

    const uiSetZoom = vi.fn()
    const baseEl = stageElement('outputs/source.png')
    const elWithZoom = {
      ...baseEl,
      props: {
        ...baseEl.props,
        ui: { ...baseEl.props.ui, setZoom: uiSetZoom },
      },
    }
    const { container } = renderWithQuery(elWithZoom)

    // 默认高亮最高 peak 词并立即显示悬浮胶囊
    const hud = container.querySelector('.ofs-attribution-hud') as HTMLButtonElement
    expect(hud).not.toBeNull()
    expect(hud.textContent).toContain('a quiet room')
    expect(hud.textContent).toContain('0.94')

    // 普通左键点击仍触发放大，不被归因叠层劫持
    const printImg = container.querySelector('.ofs-image') as HTMLImageElement
    const printBox = container.querySelector('.ofs-print') as HTMLDivElement
    const openBtn = container.querySelector('.ofs-print-open') as HTMLButtonElement
    expect(openBtn).not.toBeNull()
    const mockRect = {
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect
    printImg.getBoundingClientRect = () => mockRect
    openBtn.getBoundingClientRect = () => mockRect
    fireEvent.click(openBtn)
    expect(uiSetZoom).toHaveBeenCalledWith(true)

    // Alt+点击不触发放大，改为反向定位像素对应的提示词区间
    uiSetZoom.mockClear()
    fireEvent.click(openBtn, { altKey: true, clientX: 99, clientY: 99 })
    expect(uiSetZoom).not.toHaveBeenCalled()
    expect(useAttributionStore.getState().pickedSpan).toMatchObject({ from: 14, to: 27 })
    expect(container.querySelector('.ofs-attribution-hud')?.textContent).toContain('rain on glass')

    // 点击悬浮胶囊也可定位左侧提示词且不触发放大
    fireEvent.click(container.querySelector('.ofs-attribution-hud') as HTMLButtonElement)
    expect(uiSetZoom).not.toHaveBeenCalled()
    expect(useAttributionStore.getState().pickedSpan?.seq).toBe(2)

    // Hover 预览切换，离开画布后恢复到 hover 前的选中词
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0)
        return 1
      })
    try {
      fireEvent.pointerEnter(printBox)
      fireEvent.pointerMove(printBox, { clientX: 1, clientY: 1 })
      expect(useAttributionStore.getState().activeTokenIndex).toBe(0)
      fireEvent.pointerLeave(printBox)
      expect(useAttributionStore.getState().activeTokenIndex).toBe(1)

      // 点击从句条中的芯片应锁定该词热力图，鼠标移动不再劫持，且关闭再开直接复用缓存
      const chips = container.querySelectorAll('.ofs-attribution-chip')
      expect(chips).toHaveLength(2)
      fireEvent.click(chips[1] as HTMLButtonElement)
      expect(useAttributionStore.getState().lockedTokenIndex).toBe(1)
      fireEvent.pointerMove(printBox, { clientX: 1, clientY: 1 })
      expect(useAttributionStore.getState().activeTokenIndex).toBe(1)

      // 关闭再重新打开检视模式，复用已加载的同图归因结果，不再重复请求 API
      const toggleBtn = container.querySelector('.ofs-figure-tools button[aria-pressed]') as HTMLButtonElement
      fireEvent.click(toggleBtn)
      expect(useAttributionStore.getState().inspectMode).toBe(false)
      fireEvent.click(toggleBtn)
      expect(useAttributionStore.getState().inspectMode).toBe(true)
      expect(api.evaluateOutputPrompt).not.toHaveBeenCalled()
    } finally {
      rafSpy.mockRestore()
    }
  })
})
