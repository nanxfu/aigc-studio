/**
 * Vast.ai 开机前算力与费用确认弹窗：
 * 在按时计费的 Vast.ai 实例尚未就绪时拦截「立即生成」，实时拉取候选 GPU 列表，
 * 结合真机实测基准展示单条耗时、边际成本与含冷启总花销，由用户决定选卡与预算后再开机。
 */

import React from 'react'
import { createPortal } from 'react-dom'

import { VAST } from '../../shared/contract.js'
import { estimateCandidateForPreset } from '../../shared/vast-preflight.js'
import { formatText } from '../logic/format.js'
import { useRefreshVastQuote, useVastQuote } from '../query/useProviderQueries.ts'
import { useFocusTrap } from './hooks/useFocusTrap.js'
import { usePresence, useRetainedValue } from './hooks/usePresence.js'
import { useSlidingThumb } from './hooks/useSlidingThumb.js'
import { Icon } from './icons.jsx'

export const VAST_SKIP_PREFLIGHT_KEY = 'aigc.vast.skipPreflight'
export const VAST_LAST_PICK_KEY = 'aigc.vast.lastPick'
const BUDGET_KEY_DEBOUNCE_MS = 450
const QUOTE_STALE_SEC = 60

/** 需要橙色警示的主机标签 code：额外流量费与停机磁盘费是成本陷阱，其余只是属性。 */
const RISK_TAG_CODES = new Set(['high-traffic-fee', 'storage-trap'])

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

export function readVastLastPick() {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(VAST_LAST_PICK_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const machineId = parsed.machineId != null ? String(parsed.machineId).trim() : ''
    const gpuName = typeof parsed.gpuName === 'string' ? parsed.gpuName.trim() : ''
    if (!machineId && !gpuName) return null
    return {
      machineId,
      hostId: parsed.hostId != null ? String(parsed.hostId).trim() : '',
      gpuName,
      vramGb: Number(parsed.vramGb) || 0,
      dphTotal: Number(parsed.dphTotal) || 0,
      inetDownMbps: Number(parsed.inetDownMbps) || 0,
      geolocation: typeof parsed.geolocation === 'string' ? parsed.geolocation.trim() : '',
      presetId: typeof parsed.presetId === 'string' ? parsed.presetId.trim() : '',
      pickedAt: Number(parsed.pickedAt) || 0,
    }
  } catch {
    return null
  }
}

