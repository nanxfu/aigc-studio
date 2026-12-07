import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { fallbackTranslate } from '../i18n.js'
import { PromptEditor } from '../studio/editor/PromptEditor.jsx'
import { adjustWeightAt } from '../studio/editor/promptSyntax.ts'
import { PromptLintBar } from '../studio/rail/PromptLintBar.jsx'
import { PromptSection } from '../studio/rail/PromptSection.jsx'
import { TagSuggest } from '../studio/rail/TagSuggest.jsx'
import { AttributionOverlay, topTokensAtPoint } from '../studio/stage/AttributionOverlay.jsx'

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

  it('shows Fix all button when >=2 fixable issues exist and invokes onLocate on span click', () => {
    const onFixAll = vi.fn()
    const onLocate = vi.fn()
    const issues = [
      {
        id: 'syntax.zh_punctuation',
        level: 'warning',
        message: '检测到中文标点',
        span: { start: 5, end: 6 },
        fix: { kind: 'punctuation' },
      },
      {
        id: 'tag.duplicate',
        level: 'warning',
        message: '重复标签 1girl',
        span: { start: 8, end: 13 },
        fix: { kind: 'remove', from: '1girl' },
      },
    ]

    render(
      <PromptLintBar
        t={t}
        issues={issues}
        fixAllCount={2}
        onFix={vi.fn()}
        onFixAll={onFixAll}
        onLocate={onLocate}
        onDismiss={vi.fn()}
      />,
    )

    const fixAllBtn = screen.getByRole('button', { name: /修复全部\s*\(2\)/ })
    fireEvent.click(fixAllBtn)
    expect(onFixAll).toHaveBeenCalledTimes(1)

    const locateBtn = screen.getByRole('button', { name: /检测到中文标点/ })
    fireEvent.click(locateBtn)
    expect(onLocate).toHaveBeenCalledWith({ start: 5, end: 6 })
  })
})

describe('PromptSection CodeMirror 6 editor, CLIP 3-segment meter, and telemetry popover', () => {
  const t = fallbackTranslate('en')

  it('renders CodeMirror 6 editor, 3-segment CLIP meter, style pill, and telemetry popover without redundant lang hint', () => {
    const patchForm = vi.fn()

    const props: Record<string, unknown> = {
      t,
      mediaMode: 'image',
      prompt: '1girl, (serafuku:1.2), rim light',
      patchForm,
      promptMaxChars: 2000,
      promptStyle: 'danbooru',
      englishPromptHint: true,
      lexiconCount: 30000,
      refineGroups: [],
      promptAnnotations: [
        {
          id: 'ann-1',
          from: 7,
          to: 21,
          kind: 'weak',
          source: 'affinity',
          title: 'serafuku',
          zh: '水手服',
        },
      ],
      clipBudget: {
        content: 162,
        chunkSize: 75,
        chunks: 3,
        boundaries: [12, 24],
        overflow: true,
        tone: 'warn',
      },
    }
    const { container } = render(<PromptSection {...(props as any)} />)

    // CodeMirror 6 编辑器已挂载，且冗余的 `.ofs-prompt-lang-hint` 段落已被移除。
    expect(container.querySelector('.cm-editor')).not.toBeNull()
    expect(container.querySelector('.ofs-prompt-lang-hint')).toBeNull()
    // 3 段式 CLIP 微型刻度条 + 读数 + 模型口径微标。
    expect(container.querySelectorAll('.ofs-clip-meter-seg')).toHaveLength(3)
    expect(screen.getByText(/162\s*\/\s*75/)).toBeInTheDocument()
    expect(screen.getByText('Tags')).toBeInTheDocument()

    // 点击底栏遥测触发器弹出引擎状态 Popover。
    const trigger = container.querySelector('.ofs-telemetry-trigger') as HTMLButtonElement
    expect(trigger).not.toBeNull()
    fireEvent.click(trigger)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    expect(screen.getByText('Offline Prompt Engine')).toBeInTheDocument()
  })

  it('adjustWeightAt steps weights by 0.1, clamps to [0.3, 1.6], and unwraps at 1.0', () => {
    const up = adjustWeightAt('1girl, serafuku, smile', 9, 9, 0.1)
    expect(up?.insert).toBe('(serafuku:1.1)')

    const unwrap = adjustWeightAt('1girl, (serafuku:1.1), smile', 10, 10, -0.1)
    expect(unwrap?.insert).toBe('serafuku')

    const clampHigh = adjustWeightAt('(serafuku:1.6)', 3, 3, 0.1)
    expect(clampHigh).toBeNull()

    const clampLow = adjustWeightAt('(serafuku:0.4)', 3, 3, -0.2)
    expect(clampLow?.insert).toBe('(serafuku:0.3)')
  })

  it('AttributionOverlay ranks top responsive tokens at a canvas point', () => {
    const mapA = new Uint8Array(64 * 64)
    const mapB = new Uint8Array(64 * 64)
    mapA[0] = 240
    mapB[0] = 120
    const toB64 = (arr: Uint8Array) => Buffer.from(arr).toString('base64')
    const tokens = [
      { text: 'serafuku', from: 0, to: 8, peak: 0.94, map: toB64(mapA) },
      { text: 'rim light', from: 10, to: 19, peak: 0.47, map: toB64(mapB) },
    ]
    const top = topTokensAtPoint(tokens, 0.001, 0.001, 64, 3)
    expect(top).toHaveLength(2)
    expect(top[0]?.token.text).toBe('serafuku')
    expect(top[1]?.token.text).toBe('rim light')

    const { container } = render(
      <AttributionOverlay
        attribution={{ grid: 64, tokens }}
        activeTokenIndex={0}
        inspectMode={true}
        onPickTokens={vi.fn()}
      />,
    )
    expect(container.querySelector('canvas.ofs-attribution-overlay.is-inspect')).not.toBeNull()
  })

  it('PromptEditor mounts CodeMirror tooltip container onto document.body and cleans it up on unmount', () => {
    const existing = new Set(Array.from(document.body.children))
    const { container, unmount } = render(
      <div className="ofs-panel" style={{ overflow: 'hidden' }}>
        <PromptEditor value="soft" onChange={vi.fn()} />
      </div>,
    )

    const panel = container.querySelector('.ofs-panel')!
    expect(panel.querySelector('.cm-editor')).not.toBeNull()

    const extraBodyChildren = Array.from(document.body.children).filter(
      (el) => !existing.has(el) && el !== container,
    )
    expect(extraBodyChildren).toHaveLength(1)
    const tooltipContainer = extraBodyChildren[0] as HTMLElement
    expect(tooltipContainer.parentElement).toBe(document.body)
    expect(panel.contains(tooltipContainer)).toBe(false)

    unmount()
    expect(document.body.contains(tooltipContainer)).toBe(false)
  })
})
