/**
 * SaladCloud 开机前算力与费用确认弹窗：
 * 在按秒计费的 SaladCloud 容器组尚未就绪时拦截「立即生成」，实时拉取满足显存的卡型、
 * 4 档优先级单价、实时在线节点数与组织配额，并结合真机实测基准展示单条耗时、边际成本与抢占风险。
 */

import React from 'react'
import { createPortal } from 'react-dom'

import { SALAD } from '../../shared/contract.js'
import {
  SALAD_COUNTRY_PRESETS,
  estimateSaladCandidateForPreset,
} from '../../shared/salad-preflight.js'
import { previewSaladGpus } from '../api/providers.ts'
import { formatText } from '../logic/format.js'
import { useFocusTrap } from './hooks/useFocusTrap.js'
import { usePresence, useRetainedValue } from './hooks/usePresence.js'
import { useSlidingThumb } from './hooks/useSlidingThumb.js'
import { Icon } from './icons.jsx'

export const SALAD_SKIP_PREFLIGHT_KEY = 'aigc.salad.skipPreflight'

export function readSaladSkipPreflight() {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(SALAD_SKIP_PREFLIGHT_KEY) === '1'
  } catch {
    return false
  }
}

export function writeSaladSkipPreflight(skip) {
  if (typeof window === 'undefined') return
  try {
    if (skip) window.localStorage.setItem(SALAD_SKIP_PREFLIGHT_KEY, '1')
    else window.localStorage.removeItem(SALAD_SKIP_PREFLIGHT_KEY)
  } catch {}
}

