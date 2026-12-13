import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { fallbackTranslate } from '../i18n.js'
import { ReferenceSection } from '../studio/rail/ReferenceSection.jsx'
import { ImageDock } from '../studio/stage/ImageDock.jsx'
import { createStudioReferenceActions } from '../studio/hooks/useStudioReferenceActions.ts'

const t = fallbackTranslate('zh')
const reference = { path: 'outputs/base.png', url: '/base.png', width: 1024, height: 1024, name: 'base.png' }

describe('left rail shared reference and base-image slot', () => {
  it('shows the compact redraw-strength control only when a base image is attached', () => {
    const actions = { addReference: vi.fn(), removeReference: vi.fn() }
    const props = { t, references: [], referenceSupported: false, img2imgMode: true, actions }
    const { rerender, container } = render(<ReferenceSection {...props} />)
    expect(screen.getByText('参考图 / 底图')).toBeInTheDocument()
    expect(screen.queryByRole('slider', { name: '重绘强度' })).not.toBeInTheDocument()
    rerender(<ReferenceSection {...props} references={[reference]} strength={0.35} />)
    expect(screen.getByRole('slider', { name: '重绘强度' })).toHaveValue('0.35')
    expect(container.querySelector('input[type="file"]')).toHaveProperty('multiple', false)
  })

  it('shows backend-specific output sizing and explains commercial API redraw limits', () => {
    const props = {
      t,
      references: [reference],
      referenceSupported: false,
      img2imgMode: true,
      actions: {},
    }
    const { rerender } = render(<ReferenceSection {...props} provider="local-gpu" />)
    expect(screen.getByText('本机 GPU 使用这里设置的出图尺寸。')).toBeInTheDocument()
    rerender(<ReferenceSection {...props} provider="cloud-api" />)
    expect(screen.queryByText('云端 Worker 按底图尺寸出图，长边超过 1536px 时会缩小。')).not.toBeInTheDocument()
    expect(screen.getByText('商业 API 暂不支持单图垫图重绘，请切换到云端 GPU Worker 或本机 GPU。')).toBeInTheDocument()
  })

  it('preserves multiple native references when switching to a one-base model and offers an explicit first-image action', async () => {
    const user = userEvent.setup()
    const keepFirstReference = vi.fn()
    const nativeReferences = [reference, { ...reference, path: 'outputs/second.png' }]
    render(<ReferenceSection t={t} references={nativeReferences} referenceSupported={false} img2imgMode actions={{ keepFirstReference }} />)
    expect(screen.getByText('此模型仅支持一张底图重绘；第 1 张以外的图片仍保留在槽位中。')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '仅保留第 1 张' }))
    expect(keepFirstReference).toHaveBeenCalledOnce()
    expect(screen.getAllByRole('img')).toHaveLength(2)
  })

  it('opens a work picker with single selection in redraw mode and appends the selected work', async () => {
    const user = userEvent.setup()
    const addReference = vi.fn()
    render(<ReferenceSection t={t} references={[]} referenceSupported={false} img2imgMode works={[{ image: reference, item: { prompt: 'portrait' } }]} actions={{ addReference }} />)
    await user.click(screen.getByRole('button', { name: '从作品选择' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByTitle('portrait'))
    expect(addReference).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('fills the left form base slot from the stage dock and requests prompt focus', () => {
    const target = { image: reference, item: { prompt: 'portrait' } }
    const ui = { view: 'studio', setView: vi.fn(), setPanelMode: vi.fn(), setZoom: vi.fn(), showToast: vi.fn() }
    const form = {
      activePreset: { id: 'flux', supportsReference: true },
      selectPreset: vi.fn(),
      setBaseReference: vi.fn(() => ({ ok: true })),
      referenceMax: 1,
    }
    const presets = [
      { id: 'flux', supportsReference: true },
      { id: 'sdxl-lightning', supportsImg2Img: true, supportsReference: false },
    ]
    const actions = createStudioReferenceActions({
      t: (key: string) => key,
      ui,
      form,
      library: { selected: target },
      imageTool: { closeTool: vi.fn() },
      presets,
      provider: 'kaggle',
      importLocked: false,
      entryByPath: vi.fn(),
      captureStagePrintRect: () => null,
      triggerReferenceFly: vi.fn(),
    })
    expect(actions.redrawInForm(target)).toBe(true)
    expect(form.selectPreset).toHaveBeenCalledWith(presets[1])
    expect(form.setBaseReference).toHaveBeenCalledWith(target)
    expect(ui.setPanelMode).toHaveBeenCalledWith('form')
  })

  it('routes the stage whole-image redraw action to the left form', async () => {
    const user = userEvent.setup()
    const onRedrawInForm = vi.fn()
    render(
      <ImageDock
        t={t}
        tools={[]}
        activeToolId=""
        editing={false}
        onOpen={vi.fn()}
        onUseReference={vi.fn()}
        onRedrawInForm={onRedrawInForm}
        onReroll={vi.fn()}
        onOpenWorkshop={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: '整图重绘' }))
    expect(onRedrawInForm).toHaveBeenCalledOnce()
  })
})
