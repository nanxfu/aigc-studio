import { fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { ChatEmptyState } from '../studio/chat/ChatEmptyState.jsx'

describe('ChatEmptyState persona workflow chips', () => {
  it('renders 4 persona starter chips and fills structured prompt on click', () => {
    const onPickPrompt = vi.fn()
    render(<ChatEmptyState t={(key: string) => key} locked={false} onPickPrompt={onPickPrompt} />)

    const gameChip = screen.getByRole('button', { name: /像素游戏道具包/ })
    const charChip = screen.getByRole('button', { name: /固定画风角色多动作/ })
    const ecomChip = screen.getByRole('button', { name: /海报排版/ })
    const videoChip = screen.getByRole('button', { name: /一句话拆短视频分镜/ })

    expect(gameChip).toBeTruthy()
    expect(charChip).toBeTruthy()
    expect(ecomChip).toBeTruthy()
    expect(videoChip).toBeTruthy()

    fireEvent.click(gameChip)
    expect(onPickPrompt).toHaveBeenCalledTimes(1)
    expect(onPickPrompt.mock.calls[0][0]).toContain('16-bit 像素风游戏道具')
  })
})
