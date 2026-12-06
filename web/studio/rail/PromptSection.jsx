/**
 * 左栏第 1 节：提示词输入、英译/润色、未配置模型气泡引导、
 * 动态多选微调抽屉以及双栏对照编辑弹窗。
 */

import React from 'react'

import { LIMITS } from '../../../shared/contract.js'

import { Tooltip } from '../../components/Tooltip.jsx'
import { formatText } from '../../logic/format.js'
import { applyTagInsert, caretToken } from '../../logic/promptTags.js'
import { Icon } from '../icons.jsx'
import { Drawer, useAnimateOpen } from './Drawer.jsx'
import { Fieldset } from './Fieldset.jsx'
import { PromptLintBar } from './PromptLintBar.jsx'
import { PromptCompareModal } from './PromptCompareModal.jsx'
import { TagSuggest } from './TagSuggest.jsx'
import { VIDEO_LEXICON } from '../../../shared/video-prompt.js'

const VIDEO_QUICK_CHIPS = VIDEO_LEXICON.filter((item) =>
  [
    'cam-slow-zoom-in',
    'cam-orbit',
    'cam-handheld',
    'mot-turn-head',
    'mot-hair-wind',
    'pac-slow-motion',
  ].includes(item.id),
)

const PROMPT_MAX = LIMITS.prompt.maxChars

