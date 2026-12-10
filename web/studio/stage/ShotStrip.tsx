/**
 * 镜头接力工作台（Shot Strip Workbench，方向 B）。
 *
 * 两种显式形态：
 *  - 收起入口条：单行，只给「从尾帧续写下一段」与「多段拼接…」两个明确意图；
 *  - 展开工作台：段数 / 总时长 + 连播 / 拼接导出 / 退出接力，横向分镜链，末端单一扩展槽。
 *
 * 归属明确：浏览链外视频时在顶部给出「加入末尾 / 以此新建接力」，不再把主按钮顶成旧链草稿。
 * 单卡不再提供 reroll：重抽走全局链路且不会替换原卡，属于误导性入口。
 */

import React from 'react'

import { formatText } from '../../logic/format.js'
import { shotStripPhaseOf, totalShotDuration } from '../../logic/shotStrip.js'
import { type ShotItem, type ShotStripDraft, shotDraftCardOf } from '../../stores/useShotStripStore.ts'
import { Icon } from '../icons.jsx'

export interface ShotStripProps {
  t: (key: string, vars?: Record<string, unknown>) => string
  open: boolean
  shots: ShotItem[]
  activePath: string
  sequentialPlaying: boolean
  extendBusy: boolean
  concatBusy: boolean
  draft?: ShotStripDraft | null
  /** `draft`：舞台正在编辑续写草稿，链条只做出入口，不再给「再续写一段」。 */
  mode?: 'view' | 'draft'
  /** 链外视频上下文横条：当前预览的视频条目（仅预览态）。 */
  external?: {
    path?: string
    label: string
    onAppend: () => void
    onReplace: () => void
    /** 旧链 ≥2 段或有未提交草稿：替换需要二次确认。 */
    requireConfirm: boolean
  } | null
  onOpen: () => void
  onExtend: (shot?: ShotItem) => void
  onPickShots: () => void
  onSelectShot: (shot: ShotItem) => void
  onMoveShot: (from: number, to: number) => void
  onRemoveShot: (path: string) => void
  onOpenDraft: () => void
  onDismissDraft: () => void
  onToggleSequential: () => void
  onConcat: () => void
  onClose: () => void
}

