import { LIMITS } from '../../../shared/contract.js'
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
import { ToolControlParameters, type ToolControlProps } from './ToolControlParameters.tsx'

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

export interface ToolAdvancedProps extends ToolControlProps {
  t: (key: string) => string
  effectivePreset?: ToolSamplingPreset | null
  variantId?: string
  provider?: string
  count?: number
  seed?: string
  negativePrompt?: string
  negativePromptEdited?: boolean
  negativeActive?: boolean
  steps?: number
  cfg?: number
  styleLora?: ToolLora | null
  onCountChange?: (value: number) => void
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

/** 读取同一份 LoRA 卡片缓存；只选择已可挂载的规格，导入与下载仍由现有风格工具负责。 */
export function ToolAdvancedParameters(props: ToolAdvancedProps & { id: string }) {
  const {
    t,
    effectivePreset: preset,
    variantId = '',
    provider = '',
    count = 1,
    seed = '',
    negativePrompt = '',
    negativePromptEdited,
    negativeActive,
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
      className="ofs-tool-advanced"
      role="group"
      aria-label={t('studio.imageTool.advanced')}
    >
      <ToolControlParameters {...props} key={props.controlTargetPath} />
      <div className="ofs-tool-advanced-field">
        <span className="ofs-tool-label">{t('studio.imageTool.countLabel')}</span>
        <div className="ofs-tool-count" role="group" aria-label={t('studio.imageTool.countLabel')}>
          {Array.from(
            { length: LIMITS.count.max - LIMITS.count.min + 1 },
            (_, i) => i + LIMITS.count.min,
          ).map((value) => (
            <button
              key={value}
              type="button"
              className="ofs-chip"
              aria-pressed={count === value}
              onClick={() => props.onCountChange?.(value)}
            >
              {value}
            </button>
          ))}
        </div>
      </div>
      <div className="ofs-tool-advanced-field is-seed">
        <SeedField
          t={t}
          seed={seed}
          patchForm={(patch: { seed: string }) => props.onSeedChange?.(patch.seed)}
          resetSeed={() => props.onSeedChange?.('')}
        />
      </div>
      {stepsRange && stepsRange.min < stepsRange.max ? (
        <label className="ofs-tool-advanced-field">
          <span className="ofs-tool-label">{t('studio.imageTool.stepsLabel')}</span>
          <span className="ofs-tool-sampling-row">
            <input
              type="range"
              min={stepsRange.min}
              max={stepsRange.max}
              step={1}
              value={steps ?? preset?.steps ?? stepsRange.min}
              aria-label={t('studio.imageTool.stepsLabel')}
              onChange={(event) => props.onStepsChange?.(event.target.value)}
            />
            <b className="ofs-tool-readout">{steps ?? preset?.steps}</b>
          </span>
        </label>
      ) : null}
      {cfgRange && cfgRange.min < cfgRange.max ? (
        <label className="ofs-tool-advanced-field">
          <span className="ofs-tool-label">{t('studio.imageTool.cfgLabel')}</span>
          <span className="ofs-tool-sampling-row">
            <input
              type="range"
              min={cfgRange.min}
              max={cfgRange.max}
              step={0.1}
              value={cfg ?? preset?.cfg ?? cfgRange.min}
              aria-label={t('studio.imageTool.cfgLabel')}
              onChange={(event) => props.onCfgChange?.(event.target.value)}
            />
            <b className="ofs-tool-readout">{Number(cfg ?? preset?.cfg ?? 0).toFixed(1)}</b>
          </span>
        </label>
      ) : null}
      {loraSupported ? (
        <div className="ofs-tool-advanced-field is-lora">
          <label className="ofs-tool-label" htmlFor={`${props.id}-lora`}>
            {t('studio.imageTool.loraLabel')}
          </label>
          <div className="ofs-tool-sampling-row">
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
            <button
              type="button"
              className="ofs-text-action"
              disabled={!styleLora}
              onClick={() => props.onToolLoraChange?.(null)}
            >
              {t('studio.imageTool.loraClear')}
            </button>
          </div>
          {cardsQuery.isError ? (
            <p className="ofs-hint" role="status">
              {t('studio.imageTool.loraLoadFailed')}
            </p>
          ) : null}
        </div>
      ) : null}
      {negativeActive ? (
        <div className="ofs-tool-advanced-field is-negative">
          <div className="ofs-tool-negative-head">
            <label className="ofs-tool-label" htmlFor={`${props.id}-negative`}>
              {t('studio.imageTool.negativeLabel')}
            </label>
            <button
              type="button"
              className="ofs-text-action"
              disabled={!negativePromptEdited}
              onClick={props.onResetNegativePrompt}
            >
              {t('studio.imageTool.negativeReset')}
            </button>
          </div>
          <textarea
            id={`${props.id}-negative`}
            rows={2}
            maxLength={LIMITS.negativePrompt.maxChars}
            value={negativePrompt}
            placeholder={t('studio.imageTool.negativePlaceholder')}
            onChange={(event) => props.onNegativePromptChange?.(event.target.value)}
          />
        </div>
      ) : null}
    </div>
  )
}
