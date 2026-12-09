import { cleanup, fireEvent, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { renderWithQuery } from '../../test/render-with-query.tsx'
import { ControlSection } from '../studio/rail/ControlSection.jsx'

const SDXL_PRESET = {
  id: 'wai-nsfw-illustrious',
  supportsControlNet: true,
  controlNetModes: ['lineart', 'scribble', 'canny', 'depth'],
}

const NO_CONTROL_PRESET = {
  id: 'flux2-klein-4b',
  supportsControlNet: false,
}

const DICT = {
  'studio.control.title': '结构控制',
  'studio.control.sketchTitle': '线稿 / 草图参考',
  'studio.control.sketchExpand': '展开',
  'studio.control.sketchCollapse': '收起',
  'studio.control.sketchSummary': '上传线稿或草图引导构图与线条',
  'studio.control.optional': '可选 · ControlNet Union',
  'studio.control.active': '已启用',
  'studio.control.off': '未启用',
  'studio.control.modeLabel': '控制模式',
  'studio.control.mode.lineart': '线稿',
  'studio.control.mode.scribble': '轻涂',
  'studio.control.mode.canny': '轮廓',
  'studio.control.hint.lineart': '适合干净线稿',
  'studio.control.hint.scribble': '适合草图与色块',
  'studio.control.hint.canny': '适合轮廓边缘',
  'studio.control.upload': '上传参考图',
  'studio.control.replace': '替换',
  'studio.control.remove': '移除',
  'studio.control.previewAlt': '控制图预览',
  'studio.control.autoInvert': '反相为黑底白线',
  'studio.control.strength': '控制强度',
  'studio.control.end': '生效范围',
}

function t(key) {
  return DICT[key] || key
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ControlSection (Phase 2.4 线稿/草图轻量卡片)', () => {
  it('不支持 ControlNet 的模型不渲染卡片', () => {
    const { container } = renderWithQuery(
      <ControlSection t={t} preset={NO_CONTROL_PRESET} control={null} modes={['lineart', 'scribble', 'canny']} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('collapsible 模式下默认折叠为单行轻量卡片，点击展开后显示线稿/轻涂/轮廓模式', () => {
    renderWithQuery(
      <ControlSection
        t={t}
        preset={SDXL_PRESET}
        control={null}
        modes={['lineart', 'scribble', 'canny']}
        title={t('studio.control.sketchTitle')}
        collapsible
      />,
    )

    expect(screen.getByText('线稿 / 草图参考')).toBeTruthy()
    expect(screen.getByText('上传线稿或草图引导构图与线条')).toBeTruthy()
    expect(screen.queryByRole('group', { name: '控制模式' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '展开' }))
    const group = screen.getByRole('group', { name: '控制模式' })
    expect(group.textContent).toContain('线稿')
    expect(group.textContent).toContain('轻涂')
    expect(group.textContent).toContain('轮廓')
    expect(group.textContent).not.toContain('depth')
  })

  it('姿势库的 depth 控制图不会误亮线稿/草图卡片', () => {
    const depthControl = {
      mode: 'depth',
      image: 'data:image/png;base64,AAA=',
      strength: 0.75,
      end: 0.85,
      invert: false,
    }
    renderWithQuery(
      <ControlSection
        t={t}
        preset={SDXL_PRESET}
        control={depthControl}
        modes={['lineart', 'scribble', 'canny']}
        title={t('studio.control.sketchTitle')}
        collapsible
      />,
    )

    // 仍处于折叠空闲态，不展示预览和移除按钮
    expect(screen.getByText('上传线稿或草图引导构图与线条')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '移除' })).toBeNull()
  })

  it('当 control.mode 为 lineart 时自动展开并支持调整强度与移除', () => {
    const setControl = vi.fn()
    const clearControl = vi.fn()
    const lineartControl = {
      mode: 'lineart',
      image: 'data:image/png;base64,BBB=',
      source: 'data:image/png;base64,CCC=',
      strength: 0.75,
      end: 0.85,
      invert: true,
    }
    renderWithQuery(
      <ControlSection
        t={t}
        preset={SDXL_PRESET}
        control={lineartControl}
        modes={['lineart', 'scribble', 'canny']}
        title={t('studio.control.sketchTitle')}
        collapsible
        actions={{ setControl, clearControl }}
      />,
    )

    expect(screen.getByText('已启用')).toBeTruthy()
    expect(screen.getByAltText('控制图预览')).toBeTruthy()

    const sliders = screen.getAllByRole('slider')
    fireEvent.change(sliders[0], { target: { value: '0.9' } })
    expect(setControl).toHaveBeenCalledWith(expect.objectContaining({ mode: 'lineart', strength: 0.9 }))

    fireEvent.click(screen.getByRole('button', { name: '移除' }))
    expect(clearControl).toHaveBeenCalledTimes(1)
  })
})
