/**
 * 多步工作流确认卡（AGUI `pipeline` 事件渲染组件）。
 *
 * 允许用户在启动前勾选/取消可选后处理步骤，确认后把选中步骤交由上层执行。
 */

import React from 'react'

import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'

const FALLBACK_COPY = {
  zh: {
    'studio.chat.pipeline.stepsSelected': '已选 {active}/{total} 步',
    'studio.chat.pipeline.kind.generate': '生成',
    'studio.chat.pipeline.kind.batch': '批量',
    'studio.chat.pipeline.kind.workshop': '工坊',
    'studio.chat.pipeline.kind.upscale': '放大',
    'studio.chat.pipeline.run': '开始执行',
    'studio.chat.pipeline.started': '已开始',
  },
  en: {
    'studio.chat.pipeline.stepsSelected': '{active}/{total} steps',
    'studio.chat.pipeline.kind.generate': 'Generate',
    'studio.chat.pipeline.kind.batch': 'Batch',
    'studio.chat.pipeline.kind.workshop': 'Workshop',
    'studio.chat.pipeline.kind.upscale': 'Upscale',
    'studio.chat.pipeline.run': 'Run steps',
    'studio.chat.pipeline.started': 'Started',
  },
}

function resolvePipelineText(t, locale, key, vars) {
  const table = locale === 'en' ? FALLBACK_COPY.en : FALLBACK_COPY.zh
  const raw = typeof t === 'function' ? t(key, vars) : ''
  const template = raw && raw !== key ? raw : table[key] || key
  return vars ? formatText(template, vars) : template
}

export function PipelineProposalCard({
  pipeline,
  disabled = false,
  locale = 'zh',
  t = null,
  onConfirm = null,
}) {
  const steps = Array.isArray(pipeline?.steps) ? pipeline.steps : []
  const stepsKey = steps.map((step) => `${step.id}:${step.enabled !== false ? '1' : '0'}`).join('|')
  const stepsRef = React.useRef(steps)
  stepsRef.current = steps
  const [checkedMap, setCheckedMap] = React.useState(() =>
    Object.fromEntries(steps.map((step) => [step.id, step.enabled !== false])),
  )
  React.useEffect(() => {
    void stepsKey
    setCheckedMap(Object.fromEntries(stepsRef.current.map((step) => [step.id, step.enabled !== false])))
  }, [stepsKey])
  const confirmed = Boolean(pipeline?.confirmed)

  if (!pipeline || steps.length === 0) return null

  const toggleStep = (step) => {
    if (!step.optional || disabled) return
    setCheckedMap((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
  }

  const activeSteps = steps.filter((step) => checkedMap[step.id] !== false)
  const countLabel = resolvePipelineText(t, locale, 'studio.chat.pipeline.stepsSelected', {
    active: activeSteps.length,
    total: steps.length,
  })
  const actionLabel = resolvePipelineText(
    t,
    locale,
    confirmed ? 'studio.chat.pipeline.started' : 'studio.chat.pipeline.run',
  )

  return (
    <div className="ofs-chat-card ofs-pipeline-card">
      <div className="ofs-pipeline-head">
        <strong className="ofs-pipeline-title">{pipeline.summaryZh}</strong>
        <span className="ofs-pipeline-count">{countLabel}</span>
      </div>

      <ol className="ofs-pipeline-steps">
        {steps.map((step) => {
          const checked = checkedMap[step.id] !== false
          const kindKey = `studio.chat.pipeline.kind.${step.kind}`
          const fallbackTable = locale === 'en' ? FALLBACK_COPY.en : FALLBACK_COPY.zh
          const hasKindCopy = Boolean(fallbackTable[kindKey]) || (typeof t === 'function' && t(kindKey) !== kindKey)
          const badge = hasKindCopy ? resolvePipelineText(t, locale, kindKey) : step.kind
          return (
            <li key={step.id} className={`ofs-pipeline-step${checked ? '' : ' is-unchecked'}`}>
              <label className={`ofs-pipeline-step-label${step.optional ? ' is-optional' : ''}`}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!step.optional || disabled}
                  onChange={() => toggleStep(step)}
                />
                <span className="ofs-chip ofs-pipeline-badge">{badge}</span>
                <span>{step.label}</span>
              </label>
            </li>
          )
        })}
      </ol>

      {pipeline.estimatedCostNote ? (
        <p className="ofs-pipeline-note">{pipeline.estimatedCostNote}</p>
      ) : null}

      <div className="ofs-pipeline-actions">
        <button
          type="button"
          className="ofs-btn is-primary ofs-pipeline-run"
          disabled={disabled || confirmed || activeSteps.length === 0}
          onClick={() => onConfirm?.({ ...pipeline, steps: activeSteps })}
        >
          <Icon name={confirmed ? 'check' : 'play'} size={12} />
          {actionLabel}
        </button>
      </div>
    </div>
  )
}
