import { type CSSProperties, useId, useState } from 'react'
import { LIMITS } from '../../../shared/contract.js'
import { Tooltip } from '../../components/Tooltip.jsx'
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
import { Drawer, useAnimateOpen } from './Drawer.jsx'
import { Fieldset } from './Fieldset.jsx'
import { StepSlider } from './StepSlider.tsx'

export interface InpaintPanelState extends Omit<ToolAdvancedProps, 't'> {
  toolPresets: ToolSamplingPreset[]
  presetId: string
  target: { prompt?: string } | null
  mask: { coverage: number } | null
  prompt: string
  strength: number
  strengthMax: number
  strengthAuto?: boolean
  resetStrength: () => boolean
  count: number
  canSubmit: boolean
  submitting: boolean
  submitBlockedKey: string
  loraConflict: boolean
  closeTool: () => void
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

/** 工具草稿持有参数与蒙版；Rail 只持有两节抽屉的局部开合状态。 */
export function InpaintPanel({
  t,
  imageTool,
}: {
  t: ToolAdvancedProps['t']
  imageTool: InpaintPanelState
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [negativeOpen, setNegativeOpen] = useState(false)
  const animateOpen = useAnimateOpen()
  const advancedId = useId()
  const hintId = useId()
  const blockedId = useId()
  const toolPreset =
    imageTool.effectivePreset ||
    imageTool.toolPresets.find((item) => item.id === imageTool.presetId)
  const defaults = imageToolParametersOf(toolPreset)
  const { stepsRange, cfgRange } = imageToolRangesOf(toolPreset)
  const changedCount = [
    String(imageTool.seed ?? '').trim() !== '',
    stepsRange && imageTool.steps != null && imageTool.steps !== defaults.steps,
    cfgRange && imageTool.cfg != null && imageTool.cfg !== defaults.cfg,
    Boolean(imageTool.styleLora),
  ].filter(Boolean).length
  const targetPrompt = imageTool.target?.prompt || ''
  const negativeText = String(imageTool.negativePrompt ?? '')
  const strength = imageTool.strength
  const strengthKey =
    strength <= 0.45
      ? 'subtle'
      : strength <= 0.75
        ? 'structure'
        : strength <= 0.9
          ? 'replace'
          : 'redraw'
  const strengthLabel = t(`studio.imageTool.strength.${strengthKey}`)
  const strengthReadout = `${strengthLabel} · ${strength.toFixed(2)}`

  function resetAdvancedParameters() {
    imageTool.setSeed('')
    if (stepsRange) imageTool.setSteps(String(defaults.steps))
    if (cfgRange) imageTool.setCfg(String(defaults.cfg))
    if (imageTool.styleLora) imageTool.setToolLora(null)
  }

  return (
    <>
      <header className="ofs-panel-head">
        <div className="ofs-panel-head-row">
          <div className="ofs-panel-head-title">
            <h2>{t('studio.imageTool.inpaint')}</h2>
            <span className="ofs-fieldset-readout">
              {imageTool.mask
                ? formatText(t('studio.imageTool.draftStatus'), {
                    percent: Math.round(imageTool.mask.coverage * 100),
                  })
                : t('studio.imageTool.baseImage')}
            </span>
          </div>
          <button
            type="button"
            className="ofs-chip ofs-head-new"
            disabled={imageTool.submitting}
            onClick={imageTool.closeTool}
            title={t('studio.imageTool.leaveHint')}
          >
            {t('studio.imageTool.backToCreation')}
          </button>
        </div>
      </header>
      <div className="ofs-panel-scroll">
        <Fieldset
          title={t('studio.imageTool.inpaintPromptLabel')}
          changed={Boolean(imageTool.prompt.trim() && imageTool.prompt.trim() !== targetPrompt)}
          action={
            targetPrompt ? (
              <button
                type="button"
                className="ofs-text-action"
                onClick={() => imageTool.setPrompt(targetPrompt)}
              >
                {t('studio.imageTool.fillOriginalPrompt')}
              </button>
            ) : null
          }
        >
          <div className="ofs-composer">
            <textarea
              className="ofs-composer-input"
              rows={5}
              maxLength={LIMITS.prompt.maxChars}
              value={imageTool.prompt}
              aria-label={t('studio.imageTool.inpaintPromptLabel')}
              aria-describedby={hintId}
              spellCheck={false}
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
          </div>
          <p className="ofs-hint is-left" id={hintId}>
            {t(
              targetPrompt
                ? 'studio.imageTool.promptFallbackHint'
                : 'studio.imageTool.promptRequiredHint',
            )}
          </p>
        </Fieldset>
        <Fieldset
          title={t('studio.imageTool.strengthLabel')}
          changed={!imageTool.strengthAuto}
          action={
            <>
              <span className="ofs-fieldset-readout">
                <span>{strengthLabel}</span> · {strength.toFixed(2)}
              </span>
              {toolPreset && Number(toolPreset.steps) <= 8 ? (
                <Tooltip text={t('studio.mask.fastModelHint')} />
              ) : null}
              {!imageTool.strengthAuto ? (
                <button
                  type="button"
                  className="ofs-text-action"
                  onClick={imageTool.resetStrength}
                >
                  {t('studio.imageTool.strengthReset')}
                </button>
              ) : null}
            </>
          }
        >
          <StepSlider
            label={t('studio.imageTool.strengthLabel')}
            showHeader={false}
            valueText={strengthReadout}
            min={LIMITS.strength.min}
            max={imageTool.strengthMax}
            step={LIMITS.strength.step}
            value={strength}
            onChange={(value) => imageTool.setStrength(String(value))}
          />
        </Fieldset>
        {imageTool.negativeActive ? (
          <Fieldset
            title={t('studio.imageTool.negativeLabel')}
            changed={imageTool.negativePromptEdited === true}
            action={
              negativeOpen ? null : (
                <span className="ofs-fieldset-readout">
                  {negativeText.trim() || t('studio.imageTool.negativeEmpty')}
                </span>
              )
            }
            toggle={() => setNegativeOpen((open) => !open)}
            open={negativeOpen}
          >
            <Drawer open={negativeOpen} animate={animateOpen}>
              <div className="ofs-param-stack">
                <textarea
                  className="ofs-negative-input"
                  rows={3}
                  maxLength={LIMITS.negativePrompt.maxChars}
                  value={negativeText}
                  aria-label={t('studio.imageTool.negativeLabel')}
                  placeholder={t('studio.imageTool.negativePlaceholder')}
                  spellCheck={false}
                  onChange={(event) => imageTool.setNegativePrompt(event.target.value)}
                />
                {imageTool.negativePromptEdited ? (
                  <button
                    type="button"
                    className="ofs-text-action ofs-reset-params"
                    onClick={imageTool.resetNegativePrompt}
                  >
                    {t('studio.imageTool.negativeReset')}
                  </button>
                ) : null}
              </div>
            </Drawer>
          </Fieldset>
        ) : null}
        <Fieldset
          title={t('studio.imageTool.advanced')}
          changed={changedCount > 0}
          action={
            <span className="ofs-fieldset-readout">
              {changedCount
                ? formatText(t('studio.imageTool.advancedChanged'), { count: changedCount })
                : t('studio.imageTool.advancedRecommended')}
            </span>
          }
          toggle={() => setAdvancedOpen((open) => !open)}
          open={advancedOpen}
        >
          <Drawer open={advancedOpen} animate={animateOpen}>
            <ToolAdvancedParameters
              {...imageTool}
              t={t}
              effectivePreset={toolPreset}
              id={advancedId}
              advancedHasOverrides={changedCount > 0}
              onResetAdvanced={resetAdvancedParameters}
              onSeedChange={imageTool.setSeed}
              onStepsChange={imageTool.setSteps}
              onCfgChange={imageTool.setCfg}
              onToolLoraChange={imageTool.setToolLora}
            />
          </Drawer>
        </Fieldset>
        {imageTool.loraConflict ? (
          <p className="ofs-hint ofs-tool-blocked is-left" role="status">
            {formatText(t('studio.style.crossModelInline'), { model: presetLabelOf(toolPreset) })}{' '}
            <button type="button" className="ofs-text-action" onClick={imageTool.clearToolLora}>
              {t('studio.style.removeForEdit')}
            </button>
          </p>
        ) : null}
      </div>
      <div className="ofs-panel-foot">
        <div className="ofs-qty-row">
          <span className="ofs-qty-label">{t('studio.imageTool.countLabel')}</span>
          <div
            className="ofs-qty"
            role="group"
            aria-label={t('studio.imageTool.countLabel')}
            style={{ '--ofs-qty-index': String(imageTool.count - LIMITS.count.min) } as CSSProperties}
          >
            <span className="ofs-qty-thumb" aria-hidden="true" />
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
