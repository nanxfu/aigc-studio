/**
 * Vast.ai 开机前算力与费用确认弹窗：
 * 在按时计费的 Vast.ai 实例尚未就绪时拦截「立即生成」，实时拉取候选 GPU 列表，
 * 结合真机实测基准展示单条耗时、边际成本与含冷启总花销，由用户决定选卡与预算后再开机。
 */

import React from 'react'
import { createPortal } from 'react-dom'

import { VAST } from '../../shared/contract.js'
import { estimateCandidateForPreset } from '../../shared/vast-preflight.js'
import { previewVastHosts } from '../api/providers.ts'
import { formatText } from '../logic/format.js'
import { Icon } from './icons.jsx'

export const VAST_SKIP_PREFLIGHT_KEY = 'aigc.vast.skipPreflight'

export function readVastSkipPreflight() {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(VAST_SKIP_PREFLIGHT_KEY) === '1'
  } catch {
    return false
  }
}

export function writeVastSkipPreflight(skip) {
  if (typeof window === 'undefined') return
  try {
    if (skip) window.localStorage.setItem(VAST_SKIP_PREFLIGHT_KEY, '1')
    else window.localStorage.removeItem(VAST_SKIP_PREFLIGHT_KEY)
  } catch {}
}

function money(value, digits = 2) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  if (n > 0 && n < 0.01) return `$${n.toFixed(4)}`
  return `$${n.toFixed(digits)}`
}

