/** 扩图的舞台提交栏。局部重绘的参数与提交由 InpaintPanel 持有。 */
import { formatText, percentOf } from '../../logic/format.js'
import { presetLabelOf } from '../../logic/generate.js'
import { toolSubmitRef } from '../studioDomRefs.js'
import type { ToolSamplingPreset } from './ToolAdvancedParameters.tsx'

interface OutpaintSubmitProps {
  t: (key: string) => string
  presets?: ToolSamplingPreset[]
  presetId?: string
  onPresetChange: (value: string) => void
  prompt?: string
  onPromptChange: (value: string) => void
  promptPlaceholder?: string
  metaLabel?: string
  metaPercent?: number
  submitting?: boolean
  canSubmit?: boolean
  blockedKey?: string
  onSubmit: () => unknown
  onExit: () => void
}

export function ToolSubmitBar({
  t,
  presets = [],
  presetId,
  onPresetChange,
  prompt,
  onPromptChange,
  promptPlaceholder,
  metaLabel,
  metaPercent,
  submitting,
  canSubmit,
  blockedKey,
  onSubmit,
  onExit,
}: OutpaintSubmitProps) {
  return (
    <div className="ofs-tool-bar">
      <div className="ofs-tool-row">
        <div className="ofs-tool-bar-head">
          {presets.length > 1 ? (
            <label className="ofs-tool-preset">
              <span className="ofs-tool-preset-label">{t('studio.imageTool.presetLabel')}</span>
              <select
                className="ofs-tool-select"
                value={presetId || ''}
                aria-label={t('studio.imageTool.presetLabel')}
                onChange={(event) => onPresetChange(event.target.value)}
              >
                {presets.map((item) => (
                  <option key={item.id} value={item.id}>
                    {presetLabelOf(item)}
                  </option>
                ))}
              </select>
            </label>
          ) : presets.length === 1 ? (
            <span className="ofs-tool-preset-name">{presetLabelOf(presets[0])}</span>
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
              if (
                event.key !== 'Enter' ||
                event.shiftKey ||
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              )
                return
              event.preventDefault()
              if (canSubmit && !submitting) onSubmit()
            }}
          />
        </label>
        <div className="ofs-tool-actions">
          <button
            type="button"
            ref={toolSubmitRef}
            className="ofs-btn is-primary ofs-tool-submit"
            disabled={!canSubmit || submitting}
            aria-busy={submitting || undefined}
            onClick={onSubmit}
          >
            {t('studio.imageTool.submit')}
          </button>
          <button
            type="button"
            className="ofs-btn is-danger-quiet ofs-tool-exit"
            disabled={submitting}
            onClick={onExit}
          >
            {t('studio.imageTool.exit')}
          </button>
        </div>
      </div>
      {metaLabel || blockedKey ? (
        <div className="ofs-tool-meta">
          {metaLabel ? (
            <p className="ofs-tool-mask ofs-hint">
              {formatText(metaLabel, { percent: percentOf(metaPercent) })}
            </p>
          ) : null}
          {blockedKey ? (
            <p className="ofs-hint ofs-tool-blocked" role="status">
              {t(blockedKey)}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
