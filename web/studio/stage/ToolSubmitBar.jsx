/**
 * 图片工具的轻量提交栏：MaskEditor / OutpaintEditor 共用的
 * 「预设 + 提示词 + 强度 + 提交」一行。
 *
 * 参数受控展示，只有进阶区的折叠状态留在本组件；参数与拦截原因都来自 `useImageTool`，
 * 通过 Stage 透传进来。提交走工具自己的请求体，与左栏文生图表单完全无关。
 * 扩图通过可选的 `metaLabel` / `metaPercent` 把覆盖率读数换成「新增画面 {percent}%」，
 * 不传时保持局部重绘的既有文案。
 *
 * 结构（对应 `src/styles/stage.css` 的 `.ofs-tool-*`）：
 *   .ofs-tool-bar
 *     ├─ .ofs-tool-bar-head  → 工具名 + 预设（多于一个时给 select 胶囊）
 *     ├─ .ofs-tool-prompt    → 修改描述输入框（默认空，placeholder 是目标作品原提示词）
 *     ├─ .ofs-tool-strength  → 重绘强度滑块 + 读数
 *     ├─ .ofs-tool-mask      → 涂抹覆盖率读数（仅画布工具；扩图用 metaLabel 换文案）
 *     └─ .ofs-tool-actions   → 主按钮 .ofs-tool-submit / 退出 .ofs-tool-exit
 */
import React from 'react'

import { LIMITS } from '../../../shared/contract.js'

import { formatText, percentOf } from '../../logic/format.js'
import { presetLabelOf } from '../../logic/generate.js'
import { toolSubmitRef } from '../studioDomRefs.js'
import { imageToolParametersOf, imageToolRangesOf } from '../../logic/imageTool.js'
import { Icon } from '../icons.jsx'
import { ToolAdvancedParameters } from './ToolAdvancedParameters.tsx'

