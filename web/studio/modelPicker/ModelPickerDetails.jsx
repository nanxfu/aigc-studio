/**
 * 模型选择卡底部提示条、参数详情与悬停样张预览（ModelPickerDetails）。
 */

import React from 'react'

import { evaluatePresetLocalFit } from '../../../shared/gpu-benchmark.js'
import { effectivePresetForVariant } from '../../../shared/variants.js'
import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'
import { ModelSamplePreview } from '../ModelSamplePreview.jsx'
import { SAMPLE_DIMS } from '../modelSamples.generated.js'
import {
  LABELS,
  autoSwitchTargetOf,
  isBlockedByActiveEdit,
  isPresetAllowedOnProvider,
  nameOf,
  neededProviderOf,
  presetSupportsCanvasEdit,
  providerText,
  specOf,
} from './modelPickerLogic.js'

export function ModelPickerDetails({
  t,
  isEn,
  list,
  provider,
  configuredProviderSet,
  session,
  localGpu,
  hardware,
  requiresImageEdit,
  localDownload,
  noticePreset,
  noticeTextOf,
  catalogRefreshing,
  detailPreset,
  detailVariantId,
  detailsOpen,
  onDetailsToggle,
  previewPreset,
  previewSamples,
  previewDimId,
  onSelectDim,
  previewViewMode,
  onViewModeChange,
  isCloudKeyMissing,
  modelStateOf,
  onRefreshCatalog,
  onChoose,
  onStartLocalDownload,
  onClearNotice,
  onCloseMenu,
  onSwitchProvider,
  onOpenSettings,
  onCancelHoverSwitch,
}) {
  const renderNotice = () => {
    if (!noticePreset) return null
    const target = list.find((item) => item.id === noticePreset.id) || noticePreset
    const catalogUnavailable = target.cloud?.availability?.status === 'unavailable'
    const editBlockedNotice = isBlockedByActiveEdit(target, requiresImageEdit)
    const editFallback = editBlockedNotice
      ? list.find((item) => (
          !item.cloud
          && item.inpaintOnly !== true
          && presetSupportsCanvasEdit(item)
          && item.family && target.family && item.family === target.family
          && (isPresetAllowedOnProvider(item, provider, localGpu)
            || Boolean(autoSwitchTargetOf(item, provider, configuredProviderSet, session, isCloudKeyMissing, localGpu)))
        )) || list.find((item) => (
          !item.cloud
          && item.inpaintOnly !== true
          && presetSupportsCanvasEdit(item)
          && (isPresetAllowedOnProvider(item, provider, localGpu)
            || Boolean(autoSwitchTargetOf(item, provider, configuredProviderSet, session, isCloudKeyMissing, localGpu)))
        )) || null
      : null
    const localFit = provider === 'local-gpu' && !target.cloud?.vendor && hardware?.evaluation
      ? evaluatePresetLocalFit(target, hardware.evaluation, localGpu)
      : null
    const modelState = modelStateOf(target)
    const canDownload = provider === 'local-gpu' && !target.cloud && modelState.downloadable && !modelState.downloaded && localFit?.verdict !== 'unsupported' && (!localDownload || localDownload.phase === 'error')
    const targetProvider = target.cloud?.vendor
      ? 'cloud-api'
      : (provider === 'local-gpu' && modelState.supported && localFit?.verdict !== 'unsupported'
          ? 'local-gpu'
          : neededProviderOf(target))
    const isDownloadBusyNotice = Boolean(
      provider === 'local-gpu'
      && localDownload
      && localDownload.phase !== 'error'
      && localDownload.presetId
      && localDownload.presetId !== target.id
      && !target.cloud?.vendor,
    )
    const canGuideSwitch = Boolean(!isDownloadBusyNotice && targetProvider && targetProvider !== provider && typeof onSwitchProvider === 'function')
    const btnLabel = editFallback
      ? t('studio.preset.switchToSelfHosted')
      : canGuideSwitch
        ? formatText(t('studio.preset.switchAndConfigure'), { provider: providerText(t, targetProvider) })
        : t('studio.preset.goSettings')

    return (
      <div className="ofs-model-notice" role="status">
        <span className="ofs-model-notice-text">{noticeTextOf(target)}</span>
        {catalogUnavailable ? (
          <button
            type="button"
            className="ofs-model-notice-btn"
            aria-disabled={catalogRefreshing || undefined}
            onClick={() => void onRefreshCatalog()}
          >
            {t('studio.preset.catalog.refresh')}
          </button>
        ) : editFallback ? (
          <button
            type="button"
            className="ofs-model-notice-btn"
            onClick={() => onChoose(editFallback)}
          >
            {btnLabel}
          </button>
        ) : canDownload ? (
          <button type="button" className="ofs-model-notice-btn" onClick={() => void onStartLocalDownload(target)}>
            {t('studio.preset.downloadAndSelect')}
          </button>
        ) : !isDownloadBusyNotice && (canGuideSwitch || (onOpenSettings && provider !== 'local-gpu')) ? (
          <button
            type="button"
            className="ofs-model-notice-btn"
            onClick={() => {
              onClearNotice()
              onCloseMenu()
              if (canGuideSwitch) void onSwitchProvider(targetProvider)
              if (onOpenSettings) onOpenSettings(target, { provider: targetProvider })
            }}
          >
            {btnLabel}
          </button>
        ) : null}
      </div>
    )
  }

  return (
    <>
      {renderNotice()}
      <details className="ofs-model-details" open={detailsOpen} onToggle={(event) => onDetailsToggle(event.currentTarget.open)}>
        <summary>
          <span>{t('studio.preset.details')}</span>
          <span className="ofs-model-detail-name">{nameOf(detailPreset)}</span>
          <Icon name="chevronDown" size={12} />
        </summary>
        <div className="ofs-model-detail-body">
          <span className="ofs-model-spec">{specOf(t, effectivePresetForVariant(detailPreset, detailVariantId, provider))}</span>
          {detailPreset.license ? <span className="ofs-model-spec">{detailPreset.license}</span> : null}
          <p className="ofs-model-foot">{t(LABELS.footer)}</p>
        </div>
      </details>
      <p className="ofs-model-foot">{t('studio.preset.appliesDefaults')}</p>
      {previewPreset && previewSamples ? (
        <ModelSamplePreview
          t={t}
          isEn={isEn}
          preset={previewPreset}
          samples={previewSamples}
          dims={SAMPLE_DIMS}
          selectedDimId={previewDimId}
          onSelectDim={onSelectDim}
          viewMode={previewViewMode}
          onViewModeChange={onViewModeChange}
          onMouseEnter={onCancelHoverSwitch}
        />
      ) : null}
    </>
  )
}
