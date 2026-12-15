import {
  LORA_SCALE_BOUNDS,
  STYLE_LORAS,
  normalizeLoraSpec,
  styleLoraCompatibility,
  supportsStyleLora,
} from '../../../shared/game-styles.js'
import { activeQualityModeOf } from '../../../shared/variants.js'
import { imageToolRangesOf } from '../../logic/imageTool.js'
import { loraDisplayNameOf } from '../../logic/loraDisplay.js'
import { useLoraCardsQuery } from '../../query/useLoraLibraryQueries.ts'
import { SeedField } from '../rail/SeedField.jsx'
import { StepSlider } from '../rail/StepSlider.tsx'

interface SamplingRange {
  min: number
  max: number
}

export interface ToolSamplingPreset {
  id: string
  steps?: number
  cfg?: number
  stepRange?: SamplingRange | null
  stepsRange?: SamplingRange | null
  cfgRange?: SamplingRange | null
  [key: string]: unknown
}

export interface ToolLora {
  id?: string
  source?: string
  name?: string
  assetId?: string
  repo?: string
  weight?: string
  scale?: number
  [key: string]: unknown
}

export interface ToolAdvancedProps {
  t: (key: string) => string
  effectivePreset?: ToolSamplingPreset | null
  variantId?: string
  provider?: string
  seed?: string
  negativePrompt?: string
  negativePromptEdited?: boolean
  negativeActive?: boolean
  steps?: number
  cfg?: number
  styleLora?: ToolLora | null
  onSeedChange?: (value: string) => void
  onNegativePromptChange?: (value: string) => void
  onResetNegativePrompt?: () => void
  onStepsChange?: (value: string) => void
  onCfgChange?: (value: string) => void
  onToolLoraChange?: (value: ToolLora | null) => void
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function loraKey(lora: ToolLora): string {
  return (
    lora.assetId ||
    `${lora.id || 'custom'}:${lora.repo || ''}:${lora.weight || ''}:${textOf(lora.downloadUrl)}`
  )
}

/** Inpaint 的单层参数内容；开合、负向词与摘要由 Rail 的 Fieldset 持有。 */
export function ToolAdvancedParameters(
  props: ToolAdvancedProps & {
    id: string
    onResetAdvanced?: () => void
    advancedHasOverrides?: boolean
  },
) {
  const {
    t,
    effectivePreset: preset,
    variantId = '',
    provider = '',
    seed = '',
    steps,
    cfg,
    styleLora,
  } = props
  const { stepsRange, cfgRange } = imageToolRangesOf(preset)
  const loraSupported = supportsStyleLora(preset, provider)
  const cardsQuery = useLoraCardsQuery({ enabled: loraSupported })
  const mode = activeQualityModeOf(preset, variantId)
  const builtins: ToolLora[] = STYLE_LORAS.filter((lora) => lora.id !== 'none')
  const cards: ToolLora[] = (cardsQuery.data || []).map((card) => {
    const range = card.weightRange as Partial<SamplingRange> | undefined
    const suggestedScale =
      typeof range?.min === 'number' && typeof range.max === 'number'
        ? Math.round(((range.min + range.max) / 2) * 100) / 100
        : LORA_SCALE_BOUNDS.default
    return {
      ...card,
      id: card.source === 'local' ? 'local' : 'custom',
      source: card.source === 'local' ? 'local' : card.repo && card.weight ? 'hf' : 'url',
      name: textOf(card.name),
      assetId: textOf(card.assetId),
      repo: textOf(card.repo),
      weight: textOf(card.weight),
      scale: typeof card.scale === 'number' ? card.scale : suggestedScale,
    }
  })
  const choices = [...builtins, ...cards]
    .filter(
      (lora) =>
        normalizeLoraSpec(lora).ok && styleLoraCompatibility(lora, preset, provider, mode).ok,
    )
    .filter(
      (lora, index, all) => all.findIndex((other) => loraKey(other) === loraKey(lora)) === index,
    )
  const activeKey = styleLora ? loraKey(styleLora) : ''
  // 原作品可能使用目录外的合法规格，仍可查看与清除。
  if (styleLora && !choices.some((lora) => loraKey(lora) === activeKey)) choices.unshift(styleLora)

  return (
    <div
      id={props.id}
      className="ofs-param-stack"
      role="group"
      aria-label={t('studio.imageTool.advanced')}
    >
      <SeedField
        t={t}
        seed={seed}
        patchForm={(patch: { seed: string }) => props.onSeedChange?.(patch.seed)}
        resetSeed={() => props.onSeedChange?.('')}
      />
      {stepsRange && stepsRange.min < stepsRange.max ? (
        <StepSlider
          label={t('studio.imageTool.stepsLabel')}
          readout={steps ?? preset?.steps}
          min={stepsRange.min}
          max={stepsRange.max}
          value={steps ?? preset?.steps ?? stepsRange.min}
          onChange={(value) => props.onStepsChange?.(String(value))}
        />
      ) : null}
      {cfgRange && cfgRange.min < cfgRange.max ? (
        <StepSlider
          label={t('studio.imageTool.cfgLabel')}
          readout={Number(cfg ?? preset?.cfg ?? 0).toFixed(1)}
          min={cfgRange.min}
          max={cfgRange.max}
          step={0.1}
          value={cfg ?? preset?.cfg ?? cfgRange.min}
          onChange={(value) => props.onCfgChange?.(String(value))}
        />
      ) : null}
      {loraSupported ? (
        <div className="ofs-field">
          <div className="ofs-step-head">
          <label className="ofs-field-label" htmlFor={`${props.id}-lora`}>
            {t('studio.imageTool.loraLabel')}
          </label>
            <button
              type="button"
              className="ofs-text-action"
              disabled={!styleLora}
              onClick={() => props.onToolLoraChange?.(null)}
            >
              {t('studio.imageTool.loraClear')}
            </button>
          </div>
          <select
            id={`${props.id}-lora`}
            value={activeKey}
            onChange={(event) =>
              props.onToolLoraChange?.(
                choices.find((lora) => loraKey(lora) === event.target.value) || null,
              )
            }
          >
            <option value="">{t('studio.imageTool.loraNone')}</option>
            {choices.map((lora) => (
              <option key={loraKey(lora)} value={loraKey(lora)}>
                {loraDisplayNameOf(t, lora)}
              </option>
            ))}
          </select>
          {cardsQuery.isError ? (
            <p className="ofs-hint" role="status">
              {t('studio.imageTool.loraLoadFailed')}
            </p>
          ) : null}
        </div>
      ) : null}
      {props.advancedHasOverrides ? (
        <button
          type="button"
          className="ofs-text-action ofs-reset-params"
          onClick={props.onResetAdvanced}
        >
          {t('studio.imageTool.advancedReset')}
        </button>
      ) : null}
    </div>
  )
}
