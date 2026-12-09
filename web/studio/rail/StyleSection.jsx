/**
 * 左栏「风格」（Style LoRA）：
 *
 * 面向支持动态 LoRA 的底座（FLUX.2 / SDXL / Chroma / Z-Image 等）：
 *  - 左栏呈现紧凑视觉摘要卡（当前风格样图缩略图 + 快速强度直调滑条 + 跨新建锁定）；
 *  - 点击「选择 LoRA」打开双栏可视化工作台（LoraPickerModal）：
 *    风格画廊、我的 LoRA 卡片库、智能链接/本地拖拽导入、配方管理与右侧检视调参台。
 */

import React from 'react'

import {
  LORA_SCALE_BOUNDS,
  loraFamilyLabel,
  loraFamilyOf,
  STYLE_LORA_LOADERS,
  STYLE_LORA_UNSUPPORTED_PROVIDERS,
  styleLoraById,
  styleLoraCompatibility,
} from '../../../shared/game-styles.js'
import { isLegacyUnverifiedCivitaiCard, isNonLoraAsset } from '../../../shared/lora-card.js'
import { buildRecipeFromForm } from '../../../shared/lora-recipes.js'
import { activeQualityModeOf } from '../../../shared/variants.js'
import {
  deleteLoraCardById,
  deleteLoraRecipeAndCards,
  importLoraFromUrl,
  importLoraSpec,
  inspectLoraUrlSpec,
  saveLoraRecipeAndCards,
} from '../../query/useLoraLibraryQueries.ts'
import { useLoraCardsQuery, useLoraRecipesQuery } from '../../query/useLoraLibraryQueries.ts'
import { studioQueryKeys } from '../../query/keys.ts'
import { useQueryClient } from '@tanstack/react-query'
import { Icon } from '../icons.jsx'
import { Drawer, useAnimateOpen } from './Drawer.jsx'
import { Fieldset } from './Fieldset.jsx'
import { LoraCoverVisual, LoraPickerModal } from './LoraPickerModal.jsx'
import { resolveLoraPreviewUrl, resolveLoraWeightRange } from './loraSamples.js'

