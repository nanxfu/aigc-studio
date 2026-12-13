import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ImportWorkflowBar } from '../studio/stage/ImportWorkflowBar.jsx'

const DICT = {
  'studio.import.quick.groupLabel': '导入图快捷工作流',
  'studio.import.quick.label': '快捷处理',
  'studio.import.quick.erase': '消除物体',
  'studio.import.quick.eraseHint': '进入局部重绘画笔',
  'studio.import.quick.replaceBg': '保主体换背景',
  'studio.import.quick.replaceBgHint': '直达工坊抠图',
  'studio.import.quick.colorize': '线稿/草图上色',
  'studio.import.quick.colorizing': '载入线稿中…',
  'studio.import.quick.colorizeHint': '作为 SDXL 线稿 ControlNet 载入',
  'studio.import.quick.colorizeUnavailable': '无可用线稿模型',
  'studio.import.quick.layers': '拆分为图层',
  'studio.import.quick.layersPlanned': '规划中 · Phase 2.3',
}

function t(key) {
  return DICT[key] || key
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ImportWorkflowBar (Phase 2.1 导入图快捷工作流入口)', () => {
  it('展示 4 个场景快捷动作并正确触发消除物体 / 保主体换背景 / 线稿上色回调', () => {
    const onErase = vi.fn()
    const onReplaceBackground = vi.fn()
    const onColorizeLineart = vi.fn()

    render(
      <ImportWorkflowBar
        t={t}
        onErase={onErase}
        onReplaceBackground={onReplaceBackground}
        onColorizeLineart={onColorizeLineart}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '消除物体' }))
    fireEvent.click(screen.getByRole('button', { name: '保主体换背景' }))
    fireEvent.click(screen.getByRole('button', { name: '线稿/草图上色' }))

    expect(onErase).toHaveBeenCalledTimes(1)
    expect(onReplaceBackground).toHaveBeenCalledTimes(1)
    expect(onColorizeLineart).toHaveBeenCalledTimes(1)

    const layersBtn = screen.getByRole('button', { name: '拆分为图层' })
    expect(layersBtn.hasAttribute('disabled')).toBe(true)
    expect(layersBtn.getAttribute('title')).toContain('Phase 2.3')
  })

  it('无可用 lineart 模型或载入中时禁用线稿上色按钮', () => {
    const { rerender } = render(<ImportWorkflowBar t={t} canColorize={false} />)
    const unavailableBtn = screen.getByRole('button', { name: '线稿/草图上色' })
    expect(unavailableBtn.hasAttribute('disabled')).toBe(true)

    rerender(<ImportWorkflowBar t={t} canColorize colorizeBusy />)
    const busyBtn = screen.getByRole('button', { name: '载入线稿中…' })
    expect(busyBtn.hasAttribute('disabled')).toBe(true)
    expect(busyBtn.getAttribute('aria-busy')).toBe('true')
  })

  it('实验开关关闭（showColorize=false）时隐藏线稿/草图上色按钮', () => {
    render(<ImportWorkflowBar t={t} showColorize={false} />)
    expect(screen.queryByRole('button', { name: '线稿/草图上色' })).toBeNull()
    expect(screen.getByRole('button', { name: '消除物体' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '保主体换背景' })).toBeTruthy()
  })
})
