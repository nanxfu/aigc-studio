/**
 * 导入图快捷工作流入口（Phase 2.1）。
 *
 * 舞台停在裸导入图时保留左栏参数保护机制（M2.6），但在此直接给出 4 个按场景拆分的
 * 快捷动作：消除物体 / 保主体换背景 / 线稿/草图上色 / 拆分为图层，点击直达对应轻量模式，
 * 不再把「带图进来改」的用户丢进通用文生图表单。
 */


import { Icon } from '../icons.jsx'

export function ImportWorkflowBar({
  t,
  disabled = false,
  showColorize = true,
  colorizeBusy = false,
  canColorize = true,
  onErase,
  onReplaceBackground,
  onColorizeLineart,
}) {
  return (
    <div
      className="ofs-import-quick"
      role="group"
      aria-label={t('studio.import.quick.groupLabel')}
    >
      <span className="ofs-import-quick-label">{t('studio.import.quick.label')}</span>
      <div className="ofs-import-quick-actions">
        <button
          type="button"
          className="ofs-import-quick-btn"
          disabled={disabled}
          title={t('studio.import.quick.eraseHint')}
          onClick={() => onErase?.()}
        >
          <Icon name="brush" size={13} />
          <span>{t('studio.import.quick.erase')}</span>
        </button>

        <button
          type="button"
          className="ofs-import-quick-btn"
          disabled={disabled}
          title={t('studio.import.quick.replaceBgHint')}
          onClick={() => onReplaceBackground?.()}
        >
          <Icon name="frame" size={13} />
          <span>{t('studio.import.quick.replaceBg')}</span>
        </button>

        {showColorize ? (
          <button
            type="button"
            className="ofs-import-quick-btn"
            disabled={disabled || colorizeBusy || !canColorize}
            aria-busy={colorizeBusy ? 'true' : undefined}
            title={
              canColorize
                ? t('studio.import.quick.colorizeHint')
                : t('studio.import.quick.colorizeUnavailable')
            }
            onClick={() => onColorizeLineart?.()}
          >
            <Icon name="palette" size={13} />
            <span>
              {colorizeBusy
                ? t('studio.import.quick.colorizing')
                : t('studio.import.quick.colorize')}
            </span>
          </button>
        ) : null}

        <button
          type="button"
          className="ofs-import-quick-btn is-planned"
          disabled
          aria-disabled="true"
          title={t('studio.import.quick.layersPlanned')}
        >
          <Icon name="images" size={13} />
          <span>{t('studio.import.quick.layers')}</span>
        </button>
      </div>
    </div>
  )
}
