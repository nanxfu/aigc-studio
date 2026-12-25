/**
 * 灵感详情弹窗内的 LoRA / 底模（Checkpoint）海报微卡片与原位详情视图。
 *
 * 设计原则：
 *  - 只在作品详情弹窗打开后按 `modelVersionId` 懒加载海报与详情，24h 缓存去重；
 *  - 点击海报、标题或「详情」按钮在弹窗右侧栏原位切换，不叠第二层弹窗、不打断看图心流；
 *  - 严格复用作品的 `rating`（sfw/nsfw）区分域名与封面过滤，避免 SFW 作品挂出 NSFW 封面。
 */

import React from 'react'

import { splitTriggerWords } from '../../../shared/lora-card.js'
import { useInspirationResourceQuery } from '../../query/useInspirationQueries.ts'
import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'

function formatCompactCount(value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) return ''
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (num >= 1_000) return `${(num / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  return String(Math.round(num))
}

function buildFallbackPageUrl(versionId, rating) {
  const origin = rating === 'nsfw' ? 'https://civitai.red' : 'https://civitai.com'
  return `${origin}/models?modelVersionId=${encodeURIComponent(String(versionId))}`
}

function isLongTriggerWord(word) {
  if (typeof word !== 'string') return false
  if (word.length > 32) return true
  if (/[([（【{][^)\]}）】]*[,，]/.test(word)) return true
  if (/\.\s+\S/.test(word)) return true
  return false
}

function useCopyFeedback() {
  const [copiedKey, setCopiedKey] = React.useState('')
  const timerRef = React.useRef(0)

  React.useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current)
  }, [])

  const copy = React.useCallback((text, key = text) => {
    if (!text) return
    const run = async () => {
      try {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(text)
        }
        setCopiedKey(key)
        if (timerRef.current) window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => setCopiedKey(''), 1600)
      } catch {
        // 剪贴板不可用时静默忽略。
      }
    }
    void run()
  }, [])

  return { copiedKey, copy }
}

export function InspirationResourceCard({
  resource,
  kind = 'lora',
  rating = 'sfw',
  t,
  badge = null,
  actions = null,
  onOpenDetail,
}) {
  const versionId = String(resource?.modelVersionId || '')
  const { data: detail, isLoading } = useInspirationResourceQuery({
    versionId,
    rating: rating === 'nsfw' ? 'nsfw' : 'sfw',
    enabled: Boolean(versionId),
  })
  const [imgFailed, setImgFailed] = React.useState(false)
  const { copiedKey, copy } = useCopyFeedback()

  const posterUrl = !imgFailed ? detail?.posterUrl || '' : ''
  const title =
    resource?.modelName ||
    detail?.modelName ||
    resource?.name ||
    (kind === 'checkpoint' ? `Checkpoint #${versionId}` : `LoRA #${versionId}`)
  const versionName = resource?.versionName || detail?.versionName || ''
  const baseModel = resource?.baseModel || detail?.baseModel || ''
  const weight = kind === 'lora' && Number.isFinite(Number(resource?.weight))
    ? Number(resource.weight)
    : null
  const triggers = React.useMemo(() => {
    const base = Array.isArray(resource?.triggers) && resource.triggers.length > 0
      ? resource.triggers
      : (Array.isArray(detail?.trainedWords) ? detail.trainedWords : [])
    return splitTriggerWords(base, 3)
  }, [resource?.triggers, detail?.trainedWords])
  const pageUrl = detail?.pageUrl || buildFallbackPageUrl(versionId, rating)

  const handleOpen = () => {
    onOpenDetail?.({
      kind,
      resource,
      detail: detail || null,
    })
  }

  return (
    <div className={`ofs-inspire-res-card is-${kind}`}>
      <button
        type="button"
        className={`ofs-inspire-res-poster${isLoading && !posterUrl ? ' is-loading' : ''}`}
        onClick={handleOpen}
        aria-label={`${t('studio.inspire.resourceDetail')}: ${title}`}
        title={t('studio.inspire.resourceDetail')}
      >
        {posterUrl ? (
          <img
            src={posterUrl}
            alt={title}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
          />
        ) : (
          <span className="ofs-inspire-res-poster-fallback" aria-hidden="true">
            <Icon name={kind === 'checkpoint' ? 'cube' : 'sparkles'} size={15} />
            <span>{kind === 'checkpoint' ? 'CKPT' : 'LoRA'}</span>
          </span>
        )}
      </button>

      <div className="ofs-inspire-res-body">
        <div className="ofs-inspire-res-head">
          <button
            type="button"
            className="ofs-inspire-res-title"
            onClick={handleOpen}
            title={title}
          >
            {title}
          </button>
          {weight !== null ? (
            <span className="ofs-inspire-res-weight">
              {formatText(t('studio.inspire.resourceWeight'), { weight })}
            </span>
          ) : null}
        </div>

        {versionName || baseModel || badge ? (
          <div className="ofs-inspire-res-meta">
            {versionName ? (
              <span className="ofs-inspire-res-version" title={versionName}>
                {versionName}
              </span>
            ) : null}
            {baseModel ? (
              <span className="ofs-inspire-res-arch">{baseModel}</span>
            ) : null}
            {badge}
          </div>
        ) : null}

        {triggers.length > 0 ? (
          <div className="ofs-inspire-res-triggers">
            {triggers.map((word) => {
              const isCopied = copiedKey === word
              return (
                <button
                  key={word}
                  type="button"
                  className={`ofs-inspire-res-trigger${isCopied ? ' is-copied' : ''}`}
                  onClick={() => copy(word, word)}
                  title={word}
                >
                  {isCopied ? <Icon name="check" size={10} /> : null}
                  <span>{isCopied ? t('studio.inspire.resourceCopied') : word}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        <div className="ofs-inspire-res-actions">
          {actions}
          <button
            type="button"
            className="ofs-inspire-res-detail-btn"
            onClick={handleOpen}
          >
            <span>{t('studio.inspire.resourceDetail')}</span>
            <Icon name="chevronRight" size={11} />
          </button>
          <a
            className="ofs-inspire-res-ext"
            href={pageUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t('studio.inspire.resourceOpenSource')}
            title={t('studio.inspire.resourceOpenSource')}
          >
            <Icon name="globe" size={12} />
          </a>
        </div>
      </div>
    </div>
  )
}

export function InspirationResourceDetailView({
  target,
  rating = 'sfw',
  t,
  onBack,
  actions = null,
  statusNode = null,
}) {
  const { kind = 'lora', resource } = target || {}
  const versionId = String(resource?.modelVersionId || '')
  const { data: detail, isLoading, isError } = useInspirationResourceQuery({
    versionId,
    rating: rating === 'nsfw' ? 'nsfw' : 'sfw',
    enabled: Boolean(versionId),
  })
  const [activeImageIndex, setActiveImageIndex] = React.useState(0)
  const [brokenGallery, setBrokenGallery] = React.useState(() => new Set())
  const { copiedKey, copy } = useCopyFeedback()

  React.useEffect(() => {
    setActiveImageIndex(0)
    setBrokenGallery(new Set())
  }, [versionId])

  const effectiveDetail = detail || target?.detail || null
  const title =
    effectiveDetail?.modelName ||
    resource?.modelName ||
    resource?.name ||
    (kind === 'checkpoint' ? `Checkpoint #${versionId}` : `LoRA #${versionId}`)
  const versionName = effectiveDetail?.versionName || resource?.versionName || ''
  const baseModel = effectiveDetail?.baseModel || resource?.baseModel || ''
  const typeLabel = effectiveDetail?.type || (kind === 'checkpoint' ? 'Checkpoint' : 'LoRA')
  const author = effectiveDetail?.author || ''
  const weight = kind === 'lora' && Number.isFinite(Number(resource?.weight))
    ? Number(resource.weight)
    : null
  const pageUrl = effectiveDetail?.pageUrl || buildFallbackPageUrl(versionId, rating)
  const gallery = React.useMemo(
    () => (Array.isArray(effectiveDetail?.gallery) ? effectiveDetail.gallery : []),
    [effectiveDetail?.gallery],
  )
  const activeImage = gallery[activeImageIndex] || null
  const triggers = React.useMemo(() => {
    return splitTriggerWords([
      ...(Array.isArray(effectiveDetail?.trainedWords) ? effectiveDetail.trainedWords : []),
      ...(Array.isArray(resource?.triggers) ? resource.triggers : []),
    ])
  }, [effectiveDetail?.trainedWords, resource?.triggers])
  const useTriggerRows = React.useMemo(
    () => triggers.some(isLongTriggerWord),
    [triggers],
  )

  const stats = effectiveDetail?.stats || {}
  const statItems = [
    stats.downloads !== null && stats.downloads !== undefined
      ? { label: t('studio.inspire.resourceDownloads'), value: formatCompactCount(stats.downloads) }
      : null,
    stats.favorites !== null && stats.favorites !== undefined
      ? { label: t('studio.inspire.resourceFavorites'), value: formatCompactCount(stats.favorites) }
      : null,
    stats.rating !== null && stats.rating !== undefined
      ? { label: t('studio.inspire.resourceRating'), value: String(stats.rating) }
      : null,
  ].filter(Boolean)

  const publishedDate = effectiveDetail?.publishedAt
    ? effectiveDetail.publishedAt.slice(0, 10)
    : ''

  return (
    <div className="ofs-inspire-res-detail">
      <div className="ofs-inspire-res-detail-nav">
        <button type="button" className="ofs-inspire-res-back-btn" onClick={onBack}>
          <Icon name="chevronLeft" size={14} />
          <span>{t('studio.inspire.resourceBack')}</span>
        </button>
        <a
          className="ofs-inspire-res-open-link"
          href={pageUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Icon name="globe" size={12} />
          <span>{t('studio.inspire.resourceOpenSource')}</span>
        </a>
      </div>

      <div className="ofs-inspire-res-detail-scroll">
        <div className="ofs-inspire-res-gallery">
          {gallery.length > 0 && activeImage && !brokenGallery.has(activeImageIndex) ? (
            <div className="ofs-inspire-res-gallery-main">
              <img
                src={activeImage.previewUrl || activeImage.thumbUrl}
                alt={title}
                referrerPolicy="no-referrer"
                onError={() => {
                  setBrokenGallery((prev) => {
                    const next = new Set(prev)
                    next.add(activeImageIndex)
                    return next
                  })
                }}
              />
              {activeImage.sampler || activeImage.steps || activeImage.cfgScale ? (
                <div className="ofs-inspire-res-gallery-meta">
                  {activeImage.sampler ? <span>{activeImage.sampler}</span> : null}
                  {activeImage.steps ? <span>{activeImage.steps} steps</span> : null}
                  {activeImage.cfgScale ? <span>CFG {activeImage.cfgScale}</span> : null}
                </div>
              ) : null}
            </div>
          ) : (
            <div className={`ofs-inspire-res-gallery-empty${isLoading ? ' is-loading' : ''}`}>
              <Icon name={kind === 'checkpoint' ? 'cube' : 'image'} size={22} />
              <span>
                {t(
                  isLoading
                    ? 'studio.inspire.resourceLoading'
                    : isError
                      ? 'studio.inspire.resourceLoadFailed'
                      : 'studio.inspire.resourceNoPoster',
                )}
              </span>
            </div>
          )}

          {gallery.length > 1 ? (
            <div className="ofs-inspire-res-gallery-strip" role="listbox" aria-label={t('studio.inspire.resourceGallery')}>
              {gallery.map((img, idx) => (
                <button
                  key={`${img.thumbUrl}:${idx}`}
                  type="button"
                  role="option"
                  aria-selected={idx === activeImageIndex}
                  className={`ofs-inspire-res-thumb-btn${idx === activeImageIndex ? ' is-active' : ''}`}
                  onClick={() => setActiveImageIndex(idx)}
                >
                  <img
                    src={img.thumbUrl}
                    alt={`${title} #${idx + 1}`}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                  />
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="ofs-inspire-res-detail-head">
          <h3 className="ofs-inspire-res-detail-title">{title}</h3>
          <div className="ofs-inspire-modal-badges">
            <span className="ofs-inspire-badge is-primary">{typeLabel}</span>
            {baseModel ? <span className="ofs-inspire-badge">{baseModel}</span> : null}
            {versionName ? <span className="ofs-inspire-badge">{versionName}</span> : null}
            {weight !== null ? (
              <span className="ofs-inspire-badge">
                {formatText(t('studio.inspire.resourceWeight'), { weight })}
              </span>
            ) : null}
          </div>
          {author || publishedDate ? (
            <p className="ofs-inspire-res-detail-sub">
              {author ? `@${author}` : ''}
              {author && publishedDate ? ' · ' : ''}
              {publishedDate}
            </p>
          ) : null}
        </div>

        {statItems.length > 0 ? (
          <div className="ofs-inspire-res-stats">
            {statItems.map((entry) => (
              <div key={entry.label} className="ofs-inspire-res-stat">
                <strong>{entry.value}</strong>
                <span>{entry.label}</span>
              </div>
            ))}
          </div>
        ) : null}

        {triggers.length > 0 ? (
          <div className="ofs-inspire-modal-block">
            <div className="ofs-inspire-modal-block-head">
              <span>{t('studio.inspire.resourceTriggers')}</span>
              <button
                type="button"
                className={`ofs-inspire-copy-btn${copiedKey === '__all__' ? ' is-copied' : ''}`}
                onClick={() => copy(triggers.join(', '), '__all__')}
              >
                <Icon name={copiedKey === '__all__' ? 'check' : 'copy'} size={12} />
                <span>
                  {t(
                    copiedKey === '__all__'
                      ? 'studio.inspire.resourceCopied'
                      : 'studio.inspire.resourceCopyTriggers',
                  )}
                </span>
              </button>
            </div>
            {useTriggerRows ? (
              <div className="ofs-inspire-res-trigger-list">
                {triggers.map((word) => {
                  const isCopied = copiedKey === word
                  const copiedLabel = t('studio.inspire.resourceCopied')
                  return (
                    <button
                      key={word}
                      type="button"
                      className={`ofs-inspire-res-trigger-row${isCopied ? ' is-copied' : ''}`}
                      onClick={() => copy(word, word)}
                      title={isCopied ? copiedLabel : word}
                      aria-label={isCopied ? `${word} (${copiedLabel})` : word}
                    >
                      <span className="ofs-inspire-res-trigger-row-text">{word}</span>
                      <span className="ofs-inspire-res-trigger-row-icon" aria-hidden="true">
                        <Icon name={isCopied ? 'check' : 'copy'} size={12} />
                      </span>
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="ofs-inspire-res-triggers is-expanded">
                {triggers.map((word) => {
                  const isCopied = copiedKey === word
                  return (
                    <button
                      key={word}
                      type="button"
                      className={`ofs-inspire-res-trigger${isCopied ? ' is-copied' : ''}`}
                      onClick={() => copy(word, word)}
                      title={word}
                    >
                      {isCopied ? <Icon name="check" size={10} /> : null}
                      <span>{isCopied ? t('studio.inspire.resourceCopied') : word}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        ) : null}

        {effectiveDetail?.description ? (
          <div className="ofs-inspire-modal-block">
            <div className="ofs-inspire-modal-block-head">
              <span>{t('studio.inspire.resourceDescription')}</span>
            </div>
            <p className="ofs-inspire-res-desc">{effectiveDetail.description}</p>
          </div>
        ) : null}

        {statusNode}
      </div>

      {actions ? (
        <div className="ofs-inspire-modal-actions ofs-inspire-res-detail-actions">
          {actions}
        </div>
      ) : null}
    </div>
  )
}
