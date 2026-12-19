/**
 * 工坊左侧参数区：控件优先的参数卡。
 *
 * 纯展示组件：所有状态与动作由 Workshop 主组件持有，这里只做输入 → setter 的转发，
 * 保证「参数面板」与「预览 / 应用即落盘」共用同一份状态，不出现两套读数。
 *
 * 版式原则（M4.2c Phase 1b 收束）：
 *  - **控件优先**：说明与示意图仅在用户收起时隐藏，无本地偏好时默认展开并可通过标题栏 `?` 收起；
 *  - **单行轻提示**：像素格距、接缝 MAE、帧尺寸这类客观读数保持一行，不圈成灰底教学块；
 *  - **协议信息就近**：模型许可放在「模型」标签行右侧；只有选中受限 / 需授权模型时才补一条
 *    紧凑警告，默认的免登录模型保持干净。
 */

import React from 'react'

import { WORKSHOP } from '../../../shared/contract.js'
import { evaluateWorkshopCompute } from '../../../shared/workshop-compute.js'
import { formatText } from '../../logic/format.js'
import { confidenceLevelKey } from '../../logic/workshopPerception.js'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { usePresence } from '../hooks/usePresence.js'
import { Icon } from '../icons.jsx'
import { WorkshopSample, hasWorkshopSample } from './samples.jsx'

function clampInt(value, min, max) {
  const num = Number(value)
  if (!Number.isFinite(num)) return min
  const rounded = Math.round(num)
  const lo = Number.isFinite(Number(min)) ? Number(min) : rounded
  const hi = Number.isFinite(Number(max)) ? Number(max) : rounded
  return Math.max(lo, Math.min(hi, rounded))
}

/**
 * 轻量受控数字输入：输入过程保留空串或中间值，在失焦 / 回车时做边界 clamp 并提交，
 * 同时支持上下方向键步进与 Escape 撤销当前编辑。
 */
export function WorkshopNumberInput(props) {
  const { value, min, max, step = 1, disabled = false, onCommit } = props
  const [draft, setDraft] = React.useState(() => (value === undefined || value === null ? '' : String(value)))
  const focusedRef = React.useRef(false)
  const lastCommittedRef = React.useRef(value)
  const prevPropValueRef = React.useRef(value)

  React.useEffect(() => {
    if (prevPropValueRef.current !== value) {
      prevPropValueRef.current = value
      if (!focusedRef.current || value !== lastCommittedRef.current) {
        lastCommittedRef.current = value
        setDraft(value === undefined || value === null ? '' : String(value))
      }
    }
  }, [value])

  function commitDraft() {
    const trimmed = draft.trim()
    const currentFallback = clampInt(value ?? min, min, max)
    if (!trimmed) {
      setDraft(String(currentFallback))
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) {
      setDraft(String(currentFallback))
      return
    }
    const next = clampInt(parsed, min, max)
    lastCommittedRef.current = next
    setDraft(String(next))
    if (next !== value && typeof onCommit === 'function') onCommit(next)
  }

  function handleChange(event) {
    const raw = event && event.target ? event.target.value : ''
    setDraft(raw)
    const trimmed = raw.trim()
    if (!trimmed) return
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) return
    const lo = Number.isFinite(Number(min)) ? Number(min) : parsed
    const hi = Number.isFinite(Number(max)) ? Number(max) : parsed
    if (parsed >= lo && parsed <= hi) {
      const next = Math.round(parsed)
      lastCommittedRef.current = next
      if (typeof onCommit === 'function') onCommit(next)
    }
  }

  function handleKeyDown(event) {
    if (event.key === 'Enter') {
      event.preventDefault()
      commitDraft()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      const fallback = clampInt(value ?? min, min, max)
      lastCommittedRef.current = fallback
      setDraft(String(fallback))
      event.currentTarget?.blur?.()
      return
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      const delta = (event.key === 'ArrowUp' ? 1 : -1) * (event.shiftKey ? step * 10 : step)
      const trimmed = draft.trim()
      const parsed = trimmed ? Number(trimmed) : Number(value)
      const base = Number.isFinite(parsed) ? parsed : Number(min) || 0
      const next = clampInt(base + delta, min, max)
      lastCommittedRef.current = next
      setDraft(String(next))
      if (typeof onCommit === 'function') onCommit(next)
    }
  }

  return (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      value={draft}
      onFocus={() => {
        focusedRef.current = true
      }}
      onBlur={() => {
        focusedRef.current = false
        commitDraft()
      }}
      onChange={handleChange}
      onKeyDown={handleKeyDown}
    />
  )
}

/**
 * 参数说明折叠偏好的存储键。
 *
 * 读取规则：**没有本地记录时默认展开**——让工坊工具用途与输入/输出案例直接可见，
 * 用户也可点 `?` 收起并记住偏好。
 */
const GUIDE_OPEN_KEY = 'aigc_studio_workshop_guide_open'

/** 说明面板是否展开（无记录 = 展开）。 */
export function readGuideOpen() {
  if (typeof window === 'undefined' || !window.localStorage) return true
  try {
    return window.localStorage.getItem(GUIDE_OPEN_KEY) !== '0'
  } catch {
    return true
  }
}

/** 记住说明面板的展开状态。 */
export function writeGuideOpen(open) {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(GUIDE_OPEN_KEY, open ? '1' : '0')
  } catch {}
}

/**
 * 把当前工具的客观读数翻成一句白话（单行）；没有可读的读数时返回空串（不渲染空行）。
 *
 * 只有 `pixel-snap` 需要翻译：接缝 MAE 与帧尺寸本来就已经是「数字 + 结论」的一行读数，
 * 再翻一遍只会变成第二行废话。
 *
 * @returns {string}
 */
function guideReadout(t, tool, state) {
  if (tool !== 'pixel-snap') return ''
  const detected = state.detected
  if (!detected) return ''
  if (detected.confidence > 0) {
    return formatText(t('studio.workshop.guide.readoutPixel'), {
      cell: detected.cell,
      level: t(confidenceLevelKey(detected.confidence)),
    })
  }
  return formatText(t('studio.workshop.guide.readoutPixelNone'), { cell: detected.cell })
}

/**
 * 说明面板：工具用途与处理前后的效果。内部场景分类不作为用户可见的标签。
 */
function WorkshopGuide(props) {
  const { t, tool } = props
  const showFigure = hasWorkshopSample(tool)
  return (
    <div className="ofs-workshop-guide" id="ofs-workshop-guide">
      <p className="ofs-workshop-guide-text">{t(`studio.workshop.guide.${tool}`)}</p>
      {showFigure ? (
        <figure className="ofs-workshop-guide-figure">
          <WorkshopSample tool={tool} t={t} />
          <figcaption className="ofs-workshop-guide-legend">
            <span>{t(`studio.workshop.guide.input.${tool}`)}</span>
            <span>{t(`studio.workshop.guide.result.${tool}`)}</span>
          </figcaption>
        </figure>
      ) : null}
    </div>
  )
}

/**
 * 工作室分段切换器：复用全局 `.ofs-seg` + `useSlidingThumb` 弹性滑块。
 */
