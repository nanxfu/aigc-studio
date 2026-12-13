/**
 * 左栏统一参考图 / 底图槽：原生多图参考与单图整图重绘共享表单状态。
 *
 * 位置：提示词之后、画面设置之前。原生参考模型可挂多张；整图重绘模型只挂一张，
 * 提交时按能力序列化为 references 或 reference。
 *
 * 布局：一行 96px 方格。已挂的缩略图与两个入口（选择图片 / 从作品选择）同尺寸、同圆角，
 * 所以「挂了几张、还能加、从哪加」在一条线上就说完；满额后入口收起、只留图与一句满额说明
 * （SPEC §5.21 §3）。缩略图右上角是移除按钮，视觉 22px、热区 44px。
 *
 * 交互边界（SPEC §5.21）：
 *  - 当前预设支持原生参考时使用多图槽；支持整图重绘时使用单图底图槽；
 *  - 整节自身是 drop target：拖入图片 → 交给组合层走 `/import` 落盘后入槽；
 *  - 当前预设不支持但槽位非空：明确提示并由组合层拦截生成，不静默丢图。
 *
 * 组件只负责渲染与拖放 / 选择事件，槽位状态与能力判定都在 useStudioForm / logic/reference.js。
 */

import React from 'react'

import { Tooltip } from '../../components/Tooltip.jsx'
import { formatText } from '../../logic/format.js'
import { IMPORT_ACCEPT } from '../../logic/import.js'
import { referenceListOf, referenceMaxCount } from '../../logic/reference.js'
import { LIMITS } from '../../../shared/contract.js'
import {
  filesOf,
  hasFilePayload,
  hasWorkDragPayload,
  workDragPathOf,
} from '../drag.js'
import { Icon } from '../icons.jsx'
import { WorkPickerModal } from '../WorkPickerModal.tsx'
import { Fieldset } from './Fieldset.jsx'
import { registerReferenceSlot } from '../studioDomRefs.js'

/** 与契约 `IMPORT.mimeTypes` 对应的 accept 串（真正的格式校验在逻辑层）。 */
const ACCEPT = IMPORT_ACCEPT

