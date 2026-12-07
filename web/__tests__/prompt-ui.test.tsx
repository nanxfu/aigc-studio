import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { fallbackTranslate } from '../i18n.js'
import { PromptLintBar } from '../studio/rail/PromptLintBar.jsx'
import { PromptSection } from '../studio/rail/PromptSection.jsx'
import { TagSuggest } from '../studio/rail/TagSuggest.jsx'

describe('TagSuggest component', () => {
  it('renders bilingual items, recommendation badges, and dispatches pick/hover', () => {
    const onPick = vi.fn()
    const onHover = vi.fn()
    const items = [
      { tag: 'serafuku', zh: ['水手服'], cat: 0, count: 342_100, affinity: 0.92 },
      { tag: 'score_9', zh: ['高分'], cat: 5, count: 1_200_000, weak: true },
      { tag: 'style_trigger', zh: ['风格触发词'], cat: 0, count: 0, source: 'lora' },
      { tag: 'rim_light', zh: ['逆光'], cat: 6, count: 85_000, source: 'semantic' },
    ]
    render(
      <TagSuggest
        id="suggest-list"
        items={items}
        activeIndex={0}
        style="danbooru"
        onPick={onPick}
        onHover={onHover}
      />,
    )

    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(4)
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('serafuku')).toBeInTheDocument()
    expect(screen.getByText('水手服')).toBeInTheDocument()
    expect(screen.getByText('推荐')).toBeInTheDocument()
    expect(screen.getByText('LoRA')).toBeInTheDocument()
    expect(screen.getByText('语义')).toBeInTheDocument()
    expect(options[1]).toHaveClass('is-weak')

    fireEvent.mouseEnter(options[1]!)
    expect(onHover).toHaveBeenCalledWith(1)

    fireEvent.mouseDown(options[0]!)
    expect(onPick).toHaveBeenCalledWith(items[0])
  })

  it('formats underscores as spaces in natural style', () => {
    render(
      <TagSuggest
        id="suggest-natural"
        items={[{ tag: 'rim_light', zh: ['逆光'], cat: 6, count: 85_000 }]}
        activeIndex={0}
        style="natural"
        onPick={vi.fn()}
        onHover={vi.fn()}
      />,
    )
    expect(screen.getByText('rim light')).toBeInTheDocument()
  })
})

describe('PromptLintBar component', () => {
  const t = fallbackTranslate('zh')

  it('shows top 2 issues by default, expands remaining, and fires fix/dismiss', () => {
    const onFix = vi.fn()
    const onDismiss = vi.fn()
    const issues = [
      {
        id: 'syntax.unbalanced_parens',
        level: 'error',
        message: '括号未闭合',
        fix: { replacement: '(1girl)' },
      },
      {
        id: 'model.low_affinity',
        level: 'info',
        message: '该词响应较弱',
        span: { start: 12, end: 19 },
      },
      {
        id: 'tag.duplicate',
        level: 'warning',
        message: '重复标签 1girl',
        fix: { replacement: '1girl' },
      },
    ]

    render(<PromptLintBar t={t} issues={issues} onFix={onFix} onDismiss={onDismiss} />)

    expect(screen.getByText('括号未闭合')).toBeInTheDocument()
    expect(screen.queryByText('重复标签 1girl')).not.toBeInTheDocument()

    const expandBtn = screen.getByRole('button', { name: /展开|项|更多/ })
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(expandBtn)
    expect(expandBtn).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('重复标签 1girl')).toBeInTheDocument()

    const fixButtons = screen.getAllByRole('button', { name: t('studio.lint.fix') })
    fireEvent.click(fixButtons[0]!)
    expect(onFix).toHaveBeenCalledWith(issues[0])

    const dismissButtons = screen.getAllByRole('button', { name: t('studio.lint.dismiss') })
    fireEvent.click(dismissButtons[0]!)
    expect(onDismiss).toHaveBeenCalledWith(issues[0])
  })

  it('hides model.strong_affinity noise in the lint bar while keeping low_affinity', () => {
    const { container } = render(
      <PromptLintBar
        t={t}
        issues={[
          {
            id: 'model.strong_affinity',
            level: 'info',
            message: '句内「rim lighting」在当前模型上响应较强。',
          },
        ]}
        onFix={vi.fn()}
        onDismiss={vi.fn()}
      />,
    )
    expect(container.firstChild).toBeNull()
  })
})

describe('PromptSection CLIP budget and TagSuggest keyboard wiring', () => {
  const t = fallbackTranslate('en')

  it('renders SDXL CLIP budget pill and handles ArrowDown/Escape on TagSuggest', () => {
    const onTagSuggestMove = vi.fn()
    const onTagSuggestClose = vi.fn()
    const patchForm = vi.fn()

    const props: Record<string, unknown> = {
      t,
      mediaMode: 'image',
      prompt: '1girl, seraf',
      patchForm,
      promptLength: 12,
      promptMaxChars: 2000,
      tagStyle: 'danbooru',
      tagSuggestions: [{ tag: 'serafuku', zh: ['水手服'], cat: 0, count: 342_100 }],
      tagSuggestOpen: true,
      tagSuggestIndex: 0,
      onTagSuggestMove,
      onTagSuggestClose,
      refineGroups: [],
      clipBudget: { content: 162, chunkSize: 75, chunks: 3, overflow: true, tone: 'warn' },
    }
    render(<PromptSection {...(props as any)} />)

    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(screen.getByText(/162\s*\/\s*75/)).toBeInTheDocument()

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    textarea.setSelectionRange(12, 12)
    fireEvent.keyDown(textarea, { key: 'ArrowDown' })
    expect(onTagSuggestMove).toHaveBeenCalledWith(1)

    // IME 组词期间 Enter 不得误触插入。
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true })
    expect(patchForm).not.toHaveBeenCalled()

    // 非组词态 Tab 应插入当前激活的 serafuku。
    fireEvent.keyDown(textarea, { key: 'Tab' })
    expect(patchForm).toHaveBeenCalledWith({ prompt: '1girl, serafuku, ' })

    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(onTagSuggestClose).toHaveBeenCalled()
  })
})