export function writeVastLastPick(item, presetId = '') {
  if (typeof window === 'undefined' || !item || typeof item !== 'object') return null
  const next = {
    machineId: item.machineId != null ? String(item.machineId).trim() : '',
    hostId: item.hostId != null ? String(item.hostId).trim() : '',
    gpuName: typeof item.gpuName === 'string' ? item.gpuName.trim() : '',
    vramGb: Number(item.vramGb) || 0,
    dphTotal: Number(item.estimate?.dphTotal ?? item.dphTotal) || 0,
    inetDownMbps: Number(item.estimate?.inetDownMbps ?? item.inetDownMbps) || 0,
    geolocation: typeof item.geolocation === 'string' ? item.geolocation.trim() : '',
    presetId: typeof presetId === 'string' ? presetId.trim() : '',
    pickedAt: Date.now(),
  }
  if (!next.machineId && !next.gpuName) return null
  try {
    window.localStorage.setItem(VAST_LAST_PICK_KEY, JSON.stringify(next))
  } catch {}
  return next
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

function downlinkToneOf(mbps) {
  const n = Number(mbps)
  if (!Number.isFinite(n) || n <= 0) return 'idle'
  if (n >= 1500) return 'ok'
  if (n < 300) return 'warn'
  return 'normal'
}

function formatMbps(mbps) {
  const n = Number(mbps)
  if (!Number.isFinite(n) || n <= 0) return '—'
  if (n >= 1000) return `${(n / 1000).toFixed(1)} Gbps`
  return `${Math.round(n)} Mbps`
}

export function VastPreflightModal({
  t,
  open,
  request,
  vastConfig,
  onConfirm,
  onCancel,
}) {
  const active = Boolean(open && request)
  const presence = usePresence(active, 175)
  const retainedRequest = useRetainedValue(request, presence.mounted)

  const [preference, setPreference] = React.useState(
    () => vastConfig?.preference || VAST.defaultPreference,
  )
  const [maxHourlyBudget, setMaxHourlyBudget] = React.useState(
    () => clampBudget(vastConfig?.maxHourlyBudget),
  )
  const [queryBudget, setQueryBudget] = React.useState(
    () => clampBudget(vastConfig?.maxHourlyBudget),
  )
  const [selectedOfferId, setSelectedOfferId] = React.useState(null)
  const [hoveredOfferId, setHoveredOfferId] = React.useState(null)
  const [autoFallback, setAutoFallback] = React.useState(true)
  const [skipNextTime, setSkipNextTime] = React.useState(() => readVastSkipPreflight())
  const [lastPick, setLastPick] = React.useState(() => readVastLastPick())
  // 首屏只给三张精选卡；完整机器表与硬件明细收在「查看全部」里。
  const [showAllMachines, setShowAllMachines] = React.useState(false)

  const budgetTimerRef = React.useRef(null)
  const isDraggingBudgetRef = React.useRef(false)
  const latestBudgetRef = React.useRef(clampBudget(vastConfig?.maxHourlyBudget))
  const panelRef = React.useRef(null)
  const closeBtnRef = React.useRef(null)
  const returnFocusRef = React.useRef(null)
  const prefSegRef = React.useRef(null)
  const cardRefs = React.useRef(new Map())
  const titleId = React.useId()
  const subId = React.useId()

  useSlidingThumb(prefSegRef, preference)

  React.useEffect(() => {
    if (!active) return
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      returnFocusRef.current = document.activeElement
    }
    const initBudget = clampBudget(vastConfig?.maxHourlyBudget)
    latestBudgetRef.current = initBudget
    isDraggingBudgetRef.current = false
    setPreference(vastConfig?.preference || VAST.defaultPreference)
    setMaxHourlyBudget(initBudget)
    setQueryBudget(initBudget)
    setHoveredOfferId(null)
    setAutoFallback(true)
    setSkipNextTime(readVastSkipPreflight())
    setLastPick(readVastLastPick())
    setShowAllMachines(false)
  }, [active, vastConfig?.preference, vastConfig?.maxHourlyBudget])

  React.useEffect(() => {
    return () => {
      if (budgetTimerRef.current) clearTimeout(budgetTimerRef.current)
    }
  }, [])

  useFocusTrap({
    active,
    panelRef,
    initialFocusRef: closeBtnRef,
    returnFocusRef,
    onClose: onCancel,
  })

  const preset = retainedRequest?.preset ?? null
  const body = retainedRequest?.body ?? {}
  const presetId = preset?.id || body?.presetId || ''
  const variantId = body?.variantId || ''
  const quantTier = body?.quantTier || ''
  const isVideo = preset?.mediaType === 'video' || preset?.category === 'video'
  const durationSec = Number(body?.duration) || Number(preset?.video?.duration?.default) || 5
  const resolution = typeof body?.resolution === 'string'
    ? body.resolution
    : (preset?.video?.defaultResolution || '')
  const count = Number(body?.count) || 1

  // 报价走 Query 缓存：参数相同直接复用，迟到的响应由 Query 丢弃，组件不再维护序号。
  const quoteParams = React.useMemo(
    () => ({
      presetId,
      variantId,
      quantTier,
      preference,
      maxHourlyBudget: queryBudget,
      sessionMode: vastConfig?.sessionMode || VAST.defaultSessionMode,
      preferredMachineId: lastPick?.machineId || undefined,
      topK: 5,
    }),
    [presetId, variantId, quantTier, preference, queryBudget, vastConfig?.sessionMode, lastPick?.machineId],
  )
  const quote = useVastQuote(quoteParams, { enabled: active })
  const refreshQuote = useRefreshVastQuote()
  const quoteData = quote.data ?? null
  const preview = quoteData?.preview ?? null
  const loading = quote.isFetching
  const errorText = quote.error?.message || ''
  const fetchedAt = quote.dataUpdatedAt || 0
  const [quoteAgeSec, setQuoteAgeSec] = React.useState(0)

  React.useEffect(() => {
    if (!active || !fetchedAt) {
      setQuoteAgeSec(0)
      return undefined
    }
    const update = () => setQuoteAgeSec(Math.max(0, Math.floor((Date.now() - fetchedAt) / 1000)))
    update()
    const id = setInterval(update, 5000)
    return () => clearInterval(id)
  }, [active, fetchedAt])

  const rawList = Array.isArray(preview?.candidates) ? preview.candidates : []
  const preferredCandidate =
    preview?.preferredMachine?.status === 'available' ? preview.preferredMachine.candidate : null
  const list =
    preferredCandidate && !rawList.some((item) => Number(item.offerId) === Number(preferredCandidate.offerId))
      ? [preferredCandidate, ...rawList]
      : rawList
  const preferredOfferId = Number(preferredCandidate?.offerId)
  const listKey = list.map((item) => String(item.offerId)).join(',')
  const listLength = list.length
  const listRef = React.useRef(list)
  listRef.current = list
  const preferredCandidateRef = React.useRef(preferredCandidate)
  preferredCandidateRef.current = preferredCandidate
  React.useEffect(() => {
    void active
    void listKey
    const currentList = listRef.current
    const currentPreferred = preferredCandidateRef.current
    if (listLength === 0) {
      setSelectedOfferId(null)
      return
    }
    setSelectedOfferId((prev) => {
      if (currentList.some((item) => Number(item.offerId) === Number(prev))) return prev
      if (currentPreferred && currentList.some((item) => Number(item.offerId) === preferredOfferId)) {
        return preferredOfferId
      }
      return Number(currentList[0].offerId)
    })
  }, [active, listKey, preferredOfferId, listLength])

  if (!presence.mounted || !retainedRequest) return null

  const rawCandidates = rawList
  const preferredMachine = preview?.preferredMachine ?? null
  const candidates = list
  const recommendedOfferId = preview?.recommended?.offerId ?? rawCandidates[0]?.offerId ?? null
  const enriched = candidates.map((item) => ({
    item,
    perf: estimateCandidateForPreset(item, preset, { durationSec, resolution, count }),
  }))
  // 精选三台：省钱 / 均衡 / 极速各一台，去掉重复后按顺序补齐；
  // 用户没有展开「全部机器」时列表只渲染这组，完整机器表留在 disclosure 里。
  const curatedEntries = (() => {
    const picked = []
    const seen = new Set()
    const take = (entry) => {
      if (!entry || seen.has(entry)) return
      seen.add(entry)
      picked.push(entry)
    }
    const cheapest = [...enriched].sort(
      (a, b) => (Number(a.perf.perItemCostUsd) || Infinity) - (Number(b.perf.perItemCostUsd) || Infinity),
    )[0]
    const fastest = [...enriched].sort(
      (a, b) => (Number(a.perf.perItemSec) || Infinity) - (Number(b.perf.perItemSec) || Infinity),
    )[0]
    const balanced = enriched.find((entry) => Number(entry.item.offerId) === Number(recommendedOfferId))
      ?? enriched[0]
    take(balanced)
    take(cheapest)
    take(fastest)
    for (const entry of enriched) {
      if (picked.length >= 3) break
      take(entry)
    }
    return picked.slice(0, 3)
  })()
  const overflowCount = Math.max(0, enriched.length - curatedEntries.length)
  const visibleEntries = showAllMachines || enriched.length <= 3 ? enriched : curatedEntries
  const selectedEntry = enriched.find(({ item }) => Number(item.offerId) === Number(selectedOfferId))
    ?? enriched[0]
    ?? null
  const hoveredEntry = hoveredOfferId != null
    ? enriched.find(({ item }) => Number(item.offerId) === Number(hoveredOfferId)) ?? null
    : null
  const inspectedEntry = hoveredEntry ?? selectedEntry
  const hint = preview?.hint ?? null
  const previewError = preview?.error?.message || errorText
  const hasCandidates = enriched.length > 0
  const isInitialLoading = loading && !hasCandidates
  const isRefreshing = loading && hasCandidates
  const isQuoteStale = !loading && hasCandidates && quoteAgeSec >= QUOTE_STALE_SEC

  const specSummary = [
    preset?.label || presetId,
    isVideo && resolution ? resolution : null,
    isVideo ? `${durationSec}s` : (body?.width && body?.height ? `${body.width}×${body.height}` : null),
    !isVideo && count > 1 ? `×${count}` : null,
    preview?.workload?.diskGb
      ? formatText(t('studio.vastPreflight.specDisk'), { size: preview.workload.diskGb })
      : null,
  ].filter(Boolean).join(' · ')

  const budgetPct = Math.max(
    0,
    Math.min(
      100,
      ((maxHourlyBudget - VAST.minHourlyBudget) / (VAST.maxHourlyBudget - VAST.minHourlyBudget)) * 100,
    ),
  )

  function handleBudgetPointerDown() {
    isDraggingBudgetRef.current = true
    if (budgetTimerRef.current) {
      clearTimeout(budgetTimerRef.current)
      budgetTimerRef.current = null
    }
  }

  function handleBudgetInput(rawValue) {
    const next = clampBudget(rawValue)
    latestBudgetRef.current = next
    setMaxHourlyBudget(next)
    if (budgetTimerRef.current) clearTimeout(budgetTimerRef.current)
    // 鼠标/触控拖拽期间只更新滑块视觉，松手时再发请求，避免拖拽中途触发刷新造成手感跳动。
    if (isDraggingBudgetRef.current) return
    budgetTimerRef.current = setTimeout(() => {
      budgetTimerRef.current = null
      setQueryBudget(latestBudgetRef.current)
    }, BUDGET_KEY_DEBOUNCE_MS)
  }

  function handleBudgetCommit() {
    isDraggingBudgetRef.current = false
    if (budgetTimerRef.current) {
      clearTimeout(budgetTimerRef.current)
      budgetTimerRef.current = null
    }
    const next = latestBudgetRef.current
    setQueryBudget((prev) => (prev === next ? prev : next))
  }

  function handleRefresh() {
    isDraggingBudgetRef.current = false
    if (budgetTimerRef.current) {
      clearTimeout(budgetTimerRef.current)
      budgetTimerRef.current = null
    }
    setQueryBudget(latestBudgetRef.current)
    void refreshQuote.mutateAsync({
      ...quoteParams,
      maxHourlyBudget: latestBudgetRef.current,
    })
  }

  function handleConfirm() {
    if (!selectedEntry) return
    writeVastSkipPreflight(skipNextTime)
    const savedPick = writeVastLastPick(selectedEntry.item, presetId)
    if (savedPick) setLastPick(savedPick)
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
    const next = clampBudget(suggested)
    if (budgetTimerRef.current) {
      clearTimeout(budgetTimerRef.current)
      budgetTimerRef.current = null
    }
    setMaxHourlyBudget(next)
    setQueryBudget(next)
  }

  function handleCardKeyDown(event, index) {
    const total = enriched.length
    if (total === 0) return
    let nextIndex = -1
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIndex = (index + 1) % total
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + total) % total
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = total - 1
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      setSelectedOfferId(Number(enriched[index].item.offerId))
      return
    }
    if (nextIndex >= 0) {
      event.preventDefault()
      const nextOfferId = Number(enriched[nextIndex].item.offerId)
      setSelectedOfferId(nextOfferId)
      const nextEl = cardRefs.current.get(nextOfferId)
      if (nextEl && typeof nextEl.focus === 'function') nextEl.focus()
    }
  }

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
        aria-describedby={specSummary ? subId : undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="ofs-vast-preflight-head">
          <div className="ofs-vast-preflight-head-copy">
            <h2 id={titleId} className="ofs-vast-preflight-title">
              {t('studio.vastPreflight.title')}
            </h2>
            {specSummary ? (
              <p id={subId} className="ofs-vast-preflight-sub">
                {specSummary}
              </p>
            ) : null}
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="ofs-icon-btn"
            aria-label={t('studio.guidance.close')}
            onClick={onCancel}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="ofs-vast-preflight-controls">
          <div
            ref={prefSegRef}
            className="ofs-seg ofs-vast-preflight-prefs"
            role="group"
            aria-label={t('studio.vastPreflight.preference')}
          >
            <span className="ofs-seg-thumb" aria-hidden="true" />
            {VAST.preferenceIds.map((prefId) => {
              const isOn = preference === prefId
              return (
                <button
                  key={prefId}
                  type="button"
                  className={isOn ? 'is-on' : undefined}
                  data-thumb-key={prefId}
                  data-thumb-active={isOn ? 'true' : undefined}
                  aria-pressed={isOn}
                  onClick={() => setPreference(prefId)}
                >
                  {t(`studio.settings.vast.preference.${prefId}`)}
                </button>
              )
            })}
          </div>

          <div className="ofs-vast-preflight-budget">
            <label htmlFor="vast-preflight-budget">
              <span>{t('studio.vastPreflight.budgetCap')}</span>
              <b className="ofs-vast-preflight-budget-val">{money(maxHourlyBudget)}/h</b>
            </label>
            <input
              id="vast-preflight-budget"
              className="ofs-vast-preflight-range"
              type="range"
              min={VAST.minHourlyBudget}
              max={VAST.maxHourlyBudget}
              step={0.05}
              value={maxHourlyBudget}
              style={{ '--ofs-range-pct': `${budgetPct}%` }}
              onPointerDown={handleBudgetPointerDown}
              onChange={(event) => handleBudgetInput(event.target.value)}
              onPointerUp={handleBudgetCommit}
              onPointerCancel={handleBudgetCommit}
              onBlur={handleBudgetCommit}
            />
            <button
              type="button"
              className={`ofs-chip ofs-vast-preflight-refresh${loading ? ' is-loading' : ''}${isQuoteStale ? ' is-stale' : ''}`}
              onClick={handleRefresh}
              disabled={loading}
              title={isQuoteStale ? t('studio.vastPreflight.quoteStale') : undefined}
            >
              <Icon name="refresh" size={13} />
              <span>{loading ? t('studio.vastPreflight.refreshing') : t('studio.vastPreflight.refresh')}</span>
            </button>
          </div>
          {isRefreshing ? (
            <div className="ofs-vast-preflight-refreshbar" role="status" aria-label={t('studio.vastPreflight.refreshing')}>
              <span className="ofs-vast-scan-bar" aria-hidden="true" />
            </div>
          ) : null}
        </div>

        <div className="ofs-vast-preflight-body">
          {lastPick ? (() => {
            const lastSummary = [
              lastPick.gpuName
                ? `${lastPick.gpuName}${lastPick.vramGb ? ` ${lastPick.vramGb}G` : ''}`
                : null,
              lastPick.dphTotal > 0 ? `${money(lastPick.dphTotal)}/h` : null,
              lastPick.inetDownMbps > 0 ? `↓ ${formatMbps(lastPick.inetDownMbps)}` : null,
              lastPick.geolocation || null,
              lastPick.hostId ? `#${lastPick.hostId}` : null,
            ]
              .filter(Boolean)
              .join(' · ')
            const prefStatus = loading
              ? 'checking'
              : (preferredMachine?.status || (lastPick.machineId ? 'unavailable' : 'reference'))
            const prefOfferId = preferredCandidate ? Number(preferredCandidate.offerId) : null
            const isPrefSelected =
              prefOfferId != null && Number(selectedEntry?.item?.offerId) === prefOfferId
            return (
              <div className={`ofs-vast-preflight-last is-${prefStatus}`}>
                <div className="ofs-vast-preflight-last-main">
                  <span className="ofs-vast-preflight-last-label">
                    {t('studio.vastPreflight.lastPickLabel')}
                  </span>
                  <span className="ofs-vast-preflight-last-summary" title={lastSummary}>
                    {lastSummary}
                  </span>
                </div>
                <div className="ofs-vast-preflight-last-aside">
                  {prefStatus === 'checking' ? (
                    <span className="ofs-vast-preflight-last-status">
                      {t('studio.vastPreflight.lastPickChecking')}
                    </span>
                  ) : null}
                  {prefStatus === 'available' ? (
                    isPrefSelected ? (
                      <span className="ofs-vast-preflight-last-status is-ok">
                        {t('studio.vastPreflight.lastPickSelected')}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="ofs-chip ofs-vast-preflight-last-btn"
                        onClick={() => {
                          if (prefOfferId != null) setSelectedOfferId(prefOfferId)
                        }}
                      >
                        {t('studio.vastPreflight.lastPickUseBtn')}
                      </button>
                    )
                  ) : null}
                  {prefStatus === 'over_budget' ? (
                    <span className="ofs-vast-preflight-last-status is-warn">
                      {formatText(t('studio.vastPreflight.lastPickOverBudget'), {
                        price: money(preferredMachine?.candidate?.estimate?.dphTotal),
                      })}
                    </span>
                  ) : null}
                  {prefStatus === 'incompatible' ? (
                    <span className="ofs-vast-preflight-last-status">
                      {t('studio.vastPreflight.lastPickIncompatible')}
                    </span>
                  ) : null}
                  {prefStatus === 'unavailable' ? (
                    <span className="ofs-vast-preflight-last-status">
                      {t('studio.vastPreflight.lastPickUnavailable')}
                    </span>
                  ) : null}
                </div>
              </div>
            )
          })() : null}

          {isInitialLoading ? (
            <div className="ofs-vast-scan ofs-vast-preflight-scan" role="status">
              <span className="ofs-vast-scan-bar" aria-hidden="true" />
              <span>{t('studio.vastPreflight.scanning')}</span>
            </div>
          ) : null}

          {!isInitialLoading && previewError && !hasCandidates ? (
            <div className="ofs-vast-preflight-empty is-error" role="alert">
              <span className="ofs-vast-preflight-empty-icon" aria-hidden="true">
                <Icon name="alert" size={18} />
              </span>
              <p>{previewError}</p>
              <button type="button" className="ofs-btn is-quiet" onClick={handleRefresh}>
                <Icon name="refresh" size={14} />
                <span>{t('studio.vastPreflight.refresh')}</span>
              </button>
            </div>
          ) : null}

          {!isInitialLoading && !previewError && !hasCandidates ? (
            <div className="ofs-vast-preflight-empty" role="status">
              <span className="ofs-vast-preflight-empty-icon" aria-hidden="true">
                <Icon name="alert" size={18} />
              </span>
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

          {hasCandidates ? (
            <>
              <div className="ofs-vast-preflight-meta">
                <span>
                  {formatText(t('studio.vastPreflight.matchedSummary'), {
                    count: preview?.matchedCount ?? enriched.length,
                    showing: enriched.length,
                  })}
                </span>
                {isQuoteStale || preview?.relaxedReason ? (
                  <span className="ofs-vast-preflight-meta-right">
                    {isQuoteStale ? (
                      <span className="ofs-vast-preflight-freshness is-stale">
                        {t('studio.vastPreflight.quoteStale')}
                      </span>
                    ) : null}
                    {preview?.relaxedReason ? (
                      <span className="ofs-vast-preflight-relaxed">
                        <Icon name="alert" size={12} />
                        <span>{preview.relaxedReason}</span>
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </div>

              <div className={`ofs-vast-preflight-split${isRefreshing ? ' is-refreshing' : ''}`}>
                <ul
                  className={`ofs-vast-candidates ofs-vast-preflight-list${showAllMachines || enriched.length <= 3 ? '' : ' is-curated'}`}
                  role="radiogroup"
                  aria-label={t('studio.vastPreflight.title')}
                  onMouseLeave={() => setHoveredOfferId(null)}
                  onBlur={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget)) {
                      setHoveredOfferId(null)
                    }
                  }}
                >
                  {visibleEntries.map(({ item, perf }, index) => {
                    const offerIdNum = Number(item.offerId)
                    const isSelected = Number(selectedEntry?.item?.offerId) === offerIdNum
                    const isInspected = Number(inspectedEntry?.item?.offerId) === offerIdNum
                    const isRecommended =
                      recommendedOfferId != null && Number(recommendedOfferId) === offerIdNum
                    const isLastMachine = Boolean(
                      lastPick?.machineId &&
                        item.machineId != null &&
                        String(item.machineId) === String(lastPick.machineId),
                    )
                    const isLastGpuModel = Boolean(
                      !isLastMachine &&
                        preferredMachine?.status !== 'available' &&
                        lastPick?.gpuName &&
                        item.gpuName === lastPick.gpuName,
                    )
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
                    const dlTone = downlinkToneOf(item.estimate?.inetDownMbps)

                    return (
                      <li
                        key={item.offerId ?? `${item.hostId ?? index}-${index}`}
                        ref={(node) => {
                          if (node) cardRefs.current.set(offerIdNum, node)
                          else cardRefs.current.delete(offerIdNum)
                        }}
                        className={`ofs-vast-candidate ofs-vast-preflight-card${isRecommended ? ' is-top' : ''}${isSelected ? ' is-selected' : ''}${isInspected && !isSelected ? ' is-inspected' : ''}`}
                        role="radio"
                        aria-checked={isSelected}
                        tabIndex={isSelected ? 0 : -1}
                        onClick={() => setSelectedOfferId(offerIdNum)}
                        onMouseEnter={() => setHoveredOfferId(offerIdNum)}
                        onFocus={() => setHoveredOfferId(offerIdNum)}
                        onKeyDown={(event) => handleCardKeyDown(event, index)}
                      >
                        <div className="ofs-vast-preflight-card-top">
                          <div className="ofs-vast-preflight-card-id">
                            <span className="ofs-vast-preflight-radio" aria-hidden="true" />
                            <span className="ofs-vast-candidate-gpu">
                              {item.gpuName}
                              <small>{item.vramGb}G</small>
                            </span>
                            {isLastMachine ? (
                              <span className="ofs-vast-preflight-last-badge">
                                {t('studio.vastPreflight.lastPickBadgeMachine')}
                              </span>
                            ) : null}
                            {isLastGpuModel ? (
                              <span className="ofs-vast-preflight-last-badge is-model">
                                {t('studio.vastPreflight.lastPickBadgeGpu')}
                              </span>
                            ) : null}
                            {isRecommended ? (
                              <span className="ofs-vast-pick">{t('studio.settings.vast.pick')}</span>
                            ) : null}
                            {item.valueRecommended ? (
                              <span className="ofs-vast-preflight-value">
                                {item.valueBadge || t('studio.vastPreflight.highValue')}
                              </span>
                            ) : null}
                          </div>

                          <div className="ofs-vast-preflight-card-aside">
                            <span
                              className="ofs-vast-preflight-geo"
                              title={`${item.geolocation || 'Unknown'} · ${reliabilityPct}`}
                            >
                              <span className={`ofs-vast-preflight-dl is-${dlTone}`}>
                                ↓ {formatMbps(item.estimate?.inetDownMbps)}
                              </span>
                              <span> · {item.geolocation || 'Unknown'} · {reliabilityPct}</span>
                            </span>
                            <span className="ofs-vast-preflight-price">
                              <b>{money(item.estimate?.dphTotal)}</b>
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
                              {t('studio.vastPreflight.coldStart')}
                            </span>
                            <b className="ofs-vast-preflight-metric-val">{durationText(perf.coldStartTotalSec)}</b>
                          </div>

                          <div className="ofs-vast-preflight-metric">
                            <span className="ofs-vast-preflight-metric-label">
                              {isVideo ? t('studio.vastPreflight.perVideoCost') : t('studio.vastPreflight.perImageCost')}
                            </span>
                            <b className="ofs-vast-preflight-metric-val">{money(perf.perItemCostUsd)}</b>
                          </div>

                          <div className="ofs-vast-preflight-metric">
                            <span className="ofs-vast-preflight-metric-label">
                              {formatText(
                                isVideo ? t('studio.vastPreflight.batchVideoCost') : t('studio.vastPreflight.batchImageCost'),
                                { count: perf.sampleBatchCount },
                              )}
                            </span>
                            <b className="ofs-vast-preflight-metric-val">
                              {money(perf.sampleBatchCostUsd ?? perf.firstItemTotalCostUsd)}
                            </b>
                          </div>
                        </div>

                        {(Array.isArray(item.tags) && item.tags.length > 0) || perf.vramTight ? (
                          <div className="ofs-vast-candidate-tags ofs-vast-preflight-tags">
                            {(item.tags || []).map((tag) => {
                              // 主机下发 { code, label }；早期快照只有字符串，两种都认。
                              const code = typeof tag === 'string' ? tag : tag?.code
                              const text =
                                typeof tag === 'string'
                                  ? tag
                                  : t(`studio.vastPreflight.tag.${String(tag?.code ?? '')}`) ===
                                      `studio.vastPreflight.tag.${String(tag?.code ?? '')}`
                                    ? tag?.label
                                    : t(`studio.vastPreflight.tag.${tag.code}`)
                              return (
                              <span
                                key={code || text}
                                className={`ofs-settings-block-badge${RISK_TAG_CODES.has(code) ? ' is-warn' : ''}`}
                              >
                                {text}
                              </span>
                              )
                            })}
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

                {!showAllMachines && overflowCount > 0 ? (
                  <button
                    type="button"
                    className="ofs-vast-preflight-showall"
                    onClick={() => setShowAllMachines(true)}
                  >
                    {formatText(t('studio.vastPreflight.showAll'), { count: overflowCount })}
                  </button>
                ) : null}

                {inspectedEntry ? (() => {
                  // 硬件明细（PCIe / CUDA / SSH）只随「查看全部」展开，首屏不占版面。
                  if (!showAllMachines) return null
                  const host = inspectedEntry.item
                  const est = host.estimate || {}
                  const dlTone = downlinkToneOf(est.inetDownMbps)
                  const netLine = [
                    `↓ ${formatMbps(est.inetDownMbps)}`,
                    host.inetUpMbps ? `↑ ${formatMbps(host.inetUpMbps)}` : null,
                  ].filter(Boolean).join(' / ')
                  const diskLine = [
                    host.diskBwMbPerSec ? `${host.diskBwMbPerSec} MB/s` : null,
                    host.diskSpaceGb ? `${host.diskSpaceGb} GB` : null,
                  ].filter(Boolean).join(' · ') || '—'
                  const pcieRamLine = [
                    est.pcieBwGbPerSec ? `PCIe ${est.pcieBwGbPerSec} GB/s` : null,
                    host.ramGb ? `${host.ramGb}G RAM` : null,
                  ].filter(Boolean).join(' · ') || '—'
                  const envLine = [
                    Number(host.directPortCount) > 0
                      ? formatText(t('studio.vastPreflight.portsDirect'), { count: host.directPortCount })
                      : t('studio.vastPreflight.portsTunnel'),
                    host.cudaMaxGood ? `CUDA ${host.cudaMaxGood}` : null,
                  ].filter(Boolean).join(' · ')
                  return (
                    <aside className="ofs-vast-preflight-inspector" aria-label={t('studio.vastPreflight.inspectorTitle')}>
                      <div className="ofs-vast-preflight-inspector-gpu">
                        <div>
                          <b>{host.gpuName}</b>
                          <span>{host.vramGb}G</span>
                          {host.verified ? (
                            <em className="ofs-vast-preflight-verified">{t('studio.vastPreflight.verified')}</em>
                          ) : null}
                        </div>
                        {host.hostId != null ? (
                          <span className="ofs-vast-preflight-hostid">#{host.hostId}</span>
                        ) : null}
                      </div>

                      <dl className="ofs-vast-preflight-specs">
                        <div>
                          <dt>{t('studio.vastPreflight.netSpeed')}</dt>
                          <dd className={`is-${dlTone}`}>
                            <i className={`ofs-vast-preflight-dot is-${dlTone}`} aria-hidden="true" />
                            <span>{netLine}</span>
                          </dd>
                        </div>
                        <div>
                          <dt>{t('studio.vastPreflight.netFee')}</dt>
                          <dd className={Number(est.downloadCost) >= 0.08 ? 'is-warn' : undefined}>
                            {Number(est.inetDownCostPerGb) === 0
                              ? t('studio.vastPreflight.netFree')
                              : `${money(est.downloadCost)} (${money(est.inetDownCostPerGb, 3)}/GB)`}
                          </dd>
                        </div>
                        <div>
                          <dt>{t('studio.vastPreflight.disk')}</dt>
                          <dd>{diskLine}</dd>
                        </div>
                        <div>
                          <dt>{t('studio.vastPreflight.pcieRam')}</dt>
                          <dd className={est.pcieBwGbPerSec && est.pcieBwGbPerSec < 8 ? 'is-warn' : undefined}>
                            {pcieRamLine}
                          </dd>
                        </div>
                        <div>
                          <dt>{t('studio.vastPreflight.env')}</dt>
                          <dd>{envLine}</dd>
                        </div>
                      </dl>
                    </aside>
                  )
                })() : null}
              </div>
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
            <button type="button" className="ofs-btn is-ghost" onClick={onCancel}>
              {t('studio.vastPreflight.cancel')}
            </button>
            <button
              type="button"
              className="ofs-btn is-primary ofs-vast-preflight-confirm"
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
