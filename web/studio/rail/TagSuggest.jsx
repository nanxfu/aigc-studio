/**
 * 提示词联想浮层：光标处的英文前缀 / 中文 / 拼音输入 → 标准标签。
 *
 * 每条候选显示 `英文原词 · 中文译名 · 热度`，当前模型亲和度高的标「推荐」，
 * 弱响应词标灰。键盘 ↑/↓ 选择、Enter/Tab 插入、Esc 收起（由 PromptSection 处理）。
 */

import { tagCategoryLabel } from '../../../shared/prompt-linter.js'

/** 热度：`6008644` → `6.0M`，`315787` → `316K`。 */
function heatText(count) {
  const value = Number(count)
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${Math.round(value / 1000)}K`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`
  return String(value)
}

export function TagSuggest({ id, items, activeIndex, style, onPick, onHover }) {
  if (!Array.isArray(items) || items.length === 0) return null
  return (
    <div className="ofs-tag-suggest" id={id} role="listbox" aria-label="标签联想">
      {items.map((item, index) => {
        const active = index === activeIndex
        const classes = ['ofs-tag-suggest-item']
        if (active) classes.push('is-active')
        if (item.weak) classes.push('is-weak')
        const zh = Array.isArray(item.zh) ? item.zh[0] || '' : ''
        const heat = heatText(item.count)
        return (
          <button
            type="button"
            key={item.tag}
            id={`ofs-tag-suggest-${index}`}
            role="option"
            aria-selected={active}
            className={classes.join(' ')}
            onMouseEnter={() => (typeof onHover === 'function' ? onHover(index) : null)}
            onMouseDown={(event) => {
              // 保持 textarea 焦点：用 mousedown 预取，阻止默认即可避免 blur 收起浮层。
              event.preventDefault()
              if (typeof onPick === 'function') onPick(item)
            }}
          >
            <span className="ofs-tag-suggest-tag">
              {style === 'natural' ? item.tag.replace(/_/g, ' ') : item.tag}
            </span>
            {zh ? <span className="ofs-tag-suggest-zh">{zh}</span> : null}
            <span className="ofs-tag-suggest-meta">
              {item.source === 'lora' ? (
                <span className="ofs-tag-suggest-badge is-strong">LoRA</span>
              ) : item.source === 'model' ? (
                <span
                  className="ofs-tag-suggest-badge is-model"
                  title={
                    item.modelKind === 'trigger'
                      ? '该模型作者要求写在提示词开头的触发词'
                      : '该模型实测高响应但不在通用词库中的专属词'
                  }
                >
                  专属
                </span>
              ) : item.source === 'semantic' ? (
                <span className="ofs-tag-suggest-badge is-semantic">语义</span>
              ) : item.affinity >= 0.85 ? (
                <span className="ofs-tag-suggest-badge is-strong">推荐</span>
              ) : null}
              {item.source !== 'lora' && item.source !== 'model' ? (
                <span className="ofs-tag-suggest-cat">{tagCategoryLabel(item.cat)}</span>
              ) : null}
              {heat ? <span className="ofs-tag-suggest-heat">{heat}</span> : null}
            </span>
          </button>
        )
      })}
    </div>
  )
}
