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
  loraFamilyLabel,
  styleLoraCompatibility,
} from '../../../shared/game-styles.js'
import { buildRecipeFromForm, recipeToFormPatch } from '../../../shared/lora-recipes.js'
import {
  deleteLocalLoraCard,
  deleteLoraRecipe,
  fetchLocalLoraCards,
  fetchLoraRecipes,
  importLocalLora,
  importLocalLoraFromUrl,
  inspectLoraUrl,
  saveLoraRecipe,
} from '../../api/localModels.js'
import { desktop } from '../../runtime.js'
import { activeQualityModeOf, modeSwitchPatch } from '../../../shared/variants.js'
import { formatText } from '../../logic/format.js'
import { useFocusTrap } from '../hooks/useFocusTrap.js'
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
  presets = [],
  selectPreset = null,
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
    activePreset &&
      activePreset.mediaType !== 'video' &&
      activePreset.inpaintOnly !== true &&
      STYLE_LORA_LOADERS.includes(loader),
  )
  const animateOpen = useAnimateOpen()
  const activeId =
    styleLora && typeof styleLora === 'object'
      ? styleLoraById(styleLora.id)
        ? styleLora.id
        : 'custom'
    : 'none'
  const [open, setOpen] = React.useState(() => activeId !== 'none')
  const [localPath, setLocalPath] = React.useState('')
  const [allowRemoteLookup, setAllowRemoteLookup] = React.useState(true)
  const [inspectUrl, setInspectUrl] = React.useState('')
  const [inspectState, setInspectState] = React.useState({ busy: false, message: '' })
  const [importState, setImportState] = React.useState({ busy: false, message: '' })
  const [downloadState, setDownloadState] = React.useState({ busy: false, message: '' })
  const [cards, setCards] = React.useState([])
  const [recipes, setRecipes] = React.useState([])
  const [recipeName, setRecipeName] = React.useState('')
  const [recipeState, setRecipeState] = React.useState({ busy: false, message: '' })
  const loraRequestRef = React.useRef(0)
  const [modalOpen, setModalOpen] = React.useState(false)
  const openButtonRef = React.useRef(null)
  const closeButtonRef = React.useRef(null)
  const modalPanelRef = React.useRef(null)
  const family = loraFamilyOf(activePreset)

  const invalidateLoraRequests = React.useCallback((resetBusy = true) => {
    loraRequestRef.current += 1
    if (resetBusy) {
      setInspectState((state) => ({ busy: false, message: state.message }))
      setImportState((state) => ({ busy: false, message: state.message }))
      setDownloadState((state) => ({ busy: false, message: state.message }))
    }
  }, [])

  useFocusTrap({
    active: modalOpen,
    panelRef: modalPanelRef,
    initialFocusRef: closeButtonRef,
    returnFocusRef: openButtonRef,
    onClose: () => setModalOpen(false),
  })

  React.useEffect(() => {
    let cancelled = false
    fetchLoraRecipes()
      .then((res) => {
        if (!cancelled && res.ok) setRecipes(res.recipes)
      })
      .catch(() => {})
    fetchLocalLoraCards()
      .then((res) => {
        if (!cancelled && res.ok) setCards(res.cards)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  async function saveCurrentRecipe() {
    const trimmed = recipeName.trim()
    if (!trimmed || recipeState.busy) return
    const draft = buildRecipeFromForm({
      name: trimmed,
      activePreset,
      fields: { ...fields, styleLora },
    })
    if (!draft.ok) {
      setRecipeState({ busy: false, message: draft.message })
      return
    }
    setRecipeState({ busy: true, message: '' })
    try {
      const res = await saveLoraRecipe(draft.value)
      if (res.ok) {
        setRecipes(res.recipes)
        setRecipeName('')
        setRecipeState({ busy: false, message: t('studio.style.recipeSaved') })
      } else {
        setRecipeState({ busy: false, message: res.message || t('studio.style.recipeSaveFailed') })
      }
    } catch {
      setRecipeState({ busy: false, message: t('studio.style.recipeSaveFailed') })
    }
  }

  async function removeRecipe(id) {
    if (!id || recipeState.busy) return
    setRecipeState({ busy: true, message: '' })
    try {
      const res = await deleteLoraRecipe(id)
      if (res.ok) {
        setRecipes(res.recipes)
        setRecipeState({ busy: false, message: '' })
      } else {
        setRecipeState({ busy: false, message: res.message || '' })
      }
    } catch {
      setRecipeState({ busy: false, message: '' })
    }
  }
  const mode = activeQualityModeOf(activePreset, variantId)
  const compatibility = styleLoraCompatibility(styleLora, activePreset, provider, mode)
  const compatiblePresetForFamily = React.useMemo(() => {
    const targetFamily = compatibility.reason === 'family' ? compatibility.expectedFamily : ''
    if (!targetFamily || !Array.isArray(presets) || presets.length === 0) return null
    return (
      presets.find((item) => {
      if (!item || item.mediaType === 'video' || item.inpaintOnly === true) return false
      if (item.cloud?.vendor) return false
      return loraFamilyOf(item) === targetFamily
    }) || null
    )
  }, [compatibility.reason, compatibility.expectedFamily, presets])

  function applyCard(cardEntry) {
    if (!cardEntry || typeof cardEntry !== 'object') return
    const range =
      cardEntry.weightRange &&
      Number.isFinite(cardEntry.weightRange.min) &&
      Number.isFinite(cardEntry.weightRange.max)
      ? cardEntry.weightRange
      : null
    const suggestedScale = range
      ? Math.round(((range.min + range.max) / 2) * 100) / 100
      : LORA_SCALE_BOUNDS.default
    const nextLora =
      cardEntry.source === 'local'
      ? {
          id: 'local',
          source: 'local',
          assetId: cardEntry.assetId,
          name: cardEntry.name || '',
          family: cardEntry.family || '',
          compatibleModes: ['fast', 'quality'],
            scale: Number.isFinite(Number(cardEntry.scale))
              ? Number(cardEntry.scale)
              : suggestedScale,
          trigger: cardEntry.trigger || '',
          ...(range ? { weightRange: range } : {}),
          ...(cardEntry.card ? { card: cardEntry.card } : {}),
        }
      : {
          id: 'custom',
            source:
              cardEntry.repo && cardEntry.weight
                ? 'hf'
                : cardEntry.downloadUrl
                  ? 'url'
                  : cardEntry.source || 'hf',
          provider: cardEntry.provider || '',
          url: cardEntry.url || '',
          downloadUrl: cardEntry.downloadUrl || '',
          repo: cardEntry.repo || '',
          weight: cardEntry.weight || '',
          name: cardEntry.name || cardEntry.card?.name || '',
          family: cardEntry.family || cardEntry.card?.family || '',
          compatibleModes: ['fast', 'quality'],
            scale: Number.isFinite(Number(cardEntry.scale))
              ? Number(cardEntry.scale)
              : suggestedScale,
          trigger: cardEntry.trigger || '',
          ...(range ? { weightRange: range } : {}),
          ...(cardEntry.card ? { card: cardEntry.card } : {}),
        }
    setDownloadState({ busy: false, message: '' })
    patchForm({ styleLora: nextLora })
  }

  async function removeCard(cardId) {
    if (!cardId) return
    try {
      const res = await deleteLocalLoraCard(cardId)
      if (res.ok) setCards(res.cards)
    } catch {}
  }

  async function downloadRemoteLoraToLocal() {
    if (!styleLora?.downloadUrl || downloadState.busy) return
    const requestId = ++loraRequestRef.current
    setDownloadState({ busy: true, message: '' })
    let result
    try {
      result = await importLocalLoraFromUrl({
        downloadUrl: styleLora.downloadUrl,
        url: styleLora.url || '',
        family: styleLora.family || styleLora.card?.family || family,
        name: styleLora.name || styleLora.card?.name || '',
        card: styleLora.card || null,
        trigger: styleLora.trigger || '',
        weightRange: styleLora.weightRange || null,
        allowRemoteLookup,
      })
    } catch {
      result = { ok: false, message: t('studio.style.downloadFailed') }
    }
    if (requestId !== loraRequestRef.current) return
    if (result.ok && result.lora) {
      if (Array.isArray(result.cards)) setCards(result.cards)
      const lora = result.lora
      patchForm({
        styleLora: {
          ...lora,
          compatibleModes: ['fast', 'quality'],
          scale: Number.isFinite(Number(styleLora?.scale))
            ? styleLora.scale
            : LORA_SCALE_BOUNDS.default,
          trigger: styleLora?.trigger || lora.trigger || '',
        },
      })
    }
    setDownloadState({
      busy: false,
      message: result.ok
        ? t('studio.style.downloadedToLocal')
        : result.message || t('studio.style.downloadFailed'),
    })
  }

  async function importFile(path = localPath) {
    if (!path || importState.busy) return
    const requestId = ++loraRequestRef.current
    setImportState({ busy: true, message: '' })
    let result
    try {
      result = await importLocalLora({
        path,
        family,
        compatibleModes: ['fast', 'quality'],
        allowRemoteLookup,
      })
    } catch {
      result = { ok: false, message: t('studio.style.importFailed') }
    }
    if (requestId !== loraRequestRef.current) return
    if (result.ok && result.lora) {
      if (Array.isArray(result.cards)) setCards(result.cards)
      // 读卡器已经给出建议权重与训练触发词：优先用卡片值，用户此前的手填值仍然优先。
      const lora = result.lora
      const range =
        lora.weightRange &&
        Number.isFinite(lora.weightRange.min) &&
        Number.isFinite(lora.weightRange.max)
        ? lora.weightRange
        : null
      const suggestedScale = range
        ? Math.round(((range.min + range.max) / 2) * 100) / 100
        : LORA_SCALE_BOUNDS.default
      patchForm({
        styleLora: {
          ...lora,
          compatibleModes: ['fast', 'quality'],
          scale: Number.isFinite(Number(styleLora?.scale)) ? styleLora.scale : suggestedScale,
          trigger: styleLora?.trigger || lora.trigger || '',
        },
      })
    }
    setImportState({
      busy: false,
      message: result.ok
        ? t('studio.style.imported')
        : result.message || t('studio.style.importFailed'),
    })
  }

  async function inspectRemoteUrl() {
    const targetUrl = inspectUrl.trim()
    if (!targetUrl || inspectState.busy) return
    const requestId = ++loraRequestRef.current
    setInspectState({ busy: true, message: '' })
    setDownloadState({ busy: false, message: '' })
    let result
    try {
      result = await inspectLoraUrl({ url: targetUrl, family, saveCard: true })
    } catch {
      result = { ok: false, message: t('studio.style.inspectFailed') }
    }
    if (requestId !== loraRequestRef.current) return
    if (result.ok && result.inspected) {
      if (Array.isArray(result.cards)) setCards(result.cards)
      const info = result.inspected
      const range =
        info.weightRange &&
        Number.isFinite(info.weightRange.min) &&
        Number.isFinite(info.weightRange.max)
        ? info.weightRange
        : null
      const suggestedScale = range
        ? Math.round(((range.min + range.max) / 2) * 100) / 100
        : LORA_SCALE_BOUNDS.default
      const hasHfSpec = Boolean(info.repo && info.weight)
      patchForm({
        styleLora: {
          id: 'custom',
          source: hasHfSpec ? 'hf' : info.downloadUrl ? 'url' : info.provider || 'hf',
          provider: info.provider || (hasHfSpec ? 'huggingface' : 'civitai'),
          url: info.url || targetUrl,
          downloadUrl: info.downloadUrl || '',
          repo: info.repo || '',
          weight: info.weight || '',
          name: info.card?.name || info.weight || info.repo || '',
          family: info.card?.family || family,
          compatibleModes: ['fast', 'quality'],
          scale: suggestedScale,
          trigger: info.trigger || '',
          weightRange: range || undefined,
          card: info.card || undefined,
        },
      })
    }
    setInspectState({
      busy: false,
      message: result.ok
        ? t('studio.style.inspected')
        : result.message || t('studio.style.inspectFailed'),
    })
  }

  React.useEffect(() => {
    if (activeId !== 'none') setOpen(true)
  }, [activeId])

  if (!activePreset || activePreset.mediaType === 'video' || activePreset.inpaintOnly === true)
    return null

  if (!supportedModel) {
    return (
      <Fieldset
        title={t('studio.style.title')}
        changed={false}
        open={open}
        toggle={() => setOpen((prev) => !prev)}
        action={
          !open ? (
            <span className="ofs-fieldset-readout">{t('studio.style.unsupportedReadout')}</span>
          ) : null
        }
      >
        <Drawer open={open} animate={animateOpen}>
          <p className="ofs-hint ofs-style-note">{t('studio.style.unsupportedModel')}</p>
        </Drawer>
      </Fieldset>
    )
  }

  const providerUnsupported = Boolean(
    provider && STYLE_LORA_UNSUPPORTED_PROVIDERS.includes(provider),
  )
  const scaleValue = Number.isFinite(Number(styleLora?.scale))
    ? Number(styleLora.scale)
    : LORA_SCALE_BOUNDS.default
  const pct = Math.max(
    0,
    Math.min(
      100,
      ((scaleValue - LORA_SCALE_BOUNDS.min) / (LORA_SCALE_BOUNDS.max - LORA_SCALE_BOUNDS.min)) *
        100,
    ),
  )
  const activeLabel = t(`studio.style.preset.${activeId}`)
  const readout = activeId === 'none' ? activeLabel : `${activeLabel} · ${scaleValue.toFixed(2)}`

  function selectStyle(id) {
    if (id === 'none') {
      invalidateLoraRequests()
      patchForm({ styleLora: null, styleLocked: false })
      return
    }
    if (id === 'custom') {
      if (activeId === 'custom' && styleLora) return
      invalidateLoraRequests()
      patchForm({
        styleLora: {
          id: 'custom',
          source: 'hf',
          repo: '',
          weight: '',
          scale: LORA_SCALE_BOUNDS.default,
          trigger: '',
          family: '',
          compatibleModes: ['fast', 'quality'],
        },
      })
      return
    }
    const preset = styleLoraById(id)
    if (!preset) return
    invalidateLoraRequests()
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
    invalidateLoraRequests(false)
    const base =
      styleLora && typeof styleLora === 'object'
      ? styleLora
        : {
            id: activeId === 'none' ? 'custom' : activeId,
            repo: '',
            weight: '',
            scale: LORA_SCALE_BOUNDS.default,
            trigger: '',
          }
    patchForm({ styleLora: { ...base, ...patch } })
  }

  const editor = (
    <div className="ofs-style-stack ofs-style-editor">
          <div className="ofs-style-chips" role="radiogroup" aria-label={t('studio.style.choose')}>
            {STYLE_CHOICES.filter((item) => {
              if (item.id === 'none' || item.id === 'custom') return true
              const itemFamily = item.family || 'flux2'
          const expectedBase =
            item.basePresetId !== undefined ? item.basePresetId : 'flux2-klein-4b'
              return itemFamily === family && (!expectedBase || activePreset.id === expectedBase)
            }).map((item) => {
              const selected = activeId === item.id
          const incompatible =
            item.id !== 'none' &&
            item.id !== 'custom' &&
            !styleLoraCompatibility(item, activePreset, provider, mode).ok
              const description = typeof item.description === 'string' ? item.description : ''
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={incompatible}
                  title={incompatible ? t('studio.style.fastOnly') : description || undefined}
              aria-label={
                description ? `${t(`studio.style.preset.${item.id}`)}: ${description}` : undefined
              }
                  className={selected ? 'ofs-style-chip is-on' : 'ofs-style-chip'}
                  onClick={() => selectStyle(item.id)}
                >
                  {t(`studio.style.preset.${item.id}`)}
              {incompatible ? (
                <span className="ofs-style-availability">{t('studio.style.fastOnly')}</span>
              ) : null}
                </button>
              )
            })}
          </div>

          {styleLora && !compatibility.ok && compatibility.reason !== 'incomplete' ? (
            <div className="ofs-style-conflict" role="status">
              <p className="ofs-style-warn">
                {compatibility.reason === 'family'
                  ? formatText(t('studio.style.conflict.family'), {
                  expected:
                    loraFamilyLabel(compatibility.expectedFamily) ||
                    compatibility.expectedFamily ||
                    '—',
                  actual:
                    loraFamilyLabel(compatibility.actualFamily) ||
                    compatibility.actualFamily ||
                    '—',
                    })
                  : compatibility.reason === 'provider'
                    ? t('studio.style.conflict.provider')
                    : compatibility.reason === 'local'
                      ? t('studio.style.conflict.local')
                      : compatibility.reason === 'needs_download'
                        ? t('studio.style.conflict.needsDownload')
                        : compatibility.reason === 'mode'
                          ? t('studio.style.conflict.mode')
                          : t('studio.style.incompatible')}
              </p>
              <div className="ofs-style-chips">
                {compatibility.reason === 'needs_download' && styleLora.downloadUrl ? (
                  <button
                    type="button"
                    className="ofs-chip"
                    disabled={downloadState.busy}
                    onClick={() => void downloadRemoteLoraToLocal()}
                  >
                {t(
                  downloadState.busy
                    ? 'studio.style.downloadingToLocal'
                    : 'studio.style.downloadToLocal',
                )}
                  </button>
                ) : null}
            {compatibility.reason === 'family' &&
            compatiblePresetForFamily &&
            typeof selectPreset === 'function' ? (
                  <button
                    type="button"
                    className="ofs-chip"
                    onClick={() => {
                      const preserved = styleLora
                      selectPreset(compatiblePresetForFamily)
                      patchForm({ styleLora: preserved })
                    }}
                  >
                    {formatText(t('studio.style.switchCompatibleModel'), {
                  model:
                    compatiblePresetForFamily.short ||
                    compatiblePresetForFamily.label ||
                    compatiblePresetForFamily.id,
                    })}
                  </button>
                ) : null}
                {compatibility.reason === 'mode' && mode === 'quality' ? (
              <button
                type="button"
                className="ofs-chip"
                onClick={() =>
                  patchForm(
                    modeSwitchPatch(
                      activePreset,
                      'fast',
                      { ...fields, variantId },
                      provider,
                      localGpu,
                    ),
                  )
                }
              >
                {t('studio.style.useFast')}
              </button>
                ) : null}
            <button
              type="button"
              className="ofs-chip"
              onClick={() => patchForm({ styleLora: null })}
            >
              {t('studio.style.removeConflict')}
            </button>
              </div>
              {downloadState.message ? (
            <p className="ofs-hint" role="status">
              {downloadState.message}
            </p>
              ) : null}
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
                <select
                  className="ofs-style-input"
                  value={
                    styleLora?.source === 'local'
                      ? 'local'
                      : styleLora?.source === 'url' || styleLora?.source === 'civitai'
                        ? 'url'
                        : 'hf'
                  }
                  onChange={(event) => {
                    invalidateLoraRequests()
                    setImportState({ busy: false, message: '' })
                    setDownloadState({ busy: false, message: '' })
                    setInspectState({ busy: false, message: '' })
                    patchForm({
                      styleLora: {
                        id: 'custom',
                        source: event.target.value,
                        family: '',
                        compatibleModes: ['fast', 'quality'],
                        scale: scaleValue,
                        trigger: '',
                      },
                    })
                  }}
                >
                      <option value="hf">Hugging Face</option>
                  <option value="url">{t('studio.style.remoteUrl')}</option>
                      <option value="local">{t('studio.style.localFile')}</option>
                    </select>
                  </label>
              {styleLora?.source === 'local' ? (
                <>
                  <input
                    className="ofs-style-input"
                    value={localPath}
                    onChange={(event) => {
                      invalidateLoraRequests()
                      setLocalPath(event.target.value)
                    }}
                    placeholder={t('studio.style.localPath')}
                    aria-label={t('studio.style.localPath')}
                  />
                  <label
                    className="ofs-hint"
                    style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
                  >
                      <input
                        type="checkbox"
                        checked={allowRemoteLookup}
                        onChange={(event) => setAllowRemoteLookup(event.target.checked)}
                      />
                      <span>{t('studio.style.remoteHashLookup')}</span>
                    </label>
                    <div className="ofs-style-chips">
                    {typeof desktop().pickFile === 'function' ? (
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={importState.busy}
                        onClick={async () => {
                          const path = await desktop().pickFile({
                            filters: [{ name: 'LoRA', extensions: ['safetensors'] }],
                          })
                          if (path) {
                            setLocalPath(path)
                            await importFile(path)
                          }
                        }}
                      >
                        {t('studio.style.chooseFile')}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="ofs-chip"
                      disabled={importState.busy || !localPath}
                      onClick={() => void importFile()}
                    >
                      {t(importState.busy ? 'studio.style.importing' : 'studio.style.importFile')}
                    </button>
                    </div>
                  <p className="ofs-hint" role="status">
                    {importState.message || styleLora?.name || t('studio.style.localOnly')}
                  </p>
                </>
              ) : (
                <>
                    <div className="ofs-style-chips" style={{ alignItems: 'center' }}>
                      <input
                        type="url"
                        className="ofs-style-input"
                        style={{ flex: 1 }}
                        value={inspectUrl}
                        placeholder={t('studio.style.inspectUrlPlaceholder')}
                        aria-label={t('studio.style.inspectUrlPlaceholder')}
                        spellCheck={false}
                      onChange={(event) => {
                        invalidateLoraRequests()
                        setInspectUrl(event.target.value)
                      }}
                      />
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={inspectState.busy || !inspectUrl.trim()}
                        onClick={() => void inspectRemoteUrl()}
                      >
                        {t(inspectState.busy ? 'studio.style.inspecting' : 'studio.style.inspectUrl')}
                      </button>
                    </div>
                    {inspectState.message ? (
                    <p className="ofs-hint" role="status">
                      {inspectState.message}
                    </p>
                    ) : null}
                  {styleLora?.source !== 'url' && styleLora?.source !== 'civitai' ? (
                    <>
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
                    </>
                  ) : null}
                </>
              )}
                  {/* 读卡器结果（文件头 / 哈希反查 / AI 语义读卡）：导入本地或粘贴链接后统一展示。 */}
                  {styleLora?.card && styleLora.card.ok ? (
                    <div className="ofs-lora-card" role="note">
                      <p className="ofs-hint">
                        {formatText(t('studio.style.cardSummary'), {
                          family: styleLora.family || styleLora.card.family || '—',
                          dim: styleLora.card.dim ?? '—',
                      min:
                        styleLora.weightRange?.min ??
                        styleLora.card.weightRange?.min ??
                        LORA_SCALE_BOUNDS.min,
                      max:
                        styleLora.weightRange?.max ??
                        styleLora.card.weightRange?.max ??
                        LORA_SCALE_BOUNDS.max,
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
                      {styleLora.card.summary ? (
                        <p className="ofs-hint">{styleLora.card.summary}</p>
                      ) : null}
                      {styleLora.card.conflicts?.length > 0 ? (
                        <p className="ofs-hint">
                          {formatText(t('studio.style.cardConflicts'), {
                            tags: styleLora.card.conflicts.slice(0, 4).join(', '),
                          })}
                        </p>
                      ) : null}
                    </div>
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

          {/* 我的 LoRA 卡片库（本地已导入 + Civitai / HF / ModelScope 已解析卡片）。 */}
          <div className="ofs-style-recipes">
            <span className="ofs-field-label">{t('studio.style.cardsTitle')}</span>
            {cards.length > 0 ? (
              <div className="ofs-style-chips">
                {cards.map((cardEntry) => {
                  const cardFamily = loraFamilyLabel(cardEntry.family || cardEntry.card?.family)
                  const isActiveCard = Boolean(
                (cardEntry.source === 'local' &&
                  styleLora?.assetId &&
                  styleLora.assetId === cardEntry.assetId) ||
                  (cardEntry.url && styleLora?.url && styleLora.url === cardEntry.url) ||
                  (cardEntry.repo &&
                    cardEntry.weight &&
                    styleLora?.repo === cardEntry.repo &&
                    styleLora?.weight === cardEntry.weight),
                  )
              const statusLabel = cardEntry.ready
                ? t('studio.style.cardStatusReady')
                : t('studio.style.cardStatusDownload')
                  return (
                <span
                  key={cardEntry.cardId}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
                >
                      <button
                        type="button"
                        className={isActiveCard ? 'ofs-style-chip is-on' : 'ofs-chip'}
                        title={`${cardEntry.name}${cardFamily ? ` · ${cardFamily}` : ''} · ${statusLabel}`}
                        onClick={() => applyCard(cardEntry)}
                      >
                        {cardEntry.name}
                        {cardFamily ? ` · ${cardFamily}` : ''}
                      </button>
                      <button
                        type="button"
                        className="ofs-chip"
                        aria-label={t('studio.style.cardDelete')}
                        title={t('studio.style.cardDelete')}
                        onClick={() => void removeCard(cardEntry.cardId)}
                      >
                        ×
                      </button>
                    </span>
                  )
                })}
              </div>
            ) : (
              <p className="ofs-hint">{t('studio.style.cardsEmpty')}</p>
            )}
          </div>

          {/* 自定义配方（Recipe）：保存/一键切换「底座 + LoRA + 步数/CFG + 质量前后缀」。 */}
          <div className="ofs-style-recipes">
            <span className="ofs-field-label">{t('studio.style.recipesTitle')}</span>
            {recipes.length > 0 ? (
              <div className="ofs-style-chips">
                {recipes.map((recipe) => (
              <span
                key={recipe.id}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
              >
                    <button
                      type="button"
                      className="ofs-chip"
                      title={`${recipe.basePresetId}${recipe.loras?.length ? ` · ${recipe.loras.length} LoRA` : ''}`}
                      onClick={() => patchForm(recipeToFormPatch(recipe, fields))}
                    >
                      {recipe.name}
                    </button>
                    <button
                      type="button"
                      className="ofs-chip"
                      aria-label={t('studio.style.recipeDelete')}
                      title={t('studio.style.recipeDelete')}
                      onClick={() => void removeRecipe(recipe.id)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <div className="ofs-style-chips" style={{ alignItems: 'center' }}>
              <input
                type="text"
                className="ofs-style-input"
                style={{ flex: 1 }}
                value={recipeName}
                placeholder={t('studio.style.recipeNamePlaceholder')}
                aria-label={t('studio.style.recipeNamePlaceholder')}
                onChange={(event) => setRecipeName(event.target.value)}
              />
              <button
                type="button"
                className="ofs-chip"
                disabled={recipeState.busy || !recipeName.trim()}
                onClick={() => void saveCurrentRecipe()}
              >
                {t('studio.style.recipeSave')}
              </button>
            </div>
            {recipeState.message ? (
          <p className="ofs-hint" role="status">
            {recipeState.message}
          </p>
            ) : null}
          </div>
        </div>
  )

  return (
    <>
      <Fieldset
        title={t('studio.style.title')}
        changed={changed}
        open={open}
        toggle={() => setOpen((prev) => !prev)}
        action={
          <>
            {!open ? <span className="ofs-fieldset-readout">{readout}</span> : null}
            {activeId !== 'none' ? (
              <button
                type="button"
                className={styleLocked ? 'ofs-style-lock is-locked' : 'ofs-style-lock'}
                aria-pressed={styleLocked}
                aria-label={t(
                  styleLocked ? 'studio.style.lockedLabel' : 'studio.style.unlockedLabel',
                )}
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
        }
      >
        <Drawer open={open} animate={animateOpen}>
          <div className="ofs-style-summary">
            <div className="ofs-style-summary-copy">
              <strong>{activeLabel}</strong>
              <span>
                {activeId === 'none'
                  ? t('studio.style.hint.none')
                  : `${t('studio.style.scale')} · ${scaleValue.toFixed(2)}`}
              </span>
            </div>
            <button
              ref={openButtonRef}
              type="button"
              className="ofs-style-open"
              onClick={() => setModalOpen(true)}
            >
              {t('studio.style.openPicker')}
            </button>
          </div>
      </Drawer>
    </Fieldset>
      {modalOpen ? (
        <div
          className="ofs-settings ofs-lora-modal"
          role="presentation"
          onClick={() => setModalOpen(false)}
        >
          <div
            ref={modalPanelRef}
            className="ofs-lora-modal-panel"
            role="dialog"
            aria-modal="true"
            aria-label={t('studio.style.modalTitle')}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="ofs-lora-modal-head">
              <div>
                <h2>{t('studio.style.modalTitle')}</h2>
                <p>{t('studio.style.modalHint')}</p>
              </div>
              <button
                ref={closeButtonRef}
                type="button"
                className="ofs-icon-btn"
                aria-label={t('studio.guidance.close')}
                onClick={() => setModalOpen(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </header>
            <div className="ofs-lora-modal-body">{editor}</div>
            <footer className="ofs-lora-modal-foot">
              <span>
                {compatibility.ok ? t('studio.style.ready') : t('studio.style.needsAttention')}
              </span>
              <button
                type="button"
                className="ofs-chip is-primary"
                onClick={() => setModalOpen(false)}
              >
                {t('studio.style.done')}
              </button>
            </footer>
          </div>
        </div>
      ) : null}
    </>
  )
}