export function PromptSection({
  t,
  prompt,
  promptMaxChars = PROMPT_MAX,
  patchForm,
  generate,
  translating,
  translate,
  translatingI2v = false,
  translateI2v,
  isVideo = false,
  hasFirstFrame = false,
  enhancing,
  mergingRefine,
  enhance,
  englishPromptHint,
  refineGroups,
  refineOriginPrompt,
  refineSelectedIds,
  refineNotice,
  dismissRefineNotice,
  toggleRefineOption,
  clearRefineSelection,
  applyRefineTweaks,
  restoreRefineOrigin,
  toggleRefine,
  onOpenAssistantSettings,
  onOpenCompare,
  canReset = false,
  resetDisabled = false,
  onResetParams,
  // L1 提示词智能：联想候选 / 质检结果 / 模型口径（由 usePromptTags 注入）。
  tagSuggestions = [],
  tagSuggestOpen = false,
  tagSuggestIndex = -1,
  tagSuggestStyle = '',
  onTagSuggestPick,
  onTagSuggestClose,
  onTagSuggestMove,
  onTagSuggestHover,
  lintIssues = [],
  onLintFix,
  onLintDismiss,
  lexiconCount = 0,
  clipBudget = null,
  onCaretChange,
  promptStyle = '',
}) {
  // 润色建议默认展开，头部可收起。
  const [refineOpen, setRefineOpen] = React.useState(true)
  const [compareOpen, setCompareOpen] = React.useState(false)
  const actionsWrapRef = React.useRef(null)
  const inputRef = React.useRef(null)
  React.useLayoutEffect(() => {
    const input = inputRef.current
    if (!input || typeof getComputedStyle !== 'function') return undefined
    const fit = () => {
      const style = getComputedStyle(input)
      const minimum = parseFloat(style.getPropertyValue('--ofs-prompt-min')) || 108
      const maximum = parseFloat(style.getPropertyValue('--ofs-prompt-max')) || 220
      const scrollTop = input.scrollTop
      input.style.height = '0px'
      input.style.height = `${Math.min(maximum, Math.max(minimum, input.scrollHeight))}px`
      input.scrollTop = scrollTop
    }
    fit()
    let lastWidth = input.parentElement.clientWidth
    let resizeFrame = null
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      const width = input.parentElement.clientWidth
      if (width === lastWidth) return
      lastWidth = width
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame)
      resizeFrame = requestAnimationFrame(fit)
    }) : null
    if (observer) observer.observe(input.parentElement)
    window.addEventListener('resize', fit)
    return () => {
      observer?.disconnect()
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame)
      window.removeEventListener('resize', fit)
    }
  }, [prompt])
  const animateOpen = useAnimateOpen()
  const promptLength = prompt.length
  const nearCharLimit = promptLength >= Math.floor(promptMaxChars * 0.85)
  const clipTitle = clipBudget
    ? `${promptLength} / ${promptMaxChars} · ${formatText(t('studio.clip.budgetHint'), {
        chunks: clipBudget.chunks,
        chunkSize: clipBudget.chunkSize,
      })}`
    : undefined
  const selectedIds = Array.isArray(refineSelectedIds) ? refineSelectedIds : []
  const selectedCount = selectedIds.length
  const busy = Boolean(enhancing || mergingRefine || translating)
  const hasOrigin = typeof refineOriginPrompt === 'string' && refineOriginPrompt.length > 0
  const showUnconfigured = Boolean(refineNotice && refineNotice.kind === 'unconfigured')

  // 点击气泡外区域或按 Esc 时自动收起未配置提示。
  React.useEffect(() => {
    if (!showUnconfigured || typeof document === 'undefined') return undefined
    function handlePointerDown(event) {
      if (actionsWrapRef.current && !actionsWrapRef.current.contains(event.target)) {
        if (typeof dismissRefineNotice === 'function') dismissRefineNotice()
      }
    }
    function handleKeyDown(event) {
      if (event.key === 'Escape' && typeof dismissRefineNotice === 'function') {
        dismissRefineNotice()
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [showUnconfigured, dismissRefineNotice])

  function handleOptionClick(option) {
    if (typeof toggleRefineOption === 'function') {
      toggleRefineOption(option.id)
      return
    }
    if (typeof toggleRefine === 'function') {
      toggleRefine(option.text)
    }
  }

  function handleOpenSettings() {
    if (typeof dismissRefineNotice === 'function') dismissRefineNotice()
    if (typeof onOpenAssistantSettings === 'function') onOpenAssistantSettings()
  }

  /** 插入联想候选：替换光标片段并补逗号，然后把光标放回新词之后。 */
  function pickSuggestion(item) {
    if (!item || typeof item.tag !== 'string' || !item.tag) return
    const input = inputRef.current
    const caret = input && Number.isFinite(input.selectionStart) ? input.selectionStart : prompt.length
    const token = caretToken(prompt, caret)
    const next = applyTagInsert(prompt, token, item.tag, { style: tagSuggestStyle })
    patchForm({ prompt: next.text })
    if (typeof onTagSuggestPick === 'function') onTagSuggestPick(item)
    if (input) {
      requestAnimationFrame(() => {
        input.focus()
        input.setSelectionRange(next.caret, next.caret)
      })
    }
  }

  const resetAction = canReset && typeof onResetParams === 'function' ? (
    <button
      type="button"
      className="ofs-text-action ofs-reset-params"
      onClick={onResetParams}
      disabled={resetDisabled}
      title={t('studio.rail.restoreOriginal')}
    >
      <Icon name="undo" size={12} />
      <span>{t('studio.rail.restoreOriginal')}</span>
    </button>
  ) : null

  return (
    <Fieldset
      title={t('studio.prompt')}
      action={(
        <>
          {resetAction}
          <Tooltip text={t('studio.promptTooltip')} />
        </>
      )}
    >
      <div className="ofs-composer">
        <div className="ofs-composer-anchor">
          <textarea
            ref={inputRef}
            className="ofs-composer-input"
            aria-label={t('studio.prompt')}
            aria-autocomplete={tagSuggestOpen ? 'list' : undefined}
            aria-controls={tagSuggestOpen ? 'ofs-tag-suggest' : undefined}
            aria-activedescendant={
              tagSuggestOpen && tagSuggestIndex >= 0 ? `ofs-tag-suggest-${tagSuggestIndex}` : undefined
            }
            value={prompt}
            maxLength={promptMaxChars}
            placeholder={lexiconCount > 0 ? t('studio.promptPlaceholderTags') : t('studio.promptPlaceholder')}
            spellCheck={false}
            onChange={(event) => {
              patchForm({ prompt: event.target.value })
              // 键盘输入不会稳定触发 onSelect，光标位置必须在这里一并回报，
              // 否则联想永远停在「光标 0」而查不到当前正在写的词。
              if (typeof onCaretChange === 'function') onCaretChange(event.target.selectionStart)
            }}
            onSelect={(event) => {
              if (typeof onCaretChange === 'function') onCaretChange(event.target.selectionStart)
            }}
            onClick={(event) => {
              if (typeof onCaretChange === 'function') onCaretChange(event.target.selectionStart)
            }}
            onBlur={() => {
              // 点击候选时 mousedown 已 preventDefault，不会触发 blur；这里只处理真的失焦。
              if (typeof onTagSuggestClose === 'function') onTagSuggestClose()
            }}
            onKeyDown={(event) => {
              const composing = Boolean(event.nativeEvent?.isComposing || event.keyCode === 229)
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !composing) {
                event.preventDefault()
                generate()
                return
              }
              if (!tagSuggestOpen) return
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                if (typeof onTagSuggestMove === 'function') onTagSuggestMove(event.key === 'ArrowDown' ? 1 : -1)
                return
              }
              if (event.key === 'Tab' || (event.key === 'Enter' && !composing)) {
                const item = tagSuggestions[tagSuggestIndex] ?? tagSuggestions[0]
                if (!item) return
                event.preventDefault()
                pickSuggestion(item)
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                if (typeof onTagSuggestClose === 'function') onTagSuggestClose()
              }
            }}
          />
          {tagSuggestOpen && tagSuggestions.length > 0 ? (
            <TagSuggest
              id="ofs-tag-suggest"
              items={tagSuggestions}
              activeIndex={tagSuggestIndex}
              style={tagSuggestStyle}
              onPick={pickSuggestion}
              onHover={typeof onTagSuggestHover === 'function' ? onTagSuggestHover : undefined}
            />
          ) : null}
        </div>
        <div className="ofs-composer-foot">
          <span className="ofs-counter">
            {clipBudget && !nearCharLimit ? (
              <span
                className={`ofs-clip-budget is-${clipBudget.tone}`}
                title={clipTitle}
              >
                {clipBudget.content}/{clipBudget.chunkSize}
                {clipBudget.chunks > 1 ? ` · ${formatText(t('studio.clip.chunkN'), { n: clipBudget.chunks })}` : ''}
              </span>
            ) : (
              <span
                className={nearCharLimit ? 'ofs-char-count is-warn' : 'ofs-char-count'}
                title={clipTitle}
              >
                {promptLength}/{promptMaxChars}
              </span>
            )}
          </span>
          <span className="ofs-composer-actions-wrap" ref={actionsWrapRef}>
            {showUnconfigured ? (
              <div className="ofs-enhance-popover" role="dialog" aria-label={t('studio.enhance.unconfiguredTitle')}>
                <div className="ofs-enhance-popover-head">
                  <span className="ofs-enhance-popover-title">{t('studio.enhance.unconfiguredTitle')}</span>
                  <button
                    type="button"
                    className="ofs-enhance-popover-close"
                    aria-label={t('studio.guidance.close')}
                    onClick={() => typeof dismissRefineNotice === 'function' && dismissRefineNotice()}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
                <p className="ofs-enhance-popover-body">{t('studio.enhance.unconfiguredBody')}</p>
                <div className="ofs-enhance-popover-foot">
                  <button
                    type="button"
                    className="ofs-enhance-popover-btn"
                    onClick={handleOpenSettings}
                  >
                    {t('studio.enhance.goSettings')}
                  </button>
                </div>
              </div>
            ) : null}

            <span className="ofs-composer-actions">
              {isVideo && hasFirstFrame && typeof translateI2v === 'function' ? (
                <button
                  type="button"
                  className="ofs-text-action ofs-i2v-action"
                  title={t('studio.video.i2vHint')}
                  onClick={translateI2v}
                  disabled={busy || translatingI2v}
                >
                  <Icon name="film" size={13} />
                  {translatingI2v ? t('studio.video.i2vThinking') : t('studio.video.i2vButton')}
                </button>
              ) : null}
              {/* 英译只是把当前提示词换成英文，不改写内容；含中文时在按钮本身做轻量高亮提示，不另起一行占高度。 */}
              <button
                type="button"
                className={englishPromptHint
                  ? 'ofs-text-action ofs-translate-action is-suggested'
                  : 'ofs-text-action ofs-translate-action'}
                title={englishPromptHint ? t('studio.prompt.englishHint') : t('studio.translate.hint')}
                onClick={translate}
                disabled={busy || translatingI2v}
              >
                {translating ? t('studio.translate.thinking') : t('studio.translate.button')}
              </button>
              <button
                type="button"
                className="ofs-text-action"
                onClick={() => enhance({ action: 'initial' })}
                disabled={busy || translatingI2v}
              >
                <Icon name="expandText" size={13} />
                {enhancing ? t('studio.enhance.thinking') : t('studio.enhance.button')}
              </button>
            </span>
          </span>
        </div>
      </div>

      {englishPromptHint ? (
        <p className="ofs-hint is-left ofs-prompt-lang-hint">{t('studio.prompt.englishHint')}</p>
      ) : null}

      {isVideo ? (
        <div className="ofs-video-chips" role="group" aria-label={t('studio.video.motionChips')}>
          {VIDEO_QUICK_CHIPS.map((chip) => {
            const active = String(prompt || '').toLowerCase().includes(chip.tag.toLowerCase())
            return (
              <button
                key={chip.id}
                type="button"
                className={active ? 'ofs-video-chip is-on' : 'ofs-video-chip'}
                title={chip.tag}
                aria-pressed={active}
                onClick={() => {
                  if (typeof toggleRefine === 'function') toggleRefine(chip.tag)
                }}
              >
                {t.lang === 'en' ? chip.tag : chip.zh}
              </button>
            )
          })}
        </div>
      ) : null}

      <PromptLintBar
        t={t}
        issues={lintIssues}
        onFix={(issue) => {
          if (typeof onLintFix === 'function') onLintFix(issue)
        }}
        onDismiss={(issue) => {
          if (typeof onLintDismiss === 'function') onLintDismiss(issue.id)
        }}
      />

      {refineGroups.length > 0 || hasOrigin ? (
        <div className="ofs-refine">
          <div className="ofs-refine-head">
            <span>{t('studio.refine.title')}</span>
            <span className="ofs-refine-head-actions">
              {hasOrigin ? (
                <button
                  type="button"
                  className="ofs-text-action ofs-refine-toggle"
                  onClick={(event) => {
                    if (typeof onOpenCompare === 'function') {
                      onOpenCompare(event && event.currentTarget ? event.currentTarget : null)
                      return
                    }
                    setCompareOpen(true)
                  }}
                  title={t('studio.refine.compareTitle')}
                >
                  <Icon name="expand" size={11} />
                  {t('studio.refine.compare')}
                </button>
              ) : null}
              {hasOrigin ? (
                <button
                  type="button"
                  className="ofs-text-action ofs-refine-toggle"
                  onClick={restoreRefineOrigin}
                  disabled={busy}
                >
                  {t('studio.refine.restoreOrigin')}
                </button>
              ) : null}
              {refineGroups.length > 0 ? (
                <button
                  type="button"
                  className="ofs-text-action ofs-refine-toggle"
                  onClick={() => enhance({ action: 'refresh' })}
                  disabled={busy}
                >
                  {t('studio.refine.refresh')}
                </button>
              ) : null}
              {refineGroups.length > 0 ? (
                <button
                  type="button"
                  className="ofs-text-action ofs-refine-toggle"
                  aria-expanded={refineOpen}
                  onClick={() => setRefineOpen((open) => !open)}
                >
                  {refineOpen ? t('studio.refine.collapse') : t('studio.refine.expand')}
                </button>
              ) : null}
            </span>
          </div>
          {refineGroups.length > 0 ? (
            <Drawer open={refineOpen} animate={animateOpen}>
              <div className="ofs-refine-list">
                {refineGroups.map((group) => (
                  <div className="ofs-refine-group" key={group.dimension}>
                    <span className="ofs-refine-dim">
                      {group.label || t(`studio.refine.${group.dimension}`)}
                    </span>
                    <div className="ofs-suggestions">
                      {group.options.map((option) => {
                        const isSelected = Boolean(option.selected) || (!toggleRefineOption && Boolean(option.applied))
                        const isApplied = Boolean(option.applied)
                        const classes = ['ofs-suggestion']
                        if (isSelected) classes.push('is-on')
                        if (isApplied && !isSelected) classes.push('is-applied')
                        return (
                          <button
                            type="button"
                            key={option.id}
                            className={classes.join(' ')}
                            onClick={() => handleOptionClick(option)}
                            aria-pressed={isSelected}
                            title={option.text}
                            disabled={mergingRefine}
                          >
                            {isApplied && !isSelected ? <Icon name="check" size={11} /> : null}
                            {option.label || option.text}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ))}

                <div className="ofs-refine-footer">
                  <span className="ofs-refine-selection-info">
                    {selectedCount > 0 ? (
                      <>
                        <span>{formatText(t('studio.refine.selectedCount'), { count: selectedCount })}</span>
                        <button
                          type="button"
                          className="ofs-text-action ofs-refine-clear"
                          onClick={clearRefineSelection}
                          disabled={busy}
                        >
                          {t('studio.refine.clearSelection')}
                        </button>
                      </>
                    ) : (
                      <span>{t('studio.refine.selectHint')}</span>
                    )}
                  </span>
                  <button
                    type="button"
                    className={selectedCount > 0 ? 'ofs-refine-apply is-ready' : 'ofs-refine-apply'}
                    onClick={applyRefineTweaks}
                    disabled={selectedCount === 0 || busy}
                  >
                    {mergingRefine ? t('studio.refine.merging') : t('studio.refine.apply')}
                  </button>
                </div>
              </div>
            </Drawer>
          ) : null}
        </div>
      ) : null}

      {typeof onOpenCompare !== 'function' ? (
        <PromptCompareModal
          t={t}
          open={compareOpen && hasOrigin}
          onClose={() => setCompareOpen(false)}
          originPrompt={refineOriginPrompt || ''}
          prompt={prompt}
          maxLength={promptMaxChars}
          patchForm={patchForm}
          onRestoreOrigin={restoreRefineOrigin}
        />
      ) : null}
    </Fieldset>
  )
}
