/**
 * 多步工作流确认卡（AGUI `pipeline` 事件渲染组件）。
 *
 * 允许用户在启动前勾选/取消可选后处理步骤，确认后把选中步骤交由上层执行。
 */

import React from 'react'

import { Icon } from '../icons.jsx'

const KIND_LABELS = {
  generate: { zh: '生成', en: 'Generate' },
  batch: { zh: '批量', en: 'Batch' },
  workshop: { zh: '工坊', en: 'Workshop' },
  upscale: { zh: '放大', en: 'Upscale' },
}

export function PipelineProposalCard({ pipeline, disabled = false, locale = 'zh', onConfirm = null }) {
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
  const en = locale === 'en'
  const confirmed = Boolean(pipeline?.confirmed)

  if (!pipeline || steps.length === 0) return null

  const toggleStep = (step) => {
    if (!step.optional || disabled) return
    setCheckedMap((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
  }

  const activeSteps = steps.filter((step) => checkedMap[step.id] !== false)

  return (
    <div
      className="ofs-chat-card ofs-pipeline-card"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '12px',
        borderRadius: '10px',
        border: '1px solid var(--ofs-hairline)',
        background: 'var(--ofs-card-solid)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
        <strong style={{ fontSize: '13px' }}>{pipeline.summaryZh}</strong>
        <span style={{ fontSize: '11px', color: 'var(--ofs-ink-2)' }}>
          {en ? `${activeSteps.length}/${steps.length} steps` : `已选 ${activeSteps.length}/${steps.length} 步`}
        </span>
      </div>

      <ol style={{ margin: 0, paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
        {steps.map((step) => {
          const checked = checkedMap[step.id] !== false
          const badge = KIND_LABELS[step.kind]?.[en ? 'en' : 'zh'] || step.kind
          return (
            <li key={step.id} style={{ fontSize: '12px', opacity: checked ? 1 : 0.55 }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: step.optional ? 'pointer' : 'default' }}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!step.optional || disabled}
                  onChange={() => toggleStep(step)}
                />
                <span className="ofs-chip" style={{ fontSize: '11px', padding: '1px 6px' }}>{badge}</span>
                <span>{step.label}</span>
              </label>
            </li>
          )
        })}
      </ol>

      {pipeline.estimatedCostNote ? (
        <p style={{ margin: 0, fontSize: '11px', color: 'var(--fg-muted, inherit)' }}>{pipeline.estimatedCostNote}</p>
      ) : null}

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button
          type="button"
          className="ofs-btn ofs-btn-primary"
          disabled={disabled || confirmed || activeSteps.length === 0}
          onClick={() => onConfirm?.({ ...pipeline, steps: activeSteps })}
        >
          <Icon name={confirmed ? 'check' : 'play'} size={12} />
          {confirmed ? (en ? 'Pipeline Started' : '已启动流水线') : (en ? 'Run Pipeline' : '启动流水线')}
        </button>
      </div>
    </div>
  )
}
