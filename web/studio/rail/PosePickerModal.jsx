/**
 * 姿势库选择弹窗（上游：anhao/ai-pose-gallery-zh，按需代理与本地缓存）。
 *
 * 两步交互：
 *  1. 列表页按组浏览素体白模缩略图（kind=thumb）；
 *  2. 点击姿势后放大预览高清素体图（kind=preview）并展示同组全部派生视角，
 *     由用户确认最终要应用的视角后，再由 PoseSection 后台拉取对应深度图（kind=depth）。
 */

import React from 'react'

import { apiUrl, request, routePath } from '../../api.js'
import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'

export function poseAssetUrl(id, kind = 'thumb') {
  return apiUrl(
    `${routePath('posesAsset')}?id=${encodeURIComponent(id)}&kind=${encodeURIComponent(kind)}`,
  )
}

export function PosePickerModal({
  t,
  open,
  selectedPoseId = '',
  onClose,
  onSelectPose,
  onUploadCustom,
  busy = false,
}) {
  const [sfw, setSfw] = React.useState(true)
  const [catalog, setCatalog] = React.useState(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [category, setCategory] = React.useState('')
  const [inspectGroup, setInspectGroup] = React.useState(null)
  const [inspectAngle, setInspectAngle] = React.useState(null)

  React.useEffect(() => {
    if (!open) {
      setInspectGroup(null)
      setInspectAngle(null)
    }
  }, [open])

  React.useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined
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
  }, [open, inspectGroup, onClose])

  React.useEffect(() => {
    if (!open) return undefined
    let alive = true
    setLoading(true)
    setError('')
    request(`${routePath('posesCatalog')}?sfw=${sfw ? '1' : '0'}`, { method: 'GET' })
      .then((result) => {
        if (!alive) return
        if (!result?.ok || !result.data?.groups) {
          setError(result?.message || t('studio.pose.loadFailed'))
          return
        }
        setCatalog(result.data)
      })
      .catch((err) => {
        if (alive) setError(String(err?.message || err))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, sfw, t])

  const groups = React.useMemo(() => {
    const list = Array.isArray(catalog?.groups) ? catalog.groups : []
    const needle = query.trim().toLowerCase()
    return list.filter((group) => {
      if (category && group.category !== category) return false
      if (!needle) return true
      const haystack =
        `${group.name} ${group.category} ${group.system} ${group.number} ${group.defaultId}`.toLowerCase()
      return haystack.includes(needle)
    })
  }, [catalog, query, category])

  const categories = Array.isArray(catalog?.categories) ? catalog.categories : []

  if (!open) return null

  function toggleSfw() {
    setCategory('')
    setInspectGroup(null)
    setInspectAngle(null)
    setSfw((prev) => !prev)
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

  return (
    <div className="ofs-settings ofs-pose-modal" role="presentation" onClick={onClose}>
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
                  {t('studio.pose.backToList')}
                </button>
                <span className="ofs-pose-modal-title">{inspectGroup.name}</span>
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
              <label className="ofs-pose-sfw-toggle">
                <input type="checkbox" checked={!sfw} onChange={toggleSfw} />
                <span>{t('studio.pose.showMature')}</span>
              </label>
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
              <img
                key={activeAngle.id}
                src={poseAssetUrl(activeAngle.id, 'preview')}
                alt={`${inspectGroup.name} · ${activeAngle.angle}`}
                draggable={false}
                onError={(event) => {
                  const fallback = poseAssetUrl(activeAngle.id, 'thumb')
                  if (event.currentTarget.src !== fallback) {
                    event.currentTarget.src = fallback
                  }
                }}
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
                        <img
                          src={poseAssetUrl(item.id, 'thumb')}
                          alt={item.angle}
                          loading="lazy"
                          draggable={false}
                        />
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
          <>
            <div className="ofs-pose-modal-toolbar">
              <input
                type="search"
                className="ofs-pose-search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('studio.pose.searchPlaceholder')}
              />
              {categories.length > 0 ? (
                <div
                  className="ofs-pose-cats"
                  role="tablist"
                  aria-label={t('studio.pose.categoryLabel')}
                >
                  <button
                    type="button"
                    className={category === '' ? 'is-active' : ''}
                    onClick={() => setCategory('')}
                  >
                    {t('studio.pose.allCategories')}
                  </button>
                  {categories.map((item) => (
                    <button
                      key={item}
                      type="button"
                      className={category === item ? 'is-active' : ''}
                      onClick={() => setCategory(item)}
                    >
                      {item}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="ofs-pose-grid-wrap">
              {loading && !catalog ? (
                <div className="ofs-pose-empty">{t('studio.pose.loading')}</div>
              ) : error && !catalog ? (
                <div className="ofs-pose-empty is-error">{error}</div>
              ) : groups.length === 0 ? (
                <div className="ofs-pose-empty">{t('studio.pose.noMatch')}</div>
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
                          <img
                            src={poseAssetUrl(group.defaultId, 'thumb')}
                            alt={group.name}
                            loading="lazy"
                            draggable={false}
                          />
                          <span className="ofs-pose-card-badge">{group.angles.length}</span>
                        </div>
                        <div className="ofs-pose-card-meta">
                          <span className="ofs-pose-card-name" title={group.name}>
                            {group.name}
                          </span>
                          <span className="ofs-pose-card-cat">{group.category}</span>
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </>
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
}
