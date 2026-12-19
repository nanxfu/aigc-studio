import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WORKSHOP } from '../../shared/contract.js'
import { renderWithQuery } from '../../test/render-with-query.tsx'
import { fallbackTranslate } from '../i18n.js'
import { normalizeParallaxShift, parallaxPose, resetSpatialModeParams, spatialPreviewIsActive } from '../studio/workshop/spatialPreview.js'
import { Workshop } from '../studio/workshop/Workshop.jsx'
import { WorkshopNumberInput } from '../studio/workshop/WorkshopParams.jsx'
import { WorkshopStage } from '../studio/workshop/WorkshopStage.jsx'
import { WorkshopWorksCard } from '../studio/workshop/WorkshopWorksCard.jsx'
import {
  buildVersionList,
  findTrackedWorkshopJob,
  workshopReducer,
} from '../studio/workshop/workshopState.js'

const t = fallbackTranslate('zh')

function makeWorkEntry(path: string, overrides: Record<string, unknown> = {}) {
  const file = path.split('/').pop() || 'work.png'
  return {
    image: {
      path,
      file,
      url: `/api/file?path=${encodeURIComponent(path)}`,
      width: 512,
      height: 512,
    },
    item: {
      jobId: `job_${file}`,
      createdAt: '2026-12-01T10:00:00.000Z',
      channels: [],
      ...overrides,
    },
  }
}

function makeTestPixels(width = 8, height = 8) {
  return {
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4).fill(180),
  }
}

function workshopProps(overrides: Record<string, unknown> = {}) {
  return {
    t,
    ui: { showToast: vi.fn(), setView: vi.fn() },
    compute: {
      workspace: { current: 'work' },
      presets: [],
      hardware: null,
      focusedJob: null,
      activeJob: null,
      lastJob: null,
      jobs: [],
    },
    library: { gallery: [], lineage: null },
    actions: {},
    initialEntry: null,
    initialTool: 'pixel-snap',
    launchRequest: {},
    ...overrides,
  }
}

