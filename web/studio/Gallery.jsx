/**
 * 作品画廊：作品集式的卡片墙。
 *
 * 时间分组（今天 / 本周 / 更早）、关键词搜索、模型过滤、只看收藏、
 * 批量选择 / 复制路径 / 确认删除、收藏星标、空态。
 * 视觉只依赖 tokens.css 的变量与 base.css 的原语，具体排布见 styles/gallery.css。
 */

import React from 'react'

import { WORKSHOP } from '../../shared/contract.js'
import { galleryColumnCount, galleryColumns, galleryManifestOf } from '../logic/gallery.js'
import { GalleryCard } from './gallery/GalleryCard.jsx'
import { GalleryToolbar } from './gallery/GalleryToolbar.jsx'
import { CollectionBar } from './gallery/CollectionBar.jsx'
import { BatchWorkshopMenu } from './gallery/BatchWorkshopMenu.jsx'
import { Icon } from './icons.jsx'
import { formatText } from '../logic/format.js'
import { Lightbox } from './stage/Lightbox.jsx'
import { usePresence } from './hooks/usePresence.js'
import { useLayoutMotion } from './hooks/useLayoutMotion.js'
import { imageRect } from './workMotion.js'

const DAY = 24 * 60 * 60 * 1000
const BUCKETS = ['today', 'week', 'earlier']

function bucketOf(time, now) {
  if (!Number.isFinite(time)) return 'earlier'
  const diff = now - time
  if (diff < DAY) return 'today'
  if (diff < 7 * DAY) return 'week'
  return 'earlier'
}

/** 卡片与批量选择都以文件路径为唯一键，旧记录的 path 可能缺失。 */
function keyOf(entry) {
  return entry.image.path || entry.image.file
}

/** 优先用产物自身记录的像素尺寸，老记录回退到生成参数；没有尺寸就不预留高度。 */
function aspectOf(entry) {
  const { image, item } = entry
  const width = Number(image && image.width) || Number(item && item.params && item.params.width) || 0
  const height = Number(image && image.height) || Number(item && item.params && item.params.height) || 0
  if (width > 0 && height > 0) return String(width / height)
  return ''
}

/** 下拉框用模型的可读名；没有预设列表时退回 id，保证信息不丢。 */
function presetNameOf(presets, id) {
  const found = (presets || []).find((preset) => preset && preset.id === id)
  return (found && found.label) || id
}

/**
 * 画廊列数。CSS 多列是列优先填充、没有行优先选项，所以按视口宽度算好列数后由 JS 分桶；
 * 断点统一在 logic/gallery.js 维护，gallery.css 只负责每列内部的排布。
 */
function useColumnCount() {
  const [columns, setColumns] = React.useState(() => (
    typeof window === 'undefined' ? 5 : galleryColumnCount(window.innerWidth)
  ))
  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const onResize = () => setColumns(galleryColumnCount(window.innerWidth))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return columns
}