export function ShotStrip({
  t,
  open,
  shots,
  activePath,
  sequentialPlaying,
  extendBusy,
  concatBusy,
  draft = null,
  mode = 'view',
  external = null,
  onOpen,
  onExtend,
  onPickShots,
  onSelectShot,
  onMoveShot,
  onRemoveShot,
  onOpenDraft,
  onDismissDraft,
  onToggleSequential,
  onConcat,
  onClose,
}: ShotStripProps) {
  const list = Array.isArray(shots) ? shots : []
  const durationSum = totalShotDuration(list)
  const phase = shotStripPhaseOf(list)
  const canMulti = phase === 'multi'
  const moveEnabled = list.length >= 2
  const draftCard = shotDraftCardOf(draft)
  const isDraftMode = mode === 'draft'
  const lastNumber = list.length
  const busy = extendBusy || concatBusy

  if (!open) {
    // 没有活跃接力链、也没有草稿时，只留一条极轻的单行入口；展开态收回时同样落回这里。
    return (
      <div
        className="ofs-shot-bar"
        role="region"
        aria-label={t('studio.video.shotStripTitle')}
      >
        <span className="ofs-shot-bar-title">
          <Icon name="film" size={14} />
          <span>{t('studio.video.shotStripTitle')}</span>
          {list.length > 0 ? (
            <span className="ofs-shot-bar-meta">
              {formatText(t('studio.video.shotStripCount'), { count: list.length })}
            </span>
          ) : null}
        </span>
        <span className="ofs-shot-bar-actions">
          <button
            type="button"
            className="ofs-shot-btn is-primary"
            disabled={busy}
            aria-busy={extendBusy ? 'true' : undefined}
            title={t('studio.video.extendHint')}
            onClick={() => onExtend()}
          >
            <Icon name="sparkles" size={13} />
            {extendBusy ? t('studio.video.extending') : t('studio.video.extendNext')}
          </button>
          {/* 「多段拼接…」只展开工作台并把当前视频置为 #1；挑片入口统一在链尾扩展槽。 */}
          <button type="button" className="ofs-shot-btn" disabled={busy} onClick={onOpen}>
            <Icon name="plus" size={13} />
            {t('studio.video.concatOpen')}
          </button>
        </span>
      </div>
    )
  }

  return (
    <div
      className={`ofs-shot-strip is-${phase}`}
      role="region"
      aria-label={t('studio.video.shotStripTitle')}
    >
      {external ? (
        <ExternalBanner t={t} external={external} disabled={busy} />
      ) : null}

      <div className="ofs-shot-strip-head">
        <div className="ofs-shot-strip-title">
          <Icon name="film" size={14} />
          <span>{t('studio.video.shotStripTitle')}</span>
          <span className="ofs-shot-strip-meta">
            {formatText(t('studio.video.shotStripCount'), { count: list.length })}
            {durationSum !== null
              ? ` · ${formatText(t('studio.video.seconds'), { seconds: durationSum })}`
              : ''}
          </span>
        </div>
        <div className="ofs-shot-strip-actions">
          {canMulti ? (
            <>
              <button
                type="button"
                className={sequentialPlaying ? 'ofs-shot-btn is-on' : 'ofs-shot-btn'}
                disabled={busy}
                aria-pressed={sequentialPlaying}
                onClick={onToggleSequential}
              >
                <Icon name={sequentialPlaying ? 'pause' : 'play'} size={12} />
                {sequentialPlaying ? t('studio.video.stopPreview') : t('studio.video.previewAll')}
              </button>
              <button
                type="button"
                className="ofs-shot-btn"
                disabled={busy}
                aria-busy={concatBusy ? 'true' : undefined}
                title={t('studio.video.concatHint')}
                onClick={onConcat}
              >
                <Icon name="download" size={13} />
                {concatBusy ? t('studio.video.concating') : t('studio.video.concatExport')}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="ofs-shot-btn is-quiet"
            disabled={concatBusy}
            title={t('studio.video.stripCloseHint')}
            onClick={onClose}
          >
            <Icon name="close" size={12} />
            {t('studio.video.stripClose')}
          </button>
        </div>
      </div>

      <div className="ofs-shot-strip-list" role="list">
        {list.map((shot, index) => {
          const isActive = shot.path === activePath
          return (
            <div key={shot.path} role="listitem" className="ofs-shot-chain-item">
              {index > 0 ? (
                <span className="ofs-shot-arrow" aria-hidden="true">
                  <Icon name="chevronRight" size={12} />
                </span>
              ) : null}
              <div className={isActive ? 'ofs-shot-card is-active' : 'ofs-shot-card'}>
                <button
                  type="button"
                  className="ofs-shot-thumb-btn"
                  title={shot.prompt || `#${index + 1}`}
                  aria-label={formatText(t('studio.video.shotPreview'), { n: index + 1 })}
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => onSelectShot(shot)}
                >
                  <video
                    src={`${shot.url}#t=0.1`}
                    muted
                    preload="metadata"
                    playsInline
                    className="ofs-shot-thumb"
                  />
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
                        disabled={index === 0 || busy}
                        title={t('studio.video.moveLeft')}
                        aria-label={t('studio.video.moveLeft')}
                        onClick={() => onMoveShot(index, index - 1)}
                      >
                        <Icon name="chevronLeft" size={12} />
                      </button>
                      <button
                        type="button"
                        className="ofs-shot-mini"
                        disabled={index === list.length - 1 || busy}
                        title={t('studio.video.moveRight')}
                        aria-label={t('studio.video.moveRight')}
                        onClick={() => onMoveShot(index, index + 1)}
                      >
                        <Icon name="chevronRight" size={12} />
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    className="ofs-shot-mini"
                    disabled={busy}
                    title={t('studio.video.removeShot')}
                    aria-label={t('studio.video.removeShot')}
                    onClick={() => onRemoveShot(shot.path)}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              </div>
            </div>
          )
        })}

        {draftCard ? (
          <div role="listitem" className="ofs-shot-chain-item">
            {list.length > 0 ? (
              <span className="ofs-shot-arrow" aria-hidden="true">
                <Icon name="chevronRight" size={12} />
              </span>
            ) : null}
            <div className="ofs-shot-card is-draft" data-status={draftCard.status}>
              <button
                type="button"
                className="ofs-shot-thumb-btn"
                title={t('studio.video.draftCardOpen')}
                aria-label={t('studio.video.draftCardOpen')}
                onClick={onOpenDraft}
              >
                <img src={draftCard.url} alt="" className="ofs-shot-thumb" draggable={false} />
                <span className="ofs-shot-index">#{draftCard.index}</span>
                <span className="ofs-shot-draft-badge">
                  {t(
                    draftCard.status === 'generating'
                      ? 'studio.video.draftGenerating'
                      : 'studio.video.draftBadge',
                  )}
                </span>
              </button>
              <div className="ofs-shot-card-controls is-draft">
                {isDraftMode ? (
                  <span className="ofs-shot-draft-status">{t('studio.video.draftCardEditing')}</span>
                ) : (
                  <>
                    <button type="button" className="ofs-shot-mini is-wide" onClick={onOpenDraft}>
                      {t('studio.video.draftCardOpen')}
                    </button>
                    <button
                      type="button"
                      className="ofs-shot-mini"
                      title={t('studio.video.draftCardDismiss')}
                      aria-label={t('studio.video.draftCardDismiss')}
                      onClick={onDismissDraft}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        ) : isDraftMode ? null : (
          <TailSlot
            t={t}
            lastNumber={lastNumber}
            disabled={busy}
            onExtend={() => onExtend(list[list.length - 1])}
            onPickShots={onPickShots}
          />
        )}
      </div>
    </div>
  )
}

function TailSlot({
  t,
  lastNumber,
  disabled,
  onExtend,
  onPickShots,
}: {
  t: ShotStripProps['t']
  lastNumber: number
  disabled: boolean
  onExtend: () => void
  onPickShots: () => void
}) {
  return (
    <div className="ofs-shot-chain-item">
      {lastNumber > 0 ? (
        <span className="ofs-shot-arrow" aria-hidden="true">
          <Icon name="chevronRight" size={12} />
        </span>
      ) : null}
      <div className="ofs-shot-tail-slot">
        <button
          type="button"
          className="ofs-shot-tail-action is-primary"
          disabled={disabled || lastNumber === 0}
          onClick={onExtend}
        >
          <Icon name="sparkles" size={13} />
          <span>{formatText(t('studio.video.stripSlotNext'), { n: lastNumber })}</span>
        </button>
        <button
          type="button"
          className="ofs-shot-tail-action"
          disabled={disabled}
          onClick={onPickShots}
        >
          <Icon name="plus" size={13} />
          <span>{t('studio.video.stripSlotPick')}</span>
        </button>
      </div>
    </div>
  )
}

function ExternalBanner({
  t,
  external,
  disabled,
}: {
  t: ShotStripProps['t']
  external: NonNullable<ShotStripProps['external']>
  disabled: boolean
}) {
  // 旧链 ≥2 段或仍有未提交草稿时，「以此新建接力」先变成一次显式确认，再执行替换：
  // 避免一次误点清掉整条已经调好顺序的镜头链。
  // 确认态按当前链外视频的唯一路径（缺省退回 label）记账：换一个视频浏览时自动回到未确认，不需要 effect。
  const externalKey = external.path || external.label
  const [confirmingFor, setConfirmingFor] = React.useState<string | null>(null)
  const confirming = confirmingFor === externalKey
  const inConfirmStep = external.requireConfirm && confirming
  const handleReplace = () => {
    if (external.requireConfirm && !confirming) {
      setConfirmingFor(externalKey)
      return
    }
    setConfirmingFor(null)
    external.onReplace()
  }
  return (
    <div className="ofs-shot-external" role="status">
      <span className="ofs-shot-external-text">
        <Icon name="alert" size={12} />
        {t('studio.video.externalBanner')}
        <span className="ofs-shot-external-name" title={external.label}>
          {external.label}
        </span>
      </span>
      <span className="ofs-shot-external-actions">
        <button
          type="button"
          className="ofs-shot-mini-btn"
          disabled={disabled}
          onClick={external.onAppend}
        >
          {t('studio.video.externalAppend')}
        </button>
        <button
          type="button"
          className={inConfirmStep ? 'ofs-shot-mini-btn is-danger' : 'ofs-shot-mini-btn is-danger-quiet'}
          disabled={disabled}
          aria-pressed={external.requireConfirm ? confirming : undefined}
          onClick={handleReplace}
        >
          {inConfirmStep ? t('studio.video.externalReplaceConfirm') : t('studio.video.externalReplace')}
        </button>
      </span>
    </div>
  )
}
