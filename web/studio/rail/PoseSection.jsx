/**
 * 左栏「姿势」小节：面向创作者的姿势库入口。
 *
 * 前台只暴露「选姿势 + 5 视角快捷切换 + 三档贴合度（宽松 / 标准 / 严格）」与自定义深度图
 * 逃生口；底层自动拉取对应高清深度图并复用 SDXL ControlNet Union ProMax (`mode='depth'`)。
 */

import React from 'react'

import { request, resourceFetch, routePath } from '../../api.js'
import {
  controlFeatureEnabled,
  controlStateOf,
  POSE_ADHERENCE_LEVELS,
  poseAdherenceParamsOf,
  renderControlImage,
} from '../../logic/control.js'
import { Icon } from '../icons.jsx'
import { Fieldset } from './Fieldset.jsx'
import { PosePickerModal, poseAssetUrl } from './PosePickerModal.jsx'

const ACCEPT = 'image/png,image/jpeg,image/webp'

const ADHERENCE_KEYS = {
  loose: 'studio.pose.adherence.loose',
  balanced: 'studio.pose.adherence.balanced',
  strict: 'studio.pose.adherence.strict',
}

function readBlobDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(reader.error || new Error('read failed'))
    reader.readAsDataURL(blob)
  })
}

export function PoseSection({
  t,
  preset,
  control,
  targetWidth = 0,
  targetHeight = 0,
  disabled = false,
  busy = false,
  provider = '',
  changed = false,
  actions,
}) {
  const [modalOpen, setModalOpen] = React.useState(false)
  const [activeGroup, setActiveGroup] = React.useState(null)
  const [processing, setProcessing] = React.useState(false)
  const [error, setError] = React.useState('')
  const [weight, setWeight] = React.useState(null)
  const [weightBusy, setWeightBusy] = React.useState(false)
  const inputRef = React.useRef(null)

  const current = controlStateOf(control)
  const adherence = current?.adherence || 'balanced'

  React.useEffect(() => {
    if (
      !controlFeatureEnabled() ||
      provider !== 'local-gpu' ||
      !preset ||
      preset.supportsControlNet !== true
    ) {
      return undefined
    }
    let alive = true
    request(`${routePath('localGpuControlNet')}?presetId=${encodeURIComponent(preset.id || '')}`, {
      method: 'GET',
    })
      .then((result) => {
        if (alive && result?.ok && result.data?.controlNet) setWeight(result.data.controlNet)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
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
      if (!result?.ok) throw new Error(result?.message || t('studio.pose.engineFailed'))
      setWeight(result.data?.controlNet || { ready: true })
    } catch (err) {
      setError(String(err?.message || err))
    } finally {
      setWeightBusy(false)
    }
  }

  async function applyDepthDataUrl(depthDataUrl, meta = {}) {
    setProcessing(true)
    setError('')
    try {
      const rendered = await renderControlImage(depthDataUrl, {
        mode: 'depth',
        invert: false,
        targetWidth,
        targetHeight,
      })
      if (!rendered) throw new Error(t('studio.control.processFailed'))
      const nextAdherence = meta.adherence || adherence
      const params = poseAdherenceParamsOf(nextAdherence, preset)
      actions?.setControl?.({
        mode: 'depth',
        image: rendered.image,
        source: depthDataUrl,
        invert: false,
        autoInvert: false,
        strength: params.strength,
        end: params.end,
        adherence: params.adherence,
        width: rendered.width,
        height: rendered.height,
        poseId: meta.poseId || '',
        poseName: meta.poseName || '',
        poseAngle: meta.poseAngle || '',
        poseGroupKey: meta.poseGroupKey || '',
        preview: meta.preview || '',
      })
    } catch (err) {
      setError(String(err?.message || err))
    } finally {
      setProcessing(false)
    }
  }

  async function selectLibraryPose(group, angleItem) {
    if (!group || !angleItem?.id || processing) return
    setModalOpen(false)
    setActiveGroup(group)
    setProcessing(true)
    setError('')
    try {
      const response = await resourceFetch(poseAssetUrl(angleItem.id, 'depth'))
      if (!response.ok) throw new Error(t('studio.pose.depthFetchFailed'))
      const blob = await response.blob()
      const depthDataUrl = await readBlobDataUrl(blob)
      await applyDepthDataUrl(depthDataUrl, {
        poseId: angleItem.id,
        poseName: group.name,
        poseAngle: angleItem.angle,
        poseGroupKey: group.key,
        preview: poseAssetUrl(angleItem.id, 'thumb'),
      })
    } catch (err) {
      setProcessing(false)
      setError(String(err?.message || err))
    }
  }

  async function onUploadFile(event) {
    const file = event?.target?.files?.[0]
    if (event?.target) event.target.value = ''
    if (!file) return
    if (!ACCEPT.split(',').includes(file.type)) {
      setError(t('studio.control.invalidType'))
      return
    }
    setModalOpen(false)
    setActiveGroup(null)
    setProcessing(true)
    try {
      const source = await readBlobDataUrl(file)
      await applyDepthDataUrl(source, {
        poseName: file.name || t('studio.pose.customLabel'),
      })
    } catch (err) {
      setProcessing(false)
      setError(String(err?.message || err))
    }
  }

  function changeAdherence(nextLevel) {
    if (!current || processing) return
    const params = poseAdherenceParamsOf(nextLevel, preset)
    actions?.setControl?.({
      ...current,
      adherence: params.adherence,
      strength: params.strength,
      end: params.end,
    })
  }

  function handleClear() {
    setActiveGroup(null)
    setError('')
    actions?.clearControl?.()
  }

  const isWorking = busy || processing || weightBusy
  const groupAngles =
    activeGroup && current?.poseGroupKey === activeGroup.key && Array.isArray(activeGroup.angles)
      ? activeGroup.angles
      : []
  const previewSrc = current ? current.preview || current.image : ''

  return (
    <div className="ofs-control-section ofs-pose-section">
      <Fieldset
        title={t('studio.pose.title')}
        changed={changed}
        action={
          current ? <span className="ofs-control-state">{t('studio.control.active')}</span> : null
        }
      >
        {current ? (
          <div className="ofs-control-body">
            <div className={`ofs-control-preview-frame${current.preview ? ' is-light' : ''}`}>
              <img
                className="ofs-control-preview"
                src={previewSrc}
                alt={current.poseName || t('studio.pose.previewAlt')}
                draggable={false}
              />
              {processing ? (
                <span className="ofs-control-processing">{t('studio.control.processing')}</span>
              ) : null}
            </div>

            <div className="ofs-control-copy">
              <div
                className="ofs-pose-selected-name"
                title={current.poseName || t('studio.pose.customLabel')}
              >
                {current.poseName || t('studio.pose.customLabel')}
              </div>
              {groupAngles.length > 1 ? (
                <div
                  className="ofs-pose-angles"
                  role="group"
                  aria-label={t('studio.pose.angleLabel')}
                >
                  {groupAngles.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={item.id === current.poseId ? 'is-active' : ''}
                      disabled={disabled || isWorking}
                      onClick={() => selectLibraryPose(activeGroup, item)}
                    >
                      {item.angle}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="ofs-control-actions">
                <button
                  type="button"
                  className="ofs-text-action"
                  disabled={disabled || isWorking}
                  onClick={() => setModalOpen(true)}
                >
                  {t('studio.control.replace')}
                </button>
                <button
                  type="button"
                  className="ofs-text-action"
                  disabled={disabled || isWorking}
                  onClick={handleClear}
                >
                  {t('studio.control.remove')}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="ofs-pose-trigger"
            disabled={disabled || isWorking}
            onClick={() => setModalOpen(true)}
          >
            <Icon name="image" size={16} />
            <span>{processing ? t('studio.control.processing') : t('studio.pose.pick')}</span>
          </button>
        )}

        {current ? (
          <div className="ofs-pose-adherence">
            <div
              className="ofs-control-modes"
              role="group"
              aria-label={t('studio.pose.adherenceLabel')}
            >
              {POSE_ADHERENCE_LEVELS.map((level) => (
                <button
                  key={level}
                  type="button"
                  className={level === adherence ? 'is-active' : ''}
                  disabled={disabled || isWorking}
                  onClick={() => changeAdherence(level)}
                >
                  {t(ADHERENCE_KEYS[level])}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {error ? <p className="ofs-hint is-left ofs-control-error">{error}</p> : null}

        {provider === 'local-gpu' && weight && !weight.ready ? (
          <div className="ofs-pose-engine-row">
            <button
              type="button"
              className="ofs-text-action"
              disabled={weightBusy}
              onClick={prepareWeight}
            >
              {weightBusy ? t('studio.pose.enginePreparing') : t('studio.pose.enginePrepare')}
            </button>
          </div>
        ) : null}

        <input
          ref={inputRef}
          className="ofs-ref-input"
          type="file"
          accept={ACCEPT}
          hidden
          onChange={onUploadFile}
        />
      </Fieldset>

      <PosePickerModal
        t={t}
        open={modalOpen}
        selectedPoseId={current?.poseId || ''}
        busy={isWorking}
        onClose={() => setModalOpen(false)}
        onSelectPose={selectLibraryPose}
        onUploadCustom={() => inputRef.current?.click()}
      />
    </div>
  )
}
