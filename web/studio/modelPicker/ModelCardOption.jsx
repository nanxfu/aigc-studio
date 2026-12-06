/**
 * 单张模型选择卡片（ModelCardOption）。
 *
 * 展示海报、清晰模型名、简介、精简能力/状态角标（显存偏紧/不足作为轻量角标）、
 * 极速/质量双档与本机 Q4/Q8 精度切换芯片，以及右侧耗时与下载操作。
 */

import React from 'react'

import { evaluatePresetLocalFit } from '../../../shared/gpu-benchmark.js'
import { supportsStyleLora } from '../../../shared/game-styles.js'
import { activeQualityModeOf } from '../../../shared/variants.js'
import {
  localGpuAssetOf,
  localGpuModelStateOf,
  localGpuNeededBytesOf,
} from '../../../shared/local-gpu-ui.js'
import { formatSeconds, formatText } from '../../logic/format.js'
import { downloadProgressOf } from '../../logic/download.js'
import { presetProviderRestrictionOf } from '../../logic/preset.js'
import { Icon } from '../icons.jsx'
import { ProviderIcon } from '../settings/providerIcons.jsx'
import {
  LABELS,
  autoSwitchTargetOf,
  descriptionOf,
  etaOf,
  formatDownloadSize,
  isBlockedByActiveEdit,
  isExperimentalPreset,
  isPresetAllowedOnProvider,
  modeChoicesOf,
  nameOf,
  neededProviderOf,
  neededProvidersTextOf,
  pickVariantForMode,
  posterOf,
  precisionChoicesOf,
  precisionTextOf,
  presetSupportsCanvasEdit,
  providerText,
  shortOf,
} from './modelPickerLogic.js'

