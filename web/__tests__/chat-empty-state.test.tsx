import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { fallbackTranslate } from '../i18n.js'
import { ChatEmptyState } from '../studio/chat/ChatEmptyState.jsx'

describe('ChatEmptyState', () => {
  it('renders hero, 3 starter scenes, and 5 style cards without persona chips', () => {
    const onPickPrompt = vi.fn()
    const tZh = fallbackTranslate('zh')
    const { container } = render(
      <ChatEmptyState t={tZh} locked={false} onPickPrompt={onPickPrompt} />,
    )

    expect(screen.getByText('说说想画什么，按 Enter 发送，也可直接拖入参考图。')).toBeInTheDocument()
    expect(container.querySelector('.ofs-chat-persona-chips')).toBeNull()

    const draftBtn = screen.getByRole('button', { name: /起草提示词/ })
    const refineBtn = screen.getByRole('button', { name: /调整当前画面/ })
    const exploreBtn = screen.getByRole('button', { name: /多方案试稿/ })
    expect(draftBtn).toBeInTheDocument()
    expect(refineBtn).toBeInTheDocument()
    expect(exploreBtn).toBeInTheDocument()
    expect(container.querySelectorAll('.ofs-chat-example')).toHaveLength(5)

    fireEvent.click(draftBtn)
    expect(onPickPrompt).toHaveBeenCalledTimes(1)
    expect(onPickPrompt).toHaveBeenLastCalledWith(tZh('studio.chat.empty.sceneDraftPrompt'))

    const firstStyle = container.querySelector('.ofs-chat-example') as HTMLButtonElement
    fireEvent.click(firstStyle)
    expect(onPickPrompt).toHaveBeenCalledTimes(2)
    expect(onPickPrompt).toHaveBeenLastCalledWith(tZh('studio.inspire.1'))
  })
})
