/**
 * Shot Studio 底部镜头接力条（Phase 2）。
 *
 * 定位：单镜头生成与多镜头接力台（不做多轨剪辑时间轴）。
 * 能力：
 *  - 从当前视频尾帧一键续写下一段（Extend）；
 *  - 收集/加入多段视频，支持点击预览、左右调序、单段重抽、移除；
 *  - 连续预览（Sequential Playback）与一键 FFmpeg 无损拼接导出完整 MP4。
 *
 * 自解释：0 / 1 / 2+ 段各有明确提示；1 段时用虚线槽位直接给出下一步；
 * 续写草稿存在时末尾追加「草稿中」虚拟卡片，切回原视频后仍可一键返回草稿。
 */

import { formatText } from '../../logic/format.js'
import { draftShotOf, nextShotNumber, shotStripPhaseOf, totalShotDuration } from '../../logic/shotStrip.js'
import { Icon } from '../icons.jsx'

export function ShotStrip({
  t,
  shots,
  activePath,
  currentInStrip,
  sequentialPlaying,
  extendBusy,
  concatBusy,
  draft = null,
  // 'draft'：当前正在编辑续写草稿，接力条只做分镜链展示与出口，不给「再续写一段」。
  mode = 'view',
  onExtend,
  onAddCurrent,
  onSelectShot,
  onMoveShot,
  onRemoveShot,
  onRerollShot,
  onOpenDraft,
  onDismissDraft,
  onToggleSequential,
  onConcat,
}) {
  const list = Array.isArray(shots) ? shots : []
  const durationSum = totalShotDuration(list)
  const phase = shotStripPhaseOf(list)
  const canMulti = phase === 'multi'
  const nextNumber = nextShotNumber(list)
  const moveEnabled = list.length >= 2
  const draftCard = draftShotOf({
    index: draft?.number ?? draft?.index,
    url: draft?.url || '',
    status: draft?.status,
  })
  const isDraftMode = mode === 'draft'
  const extendLabel = phase === 'multi' ? t('studio.video.extend') : t('studio.video.extendNext')
  const metaHint = phase === 'multi'
    ? ''
    : phase === 'single'
      ? t('studio.video.stripUnlockHint')
      : ''

  return (
    <div
      className={`ofs-shot-strip is-${phase}`}
      role="region"
      aria-label={t('studio.video.shotStripTitle')}
    >
      <div className="ofs-shot-strip-head">
        <div className="ofs-shot-strip-title">
          <Icon name="film" size={14} />
          <span>{t('studio.video.shotStripTitle')}</span>
          {list.length > 0 ? (
            <span className="ofs-shot-strip-meta">
              {formatText(t('studio.video.shotStripCount'), { count: list.length })}
              {durationSum !== null ? ` · ${formatText(t('studio.video.seconds'), { seconds: durationSum })}` : ''}
            </span>
          ) : null}
        </div>
        <div className="ofs-shot-strip-actions">
          {!isDraftMode ? (
            draftCard ? (
              <button
                type="button"
                className="ofs-shot-btn is-primary"
                disabled={concatBusy}
                onClick={onOpenDraft}
              >
                <Icon name="sparkles" size={13} />
                {formatText(t('studio.video.resumeDraft'), { n: draftCard.index })}
              </button>
            ) : (
              <button
                type="button"
                className="ofs-shot-btn is-primary"
                disabled={extendBusy || concatBusy}
                aria-busy={extendBusy ? 'true' : undefined}
                title={t('studio.video.extendHint')}
                onClick={onExtend}
              >
                <Icon name="sparkles" size={13} />
                {extendBusy ? t('studio.video.extending') : extendLabel}
              </button>
            )
          ) : null}
          {!isDraftMode && !currentInStrip ? (
            <button
              type="button"
              className="ofs-shot-btn"
              disabled={concatBusy}
              onClick={onAddCurrent}
            >
              <Icon name="plus" size={13} />
              {t('studio.video.addToStrip')}
            </button>
          ) : null}
          {canMulti && !isDraftMode ? (
            <button
              type="button"
              className={sequentialPlaying ? 'ofs-shot-btn is-on' : 'ofs-shot-btn'}
              disabled={concatBusy}
              onClick={onToggleSequential}
            >
              <Icon name="film" size={13} />
              {sequentialPlaying ? t('studio.video.stopPreview') : t('studio.video.previewAll')}
            </button>
          ) : null}
          {canMulti ? (
            <button
              type="button"
              className="ofs-shot-btn"
              disabled={concatBusy}
              aria-busy={concatBusy ? 'true' : undefined}
              title={t('studio.video.concatHint')}
              onClick={onConcat}
            >
              <Icon name="download" size={13} />
              {concatBusy ? t('studio.video.concating') : t('studio.video.concatExport')}
            </button>
          ) : null}
        </div>
      </div>

      {phase === 'empty' ? (
        <p className="ofs-shot-strip-intro">{t('studio.video.stripIntro')}</p>
      ) : null}

      {list.length > 0 || draftCard ? (
        <div className="ofs-shot-strip-list" role="list">
          {list.map((shot, index) => {
            const isActive = shot.path === activePath
            return (
              <div
                key={shot.path}
                role="listitem"
                className="ofs-shot-chain-item"
              >
                {index > 0 ? (
                  <span className="ofs-shot-arrow" aria-hidden="true">→</span>
                ) : null}
                <div className={isActive ? 'ofs-shot-card is-active' : 'ofs-shot-card'}>
                <button
                  type="button"
                  className="ofs-shot-thumb-btn"
                  title={shot.prompt || `#${index + 1}`}
                  onClick={() => onSelectShot(shot)}
                >
                  <video src={`${shot.url}#t=0.1`} muted preload="metadata" className="ofs-shot-thumb" />
                  <span className="ofs-shot-index">#{index + 1}</span>
                  {shot.duration ? (
                    <span className="ofs-shot-dur">
                      {formatText(t('studio.video.seconds'), { seconds: shot.duration })}
                    </span>
                  ) : null}
                </button>
                <div className="ofs-shot-card-controls">
                  {moveEnabled ? (
                    <>
                      <button
                        type="button"
                        className="ofs-shot-mini"
                        disabled={index === 0 || concatBusy}
                        title={t('studio.video.moveLeft')}
                        aria-label={t('studio.video.moveLeft')}
                        onClick={() => onMoveShot(index, index - 1)}
                      >
                        ←
                      </button>
                      <button
                        type="button"
                        className="ofs-shot-mini"
                        disabled={index === list.length - 1 || concatBusy}
                        title={t('studio.video.moveRight')}
                        aria-label={t('studio.video.moveRight')}
                        onClick={() => onMoveShot(index, index + 1)}
                      >
                        →
                      </button>
                    </>
                  ) : null}
                  {onRerollShot ? (
                    <button
                      type="button"
                      className="ofs-shot-mini"
                      disabled={concatBusy}
                      title={t('studio.action.reroll')}
                      aria-label={t('studio.action.reroll')}
                      onClick={() => onRerollShot(shot)}
                    >
                      <Icon name="reroll" size={11} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="ofs-shot-mini"
                    disabled={concatBusy}
                    title={t('studio.video.removeShot')}
                    aria-label={t('studio.video.removeShot')}
                    onClick={() => onRemoveShot(shot.path)}
                  >
                    ×
                  </button>
                </div>
                </div>
              </div>
            )
          })}

          {draftCard ? (
            <div role="listitem" className="ofs-shot-chain-item">
              {list.length > 0 ? (
                <span className="ofs-shot-arrow" aria-hidden="true">→</span>
              ) : null}
              <div className="ofs-shot-card is-draft" data-status={draftCard.status}>
                <button
                  type="button"
                  className="ofs-shot-thumb-btn"
                  title={t('studio.video.draftCardOpen')}
                  onClick={onOpenDraft}
                >
                  <img src={draftCard.url} alt="" className="ofs-shot-thumb" draggable={false} />
                  <span className="ofs-shot-index">#{draftCard.index}</span>
                  <span className="ofs-shot-draft-badge">
                    {t(draftCard.status === 'generating' ? 'studio.video.draftGenerating' : 'studio.video.draftBadge')}
                  </span>
                </button>
                <div className="ofs-shot-card-controls is-draft">
                  <button type="button" className="ofs-shot-mini is-wide" onClick={onOpenDraft}>
                    {t(isDraftMode ? 'studio.video.draftCardEditing' : 'studio.video.draftCardOpen')}
                  </button>
                  {isDraftMode ? null : (
                    <button
                      type="button"
                      className="ofs-shot-mini"
                      title={t('studio.video.draftCardDismiss')}
                      aria-label={t('studio.video.draftCardDismiss')}
                      onClick={onDismissDraft}
                    >
                      ×
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : phase === 'single' && !isDraftMode ? (
            <div className="ofs-shot-chain-item">
              <span className="ofs-shot-arrow" aria-hidden="true">→</span>
              <button
                type="button"
                className="ofs-shot-slot"
                disabled={extendBusy || concatBusy}
                onClick={onExtend}
              >
                <Icon name="plus" size={15} />
                <span>{formatText(t('studio.video.stripSlotNext'), { n: nextNumber })}</span>
                <span className="ofs-shot-slot-sub">{t('studio.video.stripSlotHint')}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {metaHint ? <p className="ofs-shot-strip-hint">{metaHint}</p> : null}
    </div>
  )
}