function durationText(seconds) {
  const s = Number(seconds)
  if (!Number.isFinite(s) || s <= 0) return '—'
  if (s < 60) return `${Math.round(s)}s`
  const min = Math.floor(s / 60)
  const rem = Math.round(s % 60)
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

function clampBudget(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return VAST.defaultMaxHourlyBudget
  return Math.min(VAST.maxHourlyBudget, Math.max(VAST.minHourlyBudget, Number(n.toFixed(2))))
}

export function VastPreflightModal({
  t,
  open,
  request,
  vastConfig,
  onConfirm,
  onCancel,
}) {
  const [preference, setPreference] = React.useState(
    () => vastConfig?.preference || VAST.defaultPreference,
  )
  const [maxHourlyBudget, setMaxHourlyBudget] = React.useState(
    () => clampBudget(vastConfig?.maxHourlyBudget),
  )
  const [loading, setLoading] = React.useState(false)
  const [preview, setPreview] = React.useState(null)
  const [errorText, setErrorText] = React.useState('')
  const [selectedOfferId, setSelectedOfferId] = React.useState(null)
  const [autoFallback, setAutoFallback] = React.useState(true)
  const [skipNextTime, setSkipNextTime] = React.useState(() => readVastSkipPreflight())
  const reqSeqRef = React.useRef(0)

  const preset = request?.preset ?? null
  const body = request?.body ?? {}
  const presetId = preset?.id || body?.presetId || ''
  const variantId = body?.variantId || ''
  const quantTier = body?.quantTier || ''
  const isVideo = preset?.mediaType === 'video' || preset?.category === 'video'
  const durationSec = Number(body?.duration) || Number(preset?.video?.duration?.default) || 5
  const resolution = typeof body?.resolution === 'string'
    ? body.resolution
    : (preset?.video?.defaultResolution || '')
  const count = Number(body?.count) || 1

  React.useEffect(() => {
    if (!open) return
    setPreference(vastConfig?.preference || VAST.defaultPreference)
    setMaxHourlyBudget(clampBudget(vastConfig?.maxHourlyBudget))
    setAutoFallback(true)
    setSkipNextTime(readVastSkipPreflight())
  }, [open, vastConfig?.preference, vastConfig?.maxHourlyBudget])

  const fetchCandidates = React.useCallback(async (nextPref, nextBudget) => {
    if (!open || !presetId) return
    const seq = (reqSeqRef.current += 1)
    setLoading(true)
    setErrorText('')
    try {
      const result = await previewVastHosts({
        presetId,
        variantId,
        quantTier,
        preference: nextPref,
        maxHourlyBudget: nextBudget,
        sessionMode: vastConfig?.sessionMode || VAST.defaultSessionMode,
        topK: 5,
      })
      if (seq !== reqSeqRef.current) return
      const data = result?.data?.preview ?? null
      if (!result?.ok || !data) {
        setPreview(null)
        setSelectedOfferId(null)
        setErrorText(result?.message || t('studio.vastPreflight.fetchFailed'))
        return
      }
      setPreview(data)
      const list = Array.isArray(data.candidates) ? data.candidates : []
      if (list.length > 0) {
        setSelectedOfferId((prev) => (
          list.some((item) => Number(item.offerId) === Number(prev))
            ? prev
            : Number(list[0].offerId)
        ))
      } else {
        setSelectedOfferId(null)
      }
    } catch (error) {
      if (seq !== reqSeqRef.current) return
      setPreview(null)
      setSelectedOfferId(null)
      setErrorText(error?.message || t('studio.vastPreflight.fetchFailed'))
    } finally {
      if (seq === reqSeqRef.current) setLoading(false)
    }
  }, [open, presetId, variantId, quantTier, vastConfig?.sessionMode, t])

  React.useEffect(() => {
    if (!open) return
    void fetchCandidates(preference, maxHourlyBudget)
  }, [open, preference, maxHourlyBudget, fetchCandidates])

  React.useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined
    function handleKeyDown(event) {
      if (event.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, onCancel])

  if (!open || !request) return null

  const candidates = Array.isArray(preview?.candidates) ? preview.candidates : []
  const enriched = candidates.map((item) => ({
    item,
    perf: estimateCandidateForPreset(item, preset, { durationSec, resolution, count }),
  }))
  const selectedEntry = enriched.find(({ item }) => Number(item.offerId) === Number(selectedOfferId))
    ?? enriched[0]
    ?? null
  const hint = preview?.hint ?? null
  const previewError = preview?.error?.message || errorText

  const specSummary = [
    preset?.label || presetId,
    isVideo && resolution ? resolution : null,
    isVideo ? `${durationSec}s` : (body?.width && body?.height ? `${body.width}×${body.height}` : null),
    !isVideo && count > 1 ? `×${count}` : null,
  ].filter(Boolean).join(' · ')

  function handleConfirm() {
    if (!selectedEntry) return
    writeVastSkipPreflight(skipNextTime)
    const pickedId = Number(selectedEntry.item.offerId)
    const orderedCandidates = [
      selectedEntry.item,
      ...candidates.filter((c) => Number(c.offerId) !== pickedId),
    ]
    const offerIds = autoFallback
      ? orderedCandidates.map((c) => Number(c.offerId))
      : [pickedId]
    const compactCandidates = (autoFallback ? orderedCandidates : [selectedEntry.item]).map((c) => ({
      offerId: Number(c.offerId),
      askId: Number(c.offerId),
      hostId: c.hostId != null ? String(c.hostId) : '',
      machineId: c.machineId != null ? String(c.machineId) : '',
      gpuName: c.gpuName || '',
      vramGb: Number(c.vramGb) || 0,
      dphTotal: Number(c.estimate?.dphTotal) || 0,
      geolocation: c.geolocation || '',
    }))
    onConfirm({
      offerIds,
      strict: !autoFallback,
      candidates: compactCandidates,
    })
  }

  function handleRelaxBudget() {
    const suggested = Number(hint?.suggestedMaxHourlyBudget)
    if (!Number.isFinite(suggested) || suggested <= 0) return
    setMaxHourlyBudget(clampBudget(suggested))
  }

  const modal = (
    <div className="ofs-settings ofs-vast-preflight" role="presentation" onClick={onCancel}>
      <div
        className="ofs-vast-preflight-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('studio.vastPreflight.title')}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="ofs-vast-preflight-head">
          <div className="ofs-vast-preflight-head-copy">
            <h2 className="ofs-vast-preflight-title">{t('studio.vastPreflight.title')}</h2>
            <p className="ofs-vast-preflight-sub">
              {specSummary}
              {preview?.workload?.diskGb ? ` · ${preview.workload.diskGb}GB Disk` : ''}
            </p>
          </div>
          <button
            type="button"
            className="ofs-icon-btn"
            aria-label={t('studio.guidance.close')}
            onClick={onCancel}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="ofs-vast-preflight-controls">
          <div className="ofs-vast-preflight-prefs" role="group" aria-label={t('studio.vastPreflight.preference')}>
            {VAST.preferenceIds.map((prefId) => (
              <button
                key={prefId}
                type="button"
                className={`ofs-chip${preference === prefId ? ' is-on' : ''}`}
                onClick={() => setPreference(prefId)}
                disabled={loading}
              >
                {t(`studio.settings.vast.preference.${prefId}`)}
              </button>
            ))}
          </div>

          <div className="ofs-vast-preflight-budget">
            <label htmlFor="vast-preflight-budget">
              {t('studio.vastPreflight.budgetCap')}
              <b>{money(maxHourlyBudget)}/h</b>
            </label>
            <input
              id="vast-preflight-budget"
              type="range"
              min={VAST.minHourlyBudget}
              max={VAST.maxHourlyBudget}
              step={0.05}
              value={maxHourlyBudget}
              onChange={(event) => setMaxHourlyBudget(clampBudget(event.target.value))}
            />
            <button
              type="button"
              className="ofs-chip"
              onClick={() => void fetchCandidates(preference, maxHourlyBudget)}
              disabled={loading}
            >
              {loading ? t('studio.vastPreflight.refreshing') : t('studio.vastPreflight.refresh')}
            </button>
          </div>
        </div>

        <div className="ofs-vast-preflight-body">
          {loading ? (
            <div className="ofs-vast-scan" role="status">
              <span className="ofs-vast-scan-bar" aria-hidden="true" />
              <span>{t('studio.vastPreflight.scanning')}</span>
            </div>
          ) : null}

          {!loading && previewError ? (
            <div className="ofs-vast-preflight-empty is-error" role="alert">
              <p>{previewError}</p>
            </div>
          ) : null}

          {!loading && !previewError && enriched.length === 0 ? (
            <div className="ofs-vast-preflight-empty" role="status">
              <p>{hint?.message || t('studio.vastPreflight.empty')}</p>
              {hint?.suggestedMaxHourlyBudget ? (
                <button type="button" className="ofs-btn is-primary" onClick={handleRelaxBudget}>
                  {formatText(t('studio.vastPreflight.relaxBudget'), {
                    budget: money(hint.suggestedMaxHourlyBudget),
                  })}
                </button>
              ) : null}
            </div>
          ) : null}

          {!loading && enriched.length > 0 ? (
            <>
              <div className="ofs-vast-preflight-meta">
                <span>
                  {formatText(t('studio.vastPreflight.matchedSummary'), {
                    count: preview?.matchedCount ?? enriched.length,
                    showing: enriched.length,
                  })}
                </span>
                {preview?.relaxedReason ? (
                  <span className="ofs-vast-preflight-relaxed">{preview.relaxedReason}</span>
                ) : null}
              </div>

              <ul className="ofs-vast-candidates ofs-vast-preflight-list" role="radiogroup">
                {enriched.map(({ item, perf }, index) => {
                  const isSelected = Number(selectedEntry?.item?.offerId) === Number(item.offerId)
                  const reliabilityPct = Number.isFinite(Number(item.reliability))
                    ? `${(Number(item.reliability) * 100).toFixed(1)}%`
                    : '—'
                  const sourceLabel = perf.source === 'measured'
                    ? t('studio.vastPreflight.badgeMeasured')
                    : t('studio.vastPreflight.badgeEstimated')
                  const refTip = perf.refSteadySec
                    ? formatText(t('studio.vastPreflight.refTip'), {
                        gpu: perf.refGpuLabel,
                        sec: durationText(perf.refSteadySec),
                      })
                    : undefined

                  return (
                    <li
                      key={item.offerId ?? `${item.hostId ?? index}-${index}`}
                      className={`ofs-vast-candidate ofs-vast-preflight-card${index === 0 ? ' is-top' : ''}${isSelected ? ' is-selected' : ''}`}
                      role="radio"
                      aria-checked={isSelected}
                      tabIndex={0}
                      onClick={() => setSelectedOfferId(Number(item.offerId))}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          setSelectedOfferId(Number(item.offerId))
                        }
                      }}
                    >
                      <div className="ofs-vast-candidate-head">
                        <span className="ofs-vast-preflight-radio" aria-hidden="true" />
                        <span className="ofs-vast-candidate-gpu">
                          {item.gpuName}
                          <small>{item.vramGb}G</small>
                        </span>
                        {index === 0 ? (
                          <span className="ofs-vast-pick">{t('studio.settings.vast.pick')}</span>
                        ) : null}
                        {item.valueRecommended ? (
                          <span className="ofs-vast-preflight-value">{item.valueBadge || t('studio.vastPreflight.highValue')}</span>
                        ) : null}
                        <span className="ofs-vast-preflight-geo">
                          {item.geolocation || 'Unknown'} · {reliabilityPct}
                        </span>
                        <span className="ofs-vast-preflight-price">
                          <b>{money(item.estimate?.dphTotal)}</b>/h
                        </span>
                      </div>

                      <div className="ofs-vast-candidate-metrics ofs-vast-preflight-metrics">
                        <span className="ofs-vast-metric" title={refTip}>
                          <span>
                            {isVideo ? t('studio.vastPreflight.perVideoTime') : t('studio.vastPreflight.perImageTime')}
                            {perf.perItemSec ? (
                              <em className={`ofs-vast-preflight-src is-${perf.source}`}>{sourceLabel}</em>
                            ) : null}
                          </span>
                          <b>{durationText(perf.perItemSec)}</b>
                        </span>
                        <span className="ofs-vast-metric">
                          <span>{t('studio.vastPreflight.coldStart')}</span>
                          <b>{durationText(perf.coldStartTotalSec)}</b>
                        </span>
                        <span className="ofs-vast-metric">
                          <span>{isVideo ? t('studio.vastPreflight.perVideoCost') : t('studio.vastPreflight.perImageCost')}</span>
                          <b>{money(perf.perItemCostUsd)}</b>
                        </span>
                        <span className="ofs-vast-metric">
                          <span>
                            {formatText(
                              isVideo ? t('studio.vastPreflight.batchVideoCost') : t('studio.vastPreflight.batchImageCost'),
                              { count: perf.sampleBatchCount },
                            )}
                          </span>
                          <b>{money(perf.sampleBatchCostUsd ?? perf.firstItemTotalCostUsd)}</b>
                        </span>
                      </div>

                      {(Array.isArray(item.tags) && item.tags.length > 0) || perf.vramTight ? (
                        <div className="ofs-vast-candidate-tags">
                          {(item.tags || []).map((tag) => (
                            <span key={tag} className="ofs-settings-block-badge">
                              {tag}
                            </span>
                          ))}
                          {perf.vramTight ? (
                            <span className="ofs-settings-block-badge is-warn">
                              {t('studio.vastPreflight.vramTight')}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </>
          ) : null}
        </div>

        <footer className="ofs-vast-preflight-foot">
          <div className="ofs-vast-preflight-options">
            <label className="ofs-vast-preflight-check">
              <input
                type="checkbox"
                checked={autoFallback}
                onChange={(event) => setAutoFallback(event.target.checked)}
              />
              <span>{t('studio.vastPreflight.autoFallback')}</span>
            </label>
            <label className="ofs-vast-preflight-check">
              <input
                type="checkbox"
                checked={skipNextTime}
                onChange={(event) => setSkipNextTime(event.target.checked)}
              />
              <span>{t('studio.vastPreflight.skipNextTime')}</span>
            </label>
          </div>
          <div className="ofs-vast-preflight-actions">
            <button type="button" className="ofs-btn" onClick={onCancel}>
              {t('studio.vastPreflight.cancel')}
            </button>
            <button
              type="button"
              className="ofs-btn is-primary"
              disabled={loading || !selectedEntry}
              onClick={handleConfirm}
            >
              {selectedEntry
                ? formatText(t('studio.vastPreflight.confirmWithGpu'), {
                    gpu: selectedEntry.item.gpuName || 'GPU',
                    price: money(selectedEntry.item.estimate?.dphTotal),
                  })
                : t('studio.vastPreflight.confirm')}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )

  const portalHost =
    typeof document !== 'undefined' ? document.querySelector('.ofs-root') || document.body : null
  return portalHost ? createPortal(modal, portalHost) : modal
}
