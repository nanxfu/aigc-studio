/**
 * 作品库单张卡片：主缩略图按钮、星标收藏、悬停快捷操作与底部元信息。
 *
 * 键盘焦点只落到主图片按钮（`.ofs-gallery-media`）和独立操作按钮，
 * 底部文案区使用点击容器而非重复相邻 button，避免同一张卡占两个 Tab 焦点位。
 *
 * 阶段十五 Phase A1（§2.3 / §6.1.9）动作收敛：画廊不直接盲发后台生图请求。
 *  - 主点击：留在作品库就地预览；「在工作台打开」才进入创作并回填参数。
 *  - 「重绘编辑」：一步进入局部重绘（`onRedraw`，组合层调 `openImageTool('inpaint')`）；
 *  - 「查看大图」：`onZoom`；收藏是图片上方的独立星标；删除仍走二次确认。
 * 原来的「带回参数」「生成变体」已下线（回填由点胶片条 / 打开作品完成，重新生成在舞台动作坞）。
 *
 * 删除是破坏性动作：第一次点击只把按钮切成「确认删除」，再点一次才真删；
 * 移出卡片或点「取消」都会收起确认态。确认按钮沿用同一个 key，键盘焦点不会丢。
 */

import React from 'react'

import { WORKSHOP } from '../../../shared/contract.js'
import { Icon } from '../icons.jsx'
import { formatText } from '../../logic/format.js'
import { providerLabelOf } from '../../logic/status.js'
import { prefetchImageUrl } from '../prefetch.js'
import { captureWorkMotion } from '../workMotion.js'
import { loraMetaTextOf } from '../../logic/loraDisplay.js'

