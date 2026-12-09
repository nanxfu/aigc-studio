import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithQuery } from '../../test/render-with-query.tsx'
import { Stage } from '../studio/Stage.jsx'
import { zh } from '../dict/zh.js'
import { GenerationPreview } from '../studio/stage/GenerationPreview.jsx'

const originalScrollTo = Element.prototype.scrollTo

beforeEach(() => {
  Element.prototype.scrollTo = vi.fn()
})

afterEach(() => {
  Element.prototype.scrollTo = originalScrollTo
  vi.restoreAllMocks()
})

// 1x1 transparent PNG base64 for bounded preview validation
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function createRunningRedrawJob() {
  return {
    id: 'job-redraw',
    status: 'running',
    stageCode: 'running',
    tool: 'generate',
    progress: { done: 0, total: 1, step: 16, steps: 25 },
    preview: {
      image_b64: TINY_PNG_B64,
      mime: 'image/png',
      width: 64,
      height: 64,
      step: 16,
      steps: 25,
    },
    params: {
      prompt: 'redraw from source',
      width: 1024,
      height: 1024,
      reference: { sourcePath: 'outputs/source.png', strength: 0.65 },
    },
  }
}

function createQueuedTextJob() {
  return {
    id: 'job-queued',
    status: 'queued',
    stageCode: 'queued',
    tool: 'generate',
    progress: null,
    preview: null,
    params: {
      prompt: 'fresh queued prompt',
      width: 1360,
      height: 760,
      count: 2,
    },
  }
}

function renderStage({
  activeJob,
  pendingJobs,
  selected = null,
  newDraftJobId = '',
  explicit = false,
  pending = Boolean(newDraftJobId),
}: {
  activeJob: Record<string, any> | null
  pendingJobs: Array<Record<string, any>>
  selected?: Record<string, any> | null
  newDraftJobId?: string
  explicit?: boolean
  pending?: boolean
}) {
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
  }
  const compute = {
    activeJob,
    pendingJobs,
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
    workspaceMode: selected ? 'work' : 'new_draft',
    newDraftJobId,
    newDraftCard: {
      active: !pending,
      explicit,
      pending,
    },
    selected,
    gallery: [
      { image: { path: 'outputs/source.png', url: '/api/file?path=outputs/source.png' }, item: {} },
    ],
    items: [],
    isFavorite: () => false,
    toggleFavorite: vi.fn(),
  }
  const imageTool = {
    activeTool: null,
    editorOpen: false,
    target: null,
  }
  const actions = {
    openImageTool: vi.fn(),
    reroll: vi.fn(),
    useAsReference: vi.fn(),
    previewWork: vi.fn(),
  }

  return renderWithQuery(
    <Stage
      t={t}
      ui={ui}
      compute={compute}
      form={form}
      library={library}
      imageTool={imageTool}
      actions={actions}
    />,
  )
}

