/**
 * 风格 LoRA 双栏可视化工作台弹窗：
 *
 * 左侧四视图切换：
 *  1. 风格画廊：内置风格 LoRA 视觉大图卡片 + 分类筛选 + 原生画风基准；
 *  2. 我的卡片：本地已导入与远端已解析 LoRA 视觉卡片库（搜索 / 仅看兼容 / 状态指示）；
 *  3. 自定义 / 导入：Civitai / HF / ModelScope 智能链接读卡、HF 仓直连、本地 .safetensors 拖拽导入；
 *  4. 我的配方：底座 + LoRA + 采样参数一键保存与切换。
 *
 * 右侧常驻检视与调参台（Inspector）：
 *  - 封面视觉预览与跨新建锁定；
 *  - 兼容冲突诊断与一键修复；
 *  - 带推荐区间（Sweet Spot）可视标尺的强度滑块与快捷档位；
 *  - 可多选追加/移除的交互式触发词工作台（Trigger Studio）；
 *  - 读卡器技术档案（架构 / Rank / 体积 / AI 摘要 / 冲突词 / 强项标签）。
 */

import React from 'react'
import { createPortal } from 'react-dom'

import {
  LORA_SCALE_BOUNDS,
  loraFamilyLabel,
  STYLE_LORA_CATEGORIES,
  STYLE_LORAS,
  styleLoraById,
  styleLoraCompatibility,
} from '../../../shared/game-styles.js'
import { customModelToPreset } from '../../../shared/custom-models.js'
import { mergeRecipeTriggers, recipeToFormPatch, setRecipeLoraScale } from '../../../shared/lora-recipes.js'
import { modeSwitchPatch } from '../../../shared/variants.js'
import { formatText } from '../../logic/format.js'
import { desktop } from '../../runtime.js'
import { useFocusTrap } from '../hooks/useFocusTrap.js'
import { usePresence } from '../hooks/usePresence.js'
import { Icon } from '../icons.jsx'
import { CustomModelModal } from '../modelPicker/CustomModelModal.jsx'
import {
  builtinSampleUrl,
  detectLoraUrlSource,
  formatLoraBytes,
  hasTriggerToken,
  mergeTriggerTokens,
  resolveLoraPreviewUrl,
  resolveLoraWeightRange,
  toggleTriggerToken,
} from './loraSamples.js'

const BUILTIN_CHOICES = STYLE_LORAS

function clampPct(value) {
  return Math.max(
    0,
    Math.min(
      100,
      ((value - LORA_SCALE_BOUNDS.min) / (LORA_SCALE_BOUNDS.max - LORA_SCALE_BOUNDS.min)) * 100,
    ),
  )
}

function sourceBadgeLabel(source, provider, t) {
  if (source === 'local') return t('studio.style.localFile')
  if (provider === 'civitai') return 'Civitai'
  if (provider === 'modelscope') return 'ModelScope'
  if (provider === 'huggingface' || source === 'hf') return 'Hugging Face'
  if (source === 'url') return t('studio.style.remoteUrl')
  return t('studio.style.preset.custom')
}

/**
 * 封面图渲染器：有真实样图或远端 previewUrl 时展示图片（带加载态与错误回退），
 * 无图时呈现干净的暗房印相技术档案卡（家族 + Rank + 来源）。
 */
export function LoraCoverVisual({
  previewUrl = '',
  alt = '',
  familyLabel = '',
  dim = null,
  sourceLabel = '',
  compact = false,
}) {
  const [failedUrl, setFailedUrl] = React.useState('')
  const failed = Boolean(previewUrl && failedUrl === previewUrl)

  if (previewUrl && !failed) {
    return (
      <img
        className="ofs-lora-cover-img"
        src={previewUrl}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailedUrl(previewUrl)}
      />
    )
  }

  return (
    <div
      className={compact ? 'ofs-lora-tech-plate is-compact' : 'ofs-lora-tech-plate'}
      aria-hidden="true"
    >
      <span className="ofs-lora-tech-plate-family">{familyLabel || 'LoRA'}</span>
      {!compact ? (
        <div className="ofs-lora-tech-plate-meta">
          {dim ? <span>Rank {dim}</span> : null}
          {sourceLabel ? <span>{sourceLabel}</span> : null}
        </div>
      ) : null}
    </div>
  )
}