function clampPct(value) {
  return Math.max(
    0,
    Math.min(
      100,
      ((value - LORA_SCALE_BOUNDS.min) / (LORA_SCALE_BOUNDS.max - LORA_SCALE_BOUNDS.min)) * 100,
    ),
  )
}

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
  const isNativeVideo = Boolean(
    activePreset && activePreset.mediaType === 'video' && activePreset.video?.kind === 'native',
  )
  const isDualExpertVideo = Boolean(
    isNativeVideo && activePreset.video?.supportsDualExpertLora === true,
  )
  const supportedModel = Boolean(
    activePreset &&
      activePreset.inpaintOnly !== true &&
      (isNativeVideo ||
        (activePreset.mediaType !== 'video' && STYLE_LORA_LOADERS.includes(loader))),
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
  // 卡片库与配方以 Query 缓存为唯一来源：写操作直接改缓存，不用本地 state 再镜像一份。
  const queryClient = useQueryClient()
  const cardsQuery = useLoraCardsQuery()
  const recipesQuery = useLoraRecipesQuery()
  const cards = cardsQuery.data ?? []
  const recipes = recipesQuery.data ?? []
  const setCards = React.useCallback(
    (updater) => {
      queryClient.setQueryData(studioQueryKeys.loraCards(), (previous) => {
        const base = Array.isArray(previous) ? previous : []
        return typeof updater === 'function' ? updater(base) : updater
      })
    },
    [queryClient],
  )
  const setRecipes = React.useCallback(
    (next) => {
      queryClient.setQueryData(studioQueryKeys.loraRecipes(), Array.isArray(next) ? next : [])
    },
    [queryClient],
  )
  const [recipeName, setRecipeName] = React.useState('')
  const [recipeState, setRecipeState] = React.useState({ busy: false, message: '' })
  const loraRequestRef = React.useRef(0)
  const [modalOpen, setModalOpen] = React.useState(false)
  const openButtonRef = React.useRef(null)
  const family = loraFamilyOf(activePreset)

  const invalidateLoraRequests = React.useCallback((resetBusy = true) => {
    loraRequestRef.current += 1
    if (resetBusy) {
      setInspectState((state) => ({ busy: false, message: state.message }))
      setImportState((state) => ({ busy: false, message: state.message }))
      setDownloadState((state) => ({ busy: false, message: state.message }))
    }
  }, [])

  React.useEffect(() => {
    if (activeId !== 'none') setOpen(true)
  }, [activeId])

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
      const res = await saveLoraRecipeAndCards(draft.value)
      if (res.ok) {
        if (res.value) setRecipes(res.value)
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
      const res = await deleteLoraRecipeAndCards(id)
      if (res.ok) {
        if (res.value) setRecipes(res.value)
        setRecipeState({ busy: false, message: '' })
      } else {
        setRecipeState({ busy: false, message: res.message || '' })
      }
    } catch {
      setRecipeState({ busy: false, message: '' })
    }
  }

  function applyCard(cardEntry) {
    if (!cardEntry || typeof cardEntry !== 'object') return
    if (isNonLoraAsset(cardEntry)) {
      setCards((current) => current.filter((item) => item.cardId !== cardEntry.cardId))
      if (cardEntry.cardId) void deleteLoraCardById(cardEntry.cardId).catch(() => {})
      setInspectState({ busy: false, message: t('studio.style.checkpointCardHint') })
      return
    }
    if (isLegacyUnverifiedCivitaiCard(cardEntry)) {
      if (cardEntry.url) void inspectRemoteUrl(cardEntry.url)
      return
    }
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
            ...(cardEntry.bytes ? { bytes: cardEntry.bytes } : {}),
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
            ...(cardEntry.bytes ? { bytes: cardEntry.bytes } : {}),
            ...(range ? { weightRange: range } : {}),
            ...(cardEntry.card ? { card: cardEntry.card } : {}),
          }
    setDownloadState({ busy: false, message: '' })
    patchForm({ styleLora: nextLora })
  }

  async function removeCard(cardId) {
    if (!cardId) return
    try {
      const res = await deleteLoraCardById(cardId)
      if (res.ok && res.value) setCards(res.value)
    } catch {}
  }

  async function downloadRemoteLoraToLocal() {
    if (!styleLora?.downloadUrl || downloadState.busy) return
    const requestId = ++loraRequestRef.current
    setDownloadState({ busy: true, message: '' })
    let result
    try {
      result = await importLoraFromUrl({
        downloadUrl: styleLora.downloadUrl,
        url: styleLora.url || '',
        family: styleLora.family || styleLora.card?.family || family,
        name: styleLora.name || styleLora.card?.name || '',
        card: styleLora.card || null,
        trigger: styleLora.trigger || '',
        weightRange: styleLora.weightRange || null,
        bytes: styleLora.bytes || styleLora.card?.bytes || null,
        modelType: styleLora.card?.modelType || '',
        assetType: styleLora.card?.assetType || '',
        allowRemoteLookup,
      })
    } catch {
      result = { ok: false, message: t('studio.style.downloadFailed') }
    }
    if (requestId !== loraRequestRef.current) return
    if (result.ok && result.lora) {
      if (Array.isArray(result.cards)) {
        setCards(result.cards)
      }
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
      result = await importLoraSpec({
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
      if (Array.isArray(result.cards)) {
        setCards(result.cards)
      }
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

  async function inspectRemoteUrl(urlOverride = '') {
    const targetUrl = String(urlOverride || inspectUrl).trim()
    if (!targetUrl || inspectState.busy) return
    const requestId = ++loraRequestRef.current
    setInspectState({ busy: true, message: '' })
    setDownloadState({ busy: false, message: '' })
    let result
    try {
    result = await inspectLoraUrlSpec({ url: targetUrl, family, saveCard: true })
    } catch {
      result = { ok: false, message: t('studio.style.inspectFailed') }
    }
    if (requestId !== loraRequestRef.current) return
    if (result.ok && result.inspected) {
      if (Array.isArray(result.cards)) {
        setCards(result.cards)
      }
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
    } else if (result.reason === 'checkpoint' || result.reason === 'not_lora') {
      // 非 LoRA 资源不留在仓库中：同步移除本地列表里的对应旧卡。
      setCards((current) =>
        current.filter((item) => item.url !== targetUrl && item.card?.sourceUrl !== targetUrl),
      )
    }
    setInspectState({
      busy: false,
      message: result.ok
        ? t('studio.style.inspected')
        : result.message || t('studio.style.inspectFailed'),
    })
  }

  if (!activePreset || (activePreset.mediaType === 'video' && !isNativeVideo) || activePreset.inpaintOnly === true)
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
  const pct = clampPct(scaleValue)
  const activeBuiltin =
    activeId !== 'none' && activeId !== 'custom' ? styleLoraById(activeId) : null
  const activeLabel =
    activeId === 'custom'
      ? styleLora?.name ||
        styleLora?.card?.name ||
        styleLora?.weight ||
        styleLora?.repo ||
        t('studio.style.preset.custom')
      : t(`studio.style.preset.${activeId}`)
  const readout = activeId === 'none' ? activeLabel : `${activeLabel} · ${scaleValue.toFixed(2)}`
  const previewUrl = resolveLoraPreviewUrl(
    activeId === 'none' ? { id: 'none' } : styleLora || activeBuiltin,
  )
  const weightRange = resolveLoraWeightRange(styleLora || activeBuiltin)
  const sweetLeft = weightRange ? clampPct(weightRange.min) : 0
  const sweetWidth = weightRange ? Math.max(4, clampPct(weightRange.max) - sweetLeft) : 0
  const summaryTone = activeId === 'none' ? 'idle' : compatibility.ok ? 'ok' : 'warn'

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
          <div className="ofs-style-summary-wrap">
            <div className={`ofs-style-summary is-${summaryTone}`}>
              {/* 缩略图只做视觉预览：同一行右侧已有「选择风格」按钮，
                  再给图片挂一次点击只会多出一个重复的 Tab 落点。 */}
              <div className="ofs-style-summary-thumb">
                <LoraCoverVisual
                  previewUrl={previewUrl}
                  alt={activeLabel}
                  familyLabel={loraFamilyLabel(styleLora?.family || family)}
                  compact
                />
                {activeId !== 'none' ? (
                  <span className={`ofs-lora-status-dot is-${summaryTone}`} aria-hidden="true" />
                ) : null}
              </div>
              <div className="ofs-style-summary-copy">
                <strong title={activeLabel}>{activeLabel}</strong>
                <span>
                  {activeId === 'none'
                    ? t('studio.style.hint.none')
                    : styleLora?.trigger
                      ? `${scaleValue.toFixed(2)} · ${styleLora.trigger}`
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

            {/* 激活态下的左栏快捷强度直调滑条 */}
            {activeId !== 'none' ? (
              <div className="ofs-style-quick-scale">
                <div className="ofs-style-quick-head">
                  <span className="ofs-field-label">{t('studio.style.scale')}</span>
                  <div className="ofs-style-quick-actions">
                    <span className="ofs-step-readout">{scaleValue.toFixed(2)}</span>
                    <button
                      type="button"
                      className="ofs-style-quick-clear"
                      aria-label={t('studio.style.removeConflict')}
                      title={t('studio.style.removeConflict')}
                      onClick={() => selectStyle('none')}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </div>
                </div>
                <div
                  className="ofs-step-slider-wrap ofs-lora-scale-slider"
                  style={{ '--ofs-step-pct': `${pct}%` }}
                >
                  <div className="ofs-step-track" aria-hidden="true">
                    {weightRange ? (
                      <span
                        className="ofs-lora-sweet-band"
                        style={{ left: `${sweetLeft}%`, width: `${sweetWidth}%` }}
                      />
                    ) : null}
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
            ) : null}

            {/* Wan 2.2 双专家 LoRA 槽（WP5：High-Noise 管动作/构图，Low-Noise 管质感/细节） */}
            {isDualExpertVideo ? (
              <div className="ofs-dual-lora-slots" data-testid="dual-expert-lora-slots">
                {['highNoise', 'lowNoise'].map((slotKey) => {
                  const slotItems = Array.isArray(fields?.videoLoras?.[slotKey])
                    ? fields.videoLoras[slotKey]
                    : []
                  const slotTitle =
                    slotKey === 'highNoise'
                      ? t('studio.video.dualLoraHigh')
                      : t('studio.video.dualLoraLow')
                  return (
                    <div key={slotKey} className="ofs-dual-lora-slot">
                      <div className="ofs-step-head">
                        <span className="ofs-field-label">{slotTitle}</span>
                        <span className="ofs-step-readout">{slotItems.length}/4</span>
                      </div>
                      {slotItems.length > 0 ? (
                        <ul className="ofs-dual-lora-list">
                          {slotItems.map((entry, idx) => (
                            <li key={`${slotKey}-${idx}`} className="ofs-dual-lora-item">
                              <span className="ofs-dual-lora-name">
                                {entry.name || entry.id || 'LoRA'}
                              </span>
                              <span className="ofs-dual-lora-scale">
                                {Number(entry.scale ?? 1).toFixed(2)}
                              </span>
                              <button
                                type="button"
                                className="ofs-icon-btn"
                                aria-label={t('studio.style.removeConflict')}
                                onClick={() => {
                                  const nextSlot = slotItems.filter((_, i) => i !== idx)
                                  patchForm({
                                    videoLoras: {
                                      highNoise: Array.isArray(fields?.videoLoras?.highNoise)
                                        ? fields.videoLoras.highNoise
                                        : [],
                                      lowNoise: Array.isArray(fields?.videoLoras?.lowNoise)
                                        ? fields.videoLoras.lowNoise
                                        : [],
                                      [slotKey]: nextSlot,
                                    },
                                  })
                                }}
                              >
                                <Icon name="close" size={11} />
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {styleLora && styleLora.id !== 'none' ? (
                        <button
                          type="button"
                          className="ofs-btn-ghost ofs-dual-lora-bind"
                          disabled={slotItems.length >= 4}
                          onClick={() => {
                            const nextEntry = {
                              name: styleLora.name || styleLora.id || 'LoRA',
                              family: styleLora.family || 'Wan',
                              scale: Number(styleLora.scale ?? 1),
                              ...(styleLora.path ? { path: styleLora.path } : {}),
                              ...(styleLora.url ? { url: styleLora.url } : {}),
                              ...(styleLora.repo ? { repo: styleLora.repo } : {}),
                              ...(styleLora.weight ? { file: styleLora.weight } : {}),
                              nsfw: Boolean(styleLora.nsfw || styleLora.card?.nsfw),
                            }
                            patchForm({
                              videoLoras: {
                                highNoise: Array.isArray(fields?.videoLoras?.highNoise)
                                  ? fields.videoLoras.highNoise
                                  : [],
                                lowNoise: Array.isArray(fields?.videoLoras?.lowNoise)
                                  ? fields.videoLoras.lowNoise
                                  : [],
                                [slotKey]: [...slotItems, nextEntry],
                              },
                            })
                          }}
                        >
                          {t('studio.video.dualLoraBind')}
                        </button>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            ) : null}

            {/* 自托管开源视频自定义同架构底模覆盖（社区微调/合并版 GGUF 或 FP8） */}
            {isNativeVideo ? (
              <div className="ofs-dual-lora-slots" data-testid="video-checkpoint-overrides">
                <div className="ofs-step-head">
                  <span className="ofs-field-label">
                    {t('studio.video.checkpointOverrideTitle')}
                  </span>
                </div>
                <p className="ofs-field-hint">{t('studio.video.checkpointOverrideHint')}</p>
                {(isDualExpertVideo ? ['highNoise', 'lowNoise'] : ['highNoise']).map((slotKey) => {
                  const rawVal =
                    typeof fields?.videoCheckpoints?.[slotKey] === 'string'
                      ? fields.videoCheckpoints[slotKey]
                      : ''
                  const slotLabel = isDualExpertVideo
                    ? slotKey === 'highNoise'
                      ? t('studio.video.checkpointHigh')
                      : t('studio.video.checkpointLow')
                    : t('studio.video.checkpointSingle')
                  return (
                    <div key={`ckpt-${slotKey}`} className="ofs-dual-lora-slot">
                      <div className="ofs-step-head">
                        <span className="ofs-field-label">{slotLabel}</span>
                        {rawVal ? (
                          <button
                            type="button"
                            className="ofs-text-btn"
                            onClick={() =>
                              patchForm({
                                videoCheckpoints: {
                                  highNoise: String(fields?.videoCheckpoints?.highNoise || ''),
                                  lowNoise: String(fields?.videoCheckpoints?.lowNoise || ''),
                                  [slotKey]: '',
                                },
                              })
                            }
                          >
                            {t('studio.video.checkpointClear')}
                          </button>
                        ) : null}
                      </div>
                      <input
                        type="text"
                        className="ofs-input"
                        value={rawVal}
                        placeholder={t('studio.video.checkpointPlaceholder')}
                        aria-label={slotLabel}
                        onChange={(event) =>
                          patchForm({
                            videoCheckpoints: {
                              highNoise: String(fields?.videoCheckpoints?.highNoise || ''),
                              lowNoise: String(fields?.videoCheckpoints?.lowNoise || ''),
                              [slotKey]: event.target.value,
                            },
                          })
                        }
                      />
                    </div>
                  )
                })}
              </div>
            ) : null}

            {/* 离线开源视频配音后处理（MMAudio V2A）：面向无声开源视频后端（Wan 2.2） */}
            {isNativeVideo && activePreset?.video?.backend === 'wan22' ? (
              <div className="ofs-dual-lora-slots" data-testid="video-audio-foley">
                <div className="ofs-step-head">
                  <span className="ofs-field-label">
                    {t('studio.video.audioFoleyTitle')}
                  </span>
                </div>
                <label className="ofs-check-row">
                  <input
                    type="checkbox"
                    checked={fields?.videoAudio?.enabled === true}
                    onChange={(e) =>
                      patchForm({
                        videoAudio: {
                          enabled: e.target.checked,
                          prompt: String(fields?.videoAudio?.prompt || ''),
                          checkpoint: String(fields?.videoAudio?.checkpoint || ''),
                        },
                      })
                    }
                  />
                  <span>{t('studio.video.audioFoleyToggle')}</span>
                </label>
                <p className="ofs-field-hint">{t('studio.video.audioFoleyHint')}</p>
                {fields?.videoAudio?.enabled === true ? (
                  <>
                    <div className="ofs-dual-lora-slot">
                      <span className="ofs-field-label">{t('studio.video.audioFoleyPrompt')}</span>
                      <input
                        type="text"
                        className="ofs-input"
                        value={String(fields?.videoAudio?.prompt || '')}
                        placeholder={t('studio.video.audioFoleyPromptPlaceholder')}
                        onChange={(e) =>
                          patchForm({
                            videoAudio: {
                              enabled: true,
                              prompt: e.target.value,
                              checkpoint: String(fields?.videoAudio?.checkpoint || ''),
                            },
                          })
                        }
                      />
                    </div>
                    <div className="ofs-dual-lora-slot">
                      <span className="ofs-field-label">{t('studio.video.audioFoleyCheckpoint')}</span>
                      <input
                        type="text"
                        className="ofs-input"
                        value={String(fields?.videoAudio?.checkpoint || '')}
                        placeholder={t('studio.video.audioFoleyCheckpointPlaceholder')}
                        onChange={(e) =>
                          patchForm({
                            videoAudio: {
                              enabled: true,
                              prompt: String(fields?.videoAudio?.prompt || ''),
                              checkpoint: e.target.value,
                            },
                          })
                        }
                      />
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}

            {/* 左栏轻量冲突提示 */}
            {styleLora && !compatibility.ok && compatibility.reason !== 'incomplete' ? (
              <button
                type="button"
                className="ofs-style-inline-alert"
                onClick={() => setModalOpen(true)}
              >
                <Icon name="alert" size={12} />
                <span>{t('studio.style.needsAttention')}</span>
              </button>
            ) : null}
          </div>
        </Drawer>
      </Fieldset>

      <LoraPickerModal
        t={t}
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        openButtonRef={openButtonRef}
        activePreset={activePreset}
        presets={presets}
        selectPreset={selectPreset}
        provider={provider}
        mode={mode}
        family={family}
        styleLora={styleLora}
        styleLocked={styleLocked}
        activeId={activeId}
        scaleValue={scaleValue}
        compatibility={compatibility}
        compatiblePresetForFamily={compatiblePresetForFamily}
        providerUnsupported={providerUnsupported}
        fields={fields}
        variantId={variantId}
        localGpu={localGpu}
        cards={cards}
        recipes={recipes}
        localPath={localPath}
        setLocalPath={setLocalPath}
        allowRemoteLookup={allowRemoteLookup}
        setAllowRemoteLookup={setAllowRemoteLookup}
        inspectUrl={inspectUrl}
        setInspectUrl={setInspectUrl}
        inspectState={inspectState}
        importState={importState}
        downloadState={downloadState}
        recipeName={recipeName}
        setRecipeName={setRecipeName}
        recipeState={recipeState}
        onSelectStyle={selectStyle}
        onUpdateLoraField={updateLoraField}
        onPatchForm={patchForm}
        onInvalidateLoraRequests={(resetBusy) => {
          invalidateLoraRequests(resetBusy)
          if (resetBusy !== false) {
            setImportState({ busy: false, message: '' })
            setDownloadState({ busy: false, message: '' })
            setInspectState({ busy: false, message: '' })
          }
        }}
        onImportFile={importFile}
        onInspectRemoteUrl={inspectRemoteUrl}
        onDownloadRemoteLora={downloadRemoteLoraToLocal}
        onApplyCard={applyCard}
        onRemoveCard={removeCard}
        onSaveRecipe={saveCurrentRecipe}
        onRemoveRecipe={removeRecipe}
      />
    </>
  )
}