export function Gallery(props) {
  const {
    t,
    gallery,
    now: nowInput,
    presets,
    favorites,
    collections = [],
    collectionsBusy = false,
    onCreateCollection,
    onRenameCollection,
    onDeleteCollection,
    onAddToCollection,
    onRemoveFromCollection,
    onOpen,
    onOpenStudio,
    onRedraw,
    onDelete,
    onExport,
    onExportZip,
    onToggleFavorite,
    hasMore,
    loading = false,
    loadingMore,
    onLoadMore,
    onRefresh,
    defaultSelecting,
    viewEnter,
    viewState = {},
    onViewStateChange,
  } = props
  // 时间分组只需要「当前日期」这一次读数，不做 1Hz 计时：直接挂载时缺省用当前时间。
  const now = Number.isFinite(Number(nowInput)) ? Number(nowInput) : Date.now()
  // 主点击就地预览；明确的「在工作台打开」才离开作品库。
  const openStudio = typeof onOpenStudio === 'function'
    ? onOpenStudio
    : (typeof onOpen === 'function' ? onOpen : () => {})
  const [presetFilter, setPresetFilter] = React.useState(viewState.presetFilter || '')
  const [favoriteOnly, setFavoriteOnly] = React.useState(Boolean(viewState.favoriteOnly))
  const [collectionFilter, setCollectionFilter] = React.useState(viewState.collectionFilter || '')
  const activeCollection = (collections || []).find((item) => item && item.id === collectionFilter) || null
  // defaultSelecting 只给渲染测试直达批量选择态，正式界面从关闭开始。
  const [selecting, setSelecting] = React.useState(Boolean(defaultSelecting))
  const [picked, setPicked] = React.useState([])
  const [confirming, setConfirming] = React.useState(false)
  // 单张删除的二次确认：只对一张卡生效，避免多张卡同时「上膛」。
  const [confirmKey, setConfirmKey] = React.useState('')
  // 正在删除的路径集合：同一张卡在途时忽略重复点击，不同的卡可以各删各的。
  const deletingRef = React.useRef(new Set())
  const [keyword, setKeyword] = React.useState(viewState.keyword || '')
  const galleryRef = React.useRef(null)
  const viewStateRef = React.useRef(viewState)
  const onViewStateChangeRef = React.useRef(onViewStateChange)
  onViewStateChangeRef.current = onViewStateChange
  const [preview, setPreview] = React.useState(null)
  const previewPresence = usePresence(Boolean(preview), 240)
  const previewEntryRef = React.useRef(null)
  const previewOpenerRef = React.useRef(null)
  const previewOriginRef = React.useRef(null)
  const initialScrollTopRef = React.useRef(Number(viewState.scrollTop) || 0)
  React.useLayoutEffect(() => {
    if (galleryRef.current) galleryRef.current.scrollTop = initialScrollTopRef.current
  }, [])
  React.useEffect(() => {
    viewStateRef.current = { ...viewStateRef.current, keyword, presetFilter, favoriteOnly, collectionFilter }
    onViewStateChangeRef.current?.(viewStateRef.current)
  }, [keyword, presetFilter, favoriteOnly, collectionFilter])

  function openPreview(entry, origin) {
    if (entry.image.mediaType === 'mesh3d' || entry.image.mediaType === 'spatial3dgs') return openStudio(entry)
    previewOpenerRef.current = origin?.opener || (typeof document !== 'undefined' ? document.activeElement : null)
    const element = origin?.element || previewOpenerRef.current?.querySelector?.('img')
    previewOriginRef.current = { element, rect: imageRect(element) }
    previewEntryRef.current = entry
    setPreview(entry)
  }
  const [copyState, setCopyState] = React.useState('')
  const [collectionState, setCollectionState] = React.useState('')
  const copyLock = React.useRef(false)
  const copyAlive = React.useRef(true)
  const pickedEntries = (Array.isArray(gallery) ? gallery : []).filter(entry => picked.includes(keyOf(entry)))
  const selectionSignature = picked.join('\u0000')
  const selectionRef = React.useRef(selectionSignature)
  selectionRef.current = selectionSignature
  React.useEffect(() => { copyAlive.current = true; return () => { copyAlive.current = false } }, [])
  React.useEffect(() => { void selectionSignature; setCopyState('') }, [selectionSignature])
  React.useEffect(() => { void selectionSignature; void collectionFilter; setCollectionState('') }, [selectionSignature, collectionFilter])
  React.useEffect(() => {
    if (!collectionFilter) return
    if ((collections || []).some((item) => item && item.id === collectionFilter)) return
    setCollectionFilter('')
  }, [collections, collectionFilter])
  React.useEffect(() => {
    const keys = new Set((Array.isArray(gallery) ? gallery : []).map(keyOf))
    setPicked(previous => previous.every(key => keys.has(key)) ? previous : previous.filter(key => keys.has(key)))
  }, [gallery])

  async function copyPicked() {
    if (copyLock.current || !picked.length || typeof onExport !== 'function') return
    copyLock.current = true
    const signature = selectionSignature
    setCopyState('copying')
    try {
      const copied = await onExport(picked)
      if (copyAlive.current && selectionRef.current === signature) setCopyState(copied === true ? 'copied' : 'failed')
    }
    catch { if (copyAlive.current && selectionRef.current === signature) setCopyState('failed') }
    finally { copyLock.current = false }
  }

  async function createCollection(name) {
    if (typeof onCreateCollection !== 'function') return
    const before = new Set((collections || []).map((item) => item.id))
    const next = await onCreateCollection(name, [])
    if (!Array.isArray(next)) return
    const created = next.find((item) => item && !before.has(item.id))
    if (created?.id) setCollectionFilter(created.id)
  }

  async function addPickedToCollection() {
    if (!activeCollection || typeof onAddToCollection !== 'function' || picked.length === 0) return
    const next = await onAddToCollection(activeCollection.id, picked)
    setCollectionState(next ? 'added' : 'failed')
  }

  async function removePickedFromCollection() {
    if (!activeCollection || typeof onRemoveFromCollection !== 'function' || picked.length === 0) return
    const next = await onRemoveFromCollection(activeCollection.id, picked)
    setCollectionState(next ? 'removed' : 'failed')
  }

  function exportManifest() {
    if (pickedEntries.length === 0) return
    try {
      const manifest = galleryManifestOf({ collection: activeCollection, entries: pickedEntries })
      const blob = new Blob([`${JSON.stringify(manifest, null, 2)}\n`], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      const base = (activeCollection?.name || 'selection').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60) || 'selection'
      link.href = url
      link.download = `${base}.json`
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 0)
      setCollectionState('exported')
    } catch {
      setCollectionState('failed')
    }
  }

  async function exportZip() {
    if (pickedEntries.length === 0 || typeof onExportZip !== 'function') return
    const ok = await onExportZip(pickedEntries.map(entry => keyOf(entry)), activeCollection?.name || 'selection')
    setCollectionState(ok ? 'zipped' : 'failed')
  }
  const columns = useColumnCount()
  // 卡片错落只服务初次切入画廊的那一轮；动画结束后清掉，后续筛选/加载更多不抖动整墙卡片。
  const [staggerOn, setStaggerOn] = React.useState(() => Boolean(viewEnter))
  React.useEffect(() => {
    if (!staggerOn) return undefined
    const timer = setTimeout(() => setStaggerOn(false), 450)
    return () => clearTimeout(timer)
  }, [staggerOn])

  const items = Array.isArray(gallery) ? gallery : []
  const favoriteSet = new Set(favorites ?? [])
  const collectionPaths = activeCollection && Array.isArray(activeCollection.paths)
    ? new Set(activeCollection.paths)
    : null

  const groups = { today: [], week: [], earlier: [] }
  for (const entry of items) {
    if (presetFilter && entry.item.presetId !== presetFilter) continue
    const key = keyOf(entry)
    if (favoriteOnly && !favoriteSet.has(key)) continue
    if (collectionPaths && !collectionPaths.has(key)) continue
    if (keyword.trim()) {
      const needle = keyword.trim().toLowerCase()
      const toolId = entry.item && WORKSHOP.tools.includes(entry.item.workshopTool) ? entry.item.workshopTool : ''
      const toolLabel = toolId ? t(`studio.workshop.tool.${toolId}`) : ''
      const haystack = [entry.item.rootPrompt, entry.item.prompt, toolLabel, entry.item.presetId, entry.item.jobId, key]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(needle)) continue
    }
    const time = Date.parse(entry.item.finishedAt || entry.item.createdAt || entry.item.mtime || '')
    groups[bucketOf(time, now)].push(entry)
  }

  const usedPresets = [...new Set(items.map((entry) => entry.item.presetId).filter(Boolean))]
  const visibleCount = BUCKETS.reduce((total, bucket) => total + groups[bucket].length, 0)
  const layoutSignature = `${columns}:${BUCKETS.map(bucket => groups[bucket].map(keyOf).join('\u0000')).join('\u0001')}:${selectionSignature}:${selecting}`
  useLayoutMotion(galleryRef, layoutSignature, '.ofs-gallery-card[data-motion-key], .ofs-gallery-picked-item[data-motion-key]')
  const canLoadMore = hasMore === true && typeof onLoadMore === 'function'

  /**
   * 底部分页脚：还有更早的记录时给「加载更多」，加载中禁用；全部取完给一行提示。
   * 分页脚只跟着有内容的画廊出现，空画廊与筛选无结果的空态不显示。
   */
  function renderFooter() {
    if (items.length === 0) return null
    return (
      <div className="ofs-gallery-foot">
        {canLoadMore ? (
          <button
            type="button"
            className="ofs-chip ofs-gallery-more"
            onClick={onLoadMore}
            disabled={loadingMore === true}
            aria-busy={loadingMore === true ? 'true' : undefined}
          >
            {t('studio.gallery.loadMore')}
          </button>
        ) : (
          <p className="ofs-gallery-all-loaded">{t('studio.gallery.allLoaded')}</p>
        )}
      </div>
    )
  }

  function togglePick(key) {
    setPicked((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]))
  }

  function exitSelect() {
    setSelecting(false)
    setPicked([])
    setConfirming(false)
    setConfirmKey('')
  }

  function enterSelect() {
    setConfirmKey('')
    setSelecting(true)
  }

  function clearFilters() {
    setKeyword('')
    setPresetFilter('')
    setFavoriteOnly(false)
    setCollectionFilter('')
    setConfirmKey('')
  }

  /** 筛选一换，画面里的卡片就换了一批：收起上膛态，别让确认按钮挂到另一张卡上。 */
  function changeKeyword(value) {
    setConfirmKey('')
    setKeyword(value)
  }

  function changePresetFilter(value) {
    setConfirmKey('')
    setPresetFilter(value)
  }

  function toggleFavoriteOnly() {
    setConfirmKey('')
    setFavoriteOnly((value) => !value)
  }

  /** 星标只切换收藏；批量选择时星标整颗收起，避免和「点卡片选中」抢同一次点击。 */
  function toggleFavorite(entry) {
    if (typeof onToggleFavorite !== 'function') return
    onToggleFavorite(keyOf(entry))
  }

  /** 单张删除直接执行乐观移除 + 5 秒撤销 Toast（Undo over Confirm）。 */
  function askDelete(entry) {
    void deleteEntry(entry)
  }

  function cancelDelete() {
    setConfirmKey('')
  }

  /**
   * 单张删除：卡片上第一次点「删除」只是进入确认态，再点「确认删除」才真删。
   * 请求在途时忽略重复点击，避免同一张图连发两次（第二次必然 not_found）。
   */
  async function deleteEntry(entry) {
    if (typeof onDelete !== 'function') return
    const key = keyOf(entry)
    if (!key || deletingRef.current.has(key)) return
    deletingRef.current.add(key)
    try {
      const result = await onDelete([key])
      // 失败（含网络中断）时保留确认态：卡片还在，用户可以就地点一次重试。
      if (!result) return
      if (Array.isArray(result.failed) && result.failed.length > 0) return
      setConfirmKey('')
      setPicked((prev) => prev.filter((item) => item !== key))
    } finally {
      deletingRef.current.delete(key)
    }
  }

  async function confirmDelete() {
    if (picked.length === 0) return
    const result = await onDelete(picked)
    // 删除失败时保留选择，方便用户重试或核对。
    if (result && Array.isArray(result.failed) && result.failed.length > 0) {
      setConfirming(false)
      return
    }
    exitSelect()
  }

  return (
    <section
      ref={galleryRef}
      className={visibleCount === 0 ? 'ofs-gallery is-empty' : 'ofs-gallery'}
      data-view-enter={viewEnter ? 'true' : undefined}
      onScroll={(event) => {
        if (event.target !== event.currentTarget) return
        viewStateRef.current = { ...viewStateRef.current, scrollTop: event.currentTarget.scrollTop }
        onViewStateChange?.(viewStateRef.current)
      }}
    >
      <div className="ofs-gallery-toolbar-wrap">
      <GalleryToolbar
        t={t}
        visibleCount={visibleCount}
        keyword={keyword}
        onKeywordChange={changeKeyword}
        usedPresets={usedPresets}
        presets={presets}
        presetFilter={presetFilter}
        onPresetFilterChange={changePresetFilter}
        presetNameOf={presetNameOf}
        favoriteOnly={favoriteOnly}
        onToggleFavoriteOnly={toggleFavoriteOnly}
        selecting={selecting}
        onEnterSelect={enterSelect}
        onExitSelect={exitSelect}
        picked={picked}
        confirming={confirming}
        onStartConfirmDelete={() => setConfirming(true)}
        onConfirmDelete={confirmDelete}
        onExport={copyPicked}
        copyState={copyState}
        onRefresh={onRefresh}
        hasItems={items.length > 0}
      />

      {items.length > 0 || (collections || []).length > 0 ? (
        <CollectionBar
          t={t}
          collections={collections}
          value={collectionFilter}
          onChange={setCollectionFilter}
          active={activeCollection}
          busy={collectionsBusy}
          onCreate={createCollection}
          onRename={onRenameCollection}
          onDelete={onDeleteCollection}
        />
      ) : null}

      {selecting && pickedEntries.length > 0 ? (
        <div className="ofs-gallery-picked" role="region" aria-label={t('studio.gallery.pickedTray')}>
          <div className="ofs-gallery-picked-list">
            {pickedEntries.map(entry => <button type="button" key={keyOf(entry)} className="ofs-gallery-picked-item" data-motion-key={`picked:${keyOf(entry)}`}
              aria-label={formatText(t('studio.gallery.unpick'), { name: entry.image.file || entry.item.prompt || keyOf(entry) })}
              onClick={() => togglePick(keyOf(entry))}>
              {entry.image.mediaType === 'video' ? <video src={`${entry.image.url}#t=0.1`} muted preload="metadata" />
                : (entry.image.mediaType === 'mesh3d' || entry.image.mediaType === 'spatial3dgs') ? (entry.image.previewUrl ? <img src={entry.image.previewUrl} alt="" /> : <Icon name="cube" size={24} />)
                  : <img src={entry.image.url} alt="" />}
              <span><Icon name="close" size={10} /></span>
            </button>)}
          </div>
          <div className="ofs-gallery-picked-actions">
            {activeCollection ? (
              <>
                <button type="button" className="ofs-chip" onClick={addPickedToCollection} disabled={collectionsBusy}>
                  {t('studio.gallery.collectionAdd')}
                </button>
                <button type="button" className="ofs-chip" onClick={removePickedFromCollection} disabled={collectionsBusy}>
                  {t('studio.gallery.collectionRemove')}
                </button>
              </>
            ) : (
              <span className="ofs-gallery-picked-hint">{t('studio.gallery.collectionPickFirst')}</span>
            )}
            <button type="button" className="ofs-chip" onClick={exportManifest}>
              <Icon name="download" size={12} />
              {t('studio.gallery.manifestExport')}
            </button>
            <button type="button" className="ofs-chip" onClick={exportZip}>
              <Icon name="download" size={12} />
              {t('studio.gallery.zipExport')}
            </button>
            <BatchWorkshopMenu t={t} paths={picked} />
          </div>
          <p className="ofs-gallery-picked-status" role="status">
            {copyState === 'copied' ? <Icon name="check" size={13} /> : null}
            {copyState === 'copied' ? formatText(t('studio.gallery.pathsCopied'), { count: picked.length })
              : collectionState === 'added' ? t('studio.toast.collectionAdded')
                : collectionState === 'removed' ? t('studio.toast.collectionRemoved')
                  : collectionState === 'exported' ? formatText(t('studio.toast.manifestExported'), { name: activeCollection?.name || 'selection' })
                    : collectionState === 'zipped' ? t('studio.gallery.zipExported')
                      : collectionState === 'failed' ? t('studio.gallery.copyFailed')
                        : t(copyState === 'failed' ? 'studio.gallery.copyFailed' : 'studio.gallery.pickedHint')}
          </p>
        </div>
      ) : null}
      </div>

      {loading && items.length === 0 ? (
        <div
          className="ofs-gallery-skeleton"
          style={{ '--ofs-gallery-cols': String(columns) }}
          aria-busy="true"
          aria-hidden="true"
        >
          {[1, 0.8, 1.25, 1, 0.75, 1.15, 1, 0.9].map((ratio, idx) => (
            <div className="ofs-gallery-skeleton-card" key={idx}>
              <div className="ofs-gallery-skeleton-media" style={{ aspectRatio: String(ratio) }} />
              <div className="ofs-gallery-skeleton-line" />
            </div>
          ))}
        </div>
      ) : visibleCount === 0 ? (
        <div className="ofs-gallery-empty">
          <span className="ofs-gallery-empty-icon" aria-hidden="true">
            <Icon name={items.length > 0 ? (activeCollection ? 'folder' : 'search') : 'image'} size={20} />
          </span>
          {items.length > 0 ? (
            <>
              <p>{activeCollection ? t('studio.gallery.collectionEmpty') : t('studio.gallery.noMatch')}</p>
              <div className="ofs-gallery-empty-actions">
                <button type="button" className="ofs-chip" onClick={clearFilters}>
                  {t('studio.gallery.clearFilters')}
                </button>
              </div>
            </>
          ) : (
            <p>{t('studio.gallery.empty')}</p>
          )}
        </div>
      ) : (
        <>
          {BUCKETS.map((bucket) => {
            const entries = groups[bucket]
            if (entries.length === 0) return null
            return (
              <section className="ofs-gallery-group" key={bucket}>
                <h4 className="ofs-gallery-group-title">
                  <span>{t(`studio.gallery.${bucket}`)}</span>
                  <span className="ofs-gallery-group-count">{entries.length}</span>
                </h4>
                {/* 每个时间分组各自按行优先分列，最新作品排在第一行最左侧。 */}
                <div className="ofs-gallery-wall">
                  {galleryColumns(entries, columns).map((column, colIndex) => (
                    <div className="ofs-gallery-col" key={colIndex}>
                      {column.map((entry, rowIndex) => {
                        const cardKey = keyOf(entry)
                        const staggerIndex = rowIndex * columns + colIndex
                        return (
                          <GalleryCard
                            key={cardKey}
                            t={t}
                            entry={entry}
                            cardKey={cardKey}
                            aspect={aspectOf(entry)}
                            staggerDelay={staggerOn ? `${Math.min(staggerIndex, 10) * 18}ms` : undefined}
                            selecting={selecting}
                            checked={picked.includes(cardKey)}
                            favorite={favoriteSet.has(cardKey)}
                            confirming={confirmKey === cardKey}
                            onTogglePick={togglePick}
                            onOpenStudio={openStudio}
                            onPreview={openPreview}
                            onRedraw={onRedraw}
                            onZoom={openPreview}
                            onToggleFavorite={toggleFavorite}
                            onAskDelete={askDelete}
                            onCancelDelete={cancelDelete}
                            onDelete={deleteEntry}
                          />
                        )
                      })}
                    </div>
                  ))}
                </div>
              </section>
            )
          })}
          {renderFooter()}
        </>
      )}
      {previewPresence.mounted && previewEntryRef.current ? (
        <Lightbox
          t={t}
          image={previewEntryRef.current.image}
          alt={previewEntryRef.current.item?.prompt || previewEntryRef.current.image.file || ''}
          exiting={previewPresence.exiting}
          onClose={() => setPreview(null)}
          onReference={() => { setPreview(null); onRedraw?.(previewEntryRef.current) }}
          returnFocusRef={previewOpenerRef}
          originRef={previewOriginRef}
        />
      ) : null}
    </section>
  )
}
