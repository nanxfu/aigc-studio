/**
 * 左栏第 1 节：提示词输入、英译/润色、未配置模型气泡引导、
 * 动态多选微调抽屉以及双栏对照编辑弹窗。
 */

import React from 'react'

import { LIMITS } from '../../../shared/contract.js'

import { Tooltip } from '../../components/Tooltip.jsx'
import { formatText } from '../../logic/format.js'
import { useAttributionStore } from '../editor/attributionStore.ts'
import { PromptEditor } from '../editor/PromptEditor.jsx'
import { Icon } from '../icons.jsx'
import { registerPromptFocusHost } from '../studioDomRefs.js'
import { Drawer, useAnimateOpen } from './Drawer.jsx'
import { Fieldset } from './Fieldset.jsx'
import { PromptLintBar } from './PromptLintBar.jsx'
import { PromptCompareModal } from './PromptCompareModal.jsx'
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
const EMPTY_BOUNDARIES = Object.freeze([])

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
  // L1 提示词智能：三通道协议（标注 / 光标联想 / 底栏遥测）与质检条。
  tagSuggestStyle = '',
  onTagSuggestPick,
  fetchTagSuggestions,
  lintIssues = [],
  promptAnnotations = [],
  promptTerms = [],
  promptTelemetry = null,
  lintFixAllCount = 0,
  onLintFix,
  onLintFixAll,
  onAnnotationFix,
  onLintDismiss,
  lexiconCount = 0,
  lexiconStatus = null,
  clipBudget = null,
  onCaretChange,
  promptStyle = '',
}) {
  // 润色建议默认展开，头部可收起。
  const [refineOpen, setRefineOpen] = React.useState(true)
  const [compareOpen, setCompareOpen] = React.useState(false)
  const [telemetryOpen, setTelemetryOpen] = React.useState(false)
  const actionsWrapRef = React.useRef(null)
  const editorRef = React.useRef(null)
  const animateOpen = useAnimateOpen()
  const promptLength = prompt.length
  const nearCharLimit = promptLength >= Math.floor(promptMaxChars * 0.85)
  const clipTitle = clipBudget
    ? `${promptLength} / ${promptMaxChars} · ${formatText(t('studio.clip.budgetHint'), {
        chunks: clipBudget.chunks,
        chunkSize: clipBudget.chunkSize,
      })}`
    : undefined
  const activeStyle = promptStyle || tagSuggestStyle || ''
  const styleLabel =
    activeStyle === 'natural'
      ? t('studio.editor.styleNatural')
      : activeStyle === 'danbooru'
        ? t('studio.editor.styleDanbooru')
        : ''
  const engineStatus = promptTelemetry?.engineStatus || {
    lexiconCount,
    semanticState: lexiconStatus?.semantic?.ready
      ? 'ready'
      : lexiconStatus?.semantic?.state || 'idle',
    semanticProgress: lexiconStatus?.semantic?.progress,
    hasAffinity: Array.isArray(lexiconStatus?.affinityPresets) && lexiconStatus.affinityPresets.length > 0,
    prePredictorReady: false,
  }
  const clipSegments = React.useMemo(() => {
    if (!clipBudget) return null
    const size = clipBudget.chunkSize || 75
    const content = Math.max(0, clipBudget.content || 0)
    const seg1 = Math.min(1, content / size)
    const seg2 = Math.min(1, Math.max(0, (content - size) / size))
    const seg3 = Math.min(1, Math.max(0, (content - size * 2) / size))
    return [seg1, seg2, seg3]
  }, [clipBudget])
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

  const postAnnotations = useAttributionStore((s) => s.postAnnotations)
  const attributionSourcePrompt = useAttributionStore((s) => s.sourcePrompt)
  const pickedSpan = useAttributionStore((s) => s.pickedSpan)
  const setActiveCaretPos = useAttributionStore((s) => s.setActiveCaretPos)

  // 归因标注仅在与当前编辑文本完全同源时叠加，防止切图/改词后把旧图偏移套到新文本上。
  const attributionMatchesPrompt =
    Boolean(prompt) && Boolean(attributionSourcePrompt) && attributionSourcePrompt === prompt

  const mergedAnnotations = React.useMemo(() => {
    if (!attributionMatchesPrompt || !Array.isArray(postAnnotations) || postAnnotations.length === 0) {
      return promptAnnotations
    }
    return [...promptAnnotations, ...postAnnotations]
  }, [attributionMatchesPrompt, promptAnnotations, postAnnotations])

  React.useEffect(() => {
    if (!pickedSpan || !attributionMatchesPrompt) return
    editorRef.current?.selectRange(pickedSpan.from, pickedSpan.to)
  }, [pickedSpan, attributionMatchesPrompt])

  // 舞台「从尾帧续写」会把视线带到续写草稿：编辑器挂载后领取一次聚焦请求，
  // 让用户直接写下一段的动作词，不用再回左栏找输入框。
  React.useEffect(() => {
    registerPromptFocusHost(editorRef.current)
    return () => registerPromptFocusHost(null)
  }, [])

  function handleCaretWithAttribution(pos) {
    if (typeof onCaretChange === 'function') onCaretChange(pos)
    setActiveCaretPos(attributionMatchesPrompt ? pos : -1)
  }

  function handleLocateSpan(span) {
    if (!span || !Number.isFinite(span.start)) return
    editorRef.current?.selectRange(span.start, span.end ?? span.start)
  }

  function semanticStateLabel(state, progress) {
    if (state === 'ready') return t('studio.editor.engineReady')
    if (state === 'downloading') {
      const pct = Number.isFinite(progress) ? Math.round(progress * 100) : 0
      return formatText(t('studio.editor.engineDownloading'), { pct })
    }
    if (state === 'paused') return t('studio.editor.enginePaused')
    if (state === 'error') return t('studio.editor.engineError')
    return t('studio.editor.engineIdle')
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
          <PromptEditor
            ref={editorRef}
            mode="studio"
            className="ofs-composer-cm"
            value={prompt}
            maxLength={promptMaxChars}
            ariaLabel={t('studio.prompt')}
            placeholder={lexiconCount > 0 ? t('studio.promptPlaceholderTags') : t('studio.promptPlaceholder')}
            promptStyle={activeStyle}
            annotations={mergedAnnotations}
            terms={promptTerms}
            clipBoundaries={clipBudget && Array.isArray(clipBudget.boundaries) ? clipBudget.boundaries : EMPTY_BOUNDARIES}
            onChange={(next) => patchForm({ prompt: next })}
            onCaretChange={handleCaretWithAttribution}
            onSubmit={generate}
            onApplyFix={onAnnotationFix}
            fetchSuggestions={fetchTagSuggestions}
            onSuggestionPick={onTagSuggestPick}
            t={t}
          />
        </div>
        <div className="ofs-composer-foot">
          <div
            className="ofs-telemetry-wrap"
            onMouseEnter={() => setTelemetryOpen(true)}
            onMouseLeave={() => setTelemetryOpen(false)}
          >
            <button
              type="button"
              className="ofs-telemetry-trigger"
              aria-expanded={telemetryOpen}
              title={clipTitle}
              onClick={() => setTelemetryOpen((open) => !open)}
            >
              {clipBudget && !nearCharLimit ? (
                <span className={`ofs-clip-budget is-${clipBudget.tone}`}>
                  {clipSegments ? (
                    <span className="ofs-clip-meter" aria-hidden="true">
                      {clipSegments.map((ratio, idx) => (
                        <span className="ofs-clip-meter-seg" key={idx}>
                          <span
                            className={`ofs-clip-meter-fill${idx === 2 && ratio > 0 ? ' is-warn' : idx === 1 && ratio > 0 ? ' is-info' : ''}`}
                            style={{ width: `${Math.round(ratio * 100)}%` }}
                          />
                        </span>
                      ))}
                    </span>
                  ) : null}
                  <span>
                    {clipBudget.content}/{clipBudget.chunkSize}
                    {clipBudget.chunks > 1 ? ` · ${formatText(t('studio.clip.chunkN'), { n: clipBudget.chunks })}` : ''}
                  </span>
                </span>
              ) : (
                <span className={nearCharLimit ? 'ofs-char-count is-warn' : 'ofs-char-count'}>
                  {promptLength}/{promptMaxChars}
                </span>
              )}
              {styleLabel ? <span className="ofs-style-pill">{styleLabel}</span> : null}
            </button>

            {telemetryOpen ? (
              <div className="ofs-telemetry-popover" role="tooltip">
                {clipBudget ? (
                  <div className="ofs-telemetry-section">
                    <div className="ofs-telemetry-title">{t('studio.editor.telemetryClipTitle')}</div>
                    <p className="ofs-telemetry-desc">
                      {formatText(t('studio.clip.budgetHint'), {
                        chunks: clipBudget.chunks,
                        chunkSize: clipBudget.chunkSize,
                      })}
                    </p>
                  </div>
                ) : null}
                <div className="ofs-telemetry-section">
                  <div className="ofs-telemetry-title">{t('studio.editor.telemetryEngineTitle')}</div>
                  <div className="ofs-telemetry-row">
                    <span>{t('studio.editor.engineLexicon')}</span>
                    <span>
                      {engineStatus.lexiconCount > 0
                        ? formatText(t('studio.lint.lexicon'), { count: engineStatus.lexiconCount })
                        : t('studio.editor.engineIdle')}
                    </span>
                  </div>
                  <div className="ofs-telemetry-row">
                    <span>{t('studio.editor.engineSemantic')}</span>
                    <span>{semanticStateLabel(engineStatus.semanticState, engineStatus.semanticProgress)}</span>
                  </div>
                  <div className="ofs-telemetry-row">
                    <span>{t('studio.editor.engineAffinity')}</span>
                    <span>
                      {engineStatus.hasAffinity
                        ? t('studio.editor.engineReady')
                        : t('studio.editor.engineIdle')}
                    </span>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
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
        fixAllCount={lintFixAllCount}
        onFix={(issue) => {
          if (typeof onLintFix === 'function') onLintFix(issue)
        }}
        onFixAll={onLintFixAll}
        onLocate={handleLocateSpan}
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
