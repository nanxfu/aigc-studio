/**
 * 左栏「结构控制」小节（SDXL ControlNet Union ProMax）。
 *
 * 单图输入 + 四种模式（线稿 / 轻涂 / 轮廓 / 深度）。上传后立即执行浏览器端预处理，
 * 预览始终是最终送入模型的像素：线稿类默认按纸边亮度自动反色成黑底白线，深度图则
 * 原样保留「白近黑远」连续灰阶，只有手动勾选反相时才输出 255 - gray。
 */

import React from 'react'

import { request, routePath } from '../../api.js'
import {
  CONTROL_MODES,
  controlFeatureEnabled,
  controlDefaultsOf,
  controlSourceOf,
  controlStateOf,
  renderControlImage,
} from '../../logic/control.js'
import { Icon } from '../icons.jsx'
import { Fieldset } from './Fieldset.jsx'

const MODE_KEYS = {
  lineart: 'studio.control.mode.lineart',
  scribble: 'studio.control.mode.scribble',
  canny: 'studio.control.mode.canny',
  depth: 'studio.control.mode.depth',
}

const ACCEPT = 'image/png,image/jpeg,image/webp'

function readFileDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(reader.error || new Error('read failed'))
    reader.readAsDataURL(file)
  })
}

export function ControlSection({
  t,
  preset,
  control,
  modes = CONTROL_MODES,
  title = '',
  collapsible = false,
  disabled = false,
  busy = false,
  provider = '',
  changed = false,
  actions,
}) {
  const availableModes = Array.isArray(modes) && modes.length > 0 ? modes : [...CONTROL_MODES]
  const [processing, setProcessing] = React.useState(false)
  const [error, setError] = React.useState('')
  const [weight, setWeight] = React.useState(null)
  const [weightBusy, setWeightBusy] = React.useState(false)
  const [preferredMode, setPreferredMode] = React.useState(availableModes[0])
  const [expanded, setExpanded] = React.useState(!collapsible)
  const inputRef = React.useRef(null)
  const rawControl = controlStateOf(control)
  // 只认领当前面板负责的模式（如线稿/轻涂/轮廓），避免姿势库的 depth 误亮本卡片。
  const current = rawControl && availableModes.includes(rawControl.mode) ? rawControl : null
  const defaults = controlDefaultsOf(preset)
  const mode = current?.mode || (availableModes.includes(preferredMode) ? preferredMode : availableModes[0])
  const showBody = !collapsible || expanded || Boolean(current) || processing || Boolean(error)

  React.useEffect(() => {
    if (!controlFeatureEnabled() || provider !== 'local-gpu' || !preset || preset.supportsControlNet !== true) return undefined
    let alive = true
    request(`${routePath('localGpuControlNet')}?presetId=${encodeURIComponent(preset.id || '')}`, { method: 'GET' })
      .then((result) => {
        if (alive && result?.ok && result.data?.controlNet) setWeight(result.data.controlNet)
      })
      .catch(() => {})
    return () => { alive = false }
  }, [provider, preset?.id, preset?.supportsControlNet])

  if (!controlFeatureEnabled() || !preset || preset.supportsControlNet !== true) return null

  async function prepareWeight() {
    setWeightBusy(true)
    setError('')
    try {
      const result = await request(routePath('localGpuControlNet'), {
        method: 'POST',
        body: JSON.stringify({ presetId: preset.id }),
      })
      if (!result?.ok) throw new Error(result?.message || t('studio.control.weightFailed'))
      setWeight(result.data?.controlNet || { ready: true })
    } catch (err) {
      setError(String(err?.message || err))
    } finally {
      setWeightBusy(false)
    }
  }

  async function applySource(source, nextMode, invert) {
    setProcessing(true)
    setError('')
    try {
      const rendered = await renderControlImage(source, { mode: nextMode, invert })
      if (!rendered) throw new Error(t('studio.control.processFailed'))
      const previous = current || {}
      actions?.setControl?.({
        mode: nextMode,
        image: rendered.image,
        source,
        invert: rendered.invert,
        autoInvert: rendered.autoInvert,
        strength: previous.strength ?? defaults.strength,
        end: previous.end ?? defaults.end,
        width: rendered.width,
        height: rendered.height,
      })
    } catch (err) {
      setError(String(err?.message || err))
    } finally {
      setProcessing(false)
    }
  }

  async function onFile(event) {
    const file = event?.target?.files?.[0]
    if (event?.target) event.target.value = ''
    if (!file) return
    if (!ACCEPT.split(',').includes(file.type)) {
      setError(t('studio.control.invalidType'))
      return
    }
    setProcessing(true)
    try {
      const source = await readFileDataUrl(file)
      await applySource(source, mode, null)
    } catch (err) {
      setProcessing(false)
      setError(String(err?.message || err))
    }
  }

  function changeMode(nextMode) {
    if (!availableModes.includes(nextMode) || processing) return
    if (!current) {
      setPreferredMode(nextMode)
      return
    }
    // canny / depth 不自动反色：显式传 false，避免线稿的纸边判定被沿用到深度图。
    const nextInvert = nextMode === 'canny' || nextMode === 'depth' ? false : null
    void applySource(controlSourceOf(current), nextMode, nextInvert)
  }

  function toggleInvert() {
    if (!current || processing || current.mode === 'canny') return
    void applySource(controlSourceOf(current), current.mode, !current.invert)
  }

  function patchNumber(key, value) {
    if (!current) return
    actions?.setControl?.({ ...current, [key]: Number(value) })
  }

  const isWorking = busy || processing || weightBusy
  const resolvedTitle = title || t('studio.control.title')
  return (
    <div className="ofs-control-section">
      <Fieldset
        title={resolvedTitle}
        hint={t('studio.control.optional')}
        changed={changed}
        action={
          collapsible && !current ? (
            <button
              type="button"
              className="ofs-text-action"
              aria-expanded={showBody}
              disabled={disabled || isWorking}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {showBody ? t('studio.control.sketchCollapse') : t('studio.control.sketchExpand')}
            </button>
          ) : (
            <span className="ofs-control-state">
              {current ? t('studio.control.active') : t('studio.control.off')}
            </span>
          )
        }
      >
        {showBody ? (
          <>
        <div className="ofs-control-modes" role="group" aria-label={t('studio.control.modeLabel')}>
          {availableModes.map((item) => (
            <button
              key={item}
              type="button"
              className={item === mode ? 'is-active' : ''}
              disabled={disabled || isWorking}
              onClick={() => changeMode(item)}
            >
              {t(MODE_KEYS[item] || item)}
            </button>
          ))}
        </div>

        <div className="ofs-control-body">
          <div className="ofs-control-preview-frame">
            {current ? (
              <img
                className="ofs-control-preview"
                src={current.image}
                alt={t('studio.control.previewAlt')}
                draggable={false}
              />
            ) : (
              <button
                type="button"
                className="ofs-control-empty"
                disabled={disabled || isWorking}
                onClick={() => inputRef.current?.click()}
              >
                <Icon name="image" size={22} />
                <span>{t('studio.control.upload')}</span>
              </button>
            )}
            {processing ? <span className="ofs-control-processing">{t('studio.control.processing')}</span> : null}
          </div>
          <div className="ofs-control-copy">
            <p className="ofs-hint is-left">{t(`studio.control.hint.${mode}`)}</p>
            {current ? (
              <>
                <div className="ofs-control-actions">
                  <button type="button" className="ofs-text-action" disabled={isWorking} onClick={() => inputRef.current?.click()}>
                    {t('studio.control.replace')}
                  </button>
                  <button type="button" className="ofs-text-action" disabled={isWorking} onClick={() => actions?.clearControl?.()}>
                    {t('studio.control.remove')}
                  </button>
                </div>
                {current.mode !== 'canny' ? (
                  <label className="ofs-control-check">
                    <input type="checkbox" checked={current.invert === true} disabled={isWorking} onChange={toggleInvert} />
                    <span>{t(current.mode === 'depth' ? 'studio.control.invertDepth' : 'studio.control.autoInvert')}</span>
                  </label>
                ) : null}
              </>
            ) : null}
          </div>
        </div>

        {current ? (
          <div className="ofs-control-params">
            <label>
              <span>{t('studio.control.strength')}</span>
              <input
                type="range"
                min={0.1}
                max={1.2}
                step={0.05}
                value={current.strength}
                disabled={isWorking}
                onChange={(event) => patchNumber('strength', event.target.value)}
              />
              <b>{current.strength.toFixed(2)}</b>
            </label>
            <label>
              <span>{t('studio.control.end')}</span>
              <input
                type="range"
                min={0.2}
                max={1}
                step={0.05}
                value={current.end}
                disabled={isWorking}
                onChange={(event) => patchNumber('end', event.target.value)}
              />
              <b>{Math.round(current.end * 100)}%</b>
            </label>
          </div>
        ) : null}

        {error ? <p className="ofs-hint is-left ofs-control-error">{error}</p> : null}
        {provider === 'local-gpu' ? (
          weight?.ready ? (
            <p className="ofs-hint is-left">{t('studio.control.weightReady')}</p>
          ) : (
            <div className="ofs-control-weight">
              <p className="ofs-hint is-left">{t('studio.control.weightHint')}</p>
              <button type="button" className="ofs-text-action" disabled={weightBusy} onClick={prepareWeight}>
                {weightBusy ? t('studio.control.weightPreparing') : t('studio.control.weightPrepare')}
              </button>
            </div>
          )
        ) : null}
          </>
        ) : (
          <div className="ofs-control-compact-row">
            <span className="ofs-control-compact-copy">{t('studio.control.sketchSummary')}</span>
            <button
              type="button"
              className="ofs-text-action"
              disabled={disabled || isWorking}
              onClick={() => inputRef.current?.click()}
            >
              {t('studio.control.upload')}
            </button>
          </div>
        )}

        <input ref={inputRef} className="ofs-ref-input" type="file" accept={ACCEPT} hidden onChange={onFile} />
      </Fieldset>
    </div>
  )
}
