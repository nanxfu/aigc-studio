import React from 'react'
import { LIMITS } from '../../../shared/contract.js'
import { controlDefaultsOf, controlModesOf, controlSourceOf, renderControlImage } from '../../logic/control.js'
import { useControlNetWeightMutation, type ControlNetWeight } from '../../query/useControlNetQueries.ts'
import { formatText } from '../../logic/format.js'

export interface ToolControl {
  mode: string
  image: string
  source?: string
  invert?: boolean
  strength: number
  end: number
  [key: string]: unknown
}

export interface ToolControlProps {
  t: (key: string) => string
  effectivePreset?: { id: string; [key: string]: unknown } | null
  provider?: string
  control?: ToolControl | null
  controlAvailable?: boolean
  controlReadiness?: ControlNetWeight | null
  controlChecking?: boolean
  controlProcessing?: boolean
  onControlProcessingChange?: (value: boolean) => void
  controlEffectiveEnd?: number | null
  controlTargetPath?: string
  onToolControlChange?: (value: ToolControl | null) => void
}

export function ToolControlParameters(props: ToolControlProps) {
  const { t, effectivePreset: preset, control, provider, onToolControlChange } = props
  const input = React.useRef<HTMLInputElement>(null)
  const [mode, setMode] = React.useState('lineart')
  const processing = props.controlProcessing === true
  const processingRef = React.useRef(false)
  const [error, setError] = React.useState('')
  const alive = React.useRef(true)
  const latest = React.useRef(props)
  latest.current = props
  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      latest.current.onControlProcessingChange?.(false)
    }
  }, [])
  const weightMutation = useControlNetWeightMutation()
  if (!props.controlAvailable || !preset) return null
  const modes: string[] = controlModesOf(preset)
  const selectedMode = control?.mode || (modes.includes(mode) ? mode : modes[0] || 'lineart')
  const busy = processing || weightMutation.isPending
  const localBlocked = provider === 'local-gpu' && props.controlReadiness?.runnable !== true
  const defaults = controlDefaultsOf(preset)

  async function applySource(source: string | (() => Promise<string>), nextMode: string, invert: boolean | null) {
    if (busy || processingRef.current || localBlocked) return
    processingRef.current = true
    props.onControlProcessingChange?.(true)
    setError('')
    const owner = preset?.id
    try {
      const imageSource = typeof source === 'string' ? source : await source()
      const rendered = await renderControlImage(imageSource, { mode: nextMode, invert })
      if (!rendered) throw new Error(t('studio.control.processFailed'))
      if (alive.current && latest.current.effectivePreset?.id === owner && latest.current.controlAvailable) {
        latest.current.onToolControlChange?.({ ...defaults, ...latest.current.control, ...rendered, source: imageSource, mode: nextMode })
      }
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : t('studio.control.processFailed'))
    } finally {
      processingRef.current = false
      if (alive.current) latest.current.onControlProcessingChange?.(false)
    }
  }

  async function onFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > LIMITS.control.maxBytes) {
      setError(t('studio.control.invalidType'))
      return
    }
    await applySource(() => new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(file)
      }), selectedMode, null)
  }

  async function prepareWeight() {
    try { await weightMutation.mutateAsync(preset?.id || '') }
    catch { if (alive.current) setError(t('studio.control.weightFailed')) }
  }

  return (
    <div className="ofs-tool-advanced-field is-control">
      <div className="ofs-tool-control-row">
        <span className="ofs-tool-label">{t('studio.imageTool.controlLabel')}</span>
        {control ? <img src={control.image} alt={t('studio.control.previewAlt')} draggable={false} /> : null}
        <select aria-label={t('studio.control.modeLabel')} value={selectedMode} disabled={busy || localBlocked}
          onChange={(event) => {
            const value = event.target.value
            setMode(value)
            if (control) void applySource(controlSourceOf(control), value, value === 'depth' || value === 'canny' ? false : null)
          }}>
          {modes.map((value) => <option key={value} value={value}>{t(`studio.control.mode.${value}`)}</option>)}
        </select>
        <button type="button" className="ofs-text-action" disabled={busy || localBlocked} onClick={() => input.current?.click()}>
          {t(control ? 'studio.control.replace' : 'studio.control.upload')}
        </button>
        {control ? <button type="button" className="ofs-text-action" disabled={busy} onClick={() => onToolControlChange?.(null)}>{t('studio.control.remove')}</button> : null}
      </div>
      {control ? <div className="ofs-tool-control-row">
        <label className="ofs-tool-sampling-row">
          <span className="ofs-tool-label">{t('studio.control.strength')}</span>
          <input type="range" min={LIMITS.control.strength.min} max={LIMITS.control.strength.max} step={LIMITS.control.strength.step}
            aria-label={t('studio.control.strength')}
            value={control.strength} disabled={busy || localBlocked} onChange={(event) => onToolControlChange?.({ ...control, strength: Number(event.target.value) })} />
          <b className="ofs-tool-readout">{control.strength.toFixed(2)}</b>
        </label>
        {provider !== 'local-gpu' ? <label className="ofs-tool-sampling-row">
          <span className="ofs-tool-label">{t('studio.control.end')}</span>
          <input type="range" min={LIMITS.control.end.min} max={LIMITS.control.end.max} step={LIMITS.control.end.step}
            aria-label={t('studio.control.end')}
            value={control.end} disabled={busy} onChange={(event) => onToolControlChange?.({ ...control, end: Number(event.target.value) })} />
          <b className="ofs-tool-readout">{Math.round((props.controlEffectiveEnd ?? control.end) * 100)}%</b>
        </label> : null}
        {control.mode !== 'canny' ? <label className="ofs-tool-sampling-row">
          <input type="checkbox" checked={control.invert === true} disabled={busy || localBlocked}
            onChange={() => void applySource(controlSourceOf(control), control.mode, !control.invert)} />
          <span>{t(control.mode === 'depth' ? 'studio.control.invertDepth' : 'studio.control.autoInvert')}</span>
        </label> : null}
      </div> : null}
      {localBlocked ? <div className="ofs-tool-control-row">
        <p className="ofs-hint" role="status">{t(props.controlReadiness?.blockedKey || 'studio.imageTool.controlChecking')}</p>
        {props.controlReadiness?.ready !== true ? <button type="button" className="ofs-text-action" disabled={busy || props.controlChecking} onClick={() => void prepareWeight()}>
          {t(weightMutation.isPending ? 'studio.control.weightPreparing' : 'studio.control.weightPrepare')}
        </button> : null}
      </div> : null}
      {control && provider !== 'local-gpu' && props.controlEffectiveEnd !== control.end ? <p className="ofs-hint" role="status">
        {formatText(t('studio.imageTool.controlShortSteps'), { percent: Math.round((props.controlEffectiveEnd ?? control.end) * 100) })}
      </p> : null}
      {error ? <p className="ofs-hint" role="alert">{error}</p> : null}
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" aria-label={t('studio.imageTool.controlLabel')} hidden onChange={(event) => void onFile(event)} />
    </div>
  )
}