export function GalleryCard({
  t,
  entry,
  cardKey,
  aspect,
  staggerDelay,
  selecting,
  checked,
  favorite,
  confirming,
  onTogglePick,
  onOpenStudio,
  onPreview,
  onRedraw,
  onZoom,
  onToggleFavorite,
  onAskDelete,
  onCancelDelete,
  onDelete,
}) {
  const item = entry && entry.item ? entry.item : {}
  const isMesh3d = entry.image.mediaType === 'mesh3d' || entry.image.mediaType === 'spatial3dgs'
  const isSpatial3dgs = entry.image.mediaType === 'spatial3dgs'
  const prompt = item.prompt || ''
  const isWorkshop = Boolean(item.workshop === true || (typeof item.workshopTool === 'string' && item.workshopTool.trim() !== ''))
  const toolId = isWorkshop && WORKSHOP.tools.includes(item.workshopTool) ? item.workshopTool : ''
  const workshopLabel = isWorkshop
    ? (toolId ? t(`studio.workshop.tool.${toolId}`) : t('studio.filmstrip.versionKind.workshop'))
    : ''
  const rootPrompt = typeof item.rootPrompt === 'string' ? item.rootPrompt.trim() : ''
  const caption = isWorkshop ? (rootPrompt || workshopLabel) : (prompt || '—')
  const channelCount = isWorkshop && Array.isArray(item.channels) ? item.channels.length : 0
  const loraMeta = loraMetaTextOf(t, item.params?.lora)
  const favoriteLabel = favorite ? t('studio.action.favorited') : t('studio.action.favorite')
  const cardRef = React.useRef(null)
  const originOf = (event) => {
    const element = cardRef.current?.querySelector('.ofs-gallery-media img')
    return { element, opener: event?.currentTarget?.tagName === 'BUTTON'
      ? event.currentTarget : cardRef.current?.querySelector('.ofs-gallery-media') }
  }
  const rememberImage = () => captureWorkMotion(entry.image.path || entry.image.url, originOf().element)
  const openOrPick = (event) => (selecting ? onTogglePick(cardKey) : (onPreview || onOpenStudio)(entry, originOf(event)))
  const deleteLabel = confirming ? t('studio.gallery.confirmDelete') : t('studio.gallery.delete')
  const [starPop, setStarPop] = React.useState(false)
  const starTimerRef = React.useRef(null)
  React.useEffect(() => () => {
    if (starTimerRef.current) clearTimeout(starTimerRef.current)
  }, [])

  // 确认态是「临时武装」：指针离开卡片就自动收起，避免下次滑过时误删。
  return (
    <div
      ref={cardRef}
      data-motion-key={cardKey}
      className={checked ? 'ofs-gallery-card is-picked' : 'ofs-gallery-card'}
      data-enter={staggerDelay ? 'true' : undefined}
      style={staggerDelay ? { '--ofs-stagger': staggerDelay } : undefined}
      onMouseLeave={confirming ? () => onCancelDelete(entry) : undefined}
    >
      <div className="ofs-gallery-stage">
        <button
          type="button"
          className="ofs-gallery-media"
          style={aspect ? { aspectRatio: aspect } : undefined}
          title={caption !== '—' ? caption : cardKey}
          aria-pressed={selecting ? checked : undefined}
          onPointerEnter={() => {
            if (entry.image.mediaType !== 'video') prefetchImageUrl(entry.image.previewUrl || entry.image.url)
          }}
          onFocus={() => {
            if (entry.image.mediaType !== 'video') prefetchImageUrl(entry.image.previewUrl || entry.image.url)
          }}
          onClick={openOrPick}
        >
          {isMesh3d ? (
            <span className="ofs-mesh3d-thumb">{entry.image.previewUrl ? <img src={entry.image.previewUrl} alt={t(isSpatial3dgs ? 'studio.spatial3dgs.badge' : 'studio.mesh3d.convert')} loading="lazy" decoding="async" /> : <Icon name="cube" size={36} />}<span className="ofs-mesh3d-thumb-badge">{isSpatial3dgs ? '3DGS' : '3D'}</span></span>
          ) : entry.image.mediaType === 'video' ? (
            <video
              className="ofs-gallery-video"
              src={`${entry.image.url}#t=0.1`}
              muted
              playsInline
              preload="metadata"
              aria-label={prompt || entry.image.file || t('studio.image.alt')}
            />
          ) : toolId === 'tile' ? (
            <span
              className="ofs-gallery-tile-thumb"
              style={{ backgroundImage: `url("${entry.image.url}")` }}
            >
              <img src={entry.image.url} alt={caption !== '—' ? caption : (entry.image.file || t('studio.image.alt'))} loading="lazy" decoding="async" draggable={false} />
            </span>
          ) : (
            <img src={entry.image.url} alt={caption !== '—' ? caption : (entry.image.file || t('studio.image.alt'))} loading="lazy" decoding="async" draggable={false} />
          )}
          {selecting ? (
            <span className={checked ? 'ofs-gallery-pick is-on' : 'ofs-gallery-pick'} aria-hidden="true">
              {checked ? <Icon name="check" size={11} /> : null}
            </span>
          ) : null}
        </button>

        {/* 星标是图片上方的独立按钮：只切换收藏，不连带打开大图。 */}
        {selecting ? null : (
          <button
            type="button"
            className={favorite ? 'ofs-gallery-star is-on' : 'ofs-gallery-star'}
            data-just-starred={starPop ? 'true' : undefined}
            aria-pressed={favorite}
            aria-label={favoriteLabel}
            title={favoriteLabel}
            onClick={(event) => {
              // 虽然和图片按钮是兄弟节点，仍显式阻止冒泡，避免将来外包一层可点区域后误触。
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              if (!favorite) {
                setStarPop(true)
                if (starTimerRef.current) clearTimeout(starTimerRef.current)
                starTimerRef.current = setTimeout(() => setStarPop(false), 420)
              } else {
                setStarPop(false)
              }
              onToggleFavorite(entry)
            }}
          >
            <Icon name={favorite ? 'starFilled' : 'star'} size={12} />
          </button>
        )}

        {selecting ? null : (
          <div className={confirming ? 'ofs-gallery-hover is-confirming' : 'ofs-gallery-hover'}>
            {confirming ? null : (
              <>
                {/* 明确进入工作台，不与主图片的就地预览混用。 */}
                <button key="open" type="button" className="ofs-gallery-action" onClick={() => { rememberImage(); onOpenStudio(entry) }}>
                  <Icon name="focus" size={12} />
                  {t('studio.action.openStudio')}
                </button>
                {/* 重绘编辑：把这张作品设为底图，一步进入局部涂抹。 */}
                {!isMesh3d ? <button key="redraw" type="button" className="ofs-gallery-action" onClick={() => { rememberImage(); onRedraw(entry) }}>
                  <Icon name="image" size={12} />
                  {t('studio.action.redraw')}
                </button> : null}
                {!isMesh3d ? <button key="zoom" type="button" className="ofs-gallery-action" onClick={(event) => onZoom(entry, originOf(event))}>
                  <Icon name="expand" size={12} />
                  {t('studio.gallery.open')}
                </button> : null}
              </>
            )}
            {/* 破坏性动作单独一档：常态淡红描边，确认态实心红并把其余动作收起，减少误点。
                「取消」排在确认之后、正好压住原来「删除」的位置，习惯性双击只会点到取消。 */}
            <button
              key="delete"
              type="button"
              className={confirming ? 'ofs-gallery-action is-danger is-confirming' : 'ofs-gallery-action is-danger'}
              onClick={() => (confirming ? onDelete(entry) : onAskDelete(entry))}
            >
              <Icon name="trash" size={12} />
              {deleteLabel}
            </button>
            {confirming ? (
              <button key="cancel" type="button" className="ofs-gallery-action" onClick={() => onCancelDelete(entry)}>
                {t('studio.gallery.cancel')}
              </button>
            ) : null}
          </div>
        )}
      </div>

      <button type="button" className="ofs-gallery-body" onClick={openOrPick}>
        <span className="ofs-gallery-caption">{caption}</span>
        <span className="ofs-gallery-tags">
          {isWorkshop ? (
            <>
              <em>{workshopLabel}</em>
              {channelCount > 0 ? (
                <span>{formatText(t('studio.filmstrip.workshopChannels'), { count: channelCount })}</span>
              ) : null}
            </>
          ) : (
            <>
              {item.presetId || item.provider ? (
                <em>
                  {item.presetId || ''}
                  {item.provider ? `${item.presetId ? ' · ' : ''}${providerLabelOf(t, item.provider)}` : ''}
                </em>
              ) : null}
              {item.precision ? (
                <span className="ofs-gallery-precision" title={item.quantizationScheme || ''}>
                  {item.precision}
                </span>
              ) : null}
              {loraMeta ? <span className="ofs-gallery-lora" title={`${t('studio.meta.lora')} · ${loraMeta}`}>{t('studio.meta.lora')} · {loraMeta}</span> : null}
              {entry.image.seed != null ? <span>#{entry.image.seed}</span> : null}
            </>
          )}
        </span>
      </button>
    </div>
  )
}
