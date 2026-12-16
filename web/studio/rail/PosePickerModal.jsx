/**
 * 姿势库选择弹窗（上游：anhao/ai-pose-gallery-zh，按需代理与本地缓存）。
 *
 * 两步交互：
 *  1. 列表页左侧按「体系 → 分类」双层索引筛选，右侧以素体白模缩略图（kind=thumb）网格浏览；
 *  2. 点击姿势后放大预览高清素体图（kind=preview）并展示同组全部派生视角，
 *     由用户确认最终要应用的视角后，再由 PoseSection 后台拉取对应深度图（kind=depth）。
 */

import React from 'react'
import { createPortal } from 'react-dom'

import { formatText } from '../../logic/format.js'
import { usePresence } from '../hooks/usePresence.js'
import { Icon } from '../icons.jsx'
import { PoseImage } from './PoseImage.jsx'
import { poseAssetUrl } from './poseCatalog.js'
import { usePoseCatalogQuery } from '../../query/usePoseQueries.ts'

export { poseAssetUrl }

const SYSTEM_ORDER = ['全身单人・标准系', '上半身单人', '全身单人・性感系', '双人缠绵']
const SKELETON_COUNT = 12

function systemRank(name) {
  const index = SYSTEM_ORDER.indexOf(name)
  return index >= 0 ? index : SYSTEM_ORDER.length
}

function matchesPoseQuery(group, needle) {
  if (!needle) return true
  const haystack =
    `${group.name} ${group.category} ${group.system} ${group.number} ${group.defaultId}`.toLowerCase()
  return haystack.includes(needle)
}

