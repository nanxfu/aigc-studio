/**
 * 左栏顶栏：一级创作类型（生图 / 视频 / 3D）+ 二级面板（参数 / 助手）。
 *
 * - 生图 / 视频 / 3D 是创作类型，必须常驻可见：3D 模式同样保留这一行，
 *   一键就能回到 2D，不需要再挂一个「返回」按钮；
 * - 参数 / 助手只在 2D 下存在，3D 表单没有对话模式；
 * - Rail、ChatPanel 与 Studio 共用这一处，避免三处各写一套分段控件。
 */

import React from 'react'

import { useSlidingThumb } from './hooks/useSlidingThumb.js'
import { Icon } from './icons.jsx'

const CREATION_MODES = ['image', 'video', 'mesh3d']

export function PanelModeTabs({
  t,
  mode,
  setMode,
  onNewCreation,
  creationMode = 'image',
  switchCreationMode,
  hasVideo = true,
}) {
  const isMesh3d = mode === 'mesh3d'
  const segRef = React.useRef(null)
  useSlidingThumb(segRef, isMesh3d ? '' : mode)
  const creationRef = React.useRef(null)
  const canSwitchCreation = typeof switchCreationMode === 'function'
  const modes = CREATION_MODES.filter((id) => id !== 'video' || hasVideo)
  // 视频选项是预设加载后才出现的：把它计入 layout 键，滑块才会重测而不是停在旧位置。
  useSlidingThumb(creationRef, creationMode, modes.join(','))

  return (
    <header className="ofs-panel-head">
      <div className="ofs-panel-head-row">
        <div className="ofs-panel-head-title">
          <h2>{t('studio.rail.title')}</h2>
          {typeof onNewCreation === 'function' ? (
            <button
              type="button"
              className="ofs-chip ofs-head-new"
              title={t('studio.rail.newCreation')}
              onClick={onNewCreation}
            >
              <Icon name="plus" size={13} />
              <span>{t('studio.rail.newCreation')}</span>
            </button>
          ) : null}
        </div>
        {isMesh3d ? null : (
          <div className="ofs-seg" ref={segRef} role="tablist" aria-label={t('studio.rail.title')}>
            <span className="ofs-seg-thumb" aria-hidden="true" />
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'form'}
              data-thumb-active={mode === 'form' ? 'true' : undefined}
              className={mode === 'form' ? 'is-on' : ''}
              onClick={() => setMode('form')}
            >
              {t('studio.rail.modeForm')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'chat'}
              data-thumb-active={mode === 'chat' ? 'true' : undefined}
              className={mode === 'chat' ? 'is-on' : ''}
              onClick={() => setMode('chat')}
            >
              {t('studio.rail.modeChat')}
            </button>
          </div>
        )}
      </div>
      {canSwitchCreation ? (
        <div
          className="ofs-seg ofs-panel-head-modes"
          ref={creationRef}
          role="tablist"
          aria-label={t('studio.creationTypes')}
          data-count={modes.length}
        >
          <span className="ofs-seg-thumb" aria-hidden="true" />
          {modes.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={creationMode === id}
              data-thumb-key={id}
              data-thumb-active={creationMode === id ? 'true' : undefined}
              className={creationMode === id ? 'is-on' : ''}
              onClick={() => switchCreationMode(id)}
            >
              <Icon name={id === 'mesh3d' ? 'cube' : id === 'video' ? 'film' : 'image'} size={13} />
              {t(`studio.creationType.${id}`)}
            </button>
          ))}
        </div>
      ) : null}
    </header>
  )
}
