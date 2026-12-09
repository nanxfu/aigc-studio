import { screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithQuery } from '../../test/render-with-query.tsx'
import { GalleryCard } from '../studio/gallery/GalleryCard.jsx'
import { Stage } from '../studio/Stage.jsx'

const originalScrollTo = Element.prototype.scrollTo

beforeEach(() => {
  Element.prototype.scrollTo = vi.fn()
})

afterEach(() => {
  Element.prototype.scrollTo = originalScrollTo
  vi.restoreAllMocks()
})

function renderStage() {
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
  const selected = {
    image: {
      path: 'outputs/source.png',
      url: '/api/file?path=outputs/source.png',
      file: 'source.png',
      width: 1024,
      height: 1024,
      mediaType: 'image',
    },
    item: { prompt: 'a quiet room' },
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
  return renderWithQuery(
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
    />,
  )
}

describe('Stage accessibility semantics', () => {
  it('does not nest interactive elements inside the print trigger', () => {
    const { container } = renderStage()
    const print = container.querySelector('.ofs-print')
    expect(print).not.toBeNull()
    expect(print?.tagName).toBe('DIV')
    expect(print?.querySelector('button button')).toBeNull()
    // 放大入口必须仍然存在，且是相纸里唯一的按钮。
    const openers = print?.querySelectorAll('button')
    expect(openers).toHaveLength(1)
    expect(openers?.[0]).toHaveClass('ofs-print-open')
  })

  it('exposes the zoom trigger with an accessible name', () => {
    const { container } = renderStage()
    const print = container.querySelector('.ofs-print')
    expect(print?.querySelector('.ofs-print-open')).toHaveAttribute(
      'aria-label',
      't:studio.stage.zoom',
    )
  })
})

describe('GalleryCard semantics', () => {
  function renderCard() {
    const entry = {
      image: {
        path: 'outputs/card.png',
        url: '/api/file?path=outputs/card.png',
        file: 'card.png',
        width: 1024,
        height: 1024,
        mediaType: 'image',
      },
      item: { prompt: 'ember study' },
    }
    const noop = vi.fn()
    return renderWithQuery(
      <GalleryCard
        t={(key: string) => key}
        entry={entry}
        cardKey="outputs/card.png"
        aspect="1"
        staggerDelay=""
        selecting={false}
        checked={false}
        favorite={false}
        confirming={false}
        onTogglePick={noop}
        onOpenStudio={noop}
        onPreview={noop}
        onRedraw={noop}
        onZoom={noop}
        onToggleFavorite={noop}
        onAskDelete={noop}
        onCancelDelete={noop}
        onDelete={noop}
      />,
    )
  }

  it('renders the caption as a real button instead of a clickable div', () => {
    const { container } = renderCard()
    const body = container.querySelector('.ofs-gallery-body')
    expect(body?.tagName).toBe('BUTTON')
    expect(body).toHaveAttribute('type', 'button')
  })

  it('keeps the thumbnail and caption as sibling buttons, not nested', () => {
    const { container } = renderCard()
    expect(container.querySelector('button button')).toBeNull()
  })
})
