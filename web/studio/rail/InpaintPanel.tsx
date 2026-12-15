import { useId, useState } from 'react'
import { LIMITS } from '../../../shared/contract.js'
import { formatText } from '../../logic/format.js'
import { presetLabelOf } from '../../logic/generate.js'
import {
  imageToolParametersOf,
  imageToolRangesOf,
  toolPromptPlaceholderOf,
} from '../../logic/imageTool.js'
import { Icon } from '../icons.jsx'
import { toolSubmitRef } from '../studioDomRefs.js'
import {
  ToolAdvancedParameters,
  type ToolAdvancedProps,
  type ToolSamplingPreset,
} from '../stage/ToolAdvancedParameters.tsx'

export interface InpaintPanelState extends Omit<ToolAdvancedProps, 't'> {
  toolPresets: ToolSamplingPreset[]
  presetId: string
  target: { prompt?: string } | null
  mask: { coverage: number } | null
  prompt: string
  strength: number
  strengthMax: number
  count: number
  canSubmit: boolean
  submitting: boolean
  submitBlockedKey: string
  loraConflict: boolean
  closeTool: () => void
  discardTool: () => void
  clearToolLora: () => void
  selectPreset: (id: string) => void
  setPrompt: (value: string) => void
  setStrength: (value: string) => void
  setCount: (value: number) => void
  setSeed: (value: string) => void
  setSteps: (value: string) => void
  setCfg: (value: string) => void
  setNegativePrompt: (value: string) => void
  resetNegativePrompt: () => void
  setToolLora: NonNullable<ToolAdvancedProps['onToolLoraChange']>
  submit: () => unknown
}

