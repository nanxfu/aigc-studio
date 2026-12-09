/**
 * 视频草稿舞台：首帧已锁定、还没开始生成时的取景框内容。
 *
 * 两处入口共用：
 *  - 接力条「从尾帧续写」：锁入上一段尾帧，顶部交代「续写第 N 段 · 首帧取自 #N-1 尾帧」；
 *  - 作品动作坞「转视频」：锁入当前图片，顶部交代「图生视频草稿 · 首帧已锁定」。
 *
 * 为什么要有这一层：生成前草稿舞台若退回灵感墙，刚锁定的首帧、刚加入接力条的上一段
 * 都会从视野里消失，只剩一条 toast。这里把「锁定了什么、现在在哪一步、下一步做什么」
 * 全部摆在取景框里，按钮直接给出口。
 */

import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'

/**
 * @param {object} props
 * @param {(key: string, vars?: Record<string, unknown>) => string} props.t
 * @param {{ firstFrame: {url: string, name: string} | null, lastFrame: {url: string, name: string} | null }} props.frames
 * @param {string} props.modeLabel 顶部左侧的取景框模式（首帧 / 首尾帧 / 文生视频）
 * @param {string} props.specHud 顶部右侧的规格读数
 * @param {{ number: number, fromShot: number } | null} props.continuation 续写上下文；null 表示「转视频」
 * @param {boolean} props.executing 已提交、正在出片
 * @param {() => void} props.onBackToShot 回到上一段预览（仅续写有）
 * @param {() => void} props.onFocusPrompt 把焦点交回左侧提示词输入框
 * @param {() => void} props.onOpenShotStrip 回到接力条 / 上一段预览的通用入口
 * @param {boolean} props.backAvailable 接力条里是否有上一段可回
 * @param {number} [props.backShotNumber] 接力条最后一段的段号（非续写态回看时使用）
 */
export function VideoDraftStage({
  t,
  frames,
  modeLabel,
  specHud,
  continuation,
  executing,
  onBackToShot,
  onFocusPrompt,
  onOpenShotStrip,
  backAvailable,
  backShotNumber = 0,
}) {
  const firstFrame = frames && frames.firstFrame ? frames.firstFrame : null
  const lastFrame = frames && frames.lastFrame ? frames.lastFrame : null
  const isContinuation = Boolean(continuation && continuation.number >= 2)
  const contextLabel = isContinuation
    ? formatText(t('studio.video.continueContext'), {
        n: continuation.number,
        from: continuation.fromShot,
      })
    : t('studio.video.i2vDraftContext')
  const nextHint = isContinuation
    ? formatText(t('studio.video.continueNextHint'), { from: continuation.fromShot })
    : t('studio.video.i2vDraftNextHint')
  const frameBadge = lastFrame
    ? t('studio.video.draftFramesFirstLast')
    : t('studio.video.draftFramesFirst')

  return (
    <div className="ofs-video-draft-stage">
      {firstFrame ? (
        <div className="ofs-video-draft-media" aria-hidden={executing ? 'true' : undefined}>
          <img
            className="ofs-video-draft-backdrop"
            src={firstFrame.url}
            alt=""
            aria-hidden="true"
            draggable={false}
          />
          <img
            className="ofs-video-draft-first-frame"
            src={firstFrame.url}
            alt={firstFrame.name || frameBadge}
            draggable={false}
          />
          {lastFrame ? (
            <div className="ofs-video-draft-last-wrap">
              <img
                className="ofs-video-draft-last-frame"
                src={lastFrame.url}
                alt={t('studio.video.lastFrameBadge')}
                draggable={false}
              />
              <span className="ofs-video-draft-last-tag">{t('studio.video.lastFrameBadge')}</span>
            </div>
          ) : null}
          <div className="ofs-video-draft-scrim" aria-hidden="true" />
          <div className="ofs-video-draft-hud">
            <span className="ofs-video-draft-pill is-context">
              <Icon name={isContinuation ? 'film' : 'image'} size={12} />
              {contextLabel}
            </span>
            {lastFrame ? (
              <span className="ofs-video-draft-pill">{t('studio.video.draftFramesFirstLast')}</span>
            ) : null}
          </div>
          <div className="ofs-video-draft-foot">
            <p className="ofs-video-draft-next">{nextHint}</p>
            <span className="ofs-video-draft-actions">
              {typeof onFocusPrompt === 'function' ? (
                <button
                  type="button"
                  className="ofs-video-draft-back is-primary"
                  onClick={onFocusPrompt}
                >
                  <Icon name="focus" size={13} />
                  {t('studio.video.focusPrompt')}
                </button>
              ) : null}
              {backAvailable || isContinuation ? (
                <button
                  type="button"
                  className="ofs-video-draft-back"
                  onClick={isContinuation && onBackToShot ? onBackToShot : onOpenShotStrip}
                >
                  <Icon name="chevronLeft" size={13} />
                  {formatText(t('studio.video.backToShot'), {
                    n: isContinuation
                      ? continuation.fromShot
                      : Math.max(1, backShotNumber || (continuation?.number || 2) - 1),
                  })}
                </button>
              ) : null}
            </span>
          </div>
        </div>
      ) : (
        <div className="ofs-video-draft-blank">
          <p className="ofs-empty-title">{t('studio.stage.videoDraftTitle')}</p>
          <p className="ofs-muted">{t('studio.stage.videoDraftHint')}</p>
        </div>
      )}

      <div className="ofs-video-draft-spec" aria-hidden="true">
        <span className="ofs-video-draft-spec-mode">
          <Icon name="film" size={12} />
          {modeLabel || specHud}
        </span>
        {modeLabel && specHud && modeLabel !== specHud ? <span>{specHud}</span> : null}
      </div>
    </div>
  )
}