function money(value, digits = 3) {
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

function tierRiskText(t, risk) {
  if (risk === 'none') return t('studio.saladPreflight.tierRiskNone')
  if (risk === 'medium') return t('studio.saladPreflight.tierRiskMedium')
  if (risk === 'high') return t('studio.saladPreflight.tierRiskHigh')
  return t('studio.saladPreflight.tierRiskLow')
}

export function SaladPreflightModal({
  t,
  open,
  request,
  saladConfig,
  onConfirm,
  onCancel,
}) {
  const active = Boolean(open && request)
  const presence = usePresence(active, 175)
  const retainedRequest = useRetainedValue(request, presence.mounted)

  const [tier, setTier] = React.useState(() => saladConfig?.tier || SALAD.defaultTier)
  const [regionPreset, setRegionPreset] = React.useState('fast_west')
  const [loading, setLoading] = React.useState(false)
  const [preview, setPreview] = React.useState(null)
  const [errorText, setErrorText] = React.useState('')
  const [selectedGpuId, setSelectedGpuId] = React.useState(null)
  const [hoveredGpuId, setHoveredGpuId] = React.useState(null)
  const [autoFallback, setAutoFallback] = React.useState(true)
  const [skipNextTime, setSkipNextTime] = React.useState(() => readSaladSkipPreflight())

  const reqSeqRef = React.useRef(0)
  const panelRef = React.useRef(null)
  const closeBtnRef = React.useRef(null)
  const returnFocusRef = React.useRef(null)
  const tierSegRef = React.useRef(null)
  const regionSegRef = React.useRef(null)
  const cardRefs = React.useRef(new Map())
  const titleId = React.useId()
  const subId = React.useId()

  useSlidingThumb(tierSegRef, tier)
  useSlidingThumb(regionSegRef, regionPreset)

  React.useEffect(() => {
    if (!active) return
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      returnFocusRef.current = document.activeElement
    }
    setTier(saladConfig?.tier || SALAD.defaultTier)
    setRegionPreset('fast_west')
    setSelectedGpuId(null)
    setHoveredGpuId(null)
    setSkipNextTime(readSaladSkipPreflight())
  }, [active, saladConfig?.tier])

  React.useEffect(() => {
    if (active) return
    const target = returnFocusRef.current
    if (target && typeof target.focus === 'function' && target.isConnected) {
      returnFocusRef.current = null
      requestAnimationFrame(() => target.focus())
    }
  }, [active])

  const activeCountryCodes = React.useMemo(() => {
    return SALAD_COUNTRY_PRESETS.find((item) => item.id === regionPreset)?.codes ?? SALAD.countryCodes
  }, [regionPreset])

  const runPreview = React.useCallback(
    async ({ overrideTier, overrideCountries } = {}) => {
      if (!active || !request?.body) return
      const nextTier = overrideTier ?? tier
      const nextCountries = overrideCountries ?? activeCountryCodes
      const seq = ++reqSeqRef.current
      setLoading(true)
      setErrorText('')
      try {
        const res = await previewSaladGpus({
          presetId: request.body.presetId || '',
          variantId: request.body.variantId || '',
          tier: nextTier,
          countryCodes: [...nextCountries],
          durationSec: request.body.duration,
          resolution: request.body.resolution,
          count: request.body.count,
        })
        if (seq !== reqSeqRef.current) return
        if (!res?.ok || !res.data?.preview) {
          setPreview(res?.data?.preview ?? null)
          setErrorText(
            res?.data?.preview?.error?.message ||
              res?.message ||
              t('studio.saladPreflight.fetchFailed'),
          )
          return
        }
        const doc = res.data.preview
        setPreview(doc)
        if (!doc.ok) {
          setErrorText(doc.error?.message || t('studio.saladPreflight.fetchFailed'))
          return
        }
        const firstId = doc.candidates?.[0]?.id ?? null
        setSelectedGpuId((prev) =>
          doc.candidates?.some((c) => c.id === prev) ? prev : firstId,
        )
      } catch (error) {
        if (seq !== reqSeqRef.current) return
        setErrorText(error?.message || t('studio.saladPreflight.fetchFailed'))
      } finally {
        if (seq === reqSeqRef.current) setLoading(false)
      }
    },
    [active, request, tier, activeCountryCodes, t],
  )

  React.useEffect(() => {
    if (!active) return
    void runPreview()
  }, [active, tier, regionPreset, runPreview])

  useFocusTrap(panelRef, active, {
    initialFocusRef: closeBtnRef,
    onEscape: onCancel,
  })

  const activeRequest = request || retainedRequest
  const rawCandidates = Array.isArray(preview?.candidates) ? preview.candidates : []
  const inStockCandidates = rawCandidates.filter(
    (item) => item.availableNodes === null || item.availableNodes === undefined || item.availableNodes > 0,
  )
  const candidates = inStockCandidates
  const isVideo = activeRequest?.preset?.mediaType === 'video' || activeRequest?.preset?.category === 'video'

  const entries = React.useMemo(() => {
    return candidates.map((item) => {
      const perf =
        item.perf ||
        estimateSaladCandidateForPreset(item, activeRequest?.preset || null, {
          tier,
          durationSec: activeRequest?.body?.duration,
          resolution: activeRequest?.body?.resolution,
          count: activeRequest?.body?.count,
        })
      return { item, perf }
    })
  }, [candidates, activeRequest, tier])

  const selectedEntry =
    entries.find((e) => e.item.id === selectedGpuId) ?? entries[0] ?? null
  const inspectedEntry =
    entries.find((e) => e.item.id === hoveredGpuId) ?? selectedEntry

  const quotaOk = preview?.quota?.ok !== false

  function handleConfirm() {
    if (!selectedEntry || !quotaOk) return
    writeSaladSkipPreflight(skipNextTime)
    const orderedIds = [
      selectedEntry.item.id,
      ...entries.filter((e) => e.item.id !== selectedEntry.item.id).map((e) => e.item.id),
    ]
    const orderedNames = [
      selectedEntry.item.gpuName,
      ...entries.filter((e) => e.item.id !== selectedEntry.item.id).map((e) => e.item.gpuName),
    ]
    onConfirm?.({
      gpuClassIds: autoFallback ? orderedIds.slice(0, 6) : [selectedEntry.item.id],
      gpuNames: autoFallback ? orderedNames.slice(0, 6) : [selectedEntry.item.gpuName],
      tier,
      countryCodes: [...activeCountryCodes],
      strict: !autoFallback,
    })
  }

  function handleCardKeyDown(event, index) {
    if (entries.length === 0) return
    let nextIndex = -1
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIndex = (index + 1) % entries.length
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + entries.length) % entries.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = entries.length - 1
    }
    if (nextIndex < 0) return
    event.preventDefault()
    const nextId = entries[nextIndex]?.item?.id
    if (nextId) {
      setSelectedGpuId(nextId)
      setHoveredGpuId(nextId)
      cardRefs.current.get(nextId)?.focus()
    }
  }

  if (!presence.mounted || !activeRequest) return null

  const presetLabel = activeRequest.preset?.name || activeRequest.body?.presetId || 'AIGC'
  const quotaText = preview?.quota
    ? `${preview.quota.replicasUsed} / ${preview.quota.replicasQuota || '∞'}`
    : '—'

  const modal = (
    <div
      className="ofs-settings ofs-vast-preflight"
      role="presentation"
      data-exiting={presence.exiting ? 'true' : undefined}
      onClick={onCancel}
    >
      <div
        ref={panelRef}
        className="ofs-vast-preflight-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={subId}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="ofs-vast-preflight-head">
          <div className="ofs-vast-preflight-head-copy">
            <h2 id={titleId} className="ofs-vast-preflight-title">
              {t('studio.saladPreflight.title')}
            </h2>
            <p id={subId} className="ofs-vast-preflight-sub">
              <span>{presetLabel}</span>
              <span> · {t('studio.saladPreflight.quotaLabel')} {quotaText}</span>
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="ofs-icon-btn"
            aria-label={t('studio.vastPreflight.cancel')}
            onClick={onCancel}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="ofs-vast-preflight-controls">
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: 'var(--ofs-ink-2)' }}>{t('studio.saladPreflight.tier')}</span>
            <div
              ref={tierSegRef}
              className="ofs-seg ofs-vast-preflight-prefs"
              role="group"
              aria-label={t('studio.saladPreflight.tier')}
            >
              <span className="ofs-seg-thumb" aria-hidden="true" />
              {SALAD.tierIds.map((tierId) => {
                const isOn = tier === tierId
                const count = preview?.tiers?.[tierId]?.availableNodes
                return (
                  <button
                    key={tierId}
                    type="button"
                    data-thumb-key={tierId}
                    data-thumb-active={isOn ? 'true' : undefined}
                    aria-pressed={isOn}
                    className={isOn ? 'is-on' : undefined}
                    onClick={() => setTier(tierId)}
                  >
                    <span>{tierId.toUpperCase()}</span>
                    {count !== null && count !== undefined ? (
                      <span style={{ marginLeft: 5, opacity: 0.65, fontVariantNumeric: 'tabular-nums' }}>{count}</span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          </div>

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div
              ref={regionSegRef}
              className="ofs-seg ofs-vast-preflight-prefs"
              role="group"
              aria-label={t('studio.saladPreflight.region')}
            >
              <span className="ofs-seg-thumb" aria-hidden="true" />
              {[
                { id: 'fast_west', label: t('studio.saladPreflight.regionFastWest') },
                { id: 'apac', label: t('studio.saladPreflight.regionApac') },
                { id: 'global', label: t('studio.saladPreflight.regionGlobal') },
              ].map((item) => {
                const isOn = regionPreset === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-thumb-key={item.id}
                    data-thumb-active={isOn ? 'true' : undefined}
                    aria-pressed={isOn}
                    className={isOn ? 'is-on' : undefined}
                    onClick={() => setRegionPreset(item.id)}
                  >
                    {item.label}
                  </button>
                )
              })}
            </div>
            <button
              type="button"
              className={`ofs-chip ofs-vast-preflight-refresh${loading ? ' is-loading' : ''}`}
              disabled={loading}
              onClick={() => void runPreview()}
            >
              <Icon name="refresh" size={13} />
              <span>{loading ? t('studio.vastPreflight.refreshing') : t('studio.vastPreflight.refresh')}</span>
            </button>
          </div>
        </div>

        <div className="ofs-vast-preflight-body">
          {loading && entries.length === 0 ? (
            <div className="ofs-vast-scan ofs-vast-preflight-scan" role="status">
              <span className="ofs-vast-scan-bar" aria-hidden="true" />
              <p>{t('studio.saladPreflight.scanning')}</p>
            </div>
          ) : errorText ? (
            <div className="ofs-vast-preflight-empty is-error" role="alert">
              <span className="ofs-vast-preflight-empty-icon" aria-hidden="true">
                <Icon name="alert" size={22} />
              </span>
              <p>{errorText}</p>
              <button type="button" className="ofs-btn is-quiet" onClick={() => void runPreview()}>
                {t('studio.vastPreflight.refresh')}
              </button>
            </div>
          ) : entries.length === 0 ? (
            <div className="ofs-vast-preflight-empty" role="status">
              <span className="ofs-vast-preflight-empty-icon" aria-hidden="true">
                <Icon name="cpu" size={22} />
              </span>
              <p>{preview?.hint?.message || t('studio.saladPreflight.empty')}</p>
              {preview?.hint?.reason === 'empty_supply' ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center' }}>
                  {preview.hint.canRelaxCountries ? (
                    <button
                      type="button"
                      className="ofs-btn is-primary"
                      onClick={() => setRegionPreset('global')}
                    >
                      {t('studio.saladPreflight.relaxGlobal')}
                    </button>
                  ) : null}
                  {preview.hint.suggestedTier ? (
                    <button
                      type="button"
                      className="ofs-btn is-quiet"
                      onClick={() => setTier(preview.hint.suggestedTier)}
                    >
                      {formatText(t('studio.saladPreflight.upgradeTier'), {
                        tier: preview.hint.suggestedTier.toUpperCase(),
                      })}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <div className="ofs-vast-preflight-meta">
                <span>
                  {formatText(t('studio.saladPreflight.matchedSummary'), {
                    vram: preview?.requiredVramGb ?? 16,
                    count: entries.length,
                  })}
                </span>
              </div>

              <div className={`ofs-vast-preflight-split${loading ? ' is-refreshing' : ''}`}>
                <ul
                  className="ofs-vast-candidates ofs-vast-preflight-list"
                  role="radiogroup"
                  aria-label={t('studio.saladPreflight.title')}
                >
                  {entries.map(({ item, perf }, index) => {
                    const isSelected = selectedEntry?.item?.id === item.id
                    const isInspected = inspectedEntry?.item?.id === item.id
                    const sourceLabel = perf.source === 'measured'
                      ? t('studio.vastPreflight.badgeMeasured')
                      : t('studio.vastPreflight.badgeEstimated')
                    const refTip = perf.refSteadySec
                      ? formatText(t('studio.vastPreflight.refTip'), {
                          gpu: perf.refGpuLabel,
                          sec: durationText(perf.refSteadySec),
                        })
                      : undefined
                    const nodesCount = item.availableNodes

                    return (
                      <li
                        key={item.id}
                        ref={(node) => {
                          if (node) cardRefs.current.set(item.id, node)
                          else cardRefs.current.delete(item.id)
                        }}
                        className={`ofs-vast-candidate ofs-vast-preflight-card${index === 0 ? ' is-top' : ''}${isSelected ? ' is-selected' : ''}${isInspected && !isSelected ? ' is-inspected' : ''}`}
                        role="radio"
                        aria-checked={isSelected}
                        tabIndex={isSelected ? 0 : -1}
                        onClick={() => setSelectedGpuId(item.id)}
                        onMouseEnter={() => setHoveredGpuId(item.id)}
                        onFocus={() => setHoveredGpuId(item.id)}
                        onKeyDown={(event) => handleCardKeyDown(event, index)}
                      >
                        <div className="ofs-vast-preflight-card-top">
                          <div className="ofs-vast-preflight-card-id">
                            <span className="ofs-vast-preflight-radio" aria-hidden="true" />
                            <span className="ofs-vast-candidate-gpu">
                              {item.gpuName}
                            </span>
                            {index === 0 ? (
                              <span className="ofs-vast-pick">{t('studio.settings.vast.pick')}</span>
                            ) : null}
                          </div>

                          <div className="ofs-vast-preflight-card-aside">
                            <span className="ofs-vast-preflight-geo">
                              {nodesCount !== null && nodesCount !== undefined
                                ? formatText(t('studio.saladPreflight.nodesCount'), { count: nodesCount })
                                : '—'}
                            </span>
                            <span className="ofs-vast-preflight-price">
                              <b>{money(item.hourlyPriceUsd)}</b>
                              <span>/h</span>
                            </span>
                          </div>
                        </div>

                        <div className="ofs-vast-preflight-metrics">
                          <div className="ofs-vast-preflight-metric" title={refTip}>
                            <span className="ofs-vast-preflight-metric-label">
                              <span>
                                {isVideo ? t('studio.vastPreflight.perVideoTime') : t('studio.vastPreflight.perImageTime')}
                              </span>
                              {perf.perItemSec ? (
                                <em className={`ofs-vast-preflight-src is-${perf.source}`}>{sourceLabel}</em>
                              ) : null}
                            </span>
                            <b className="ofs-vast-preflight-metric-val">{durationText(perf.perItemSec)}</b>
                          </div>

                          <div className="ofs-vast-preflight-metric">
                            <span className="ofs-vast-preflight-metric-label">
                              {t('studio.saladPreflight.onlineNodes')}
                            </span>
                            <b className="ofs-vast-preflight-metric-val">
                              {nodesCount !== null && nodesCount !== undefined ? `${nodesCount}` : '—'}
                            </b>
                          </div>

                          <div className="ofs-vast-preflight-metric">
                            <span className="ofs-vast-preflight-metric-label">
                              {isVideo ? t('studio.vastPreflight.perVideoCost') : t('studio.vastPreflight.perImageCost')}
                            </span>
                            <b className="ofs-vast-preflight-metric-val">{money(perf.perItemCostUsd, 4)}</b>
                          </div>

                          <div className="ofs-vast-preflight-metric">
                            <span className="ofs-vast-preflight-metric-label">
                              {formatText(
                                isVideo ? t('studio.vastPreflight.batchVideoCost') : t('studio.vastPreflight.batchImageCost'),
                                { count: perf.sampleBatchCount },
                              )}
                            </span>
                            <b className="ofs-vast-preflight-metric-val">
                              {money(perf.sampleBatchCostUsd ?? perf.firstItemTotalCostUsd, 4)}
                            </b>
                          </div>
                        </div>

                        {item.highDemand || perf.preemptionWarning || perf.vramTight ? (
                          <div className="ofs-vast-candidate-tags ofs-vast-preflight-tags">
                            {item.highDemand ? (
                              <span className="ofs-settings-block-badge is-warn">
                                {t('studio.saladPreflight.highDemand')}
                              </span>
                            ) : null}
                            {perf.vramTight ? (
                              <span className="ofs-settings-block-badge is-warn">
                                {t('studio.vastPreflight.vramTight')}
                              </span>
                            ) : null}
                            {perf.preemptionWarning ? (
                              <span className="ofs-settings-block-badge is-warn">
                                {formatText(t('studio.saladPreflight.batchPreemptionWarn'), {
                                  tier: tier.toUpperCase(),
                                })}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>

                {inspectedEntry ? (
                  <aside className="ofs-vast-preflight-inspector" aria-label={t('studio.saladPreflight.inspectorTitle')}>
                    <div className="ofs-vast-preflight-inspector-gpu">
                      <div>
                        <b>{inspectedEntry.item.gpuName}</b>
                      </div>
                    </div>
                    <dl className="ofs-vast-preflight-specs">
                      <div>
                        <dt>{t('studio.saladPreflight.tier')}</dt>
                        <dd>{tierRiskText(t, inspectedEntry.perf.preemptionRisk)}</dd>
                      </div>
                      <div>
                        <dt>{t('studio.saladPreflight.billingRule')}</dt>
                        <dd>{t('studio.saladPreflight.billingRuleVal')}</dd>
                      </div>
                      <div>
                        <dt>{t('studio.saladPreflight.containerSpecs')}</dt>
                        <dd>
                          {preview?.resources
                            ? `${preview.resources.cpu} vCPU · ${Math.round(preview.resources.memoryMb / 1024)}G RAM · ${preview.resources.storageGb}G`
                            : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt>{t('studio.saladPreflight.quotaLabel')}</dt>
                        <dd className={quotaOk ? undefined : 'is-warn'}>{quotaText}</dd>
                      </div>
                    </dl>
                  </aside>
                ) : null}
              </div>
            </>
          )}
        </div>

        <footer className="ofs-vast-preflight-foot">
          <div className="ofs-vast-preflight-options">
            <label className="ofs-vast-preflight-check">
              <input
                type="checkbox"
                checked={autoFallback}
                onChange={(event) => setAutoFallback(event.target.checked)}
              />
              <span>{t('studio.saladPreflight.autoFallback')}</span>
            </label>
            <label className="ofs-vast-preflight-check">
              <input
                type="checkbox"
                checked={skipNextTime}
                onChange={(event) => setSkipNextTime(event.target.checked)}
              />
              <span>{t('studio.saladPreflight.skipNextTime')}</span>
            </label>
          </div>
          <div className="ofs-vast-preflight-actions">
            <button type="button" className="ofs-btn is-ghost" onClick={onCancel}>
              {t('studio.vastPreflight.cancel')}
            </button>
            <button
              type="button"
              className="ofs-btn is-primary ofs-vast-preflight-confirm"
              disabled={loading || !selectedEntry || !quotaOk}
              onClick={handleConfirm}
            >
              {selectedEntry
                ? formatText(t('studio.saladPreflight.confirmWithGpu'), {
                    gpu: selectedEntry.item.gpuName || 'GPU',
                    price: money(selectedEntry.item.hourlyPriceUsd),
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