describe('Stage pending job state isolation', () => {
  it('shows the LoRA saved on the selected work', () => {
    const entry = {
      image: {
        path: 'outputs/lora.png',
        url: '/api/file?path=outputs/lora.png',
        file: 'lora.png',
        width: 1024,
        height: 1024,
        seed: 42,
        mediaType: 'image',
      },
      item: {
        prompt: 'pixel character',
        presetId: 'flux2-klein-4b',
        params: {
          prompt: 'pixel character',
          lora: { id: 'custom', name: '角色 LoRA', scale: 0.85 },
        },
      },
    }

    const { container } = renderStage({ activeJob: null, pendingJobs: [], selected: entry })

    expect(container.querySelector('.ofs-stage-meta')).toHaveTextContent(
      't:studio.meta.lora · 角色 LoRA ×0.85',
    )
  })

  it('does not leak running redraw preview or step progress onto a selected queued job', () => {
    const redrawJob = createRunningRedrawJob()
    const queuedJob = createQueuedTextJob()

    const { container } = renderStage({
      activeJob: redrawJob,
      pendingJobs: [redrawJob, queuedJob],
      newDraftJobId: 'job-queued',
      explicit: true,
      pending: true,
    })

    expect(container.querySelector('.ofs-generation-image')).toBeNull()
    expect(container.querySelector('.ofs-generation-steps')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('studio.progress.queued')
    expect(container.querySelector('.ofs-generation-hint')).toHaveTextContent(
      'studio.stage.generationWaiting',
    )
  })

  it('does not fall back to unrelated activeJob while a newly submitted draft job is not in pendingJobs yet', () => {
    const redrawJob = createRunningRedrawJob()

    const { container } = renderStage({
      activeJob: redrawJob,
      pendingJobs: [redrawJob],
      newDraftJobId: 'job-just-submitted',
      explicit: true,
      pending: true,
    })

    expect(container.querySelector('.ofs-stage--generating')).toBeNull()
    expect(container.querySelector('.ofs-generation-image')).toBeNull()
    expect(container.querySelector('.ofs-empty-title')).toHaveTextContent(
      'studio.stage.draftQueuedTitle',
    )
  })

  it('shows the new draft canvas instead of activeJob preview when user explicitly focuses new draft', () => {
    const redrawJob = createRunningRedrawJob()

    const { container } = renderStage({
      activeJob: redrawJob,
      pendingJobs: [redrawJob],
      newDraftJobId: '',
      explicit: true,
      pending: false,
    })

    expect(container.querySelector('.ofs-stage--generating')).toBeNull()
    expect(container.querySelector('.ofs-generation-image')).toBeNull()
    expect(container.querySelector('.ofs-stage--draft')).not.toBeNull()
  })

  it('keeps fallback to activeJob preview when neither a specific job nor explicit new draft is focused', () => {
    const redrawJob = createRunningRedrawJob()

    const { container } = renderStage({
      activeJob: redrawJob,
      pendingJobs: [redrawJob],
      newDraftJobId: '',
      explicit: false,
      pending: false,
    })

    expect(container.querySelector('.ofs-stage--generating')).not.toBeNull()
    expect(container.querySelector('.ofs-generation-image')).not.toBeNull()
    expect(container.querySelector('.ofs-generation-steps')).not.toBeNull()
  })

  it('never renders latent preview pixels when GenerationPreview job is not running', () => {
    const queuedWithStalePreview = {
      ...createQueuedTextJob(),
      preview: createRunningRedrawJob().preview,
    }
    const { container } = renderWithQuery(
      <GenerationPreview
        t={(k: string) => k}
        job={queuedWithStalePreview}
        sessionState="ready"
        ratio={16 / 9}
        onPreviewReady={vi.fn()}
      />,
    )

    expect(container.querySelector('.ofs-generation-image')).toBeNull()
    expect(container.querySelector('.ofs-generation-hint')).toHaveTextContent(
      'studio.stage.generationWaiting',
    )
    expect(container.querySelectorAll('.ofs-video-step')).toHaveLength(5)
  })

  it('shows the 5-stage pipeline monitor over the blurred latent preview when running', () => {
    const runningJob = createRunningRedrawJob()
    const { container } = renderWithQuery(
      <GenerationPreview
        t={(k: string) => k}
        job={runningJob}
        sessionState="ready"
        ratio={1}
        onPreviewReady={vi.fn()}
      />,
    )

    const monitor = container.querySelector('.ofs-video-monitor')
    expect(monitor).not.toBeNull()
    expect(monitor?.classList.contains('is-image-mode')).toBe(true)
    expect(monitor?.classList.contains('is-over-preview')).toBe(false)
    expect(container.querySelectorAll('.ofs-video-step')).toHaveLength(5)
    expect(container.querySelector('.ofs-generation-steps')).not.toBeNull()

    const previewImg = container.querySelector('.ofs-generation-image') as HTMLImageElement
    expect(previewImg).not.toBeNull()
    fireEvent.load(previewImg)

    expect(container.querySelector('.ofs-video-monitor')?.classList.contains('is-over-preview')).toBe(true)
    expect(container.querySelector('.ofs-generation')?.getAttribute('data-preview')).toBe('true')
  })

  it('renders download metrics in the image pipeline monitor while preparing model weights', () => {
    const downloadingJob = {
      ...createQueuedTextJob(),
      stageCode: 'preparing-model',
      progress: {
        download: {
          percent: 42,
          speedBps: 52_428_800,
          bytesDone: 2 * 1024 ** 3,
          bytesTotal: 5 * 1024 ** 3,
          etaSec: 60,
          file: 'flux-dev.safetensors',
        },
      },
    }
    const { container } = renderWithQuery(
      <GenerationPreview
        t={(k: string) => k}
        job={downloadingJob}
        sessionState="ready"
        ratio={16 / 9}
        onPreviewReady={vi.fn()}
      />,
    )

    expect(container.querySelector('.ofs-video-dl-panel')).not.toBeNull()
    expect(container.querySelector('.ofs-video-dl-file')).toHaveTextContent('flux-dev.safetensors')
    const steps = container.querySelectorAll('.ofs-video-step')
    expect(steps[2].classList.contains('is-active')).toBe(true)
  })

  it('uses local-gpu copy instead of cloud cold-start warnings during long local waits', () => {
    const t = (k: string) => (zh as Record<string, string>)[k] ?? ''
    const longWaitLocalJob = {
      ...createQueuedTextJob(),
      provider: 'local-gpu',
      lane: 'local-gpu',
      status: 'queued',
      stageCode: 'queued',
      createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    }
    const { container } = renderWithQuery(
      <GenerationPreview
        t={t}
        job={longWaitLocalJob}
        sessionState="stopped"
        ratio={1}
        onPreviewReady={vi.fn()}
      />,
    )

    expect(container.querySelector('.ofs-video-live-badge')).toHaveTextContent('本机等待较久')
    expect(container.querySelector('.ofs-video-status-text')).toHaveTextContent('等待本机就绪…')
    expect(container.querySelector('.ofs-generation-hint')).toHaveTextContent('本机模型准备或引擎启动耗时偏长')
    expect(container.textContent).not.toContain('冷启动等待较久')
    expect(container.textContent).not.toContain('等待云端就绪')
    expect(container.textContent).not.toContain('云端容器分配')
    const steps = container.querySelectorAll('.ofs-video-step')
    expect(steps[1]).toHaveTextContent('本机就绪')
  })
})