describe('Workshop polish — Stage 1', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('does not render disabled play or tile-toggle dead buttons in non-applicable tools', () => {
    const view = render(
      <WorkshopStage
        t={t}
        tool="pixel-snap"
        preview={{ type: 'image', url: '/a.png' }}
        repeat={1}
        playing={false}
        canPlay={false}
        onTogglePlay={vi.fn()}
        channelList={[]}
        activeChannel="source"
        onChannel={vi.fn()}
        tilePreview={false}
        canTile={false}
        onToggleTilePreview={vi.fn()}
      />,
    )
    expect(view.container.querySelector('.ofs-workshop-play')).toBeNull()
    expect(view.container.querySelector('.ofs-workshop-tile-toggle')).toBeNull()

    view.rerender(
      <WorkshopStage
        t={t}
        tool="tile"
        preview={{ type: 'image', url: '/a.png' }}
        repeat={2}
        playing={false}
        canPlay={false}
        onTogglePlay={vi.fn()}
        channelList={[]}
        activeChannel="source"
        onChannel={vi.fn()}
        tilePreview
        canTile
        onToggleTilePreview={vi.fn()}
      />,
    )
    expect(view.container.querySelector('.ofs-workshop-play')).toBeNull()
    expect(view.container.querySelector('.ofs-workshop-tile-toggle')).not.toBeNull()
  })

  it('allows empty/intermediate values in WorkshopNumberInput and clamps on blur, Enter, and Arrow keys', () => {
    const onCommit = vi.fn()
    render(
      <label>
        <span>Colors</span>
        <WorkshopNumberInput value={16} min={2} max={64} onCommit={onCommit} />
      </label>,
    )
    const input = screen.getByRole('spinbutton', { name: 'Colors' }) as HTMLInputElement

    // Backspace clearing keeps empty string without snapping back to min=2.
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    expect(input.value).toBe('')
    expect(onCommit).not.toHaveBeenCalled()

    // Typing '1' (below min=2) holds intermediate draft without snapping.
    fireEvent.change(input, { target: { value: '1' } })
    expect(input.value).toBe('1')
    expect(onCommit).not.toHaveBeenCalled()

    // Typing '32' commits 32 cleanly.
    fireEvent.change(input, { target: { value: '32' } })
    expect(input.value).toBe('32')
    expect(onCommit).toHaveBeenLastCalledWith(32)

    // Typing out-of-range '999' then pressing Enter clamps to max=64.
    fireEvent.change(input, { target: { value: '999' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input.value).toBe('64')
    expect(onCommit).toHaveBeenLastCalledWith(64)

    // ArrowUp / ArrowDown step within bounds.
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(input.value).toBe('64')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input.value).toBe('63')
    expect(onCommit).toHaveBeenLastCalledWith(63)

    // Out-of-range low value clamps to min=2 on blur.
    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.blur(input)
    expect(input.value).toBe('2')
    expect(onCommit).toHaveBeenLastCalledWith(2)
  })

  it('resets only the active spatial mode without kicking dof/parallax back to fog or activating bypass', () => {
    const defaults = {
      depthFx: {
        mode: 'fog',
        preset: 'morning',
        color: '#dce8f5',
        density: 0.4,
        startDepth: 0.2,
        falloff: 1,
        groundBias: 0.3,
        horizon: 0.5,
        blend: 'screen',
        anchors: [],
        strokes: [],
        anchorMode: 'add',
        anchorRadius: 0.22,
        anchorStrength: 0.7,
        brushMode: false,
        brushRadius: 0.08,
        brushFeather: 0.65,
        focusX: 0.5,
        focusY: 0.5,
        aperture: 0.2,
        blur: 14,
        tiltShift: false,
        amplitude: 1.8,
        shiftX: 0,
        shiftY: 0,
        autoMotion: true,
      },
      relight: {
        tab: 'physical',
        lightX: 0.42,
        lightY: 0.3,
        lightZ: 0.42,
        intensity: 1.35,
        color: '#FFF4E0',
        rim: 0.7,
        ambient: 0.32,
        shadow: 0.85,
        spot: 0,
        gi: false,
      },
    }
    const modified = {
      depthFx: {
        ...defaults.depthFx,
        mode: 'dof',
        focusX: 0.8,
        focusY: 0.2,
        blur: 28,
        density: 0.9,
      },
      relight: {
        ...defaults.relight,
        tab: 'physical',
        lightX: 0.9,
        intensity: 2.2,
      },
    }
    const resetDof = resetSpatialModeParams(modified, defaults, 'depth-fx')
    expect(resetDof.depthFx.mode).toBe('dof')
    expect(resetDof.depthFx.focusX).toBe(0.5)
    expect(resetDof.depthFx.focusY).toBe(0.5)
    expect(resetDof.depthFx.blur).toBe(14)
    // Unrelated fog density is preserved when resetting dof.
    expect(resetDof.depthFx.density).toBe(0.9)

    // spatialPreviewIsActive stays active without spatialBypass.
    expect(
      spatialPreviewIsActive({
        tool: 'depth-fx',
        channel: 'source',
        showDepthPreview: false,
        depthMode: 'dof',
        relightTab: 'physical',
        legacyParallaxBlocked: false,
      }),
    ).toBe(true)
    // Legacy deformed parallax work with no distinct root image is blocked on source too.
    expect(
      spatialPreviewIsActive({
        tool: 'depth-fx',
        channel: 'source',
        showDepthPreview: false,
        depthMode: 'parallax',
        relightTab: 'physical',
        legacyParallaxBlocked: true,
      }),
    ).toBe(false)
  })

  it('keeps diagonal parallax motion coupled to the same amplitude budget', () => {
    const diagonal = normalizeParallaxShift(1, 1)
    expect(Math.hypot(diagonal.shiftX, diagonal.shiftY)).toBeCloseTo(1)
    expect(diagonal.shiftX).toBeCloseTo(1 / Math.sqrt(2))
    expect(diagonal.shiftY).toBeCloseTo(1 / Math.sqrt(2))

    const pose = parallaxPose({ mode: 'parallax', autoMotion: true, shiftX: 0.9, shiftY: 0.9 }, Math.PI / 2)
    expect(Math.hypot(pose.shiftX, pose.shiftY)).toBeLessThanOrEqual(1.000001)
    const paused = parallaxPose({ mode: 'parallax', autoMotion: false, shiftX: 0.3, shiftY: -0.2 }, Math.PI / 2)
    expect(paused.shiftX).toBeCloseTo(0.3, 6)
    expect(paused.shiftY).toBeCloseTo(-0.2, 6)
  })

  it('supports pure realtime parallax controls, auto-pause on drag/slider, hidden Apply/LDI gating, 3DGS card, and legacy blocking', async () => {
    const origin = makeWorkEntry('outputs/orig.png')
    const runSpatial3dgs = vi.fn()
    const view = renderWithQuery(
      <Workshop
        {...workshopProps({
          initialEntry: origin,
          initialTool: 'depth-fx',
          ui: { showToast: vi.fn(), setView: vi.fn(), experimental: { spatial3dgs: true } },
          actions: { runSpatial3dgs },
          testSourcePixels: makeTestPixels(),
          library: { gallery: [origin], lineage: null },
          initialParams: { depthFx: { mode: 'parallax' } },
        })}
      />,
    )

    // 深度未就绪前不展示修复边缘拉丝按钮
    expect(screen.queryByRole('button', { name: t('studio.workshop.depthFx.runLdi') })).toBeNull()
    // 无相机姿态分段控件
    expect(screen.queryByRole('group', { name: '相机姿态' })).toBeNull()
    // 3D 高斯视差在底部独立进阶区
    const card = view.container.querySelector('.ofs-workshop-3dgs-card')
    expect(card).not.toBeNull()
    expect(card?.textContent).toContain(t('studio.workshop.depthFx.3dgsTitle'))

    // 默认开启自动微动
    const motionBtn = view.container.querySelector('.ofs-workshop-parallax-motion') as HTMLButtonElement
    expect(motionBtn).toHaveAttribute('aria-pressed', 'true')
    expect(motionBtn.textContent).toContain(t('studio.workshop.depthFx.autoMotionOn'))

    // 拖动左右视角滑块自动暂停微动
    const shiftXSlider = screen.getByRole('slider', { name: t('studio.workshop.depthFx.shiftX') })
    fireEvent.change(shiftXSlider, { target: { value: '0.4' } })
    expect(motionBtn).toHaveAttribute('aria-pressed', 'false')

    // 点回正归零并显示静止引导文案
    const recenterBtn = view.container.querySelector('.ofs-workshop-parallax-recenter') as HTMLButtonElement
    fireEvent.click(recenterBtn)
    expect((shiftXSlider as HTMLInputElement).value).toBe('0')
    expect(screen.getByText(t('studio.workshop.depthFx.idleHint'))).toBeInTheDocument()

    // 重新开启自动微动，在画布上按下拖动应立刻暂停
    fireEvent.click(motionBtn)
    expect(motionBtn).toHaveAttribute('aria-pressed', 'true')
    const layer = view.container.querySelector('.ofs-workshop-spatial-layer') as HTMLElement
    vi.spyOn(layer, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => ({}),
    })
    fireEvent.pointerDown(layer, { button: 0, pointerId: 1, clientX: 50, clientY: 50 })
    expect(motionBtn).toHaveAttribute('aria-pressed', 'false')

    // 深度就绪时隐藏底部通用「应用」按钮并展示「修复边缘拉丝」及 208 MB 提示
    const withDepth = makeWorkEntry('outputs/depth-work.png', {
      channels: [{ role: 'depth', format: 'png', url: '/api/file?path=outputs/depth.png', testPixels: makeTestPixels() }],
    })
    view.rerender(
      <Workshop
        {...workshopProps({
          initialEntry: withDepth,
          initialTool: 'depth-fx',
          ui: { showToast: vi.fn(), setView: vi.fn(), experimental: { spatial3dgs: true } },
          actions: { runSpatial3dgs },
          testSourcePixels: makeTestPixels(),
          library: { gallery: [withDepth], lineage: null },
          initialParams: { depthFx: { mode: 'parallax' } },
        })}
      />,
    )
    await waitFor(() => {
      expect(screen.getByRole('button', { name: t('studio.workshop.depthFx.runLdi') })).toBeInTheDocument()
    })
    expect(screen.getByText(t('studio.workshop.depthFx.runLdiHint'))).toBeInTheDocument()
    expect(view.container.querySelector('.ofs-workshop-apply')).toBeNull()

    // 打开无原始父图的旧版 fixed 视差作品：显示提示并禁用实时视差交互层
    const orphanLegacy = makeWorkEntry('outputs/legacy-fixed.png', {
      workshop: true,
      workshopTool: 'depth-fx',
      workshopParams: { mode: 'parallax', cameraState: 'fixed', amplitude: 18, shiftX: -0.4, shiftY: 0.2 },
      channels: [{ role: 'depth', format: 'png', url: '/api/file?path=outputs/legacy-d.png', testPixels: makeTestPixels() }],
    })
    const legacyView = renderWithQuery(
      <Workshop
        {...workshopProps({
          initialEntry: orphanLegacy,
          initialTool: 'depth-fx',
          testSourcePixels: makeTestPixels(),
          library: { gallery: [orphanLegacy], lineage: null },
          initialParams: { depthFx: { mode: 'parallax' } },
        })}
      />,
    )
    expect(legacyView.container.querySelector('.ofs-workshop-parallax-warn')).not.toBeNull()
    expect(legacyView.container.querySelector('.ofs-workshop-spatial-layer')).toBeNull()

    // 打开带 rootImage 的旧版 fixed 视差作品：自动回溯未变形原图，不展示警告且不回填旧 amplitude: 18
    const rootedLegacy = makeWorkEntry('outputs/legacy-rooted.png', {
      workshop: true,
      workshopTool: 'depth-fx',
      rootImage: 'outputs/orig.png',
      sourceImage: 'outputs/orig.png',
      workshopParams: { mode: 'parallax', cameraState: 'fixed', amplitude: 18, shiftX: -0.4, shiftY: 0.2 },
      channels: [{ role: 'depth', format: 'png', url: '/api/file?path=outputs/legacy-r-d.png', testPixels: makeTestPixels() }],
    })
    const rootedView = renderWithQuery(
      <Workshop
        {...workshopProps({
          initialEntry: rootedLegacy,
          initialTool: 'depth-fx',
          testSourcePixels: makeTestPixels(),
          library: { gallery: [rootedLegacy, origin], lineage: null },
          initialParams: { depthFx: { mode: 'parallax' } },
        })}
      />,
    )
    expect(rootedView.container.querySelector('.ofs-workshop-parallax-warn')).toBeNull()
    expect(rootedView.container.querySelector('.ofs-workshop-spatial-layer')).not.toBeNull()
  })

  it('已补全背景时点击重新计算深度透传 ldi: true 保持增强态', async () => {
    const workLdi = makeWorkEntry('outputs/ldi-ready.png', {
      channels: [
        { role: 'depth', format: 'png', url: '/api/file?path=outputs/d.png', testPixels: makeTestPixels() },
        { role: 'bg_inpaint', format: 'png', url: '/api/file?path=outputs/bg.png', testPixels: makeTestPixels() },
        { role: 'bg_depth', format: 'png', url: '/api/file?path=outputs/bd.png', testPixels: makeTestPixels() },
        { role: 'fg_alpha', format: 'png', url: '/api/file?path=outputs/fa.png', testPixels: makeTestPixels() },
      ],
    })
    const runWorkshopOp = vi.fn().mockResolvedValue({ ok: true, jobId: 'job_depth_ldi' })
    renderWithQuery(
      <Workshop
        {...workshopProps({
          initialEntry: workLdi,
          initialTool: 'depth-fx',
          initialDepthExecution: 'cloud',
          actions: { runWorkshopOp },
          testSourcePixels: makeTestPixels(),
          library: { gallery: [workLdi], lineage: null },
          initialParams: { depthFx: { mode: 'parallax' } },
        })}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText(t('studio.workshop.depthFx.ldiReady'))).toBeInTheDocument()
    })
    expect(screen.getByText(t('studio.workshop.depthFx.recomputeKeepFillHint'))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: t('studio.workshop.depth.recompute') }))
    await waitFor(() => {
      expect(runWorkshopOp).toHaveBeenCalledWith(expect.objectContaining({
        op: 'depth',
        options: { ldi: true },
      }))
    })
  })

  it('clears fog anchors/strokes and resets focus when switching works', () => {
    const workA = makeWorkEntry('outputs/a.png')
    const workB = makeWorkEntry('outputs/b.png')
    const view = renderWithQuery(
      <Workshop
        {...workshopProps({
          initialEntry: workA,
          initialTool: 'depth-fx',
          testSourcePixels: makeTestPixels(),
          library: { gallery: [workA, workB], lineage: null },
          initialParams: {
            depthFx: {
              mode: 'fog',
              anchors: [{ x: 0.2, y: 0.3, radius: 0.2, feather: 0.75, mode: 'add', strength: 0.7 }],
              strokes: [{ x: 0.4, y: 0.5, radius: 0.08, feather: 0.65, mode: 'add', strength: 0.9 }],
              focusX: 0.85,
              focusY: 0.15,
            },
          },
        })}
      />,
    )

    expect(view.container.querySelectorAll('.ofs-workshop-spatial-anchor')).toHaveLength(1)

    const workButtons = view.container.querySelectorAll('.ofs-workshop-work')
    fireEvent.click(workButtons[1])

    expect(view.container.querySelectorAll('.ofs-workshop-spatial-anchor')).toHaveLength(0)

    // Switch to dof and check focus reset to 50% / 50%.
    fireEvent.click(screen.getByRole('button', { name: t('studio.workshop.depthFx.mode.dof') }))
    const focusEl = view.container.querySelector('.ofs-workshop-spatial-focus') as HTMLElement
    expect(focusEl.style.left).toBe('50%')
    expect(focusEl.style.top).toBe('50%')
  })

  it('disables PBR submit during opRunning and tracks submitted GPU job by jobId even when focusedJob changes', async () => {
    const workA = makeWorkEntry('outputs/a.png')
    const pbrResult = makeWorkEntry('outputs/a-pbr.png', {
      jobId: 'job_pbr_1',
      workshopTool: 'pbr',
      sourceImage: 'outputs/a.png',
      channels: [{ role: 'albedo', format: 'png', url: '/api/file?path=outputs/a-pbr.png' }],
    })
    const runWorkshopOp = vi.fn().mockResolvedValue({ ok: true, jobId: 'job_pbr_1' })

    const view = renderWithQuery(
      <Workshop
        {...workshopProps({
          initialEntry: workA,
          initialTool: 'pbr',
          initialPbrExecution: 'cloud',
          actions: { runWorkshopOp },
          library: { gallery: [workA], lineage: null },
          compute: {
            workspace: { current: 'work' },
            presets: [],
            hardware: null,
            focusedJob: { id: 'job_other', tool: 'pbr', status: 'running' },
            activeJob: { id: 'job_other', tool: 'pbr', status: 'running' },
            lastJob: null,
            jobs: [],
          },
        })}
      />,
    )

    const pbrBtn = view.container.querySelector('.ofs-workshop-run') as HTMLButtonElement
    expect(pbrBtn.disabled).toBe(true)
    expect(pbrBtn.textContent).toContain(t('studio.workshop.opBusy'))

    // Now allow submission with no active job.
    view.rerender(
      <Workshop
        {...workshopProps({
          initialEntry: workA,
          initialTool: 'pbr',
          initialPbrExecution: 'cloud',
          actions: { runWorkshopOp },
          library: { gallery: [workA], lineage: null },
        })}
      />,
    )

    const readyBtn = view.container.querySelector('.ofs-workshop-run') as HTMLButtonElement
    expect(readyBtn.disabled).toBe(false)
    await act(async () => {
      fireEvent.click(readyBtn)
    })
    expect(runWorkshopOp).toHaveBeenCalledTimes(1)

    // Complete job_pbr_1 in compute.lastJob while focusedJob is pointing at an unrelated generate job.
    const toastSpy = vi.fn()
    view.rerender(
      <Workshop
        {...workshopProps({
          ui: { showToast: toastSpy, setView: vi.fn() },
          initialEntry: workA,
          initialTool: 'pbr',
          initialPbrExecution: 'cloud',
          actions: { runWorkshopOp },
          library: { gallery: [pbrResult, workA], lineage: null },
          compute: {
            workspace: { current: 'work' },
            presets: [],
            hardware: null,
            focusedJob: { id: 'gen_99', tool: 'generate', status: 'running' },
            activeJob: { id: 'gen_99', tool: 'generate', status: 'running' },
            lastJob: { id: 'job_pbr_1', tool: 'pbr', status: 'done' },
            jobs: [],
          },
        })}
      />,
    )

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(t('studio.workshop.opDone'), 'success')
    })
    // GPU_JOB_SETTLED auto-selects pbrResult and does not leave a redundant openLatest button.
    expect(view.container.querySelector('.ofs-workshop-open-latest')).toBeNull()
    expect(
      findTrackedWorkshopJob(
        { lastJob: { id: 'job_pbr_1', status: 'done' }, jobs: [] },
        'job_pbr_1',
      )?.status,
    ).toBe('done')
  })

  it('clears latestSettledEntry on SELECT_WORK and sets it on GPU_JOB_SETTLED', () => {
    const workA = makeWorkEntry('outputs/a.png')
    const workB = makeWorkEntry('outputs/b.png')
    const settled = workshopReducer(
      {
        selected: workA,
        tool: 'pbr',
        channel: 'source',
        tilePreview: false,
        playing: false,
        compareSvg: false,
        studioHintDismissed: false,
        result: null,
        savedResult: null,
        latestSettledEntry: null,
        opDone: false,
        busy: '',
        status: '',
        pinnedTool: true,
        autoToolKey: '',
      },
      { type: 'GPU_JOB_SETTLED', entry: workB },
    )
    expect(settled.selected).toBe(workB)
    expect(settled.latestSettledEntry).toBe(workB)

    const switched = workshopReducer(settled, { type: 'SELECT_WORK', entry: workA })
    expect(switched.latestSettledEntry).toBeNull()
  })

  it('supports cancelling local cutout via AbortController', async () => {
    const workA = makeWorkEntry('outputs/a.png')
    let capturedSignal: AbortSignal | undefined
    const runLocalCutout = vi.fn(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = signal
          signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          })
        }),
    )

    const view = renderWithQuery(
      <Workshop
        {...workshopProps({
          initialEntry: workA,
          initialTool: 'cutout',
          initialCutoutTier: 'speed',
          runLocalCutout,
          library: { gallery: [workA], lineage: null },
        })}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: t('studio.workshop.runCutout') }))
    await waitFor(() => expect(runLocalCutout).toHaveBeenCalledTimes(1))
    expect(capturedSignal?.aborted).toBe(false)

    const cancelBtn = view.container.querySelector('.ofs-workshop-cutout-cancel') as HTMLButtonElement
    expect(cancelBtn).not.toBeNull()
    fireEvent.click(cancelBtn)

    await waitFor(() => {
      expect(capturedSignal?.aborted).toBe(true)
      expect(screen.getByText(t('studio.workshop.cutout.canceled'))).toBeInTheDocument()
    })
  })
})