export function ModelCardOption({
  t,
  isEn,
  preset,
  index,
  active,
  defaultPreset,
  provider,
  activeTab,
  activeModality,
  configuredProviderSet,
  session,
  localGpu,
  hardware,
  requiresImageEdit,
  variantId,
  localDownload,
  hoveredPresetId,
  isCloudKeyMissing,
  localVariantOf,
  modelStateOf,
  scheduleHoverPreset,
  onSelectVariantDraft,
  onChoose,
  onStartLocalDownload,
  onCancelLocalDownload,
  onRetryLocalDownload,
}) {
  const localContext = provider === 'local-gpu'
  const selected = preset.id === active.id
  const image = posterOf(preset)
  const isDefault = preset.id === defaultPreset
  const isExperimental = isExperimentalPreset(preset)
  const imageToolOnly = preset.inpaintOnly === true
  const restrictedProvider = presetProviderRestrictionOf(preset)
  const autoSwitchTo = autoSwitchTargetOf(preset, provider, configuredProviderSet, session, isCloudKeyMissing, localGpu)
  const allowedOnCurrent = isPresetAllowedOnProvider(preset, provider, localGpu)
  const providerBlocked = !allowedOnCurrent && !autoSwitchTo
  const cloudVendorId = preset.cloud?.vendor || ''
  const missingKey = isCloudKeyMissing(preset)
  const editBlocked = isBlockedByActiveEdit(preset, requiresImageEdit)
  const localFit = localContext && !cloudVendorId ? evaluatePresetLocalFit(preset, hardware?.evaluation, localGpu) : null
  const targetVariant = localVariantOf(preset)
  const targetLocalVariant = localContext && !cloudVendorId ? targetVariant : ''
  const modeChoices = !cloudVendorId && allowedOnCurrent ? modeChoicesOf(preset, provider) : []
  const activeMode = activeQualityModeOf(preset, targetVariant)
  const variantChoices = !cloudVendorId && allowedOnCurrent ? precisionChoicesOf(preset, provider, targetVariant) : []
  const localAsset = localContext && !cloudVendorId ? localGpuAssetOf(preset.id, targetLocalVariant) : null
  const localNeededBytes = localAsset ? localGpuNeededBytesOf(localAsset, localGpu) : 0
  const modelState = modelStateOf(preset, targetLocalVariant)
  const localUnsupported = Boolean(localFit && localFit.verdict === 'unsupported')
  const localUnavailable = localContext && !cloudVendorId && !modelState.supported
  const canSwitchFromLocal = Boolean(localUnavailable && autoSwitchTo)
  const localDownloading = localDownload?.presetId === preset.id
    && (localDownload.variantId || 'full') === (targetLocalVariant || 'full')
  const localDownloadFailed = localDownloading && localDownload.phase === 'error'
  const localDownloadPercent = localDownloading ? downloadProgressOf(localDownload).percent : null
  const catalogState = preset.cloud?.availability
  const catalogUnavailable = catalogState?.status === 'unavailable'
  const unavailable = providerBlocked || missingKey || (localUnavailable && !canSwitchFromLocal) || editBlocked || catalogUnavailable
  const localToneClass = !localUnavailable && localFit
    ? (localUnsupported ? ' is-local-unsupported' : localFit.verdict === 'tight' ? ' is-local-tight' : ' is-local-ready')
    : ''
  const gated = preset.gated === true && !(localContext && localAsset?.gated === false)
  const nonCommercial = /non[\s-]*commercial|qwen research license/i.test(preset.license || '')
  const localBlockedTitle = localUnavailable && !canSwitchFromLocal
    ? (localAsset?.reason || t('studio.preset.localUnavailable'))
    : localUnsupported
      ? t('studio.preset.localVramShort')
      : ''
  const blockedTitle = (catalogUnavailable ? t('studio.preset.catalog.unavailableHint') : '') || localBlockedTitle || (editBlocked
    ? formatText(t('studio.preset.needEditModel'), { model: shortOf(preset) })
    : unavailable
      ? (cloudVendorId && missingKey
          ? formatText(t('studio.preset.needVendorKey'), {
              model: shortOf(preset),
              vendor: t(`studio.settings.cloudApi.vendorName.${cloudVendorId}`),
            })
          : provider === 'local-gpu' && !allowedOnCurrent && !localUnsupported
            ? formatText(t('studio.preset.localNeedSetup'), {
                model: shortOf(preset),
                vram: hardware?.evaluation?.profile?.vramGb ?? '—',
              })
            : formatText(t(LABELS.providerBlocked), {
                provider: providerText(t, provider),
                needed: cloudVendorId ? providerText(t, 'cloud-api') : neededProvidersTextOf(t, preset),
              }))
      : autoSwitchTo
        ? formatText(t('studio.preset.autoSwitchHint'), { provider: providerText(t, autoSwitchTo) })
        : localFit && localFit.reason
          ? localFit.reason
          : gated
            ? t(LABELS.gatedHint)
            : undefined)
  const selectedVariant = localContext ? targetLocalVariant : (targetVariant || (selected ? variantId : ''))
  const optionEta = localContext && localFit?.estSeconds && activeQualityModeOf(preset, selectedVariant) !== 'quality'
    ? `~${formatSeconds(t, localFit.estSeconds)}`
    : etaOf(t, preset, selectedVariant, localContext ? 'local-gpu' : provider)
  const description = descriptionOf(preset, isEn, t)
  const showVendor = cloudVendorId && activeTab?.value !== cloudVendorId
  const cost = Number(preset.cloud?.[preset.mediaType === 'video' ? 'estCostPerVideo' : 'estCostPerImage'])

  return (
    <div
      role="option"
      tabIndex={imageToolOnly || unavailable || localUnsupported ? -1 : 0}
      aria-selected={selected ? 'true' : 'false'}
      aria-disabled={imageToolOnly || unavailable || localUnsupported ? 'true' : undefined}
      className={`ofs-model-option${selected ? ' is-on' : ''}${imageToolOnly ? ' is-tool-only' : ''}${unavailable || localUnsupported ? ' is-provider-gated' : ''}${localToneClass}`}
      style={{ '--ofs-stagger': `${Math.min(index, 5) * 24}ms` }}
      data-preset-id={preset.id}
      title={imageToolOnly ? t(LABELS.imageToolOnly) : blockedTitle || description || nameOf(preset)}
      onMouseEnter={() => scheduleHoverPreset(preset.id, !hoveredPresetId)}
      onFocus={() => scheduleHoverPreset(preset.id, true)}
      onClick={() => onChoose(preset)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onChoose(preset)
      }}
    >
      <span className="ofs-model-poster" aria-hidden="true">
        {image ? (
          <img src={image} alt="" width="56" height="56" draggable="false" />
        ) : (
          <span className="ofs-model-poster-fallback">{(preset.family || preset.id || 'M').slice(0, 1)}</span>
        )}
      </span>
      <span className="ofs-model-copy">
        <span className="ofs-model-line">
          <span className="ofs-model-name">{nameOf(preset)}</span>
          {isDefault ? <span className="ofs-model-default">{t(LABELS.default)}</span> : null}
        </span>
        {description ? <span className="ofs-model-desc" title={description}>{description}</span> : null}
        <span className="ofs-model-tags">
          {catalogState && !missingKey ? (
            <span className={`ofs-model-fit${catalogUnavailable ? ' is-error' : ' is-muted'}`}
              title={t(catalogState.reason === 'access_denied' ? 'studio.preset.catalog.accessDenied'
                : catalogState.reason === 'refresh_failed' ? 'studio.preset.catalog.refreshFailed'
                  : catalogUnavailable ? 'studio.preset.catalog.unavailableHint' : 'studio.preset.catalog.curated')}>
              {t(`studio.preset.catalog.${catalogState.checking ? 'checking' : catalogState.status}`)}
            </span>
          ) : null}
          {imageToolOnly ? (
            <span className="ofs-model-lang is-tool-only">{t(LABELS.imageToolOnly)}</span>
          ) : (
            <span className={preset.supportsChinese === true ? 'ofs-model-lang is-zh' : 'ofs-model-lang'}>
              {t(preset.supportsChinese === true ? LABELS.langZhEn : LABELS.langEnOnly)}
            </span>
          )}
          {preset.mediaType === 'video' && activeModality !== 'video' ? <span className="ofs-model-media">{t('studio.preset.mediaBadge.video')}</span> : null}
          {preset.mediaType === 'mesh3d' ? <span className="ofs-model-media">{t('studio.preset.mediaBadge.mesh3d')}</span> : null}
          {preset.mediaType === 'mesh3d' && preset.mesh ? (
            <span className={preset.mesh.texture ? 'ofs-model-capability' : 'ofs-model-fit'}>
              {preset.mesh.texture ? t('studio.mesh3d.badgePbr') : t('studio.mesh3d.badgeGeometry')}
            </span>
          ) : null}
          {preset.mediaType === 'video' && !cloudVendorId ? (
            <span className="ofs-model-capability" title={t('studio.video.nativeGpuHint')}>
              {t('studio.video.nativeGpuBadge')}
            </span>
          ) : null}
          {!cloudVendorId && supportsStyleLora(preset, '') ? (
            <span className="ofs-model-capability" title={t('studio.preset.loraSupportedHint')}>
              LoRA
            </span>
          ) : null}
          {localContext && !cloudVendorId && !localUnavailable ? (
            localDownloadFailed ? (
              <span className="ofs-model-fit is-error">{t('studio.preset.localDownloadFailed')}</span>
            ) : localDownloading ? (
              <span className="ofs-model-fit is-muted">
                {localDownload.phase === 'downloading' && localDownloadPercent !== null
                  ? formatText(t('studio.preset.fit.localDownloading'), { pct: localDownloadPercent })
                  : t(`studio.queue.download.${localDownload.phase}`)}
              </span>
            ) : modelState.downloaded ? (
              <span className="ofs-model-fit is-ok">{t('studio.preset.fit.localReady')}</span>
            ) : localAsset?.available ? (
              <span className="ofs-model-fit is-muted">
                {formatText(t('studio.preset.fit.localDownload'), {
                  size: formatDownloadSize(localNeededBytes || localAsset.bytes),
                })}
              </span>
            ) : null
          ) : null}
          {localContext && !cloudVendorId && !localUnavailable && localFit?.verdict === 'tight' ? (
            <span className="ofs-model-fit is-warn" title={localFit.reason || undefined}>
              {t('studio.preset.verdict.tight')}
            </span>
          ) : null}
          {localContext && !cloudVendorId && !localUnavailable && localUnsupported ? (
            <span className="ofs-model-fit is-error" title={localFit?.reason || undefined}>
              {t('studio.preset.localVramShort')}
            </span>
          ) : null}
          {localContext && localUnavailable && !canSwitchFromLocal ? (
            <span className="ofs-model-fit is-error">{t('studio.preset.fit.localUnavailable')}</span>
          ) : null}
          {showVendor ? (
            <span className="ofs-model-vendor">
              {t(`studio.settings.cloudApi.vendorName.${cloudVendorId}`)}
            </span>
          ) : !cloudVendorId && autoSwitchTo && (!localContext || localUnavailable) ? (
            <span className="ofs-model-provider">
              <ProviderIcon id={autoSwitchTo} size={10} className="ofs-model-provider-icon" />
              <span>{formatText(t('studio.preset.switchBadge'), { provider: providerText(t, autoSwitchTo) })}</span>
            </span>
          ) : restrictedProvider && !cloudVendorId && !localContext ? (
            <span className="ofs-model-provider">
              <ProviderIcon id={restrictedProvider} size={10} className="ofs-model-provider-icon" />
              <span>{formatText(t(LABELS.providerOnly), { provider: providerText(t, restrictedProvider) })}</span>
            </span>
          ) : !cloudVendorId && !localContext && !allowedOnCurrent ? (
            <span className="ofs-model-provider">
              <ProviderIcon id={neededProviderOf(preset)} size={10} className="ofs-model-provider-icon" />
              <span>{formatText(t('studio.preset.needProviderBadge'), { provider: neededProvidersTextOf(t, preset) })}</span>
            </span>
          ) : null}
          {missingKey ? (
            <span className="ofs-model-missing-key">{t('studio.preset.missingKeyBadge')}</span>
          ) : null}
          {isExperimental ? (
            <span className="ofs-model-experimental" title={t('studio.preset.experimentalHint')}>
              {t('studio.preset.experimentalBadge')}
            </span>
          ) : null}
          {gated && !unavailable ? (
            <span className="ofs-model-gated">{t(LABELS.gated)}</span>
          ) : null}
          {nonCommercial ? <span className="ofs-model-license">{t('studio.preset.nonCommercial')}</span> : null}
          {preset.licenseNotice ? <span className="ofs-model-license" title={preset.licenseNotice[isEn ? 'en' : 'zh']}>{preset.license}</span> : null}
          {preset.cloud?.freeQuota === true ? (
            <span className="ofs-model-cost is-free">{t('studio.preset.freeQuota')}</span>
          ) : Number.isFinite(cost) && cost > 0 ? (
            <span className="ofs-model-cost">
              {formatText(t(preset.mediaType === 'video' ? 'studio.preset.costPerVideo' : 'studio.preset.costPerImage'), { cost: cost.toFixed(cost < 0.01 ? 3 : 2) })}
            </span>
          ) : null}
          {cloudVendorId && preset.mediaType !== 'video' && preset.supportsOutpaint === true ? (
            <span className="ofs-model-capability">{t('studio.preset.outpaintCapableShort')}</span>
          ) : cloudVendorId && preset.cloud?.semanticEdit === true ? (
            <span className="ofs-model-capability">{t('studio.preset.semanticEditShort')}</span>
          ) : cloudVendorId && preset.mediaType !== 'video' && preset.supportsReference === true ? (
            <span className="ofs-model-capability">{t('studio.preset.refCapableShort')}</span>
          ) : cloudVendorId && preset.mediaType !== 'video' && !presetSupportsCanvasEdit(preset) ? (
            <span className="ofs-model-capability">
              {t(editBlocked ? 'studio.preset.editRequiredBadge' : 'studio.preset.textOnlyShort')}
            </span>
          ) : !cloudVendorId && !imageToolOnly && (preset.supportsImg2Img === true || preset.supportsInpaint === true) ? (
            <span className="ofs-model-capability">{t('studio.preset.editCapableShort')}</span>
          ) : !imageToolOnly && preset.supportsReference === true ? (
            <span className="ofs-model-capability">{t('studio.preset.refCapableShort')}</span>
          ) : null}
        </span>
        {modeChoices.length > 1 || variantChoices.length > 1 ? (
          <span className="ofs-model-controls">
            {modeChoices.length > 1 ? (
              <span className="ofs-model-modes" role="group" aria-label={t('studio.qualityMode')}>
                {modeChoices.map(({ mode }) => {
                  const isModeOn = activeMode === mode
                  const label = t(mode === 'quality' ? 'studio.qualityMode.quality' : 'studio.qualityMode.fast')
                  return (
                    <button
                      key={mode}
                      type="button"
                      className={`ofs-model-mode-chip${isModeOn ? ' is-on' : ''}`}
                      aria-pressed={isModeOn}
                      aria-label={`${nameOf(preset)} · ${label}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        const nextVariantId = pickVariantForMode(preset, mode, provider, targetVariant, localGpu)
                        onSelectVariantDraft(preset.id, nextVariantId)
                        onChoose(preset, nextVariantId)
                      }}
                    >
                      <span>{label}</span>
                    </button>
                  )
                })}
              </span>
            ) : null}
            {variantChoices.length > 1 ? (
              <span className="ofs-model-variants" role="group" aria-label={t('studio.precision')}>
                {variantChoices.map((item) => {
                  const vId = item.variantId
                  const vReady = !localContext || localGpuModelStateOf(preset.id, localGpu, vId).downloaded
                  const vDownloading = localDownload?.presetId === preset.id && localDownload?.variantId === vId && localDownload.phase !== 'error'
                  const vFocused = targetLocalVariant === vId
                  const chipText = precisionTextOf(item, isEn)
                  const choiceLabel = [nameOf(preset), chipText].filter(Boolean).join(' · ')
                  return (
                    <button
                      key={vId}
                      type="button"
                      className={`ofs-model-variant-chip${vFocused ? ' is-on' : ''}${vReady ? ' is-ready' : ''}`}
                      aria-pressed={vFocused}
                      aria-label={choiceLabel}
                      title={vReady && localContext ? `${choiceLabel} · ${t('studio.preset.fit.localReady')}` : choiceLabel}
                      onClick={(event) => {
                        event.stopPropagation()
                        onSelectVariantDraft(preset.id, vId)
                        onChoose(preset, vId)
                      }}
                    >
                      {vDownloading ? <i className="ofs-dot is-pending is-live" aria-hidden="true" /> : localContext && vReady ? <i className="ofs-dot is-ok" aria-hidden="true" /> : null}
                      <span>{chipText}</span>
                    </button>
                  )
                })}
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
      <span className="ofs-model-side">
        {optionEta ? <span className="ofs-model-option-eta">{optionEta}</span> : <span className="ofs-model-option-eta" />}
        {localContext && localAsset?.available && !modelState.downloaded ? (
          <button
            type="button"
            className={`ofs-model-download${localDownloading && !localDownloadFailed ? ' is-busy' : ''}`}
            disabled={Boolean(localDownload && localDownload.phase !== 'error' && !localDownloading) || localUnsupported || (localDownloading && ['cancelling', 'saving'].includes(localDownload?.phase))}
            onClick={(event) => {
              event.stopPropagation()
              if (localDownloadFailed) onRetryLocalDownload(preset, targetLocalVariant)
              else if (localDownloading) void onCancelLocalDownload()
              else void onStartLocalDownload(preset, targetLocalVariant)
            }}
          >
            <Icon name={localDownloading && !localDownloadFailed ? 'close' : 'download'} size={12} />
            {localDownloadFailed
              ? t('studio.preset.fit.localRetry')
              : localDownloading
                ? t('studio.preset.fit.localCancel')
                : t('studio.preset.fit.localDownloadAction')}
          </button>
        ) : null}
        <span className="ofs-model-check" aria-hidden="true">
          <Icon name="check" size={15} />
        </span>
      </span>
    </div>
  )
}