/** 局部重绘独立侧栏：参数由工具草稿持有，折叠与放弃确认只属于本组件。 */
export function InpaintPanel({
  t,
  imageTool,
}: {
  t: ToolAdvancedProps['t']
  imageTool: InpaintPanelState
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const advancedId = useId()
  const promptId = useId()
  const hintId = useId()
  const blockedId = useId()
  const toolPreset =
    imageTool.effectivePreset ||
    imageTool.toolPresets.find((item) => item.id === imageTool.presetId)
  const defaults = imageToolParametersOf(toolPreset)
  const { stepsRange, cfgRange } = imageToolRangesOf(toolPreset)
  const changedCount = [
    String(imageTool.seed ?? '').trim() !== '',
    imageTool.negativeActive && imageTool.negativePromptEdited,
    stepsRange && imageTool.steps != null && imageTool.steps !== defaults.steps,
    cfgRange && imageTool.cfg != null && imageTool.cfg !== defaults.cfg,
    Boolean(imageTool.styleLora),
  ].filter(Boolean).length
  const targetPrompt = imageTool.target?.prompt || ''
  const strength = imageTool.strength
  const strengthKey =
    strength <= 0.45
      ? 'subtle'
      : strength <= 0.75
        ? 'structure'
        : strength <= 0.9
          ? 'replace'
          : 'redraw'

  function resetAdvancedParameters() {
    imageTool.setSeed('')
    if (imageTool.negativeActive && imageTool.negativePromptEdited) imageTool.resetNegativePrompt()
    if (stepsRange) imageTool.setSteps(String(defaults.steps))
    if (cfgRange) imageTool.setCfg(String(defaults.cfg))
    if (imageTool.styleLora) imageTool.setToolLora(null)
  }

  return (
    <>
      <div className="ofs-inpaint-head">
        <div className="ofs-inpaint-heading">
          <button
            type="button"
            className="ofs-inpaint-back"
            disabled={imageTool.submitting}
            onClick={imageTool.closeTool}
            aria-label={t('studio.imageTool.backToCreation')}
            title={t('studio.imageTool.leaveHint')}
          >
            <Icon name="chevronLeft" size={16} />
          </button>
          <h2>{t('studio.imageTool.inpaint')}</h2>
        </div>
        <button
          type="button"
          className="ofs-text-action"
          disabled={imageTool.submitting}
          onClick={() => {
            if (imageTool.mask && !confirmDiscard) setConfirmDiscard(true)
            else imageTool.discardTool()
          }}
        >
          {t(confirmDiscard ? 'studio.imageTool.confirmDiscard' : 'studio.imageTool.discard')}
        </button>
      </div>
      {confirmDiscard ? (
        <div className="ofs-inpaint-confirm" role="status">
          <span>{t('studio.imageTool.discardHint')}</span>
          <button
            type="button"
            className="ofs-text-action"
            onClick={() => setConfirmDiscard(false)}
          >
            {t('studio.imageTool.keepEditing')}
          </button>
        </div>
      ) : null}
      <div className="ofs-inpaint-scroll">
        <div>
          <div className="ofs-inpaint-model-row">
            <span className="ofs-tool-label">{t('studio.imageTool.presetLabel')}</span>
            {imageTool.toolPresets.length > 1 ? (
              <select
                className="ofs-tool-select"
                value={imageTool.presetId}
                aria-label={t('studio.imageTool.presetLabel')}
                onChange={(event) => imageTool.selectPreset(event.target.value)}
              >
                {imageTool.toolPresets.map((item) => (
                  <option key={item.id} value={item.id}>
                    {presetLabelOf(item)}
                  </option>
                ))}
              </select>
            ) : toolPreset ? (
              <span className="ofs-tool-preset-name">{presetLabelOf(toolPreset)}</span>
            ) : null}
          </div>
          {toolPreset && Number(toolPreset.steps) <= 8 ? (
            <details className="ofs-inpaint-model-hint">
              <summary>
                {t('studio.imageTool.fastModelAdvice')}
                <Icon name="chevronDown" size={12} />
              </summary>
              <p className="ofs-hint">{t('studio.mask.fastModelHint')}</p>
            </details>
          ) : null}
        </div>
        {imageTool.loraConflict ? (
          <p className="ofs-hint ofs-tool-blocked" role="status">
            {formatText(t('studio.style.crossModelInline'), { model: presetLabelOf(toolPreset) })}{' '}
            <button type="button" className="ofs-text-action" onClick={imageTool.clearToolLora}>
              {t('studio.style.removeForEdit')}
            </button>
          </p>
        ) : null}
        <div className="ofs-inpaint-prompt">
          <div className="ofs-inpaint-prompt-head">
            <label className="ofs-tool-label" htmlFor={promptId}>
              {t('studio.imageTool.inpaintPromptLabel')}
            </label>
            {targetPrompt ? (
              <button
                type="button"
                className="ofs-text-action"
                onClick={() => imageTool.setPrompt(targetPrompt)}
              >
                {t('studio.imageTool.fillOriginalPrompt')}
              </button>
            ) : null}
          </div>
          <textarea
            id={promptId}
            rows={5}
            maxLength={LIMITS.prompt.maxChars}
            value={imageTool.prompt}
            aria-describedby={hintId}
            placeholder={toolPromptPlaceholderOf({ t, toolId: 'inpaint', targetPrompt })}
            onChange={(event) => imageTool.setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key !== 'Enter' ||
                !(event.ctrlKey || event.metaKey) ||
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              )
                return
              event.preventDefault()
              if (imageTool.canSubmit && !imageTool.submitting) imageTool.submit()
            }}
          />
          <p className="ofs-hint" id={hintId}>
            {t(
              targetPrompt
                ? 'studio.imageTool.promptFallbackHint'
                : 'studio.imageTool.promptRequiredHint',
            )}
          </p>
        </div>
        <label className="ofs-inpaint-strength">
          <span className="ofs-inpaint-strength-label">
            <span className="ofs-tool-label">{t('studio.imageTool.strengthLabel')}</span>
            <span className="ofs-inpaint-strength-readout">
              <span>{t(`studio.imageTool.strength.${strengthKey}`)}</span>
              <b className="ofs-tool-readout">{strength.toFixed(2)}</b>
            </span>
          </span>
          <input
            type="range"
            min={LIMITS.strength.min}
            max={imageTool.strengthMax}
            step={LIMITS.strength.step}
            value={strength}
            aria-label={t('studio.imageTool.strengthLabel')}
            aria-valuetext={`${strength.toFixed(2)} · ${t(`studio.imageTool.strength.${strengthKey}`)}`}
            onChange={(event) => imageTool.setStrength(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="ofs-tool-advanced-toggle ofs-inpaint-advanced-toggle"
          aria-expanded={advancedOpen}
          aria-controls={advancedId}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          {t('studio.imageTool.advanced')}
          <span
            className={
              changedCount ? 'ofs-tool-advanced-state is-changed' : 'ofs-tool-advanced-state'
            }
          >
            {changedCount
              ? formatText(t('studio.imageTool.advancedChanged'), { count: changedCount })
              : t('studio.imageTool.advancedRecommended')}
          </span>
          <Icon name="chevronDown" size={12} />
        </button>
        {advancedOpen ? (
          <ToolAdvancedParameters
            {...imageTool}
            t={t}
            layout="inline"
            effectivePreset={toolPreset}
            id={advancedId}
            advancedHasOverrides={changedCount > 0}
            onResetAdvanced={resetAdvancedParameters}
            onSeedChange={imageTool.setSeed}
            onStepsChange={imageTool.setSteps}
            onCfgChange={imageTool.setCfg}
            onNegativePromptChange={imageTool.setNegativePrompt}
            onResetNegativePrompt={imageTool.resetNegativePrompt}
            onToolLoraChange={imageTool.setToolLora}
          />
        ) : null}
      </div>
      <div className="ofs-inpaint-foot">
        <div className="ofs-qty-row">
          <span className="ofs-qty-label">{t('studio.imageTool.countLabel')}</span>
          <div className="ofs-qty" role="group" aria-label={t('studio.imageTool.countLabel')}>
            {Array.from(
              { length: LIMITS.count.max - LIMITS.count.min + 1 },
              (_, index) => index + LIMITS.count.min,
            ).map((count) => (
              <button
                key={count}
                type="button"
                className={imageTool.count === count ? 'ofs-qty-option is-on' : 'ofs-qty-option'}
                aria-label={formatText(t('studio.imageTool.countOption'), { count })}
                aria-pressed={imageTool.count === count}
                onClick={() => imageTool.setCount(count)}
              >
                {count}
              </button>
            ))}
          </div>
        </div>
        <button
          type="button"
          ref={toolSubmitRef}
          className="ofs-btn is-primary ofs-generate"
          disabled={!imageTool.canSubmit || imageTool.submitting}
          aria-busy={imageTool.submitting || undefined}
          aria-describedby={imageTool.submitBlockedKey ? blockedId : undefined}
          onClick={imageTool.submit}
        >
          <Icon name="brush" size={16} />
          {t(imageTool.submitting ? 'studio.imageTool.submitting' : 'studio.imageTool.submit')}
        </button>
        {imageTool.submitBlockedKey ? (
          <p
            id={blockedId}
            className={`ofs-hint ofs-tool-blocked${imageTool.submitBlockedKey === 'studio.imageTool.maskEmpty' ? ' is-guidance' : ''}`}
            role="status"
          >
            {t(imageTool.submitBlockedKey)}
          </p>
        ) : null}
      </div>
    </>
  )
}