describe('Workshop polish — Stage 2 & Stage 3', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders CompareSlider and disables spatialInteraction while comparing depth-fx', async () => {
    const workDepth = makeWorkEntry('outputs/scene-depth.png', {
      workshopTool: 'depth-fx',
      sourceImage: 'outputs/scene.png',
      channels: [
        { role: 'depthfx', format: 'png', url: '/api/file?path=outputs/scene-depthfx.png' },
        { role: 'depth', format: 'png', url: '/api/file?path=outputs/scene-d.png', testPixels: makeTestPixels() },
      ],
    })
    const origin = makeWorkEntry('outputs/scene.png')
    const view = renderWithQuery(
      <Workshop
        {...workshopProps({
          initialEntry: workDepth,
          initialTool: 'depth-fx',
          testSourcePixels: makeTestPixels(),
          library: { gallery: [workDepth, origin], lineage: null },
        })}
      />,
    )

    const compareBtn = await waitFor(() => {
      const btn = view.container.querySelector('.ofs-workshop-spatial-compare') as HTMLButtonElement | null
      expect(btn).not.toBeNull()
      return btn as HTMLButtonElement
    })
    expect(view.container.querySelector('.ofs-workshop-spatial-layer')).not.toBeNull()

    fireEvent.click(compareBtn)
    expect(compareBtn).toHaveAttribute('aria-pressed', 'true')
    expect(view.container.querySelector('.ofs-compare')).not.toBeNull()
    expect(view.container.querySelector('.ofs-workshop-spatial-layer')).toBeNull()
  })

  it('offers compare toggle for pixel-snap and tile previews', () => {
    const workSnap = makeWorkEntry('outputs/sprite-pixel.png', {
      workshopTool: 'pixel-snap',
      sourceImage: 'outputs/sprite.png',
      channels: [{ role: 'pixel', format: 'png', url: '/api/file?path=outputs/sprite-pixel.png' }],
    })
    const origin = makeWorkEntry('outputs/sprite.png')
    const view = renderWithQuery(
      <Workshop
        {...workshopProps({
          initialEntry: workSnap,
          initialTool: 'pixel-snap',
          library: { gallery: [workSnap, origin], lineage: null },
        })}
      />,
    )
    const compareBtn = view.container.querySelector('.ofs-workshop-spatial-compare') as HTMLButtonElement
    expect(compareBtn).not.toBeNull()
    fireEvent.click(compareBtn)
    expect(view.container.querySelector('.ofs-compare')).not.toBeNull()
  })

  it('supports zoom controls, wheel zoom, Space+drag pan without placing anchors, and accurate zoomed spatialPointOf', () => {
    const onPointer = vi.fn()
    const view = render(
      <WorkshopStage
        t={t}
        tool="depth-fx"
        preview={{ type: 'image', url: '/a.png' }}
        repeat={1}
        playing={false}
        canPlay={false}
        onTogglePlay={vi.fn()}
        channelList={[]}
        activeChannel="source"
        onChannel={vi.fn()}
        tilePreview={false}
        canTile={false}
        onToggleTilePreview={vi.fn()}
        spatialInteraction={{
          mode: 'dof',
          focusX: 0.5,
          focusY: 0.5,
          onPointer,
        }}
      />,
    )

    const zoomIn = screen.getByRole('button', { name: t('studio.stage.zoomIn') })
    const zoomOut = screen.getByRole('button', { name: t('studio.stage.zoomOut') })
    const readout = screen.getByRole('button', { name: t('studio.workshop.zoom.toggle') })
    expect(readout.textContent).toBe('100%')

    fireEvent.click(zoomIn)
    expect(readout.textContent).toBe('120%')

    // Space + drag pans without firing spatial onPointer.
    fireEvent.keyDown(window, { key: ' ' })
    const stage = view.container.querySelector('.ofs-workshop-canvas-stage') as HTMLElement
    fireEvent.pointerDown(stage, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 130, clientY: 120 })
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 130, clientY: 120 })
    fireEvent.keyUp(window, { key: ' ' })
    expect(onPointer).not.toHaveBeenCalled()

    // Spatial layer maps against its actual zoomed bounding rect.
    const layer = view.container.querySelector('.ofs-workshop-spatial-layer') as HTMLElement
    vi.spyOn(layer, 'getBoundingClientRect').mockReturnValue({
      left: 50,
      top: 40,
      width: 200,
      height: 100,
      right: 250,
      bottom: 140,
      x: 50,
      y: 40,
      toJSON: () => ({}),
    })
    fireEvent.pointerDown(layer, { button: 0, pointerId: 2, clientX: 150, clientY: 90 })
    expect(onPointer).toHaveBeenCalledWith({ x: 0.5, y: 0.5 }, 'down', undefined)

    // Fit resets zoom back to 100%.
    fireEvent.click(screen.getByRole('button', { name: t('studio.stage.fit') }))
    expect(readout.textContent).toBe('100%')

    fireEvent.click(zoomOut)
    expect(readout.textContent).toBe('83%')
  })

  it('imports dropped and pasted image files while ignoring paste inside text inputs', async () => {
    const workA = makeWorkEntry('outputs/a.png')
    const imported = makeWorkEntry('outputs/imported.png')
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/import')) {
        return new Response(JSON.stringify({ ok: true, entry: imported }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const originalFileReader = globalThis.FileReader
    class MockFileReader {
      result = ''
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsDataURL() {
        this.result = 'data:image/png;base64,iVBORw0KGgo='
        this.onload?.()
      }
    }
    globalThis.FileReader = MockFileReader as unknown as typeof FileReader

    try {
      const view = renderWithQuery(
        <Workshop
          {...workshopProps({
            initialEntry: workA,
            initialTool: 'pixel-snap',
            library: { gallery: [workA], lineage: null },
          })}
        />,
      )

      const file = new File(['png'], 'paste.png', { type: 'image/png' })
      const input = view.container.querySelector('input[type="number"]') as HTMLInputElement
      expect(input).not.toBeNull()

      // Paste inside numeric input must not import.
      fireEvent.paste(input, { clipboardData: { files: [file] } })
      expect(globalThis.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining('/api/import'),
        expect.anything(),
      )

      // Drop onto works card imports the file.
      const worksCard = view.container.querySelector('.ofs-workshop-works') as HTMLElement
      fireEvent.drop(worksCard, { dataTransfer: { types: ['Files'], files: [file] } })

      await waitFor(() => {
        expect(globalThis.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/api/import'),
          expect.objectContaining({ method: 'POST' }),
        )
      })
    } finally {
      globalThis.fetch = originalFetch
      globalThis.FileReader = originalFileReader
    }
  })

  it('renders version strip below the works grid and switches across same-role historical versions', () => {
    const v1 = makeWorkEntry('outputs/prop.png', { createdAt: '2026-12-01T10:00:00Z' })
    const v2 = makeWorkEntry('outputs/prop-cutout-1.png', {
      workshopTool: 'cutout',
      sourceImage: 'outputs/prop.png',
      createdAt: '2026-12-01T10:01:00Z',
    })
    const v3 = makeWorkEntry('outputs/prop-cutout-2.png', {
      workshopTool: 'cutout',
      sourceImage: 'outputs/prop.png',
      createdAt: '2026-12-01T10:02:00Z',
    })
    const activeGroup = { rootKey: 'outputs/prop.png', latest: v3, entries: [v3, v2, v1], versionCount: 3 }
    const versions = buildVersionList(activeGroup, t)
    expect(versions.map((v) => v.version)).toEqual([1, 2, 3])

    const onSelectWork = vi.fn()
    render(
      <WorkshopWorksCard
        t={t}
        recentWorks={[activeGroup]}
        selected={v3}
        selectedRootKey="outputs/prop.png"
        versions={versions}
        busy=""
        library={{}}
        onSelectWork={onSelectWork}
        onFileChange={vi.fn()}
      />,
    )

    const versionButtons = screen.getAllByRole('button', { name: /v\d/ })
    expect(versionButtons).toHaveLength(3)
    expect(versionButtons[2]).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(versionButtons[1])
    expect(onSelectWork).toHaveBeenCalledWith(v2)
  })

  it('supports fog anchor select/drag/delete, maxAnchors hint, brush preview ring, and stroke undo', () => {
    const workDepth = makeWorkEntry('outputs/fog-scene.png', {
      channels: [{ role: 'depth', format: 'png', testPixels: makeTestPixels() }],
    })
    const toastSpy = vi.fn()
    const view = renderWithQuery(
      <Workshop
        {...workshopProps({
          ui: { showToast: toastSpy, setView: vi.fn() },
          initialEntry: workDepth,
          initialTool: 'depth-fx',
          testSourcePixels: makeTestPixels(),
          library: { gallery: [workDepth], lineage: null },
        })}
      />,
    )

    const layer = view.container.querySelector('.ofs-workshop-spatial-layer') as HTMLElement
    vi.spyOn(layer, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    // Add maxAnchors anchors.
    for (let i = 0; i < WORKSHOP.depthFx.fog.maxAnchors; i += 1) {
      fireEvent.pointerDown(layer, { button: 0, pointerId: i + 1, clientX: 10 + i * 10, clientY: 50 })
      fireEvent.pointerUp(layer, { pointerId: i + 1, clientX: 10 + i * 10, clientY: 50 })
    }
    expect(view.container.querySelectorAll('.ofs-workshop-spatial-anchor')).toHaveLength(
      WORKSHOP.depthFx.fog.maxAnchors,
    )

    // Extra click triggers hint instead of dropping oldest anchor.
    fireEvent.pointerDown(layer, { button: 0, pointerId: 99, clientX: 90, clientY: 80 })
    expect(toastSpy).toHaveBeenCalled()
    expect(view.container.querySelectorAll('.ofs-workshop-spatial-anchor')).toHaveLength(
      WORKSHOP.depthFx.fog.maxAnchors,
    )

    // Right-click deletes the first anchor.
    const firstPin = view.container.querySelector('.ofs-workshop-spatial-anchor-pin') as HTMLElement
    fireEvent.contextMenu(firstPin)
    expect(view.container.querySelectorAll('.ofs-workshop-spatial-anchor')).toHaveLength(
      WORKSHOP.depthFx.fog.maxAnchors - 1,
    )

    // Enable soft brush, hover shows brush ring, draw stroke, Ctrl+Z undoes whole stroke.
    const localControlSummary = screen.getByText(t('studio.workshop.depthFx.localControl'))
    fireEvent.click(localControlSummary)
    fireEvent.click(screen.getByRole('switch', { name: t('studio.workshop.depthFx.brushMode') }))

    fireEvent.pointerMove(layer, { clientX: 40, clientY: 40 })
    expect(view.container.querySelector('.ofs-workshop-brush-ring')).not.toBeNull()

    fireEvent.pointerDown(layer, { button: 0, pointerId: 201, clientX: 20, clientY: 20 })
    fireEvent.pointerMove(layer, { pointerId: 201, clientX: 35, clientY: 35 })
    fireEvent.pointerUp(layer, { pointerId: 201, clientX: 35, clientY: 35 })

    const undoBtn = screen.getByRole('button', { name: t('studio.workshop.depthFx.undoStroke') }) as HTMLButtonElement
    expect(undoBtn.disabled).toBe(false)

    fireEvent.keyDown(document, { key: 'z', ctrlKey: true })
    expect(undoBtn.disabled).toBe(true)
  })
})