export function ReferenceSection(props) {
  const {
    t,
    references,
    referenceSupported,
    referenceSwitchLabel,
    referenceMax,
    mode = 'image',
    provider = '',
    works,
    favorites,
    collections,
    hasMore = false,
    loadingMore = false,
    onLoadMore,
    busy,
    draggingWork,
    onEndWorkDrag,
    actions,
    changed = false,
    img2imgMode = false,
    strength = LIMITS.strength.default,
    onStrengthChange,
  } = props
  const items = referenceListOf(references)
  const [picking, setPicking] = React.useState(false)
  const [dragging, setDragging] = React.useState(false)
  const [dragKind, setDragKind] = React.useState('')
  const inputRef = React.useRef(null)
  const pickTriggerRef = React.useRef(null)
  // 拖拽进出是按子元素逐层触发的，用深度计数避免内部的 dragleave 提前关掉高亮。
  const dragDepthRef = React.useRef(0)

  const isVideoMode = mode === 'video'
  const singleBase = img2imgMode && !isVideoMode
  const max = singleBase ? 1 : Number(referenceMax) > 0 ? Number(referenceMax) : referenceMaxCount()
  const flyingPath = actions && actions.referenceFly ? actions.referenceFly.path : ''
  const canAdd = items.length < max
  const remaining = Math.max(0, max - items.length)
  const addedPaths = new Set(items.map((item) => item.path))
  const titleKey = isVideoMode ? 'studio.video.framesTitle' : singleBase ? 'studio.reference.baseTitle' : 'studio.reference.title'

  if (!referenceSupported && !singleBase && items.length === 0) return null

  function openPicker() {
    // 满额时不再给文件框：界面上「添加」入口已被满额提示替代，这里只做防御。
    if (!canAdd) return
    const input = inputRef.current
    if (input && typeof input.click === 'function') input.click()
  }

  function onFileChange(event) {
    const input = event && event.target
    const files = input && input.files ? Array.from(input.files).filter(Boolean) : []
    // 清空 value：同一张图连续选两次也要能触发 change。
    if (input) input.value = ''
    if (files.length > 0 && actions && typeof actions.uploadReferenceFiles === 'function') {
      actions.uploadReferenceFiles(files)
    }
  }

  const isFull = !canAdd
  const draggedPath = draggingWork && typeof draggingWork.path === 'string' ? draggingWork.path : ''
  const isDuplicate = Boolean(draggedPath && addedPaths.has(draggedPath))
  const workBlocked = isFull || isDuplicate
  const readyWork = Boolean(draggingWork && !dragging && !busy)

  function dragKindOf(event) {
    if (hasWorkDragPayload(event)) return 'work'
    if (hasFilePayload(event)) return 'file'
    return ''
  }

  function onDragEnter(event) {
    const kind = dragKindOf(event)
    if (!kind) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    if (typeof event.stopPropagation === 'function') event.stopPropagation()
    dragDepthRef.current += 1
    if (dragKind !== kind) setDragKind(kind)
    if (!dragging) setDragging(true)
  }

  function onDragOver(event) {
    const kind = dragKindOf(event)
    if (!kind) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    const blocked = kind === 'work' ? workBlocked : isFull
    if (event.dataTransfer) event.dataTransfer.dropEffect = blocked ? 'none' : 'copy'
  }

  function onDragLeave(event) {
    const kind = dragKindOf(event)
    if (!kind) return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      if (dragging) setDragging(false)
      if (dragKind) setDragKind('')
    }
  }

  function onDrop(event) {
    const kind = dragKindOf(event)
    if (!kind) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    if (typeof event.stopPropagation === 'function') event.stopPropagation()
    dragDepthRef.current = 0
    if (dragging) setDragging(false)
    if (dragKind) setDragKind('')
    if (kind === 'work') {
      if (typeof onEndWorkDrag === 'function') onEndWorkDrag()
      const path = workDragPathOf(event.dataTransfer) || draggedPath
      const entry = draggingWork && (!path || draggingWork.path === path) ? draggingWork.entry : null
      if ((entry || path) && actions && typeof actions.addReference === 'function') {
        actions.addReference(entry || path)
      }
      return
    }
    const files = filesOf(event.dataTransfer)
    if (files.length > 0 && actions && typeof actions.uploadReferenceFiles === 'function') {
      actions.uploadReferenceFiles(files)
    }
  }

  const hoverBlocked = dragging && ((dragKind === 'work' && workBlocked) || (dragKind === 'file' && isFull))
  const readyBlocked = readyWork && workBlocked
  const dropBlocked = hoverBlocked || readyBlocked
  const zoneClass = `ofs-ref-zone${dragging ? ' is-dragging' : ''}${readyWork ? ' is-drop-ready' : ''}${dropBlocked ? ' is-drop-blocked' : ''}${busy ? ' is-busy' : ''}`
  const dropHintText = dragging
    ? (dragKind === 'work'
      ? (isDuplicate
        ? t('studio.reference.duplicate')
        : (isFull ? formatText(t('studio.reference.full'), { max }) : t('studio.drag.dropReferenceWork')))
      : (isFull ? formatText(t('studio.reference.full'), { max }) : t('studio.drag.dropReferenceFile')))
    : (readyWork
      ? (isDuplicate
        ? t('studio.reference.duplicate')
        : (isFull ? formatText(t('studio.reference.full'), { max }) : t('studio.drag.readyReference')))
      : '')

  return (
    <div
      className={zoneClass}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <Fieldset
        title={t(titleKey)}
        hint={t('studio.reference.optional')}
        changed={changed}
        action={(
          <span className="ofs-ref-head-action">
            {isVideoMode && items.length >= 2 && actions && typeof actions.swapReferences === 'function' ? (
              <button
                type="button"
                className="ofs-text-action ofs-ref-swap"
                onClick={() => actions.swapReferences()}
                title={t('studio.video.swapFrames')}
              >
                {t('studio.video.swapFrames')}
              </button>
            ) : null}
            <Tooltip
              text={t(
                isVideoMode
                  ? (max >= 2 ? 'studio.video.framesEmptyHint' : 'studio.video.framesFirstOnlyEmptyHint')
                  : 'studio.reference.tooltip',
              )}
            />
            <span className="ofs-fieldset-readout">{`${items.length} / ${max}`}</span>
          </span>
        )}
      >
        {/* 空槽时两个入口铺满整行（这就是这一节的全部内容）；挂了图之后收回 96px，与缩略图对齐成一条槽位带。 */}
        <div
          className={items.length === 0 ? 'ofs-ref-strip is-empty' : 'ofs-ref-strip'}
          role="group"
          aria-label={t(titleKey)}
        >
          {items.map((item, index) => (
            <div
              className="ofs-ref-cell"
              key={item.path}
              ref={(node) => registerReferenceSlot(item.path, node)}
              data-ref-path={item.path}
              data-ref-flying={flyingPath === item.path ? 'true' : undefined}
            >
              <img
                className="ofs-ref-thumb"
                src={item.url}
                alt={item.name || t(titleKey)}
                title={item.name || item.path}
                loading="lazy"
                draggable={false}
              />
              {isVideoMode ? (
                <span className={`ofs-ref-role-badge${index === 0 ? ' is-first' : ' is-last'}`}>
                  {t(index === 0 ? 'studio.video.firstFrameBadge' : 'studio.video.lastFrameBadge')}
                </span>
              ) : null}
              {/* 移除是这一格唯一的破坏性动作：视觉 22px，热区向四周扩到 44px（SPEC §5.21）。 */}
              <button
                type="button"
                className="ofs-ref-remove"
                title={t('studio.reference.remove')}
                aria-label={t('studio.reference.remove')}
                onClick={() => actions && typeof actions.removeReference === 'function' && actions.removeReference(item.path)}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          ))}

          {/* 两个入口与缩略图同尺寸：横排一格，比两行文字更直接说明「从哪加」。 */}
          {canAdd ? (
            <>
              <button
                type="button"
                className="ofs-ref-entry"
                title={items.length === 0
                  ? formatText(t('studio.reference.empty'), { count: max })
                  : formatText(t('studio.reference.addMore'), { count: items.length, max })}
                onClick={openPicker}
                disabled={busy}
              >
                <Icon name="plus" size={18} />
                <span>{t('studio.import.choose')}</span>
              </button>
              <button
                ref={pickTriggerRef}
                type="button"
                className="ofs-ref-entry"
                aria-haspopup="dialog"
                onClick={() => setPicking(true)}
              >
                <Icon name="images" size={18} />
                <span>{t('studio.reference.pickWork')}</span>
              </button>
            </>
          ) : null}
        </div>

        {singleBase && items.length > 0 ? (
          <>
            <label className="ofs-reference-strength">
              <span>{t('studio.reference.strength')}</span>
              <input
                type="range"
                min={LIMITS.strength.min}
                max={LIMITS.strength.max}
                step={LIMITS.strength.step}
                value={strength}
                aria-label={t('studio.reference.strength')}
                disabled={busy}
                onChange={(event) => onStrengthChange?.(Number(event.target.value))}
              />
              <b>{Number(strength).toFixed(2)}</b>
            </label>
            {provider !== 'cloud-api' ? (
              <p className="ofs-hint is-left ofs-reference-size-note">
                {provider === 'local-gpu'
                  ? t('studio.reference.localSizeHint')
                  : t('studio.reference.cloudSizeHint')}
              </p>
            ) : null}
          </>
        ) : null}

        {singleBase && items.length > 0 && provider === 'cloud-api' ? (
          <p className="ofs-hint is-left" role="status">{t('studio.reference.img2imgProviderUnsupported')}</p>
        ) : null}

        {/* 视频首尾帧说明已收进标题 Tooltip，仅在已放首帧且支持尾帧时提示可继续补尾帧。 */}
        {isVideoMode && items.length === 1 && max >= 2 ? (
          <p className="ofs-hint is-left">{t('studio.video.framesOneHint')}</p>
        ) : null}

        {/* 满额：入口收起，用一句话说明为什么加不了（SPEC §5.21 §3）。单首帧视频已在上方说明，不重复提示。 */}
        {canAdd || singleBase || (isVideoMode && max < 2) ? null : (
          <p className="ofs-hint is-left ofs-ref-full">{formatText(t('studio.reference.full'), { max })}</p>
        )}

        {dropHintText ? (
          <p className={`ofs-ref-drop-hint${dragging ? ' is-active' : ''}${dropBlocked ? ' is-blocked' : ''}`} role="status">
            <Icon name={dropBlocked ? 'alert' : 'images'} size={13} />
            <span>{dropHintText}</span>
          </p>
        ) : null}

        <WorkPickerModal
          t={t}
          open={picking && canAdd}
          onClose={() => setPicking(false)}
          works={works}
          favorites={favorites}
          collections={collections}
          hasMore={hasMore}
          loadingMore={loadingMore}
          onLoadMore={onLoadMore}
          mode={remaining <= 1 ? 'single' : 'multiple'}
          maxSelect={Math.max(1, remaining)}
          selectedPaths={Array.from(addedPaths)}
          title={t(isVideoMode ? 'studio.workPicker.titleVideoFrames' : 'studio.workPicker.titleReference')}
          returnFocusRef={pickTriggerRef}
          onSelect={(entries) => {
            if (!actions || typeof actions.addReference !== 'function') return
            for (const entry of entries) actions.addReference(entry)
          }}
        />

        {/* 支持参考的模型不再常驻解释「弱条件」：槽位本身就是说明。
            能力不匹配时给出提示与可用的模型切换动作。 */}
        {referenceSupported || singleBase ? null : (
          <div className="ofs-ref-warn" role="status">
            <p className="ofs-ref-warn-title">{t('studio.reference.unsupported')}</p>
            <p className="ofs-hint is-left">{t('studio.reference.unsupportedHint')}</p>
            <div className="ofs-ref-warn-actions">
              {referenceSwitchLabel && actions && typeof actions.switchToReferencePreset === 'function' ? (
                <button type="button" className="ofs-ref-switch" onClick={() => actions.switchToReferencePreset()}>
                  {formatText(t('studio.reference.switchPreset'), { preset: referenceSwitchLabel })}
                </button>
              ) : null}
            </div>
          </div>
        )}

        {singleBase && items.length > 1 ? (
          <div className="ofs-ref-warn" role="status">
            <p className="ofs-hint is-left">{t('studio.reference.singleBaseOnly')}</p>
            <button type="button" className="ofs-ref-fallback" onClick={() => actions?.keepFirstReference?.()}>
              {t('studio.reference.keepFirst')}
            </button>
          </div>
        ) : null}

        {busy ? (
          <p className="ofs-hint is-left ofs-ref-busy" role="status">
            <span className="ofs-shimmer" aria-hidden="true" />
            {t('studio.reference.uploading')}
          </p>
        ) : null}

        <input
          ref={inputRef}
          className="ofs-ref-input"
          type="file"
          accept={ACCEPT}
          multiple={!singleBase}
          tabIndex={-1}
          aria-hidden="true"
          hidden
          onChange={onFileChange}
        />
      </Fieldset>
    </div>
  )
}
