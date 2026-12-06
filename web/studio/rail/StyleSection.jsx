/**
 * 左栏「风格」（Style LoRA）：
 *
 * 面向支持动态 LoRA 的 FLUX.2 底座（如 `flux2-klein-4b`）：
 *  - 提供内置开源风格 LoRA（像素风 / 复古像素 / 2×2 多视角等），及自定义 HF LoRA；
 *  - 支持一键锁定当前风格：点击「新建创作」清空提示词与种子时仍保留所选 LoRA 与强度；
 *  - 若所选 LoRA 带触发词（如 `PXART4`），提交任务时由 Host 自动前置，不污染用户草稿。
 */

import React from 'react'

import {
  STYLE_LORAS,
  LORA_SCALE_BOUNDS,
  STYLE_LORA_LOADERS,
  STYLE_LORA_UNSUPPORTED_PROVIDERS,
  styleLoraById,
  loraFamilyOf,
  styleLoraCompatibility,
} from '../../../shared/game-styles.js'
import { importLocalLora } from '../../api/localModels.js'
import { desktop } from '../../runtime.js'
import { activeQualityModeOf, modeSwitchPatch } from '../../../shared/variants.js'
import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'
import { Drawer, useAnimateOpen } from './Drawer.jsx'
import { Fieldset } from './Fieldset.jsx'

const STYLE_CHOICES = [
  ...STYLE_LORAS,
  { id: 'custom', repo: '', weight: '', scale: LORA_SCALE_BOUNDS.default, trigger: '' },
]