export function ToolSubmitBar(props) {
  const [advancedOpen, setAdvancedOpen] = React.useState(false)
  const advancedId = React.useId()
  const advancedRef = React.useRef(null)

  React.useEffect(() => {
    if (!advancedOpen) return undefined
    function onPointerDown(event) {
      if (advancedRef.current && !advancedRef.current.contains(event.target)) {
        setAdvancedOpen(false)
      }
    }
    function onKeyDown(event) {
      if (event.key === 'Escape') setAdvancedOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [advancedOpen])
  const {
    t,
    tool,
    presets,
    presetId,
    onPresetChange,
    prompt,
    onPromptChange,
    promptPlaceholder,
    strength,
    strengthMax,
    onStrengthChange,
    maskCoverage,
    // 可选：画布类工具的覆盖率文案模板（如扩图「新增画面 {percent}%」）。
    // 不传时保持既有「已涂抹 {percent}% / 尚未涂抹蒙版」行为。
    metaLabel,
    metaPercent,
    submitting,
    canSubmit,
    blockedKey,
    onSubmit,
    onExit,
  } = props
  const list = Array.isArray(presets) ? presets : []
  // 画布工具才显示覆盖率读数。
  const showCoverage = maskCoverage !== null && maskCoverage !== undefined
  const customMeta = typeof metaLabel === 'string' && metaLabel !== ''
  const percent = percentOf(customMeta ? metaPercent : maskCoverage)
  const max = Number.isFinite(Number(strengthMax)) ? Number(strengthMax) : LIMITS.strength.max
  const value = Number.isFinite(Number(strength)) ? Number(strength) : LIMITS.strength.default
  const busy = submitting === true
  const blocked = !canSubmit && Boolean(blockedKey)
  const showAdvanced = tool?.id === 'inpaint'
  const preset = props.effectivePreset || list.find((item) => item.id === presetId)
  const defaults = imageToolParametersOf(preset)
  const { stepsRange, cfgRange } = imageToolRangesOf(preset)
  const changedCount = [
    String(props.seed ?? '').trim() !== '',
    props.negativeActive && props.negativePromptEdited,
    stepsRange && props.steps != null && props.steps !== defaults.steps,
    cfgRange && props.cfg != null && props.cfg !== defaults.cfg,
    Boolean(props.styleLora),
  ].filter(Boolean).length

  function resetAdvancedParameters() {
    props.onSeedChange?.('')
    if (props.negativeActive && props.negativePromptEdited) props.onResetNegativePrompt?.()
    if (stepsRange) props.onStepsChange?.(String(defaults.steps))
    if (cfgRange) props.onCfgChange?.(String(defaults.cfg))
    if (props.styleLora) props.onToolLoraChange?.(null)
  }

  return (
    <div className="ofs-tool-bar">
      <div className="ofs-tool-row">
        <div className="ofs-tool-bar-head">
          <span className="ofs-tool-name">{tool ? t(tool.labelKey) : ''}</span>
          {list.length > 1 ? (
            <label className="ofs-tool-preset">
              <span className="ofs-tool-preset-label">{t('studio.imageTool.presetLabel')}</span>
              <select
                className="ofs-tool-select"
                value={presetId || ''}
                aria-label={t('studio.imageTool.presetLabel')}
                onChange={(event) => onPresetChange(event.target.value)}
              >
                {list.map((item) => (
                  <option key={item.id} value={item.id}>{presetLabelOf(item)}</option>
                ))}
              </select>
            </label>
          ) : list.length === 1 ? (
            <span className="ofs-tool-preset-name">{presetLabelOf(list[0])}</span>
          ) : null}
        </div>

        <label className="ofs-tool-prompt">
          <span className="ofs-tool-label">{t('studio.imageTool.promptLabel')}</span>
          <textarea
            className="ofs-tool-prompt-input"
            rows={1}
            value={prompt || ''}
            placeholder={promptPlaceholder || ''}
            aria-label={t('studio.imageTool.promptLabel')}
            onChange={(event) => onPromptChange(event.target.value)}
            onKeyDown={(event) => {
              if (!event || event.key !== 'Enter' || event.shiftKey || event.isComposing) return
              if (typeof event.preventDefault === 'function') event.preventDefault()
              if (canSubmit === true && !busy && typeof onSubmit === 'function') onSubmit()
            }}
          />
        </label>

        {tool && tool.id !== 'outpaint' ? (
          <label className="ofs-tool-strength">
            <span className="ofs-tool-label">{t('studio.imageTool.strengthLabel')}</span>
            <input
              type="range"
              className="ofs-tool-range"
              min={LIMITS.strength.min}
              max={max}
              step={LIMITS.strength.step}
              value={value}
              aria-label={t('studio.imageTool.strengthLabel')}
              onChange={(event) => onStrengthChange(event.target.value)}
            />
            <b className="ofs-tool-readout">{value.toFixed(2)}</b>
          </label>
        ) : null}

        {showAdvanced ? (
          <div className="ofs-tool-advanced-anchor" ref={advancedRef}>
            <button
              type="button"
              className="ofs-tool-advanced-toggle"
              aria-expanded={advancedOpen}
              aria-controls={advancedId}
              onClick={() => setAdvancedOpen((open) => !open)}
            >
              {t('studio.imageTool.advanced')}
              <span
                className={
                  changedCount > 0 ? 'ofs-tool-advanced-state is-changed' : 'ofs-tool-advanced-state'
                }
              >
                {changedCount > 0
                  ? formatText(t('studio.imageTool.advancedChanged'), { count: changedCount })
                  : t('studio.imageTool.advancedRecommended')}
              </span>
              <Icon name="chevronDown" size={12} />
            </button>
            {showAdvanced && advancedOpen ? (
              <ToolAdvancedParameters
                {...props}
                effectivePreset={preset}
                id={advancedId}
                changedCount={changedCount}
                advancedHasOverrides={changedCount > 0}
                onResetAdvanced={resetAdvancedParameters}
              />
            ) : null}
          </div>
        ) : null}

        <div className="ofs-tool-actions">
          {showAdvanced ? (
            <div className="ofs-tool-count-inline" role="group" aria-label={t('studio.imageTool.countLabel')}>
              {Array.from(
                { length: LIMITS.count.max - LIMITS.count.min + 1 },
                (_, index) => index + LIMITS.count.min,
              ).map((count) => (
                <button
                  key={count}
                  type="button"
                  className="ofs-chip"
                  aria-label={formatText(t('studio.imageTool.countOption'), { count })}
                  aria-pressed={(props.count ?? 1) === count}
                  onClick={() => props.onCountChange?.(count)}
                >
                  {count}
                </button>
              ))}
            </div>
          ) : null}
          <button
            type="button"
            ref={toolSubmitRef}
            className="ofs-btn is-primary ofs-tool-submit"
            disabled={canSubmit !== true || busy}
            aria-busy={busy ? 'true' : undefined}
            onClick={onSubmit}
          >
            {t('studio.imageTool.submit')}
          </button>
          <button type="button" className="ofs-btn is-danger-quiet ofs-tool-exit" disabled={busy} onClick={onExit}>
            {t('studio.imageTool.exit')}
          </button>
        </div>
      </div>

      {showCoverage || blocked ? (
        <div className="ofs-tool-meta">
          {showCoverage ? (
            <p className="ofs-tool-mask ofs-hint">
              {customMeta
                ? formatText(metaLabel, { percent })
                : (percent > 0
                  ? formatText(t('studio.mask.coverage'), { percent })
                  : t('studio.imageTool.maskEmpty'))}
            </p>
          ) : null}
          {blocked ? (
            <p className="ofs-hint ofs-tool-blocked" role="status">{t(blockedKey)}</p>
          ) : null}
        </div>
      ) : null}
      {props.loraConflict ? <p className="ofs-hint ofs-tool-blocked" role="status">
        {formatText(t('studio.style.crossModelInline'), { model: presetLabelOf(list.find((item) => item.id === presetId)) })}
        {' '}<button type="button" className="ofs-chip" onClick={props.onClearToolLora}>{t('studio.style.removeForEdit')}</button>
      </p> : null}
    </div>
  )
}