export function PosePickerModal({
  t,
  open,
  initialGroup = null,
  selectedPoseId = '',
  onClose,
  onSelectPose,
  onUploadCustom,
  busy = false,
}) {
  const presence = usePresence(open, 175)
  const [sfw, setSfw] = React.useState(true)
  const [reloadTick, setReloadTick] = React.useState(0)
  const catalogQuery = usePoseCatalogQuery(sfw, { enabled: open })
  const catalog = catalogQuery.data ?? null
  const loading = open && catalogQuery.isPending
  const error = catalogQuery.isError ? catalogQuery.error.message || t('studio.pose.loadFailed') : ''
  const [query, setQuery] = React.useState('')
  const [selectedSystem, setSelectedSystem] = React.useState('')
  const [selectedCategory, setSelectedCategory] = React.useState('')
  const [inspectGroup, setInspectGroup] = React.useState(null)
  const [inspectAngle, setInspectAngle] = React.useState(null)

  const gridWrapRef = React.useRef(null)
  const sidebarRef = React.useRef(null)
  const searchInputRef = React.useRef(null)

  React.useEffect(() => {
    void selectedSystem
    void selectedCategory
    if (!open || inspectGroup) return
    const activeEl = sidebarRef.current?.querySelector('[aria-current="true"]')
    activeEl?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [open, inspectGroup, selectedSystem, selectedCategory])

  React.useEffect(() => {
    if (!presence.mounted) {
      setInspectGroup(null)
      setInspectAngle(null)
      return
    }
    if (open && initialGroup) {
      const matched = selectedPoseId
        ? initialGroup.angles?.find((item) => item.id === selectedPoseId)
        : null
      setInspectGroup(initialGroup)
      setInspectAngle(matched || initialGroup.angles?.[0] || null)
    }
  }, [open, presence.mounted, initialGroup, selectedPoseId])

  React.useEffect(() => {
    if (!open || presence.exiting || typeof window === 'undefined') return undefined
    function handleKeyDown(event) {
      if (event.key !== 'Escape') return
      if (inspectGroup) {
        setInspectGroup(null)
        setInspectAngle(null)
      } else {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, presence.exiting, inspectGroup, onClose])

  // 重试按钮只要求绕过缓存，因此用 reloadTick 触发一次 refetch，不再自己判断缓存命中。
  const refetchCatalogRef = React.useRef(catalogQuery.refetch)
  refetchCatalogRef.current = catalogQuery.refetch
  React.useEffect(() => {
    if (reloadTick === 0) return
    void refetchCatalogRef.current()
  }, [reloadTick])

  const needle = query.trim().toLowerCase()

  const taxonomy = React.useMemo(() => {
    const list = Array.isArray(catalog?.groups) ? catalog.groups : []
    const sysMap = new Map()
    let totalMatched = 0

    for (const group of list) {
      const hit = matchesPoseQuery(group, needle)
      if (hit) totalMatched += 1

      let sysEntry = sysMap.get(group.system)
      if (!sysEntry) {
        sysEntry = {
          name: group.system,
          total: 0,
          matchCount: 0,
          catMap: new Map(),
        }
        sysMap.set(group.system, sysEntry)
      }
      sysEntry.total += 1
      if (hit) sysEntry.matchCount += 1

      let catEntry = sysEntry.catMap.get(group.category)
      if (!catEntry) {
        catEntry = { name: group.category, total: 0, matchCount: 0 }
        sysEntry.catMap.set(group.category, catEntry)
      }
      catEntry.total += 1
      if (hit) catEntry.matchCount += 1
    }

    const systems = [...sysMap.values()]
      .sort((a, b) => systemRank(a.name) - systemRank(b.name))
      .map((entry) => ({
        name: entry.name,
        total: entry.total,
        matchCount: entry.matchCount,
        categories: [...entry.catMap.values()],
      }))

    return {
      total: list.length,
      totalMatched,
      systems,
    }
  }, [catalog, needle])

  const groups = React.useMemo(() => {
    const list = Array.isArray(catalog?.groups) ? catalog.groups : []
    return list.filter((group) => {
      if (selectedSystem && group.system !== selectedSystem) return false
      if (selectedCategory && group.category !== selectedCategory) return false
      return matchesPoseQuery(group, needle)
    })
  }, [catalog, selectedSystem, selectedCategory, needle])

  if (!presence.mounted) return null

  function scrollGridTop() {
    if (gridWrapRef.current) {
      gridWrapRef.current.scrollTop = 0
    }
  }

  function selectAll() {
    setSelectedSystem('')
    setSelectedCategory('')
    scrollGridTop()
  }

  function selectSystem(systemName) {
    setSelectedSystem(systemName)
    setSelectedCategory('')
    scrollGridTop()
  }

  function selectCategory(systemName, categoryName) {
    setSelectedSystem(systemName)
    setSelectedCategory(categoryName)
    scrollGridTop()
  }

  function resetFilters() {
    setQuery('')
    setSelectedSystem('')
    setSelectedCategory('')
    scrollGridTop()
  }

  function toggleSfw() {
    setSelectedSystem('')
    setSelectedCategory('')
    setInspectGroup(null)
    setInspectAngle(null)
    setSfw((prev) => !prev)
  }

  function retryLoad() {
    setReloadTick((prev) => prev + 1)
  }

  function openGroupDetail(group) {
    const matched = selectedPoseId ? group.angles.find((item) => item.id === selectedPoseId) : null
    setInspectGroup(group)
    setInspectAngle(matched || group.angles[0] || null)
  }

  function backToList() {
    setInspectGroup(null)
    setInspectAngle(null)
  }

  const activeAngle = inspectAngle || inspectGroup?.angles?.[0] || null
  const hasFilter = Boolean(needle || selectedSystem || selectedCategory)
  const isAllActive = !selectedSystem && !selectedCategory

  const modal = (
    <div
      className="ofs-settings ofs-pose-modal"
      role="presentation"
      data-exiting={presence.exiting ? 'true' : undefined}
      onClick={presence.exiting ? undefined : onClose}
    >
      <div
        className="ofs-pose-modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('studio.pose.modalTitle')}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="ofs-pose-modal-head">
          <div className="ofs-pose-modal-heading">
            {inspectGroup ? (
              <>
                <button type="button" className="ofs-pose-back-btn" onClick={backToList}>
                  <Icon name="chevronLeft" size={14} />
                  <span>{t('studio.pose.backToList')}</span>
                </button>
                <span className="ofs-pose-modal-title">{inspectGroup.name}</span>
                <span className="ofs-pose-modal-sub">
                  {inspectGroup.system} · {inspectGroup.category}
                </span>
              </>
            ) : (
              <>
                <span className="ofs-pose-modal-title">{t('studio.pose.modalTitle')}</span>
                {catalog ? (
                  <span className="ofs-pose-modal-count">
                    {formatText(t('studio.pose.count'), {
                      groups: groups.length,
                      total: catalog.totalGroups,
                    })}
                  </span>
                ) : null}
              </>
            )}
          </div>
          <div className="ofs-pose-modal-head-actions">
            {!inspectGroup ? (
              <button
                type="button"
                role="switch"
                aria-checked={!sfw}
                className={`ofs-pose-sfw-switch${!sfw ? ' is-on' : ''}`}
                onClick={toggleSfw}
              >
                <span className="ofs-pose-sfw-track" aria-hidden="true">
                  <span className="ofs-pose-sfw-thumb" />
                </span>
                <span>{t('studio.pose.showMature')}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="ofs-icon-btn"
              aria-label={t('studio.guidance.close')}
              onClick={onClose}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>

        {inspectGroup && activeAngle ? (
          <div className="ofs-pose-detail">
            <div className="ofs-pose-detail-stage">
              <PoseImage
                id={activeAngle.id}
                kind="preview"
                fallbackKind="thumb"
                alt={`${inspectGroup.name} · ${activeAngle.angle}`}
              />
              <span className="ofs-pose-detail-angle-badge">{activeAngle.angle}</span>
            </div>

            <div className="ofs-pose-detail-side">
              <div
                className="ofs-pose-detail-variants"
                role="listbox"
                aria-label={t('studio.pose.angleLabel')}
              >
                {inspectGroup.angles.map((item) => {
                  const isActive = item.id === activeAngle.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`ofs-pose-variant-card${isActive ? ' is-active' : ''}`}
                      onClick={() => setInspectAngle(item)}
                    >
                      <div className="ofs-pose-variant-thumb">
                        <PoseImage id={item.id} kind="thumb" alt={item.angle} />
                      </div>
                      <span className="ofs-pose-variant-label">{item.angle}</span>
                    </button>
                  )
                })}
              </div>

              <div className="ofs-pose-detail-actions">
                <button
                  type="button"
                  className="ofs-pose-confirm-btn"
                  disabled={busy}
                  onClick={() => onSelectPose(inspectGroup, activeAngle)}
                >
                  {formatText(t('studio.pose.usePose'), { angle: activeAngle.angle })}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="ofs-pose-workbench">
            {taxonomy.systems.length > 0 ? (
              <nav
                ref={sidebarRef}
                className="ofs-pose-sidebar"
                aria-label={t('studio.pose.categoryLabel')}
              >
                <button
                  type="button"
                  aria-current={isAllActive ? 'true' : undefined}
                  className={`ofs-pose-cat-item is-all${isAllActive ? ' is-active' : ''}`}
                  onClick={selectAll}
                >
                  <span className="ofs-pose-cat-label">{t('studio.pose.moreLabel')}</span>
                  <span className="ofs-pose-cat-count">
                    {needle ? taxonomy.totalMatched : taxonomy.total}
                  </span>
                </button>

                <div className="ofs-pose-cat-groups">
                  {taxonomy.systems.map((sys) => {
                    const sysActive = selectedSystem === sys.name && !selectedCategory
                    const sysCount = needle ? sys.matchCount : sys.total
                    const sysMuted = Boolean(needle && sys.matchCount === 0)
                    return (
                      <section key={sys.name} className="ofs-pose-sys-group">
                        <button
                          type="button"
                          aria-current={sysActive ? 'true' : undefined}
                          className={`ofs-pose-sys-head${sysActive ? ' is-active' : ''}${sysMuted ? ' is-muted' : ''}`}
                          onClick={() => selectSystem(sys.name)}
                        >
                          <span className="ofs-pose-cat-label" title={sys.name}>
                            {sys.name}
                          </span>
                          <span className="ofs-pose-cat-count">{sysCount}</span>
                        </button>

                        <div className="ofs-pose-sys-items">
                          {sys.categories.map((cat) => {
                            const catActive =
                              selectedSystem === sys.name && selectedCategory === cat.name
                            const catCount = needle ? cat.matchCount : cat.total
                            const catMuted = Boolean(needle && cat.matchCount === 0)
                            return (
                              <button
                                key={`${sys.name}::${cat.name}`}
                                type="button"
                                aria-current={catActive ? 'true' : undefined}
                                className={`ofs-pose-cat-item${catActive ? ' is-active' : ''}${catMuted ? ' is-muted' : ''}`}
                                onClick={() => selectCategory(sys.name, cat.name)}
                              >
                                <span className="ofs-pose-cat-label" title={cat.name}>
                                  {cat.name}
                                </span>
                                <span className="ofs-pose-cat-count">{catCount}</span>
                              </button>
                            )
                          })}
                        </div>
                      </section>
                    )
                  })}
                </div>
              </nav>
            ) : null}

            <div className="ofs-pose-content">
              <div className="ofs-pose-modal-toolbar">
                <div className="ofs-pose-search-wrap">
                  <Icon name="search" size={14} className="ofs-pose-search-icon" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    className="ofs-pose-search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t('studio.pose.searchPlaceholder')}
                    aria-label={t('studio.pose.searchPlaceholder')}
                  />
                  {query ? (
                    <button
                      type="button"
                      className="ofs-pose-search-clear"
                      aria-label={t('studio.pose.clearSearch')}
                      onClick={() => {
                        setQuery('')
                        searchInputRef.current?.focus()
                      }}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  ) : null}
                </div>

                {selectedSystem ? (
                  <div className="ofs-pose-active-scope">
                    <span className="ofs-pose-scope-text">
                      {selectedCategory
                        ? `${selectedSystem} / ${selectedCategory}`
                        : selectedSystem}
                    </span>
                    <button
                      type="button"
                      className="ofs-pose-scope-clear"
                      aria-label={t('studio.pose.resetFilters')}
                      onClick={selectAll}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </div>
                ) : null}
              </div>

              <div className="ofs-pose-grid-wrap" ref={gridWrapRef}>
                {loading && !catalog ? (
                  <div
                    className="ofs-pose-grid"
                    aria-busy="true"
                    aria-label={t('studio.pose.loading')}
                  >
                    {Array.from({ length: SKELETON_COUNT }).map((_, index) => (
                      <div key={index} className="ofs-pose-card is-skeleton" aria-hidden="true">
                        <div className="ofs-pose-card-thumb" />
                        <div className="ofs-pose-card-meta">
                          <span className="ofs-pose-card-name" />
                          <span className="ofs-pose-card-cat" />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : error && !catalog ? (
                  <div className="ofs-pose-empty is-error">
                    <p>{error}</p>
                    <button type="button" className="ofs-pose-empty-btn" onClick={retryLoad}>
                      {t('studio.pose.retry')}
                    </button>
                  </div>
                ) : groups.length === 0 ? (
                  <div className="ofs-pose-empty">
                    <p>{t('studio.pose.noMatch')}</p>
                    {hasFilter ? (
                      <button type="button" className="ofs-pose-empty-btn" onClick={resetFilters}>
                        {t('studio.pose.resetFilters')}
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <div className="ofs-pose-grid">
                    {groups.map((group) => {
                      const active = Boolean(
                        selectedPoseId && group.angles.some((item) => item.id === selectedPoseId),
                      )
                      return (
                        <button
                          key={group.key}
                          type="button"
                          className={`ofs-pose-card${active ? ' is-active' : ''}`}
                          disabled={busy}
                          onClick={() => openGroupDetail(group)}
                        >
                          <div className="ofs-pose-card-thumb">
                            <PoseImage id={group.defaultId} kind="thumb" alt={group.name} />
                            {active ? (
                              <span className="ofs-pose-card-check" aria-hidden="true">
                                <Icon name="check" size={11} />
                              </span>
                            ) : null}
                            <span className="ofs-pose-card-badge">{group.angles.length}</span>
                          </div>
                          <div className="ofs-pose-card-meta">
                            <span className="ofs-pose-card-name" title={group.name}>
                              {group.name}
                            </span>
                            <span className="ofs-pose-card-cat">
                              {selectedCategory ? group.number : group.category}
                            </span>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        <footer className="ofs-pose-modal-foot">
          <span className="ofs-pose-attribution">{t('studio.pose.attribution')}</span>
          <button
            type="button"
            className="ofs-text-action"
            disabled={busy}
            onClick={onUploadCustom}
          >
            {t('studio.pose.uploadCustom')}
          </button>
        </footer>
      </div>
    </div>
  )

  const portalHost =
    typeof document !== 'undefined' ? document.querySelector('.ofs-root') || document.body : null
  return portalHost ? createPortal(modal, portalHost) : modal
}