export function StyleSection({
  t,
  activePreset,
  provider = '',
  styleLora = null,
  styleLocked = false,
  patchForm,
  changed = false,
  variantId = '',
  fields = {},
  localGpu = null,
}) {
  const loader = String(activePreset?.pipeline?.loader || activePreset?.loraLoader || '').trim()
  const supportedModel = Boolean(
    activePreset
    && activePreset.mediaType !== 'video'
    && activePreset.inpaintOnly !== true
    && STYLE_LORA_LOADERS.includes(loader),
  )
  const animateOpen = useAnimateOpen()
  const activeId = styleLora && typeof styleLora === 'object'
    ? (styleLoraById(styleLora.id) ? styleLora.id : 'custom')
    : 'none'
  const [open, setOpen] = React.useState(() => activeId !== 'none')
  const [localPath, setLocalPath] = React.useState('')
  const [importState, setImportState] = React.useState({ busy: false, message: '' })
  const family = loraFamilyOf(activePreset)
  const mode = activeQualityModeOf(activePreset, variantId)
  const compatibility = styleLoraCompatibility(styleLora, activePreset, provider, mode)
  async function importFile(path = localPath) {
    if (!path || importState.busy) return
    setImportState({ busy: true, message: '' })
    let result
    try {
      result = await importLocalLora({ path, family, basePresetId: activePreset.id, compatibleModes: [activeQualityModeOf(activePreset, variantId)] })
    } catch {
      result = { ok: false, message: t('studio.style.importFailed') }
    }
    if (result.ok && result.lora) {
      // 读卡器已经给出建议权重与训练触发词：优先用卡片值，用户此前的手填值仍然优先。
      const lora = result.lora
      const range = lora.weightRange && Number.isFinite(lora.weightRange.min) && Number.isFinite(lora.weightRange.max)
        ? lora.weightRange
        : null
      const suggestedScale = range
        ? Math.round(((range.min + range.max) / 2) * 100) / 100
        : LORA_SCALE_BOUNDS.default
      patchForm({
        styleLora: {
          ...lora,
          scale: Number.isFinite(Number(styleLora?.scale)) ? styleLora.scale : suggestedScale,
          trigger: styleLora?.trigger || lora.trigger || '',
        },
      })
    }
    setImportState({ busy: false, message: result.ok ? t('studio.style.imported') : result.message || t('studio.style.importFailed') })
  }

  React.useEffect(() => {
    if (activeId !== 'none') setOpen(true)
  }, [activeId])

  if (!supportedModel) return null

  const providerUnsupported = Boolean(provider && STYLE_LORA_UNSUPPORTED_PROVIDERS.includes(provider))
  const scaleValue = Number.isFinite(Number(styleLora?.scale))
    ? Number(styleLora.scale)
    : LORA_SCALE_BOUNDS.default
  const pct = Math.max(
    0,
    Math.min(100, ((scaleValue - LORA_SCALE_BOUNDS.min) / (LORA_SCALE_BOUNDS.max - LORA_SCALE_BOUNDS.min)) * 100),
  )
  const activeLabel = t(`studio.style.preset.${activeId}`)
  const readout = activeId === 'none'
    ? activeLabel
    : `${activeLabel} · ${scaleValue.toFixed(2)}`

  function selectStyle(id) {
    if (id === 'none') {
      patchForm({ styleLora: null, styleLocked: false })
      return
    }
    if (id === 'custom') {
      const currentCustom = activeId === 'custom' && styleLora ? styleLora : null
      patchForm({
        styleLora: {
          id: 'custom',
          repo: currentCustom?.repo || '',
          weight: currentCustom?.weight || '',
          scale: currentCustom?.scale ?? LORA_SCALE_BOUNDS.default,
          trigger: currentCustom?.trigger || '',
          family, basePresetId: activePreset.id,
          compatibleModes: [activeQualityModeOf(activePreset, variantId)],
        },
      })
      return
    }
    const preset = styleLoraById(id)
    if (!preset) return
    patchForm({
      styleLora: {
        id: preset.id,
        repo: preset.repo,
        weight: preset.weight,
        scale: preset.scale,
        trigger: preset.trigger,
      },
    })
  }

  function updateLoraField(patch) {
    const base = styleLora && typeof styleLora === 'object'
      ? styleLora
      : { id: activeId === 'none' ? 'custom' : activeId, repo: '', weight: '', scale: LORA_SCALE_BOUNDS.default, trigger: '' }
    patchForm({ styleLora: { ...base, ...patch } })
  }

  return (
    <Fieldset
      title={t('studio.style.title')}
      changed={changed}
      open={open}
      toggle={() => setOpen((prev) => !prev)}
      action={(
        <>
          {!open ? <span className="ofs-fieldset-readout">{readout}</span> : null}
          {activeId !== 'none' ? (
            <button
              type="button"
              className={styleLocked ? 'ofs-style-lock is-locked' : 'ofs-style-lock'}
              aria-pressed={styleLocked}
              aria-label={t(styleLocked ? 'studio.style.lockedLabel' : 'studio.style.unlockedLabel')}
              title={t(styleLocked ? 'studio.style.lockedHint' : 'studio.style.unlockedHint')}
              onClick={(event) => {
                event.stopPropagation()
                patchForm({ styleLocked: !styleLocked })
              }}
            >
              <Icon name="lock" size={11} />
            </button>
          ) : null}
        </>
      )}
    >
      <Drawer open={open} animate={animateOpen}>
        <div className="ofs-style-stack">
          <div className="ofs-style-chips" role="radiogroup" aria-label={t('studio.style.choose')}>
            {STYLE_CHOICES.filter((item) => {
              if (item.id === 'none' || item.id === 'custom') return true
              const itemFamily = item.family || 'flux2'
              const expectedBase = item.basePresetId !== undefined ? item.basePresetId : 'flux2-klein-4b'
              return itemFamily === family && (!expectedBase || activePreset.id === expectedBase)
            }).map((item) => {
              const selected = activeId === item.id
              const incompatible = item.id !== 'none' && item.id !== 'custom'
                && !styleLoraCompatibility(item, activePreset, provider, mode).ok
              const description = typeof item.description === 'string' ? item.description : ''
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={incompatible}
                  title={incompatible ? t('studio.style.fastOnly') : description || undefined}
                  aria-label={description ? `${t(`studio.style.preset.${item.id}`)}: ${description}` : undefined}
                  className={selected ? 'ofs-style-chip is-on' : 'ofs-style-chip'}
                  onClick={() => selectStyle(item.id)}
                >
                  {t(`studio.style.preset.${item.id}`)}
                  {incompatible ? <span className="ofs-style-availability">{t('studio.style.fastOnly')}</span> : null}
                </button>
              )
            })}
          </div>

          {styleLora && !compatibility.ok ? (
            <div className="ofs-style-conflict" role="status">
              <p className="ofs-style-warn">{t('studio.style.incompatible')}</p>
              <div className="ofs-style-chips">
                <button type="button" className="ofs-chip" onClick={() => patchForm({ styleLora: null })}>{t('studio.style.removeConflict')}</button>
                {compatibility.reason === 'mode' && mode === 'quality' ? (
                  <button type="button" className="ofs-chip" onClick={() => patchForm(modeSwitchPatch(activePreset, 'fast', { ...fields, variantId }, provider, localGpu))}>{t('studio.style.useFast')}</button>
                ) : null}
              </div>
            </div>
          ) : null}

          {activeId !== 'none' ? (
            <>
              <div className="ofs-field">
                <div className="ofs-step-head">
                  <span className="ofs-field-label">{t('studio.style.scale')}</span>
                  <span className="ofs-step-readout">{scaleValue.toFixed(2)}</span>
                </div>
                <div className="ofs-step-slider-wrap" style={{ '--ofs-step-pct': `${pct}%` }}>
                  <div className="ofs-step-track" aria-hidden="true">
                    <span className="ofs-step-track-fill" />
                    <span className="ofs-step-knob" />
                  </div>
                  <input
                    type="range"
                    className="ofs-step-slider"
                    min={LORA_SCALE_BOUNDS.min}
                    max={LORA_SCALE_BOUNDS.max}
                    step={LORA_SCALE_BOUNDS.step}
                    value={scaleValue}
                    aria-label={t('studio.style.scale')}
                    onChange={(event) => updateLoraField({ scale: Number(event.target.value) })}
                  />
                </div>
              </div>

              {activeId === 'custom' ? (
                <div className="ofs-style-custom">
                  <label className="ofs-style-source">
                    <span className="ofs-field-label">{t('studio.style.source')}</span>
                    <select className="ofs-style-input" value={styleLora?.source === 'local' ? 'local' : 'hf'} onChange={(event) => { setImportState({ busy: false, message: '' }); patchForm({ styleLora: { id: 'custom', source: event.target.value, family, basePresetId: activePreset.id, compatibleModes: [activeQualityModeOf(activePreset, variantId)], scale: scaleValue, trigger: '' } }) }}>
                      <option value="hf">Hugging Face</option>
                      <option value="local">{t('studio.style.localFile')}</option>
                    </select>
                  </label>
                  {styleLora?.source === 'local' ? <>
                    <input className="ofs-style-input" value={localPath} onChange={(event) => setLocalPath(event.target.value)} placeholder={t('studio.style.localPath')} aria-label={t('studio.style.localPath')} />
                    <div className="ofs-style-chips">
                      {typeof desktop().pickFile === 'function' ? <button type="button" className="ofs-chip" disabled={importState.busy} onClick={async () => { const path = await desktop().pickFile({ filters: [{ name: 'LoRA', extensions: ['safetensors'] }] }); if (path) { setLocalPath(path); await importFile(path) } }}>{t('studio.style.chooseFile')}</button> : null}
                      <button type="button" className="ofs-chip" disabled={importState.busy || !localPath} onClick={() => void importFile()}>{t(importState.busy ? 'studio.style.importing' : 'studio.style.importFile')}</button>
                    </div>
                    <p className="ofs-hint" role="status">{importState.message || styleLora?.name || t('studio.style.localOnly')}</p>
                    {/* 读卡器结果：用户能在导入后立刻核对底座 / 维度 / 触发词 / 建议权重。 */}
                    {styleLora?.card && styleLora.card.ok ? (
                      <p className="ofs-hint ofs-lora-card" role="note">
                        {formatText(t('studio.style.cardSummary'), {
                          family: styleLora.family || '—',
                          dim: styleLora.card.dim ?? '—',
                          min: styleLora.weightRange?.min ?? LORA_SCALE_BOUNDS.min,
                          max: styleLora.weightRange?.max ?? LORA_SCALE_BOUNDS.max,
                        })}
                        {styleLora.card.triggers?.length > 0 ? (
                          <>
                            {' · '}
                            {formatText(t('studio.style.cardTriggers'), {
                              count: styleLora.card.triggers.length,
                            })}
                          </>
                        ) : null}
                      </p>
                    ) : null}
                    {styleLora?.card?.triggers?.length > 0 ? (
                      <div className="ofs-style-chips ofs-lora-triggers">
                        {styleLora.card.triggers.slice(0, 6).map((trigger) => (
                          <button
                            type="button"
                            key={trigger}
                            className="ofs-chip"
                            title={trigger}
                            onClick={() => updateLoraField({ trigger })}
                          >
                            {trigger}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </> : <>
                  <input
                    type="text"
                    className="ofs-style-input"
                    value={styleLora?.repo || ''}
                    placeholder={t('studio.style.customRepo')}
                    aria-label={t('studio.style.customRepo')}
                    spellCheck={false}
                    onChange={(event) => updateLoraField({ repo: event.target.value })}
                  />
                  <input
                    type="text"
                    className="ofs-style-input"
                    value={styleLora?.weight || ''}
                    placeholder={t('studio.style.customWeight')}
                    aria-label={t('studio.style.customWeight')}
                    spellCheck={false}
                    onChange={(event) => updateLoraField({ weight: event.target.value })}
                  />
                  </>}
                  <input
                    type="text"
                    className="ofs-style-input"
                    value={styleLora?.trigger || ''}
                    placeholder={t('studio.style.customTrigger')}
                    aria-label={t('studio.style.customTrigger')}
                    spellCheck={false}
                    onChange={(event) => updateLoraField({ trigger: event.target.value })}
                  />
                </div>
              ) : (
                <>
                  {activeId === 'spritesheet-2x2' || activeId === 'realism-detail' ? (
                    <p className="ofs-hint ofs-style-note">{t(`studio.style.hint.${activeId}`)}</p>
                  ) : null}
                  {styleLora?.trigger ? (
                    <p className="ofs-hint ofs-style-note">
                      {formatText(t('studio.style.triggerNote'), { trigger: styleLora.trigger })}
                    </p>
                  ) : null}
                </>
              )}

              {providerUnsupported ? (
                <p className="ofs-hint ofs-style-warn" role="status">
                  {t('studio.style.providerUnsupported')}
                </p>
              ) : null}
            </>
          ) : (
            <p className="ofs-hint ofs-style-note">{t('studio.style.hint.none')}</p>
          )}
        </div>
      </Drawer>
    </Fieldset>
  )
}