function SegmentedControl(props) {
  const { options, value, onChange, ariaLabel, className = '', disabled = false } = props
  const wrapRef = React.useRef(null)
  useSlidingThumb(wrapRef, value)
  return (
    <div
      ref={wrapRef}
      className={className ? `ofs-seg ofs-workshop-seg ${className}` : 'ofs-seg ofs-workshop-seg'}
      role="group"
      aria-label={ariaLabel}
    >
      <span className="ofs-seg-thumb" aria-hidden="true" />
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            data-thumb-key={option.value}
            className={active ? 'is-on' : undefined}
            aria-pressed={active ? 'true' : 'false'}
            disabled={disabled || option.disabled}
            title={option.title}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/**
 * 工作室自定义滑块：与创作页 `ParamsSection` 同款的渐变轨道 + 滑块珠 + 可选刻度档位。
 */
function WorkshopSlider(props) {
  const { label, readout, min, max, step = 1, value, disabled = false, onChange, ticks } = props
  const [dragging, setDragging] = React.useState(false)
  const ticksRef = React.useRef(null)
  const numericValue = Number.isFinite(Number(value)) ? Number(value) : min
  const pct = max > min ? Math.max(0, Math.min(100, ((numericValue - min) / (max - min)) * 100)) : 100
  const activeTick = Array.isArray(ticks) ? ticks.find((item) => item.value === numericValue)?.value ?? '' : ''
  useSlidingThumb(ticksRef, activeTick)

  return (
    <div className="ofs-field">
      <div className="ofs-step-head">
        <span className="ofs-field-label">{label}</span>
        {readout ? (
          <span className={disabled ? 'ofs-step-readout is-fixed' : 'ofs-step-readout'}>{readout}</span>
        ) : null}
      </div>
      <div
        className={`ofs-step-slider-wrap${disabled ? ' is-disabled' : ''}${dragging ? ' is-dragging' : ''}`}
        style={{ '--ofs-step-pct': `${pct}%` }}
      >
        <div className="ofs-step-track" aria-hidden="true">
          <span className="ofs-step-track-fill" />
          <span className="ofs-step-knob" />
        </div>
        <input
          type="range"
          className="ofs-step-slider"
          min={min}
          max={max}
          step={step}
          value={numericValue}
          disabled={disabled}
          aria-label={label}
          aria-valuetext={readout || undefined}
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          onBlur={() => setDragging(false)}
          onChange={(event) => onChange(Number(event.target.value))}
        />
      </div>
      {Array.isArray(ticks) && ticks.length > 0 ? (
        <div
          className="ofs-step-ticks ofs-workshop-ticks"
          style={{ gridTemplateColumns: `repeat(${ticks.length}, minmax(0, 1fr))` }}
          ref={ticksRef}
        >
          <span className="ofs-seg-thumb ofs-step-thumb" aria-hidden="true" />
          {ticks.map((item) => {
            const active = item.value === numericValue
            return (
              <button
                key={item.value}
                type="button"
                data-thumb-key={item.value}
                className={active ? 'ofs-step-tick is-on' : 'ofs-step-tick'}
                disabled={disabled}
                onClick={() => onChange(item.value)}
              >
                {item.label}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 工作室风格切换开关：替代浏览器原生 checkbox。
 */
function WorkshopSwitch(props) {
  const { label, checked, onChange } = props
  return (
    <div className="ofs-workshop-switch-row">
      <span className="ofs-workshop-switch-label">{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked ? 'true' : 'false'}
        aria-label={label}
        className={checked ? 'ofs-workshop-switch is-on' : 'ofs-workshop-switch'}
        onClick={() => onChange(!checked)}
      >
        <span className="ofs-workshop-switch-thumb" aria-hidden="true" />
      </button>
    </div>
  )
}

/**
 * 模型 / 挡位选择：使用 `.ofs-seg` 分段控件替代下拉框，许可与对应模型就近展示。
 */
function ModelTierField(props) {
  const { t, fieldLabel, models, value, onChange, labelOf, badgeEvaluation } = props
  const list = Array.isArray(models) ? models : []
  const current = list.find((model) => model && model.id === value) || list[0] || null
  const warn = Boolean(current && (current.gated === true || current.licenseKind !== 'open'))
  const options = list.map((model) => ({
    value: model.id,
    label: typeof labelOf === 'function' ? labelOf(model) : model.label,
  }))
  const inlineLicense = current
    ? formatText(t('studio.workshop.modelLicenseInline'), {
        grade: current.grade,
        license: current.license,
      })
    : ''
  return (
    <>
      <div className="ofs-field">
        <span className="ofs-workshop-field-label">
          <span>{fieldLabel}</span>
          {current ? (
            <span className="ofs-workshop-field-note" data-license={current.licenseKind}>
              {typeof labelOf === 'function' ? `${current.label} · ${inlineLicense}` : inlineLicense}
              {badgeEvaluation ? <ComputeBadge t={t} evaluation={badgeEvaluation} /> : null}
            </span>
          ) : null}
        </span>
        <SegmentedControl
          ariaLabel={fieldLabel}
          options={options}
          value={current ? current.id : value}
          onChange={onChange}
        />
      </div>
      {warn ? (
        <p className="ofs-workshop-model-warn" data-license={current.licenseKind}>
          <Icon name="alert" size={12} />
          <span>{current.note}</span>
        </p>
      ) : null}
    </>
  )
}

const COMPUTE_BADGE_KEY = Object.freeze({
  'edge-fast': 'studio.workshop.compute.badge.edgeFast',
  'local-ready': 'studio.workshop.compute.badge.localReady',
  'cloud-recommended': 'studio.workshop.compute.badge.cloudRecommended',
  'cloud-only': 'studio.workshop.compute.badge.cloudOnly',
})

const COMPUTE_REASON_KEY = Object.freeze({
  'edge-ready': 'studio.workshop.compute.reason.edge',
  'local-ample': 'studio.workshop.compute.reason.local',
  checking: 'studio.workshop.compute.reason.checking',
  platform: 'studio.workshop.compute.reason.platform',
  gpu: 'studio.workshop.compute.reason.gpu',
  busy: 'studio.workshop.compute.reason.busy',
  memory: 'studio.workshop.compute.reason.memory',
  disk: 'studio.workshop.compute.reason.disk',
  'cloud-only': 'studio.workshop.compute.reason.cloudOnly',
  model: 'studio.workshop.compute.reason.model',
})

/** 四态算力徽章：颜色只表达层级，不抢主操作按钮的视觉权重。 */
function ComputeBadge({ t, evaluation }) {
  if (!evaluation?.badge) return null
  const key = COMPUTE_BADGE_KEY[evaluation.badge]
  if (!key) return null
  return (
    <span
      className={`ofs-workshop-compute-badge is-${evaluation.badge}`}
      data-badge={evaluation.badge}
      title={evaluation.reason || ''}
    >
      {t(key)}
    </span>
  )
}

/** 本机可跑但当前停在云端时的非阻塞建议条（绝不使用 modal）。 */
function LocalComputeSuggestion(props) {
  const { t, capability, onLocal, onCloud } = props
  if (!capability?.localEligible) return null
  const vram = Number.isFinite(Number(capability.freeVramMb))
    ? (Number(capability.freeVramMb) / 1024).toFixed(1)
    : '—'
  return (
    <div className="ofs-workshop-compute-suggest" role="status" data-compute-suggestion="local">
      <div className="ofs-workshop-compute-suggest-copy">
        <strong>{formatText(t('studio.workshop.compute.suggest.title'), {
          gpu: capability.gpuName || 'NVIDIA GPU',
          vram,
        })}</strong>
        <span>
          {capability.downloadText
            ? formatText(t('studio.workshop.compute.suggest.download'), { size: capability.downloadText })
            : t('studio.workshop.compute.suggest.cached')}
        </span>
      </div>
      <div className="ofs-workshop-compute-suggest-actions">
        <button type="button" className="ofs-workshop-compute-suggest-primary" onClick={onLocal}>
          {t('studio.workshop.compute.suggest.local')}
        </button>
        <button type="button" className="ofs-workshop-compute-suggest-quiet" onClick={onCloud}>
          {t('studio.workshop.compute.suggest.cloud')}
        </button>
      </div>
    </div>
  )
}

function localNoteOf(t, evaluation) {
  if (evaluation?.needsDownload === true && evaluation.downloadText) {
    return formatText(t('studio.workshop.compute.localDownload'), { size: evaluation.downloadText })
  }
  if (evaluation?.localEligible) return t('studio.workshop.compute.localReady')
  const key = COMPUTE_REASON_KEY[evaluation?.reasonCode] || 'studio.workshop.compute.reason.checking'
  return t(key)
}

function spatialModels(t, models) {
  return models.map((model) => ({
    ...model,
    grade: t(`studio.workshop.spatial.model.${model.id}.grade`),
    note: t(`studio.workshop.spatial.model.${model.id}.note`),
    license: model.id === 'ic-light' ? t('studio.workshop.spatial.licenseNonCommercial') : model.license,
  }))
}

/** 空间工具共享深度来源与状态；主操作始终留在参数卡底部。 */
function SpatialDepthSetup(props) {
  const {
    t, depthState, depthBusy, depthExecution, setDepthExecution,
    edgeDepthModel, setEdgeDepthModel,
    depthLocalModel, setDepthLocalModel, depthLocalCapability, depthCloudModel,
    setDepthCloudModel, onComputeDepth, onUseDepthAsControl, disabled,
    hasLdi, keepLdiOnRecompute,
  } = props
  const ready = Boolean(depthState?.depth)
  const edgeModels = [
    {
      id: 'da3-small-int8',
      label: 'DA3-Small',
      grade: t('studio.workshop.spatial.model.da3-small-int8.grade'),
      note: t('studio.workshop.spatial.model.da3-small-int8.note'),
      license: 'Apache-2.0',
    },
    {
      id: 'zipdepth-base-fp32',
      label: 'ZipDepth Base FP32',
      grade: t('studio.workshop.spatial.model.zipdepth.experimental'),
      note: t('studio.workshop.spatial.model.zipdepth-base-fp32.note'),
      license: 'MIT',
    },
  ]
  const sourceKey = depthState?.source === 'cloud'
    ? 'studio.workshop.depth.sourceCloud'
    : depthState?.source === 'local-cuda'
      ? 'studio.workshop.depth.sourceLocalCuda'
      : 'studio.workshop.depth.sourceLocal'
  const readyText = depthState?.source === 'channel'
    ? t('studio.workshop.depth.readyChannel')
    : formatText(t('studio.workshop.depth.ready'), {
        source: t(sourceKey), ms: Math.max(0, Math.round(Number(depthState?.elapsedMs) || 0)),
      })
  const text = depthBusy
    ? t(depthBusy === 'edge' ? 'studio.workshop.depth.loadingLocal'
      : depthBusy === 'local' ? 'studio.workshop.depth.loadingLocalCuda'
        : 'studio.workshop.depth.loadingCloud')
    : ready ? readyText : t('studio.workshop.depth.empty')
  const isQualityDepth = depthExecution === 'local' || depthExecution === 'cloud'
  return (
    <div className="ofs-workshop-depth-setup">
      <div className="ofs-workshop-depth-state" data-ready={ready ? 'true' : 'false'}
        data-busy={depthBusy ? 'true' : undefined} role="status" aria-live="polite">
        <span className="ofs-workshop-depth-dot" aria-hidden="true" />
        <span>{text}</span>
      </div>
      {ready ? (
        <>
          <div className="ofs-workshop-depth-actions">
            {typeof onUseDepthAsControl === 'function' ? (
              <button type="button" className="ofs-chip ofs-workshop-depth-control"
                disabled={disabled || Boolean(depthBusy)} onClick={onUseDepthAsControl}>
                {t('studio.workshop.depth.useAsControl')}
              </button>
            ) : null}
            <button type="button" className="ofs-chip ofs-workshop-depth-reset"
              disabled={disabled || Boolean(depthBusy)}
              onClick={() => onComputeDepth(
                depthExecution,
                keepLdiOnRecompute && hasLdi ? { ldi: true, reuseDepth: false } : {},
              )}>
              {t('studio.workshop.depth.recompute')}
            </button>
          </div>
          {keepLdiOnRecompute && hasLdi ? (
            <p className="ofs-workshop-compute-note">{t('studio.workshop.depthFx.recomputeKeepFillHint')}</p>
          ) : null}
        </>
      ) : (
        <>
          <div className="ofs-field">
            <span className="ofs-workshop-field-label">
              <span>{t('studio.workshop.depth.execution')}</span>
            </span>
            <SegmentedControl ariaLabel={t('studio.workshop.depth.execution')}
              options={[
                { value: 'edge', label: t('studio.workshop.depth.execution.edge') },
                { value: 'quality', label: t('studio.workshop.depth.execution.quality') },
              ]}
              value={isQualityDepth ? 'quality' : 'edge'}
              onChange={(next) => {
                if (next === 'edge') setDepthExecution('edge')
                else setDepthExecution(depthLocalCapability?.localEligible ? 'local' : 'cloud')
              }}
              disabled={disabled || Boolean(depthBusy)} />
          </div>
          <fieldset className="ofs-workshop-spatial-fields" disabled={disabled || Boolean(depthBusy)}>
            {!isQualityDepth ? (
              <>
                <ModelTierField
                  t={t}
                  fieldLabel={t('studio.workshop.depth.edgeModel')}
                  models={spatialModels(t, edgeModels)}
                  value={edgeDepthModel}
                  onChange={setEdgeDepthModel}
                />
                <p className="ofs-workshop-compute-note">{t(edgeDepthModel === 'zipdepth-base-fp32'
                  ? 'studio.workshop.depth.zipdepthNote'
                  : 'studio.workshop.depth.localNote')}</p>
              </>
            ) : (
              <>
                <div className="ofs-field ofs-workshop-compute">
                  <span className="ofs-workshop-field-label">
                    <span>{t('studio.workshop.pbr.execution')}</span>
                    <ComputeBadge t={t} evaluation={depthLocalCapability} />
                  </span>
                  <SegmentedControl
                    ariaLabel={t('studio.workshop.pbr.execution')}
                    className="ofs-workshop-compute-seg"
                    options={[
                      {
                        value: 'local',
                        label: t('studio.workshop.depth.execution.localCuda'),
                        disabled: !depthLocalCapability?.localEligible,
                        title: !depthLocalCapability?.localEligible ? localNoteOf(t, depthLocalCapability) : undefined,
                      },
                      { value: 'cloud', label: t('studio.workshop.pbr.execution.cloud') },
                    ]}
                    value={depthExecution === 'local' ? 'local' : 'cloud'}
                    onChange={setDepthExecution}
                    disabled={disabled || Boolean(depthBusy)}
                  />
                  <p className="ofs-workshop-compute-note" role="status">
                    {depthExecution === 'local'
                      ? localNoteOf(t, depthLocalCapability)
                      : (depthLocalCapability?.localEligible
                          ? t('studio.workshop.depth.cloudNote')
                          : t(COMPUTE_REASON_KEY[depthLocalCapability?.reasonCode] || 'studio.workshop.compute.reason.checking'))}
                  </p>
                </div>
                <ModelTierField t={t}
                  fieldLabel={t(depthExecution === 'cloud' ? 'studio.workshop.depth.cloudModel' : 'studio.workshop.depth.localModel')}
                  models={spatialModels(t, WORKSHOP.depth.models.filter((model) => model.runtime === 'gpu-worker'))}
                  value={depthExecution === 'cloud' ? depthCloudModel : depthLocalModel}
                  onChange={depthExecution === 'cloud' ? setDepthCloudModel : setDepthLocalModel} />
              </>
            )}
          </fieldset>
        </>
      )}
    </div>
  )
}

function SpatialDepthAction({ t, depthBusy, disabled, canApply, depthExecution, onComputeDepth, onCancelDepth }) {
  return (
    <div className="ofs-workshop-actions">
      {depthBusy && typeof onCancelDepth === 'function' ? (
        <button type="button" className="ofs-workshop-cancel ofs-workshop-depth-cancel" onClick={onCancelDepth}>
          {t('studio.workshop.cancel')}
        </button>
      ) : null}
      <button type="button" className="ofs-workshop-apply ofs-workshop-run"
        disabled={disabled || Boolean(depthBusy) || !canApply} onClick={() => onComputeDepth(depthExecution)}>
        <Icon name="mountains" size={14} />
        {t(depthBusy ? 'studio.workshop.depth.busy' : 'studio.workshop.depth.run')}
      </button>
    </div>
  )
}

/** 无嵌套卡片的进阶参数；折叠行保留当前读数。 */
function SpatialDetails({ label, readout, children }) {
  return (
    <details className="ofs-workshop-spatial-details">
      <summary>
        <span>{label}</span>
        <span className="ofs-workshop-spatial-summary">{readout}</span>
        <Icon name="chevronDown" size={12} />
      </summary>
      <div className="ofs-workshop-spatial-detail-body">{children}</div>
    </details>
  )
}

const VECTOR_PRESETS = [
  { id: 'icon', patch: { colorPrecision: 6, filterSpeckle: 4, colormode: 'color', hierarchy: 'stacked', mode: 'spline' } },
  { id: 'illustration', patch: { colorPrecision: 8, filterSpeckle: 2, colormode: 'color', hierarchy: 'stacked', mode: 'spline' } },
  { id: 'lineart', patch: { colorPrecision: 4, filterSpeckle: 6, colormode: 'binary', hierarchy: 'cutout', mode: 'polygon' } },
]

const VECTOR_DETAILS = [
  { id: 'simple', colorPrecision: 4, filterSpeckle: 8 },
  { id: 'balanced', colorPrecision: 6, filterSpeckle: 4 },
  { id: 'fine', colorPrecision: 8, filterSpeckle: 1 },
]

const SPRITE_PRESETS = [
  { rows: 2, cols: 2 },
  { rows: 4, cols: 4 },
  { rows: 1, cols: 4 },
  { rows: 4, cols: 1 },
]

export function WorkshopParams(props) {
  const {
    t,
    tool,
    guideOpen,
    computeHardware,
    pixel,
    setPixel,
    sprite,
    setSprite,
    tile,
    setTile,
    vector,
    setVector,
    cutoutTier,
    setCutoutTier,
    cutoutModel,
    setCutoutModel,
    cutoutExecution,
    setCutoutExecution,
    cutoutEdgeCapability,
    cutoutCapability,
    cutoutSuggestion,
    onRunCutout,
    pbrExecution,
    setPbrExecution,
    pbrCapability,
    pbrSuggestion,
    pbrModel,
    setPbrModel,
    pbrSteps,
    setPbrSteps,
    depthFx,
    setDepthFx,
    depthState,
    depthBusy,
    depthReady,
    depthExecution,
    setDepthExecution,
    edgeDepthModel,
    setEdgeDepthModel,
    depthLocalModel,
    setDepthLocalModel,
    depthLocalCapability,
    depthCloudModel,
    setDepthCloudModel,
    onComputeDepth,
    legacyParallaxBlocked,
    onRecenterParallax,
    spatial3dgsEnabled,
    onRunSpatial3dgs,
    onUseDepthAsControl,
    onCancelDepth,
    onClearSpatialPoints,
    onUndoLastStroke,
    onCancelSpatial,
    onResetSpatial,
    relight,
    setRelight,
    materialReady,
    relightExecution,
    setRelightExecution,
    relightCapability,
    relightSuggestion,
    onRunRelight,
    detected,
    seam,
    spriteFrames,
    svgStats,
    busy,
    opRunning,
    canApply,
    canRunGpu,
    status,
    onDetect,
    onApply,
    onVectorize,
    onRunLocalCutout,
    onCancelCutout,
    onRunGpu,
    modelReady,
  } = props

  const handleResetSpatial = onResetSpatial || onCancelSpatial

  const [vectorAdvOpen, setVectorAdvOpen] = React.useState(false)
  const guidePresence = usePresence(guideOpen, 150)
  const disabled = busy !== '' || (['depth-fx', 'relight'].includes(tool) && Boolean(opRunning))
  const isParallax = tool === 'depth-fx' && depthFx.mode === 'parallax'
  const hasLdi = Boolean(depthState?.bgInpaint && depthState?.bgDepth)
  const depthProps = {
    t, computeHardware, depthState, depthBusy, depthExecution, setDepthExecution,
    edgeDepthModel, setEdgeDepthModel,
    depthLocalModel, setDepthLocalModel, depthLocalCapability, depthCloudModel,
    setDepthCloudModel, onComputeDepth, spatial3dgsEnabled, onRunSpatial3dgs,
    onUseDepthAsControl, onCancelDepth, disabled, canApply,
    hasLdi, keepLdiOnRecompute: isParallax,
  }
  const readout = guideReadout(t, tool, { detected })
  // 说明与控件独立滚动，提交和状态留在固定底部，长内容不推走按钮。
  const withGuide = (body, actions) => (
    <>
      <div className="ofs-workshop-param-content" role="region" aria-label={t(`studio.workshop.tool.${tool}`)} tabIndex={0}>
        {guidePresence.mounted ? (
          <div className="ofs-workshop-guide-reveal" data-exiting={guidePresence.exiting ? 'true' : undefined}>
            <div className="ofs-workshop-guide-clip">
              <WorkshopGuide t={t} tool={tool} />
            </div>
          </div>
        ) : null}
        {readout ? <p className="ofs-workshop-guide-readout">{readout}</p> : null}
        {body}
      </div>
      <div className="ofs-workshop-param-footer">
        {actions}
        {status ? <p className="ofs-workshop-status" role="status" aria-live="polite">{status}</p> : null}
      </div>
    </>
  )

  if (tool === 'pixel-snap') {
    return withGuide(
      <div className="ofs-workshop-params-grid">
        <div className="ofs-workshop-param-row">
          <label className="ofs-field">
            <span>{t('studio.workshop.grid')}</span>
            <WorkshopNumberInput
              min={WORKSHOP.pixel.grid.min}
              max={WORKSHOP.pixel.grid.max}
              value={pixel.cell}
              onCommit={(cell) => setPixel({ cell })}
            />
          </label>
          <label className="ofs-field">
            <span>{t('studio.workshop.colors')}</span>
            <WorkshopNumberInput
              min={WORKSHOP.pixel.colors.min}
              max={WORKSHOP.pixel.colors.max}
              value={pixel.colors}
              onCommit={(colors) => setPixel({ colors })}
            />
          </label>
        </div>
        <div className="ofs-workshop-param-row">
          <label className="ofs-field">
            <span>{t('studio.workshop.alphaThreshold')}</span>
            <WorkshopNumberInput
              min={WORKSHOP.pixel.alphaThreshold.min}
              max={WORKSHOP.pixel.alphaThreshold.max}
              value={pixel.alphaThreshold}
              onCommit={(alphaThreshold) => setPixel({ alphaThreshold })}
            />
          </label>
          <label className="ofs-field">
            <span>{t('studio.workshop.scale')}</span>
            <WorkshopNumberInput
              min={WORKSHOP.pixel.scale.min}
              max={WORKSHOP.pixel.scale.max}
              value={pixel.scale}
              onCommit={(scale) => setPixel({ scale })}
            />
          </label>
        </div>
      </div>,
      <div className="ofs-workshop-actions">
        <button type="button" className="ofs-chip ofs-workshop-detect" disabled={disabled} onClick={onDetect}>
          {t('studio.workshop.detect')}
        </button>
        <button type="button" className="ofs-workshop-apply" disabled={disabled || !canApply} onClick={onApply}>
          {t('studio.workshop.apply')}
        </button>
      </div>,
    )
  }

  if (tool === 'sprite-slice') {
    const frameCount = spriteFrames && Array.isArray(spriteFrames.frames) ? spriteFrames.frames.length : 0
    const totalCells = (Number(sprite.rows) || 1) * (Number(sprite.cols) || 1)
    const frameSize = spriteFrames && spriteFrames.atlas && spriteFrames.atlas.meta
      ? spriteFrames.atlas.meta.frameSize
      : null
    const fps = Math.max(1, Math.round((1000 / Math.max(20, Number(sprite.frameMs) || 120)) * 10) / 10)
    const sliderMin = WORKSHOP.sprite.frameMs.min
    const sliderMax = Math.min(500, WORKSHOP.sprite.frameMs.max)
    const frameMsValue = Math.min(sliderMax, Math.max(sliderMin, Number(sprite.frameMs) || WORKSHOP.sprite.frameMs.default))
    return withGuide(
      <div className="ofs-workshop-params-grid">
        <div className="ofs-field">
          <span className="ofs-workshop-field-label">
            <span>{t('studio.workshop.sprite.preset')}</span>
            <span className="ofs-workshop-field-note">{`${sprite.rows} × ${sprite.cols}`}</span>
          </span>
          <div className="ofs-workshop-presets" role="group" aria-label={t('studio.workshop.sprite.preset')}>
            {SPRITE_PRESETS.map((preset) => {
              const active = sprite.rows === preset.rows && sprite.cols === preset.cols
              return (
                <button
                  key={`${preset.rows}x${preset.cols}`}
                  type="button"
                  className={active ? 'ofs-workshop-preset is-on' : 'ofs-workshop-preset'}
                  aria-pressed={active ? 'true' : 'false'}
                  onClick={() => setSprite({ rows: preset.rows, cols: preset.cols })}
                >
                  {`${preset.rows}×${preset.cols}`}
                </button>
              )
            })}
          </div>
        </div>
        <div className="ofs-workshop-param-row">
          <label className="ofs-field">
            <span>{t('studio.workshop.rows')}</span>
            <WorkshopNumberInput
              min={WORKSHOP.sprite.rows.min}
              max={WORKSHOP.sprite.rows.max}
              value={sprite.rows}
              onCommit={(rows) => setSprite({ rows })}
            />
          </label>
          <label className="ofs-field">
            <span>{t('studio.workshop.cols')}</span>
            <WorkshopNumberInput
              min={WORKSHOP.sprite.cols.min}
              max={WORKSHOP.sprite.cols.max}
              value={sprite.cols}
              onCommit={(cols) => setSprite({ cols })}
            />
          </label>
        </div>
        <WorkshopSlider
          label={t('studio.workshop.sprite.rate')}
          readout={`${sprite.frameMs}ms · ${formatText(t('studio.workshop.sprite.fps'), { fps })}`}
          min={sliderMin}
          max={sliderMax}
          step={10}
          value={frameMsValue}
          onChange={(next) => setSprite({ frameMs: next })}
          ticks={[
            { value: 80, label: t('studio.workshop.sprite.rate.fast') },
            { value: 120, label: t('studio.workshop.sprite.rate.normal') },
            { value: 200, label: t('studio.workshop.sprite.rate.slow') },
          ]}
        />
        <WorkshopSwitch
          label={t('studio.workshop.trimAlpha')}
          checked={sprite.trimAlpha === true}
          onChange={(next) => setSprite({ trimAlpha: next })}
        />
        {frameSize ? (
          <div className="ofs-workshop-stat-card">
            <div className="ofs-workshop-stat-grid">
              <div className="ofs-workshop-stat-item">
                <span className="ofs-workshop-stat-label">{t('studio.workshop.sprite.validFrames')}</span>
                <strong className="ofs-workshop-stat-val">{`${frameCount} / ${totalCells}`}</strong>
              </div>
              <div className="ofs-workshop-stat-item">
                <span className="ofs-workshop-stat-label">{t('studio.workshop.sprite.frameSizeLabel')}</span>
                <strong className="ofs-workshop-stat-val">{`${frameSize.w} × ${frameSize.h}`}</strong>
              </div>
            </div>
          </div>
        ) : null}
      </div>,
      <div className="ofs-workshop-actions">
        <button type="button" className="ofs-workshop-apply" disabled={disabled || !canApply} onClick={onApply}>
          {t('studio.workshop.apply')}
        </button>
      </div>,
    )
  }

  if (tool === 'tile') {
    const blendPct = Math.round((Number(tile.blendRatio) || WORKSHOP.tile.blendRatio.default) * 100)
    const tileMode = tile.blend === true ? 'blend' : 'original'
    return withGuide(
      <div className="ofs-workshop-params-grid">
        {seam ? (
          <div className="ofs-workshop-stat-card">
            <div className="ofs-workshop-stat-head">
              <span className={seam.isSeamless ? 'ofs-workshop-seam is-ok' : 'ofs-workshop-seam is-bad'}>
                {t(seam.isSeamless ? 'studio.workshop.seamOk' : 'studio.workshop.seamBad')}
              </span>
              <span className="ofs-workshop-field-note">
                {formatText(t('studio.workshop.tile.seamThreshold'), { threshold: seam.threshold })}
              </span>
            </div>
            <div className="ofs-workshop-stat-grid">
              <div className="ofs-workshop-stat-item">
                <span className="ofs-workshop-stat-label">{t('studio.workshop.tile.seamH')}</span>
                <strong className="ofs-workshop-stat-val">{Number(seam.horizontalSeamMae).toFixed(2)}</strong>
              </div>
              <div className="ofs-workshop-stat-item">
                <span className="ofs-workshop-stat-label">{t('studio.workshop.tile.seamV')}</span>
                <strong className="ofs-workshop-stat-val">{Number(seam.verticalSeamMae).toFixed(2)}</strong>
              </div>
            </div>
          </div>
        ) : null}
        <div className="ofs-field">
          <span className="ofs-workshop-field-label">
            <span>{t('studio.workshop.tile.mode')}</span>
          </span>
          <SegmentedControl
            ariaLabel={t('studio.workshop.tile.mode')}
            options={[
              { value: 'original', label: t('studio.workshop.tile.modeOriginal') },
              { value: 'blend', label: t('studio.workshop.tile.modeBlend') },
            ]}
            value={tileMode}
            onChange={(next) => setTile({ blend: next === 'blend' })}
          />
        </div>
        <WorkshopSlider
          label={t('studio.workshop.blendRatio')}
          readout={`${blendPct}%`}
          min={WORKSHOP.tile.blendRatio.min}
          max={WORKSHOP.tile.blendRatio.max}
          step={0.01}
          value={tile.blendRatio}
          disabled={tile.blend !== true}
          onChange={(next) => setTile({ blendRatio: next || WORKSHOP.tile.blendRatio.default })}
        />
      </div>,
      <div className="ofs-workshop-actions">
        <button type="button" className="ofs-workshop-apply" disabled={disabled || !canApply} onClick={onApply}>
          {t('studio.workshop.apply')}
        </button>
      </div>,
    )
  }

  if (tool === 'vectorize') {
    const activePreset = VECTOR_PRESETS.find((preset) =>
      Object.entries(preset.patch).every(([key, val]) => vector[key] === val),
    )?.id || ''
    const activeDetail = VECTOR_DETAILS.find((item) =>
      item.colorPrecision === vector.colorPrecision && item.filterSpeckle === vector.filterSpeckle,
    )?.id || ''
    return withGuide(
      <div className="ofs-workshop-params-grid">
        <div className="ofs-field">
          <span className="ofs-workshop-field-label">
            <span>{t('studio.workshop.vector.preset')}</span>
          </span>
          <div className="ofs-workshop-presets" role="group" aria-label={t('studio.workshop.vector.preset')}>
            {VECTOR_PRESETS.map((preset) => {
              const active = activePreset === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={active ? 'ofs-workshop-preset is-on' : 'ofs-workshop-preset'}
                  aria-pressed={active ? 'true' : 'false'}
                  onClick={() => setVector(preset.patch)}
                >
                  {t(`studio.workshop.vector.preset.${preset.id}`)}
                </button>
              )
            })}
          </div>
        </div>
        <div className="ofs-workshop-param-row">
          <div className="ofs-field">
            <span className="ofs-workshop-field-label">
              <span>{t('studio.workshop.colormode')}</span>
            </span>
            <SegmentedControl
              ariaLabel={t('studio.workshop.colormode')}
              options={WORKSHOP.vector.colormode.map((value) => ({
                value,
                label: t(`studio.workshop.vector.colormode.${value}`),
              }))}
              value={vector.colormode}
              onChange={(next) => setVector({ colormode: next })}
            />
          </div>
          <div className="ofs-field">
            <span className="ofs-workshop-field-label">
              <span>{t('studio.workshop.mode')}</span>
            </span>
            <SegmentedControl
              ariaLabel={t('studio.workshop.mode')}
              options={WORKSHOP.vector.mode.map((value) => ({
                value,
                label: t(`studio.workshop.vector.mode.${value}`),
              }))}
              value={vector.mode}
              onChange={(next) => setVector({ mode: next })}
            />
          </div>
        </div>
        <div className="ofs-field">
          <span className="ofs-workshop-field-label">
            <span>{t('studio.workshop.vector.detail')}</span>
          </span>
          <SegmentedControl
            ariaLabel={t('studio.workshop.vector.detail')}
            options={VECTOR_DETAILS.map((item) => ({
              value: item.id,
              label: t(`studio.workshop.vector.detail.${item.id}`),
            }))}
            value={activeDetail}
            onChange={(id) => {
              const match = VECTOR_DETAILS.find((item) => item.id === id)
              if (match) setVector({ colorPrecision: match.colorPrecision, filterSpeckle: match.filterSpeckle })
            }}
          />
        </div>
        <button
          type="button"
          className="ofs-workshop-adv-toggle"
          aria-expanded={vectorAdvOpen ? 'true' : 'false'}
          onClick={() => setVectorAdvOpen((prev) => !prev)}
        >
          <span>{t('studio.workshop.vector.advanced')}</span>
          <Icon name={vectorAdvOpen ? 'chevronDown' : 'chevronRight'} size={12} />
        </button>
        {vectorAdvOpen ? (
          <div className="ofs-workshop-adv-box">
            <div className="ofs-workshop-param-row">
              <label className="ofs-field">
                <span>{t('studio.workshop.colorPrecision')}</span>
                <WorkshopNumberInput
                  min={WORKSHOP.vector.colorPrecision.min}
                  max={WORKSHOP.vector.colorPrecision.max}
                  value={vector.colorPrecision}
                  onCommit={(colorPrecision) => setVector({ colorPrecision })}
                />
              </label>
              <label className="ofs-field">
                <span>{t('studio.workshop.filterSpeckle')}</span>
                <WorkshopNumberInput
                  min={WORKSHOP.vector.filterSpeckle.min}
                  max={WORKSHOP.vector.filterSpeckle.max}
                  value={vector.filterSpeckle}
                  onCommit={(filterSpeckle) => setVector({ filterSpeckle })}
                />
              </label>
            </div>
            <label className="ofs-field">
              <span>{t('studio.workshop.hierarchy')}</span>
              <select value={vector.hierarchy} onChange={(event) => setVector({ hierarchy: event.target.value })}>
                {WORKSHOP.vector.hierarchy.map((value) => (
                  <option key={value} value={value}>{t(`studio.workshop.vector.hierarchy.${value}`)}</option>
                ))}
              </select>
            </label>
          </div>
        ) : null}
        {svgStats ? (
          <div className="ofs-workshop-stat-card">
            <div className="ofs-workshop-stat-head">
              <span className="ofs-workshop-stat-label">{t('studio.workshop.channel.svg')}</span>
              <strong className="ofs-workshop-stat-val">
                {formatText(t('studio.workshop.vector.stats'), svgStats)}
              </strong>
            </div>
          </div>
        ) : null}
      </div>,
      <div className="ofs-workshop-actions">
        <button
          type="button"
          className="ofs-workshop-apply ofs-workshop-vectorize"
          disabled={disabled || !canApply}
          onClick={onVectorize}
        >
          <Icon name="vector" size={14} />
          {busy === 'vectorize' ? t('studio.workshop.vectorizeBusy') : t('studio.workshop.vectorizeRun')}
        </button>
      </div>,
    )
  }

  if (tool === 'cutout') {
    const isQuality = cutoutTier === 'quality'
    const cutoutModels = WORKSHOP.cutout.models.filter((model) => model.implemented !== false)
    const activeEdgeCapability = cutoutEdgeCapability || evaluateWorkshopCompute(computeHardware, {
      op: WORKSHOP.cutout.op,
      model: 'rmbg-1.4',
    })
    return withGuide(
      <div className="ofs-workshop-params-grid">
        <div className="ofs-field">
          <span className="ofs-workshop-field-label">
            <span>{t('studio.workshop.cutout.mode')}</span>
            {!isQuality ? <ComputeBadge t={t} evaluation={activeEdgeCapability} /> : null}
          </span>
          <SegmentedControl
            ariaLabel={t('studio.workshop.cutout.mode')}
            options={[
              { value: 'speed', label: t('studio.workshop.cutout.speed') },
              { value: 'quality', label: t('studio.workshop.cutout.quality') },
            ]}
            value={isQuality ? 'quality' : 'speed'}
            onChange={setCutoutTier}
            disabled={disabled || busy === 'cutout' || Boolean(opRunning)}
          />
        </div>
        {!isQuality ? (
          <p className="ofs-workshop-model-warn" data-license="non-commercial">
            <Icon name="alert" size={12} />
            <span className="ofs-workshop-cutout-note">{t('studio.workshop.cutout.localNote')}</span>
          </p>
        ) : (
          <>
            {cutoutSuggestion ? (
              <LocalComputeSuggestion
                t={t}
                capability={cutoutCapability}
                onLocal={() => setCutoutExecution('local')}
                onCloud={() => setCutoutExecution('cloud')}
              />
            ) : null}
            <div className="ofs-field ofs-workshop-compute">
              <span className="ofs-workshop-field-label">
                <span>{t('studio.workshop.pbr.execution')}</span>
                <ComputeBadge t={t} evaluation={cutoutCapability} />
              </span>
              <SegmentedControl
                ariaLabel={t('studio.workshop.pbr.execution')}
                className="ofs-workshop-compute-seg"
                options={[
                  {
                    value: 'local',
                    label: t('studio.workshop.pbr.execution.local'),
                    disabled: !cutoutCapability?.localEligible,
                    title: !cutoutCapability?.localEligible ? localNoteOf(t, cutoutCapability) : undefined,
                  },
                  { value: 'cloud', label: t('studio.workshop.pbr.execution.cloud') },
                ]}
                value={cutoutExecution || 'cloud'}
                onChange={setCutoutExecution}
                disabled={disabled || Boolean(opRunning)}
              />
              <p className="ofs-workshop-compute-note" role="status">
                {cutoutExecution === 'local'
                  ? localNoteOf(t, cutoutCapability)
                  : (cutoutCapability?.localEligible
                      ? t('studio.workshop.cutout.cloudNote')
                      : t(COMPUTE_REASON_KEY[cutoutCapability?.reasonCode] || 'studio.workshop.compute.reason.checking'))}
              </p>
            </div>
            <ModelTierField
              t={t}
              fieldLabel={t('studio.workshop.model')}
              models={cutoutModels}
              value={cutoutModel}
              onChange={setCutoutModel}
              badgeEvaluation={cutoutCapability}
            />
            <p className="ofs-workshop-compute-note">{t('studio.workshop.cutout.extremeNote')}</p>
          </>
        )}
      </div>,
      <div className="ofs-workshop-actions">
        {!isQuality && busy === 'cutout' && typeof onCancelCutout === 'function' ? (
          <button
            type="button"
            className="ofs-workshop-cancel ofs-workshop-cutout-cancel"
            onClick={onCancelCutout}
          >
            {t('studio.workshop.cancel')}
          </button>
        ) : null}
        <button
          type="button"
          className="ofs-workshop-apply ofs-workshop-run"
          disabled={isQuality ? (disabled || !canRunGpu || !modelReady || Boolean(opRunning)) : (disabled || !canApply || !modelReady)}
          onClick={onRunCutout || onRunLocalCutout}
        >
          <Icon name="focus" size={14} />
          {busy === 'cutout'
            ? t('studio.workshop.cutout.busy')
            : (isQuality && opRunning ? t('studio.workshop.opBusy') : t('studio.workshop.runCutout'))}
        </button>
      </div>,
    )
  }

  if (tool === 'pbr') {
    const pbrTierKey = pbrSteps <= 2 ? 'fast' : (pbrSteps <= 5 ? 'balanced' : 'fine')
    return withGuide(
      <div className="ofs-workshop-params-grid">
        {pbrSuggestion ? (
          <LocalComputeSuggestion
            t={t}
            capability={pbrCapability}
            onLocal={() => setPbrExecution('local')}
            onCloud={() => setPbrExecution('cloud')}
          />
        ) : null}
        <div className="ofs-field ofs-workshop-compute">
          <span className="ofs-workshop-field-label">
            <span>{t('studio.workshop.pbr.execution')}</span>
            <ComputeBadge t={t} evaluation={pbrCapability} />
          </span>
          <SegmentedControl
            ariaLabel={t('studio.workshop.pbr.execution')}
            className="ofs-workshop-compute-seg"
            options={[
              { value: 'local', label: t('studio.workshop.pbr.execution.local'), disabled: !pbrCapability?.localEligible,
                title: !pbrCapability?.localEligible ? localNoteOf(t, pbrCapability) : undefined },
              { value: 'cloud', label: t('studio.workshop.pbr.execution.cloud') },
            ]}
            value={pbrExecution || 'cloud'}
            onChange={setPbrExecution}
            disabled={disabled}
          />
          <p className="ofs-workshop-compute-note" role="status">
            {pbrExecution === 'local'
              ? localNoteOf(t, pbrCapability)
              : (pbrCapability?.localEligible
                  ? t('studio.workshop.pbr.cloudNote')
                  : t(COMPUTE_REASON_KEY[pbrCapability?.reasonCode] || 'studio.workshop.compute.reason.checking'))}
          </p>
        </div>
        <ModelTierField
          t={t}
          fieldLabel={t('studio.workshop.model')}
          models={WORKSHOP.pbr.models.filter((model) => model.implemented !== false)}
          value={pbrModel}
          onChange={setPbrModel}
          badgeEvaluation={pbrCapability}
        />
        <WorkshopSlider
          label={t('studio.workshop.steps')}
          readout={formatText(t('studio.workshop.pbr.stepsReadout'), {
            steps: pbrSteps,
            tier: t(`studio.workshop.pbr.tier.${pbrTierKey}`),
          })}
          min={WORKSHOP.pbr.steps.min}
          max={WORKSHOP.pbr.steps.max}
          step={1}
          value={pbrSteps}
          onChange={(next) => setPbrSteps(next)}
          ticks={[
            { value: 2, label: `${t('studio.workshop.pbr.tier.fast')} 2` },
            { value: 4, label: `${t('studio.workshop.pbr.tier.balanced')} 4` },
            { value: 8, label: `${t('studio.workshop.pbr.tier.fine')} 8` },
          ]}
        />
        <div className="ofs-field">
          <span className="ofs-workshop-field-label">
            <span>{t('studio.workshop.pbr.outputs')}</span>
          </span>
          <div className="ofs-workshop-output-maps">
            {WORKSHOP.pbr.channels.map((role) => (
              <span key={role} className="ofs-workshop-output-chip">
                {t(`studio.workshop.channel.${role}`)}
              </span>
            ))}
          </div>
        </div>
      </div>,
      <div className="ofs-workshop-actions">
        <button
          type="button"
          className="ofs-workshop-apply ofs-workshop-run"
          disabled={disabled || !canApply || !canRunGpu || !modelReady || Boolean(opRunning)}
          onClick={onRunGpu}
        >
          <Icon name="cube" size={14} />
          {opRunning ? t('studio.workshop.opBusy') : t('studio.workshop.runPbr')}
        </button>
      </div>,
    )
  }

  if (tool === 'depth-fx') {
    const activePreset = WORKSHOP.depthFx.fogPresets.find((preset) =>
      Object.entries(preset).every(([key, value]) => key === 'id' || depthFx[key] === value),
    )?.id || ''
    const fogSpec = WORKSHOP.depthFx.fog
    const modeOptions = WORKSHOP.depthFx.modes.map((value) => ({
      value,
      label: t(`studio.workshop.depthFx.mode.${value}`),
    }))
    return withGuide(
      <div className="ofs-workshop-params-grid ofs-workshop-spatial-params">
        <SegmentedControl
          className="ofs-workshop-spatial-mode"
          ariaLabel={t('studio.workshop.depthFx.modeLabel')}
          options={modeOptions}
          value={depthFx.mode}
          onChange={(next) => setDepthFx({ mode: next })}
          disabled={disabled || Boolean(depthBusy)}
        />
        <SpatialDepthSetup {...depthProps} />
        <fieldset className="ofs-workshop-spatial-fields" disabled={disabled || Boolean(depthBusy)}>
          {depthFx.mode === 'fog' ? (
            <>
              <div className="ofs-field">
                <span className="ofs-workshop-field-label">
                  <span>{t('studio.workshop.depthFx.fogPreset')}</span>
                </span>
                <div className="ofs-workshop-presets ofs-workshop-spatial-presets" role="group" aria-label={t('studio.workshop.depthFx.fogPreset')}>
                  {WORKSHOP.depthFx.fogPresets.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={activePreset === preset.id ? 'ofs-workshop-preset is-on' : 'ofs-workshop-preset'}
                      aria-pressed={activePreset === preset.id ? 'true' : 'false'}
                      onClick={() => setDepthFx({ ...preset })}
                    >
                      <span className="ofs-workshop-fog-swatch" style={{ background: preset.color }} aria-hidden="true" />
                      {t(`studio.workshop.depthFx.preset.${preset.id}`)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="ofs-workshop-param-row">
                <label className="ofs-field">
                  <span>{t('studio.workshop.depthFx.fogColor')}</span>
                  <input
                    type="color"
                    value={depthFx.color}
                    onChange={(event) => setDepthFx({ color: event.target.value })}
                  />
                </label>
                <div className="ofs-field">
                  <span className="ofs-workshop-field-label">
                    <span>{t('studio.workshop.depthFx.blend')}</span>
                  </span>
                  <SegmentedControl
                    ariaLabel={t('studio.workshop.depthFx.blend')}
                    options={[
                      { value: 'screen', label: t('studio.workshop.depthFx.blend.screen') },
                      { value: 'normal', label: t('studio.workshop.depthFx.blend.normal') },
                    ]}
                    value={depthFx.blend}
                    onChange={(next) => setDepthFx({ blend: next })}
                  />
                </div>
              </div>
              <WorkshopSlider
                label={t('studio.workshop.depthFx.density')}
                readout={`${Math.round(depthFx.density * 100)}%`}
                min={fogSpec.density.min}
                max={fogSpec.density.max}
                step={fogSpec.density.step}
                value={depthFx.density}
                onChange={(next) => setDepthFx({ density: next })}
              />
              <WorkshopSlider
                label={t('studio.workshop.depthFx.startDepth')}
                readout={`${Math.round(depthFx.startDepth * 100)}%`}
                min={fogSpec.startDepth.min}
                max={fogSpec.startDepth.max}
                step={fogSpec.startDepth.step}
                value={depthFx.startDepth}
                onChange={(next) => setDepthFx({ startDepth: next })}
              />
              <SpatialDetails label={t('studio.workshop.depthFx.fogShape')}
                readout={formatText(t('studio.workshop.depthFx.fogShapeReadout'), {
                  ground: Math.round(depthFx.groundBias * 100), horizon: Math.round(depthFx.horizon * 100),
                })}>
                <WorkshopSlider
                  label={t('studio.workshop.depthFx.groundBias')}
                  readout={`${Math.round(depthFx.groundBias * 100)}%`}
                  min={fogSpec.groundBias.min}
                  max={fogSpec.groundBias.max}
                  step={fogSpec.groundBias.step}
                  value={depthFx.groundBias}
                  onChange={(next) => setDepthFx({ groundBias: next })}
                />
                <WorkshopSlider
                  label={t('studio.workshop.depthFx.horizon')}
                  readout={`${Math.round(depthFx.horizon * 100)}%`}
                  min={fogSpec.horizon.min}
                  max={fogSpec.horizon.max}
                  step={fogSpec.horizon.step}
                  value={depthFx.horizon}
                  onChange={(next) => setDepthFx({ horizon: next })}
                />
              </SpatialDetails>
              <SpatialDetails label={t('studio.workshop.depthFx.localControl')}
                readout={formatText(t('studio.workshop.depthFx.pointsReadout'), {
                  anchors: depthFx.anchors.length, strokes: depthFx.strokes.length,
                })}>
                <div className="ofs-field">
                  <SegmentedControl
                    ariaLabel={t('studio.workshop.depthFx.localControl')}
                    options={[
                      { value: 'add', label: t('studio.workshop.depthFx.anchor.add') },
                      { value: 'subtract', label: t('studio.workshop.depthFx.anchor.subtract') },
                    ]}
                    value={depthFx.anchorMode}
                    onChange={(next) => setDepthFx({ anchorMode: next })}
                  />
                </div>
                <WorkshopSlider
                  label={t('studio.workshop.depthFx.anchorRadius')}
                  readout={`${Math.round(depthFx.anchorRadius * 100)}%`}
                  min={fogSpec.anchorRadius.min}
                  max={fogSpec.anchorRadius.max}
                  step={fogSpec.anchorRadius.step}
                  value={depthFx.anchorRadius}
                  onChange={(next) => setDepthFx({ anchorRadius: next })}
                />
                <WorkshopSlider
                  label={t('studio.workshop.depthFx.anchorStrength')}
                  readout={`${Math.round(depthFx.anchorStrength * 100)}%`}
                  min={fogSpec.anchorStrength.min}
                  max={fogSpec.anchorStrength.max}
                  step={fogSpec.anchorStrength.step}
                  value={depthFx.anchorStrength}
                  onChange={(next) => setDepthFx({ anchorStrength: next })}
                />
                <WorkshopSwitch
                  label={t('studio.workshop.depthFx.brushMode')}
                  checked={depthFx.brushMode === true}
                  onChange={(next) => setDepthFx({ brushMode: next })}
                />
                {depthFx.brushMode ? (
                  <>
                    <WorkshopSlider
                      label={t('studio.workshop.depthFx.brushRadius')}
                      readout={`${Math.round(depthFx.brushRadius * 100)}%`}
                      min={fogSpec.brush.radius.min}
                      max={fogSpec.brush.radius.max}
                      step={fogSpec.brush.radius.step}
                      value={depthFx.brushRadius}
                      onChange={(next) => setDepthFx({ brushRadius: next })}
                    />
                    <WorkshopSlider
                      label={t('studio.workshop.depthFx.brushFeather')}
                      readout={`${Math.round(depthFx.brushFeather * 100)}%`}
                      min={fogSpec.brush.feather.min}
                      max={fogSpec.brush.feather.max}
                      step={fogSpec.brush.feather.step}
                      value={depthFx.brushFeather}
                      onChange={(next) => setDepthFx({ brushFeather: next })}
                    />
                  </>
                ) : null}
                <div className="ofs-workshop-fog-point-actions">
                  {typeof onUndoLastStroke === 'function' ? (
                    <button
                      type="button"
                      className="ofs-chip ofs-workshop-undo-stroke"
                      disabled={!depthFx.strokes.length}
                      onClick={onUndoLastStroke}
                    >
                      <Icon name="undo" size={12} />
                      {t('studio.workshop.depthFx.undoStroke')}
                    </button>
                  ) : null}
                  <button type="button" className="ofs-chip" disabled={!depthFx.anchors.length && !depthFx.strokes.length}
                    onClick={onClearSpatialPoints}>
                    {t('studio.workshop.depthFx.clearPoints')}
                  </button>
                </div>
                <p className="ofs-workshop-compute-note">{t('studio.workshop.depthFx.fogHint')}</p>
              </SpatialDetails>
            </>
          ) : null}
          {depthFx.mode === 'atmosphere' ? (
            <>
              <label className="ofs-field">
                <span>{t('studio.workshop.depthFx.hazeColor')}</span>
                <input type="color" value={depthFx.color}
                  onChange={(event) => setDepthFx({ color: event.target.value })} />
              </label>
              <WorkshopSlider
                label={t('studio.workshop.depthFx.haze')}
                readout={`${Math.round(depthFx.haze * 100)}%`}
                min={WORKSHOP.depthFx.atmosphere.haze.min}
                max={WORKSHOP.depthFx.atmosphere.haze.max}
                step={WORKSHOP.depthFx.atmosphere.haze.step}
                value={depthFx.haze}
                onChange={(next) => setDepthFx({ haze: next })}
              />
              <WorkshopSlider
                label={t('studio.workshop.depthFx.desaturate')}
                readout={`${Math.round(depthFx.desaturate * 100)}%`}
                min={WORKSHOP.depthFx.atmosphere.desaturate.min}
                max={WORKSHOP.depthFx.atmosphere.desaturate.max}
                step={WORKSHOP.depthFx.atmosphere.desaturate.step}
                value={depthFx.desaturate}
                onChange={(next) => setDepthFx({ desaturate: next })}
              />
              <WorkshopSlider
                label={t('studio.workshop.depthFx.contrast')}
                readout={`${Math.round(depthFx.contrast * 100)}%`}
                min={WORKSHOP.depthFx.atmosphere.contrast.min}
                max={WORKSHOP.depthFx.atmosphere.contrast.max}
                step={WORKSHOP.depthFx.atmosphere.contrast.step}
                value={depthFx.contrast}
                onChange={(next) => setDepthFx({ contrast: next })}
              />
            </>
          ) : null}
          {depthFx.mode === 'dof' ? (
            <>
              <WorkshopSlider
                label={t('studio.workshop.depthFx.aperture')}
                readout={`${Math.round(depthFx.aperture * 100)}%`}
                min={WORKSHOP.depthFx.dof.aperture.min}
                max={WORKSHOP.depthFx.dof.aperture.max}
                step={WORKSHOP.depthFx.dof.aperture.step}
                value={depthFx.aperture}
                onChange={(next) => setDepthFx({ aperture: next })}
              />
              <WorkshopSlider
                label={t('studio.workshop.depthFx.blur')}
                readout={`${depthFx.blur}px`}
                min={WORKSHOP.depthFx.dof.blur.min}
                max={WORKSHOP.depthFx.dof.blur.max}
                step={WORKSHOP.depthFx.dof.blur.step}
                value={depthFx.blur}
                onChange={(next) => setDepthFx({ blur: next })}
              />
              <WorkshopSwitch
                label={t('studio.workshop.depthFx.tiltShift')}
                checked={depthFx.tiltShift === true}
                onChange={(next) => setDepthFx({ tiltShift: next })}
              />
              <p className="ofs-workshop-compute-note">{t('studio.workshop.depthFx.dofHint')}</p>
            </>
          ) : null}
          {depthFx.mode === 'parallax' ? (
            <>
              {legacyParallaxBlocked ? (
                <p className="ofs-workshop-parallax-warn" role="status">
                  {t('studio.workshop.depthFx.legacyDeformedHint')}
                </p>
              ) : null}
              <div className="ofs-workshop-pbr-status" data-ready={hasLdi ? 'true' : 'false'}>
                <Icon name="cube" size={13} />
                <span>{t(hasLdi
                  ? 'studio.workshop.depthFx.ldiReady'
                  : 'studio.workshop.depthFx.ldiFallback')}</span>
              </div>
              {depthReady && !hasLdi && !legacyParallaxBlocked ? (
                <>
                  <button
                    type="button"
                    className="ofs-chip ofs-workshop-ldi-btn"
                    disabled={disabled || Boolean(depthBusy) || !canApply}
                    onClick={() => onComputeDepth(depthExecution, { ldi: true, reuseDepth: true })}
                  >
                    <Icon name="sparkles" size={12} />
                    {t('studio.workshop.depthFx.runLdi')}
                  </button>
                  <p className="ofs-workshop-compute-note">{t('studio.workshop.depthFx.runLdiHint')}</p>
                </>
              ) : null}
              <div className="ofs-workshop-parallax-controls">
                <button
                  type="button"
                  className={depthFx.autoMotion ? 'ofs-chip ofs-workshop-parallax-motion is-on' : 'ofs-chip ofs-workshop-parallax-motion'}
                  aria-pressed={depthFx.autoMotion ? 'true' : 'false'}
                  disabled={disabled || Boolean(depthBusy) || legacyParallaxBlocked}
                  onClick={() => setDepthFx({ autoMotion: !depthFx.autoMotion })}
                >
                  <Icon name={depthFx.autoMotion ? 'pause' : 'play'} size={12} />
                  {t(depthFx.autoMotion
                    ? 'studio.workshop.depthFx.autoMotionOn'
                    : 'studio.workshop.depthFx.autoMotionOff')}
                </button>
                <button
                  type="button"
                  className="ofs-chip ofs-workshop-parallax-recenter"
                  disabled={disabled || Boolean(depthBusy) || legacyParallaxBlocked
                    || (!depthFx.autoMotion && Math.abs(depthFx.shiftX) < 1e-4 && Math.abs(depthFx.shiftY) < 1e-4)}
                  onClick={() => {
                    if (typeof onRecenterParallax === 'function') onRecenterParallax()
                    else setDepthFx({ shiftX: 0, shiftY: 0, autoMotion: false })
                  }}
                >
                  {t('studio.workshop.depthFx.recenter')}
                </button>
              </div>
              {!depthFx.autoMotion && Math.hypot(depthFx.shiftX || 0, depthFx.shiftY || 0) < 1e-3 && !legacyParallaxBlocked ? (
                <p className="ofs-workshop-compute-note" role="status">
                  {t('studio.workshop.depthFx.idleHint')}
                </p>
              ) : null}
              <WorkshopSlider
                label={t('studio.workshop.depthFx.amplitude')}
                readout={`${Number(depthFx.amplitude).toFixed(1)}%`}
                min={WORKSHOP.depthFx.parallax.amplitude.min}
                max={WORKSHOP.depthFx.parallax.amplitude.max}
                step={WORKSHOP.depthFx.parallax.amplitude.step}
                value={depthFx.amplitude}
                disabled={legacyParallaxBlocked}
                onChange={(next) => setDepthFx({ amplitude: next })}
              />
              <WorkshopSlider
                label={t('studio.workshop.depthFx.shiftX')}
                readout={`${Math.round(depthFx.shiftX * 100)}%`}
                min={WORKSHOP.depthFx.parallax.shiftX.min}
                max={WORKSHOP.depthFx.parallax.shiftX.max}
                step={WORKSHOP.depthFx.parallax.shiftX.step}
                value={depthFx.shiftX}
                disabled={legacyParallaxBlocked}
                onChange={(next) => setDepthFx({ shiftX: next })}
              />
              <WorkshopSlider
                label={t('studio.workshop.depthFx.shiftY')}
                readout={`${Math.round(depthFx.shiftY * 100)}%`}
                min={WORKSHOP.depthFx.parallax.shiftY.min}
                max={WORKSHOP.depthFx.parallax.shiftY.max}
                step={WORKSHOP.depthFx.parallax.shiftY.step}
                value={depthFx.shiftY}
                disabled={legacyParallaxBlocked}
                onChange={(next) => setDepthFx({ shiftY: next })}
              />
              <p className="ofs-workshop-compute-note">{t('studio.workshop.depthFx.parallaxHint')}</p>
            </>
          ) : null}
        </fieldset>
        {isParallax && spatial3dgsEnabled && typeof onRunSpatial3dgs === 'function' ? (
          <section className="ofs-workshop-3dgs-card" aria-label={t('studio.workshop.depthFx.3dgsTitle')}>
            <div className="ofs-workshop-3dgs-head">
              <Icon name="cube" size={13} />
              <span>{t('studio.workshop.depthFx.3dgsTitle')}</span>
            </div>
            <p className="ofs-workshop-compute-note">{t('studio.workshop.depthFx.3dgsHint')}</p>
            <button
              type="button"
              className="ofs-chip ofs-workshop-3dgs-btn"
              disabled={disabled || Boolean(depthBusy) || !canApply}
              onClick={() => onRunSpatial3dgs()}
            >
              <Icon name="cube" size={12} />
              {t('studio.spatial3dgs.generateBtn')}
            </button>
          </section>
        ) : null}
      </div>,
      !depthReady || depthBusy ? <SpatialDepthAction {...depthProps} /> : <div className="ofs-workshop-actions">
        {depthReady && typeof handleResetSpatial === 'function' ? (
          <button
            type="button"
            className="ofs-workshop-cancel ofs-workshop-spatial-reset"
            disabled={disabled}
            onClick={handleResetSpatial}
          >
            {t('studio.workshop.spatial.reset')}
          </button>
        ) : null}
        {!isParallax ? (
          <button
            type="button"
            className="ofs-workshop-apply"
            disabled={disabled || !canApply || !depthReady}
            onClick={onApply}
          >
            {t('studio.workshop.apply')}
          </button>
        ) : null}
      </div>,
    )
  }

  if (tool === 'relight') {
    const activePreset = WORKSHOP.relight.presets.find((preset) => preset.prompt === relight.prompt)?.id || ''
    return withGuide(
      <div className="ofs-workshop-params-grid ofs-workshop-spatial-params">
        <SegmentedControl
          ariaLabel={t('studio.workshop.relight.track')}
          options={[
            { value: 'physical', label: t('studio.workshop.relight.track.physical') },
            { value: 'cloud', label: t('studio.workshop.relight.track.cloud') },
          ]}
          value={relight.tab}
          onChange={(next) => setRelight({ tab: next })}
          disabled={disabled || Boolean(depthBusy)}
        />
        {relight.tab === 'physical' ? (
          <>
            <SpatialDepthSetup {...depthProps} />
            <fieldset className="ofs-workshop-spatial-fields" disabled={disabled || Boolean(depthBusy)}>
              <div className="ofs-workshop-pbr-status" data-ready={materialReady ? 'true' : 'false'}>
                <Icon name="cube" size={13} />
                <span>{materialReady ? t('studio.workshop.relight.pbrReady') : t('studio.workshop.relight.pbrFallback')}</span>
              </div>
              <label className="ofs-field">
                <span>{t('studio.workshop.relight.color')}</span>
                <input
                  type="color"
                  value={relight.color}
                  onChange={(event) => setRelight({ color: event.target.value })}
                />
              </label>
              <WorkshopSlider
                label={t('studio.workshop.relight.intensity')}
                readout={`${Math.round(relight.intensity * 100)}%`}
                min={0.1}
                max={2.5}
                step={0.01}
                value={relight.intensity}
                onChange={(next) => setRelight({ intensity: next })}
              />
              <WorkshopSlider
                label={t('studio.workshop.relight.shadow')}
                readout={`${Math.round((relight.shadow ?? 0.85) * 100)}%`}
                min={0}
                max={1}
                step={0.01}
                value={relight.shadow ?? 0.85}
                onChange={(next) => setRelight({ shadow: next })}
              />
              <WorkshopSlider
                label={t('studio.workshop.relight.ambient')}
                readout={`${Math.round(relight.ambient * 100)}%`}
                min={0}
                max={1}
                step={0.01}
                value={relight.ambient}
                onChange={(next) => setRelight({ ambient: next })}
              />
              <WorkshopSwitch
                label={t('studio.workshop.relight.gi')}
                checked={relight.gi === true}
                onChange={(next) => setRelight({ gi: next })}
              />
              <SpatialDetails
                label={t('studio.workshop.relight.optics')}
                readout={formatText(t('studio.workshop.relight.opticsReadout'), {
                  z: Math.round((relight.lightZ ?? 0.42) * 100),
                  rim: Math.round(relight.rim * 100),
                })}
              >
                <WorkshopSlider
                  label={t('studio.workshop.relight.lightZ')}
                  readout={`${Math.round((relight.lightZ ?? 0.42) * 100)}%`}
                  min={0.08}
                  max={1}
                  step={0.01}
                  value={relight.lightZ ?? 0.42}
                  onChange={(next) => setRelight({ lightZ: next })}
                />
                <WorkshopSlider
                  label={t('studio.workshop.relight.rim')}
                  readout={`${Math.round(relight.rim * 100)}%`}
                  min={0}
                  max={2}
                  step={0.01}
                  value={relight.rim}
                  onChange={(next) => setRelight({ rim: next })}
                />
                <WorkshopSlider
                  label={t('studio.workshop.relight.spot')}
                  readout={`${Math.round((relight.spot ?? 0) * 100)}%`}
                  min={0}
                  max={1}
                  step={0.01}
                  value={relight.spot ?? 0}
                  onChange={(next) => setRelight({ spot: next })}
                />
              </SpatialDetails>
              <p className="ofs-workshop-compute-note">{t('studio.workshop.relight.dragHint')}</p>
            </fieldset>
          </>
        ) : (
          <fieldset className="ofs-workshop-spatial-fields" disabled={disabled}>
            <label className="ofs-field">
              <span>{t('studio.workshop.relight.color')}</span>
              <input
                type="color"
                value={relight.color || '#FFF4E0'}
                onChange={(event) => setRelight({ color: event.target.value })}
              />
            </label>
            <WorkshopSlider
              label={t('studio.workshop.relight.lightZ')}
              readout={`${Math.round((relight.lightZ ?? 0.42) * 100)}%`}
              min={0.08}
              max={1}
              step={0.01}
              value={relight.lightZ ?? 0.42}
              onChange={(next) => setRelight({ lightZ: next })}
            />
            <p className="ofs-workshop-compute-note">{t('studio.workshop.relight.aiLightHint')}</p>
            <div className="ofs-field ofs-workshop-compute">
              <span className="ofs-workshop-field-label">
                <span>{t('studio.workshop.pbr.execution')}</span>
                <ComputeBadge t={t} evaluation={relightCapability} />
              </span>
              <SegmentedControl
                ariaLabel={t('studio.workshop.pbr.execution')}
                className="ofs-workshop-compute-seg"
                options={[
                  {
                    value: 'local',
                    label: t('studio.workshop.pbr.execution.local'),
                    disabled: !relightCapability?.localEligible,
                    title: !relightCapability?.localEligible ? localNoteOf(t, relightCapability) : undefined,
                  },
                  { value: 'cloud', label: t('studio.workshop.pbr.execution.cloud') },
                ]}
                value={relightExecution}
                onChange={setRelightExecution}
                disabled={disabled}
              />
              <p className="ofs-workshop-compute-note" role="status">
                {relightExecution === 'local'
                  ? localNoteOf(t, relightCapability)
                  : t(relightCapability?.localEligible
                    ? 'studio.workshop.relight.cloudNote'
                    : (COMPUTE_REASON_KEY[relightCapability?.reasonCode]
                      || 'studio.workshop.compute.reason.checking'))}
              </p>
            </div>
            <ModelTierField
              t={t}
              fieldLabel={t('studio.workshop.model')}
              models={spatialModels(t, WORKSHOP.relight.models.filter((model) => model.implemented !== false))}
              value={relight.model}
              onChange={(next) => setRelight({ model: next })}
            />
            <div className="ofs-field">
              <span className="ofs-workshop-field-label">
                <span>{t('studio.workshop.relight.preset')}</span>
              </span>
              <div className="ofs-workshop-presets ofs-workshop-spatial-presets" role="group" aria-label={t('studio.workshop.relight.preset')}>
                {WORKSHOP.relight.presets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={activePreset === preset.id ? 'ofs-workshop-preset is-on' : 'ofs-workshop-preset'}
                    aria-pressed={activePreset === preset.id ? 'true' : 'false'}
                    onClick={() => setRelight({ preset: preset.id, prompt: preset.prompt })}
                  >
                    {t(`studio.workshop.relight.preset.${preset.id}`)}
                  </button>
                ))}
              </div>
            </div>
            <label className="ofs-field">
              <span>{t('studio.workshop.relight.prompt')}</span>
              <textarea
                rows={3}
                maxLength={WORKSHOP.relight.maxPromptChars}
                value={relight.prompt}
                onChange={(event) => setRelight({ prompt: event.target.value })}
              />
            </label>
            {relightSuggestion ? (
              <LocalComputeSuggestion t={t} capability={relightCapability}
                onLocal={() => setRelightExecution('local')} onCloud={() => setRelightExecution('cloud')} />
            ) : null}
            <SpatialDetails label={t('studio.workshop.relight.sampling')}
              readout={formatText(t('studio.workshop.relight.samplingReadout'), {
                steps: relight.steps, cfg: Number(relight.cfg).toFixed(1),
              })}>
              <WorkshopSlider
                label={t('studio.workshop.steps')}
                readout={`${relight.steps}`}
                min={WORKSHOP.relight.steps.min}
                max={WORKSHOP.relight.steps.max}
                step={1}
                value={relight.steps}
                onChange={(next) => setRelight({ steps: next })}
              />
              <WorkshopSlider
                label={t('studio.workshop.relight.cfg')}
                readout={`${Number(relight.cfg).toFixed(1)}`}
                min={WORKSHOP.relight.cfg.min}
                max={WORKSHOP.relight.cfg.max}
                step={WORKSHOP.relight.cfg.step}
                value={relight.cfg}
                onChange={(next) => setRelight({ cfg: next })}
              />
            </SpatialDetails>
          </fieldset>
        )}
      </div>,
      relight.tab === 'physical' && (!depthReady || depthBusy) ? (
        <SpatialDepthAction {...depthProps} />
      ) : <div className="ofs-workshop-actions">
        {relight.tab === 'physical' ? (
          <>
            {depthReady && typeof handleResetSpatial === 'function' ? (
              <button
                type="button"
                className="ofs-workshop-cancel ofs-workshop-spatial-reset"
                disabled={disabled}
                onClick={handleResetSpatial}
              >
                {t('studio.workshop.spatial.reset')}
              </button>
            ) : null}
            <button
              type="button"
              className="ofs-workshop-apply"
              disabled={disabled || !canApply || !depthReady}
              onClick={onApply}
            >
              <Icon name="sun" size={14} />
              {t('studio.workshop.relight.applyPhysical')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="ofs-workshop-apply ofs-workshop-run"
            disabled={disabled || !canRunGpu || !modelReady}
            onClick={onRunRelight}
          >
            <Icon name="sun" size={14} />
            {busy === 'relight' ? t('studio.workshop.relight.running') : t('studio.workshop.relight.run')}
          </button>
        )}
      </div>,
    )
  }

  return withGuide(null)
}
