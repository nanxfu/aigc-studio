/**
 * 创作页面统一「选择作品」弹窗。
 *
 * 供 2D 参考图、视频首尾帧、对话创作参考图、3D 源图等所有创作页选图入口复用：
 *  - 渲染到 `.ofs-root` Portal，避免被左栏 `transform` 或 `overflow` 裁切；
 *  - 支持按提示词 / 文件名搜索、按全部 / 收藏 / 合集筛选，以及历史分页「加载更多」；
 *  - 单选模式（`mode="single"`）点击即选并关闭；多选模式（`mode="multiple"`）支持
 *    点选多张（带序号角标与剩余槽位提示）或双击快选，已加入槽位的作品以灰态标出防重复。
 */

import React from 'react'
import { createPortal } from 'react-dom'

import { formatText } from '../logic/format.js'
import { useFocusTrap } from './hooks/useFocusTrap.js'
import { usePresence } from './hooks/usePresence.js'
import { Icon } from './icons.jsx'

export interface WorkPickerImage {
  path: string
  url: string
  name?: string
  mediaType?: string
  width?: number
  height?: number
  duration?: number
}

export interface WorkPickerItem {
  prompt?: string
  presetId?: string
  createdAt?: string | number
  tool?: string
}

export interface WorkPickerEntry {
  image: WorkPickerImage
  item?: WorkPickerItem | null
}

export interface WorkPickerCollection {
  id: string
  name: string
  paths?: string[]
}

export interface WorkPickerModalProps {
  t: (key: string, vars?: Record<string, unknown>) => string
  open: boolean
  onClose: () => void
  works?: WorkPickerEntry[]
  favorites?: string[]
  collections?: WorkPickerCollection[]
  hasMore?: boolean
  loadingMore?: boolean
  onLoadMore?: () => void | Promise<unknown>
  mode?: 'single' | 'multiple'
  maxSelect?: number
  selectedPaths?: string[]
  /** `image`（默认）只看图像作品；`video` 只看视频镜头。 */
  mediaFilter?: 'image' | 'video'
  /** 拼接选片时排除已由 FFmpeg 产出的 `concat` 汇总视频。 */
  excludeConcat?: boolean
  title?: string
  confirmLabel?: string
  onSelect: (entries: WorkPickerEntry[]) => void
  returnFocusRef?: React.RefObject<HTMLElement | null>
}

function isSelectableEntry(entry: unknown, mediaFilter: 'image' | 'video', excludeConcat: boolean) {
  if (!entry || typeof entry !== 'object') return false
  const candidate = entry as WorkPickerEntry
  const image = candidate.image
  if (!image || typeof image.path !== 'string' || !image.path) return false
  if (mediaFilter === 'video') {
    if (image.mediaType !== 'video') return false
    if (excludeConcat && candidate.item?.tool === 'concat') return false
    return true
  }
  return image.mediaType !== 'video' && image.mediaType !== 'mesh3d'
}

function workLabelOf(entry: WorkPickerEntry): string {
  const prompt = typeof entry.item?.prompt === 'string' ? entry.item.prompt.trim() : ''
  if (prompt) return prompt
  const name = typeof entry.image.name === 'string' ? entry.image.name.trim() : ''
  if (name) return name
  const parts = entry.image.path.split(/[\\/]/)
  return parts[parts.length - 1] || entry.image.path
}

function matchesWorkQuery(entry: WorkPickerEntry, needle: string): boolean {
  if (!needle) return true
  const haystack =
    `${entry.item?.prompt || ''} ${entry.image.name || ''} ${entry.image.path}`.toLowerCase()
  return haystack.includes(needle)
}

