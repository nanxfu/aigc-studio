import { type CSSProperties, type ReactNode, useState } from 'react'
import { Tooltip } from '../../components/Tooltip.jsx'

interface StepSliderProps {
  label: string
  readout?: ReactNode
  readoutFixed?: boolean
  tooltip?: string
  showHeader?: boolean
  valueText?: string
  min: number
  max: number
  step?: number
  value: number
  disabled?: boolean
  onChange: (value: number) => void
  children?: ReactNode
}

/** Rail 共用的灰阶滑块；原生 range 保留键盘与辅助技术语义。 */
export function StepSlider({
  label,
  readout,
  readoutFixed = false,
  tooltip = '',
  showHeader = true,
  valueText,
  min,
  max,
  step = 1,
  value,
  disabled = false,
  onChange,
  children,
}: StepSliderProps) {
  const [dragging, setDragging] = useState(false)
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 100

  return (
    <div className="ofs-field">
      {showHeader ? (
        <div className="ofs-step-head">
          <span className="ofs-field-label">
            {label}
            {tooltip ? <Tooltip text={tooltip} /> : null}
          </span>
          <span className={readoutFixed ? 'ofs-step-readout is-fixed' : 'ofs-step-readout'}>
            {readout}
          </span>
        </div>
      ) : null}
      <div
        className={`ofs-step-slider-wrap${disabled ? ' is-disabled' : ''}${dragging ? ' is-dragging' : ''}`}
        style={{ '--ofs-step-pct': `${pct}%` } as CSSProperties}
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
          value={value}
          disabled={disabled}
          aria-label={label}
          aria-valuetext={valueText}
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          onBlur={() => setDragging(false)}
          onChange={(event) => onChange(Number(event.target.value))}
        />
      </div>
      {children}
    </div>
  )
}
