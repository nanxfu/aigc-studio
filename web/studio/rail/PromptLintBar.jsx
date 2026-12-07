/**
 * 提示词质检条：显示 L1 质检结果，支持一键修复、修复全部、点击定位正文区间与单条忽略。
 *
 * 默认只显示最高级别的 1~2 条（面板高度宝贵），点「还有 N 项」展开全部。
 * `level` 决定配色：error 红、warning 橙、info 灰阶。
 */

import React from 'react'

import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'

const LEVEL_ICON = { error: 'alert', warning: 'alert', info: 'sparkles' }

/** 只保留用于展示的摘要：太长的 message 截断，避免撑破一行。 */
function clip(text, max = 88) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/**
 * @param {{
 *   t: any,
 *   issues?: any[],
 *   fixAllCount?: number,
 *   onFix?: (issue: any) => void,
 *   onFixAll?: () => void,
 *   onLocate?: (span: { start: number, end: number }) => void,
 *   onDismiss?: (issue: any) => void,
 * }} props
 */
export function PromptLintBar({
  t,
  issues,
  fixAllCount,
  onFix,
  onFixAll,
  onLocate,
  onDismiss,
}) {
  const [expanded, setExpanded] = React.useState(false)
  // 强响应词只用于联想加权与原位悬停卡，不在质检条里刷屏抢占报错/弱词位。
  const list = Array.isArray(issues)
    ? issues.filter((item) => item && item.id !== 'model.strong_affinity')
    : []
  if (list.length === 0) return null
  const errors = list.filter((item) => item.level === 'error')
  const warnings = list.filter((item) => item.level === 'warning')
  const severity = errors.length > 0 ? 'error' : warnings.length > 0 ? 'warning' : 'info'
  const visible = expanded ? list : list.slice(0, 2)
  const hidden = list.length - visible.length
  const computableFixCount =
    Number.isFinite(Number(fixAllCount)) && Number(fixAllCount) >= 0
      ? Math.trunc(Number(fixAllCount))
      : list.filter((item) => Boolean(item.fix)).length
  const showFixAll = computableFixCount >= 2 && typeof onFixAll === 'function'

  return (
    <div className={`ofs-lint is-${severity}`} role="status" aria-live="polite">
      {showFixAll ? (
        <div className="ofs-lint-head">
          <span className="ofs-lint-summary">
            {formatText(t('studio.lint.issueCount'), { count: list.length })}
          </span>
          <button
            type="button"
            className="ofs-text-action ofs-lint-fix-all"
            onClick={onFixAll}
          >
            {formatText(t('studio.lint.fixAll'), { count: computableFixCount })}
          </button>
        </div>
      ) : null}
      <ul className="ofs-lint-list">
        {visible.map((issue) => {
          const canLocate = Boolean(issue.span && typeof onLocate === 'function')
          return (
            <li
              className={`ofs-lint-item is-${issue.level}${canLocate ? ' is-locatable' : ''}`}
              key={`${issue.id}-${issue.tag ?? ''}-${issue.span?.start ?? ''}`}
            >
              <Icon name={LEVEL_ICON[issue.level] ?? 'alert'} size={12} />
              {canLocate ? (
                <button
                  type="button"
                  className="ofs-lint-text ofs-lint-locate"
                  onClick={() => onLocate(issue.span)}
                  title={t('studio.lint.locateHint')}
                >
                  {clip(issue.message)}
                  {issue.span ? (
                    <span className="ofs-lint-span">
                      {' '}
                      {formatText(t('studio.lint.atChar'), { pos: issue.span.start + 1 })}
                    </span>
                  ) : null}
                </button>
              ) : (
                <span className="ofs-lint-text">
                  {clip(issue.message)}
                  {issue.span ? (
                    <span className="ofs-lint-span">
                      {' '}
                      {formatText(t('studio.lint.atChar'), { pos: issue.span.start + 1 })}
                    </span>
                  ) : null}
                </span>
              )}
              {issue.fix ? (
                <button
                  type="button"
                  className="ofs-text-action ofs-lint-fix"
                  onClick={() => (typeof onFix === 'function' ? onFix(issue) : null)}
                >
                  {t('studio.lint.fix')}
                </button>
              ) : null}
              <button
                type="button"
                className="ofs-icon-btn ofs-lint-dismiss"
                aria-label={t('studio.lint.dismiss')}
                title={t('studio.lint.dismiss')}
                onClick={() => (typeof onDismiss === 'function' ? onDismiss(issue) : null)}
              >
                <Icon name="close" size={11} />
              </button>
            </li>
          )
        })}
      </ul>
      {hidden > 0 || (expanded && list.length > 2) ? (
        <button
          type="button"
          className="ofs-text-action ofs-lint-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded
            ? t('studio.lint.collapse')
            : formatText(t('studio.lint.more'), { count: hidden })}
        </button>
      ) : null}
    </div>
  )
}