function dimensionsTextOf(image: WorkPickerImage): string {
  const w = Number(image.width)
  const h = Number(image.height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return ''
  return `${Math.round(w)}×${Math.round(h)}`
}

function secondsTextOf(image: WorkPickerImage): string {
  const seconds = Number(image.duration)
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  return `${Math.round(seconds * 10) / 10}s`
}

export function WorkPickerModal({
  t,
  open,
  onClose,
  works = [],
  favorites = [],
  collections = [],
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  mode = 'multiple',
  maxSelect = 1,
  selectedPaths = [],
  mediaFilter = 'image',
  excludeConcat = false,
  title,
  confirmLabel,
  onSelect,
  returnFocusRef,
}: WorkPickerModalProps) {
  const presence = usePresence(open, 175)
  const titleId = React.useId()
  const panelRef = React.useRef<HTMLDivElement | null>(null)
  const searchInputRef = React.useRef<HTMLInputElement | null>(null)

  const [query, setQuery] = React.useState('')
  const [filter, setFilter] = React.useState<string>('all')
  const [draftPaths, setDraftPaths] = React.useState<string[]>([])

  const isSingle = mode === 'single' || maxSelect <= 1
  const cap = Math.max(1, Number.isFinite(maxSelect) ? Math.floor(maxSelect) : 1)

  React.useEffect(() => {
    if (!open) return
    setQuery('')
    setFilter('all')
    setDraftPaths([])
  }, [open])

  useFocusTrap({
    active: open,
    panelRef,
    initialFocusRef: searchInputRef,
    returnFocusRef,
    onClose: presence.exiting ? undefined : onClose,
  })

  const existingSet = React.useMemo(
    () => new Set((Array.isArray(selectedPaths) ? selectedPaths : []).filter(Boolean)),
    [selectedPaths],
  )

  const favoriteSet = React.useMemo(
    () => new Set((Array.isArray(favorites) ? favorites : []).filter(Boolean)),
    [favorites],
  )

  const validWorks = React.useMemo(
    () =>
      Array.isArray(works)
        ? works.filter((entry) => isSelectableEntry(entry, mediaFilter, excludeConcat))
        : [],
    [works, mediaFilter, excludeConcat],
  )

  const workByPath = React.useMemo(() => {
    const map = new Map<string, WorkPickerEntry>()
    for (const entry of validWorks) {
      if (!map.has(entry.image.path)) map.set(entry.image.path, entry)
    }
    return map
  }, [validWorks])

  const favoriteCount = React.useMemo(
    () => validWorks.filter((entry) => favoriteSet.has(entry.image.path)).length,
    [validWorks, favoriteSet],
  )

  const visibleCollections = React.useMemo(() => {
    if (!Array.isArray(collections) || collections.length === 0) return []
    const validPathSet = new Set(validWorks.map((entry) => entry.image.path))
    return collections
      .map((col) => {
        const matchedCount = Array.isArray(col.paths)
          ? col.paths.filter((path) => validPathSet.has(path)).length
          : 0
        return { ...col, matchedCount }
      })
      .filter((col) => col.matchedCount > 0)
  }, [collections, validWorks])

  const activeCollectionSet = React.useMemo(() => {
    if (!filter.startsWith('col:')) return null
    const id = filter.slice(4)
    const found = visibleCollections.find((col) => col.id === id)
    if (!found || !Array.isArray(found.paths)) return null
    return new Set(found.paths)
  }, [filter, visibleCollections])

  const needle = query.trim().toLowerCase()

  const filteredWorks = React.useMemo(() => {
    return validWorks.filter((entry) => {
      if (filter === 'favorites' && !favoriteSet.has(entry.image.path)) return false
      if (activeCollectionSet && !activeCollectionSet.has(entry.image.path)) return false
      return matchesWorkQuery(entry, needle)
    })
  }, [validWorks, filter, favoriteSet, activeCollectionSet, needle])

  if (!presence.mounted) return null

  const draftSet = new Set(draftPaths)
  const draftLimitReached = !isSingle && draftPaths.length >= cap
  const hasActiveFilter = Boolean(needle) || filter !== 'all'

  function handleCardClick(entry: WorkPickerEntry) {
    const path = entry.image.path
    if (isSingle) {
      onSelect([entry])
      onClose()
      return
    }
    if (existingSet.has(path)) return
    setDraftPaths((prev) => {
      if (prev.includes(path)) return prev.filter((item) => item !== path)
      if (prev.length >= cap) return prev
      return [...prev, path]
    })
  }

  function handleCardDoubleClick(entry: WorkPickerEntry) {
    if (isSingle) return
    if (existingSet.has(entry.image.path)) return
    onSelect([entry])
    onClose()
  }

  function handleConfirm() {
    if (draftPaths.length === 0) return
    const entries = draftPaths
      .map((path) => workByPath.get(path))
      .filter((entry): entry is WorkPickerEntry => Boolean(entry))
    if (entries.length === 0) return
    onSelect(entries)
    onClose()
  }

  const resolvedTitle = title || t('studio.workPicker.title')
  const isVideoFilter = mediaFilter === 'video'
  const countText = isSingle
    ? formatText(
        t(isVideoFilter ? 'studio.workPicker.countClips' : 'studio.workPicker.countAvailable'),
        { count: filteredWorks.length },
      )
    : formatText(t('studio.workPicker.selectedSummary'), {
        selected: draftPaths.length,
        max: cap,
      })

  const primaryLabel = confirmLabel
    ? draftPaths.length > 0
      ? `${confirmLabel} (${draftPaths.length})`
      : confirmLabel
    : draftPaths.length > 0
      ? formatText(t('studio.workPicker.confirmCount'), { count: draftPaths.length })
      : t('studio.workPicker.confirm')

  const portalHost =
    typeof document !== 'undefined' ? document.querySelector('.ofs-root') || document.body : null

  const modal = (
    <div
      className="ofs-settings ofs-work-picker-modal"
      role="presentation"
      data-exiting={presence.exiting ? 'true' : undefined}
      onClick={presence.exiting ? undefined : onClose}
    >
      <div
        ref={panelRef}
        className="ofs-work-picker-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="ofs-work-picker-head">
          <div className="ofs-work-picker-heading">
            <h2 id={titleId} className="ofs-work-picker-title">
              {resolvedTitle}
            </h2>
            <span className="ofs-work-picker-count">{countText}</span>
          </div>
          <button
            type="button"
            className="ofs-icon-btn"
            aria-label={t('studio.workPicker.close')}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="ofs-work-picker-toolbar">
          <div className="ofs-work-picker-search">
            <Icon name="search" size={14} />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              placeholder={t('studio.workPicker.searchPlaceholder')}
              aria-label={t('studio.workPicker.searchPlaceholder')}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="ofs-work-picker-search-clear"
                aria-label={t('studio.workPicker.clearSearch')}
                onClick={() => {
                  setQuery('')
                  searchInputRef.current?.focus()
                }}
              >
                <Icon name="close" size={12} />
              </button>
            ) : null}
          </div>

          {favoriteCount > 0 || visibleCollections.length > 0 ? (
            <div
              className="ofs-work-picker-filters"
              role="tablist"
              aria-label={t('studio.workPicker.filterLabel')}
            >
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'all'}
                className={
                  filter === 'all' ? 'ofs-work-picker-pill is-active' : 'ofs-work-picker-pill'
                }
                onClick={() => setFilter('all')}
              >
                <span>{t('studio.workPicker.filterAll')}</span>
                <span className="ofs-work-picker-pill-num">{validWorks.length}</span>
              </button>
              {favoriteCount > 0 ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === 'favorites'}
                  className={
                    filter === 'favorites'
                      ? 'ofs-work-picker-pill is-active'
                      : 'ofs-work-picker-pill'
                  }
                  onClick={() => setFilter('favorites')}
                >
                  <Icon name="starFilled" size={11} />
                  <span>{t('studio.workPicker.filterFavorites')}</span>
                  <span className="ofs-work-picker-pill-num">{favoriteCount}</span>
                </button>
              ) : null}
              {visibleCollections.map((col) => {
                const key = `col:${col.id}`
                const active = filter === key
                return (
                  <button
                    key={col.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={active ? 'ofs-work-picker-pill is-active' : 'ofs-work-picker-pill'}
                    onClick={() => setFilter(key)}
                  >
                    <Icon name="folder" size={11} />
                    <span>{col.name}</span>
                    <span className="ofs-work-picker-pill-num">{col.matchedCount}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>

        <div className="ofs-work-picker-body">
          {filteredWorks.length > 0 ? (
            <>
              <div className="ofs-work-picker-grid" role="group" aria-label={resolvedTitle}>
                {filteredWorks.map((entry) => {
                  const path = entry.image.path
                  const label = workLabelOf(entry)
                  const dims = dimensionsTextOf(entry.image)
                  const seconds = secondsTextOf(entry.image)
                  const isVideo = entry.image.mediaType === 'video'
                  const isExisting = existingSet.has(path)
                  const orderIndex = draftPaths.indexOf(path)
                  const isPicked = orderIndex >= 0
                  const isDisabled = !isSingle && (isExisting || (draftLimitReached && !isPicked))
                  const isFav = favoriteSet.has(path)

                  return (
                    <button
                      type="button"
                      key={path}
                      className={`ofs-work-picker-card${isPicked ? ' is-picked' : ''}${isExisting ? ' is-existing' : ''}`}
                      disabled={isDisabled}
                      aria-pressed={isSingle ? isExisting : isPicked}
                      title={label}
                      onClick={() => handleCardClick(entry)}
                      onDoubleClick={() => handleCardDoubleClick(entry)}
                    >
                      <span className="ofs-work-picker-thumb">
                        {isVideo ? (
                          <video
                            src={`${entry.image.url}#t=0.1`}
                            muted
                            preload="metadata"
                            playsInline
                            className="ofs-work-picker-video"
                            aria-label={label}
                          />
                        ) : (
                          <img src={entry.image.url} alt={label} loading="lazy" draggable={false} />
                        )}
                        {isVideo ? (
                          <span className="ofs-work-picker-clip" aria-hidden="true">
                            <Icon name="film" size={11} />
                            {seconds ? <span>{seconds}</span> : null}
                          </span>
                        ) : null}
                        {isFav ? (
                          <span className="ofs-work-picker-fav" aria-hidden="true">
                            <Icon name="starFilled" size={11} />
                          </span>
                        ) : null}
                        {isPicked ? (
                          <span className="ofs-work-picker-order" aria-hidden="true">
                            {orderIndex + 1}
                          </span>
                        ) : isExisting ? (
                          <span className="ofs-work-picker-badge">
                            {t(
                              isSingle
                                ? 'studio.workPicker.currentBadge'
                                : 'studio.workPicker.addedBadge',
                            )}
                          </span>
                        ) : null}
                      </span>
                      <span className="ofs-work-picker-meta">
                        <span className="ofs-work-picker-name">{label}</span>
                        {dims ? (
                          <span className="ofs-work-picker-dims">
                            {dims}
                            {isVideo && seconds ? ` · ${seconds}` : ''}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  )
                })}
              </div>

              {hasMore && typeof onLoadMore === 'function' ? (
                <div className="ofs-work-picker-more">
                  <button
                    type="button"
                    className="ofs-btn is-quiet"
                    disabled={loadingMore}
                    onClick={() => onLoadMore()}
                  >
                    {loadingMore
                      ? t('studio.workPicker.loadingMore')
                      : t('studio.workPicker.loadMore')}
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <div className="ofs-work-picker-empty">
              <div className="ofs-work-picker-empty-icon" aria-hidden="true">
                <Icon name="images" size={24} />
              </div>
              <p className="ofs-work-picker-empty-title">
                {hasActiveFilter
                  ? t('studio.workPicker.noMatchTitle')
                  : isVideoFilter
                    ? t('studio.workPicker.emptyVideoTitle')
                    : t('studio.workPicker.emptyTitle')}
              </p>
              <p className="ofs-work-picker-empty-hint">
                {hasActiveFilter
                  ? t('studio.workPicker.noMatchHint')
                  : isVideoFilter
                    ? t('studio.workPicker.emptyVideoHint')
                    : t('studio.workPicker.emptyHint')}
              </p>
              {hasActiveFilter ? (
                <button
                  type="button"
                  className="ofs-btn is-quiet"
                  onClick={() => {
                    setQuery('')
                    setFilter('all')
                  }}
                >
                  {t('studio.workPicker.resetFilter')}
                </button>
              ) : null}
            </div>
          )}
        </div>

        <footer className="ofs-work-picker-foot">
          <p className="ofs-work-picker-foot-hint">
            {isSingle
              ? t('studio.workPicker.singleHint')
              : draftSet.size > 0
                ? formatText(t('studio.workPicker.remainingHint'), {
                    selected: draftSet.size,
                    remaining: Math.max(0, cap - draftSet.size),
                  })
                : formatText(t('studio.workPicker.multiHint'), { max: cap })}
          </p>
          <div className="ofs-work-picker-foot-actions">
            <button type="button" className="ofs-btn is-quiet" onClick={onClose}>
              {t('studio.workPicker.cancel')}
            </button>
            {isSingle ? null : (
              <button
                type="button"
                className="ofs-btn is-primary"
                disabled={draftPaths.length === 0}
                onClick={handleConfirm}
              >
                {primaryLabel}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  )

  return portalHost ? createPortal(modal, portalHost) : modal
}
