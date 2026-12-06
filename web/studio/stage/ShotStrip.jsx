/**
 * Shot Studio 底部镜头接力条（Phase 2）。
 *
 * 定位：单镜头生成与多镜头接力台（不做多轨剪辑时间轴）。
 * 能力：
 *  - 从当前视频尾帧一键续写下一段（Extend）；
 *  - 收集/加入多段视频，支持点击预览、左右调序、单段重抽、移除；
 *  - 连续预览（Sequential Playback）与一键 FFmpeg 无损拼接导出完整 MP4。
 */

import React from 'react'

import { formatText } from '../../logic/format.js'
import { totalShotDuration } from '../../logic/shotStrip.js'
import { Icon } from '../icons.jsx'

export function ShotStrip({
  t,
  shots,
  activePath,
  currentInStrip,
  sequentialPlaying,
  extendBusy,
  concatBusy,
  onExtend,
  onAddCurrent,
  onSelectShot,
  onMoveShot,
  onRemoveShot,
  onRerollShot,
  onToggleSequential,
  onConcat,
}) {
  const list = Array.isArray(shots) ? shots : []
  const durationSum = totalShotDuration(list)
  const canMulti = list.length >= 2

  return (
    <div className="ofs-shot-strip" role="region" aria-label={t('studio.video.shotStripTitle')}>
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
          <button
            type="button"
            className="ofs-shot-btn is-primary"
            disabled={extendBusy || concatBusy}
            aria-busy={extendBusy ? 'true' : undefined}
            title={t('studio.video.extendHint')}
            onClick={onExtend}
          >
            <Icon name="sparkles" size={13} />
            {extendBusy ? t('studio.video.extending') : t('studio.video.extend')}
          </button>
          {!currentInStrip ? (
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
          {canMulti ? (
            <>
              <button
                type="button"
                className={sequentialPlaying ? 'ofs-shot-btn is-on' : 'ofs-shot-btn'}
                disabled={concatBusy}
                onClick={onToggleSequential}
              >
                <Icon name="film" size={13} />
                {sequentialPlaying ? t('studio.video.stopPreview') : t('studio.video.previewAll')}
              </button>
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
            </>
          ) : null}
        </div>
      </div>

      {list.length > 0 ? (
        <div className="ofs-shot-strip-list" role="list">
          {list.map((shot, index) => {
            const isActive = shot.path === activePath
            return (
              <div
                key={shot.path}
                role="listitem"
                className={isActive ? 'ofs-shot-card is-active' : 'ofs-shot-card'}
              >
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
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