export function LoraPickerModal({
  t,
  open,
  onClose,
  openButtonRef,
  activePreset,
  presets = [],
  selectPreset = null,
  provider = '',
  mode = 'fast',
  family = '',
  styleLora = null,
  styleLocked = false,
  activeId = 'none',
  scaleValue = LORA_SCALE_BOUNDS.default,
  compatibility = { ok: true },
  compatiblePresetForFamily = null,
  providerUnsupported = false,
  fields = {},
  variantId = '',
  localGpu = null,
  cards = [],
  recipes = [],
  localPath = '',
  setLocalPath,
  allowRemoteLookup = true,
  setAllowRemoteLookup,
  inspectUrl = '',
  setInspectUrl,
  inspectState = { busy: false, message: '', authRequired: false },
  importState = { busy: false, message: '' },
  downloadState = { busy: false, message: '', authRequired: false },
  recipeName = '',
  setRecipeName,
  recipeState = { busy: false, message: '' },
  onSelectStyle,
  onUpdateLoraField,
  onPatchForm,
  onInvalidateLoraRequests,
  onImportFile,
  onInspectRemoteUrl,
  onDownloadRemoteLora,
  onApplyCard,
  onRemoveCard,
  onSaveRecipe,
  onUpdateRecipe,
  onRemoveRecipe,
  onCatalogChanged = null,
  onOpenSettings = null,
}) {
  const presence = usePresence(open, 175)
  const closeButtonRef = React.useRef(null)
  const modalPanelRef = React.useRef(null)
  const [tab, setTab] = React.useState(() => (activeId === 'custom' ? 'custom' : 'gallery'))
  const [category, setCategory] = React.useState('all')
  const [cardQuery, setCardQuery] = React.useState('')
  const [onlyCompatibleCards, setOnlyCompatibleCards] = React.useState(false)
  const [dragOver, setDragOver] = React.useState(false)
  const [copiedTrigger, setCopiedTrigger] = React.useState(false)
  const [customModelOpen, setCustomModelOpen] = React.useState(false)
  const tabsRef = React.useRef(null)
  const [tabThumb, setTabThumb] = React.useState({ left: 0, width: 0, ready: false })

  const tabMetricsKey = `${tab}:${cards.length}:${recipes.length}`
  React.useLayoutEffect(() => {
    if (!open || !tabMetricsKey) return undefined
    const nav = tabsRef.current
    if (!nav) return undefined
    function measure() {
      const activeEl = nav.querySelector('[aria-selected="true"]')
      if (!activeEl) return
      setTabThumb({
        left: activeEl.offsetLeft,
        width: activeEl.offsetWidth,
        ready: activeEl.offsetWidth > 0,
      })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(nav)
    return () => observer.disconnect()
  }, [open, tabMetricsKey])

  // 每次打开弹窗时，若当前是自定义 LoRA 则直接定位到自定义工作区，否则打开风格画廊。
  const prevOpenRef = React.useRef(false)
  React.useEffect(() => {
    if (open && !prevOpenRef.current) {
      setTab(activeId === 'custom' ? 'custom' : 'gallery')
      setDragOver(false)
    }
    prevOpenRef.current = open
  }, [open, activeId])

  useFocusTrap({
    active: open,
    panelRef: modalPanelRef,
    initialFocusRef: closeButtonRef,
    returnFocusRef: openButtonRef,
    onClose: presence.exiting ? undefined : onClose,
  })

  const visibleBuiltins = React.useMemo(() => {
    return BUILTIN_CHOICES.filter((item) => {
      if (item.id === 'none') return category === 'all'
      const itemFamily = item.family || 'flux2'
      const expectedBase = item.basePresetId !== undefined ? item.basePresetId : 'flux2-klein-4b'
      if (itemFamily !== family) return false
      if (expectedBase && activePreset?.id !== expectedBase) return false
      if (category !== 'all' && item.category !== category) return false
      return true
    })
  }, [activePreset?.id, family, category])

  const filteredCards = React.useMemo(() => {
    const needle = cardQuery.trim().toLowerCase()
    return cards.filter((cardEntry) => {
      const cardFamily = String(cardEntry.family || cardEntry.card?.family || '')
        .trim()
        .toLowerCase()
      if (onlyCompatibleCards && cardFamily && family && cardFamily !== family) return false
      if (!needle) return true
      const hay = [
        cardEntry.name,
        cardFamily,
        cardEntry.repo,
        cardEntry.weight,
        cardEntry.trigger,
        cardEntry.card?.summary,
        ...(cardEntry.card?.triggers || []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return hay.includes(needle)
    })
  }, [cards, cardQuery, onlyCompatibleCards, family])

  if (!presence.mounted) return null

  const activeBuiltin =
    activeId !== 'none' && activeId !== 'custom' ? styleLoraById(activeId) : null
  const activeTitle =
    activeId === 'custom'
      ? styleLora?.name ||
        styleLora?.card?.name ||
        styleLora?.weight ||
        styleLora?.repo ||
        t('studio.style.preset.custom')
      : t(`studio.style.preset.${activeId}`)

  const activePreviewUrl = resolveLoraPreviewUrl(
    activeId === 'none' ? { id: 'none' } : styleLora || activeBuiltin,
  )
  const activeFamilyText = loraFamilyLabel(
    styleLora?.family || styleLora?.card?.family || activeBuiltin?.family || family,
  )
  const weightRange = resolveLoraWeightRange(styleLora || activeBuiltin)
  const pct = clampPct(scaleValue)
  const sweetLeft = weightRange ? clampPct(weightRange.min) : 0
  const sweetWidth = weightRange ? Math.max(4, clampPct(weightRange.max) - sweetLeft) : 0
  const inSweetSpot = weightRange
    ? scaleValue >= weightRange.min - 0.001 && scaleValue <= weightRange.max + 0.001
    : true
  const recommendedScale = weightRange
    ? Math.round(((weightRange.min + weightRange.max) / 2) * 20) / 20
    : activeBuiltin?.scale || LORA_SCALE_BOUNDS.default

  const customSource =
    styleLora?.source === 'local'
      ? 'local'
      : styleLora?.source === 'url' || styleLora?.source === 'civitai'
        ? 'url'
        : 'hf'

  const detectedUrlHost = detectLoraUrlSource(inspectUrl)

  const requiredTriggers = Array.isArray(styleLora?.card?.requiredTriggers)
    ? styleLora.card.requiredTriggers
    : []
  const allCardTriggers = Array.isArray(styleLora?.card?.triggers) ? styleLora.card.triggers : []
  const requiredSet = new Set(requiredTriggers.map((item) => item.toLowerCase()))

  function switchCustomSource(nextSource) {
    onInvalidateLoraRequests()
    onPatchForm({
      styleLora: {
        id: 'custom',
        source: nextSource,
        family: '',
        compatibleModes: ['fast', 'quality'],
        scale: scaleValue,
        trigger: '',
      },
    })
  }

  function handleDropLocalFile(event) {
    event.preventDefault()
    setDragOver(false)
    const file = event.dataTransfer?.files?.[0]
    if (!file) return
    const filePath = typeof file.path === 'string' && file.path ? file.path : ''
    if (!filePath) return
    setLocalPath(filePath)
    void onImportFile(filePath)
  }

  async function copyTriggerText(text) {
    if (!text || typeof navigator === 'undefined' || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(text)
      setCopiedTrigger(true)
      window.setTimeout(() => setCopiedTrigger(false), 1600)
    } catch {}
  }

  const familyLabelNow = loraFamilyLabel(family)
  const statusTone = activeId === 'none' ? 'idle' : !compatibility.ok ? 'warn' : 'ok'
  const customSourceIndex = customSource === 'url' ? 0 : customSource === 'hf' ? 1 : 2
  const heroKey = `${activeId}|${activePreviewUrl || activeTitle}|${styleLora?.source || ''}`

  const modal = (
    <div
      className="ofs-settings ofs-lora-modal"
      role="presentation"
      data-exiting={presence.exiting ? 'true' : undefined}
      onClick={presence.exiting ? undefined : onClose}
    >
      <div
        ref={modalPanelRef}
        className="ofs-lora-modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('studio.style.modalTitle')}
        onClick={(event) => event.stopPropagation()}
      >
        {/* 顶栏：标题 + 四视图分段导航 + 关闭 */}
        <header className="ofs-lora-modal-head">
          <div className="ofs-lora-head-title">
            <h2>{t('studio.style.modalTitle')}</h2>
            <div className="ofs-lora-head-context">
              {familyLabelNow ? <span className="ofs-lora-pill">{familyLabelNow}</span> : null}
              {activePreset?.short || activePreset?.label ? (
                <span className="ofs-lora-context-text">
                  {activePreset.short || activePreset.label}
                </span>
              ) : null}
            </div>
          </div>

          <nav
            ref={tabsRef}
            className="ofs-lora-tabs"
            role="tablist"
            aria-label={t('studio.style.modalTitle')}
          >
            {tabThumb.ready ? (
              <span
                className="ofs-lora-tab-thumb"
                aria-hidden="true"
                style={{
                  transform: `translateX(${tabThumb.left}px)`,
                  width: `${tabThumb.width}px`,
                }}
              />
            ) : null}
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'gallery'}
              className={tab === 'gallery' ? 'ofs-lora-tab is-active' : 'ofs-lora-tab'}
              onClick={() => setTab('gallery')}
            >
              <Icon name="grid" size={13} />
              <span>{t('studio.style.tabGallery')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'library'}
              className={tab === 'library' ? 'ofs-lora-tab is-active' : 'ofs-lora-tab'}
              onClick={() => setTab('library')}
            >
              <Icon name="archive" size={13} />
              <span>{t('studio.style.tabLibrary')}</span>
              {cards.length > 0 ? <span className="ofs-lora-tab-count">{cards.length}</span> : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'custom'}
              className={tab === 'custom' ? 'ofs-lora-tab is-active' : 'ofs-lora-tab'}
              onClick={() => {
                setTab('custom')
                if (activeId !== 'custom') onSelectStyle('custom')
              }}
            >
              <Icon name="plus" size={13} />
              <span>{t('studio.style.tabCustom')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'recipes'}
              className={tab === 'recipes' ? 'ofs-lora-tab is-active' : 'ofs-lora-tab'}
              onClick={() => setTab('recipes')}
            >
              <Icon name="sliders" size={13} />
              <span>{t('studio.style.tabRecipes')}</span>
              {recipes.length > 0 ? (
                <span className="ofs-lora-tab-count">{recipes.length}</span>
              ) : null}
            </button>
          </nav>

          <button
            ref={closeButtonRef}
            type="button"
            className="ofs-icon-btn"
            aria-label={t('studio.guidance.close')}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        {/* 双栏主体：左侧浏览/导入工作区 + 右侧常驻检视调参台 */}
        <div className="ofs-lora-workbench">
          <div className="ofs-lora-main" role="tabpanel">
            <div key={tab} className="ofs-lora-pane-stage">
              {tab === 'gallery' ? (
                <div className="ofs-lora-pane">
                  <div className="ofs-lora-toolbar">
                    <div
                      className="ofs-lora-cats"
                      role="group"
                      aria-label={t('studio.style.choose')}
                    >
                      {STYLE_LORA_CATEGORIES.map((cat) => (
                        <button
                          key={cat.id}
                          type="button"
                          className={
                            category === cat.id ? 'ofs-lora-cat is-active' : 'ofs-lora-cat'
                          }
                          onClick={() => setCategory(cat.id)}
                        >
                          {t(`studio.style.category.${cat.id}`) || cat.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div
                    className="ofs-lora-gallery-grid"
                    role="radiogroup"
                    aria-label={t('studio.style.choose')}
                  >
                    {visibleBuiltins.map((item) => {
                      const selected = activeId === item.id
                      const incompatible =
                        item.id !== 'none' &&
                        !styleLoraCompatibility(item, activePreset, provider, mode).ok
                      const sample = builtinSampleUrl(item.id)
                      const label = t(`studio.style.preset.${item.id}`)
                      const desc =
                        typeof item.description === 'string'
                          ? item.description
                          : t(`studio.style.hint.${item.id}`)
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={incompatible}
                          title={incompatible ? t('studio.style.fastOnly') : desc || undefined}
                          aria-label={desc ? `${label}: ${desc}` : label}
                          className={
                            selected
                              ? 'ofs-lora-visual-card is-selected'
                              : incompatible
                                ? 'ofs-lora-visual-card is-disabled'
                                : 'ofs-lora-visual-card'
                          }
                          onClick={() => onSelectStyle(item.id)}
                        >
                          <div className="ofs-lora-visual-media">
                            <LoraCoverVisual
                              previewUrl={sample}
                              alt={label}
                              familyLabel={loraFamilyLabel(item.family || family)}
                            />
                            {selected ? (
                              <span className="ofs-lora-check-badge" aria-hidden="true">
                                <Icon name="check" size={12} />
                              </span>
                            ) : null}
                            {incompatible ? (
                              <span className="ofs-lora-media-tag is-warn">
                                {t('studio.style.fastOnly')}
                              </span>
                            ) : item.id !== 'none' ? (
                              <span className="ofs-lora-media-tag">{item.scale.toFixed(1)}×</span>
                            ) : null}
                          </div>
                          <div className="ofs-lora-visual-body">
                            <div className="ofs-lora-visual-head">
                              <strong>{label}</strong>
                              {item.trigger ? (
                                <span className="ofs-lora-trigger-mini" title={item.trigger}>
                                  {item.trigger}
                                </span>
                              ) : null}
                            </div>
                            {desc ? <p className="ofs-lora-visual-desc">{desc}</p> : null}
                          </div>
                        </button>
                      )
                    })}

                    {/* 末尾引导卡：快速进入自定义导入 */}
                    <button
                      type="button"
                      className={
                        activeId === 'custom'
                          ? 'ofs-lora-visual-card ofs-lora-add-card is-selected'
                          : 'ofs-lora-visual-card ofs-lora-add-card'
                      }
                      onClick={() => {
                        onSelectStyle('custom')
                        setTab('custom')
                      }}
                    >
                      <div className="ofs-lora-add-card-inner">
                        <span className="ofs-lora-add-icon" aria-hidden="true">
                          <Icon name="plus" size={20} />
                        </span>
                        <strong>{t('studio.style.preset.custom')}</strong>
                        <span>{t('studio.style.customCardHint')}</span>
                      </div>
                    </button>
                  </div>
                </div>
              ) : null}

              {tab === 'library' ? (
                <div
                  className={
                    cards.length === 0 ? 'ofs-lora-pane ofs-lora-pane--centered' : 'ofs-lora-pane'
                  }
                >
                  {cards.length > 0 ? (
                    <div className="ofs-lora-toolbar ofs-lora-toolbar--library">
                      <div className="ofs-lora-search-wrap">
                        <Icon name="search" size={13} />
                        <input
                          type="search"
                          className="ofs-lora-search"
                          value={cardQuery}
                          placeholder={t('studio.style.searchCardsPlaceholder')}
                          aria-label={t('studio.style.searchCardsPlaceholder')}
                          onChange={(event) => setCardQuery(event.target.value)}
                        />
                      </div>
                      <button
                        type="button"
                        aria-pressed={onlyCompatibleCards}
                        className={onlyCompatibleCards ? 'ofs-lora-cat is-active' : 'ofs-lora-cat'}
                        onClick={() => setOnlyCompatibleCards((prev) => !prev)}
                      >
                        {t('studio.style.onlyCompatible')}
                      </button>
                      <button
                        type="button"
                        className="ofs-chip"
                        onClick={() => {
                          onSelectStyle('custom')
                          setTab('custom')
                        }}
                      >
                        <Icon name="plus" size={12} />
                        <span>{t('studio.style.importNew')}</span>
                      </button>
                    </div>
                  ) : null}

                  {inspectState.message ? (
                    <div className="ofs-lora-status-row" role="status">
                      <p className="ofs-hint ofs-style-warn">{inspectState.message}</p>
                      {inspectState.authRequired && typeof onOpenSettings === 'function' ? (
                        <button
                          type="button"
                          className="ofs-chip"
                          onClick={() => onOpenSettings(null, 'compute', { field: 'civitaiApiKey' })}
                        >
                          <Icon name="settings" size={12} />
                          <span>{t('studio.style.openCivitaiSettings')}</span>
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {filteredCards.length > 0 ? (
                    <div className="ofs-lora-gallery-grid">
                      {filteredCards.map((cardEntry) => {
                        const cardFamilyRaw = String(
                          cardEntry.family || cardEntry.card?.family || '',
                        )
                          .trim()
                          .toLowerCase()
                        const cardFamilyText = loraFamilyLabel(cardFamilyRaw)
                        const familyMismatch = Boolean(
                          cardFamilyRaw && family && cardFamilyRaw !== family,
                        )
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
                        const preview = resolveLoraPreviewUrl(cardEntry)
                        const statusLabel = cardEntry.ready
                          ? t('studio.style.cardStatusReady')
                          : t('studio.style.cardStatusDownload')
                        const sizeLabel = formatLoraBytes(cardEntry.bytes)
                        const metaParts = [
                          cardFamilyText,
                          cardEntry.card?.dim ? `dim ${cardEntry.card.dim}` : '',
                          sizeLabel,
                        ].filter(Boolean)
                        return (
                          <div
                            key={cardEntry.cardId}
                            className={
                              isActiveCard
                                ? 'ofs-lora-visual-card ofs-lora-lib-card is-selected'
                                : 'ofs-lora-visual-card ofs-lora-lib-card'
                            }
                          >
                            <button
                              type="button"
                              className="ofs-lora-lib-card-hit"
                              title={`${cardEntry.name}${cardFamilyText ? ` · ${cardFamilyText}` : ''} · ${statusLabel}`}
                              disabled={inspectState.busy}
                              onClick={() => onApplyCard(cardEntry)}
                            >
                              <div className="ofs-lora-visual-media">
                                <LoraCoverVisual
                                  previewUrl={preview}
                                  alt={cardEntry.name}
                                  familyLabel={cardFamilyText}
                                  dim={cardEntry.card?.dim}
                                  sourceLabel={sourceBadgeLabel(
                                    cardEntry.source,
                                    cardEntry.provider || cardEntry.card?.provider,
                                    t,
                                  )}
                                />
                                <span
                                  className={
                                    cardEntry.ready
                                      ? 'ofs-lora-status-pill is-ready'
                                      : 'ofs-lora-status-pill is-pending'
                                  }
                                >
                                  <i className="ofs-lora-status-dot" aria-hidden="true" />
                                  {statusLabel}
                                </span>
                                {isActiveCard ? (
                                  <span className="ofs-lora-check-badge" aria-hidden="true">
                                    <Icon name="check" size={12} />
                                  </span>
                                ) : null}
                              </div>
                              <div className="ofs-lora-visual-body">
                                <div className="ofs-lora-visual-head">
                                  <strong>{cardEntry.name}</strong>
                                </div>
                                {metaParts.length > 0 ? (
                                  <p
                                    className={
                                      familyMismatch
                                        ? 'ofs-lora-meta-line is-warn'
                                        : 'ofs-lora-meta-line'
                                    }
                                  >
                                    {metaParts.join(' · ')}
                                  </p>
                                ) : null}
                                {cardEntry.card?.summary || cardEntry.trigger ? (
                                  <p className="ofs-lora-visual-desc">
                                    {cardEntry.card?.summary || cardEntry.trigger}
                                  </p>
                                ) : null}
                              </div>
                            </button>
                            <button
                              type="button"
                              className="ofs-lora-card-remove"
                              aria-label={t('studio.style.cardDelete')}
                              title={t('studio.style.cardDelete')}
                              onClick={() => void onRemoveCard(cardEntry.cardId)}
                            >
                              <Icon name="trash" size={12} />
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="ofs-lora-empty">
                      <div className="ofs-lora-empty-icon" aria-hidden="true">
                        <Icon name="archive" size={20} />
                      </div>
                      <strong>
                        {cards.length === 0
                          ? t('studio.style.cardsEmptyTitle')
                          : t('studio.style.cardsNoMatch')}
                      </strong>
                      <p>{t('studio.style.cardsEmpty')}</p>
                      <div className="ofs-lora-empty-actions">
                        <button
                          type="button"
                          className="ofs-chip"
                          onClick={() => {
                            switchCustomSource('url')
                            setTab('custom')
                          }}
                        >
                          <Icon name="globe" size={12} />
                          <span>{t('studio.style.remoteUrl')}</span>
                        </button>
                        <button
                          type="button"
                          className="ofs-chip"
                          onClick={() => {
                            switchCustomSource('local')
                            setTab('custom')
                          }}
                        >
                          <Icon name="folder" size={12} />
                          <span>{t('studio.style.localFile')}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : null}

              {tab === 'custom' ? (
                <div className="ofs-lora-pane ofs-lora-custom-pane">
                  <div
                    className="ofs-lora-source-seg"
                    role="radiogroup"
                    aria-label={t('studio.style.source')}
                    style={{ '--ofs-seg-idx': customSourceIndex }}
                  >
                    <span className="ofs-lora-source-thumb" aria-hidden="true" />
                    {[
                      { id: 'url', icon: 'globe', title: t('studio.style.remoteUrl') },
                      { id: 'hf', icon: 'cloud', title: 'Hugging Face' },
                      { id: 'local', icon: 'folder', title: t('studio.style.localFile') },
                    ].map((option) => {
                      const active = customSource === option.id
                      return (
                        <button
                          key={option.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={
                            active ? 'ofs-lora-source-btn is-active' : 'ofs-lora-source-btn'
                          }
                          onClick={() => switchCustomSource(option.id)}
                        >
                          <Icon name={option.icon} size={13} />
                          <span>{option.title}</span>
                        </button>
                      )
                    })}
                  </div>

                  {customSource === 'local' ? (
                    <div className="ofs-lora-import-surface">
                      <div
                        className={dragOver ? 'ofs-lora-dropzone is-dragover' : 'ofs-lora-dropzone'}
                        onDragOver={(event) => {
                          event.preventDefault()
                          setDragOver(true)
                        }}
                        onDragLeave={() => setDragOver(false)}
                        onDrop={handleDropLocalFile}
                        onClick={async () => {
                          if (importState.busy || typeof desktop().pickFile !== 'function') return
                          const path = await desktop().pickFile({
                            filters: [{ name: 'LoRA', extensions: ['safetensors'] }],
                          })
                          if (path) {
                            setLocalPath(path)
                            await onImportFile(path)
                          }
                        }}
                      >
                        <span className="ofs-lora-dropzone-icon" aria-hidden="true">
                          <Icon name="folder" size={20} />
                        </span>
                        <strong>
                          {importState.busy
                            ? t('studio.style.importing')
                            : t('studio.style.dropzoneTitle')}
                        </strong>
                        <span>{t('studio.style.dropzoneHint')}</span>
                        {typeof desktop().pickFile === 'function' ? (
                          <button
                            type="button"
                            className="ofs-chip"
                            disabled={importState.busy}
                            onClick={(event) => {
                              event.stopPropagation()
                              void (async () => {
                                const path = await desktop().pickFile({
                                  filters: [{ name: 'LoRA', extensions: ['safetensors'] }],
                                })
                                if (path) {
                                  setLocalPath(path)
                                  await onImportFile(path)
                                }
                              })()
                            }}
                          >
                            {t('studio.style.chooseFile')}
                          </button>
                        ) : null}
                      </div>

                      <div className="ofs-lora-inline-row">
                        <input
                          className="ofs-style-input"
                          value={localPath}
                          onChange={(event) => {
                            onInvalidateLoraRequests()
                            setLocalPath(event.target.value)
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && localPath && !importState.busy) {
                              event.preventDefault()
                              void onImportFile()
                            }
                          }}
                          placeholder={t('studio.style.localPath')}
                          aria-label={t('studio.style.localPath')}
                        />
                        <button
                          type="button"
                          className="ofs-chip ofs-lora-inspect-btn"
                          disabled={importState.busy || !localPath}
                          onClick={() => void onImportFile()}
                        >
                          {t(
                            importState.busy ? 'studio.style.importing' : 'studio.style.importFile',
                          )}
                        </button>
                      </div>

                      <label className="ofs-lora-privacy-row">
                        <input
                          type="checkbox"
                          checked={allowRemoteLookup}
                          onChange={(event) => setAllowRemoteLookup(event.target.checked)}
                        />
                        <span>{t('studio.style.remoteHashLookup')}</span>
                      </label>

                      <p className="ofs-hint" role="status">
                        {importState.message || styleLora?.name || t('studio.style.localOnly')}
                      </p>
                    </div>
                  ) : (
                    <div className="ofs-lora-import-surface">
                      <div className="ofs-lora-field-group">
                        <div className="ofs-lora-field-head">
                          <span className="ofs-field-label">
                            {t('studio.style.smartInspectTitle')}
                          </span>
                          <span className="ofs-lora-host-line" aria-hidden="true">
                            <span className={detectedUrlHost === 'civitai' ? 'is-lit' : ''}>
                              Civitai
                            </span>
                            {' · '}
                            <span className={detectedUrlHost === 'huggingface' ? 'is-lit' : ''}>
                              Hugging Face
                            </span>
                            {' · '}
                            <span className={detectedUrlHost === 'modelscope' ? 'is-lit' : ''}>
                              ModelScope
                            </span>
                          </span>
                        </div>
                        <div className="ofs-lora-inline-row">
                          <input
                            type="url"
                            className="ofs-style-input"
                            value={inspectUrl}
                            placeholder={t('studio.style.inspectUrlPlaceholder')}
                            aria-label={t('studio.style.inspectUrlPlaceholder')}
                            spellCheck={false}
                            onChange={(event) => {
                              onInvalidateLoraRequests()
                              setInspectUrl(event.target.value)
                            }}
                            onKeyDown={(event) => {
                              if (
                                event.key === 'Enter' &&
                                inspectUrl.trim() &&
                                !inspectState.busy
                              ) {
                                event.preventDefault()
                                void onInspectRemoteUrl()
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="ofs-chip ofs-lora-inspect-btn"
                            disabled={inspectState.busy || !inspectUrl.trim()}
                            onClick={() => void onInspectRemoteUrl()}
                          >
                            <Icon name="search" size={12} />
                            <span>
                              {t(
                                inspectState.busy
                                  ? 'studio.style.inspecting'
                                  : 'studio.style.inspectUrl',
                              )}
                            </span>
                          </button>
                        </div>
                        <p className="ofs-hint" role="status">
                          {inspectState.message || t('studio.style.smartInspectHint')}
                        </p>
                        {inspectState.authRequired && typeof onOpenSettings === 'function' ? (
                          <button
                            type="button"
                            className="ofs-chip"
                            onClick={() => onOpenSettings(null, 'compute', { field: 'civitaiApiKey' })}
                          >
                            <Icon name="settings" size={12} />
                            <span>{t('studio.style.openCivitaiSettings')}</span>
                          </button>
                        ) : null}
                      </div>

                      {customSource === 'hf' ? (
                        <div className="ofs-lora-hf-grid">
                          <label className="ofs-lora-input-field">
                            <span className="ofs-field-label">{t('studio.style.hfRepoLabel')}</span>
                            <input
                              type="text"
                              className="ofs-style-input"
                              value={styleLora?.repo || ''}
                              placeholder={t('studio.style.customRepo')}
                              aria-label={t('studio.style.customRepo')}
                              spellCheck={false}
                              onChange={(event) => onUpdateLoraField({ repo: event.target.value })}
                            />
                          </label>
                          <label className="ofs-lora-input-field">
                            <span className="ofs-field-label">
                              {t('studio.style.hfWeightLabel')}
                            </span>
                            <input
                              type="text"
                              className="ofs-style-input"
                              value={styleLora?.weight || ''}
                              placeholder={t('studio.style.customWeight')}
                              aria-label={t('studio.style.customWeight')}
                              spellCheck={false}
                              onChange={(event) =>
                                onUpdateLoraField({ weight: event.target.value })
                              }
                            />
                          </label>
                        </div>
                      ) : null}
                    </div>
                  )}

                  {cards.length > 0 ? (
                    <div className="ofs-lora-quick-saved">
                      <div className="ofs-lora-field-head">
                        <span className="ofs-field-label">{t('studio.style.recentCards')}</span>
                        <button
                          type="button"
                          className="ofs-lora-text-btn"
                          onClick={() => setTab('library')}
                        >
                          {formatText(t('studio.style.viewAllCards'), { count: cards.length })}
                        </button>
                      </div>
                      <div className="ofs-lora-index-list">
                        {cards.slice(0, 4).map((cardEntry) => (
                          <button
                            key={cardEntry.cardId}
                            type="button"
                            className="ofs-lora-index-row is-clickable"
                            disabled={inspectState.busy}
                            onClick={() => onApplyCard(cardEntry)}
                          >
                            <div className="ofs-lora-mini-thumb">
                              <LoraCoverVisual
                                previewUrl={resolveLoraPreviewUrl(cardEntry)}
                                alt={cardEntry.name}
                                familyLabel={loraFamilyLabel(
                                  cardEntry.family || cardEntry.card?.family,
                                )}
                                compact
                              />
                            </div>
                            <div className="ofs-lora-index-copy">
                              <strong>{cardEntry.name}</strong>
                              <span>
                                {[
                                  loraFamilyLabel(cardEntry.family || cardEntry.card?.family) ||
                                    'LoRA',
                                  cardEntry.card?.dim ? `dim ${cardEntry.card.dim}` : '',
                                  cardEntry.ready
                                    ? t('studio.style.cardStatusReady')
                                    : t('studio.style.cardStatusDownload'),
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                            </div>
                            <Icon name="chevronRight" size={13} />
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {tab === 'recipes' ? (
                <div className="ofs-lora-pane ofs-lora-recipes-pane">
                  <div className="ofs-lora-recipe-bar">
                    <div className="ofs-lora-inline-row">
                      <input
                        type="text"
                        className="ofs-style-input"
                        value={recipeName}
                        placeholder={t('studio.style.recipeNamePlaceholder')}
                        aria-label={t('studio.style.recipeNamePlaceholder')}
                        onChange={(event) => setRecipeName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && recipeName.trim() && !recipeState.busy) {
                            event.preventDefault()
                            void onSaveRecipe()
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="ofs-chip ofs-lora-inspect-btn"
                        disabled={recipeState.busy || !recipeName.trim()}
                        onClick={() => void onSaveRecipe()}
                      >
                        {t('studio.style.recipeSave')}
                      </button>
                    </div>
                    <p className="ofs-hint" role="status">
                      {recipeState.message ||
                        `${activePreset?.short || activePreset?.id}${
                          activeId !== 'none' ? ` · ${activeTitle} (${scaleValue.toFixed(2)})` : ''
                        }`}
                    </p>
                  </div>

                  {recipes.length > 0 ? (
                    <div className="ofs-lora-index-list">
                      {recipes.map((recipe) => {
                        const recipeLoras = Array.isArray(recipe.loras) ? recipe.loras : []
                        const firstLora = recipeLoras[0] || null
                        const recipeTriggers = mergeRecipeTriggers(recipe)
                        const recipeBase = (presets || []).find((preset) => preset?.id === recipe.basePresetId)
                        const baseLabel =
                          recipeBase?.short ||
                          recipeBase?.label ||
                          recipe.basePresetId ||
                          ''
                        const recipeMeta = [
                          baseLabel,
                          firstLora
                            ? `${firstLora.name || firstLora.id || firstLora.weight} ${Number(
                                firstLora.scale ?? LORA_SCALE_BOUNDS.default,
                              ).toFixed(2)}`
                            : '',
                          recipeLoras.length > 1
                            ? formatText(t('studio.style.recipeLoraCount'), { count: recipeLoras.length })
                            : '',
                          recipe.params?.steps ? `${recipe.params.steps} steps` : '',
                          recipe.params?.cfg !== undefined ? `CFG ${recipe.params.cfg}` : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')
                        const recipeTargets = []
                        recipeLoras.forEach((slot, index) => {
                          if (!slot || typeof slot !== 'object') return
                          if (slot.mode === 'dual') {
                            for (const key of ['highNoise', 'lowNoise']) {
                              if (slot[key]) {
                                recipeTargets.push({
                                  index,
                                  slotKey: key,
                                  target: { index, slot: key },
                                  entry: slot[key],
                                })
                              }
                            }
                          } else {
                            recipeTargets.push({ index, slotKey: '', target: index, entry: slot })
                          }
                        })
                        return (
                          <div key={recipe.id} className="ofs-lora-index-row">
                            <div className="ofs-lora-index-copy">
                              <strong>{recipe.name}</strong>
                              <span>{recipeMeta}</span>
                              {recipeTriggers.length > 0 ? (
                                <span className="ofs-lora-recipe-triggers" title={recipeTriggers.join(', ')}>
                                  {formatText(t('studio.style.recipeTriggers'), {
                                    triggers: recipeTriggers.join(', '),
                                  })}
                                </span>
                              ) : null}
                              {recipeTargets.length > 0 ? (
                                <div className="ofs-lora-recipe-loras">
                                  {recipeTargets.map((item) => {
                                    const scale = Number(item.entry.scale ?? 0.8)
                                    const name =
                                      item.entry.name ||
                                      item.entry.id ||
                                      item.entry.weight ||
                                      'LoRA'
                                    return (
                                      <div
                                        key={`${recipe.id}-${item.index}-${item.slotKey || 'single'}`}
                                        className="ofs-lora-recipe-lora"
                                      >
                                        <span className="ofs-lora-recipe-lora-name" title={name}>
                                          {name}
                                        </span>
                                        <button
                                          type="button"
                                          className="ofs-icon-btn"
                                          aria-label={formatText(t('studio.style.recipeScaleDown'), { name })}
                                          disabled={recipeState.busy}
                                          onClick={() => {
                                            const tuned = setRecipeLoraScale(recipe, item.target, scale - 0.05)
                                            if (tuned.ok && tuned.value) void onUpdateRecipe?.(tuned.value)
                                          }}
                                        >
                                          −
                                        </button>
                                        <span className="ofs-lora-recipe-lora-scale">{scale.toFixed(2)}</span>
                                        <button
                                          type="button"
                                          className="ofs-icon-btn"
                                          aria-label={formatText(t('studio.style.recipeScaleUp'), { name })}
                                          disabled={recipeState.busy}
                                          onClick={() => {
                                            const tuned = setRecipeLoraScale(recipe, item.target, scale + 0.05)
                                            if (tuned.ok && tuned.value) void onUpdateRecipe?.(tuned.value)
                                          }}
                                        >
                                          +
                                        </button>
                                      </div>
                                    )
                                  })}
                                </div>
                              ) : null}
                            </div>
                            <div className="ofs-lora-recipe-actions">
                              <button
                                type="button"
                                className="ofs-chip"
                                onClick={() => {
                                  const recipePreset = (presets || []).find(
                                    (preset) => preset?.id === recipe.basePresetId,
                                  )
                                  if (
                                    recipePreset &&
                                    recipePreset.id !== activePreset?.id &&
                                    typeof selectPreset === 'function'
                                  ) {
                                    selectPreset(recipePreset)
                                  }
                                  onPatchForm(
                                    recipeToFormPatch(recipe, fields, { mergeTriggers: true }),
                                  )
                                }}
                              >
                                {t('studio.style.applyRecipe')}
                              </button>
                              <button
                                type="button"
                                className="ofs-icon-btn"
                                aria-label={t('studio.style.recipeDelete')}
                                title={t('studio.style.recipeDelete')}
                                onClick={() => void onRemoveRecipe(recipe.id)}
                              >
                                <Icon name="trash" size={13} />
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="ofs-lora-empty ofs-lora-empty--quiet">
                      <div className="ofs-lora-empty-icon" aria-hidden="true">
                        <Icon name="sliders" size={20} />
                      </div>
                      <strong>{t('studio.style.recipesEmptyTitle')}</strong>
                      <p>{t('studio.style.recipesEmptyHint')}</p>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </div>

          {/* 右侧常驻检视与调参台 */}
          <aside className="ofs-lora-inspector" aria-label={t('studio.style.inspectorTitle')}>
            <div className="ofs-lora-inspector-hero">
              <div key={heroKey} className="ofs-lora-hero-media">
                <LoraCoverVisual
                  previewUrl={activePreviewUrl}
                  alt={activeTitle}
                  familyLabel={activeFamilyText}
                  dim={styleLora?.card?.dim}
                  sourceLabel={
                    activeId === 'custom'
                      ? sourceBadgeLabel(
                          styleLora?.source,
                          styleLora?.provider || styleLora?.card?.provider,
                          t,
                        )
                      : ''
                  }
                />
              </div>
              <div className="ofs-lora-hero-top">
                <span className={`ofs-lora-hero-status is-${statusTone}`}>
                  <i className="ofs-lora-status-dot" aria-hidden="true" />
                  {activeId === 'none'
                    ? t('studio.style.preset.none')
                    : compatibility.ok
                      ? t('studio.style.cardStatusReady')
                      : t('studio.style.needsAttention')}
                </span>
                {activeId !== 'none' ? (
                  <button
                    type="button"
                    className={styleLocked ? 'ofs-lora-hero-lock is-locked' : 'ofs-lora-hero-lock'}
                    aria-pressed={styleLocked}
                    aria-label={t(
                      styleLocked ? 'studio.style.lockedLabel' : 'studio.style.unlockedLabel',
                    )}
                    title={t(styleLocked ? 'studio.style.lockedHint' : 'studio.style.unlockedHint')}
                    onClick={() => onPatchForm({ styleLocked: !styleLocked })}
                  >
                    <Icon name="lock" size={12} />
                    <span>{t(styleLocked ? 'studio.style.locked' : 'studio.style.lock')}</span>
                  </button>
                ) : null}
              </div>
              <div className="ofs-lora-hero-caption">
                <strong>{activeTitle}</strong>
                <span>
                  {activeFamilyText}
                  {activeId === 'custom' && styleLora?.source
                    ? ` · ${sourceBadgeLabel(styleLora.source, styleLora.provider || styleLora.card?.provider, t)}`
                    : ''}
                </span>
              </div>
            </div>

            {/* 冲突诊断与一键修复 */}
            {styleLora && !compatibility.ok && compatibility.reason !== 'incomplete' ? (
              <div className="ofs-style-conflict" role="status">
                <p className="ofs-style-warn">
                  {compatibility.reason === 'asset_type'
                    ? t('studio.style.checkpointCardHint')
                    : compatibility.reason === 'family'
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
                <div className="ofs-lora-conflict-actions">
                  {compatibility.reason === 'needs_download' && styleLora.downloadUrl ? (
                    <button
                      type="button"
                      className="ofs-chip"
                      disabled={downloadState.busy}
                      onClick={() => void onDownloadRemoteLora()}
                    >
                      <Icon name="download" size={12} />
                      <span>
                        {t(
                          downloadState.busy
                            ? 'studio.style.downloadingToLocal'
                            : 'studio.style.downloadToLocal',
                        )}
                      </span>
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
                        onPatchForm({ styleLora: preserved })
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
                  {compatibility.reason === 'family' ? (
                    <button
                      type="button"
                      className="ofs-chip"
                      onClick={() => setCustomModelOpen(true)}
                    >
                      <Icon name="plus" size={12} />
                      <span>{t('studio.customModels.addCompatibleBase')}</span>
                    </button>
                  ) : null}
                  {compatibility.reason === 'mode' && mode === 'quality' ? (
                    <button
                      type="button"
                      className="ofs-chip"
                      onClick={() =>
                        onPatchForm(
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
                  <button type="button" className="ofs-chip" onClick={() => onSelectStyle('none')}>
                    {t('studio.style.removeConflict')}
                  </button>
                </div>
                {downloadState.message ? (
                  <p className="ofs-hint" role="status">
                    {downloadState.message}
                  </p>
                ) : null}
                {downloadState.authRequired && typeof onOpenSettings === 'function' ? (
                  <div className="ofs-lora-conflict-actions">
                    <button
                      type="button"
                      className="ofs-chip"
                      onClick={() => onOpenSettings(null, 'compute', { field: 'civitaiApiKey' })}
                    >
                      <Icon name="settings" size={12} />
                      <span>{t('studio.style.openCivitaiSettings')}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeId !== 'none' ? (
              <>
                {/* 可视化强度标尺 */}
                <section className="ofs-lora-inspector-section">
                  <div className="ofs-step-head">
                    <span className="ofs-field-label">{t('studio.style.scale')}</span>
                    <div className="ofs-lora-scale-readout">
                      {weightRange ? (
                        <span
                          className={
                            inSweetSpot
                              ? 'ofs-lora-range-badge is-sweet'
                              : 'ofs-lora-range-badge is-out'
                          }
                        >
                          {inSweetSpot
                            ? t('studio.style.scaleSweetSpot')
                            : t('studio.style.scaleOutOfRange')}
                        </span>
                      ) : null}
                      <span className="ofs-step-readout">{scaleValue.toFixed(2)}</span>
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
                      onChange={(event) => onUpdateLoraField({ scale: Number(event.target.value) })}
                    />
                  </div>
                  <div className="ofs-lora-scale-presets">
                    {[
                      { label: t('studio.style.scaleSoft'), value: 0.5 },
                      {
                        label: `${t('studio.style.scaleRecommended')} ${recommendedScale.toFixed(2)}`,
                        value: recommendedScale,
                      },
                      { label: t('studio.style.scaleStrong'), value: 1.2 },
                    ].map((preset) => {
                      const active = Math.abs(scaleValue - preset.value) < 0.026
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          className={active ? 'ofs-lora-scale-btn is-active' : 'ofs-lora-scale-btn'}
                          onClick={() => onUpdateLoraField({ scale: preset.value })}
                        >
                          {preset.label}
                        </button>
                      )
                    })}
                  </div>
                </section>

                {/* 交互式触发词工作台 */}
                <section className="ofs-lora-inspector-section">
                  <div className="ofs-lora-field-head">
                    <span className="ofs-field-label">{t('studio.style.triggersTitle')}</span>
                    <div className="ofs-lora-trigger-tools">
                      {activeId === 'custom' && requiredTriggers.length > 0 ? (
                        <button
                          type="button"
                          className="ofs-lora-text-btn"
                          onClick={() =>
                            onUpdateLoraField({
                              trigger: mergeTriggerTokens(styleLora?.trigger, requiredTriggers),
                            })
                          }
                        >
                          {t('studio.style.selectRequiredTriggers')}
                        </button>
                      ) : null}
                      {activeId === 'custom' && styleLora?.trigger ? (
                        <button
                          type="button"
                          className="ofs-lora-text-btn"
                          onClick={() => onUpdateLoraField({ trigger: '' })}
                        >
                          {t('studio.style.clearTriggers')}
                        </button>
                      ) : null}
                      {activeId !== 'custom' && styleLora?.trigger ? (
                        <button
                          type="button"
                          className="ofs-lora-text-btn"
                          onClick={() => void copyTriggerText(styleLora.trigger)}
                        >
                          {copiedTrigger ? t('studio.style.copied') : t('studio.style.copyTrigger')}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {activeId === 'custom' ? (
                    <>
                      {allCardTriggers.length > 0 ? (
                        <div className="ofs-lora-trigger-cloud">
                          {allCardTriggers.slice(0, 12).map((trigger) => {
                            const active = hasTriggerToken(styleLora?.trigger, trigger)
                            const isReq = requiredSet.has(trigger.toLowerCase())
                            return (
                              <button
                                key={trigger}
                                type="button"
                                aria-pressed={active}
                                className={
                                  active
                                    ? 'ofs-lora-trigger-chip is-active'
                                    : isReq
                                      ? 'ofs-lora-trigger-chip is-required'
                                      : 'ofs-lora-trigger-chip'
                                }
                                title={trigger}
                                onClick={() =>
                                  onUpdateLoraField({
                                    trigger: toggleTriggerToken(styleLora?.trigger, trigger),
                                  })
                                }
                              >
                                {active ? (
                                  <Icon name="check" size={11} />
                                ) : isReq ? (
                                  <span className="ofs-lora-req-dot" aria-hidden="true" />
                                ) : null}
                                <span>{trigger}</span>
                              </button>
                            )
                          })}
                        </div>
                      ) : null}
                      <input
                        type="text"
                        className="ofs-style-input"
                        value={styleLora?.trigger || ''}
                        placeholder={t('studio.style.customTrigger')}
                        aria-label={t('studio.style.customTrigger')}
                        spellCheck={false}
                        onChange={(event) => onUpdateLoraField({ trigger: event.target.value })}
                      />
                    </>
                  ) : styleLora?.trigger ? (
                    <div className="ofs-lora-auto-trigger">
                      <code>{styleLora.trigger}</code>
                      <span>{t('studio.style.autoPrepended')}</span>
                    </div>
                  ) : (
                    <p className="ofs-hint">{t('studio.style.noTriggerNeeded')}</p>
                  )}
                </section>

                {/* 内置风格专属使用贴士 */}
                {activeId === 'spritesheet-2x2' || activeId === 'realism-detail' ? (
                  <p className="ofs-hint ofs-style-note">{t(`studio.style.hint.${activeId}`)}</p>
                ) : null}

                {/* 读卡器技术档案 */}
                {styleLora?.card?.ok ? (
                  <section className="ofs-lora-inspector-section ofs-lora-specs">
                    <span className="ofs-field-label">{t('studio.style.cardSpecsTitle')}</span>
                    <div className="ofs-lora-spec-grid">
                      <div className="ofs-lora-spec-cell">
                        <span>{t('studio.style.specFamily')}</span>
                        <strong>
                          {loraFamilyLabel(styleLora.family || styleLora.card.family) || '—'}
                        </strong>
                      </div>
                      <div className="ofs-lora-spec-cell">
                        <span>{t('studio.style.specRank')}</span>
                        <strong>
                          {styleLora.card.dim != null
                            ? styleLora.card.alpha != null
                              ? `${styleLora.card.dim} / α${styleLora.card.alpha}`
                              : `dim ${styleLora.card.dim}`
                            : '—'}
                        </strong>
                      </div>
                      <div className="ofs-lora-spec-cell">
                        <span>{t('studio.style.specWeightRange')}</span>
                        <strong>
                          {weightRange
                            ? `${weightRange.min.toFixed(2)}–${weightRange.max.toFixed(2)}`
                            : '—'}
                        </strong>
                      </div>
                      <div className="ofs-lora-spec-cell">
                        <span>{t('studio.style.specMeta')}</span>
                        <strong>
                          {formatLoraBytes(styleLora.bytes) ||
                            (styleLora.card.trainedTags
                              ? `${styleLora.card.trainedTags} tags`
                              : styleLora.card.tensorCount
                                ? `${styleLora.card.tensorCount} tensors`
                                : '—')}
                        </strong>
                      </div>
                    </div>
                    {styleLora.card.summary ? (
                      <p className="ofs-lora-spec-summary">{styleLora.card.summary}</p>
                    ) : null}
                    {styleLora.card.conflicts?.length > 0 ? (
                      <div className="ofs-lora-conflict-tags">
                        <span className="ofs-style-warn">
                          {formatText(t('studio.style.cardConflicts'), {
                            tags: styleLora.card.conflicts.slice(0, 6).join(', '),
                          })}
                        </span>
                      </div>
                    ) : null}
                    {styleLora.card.strongTags?.length > 0 ? (
                      <div className="ofs-lora-strong-tags">
                        {styleLora.card.strongTags.slice(0, 6).map((tag) => (
                          <span key={tag} className="ofs-lora-pill">
                            {tag}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </section>
                ) : null}

                {providerUnsupported ? (
                  <p className="ofs-hint ofs-style-warn" role="status">
                    {t('studio.style.providerUnsupported')}
                  </p>
                ) : null}
              </>
            ) : (
              <div className="ofs-lora-inspector-none">
                <p className="ofs-hint">{t('studio.style.hint.none')}</p>
                <p className="ofs-hint">{t('studio.style.modalHint')}</p>
              </div>
            )}
          </aside>
        </div>

        {/* 底栏：全局状态摘要 + 重置 / 完成 */}
        <footer className="ofs-lora-modal-foot">
          <div className="ofs-lora-foot-status">
            <span className={`ofs-lora-status-dot is-${statusTone}`} aria-hidden="true" />
            <span>
              {activeId === 'none'
                ? t('studio.style.preset.none')
                : compatibility.ok
                  ? `${t('studio.style.ready')} · ${activeTitle} (${scaleValue.toFixed(2)})`
                  : t('studio.style.needsAttention')}
            </span>
          </div>
          <div className="ofs-lora-foot-actions">
            {activeId !== 'none' ? (
              <button type="button" className="ofs-chip" onClick={() => onSelectStyle('none')}>
                {t('studio.style.resetToNone')}
              </button>
            ) : null}
            <button type="button" className="ofs-chip is-primary" onClick={onClose}>
              {t('studio.style.done')}
            </button>
          </div>
        </footer>
      </div>
      <CustomModelModal
        open={customModelOpen}
        t={t}
        provider={provider}
        requiredFamily={compatibility.expectedFamily || ''}
        onClose={() => setCustomModelOpen(false)}
        onSaved={async (savedModel) => {
          await onCatalogChanged?.()
          if (savedModel?.id && typeof selectPreset === 'function') {
            const preserved = styleLora
            selectPreset(customModelToPreset(savedModel))
            if (preserved) onPatchForm?.({ styleLora: preserved })
          }
        }}
        onOpenSettings={
          typeof onOpenSettings === 'function'
            ? (_target, tab, meta) => onOpenSettings(null, tab || 'compute', meta || { field: 'civitaiApiKey' })
            : null
        }
      />
    </div>
  )

  const portalHost =
    typeof document !== 'undefined' ? document.querySelector('.ofs-root') || document.body : null
  return portalHost ? createPortal(modal, portalHost) : modal
}
