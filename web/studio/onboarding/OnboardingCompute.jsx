import React from 'react'

import { controlLocalGpuSetup, fetchLocalGpuSetup } from '../../api/localModels.js'
import { saveAppSettings, saveSettings } from '../../api/resources.js'
import {
  buildImageApiPatch,
  imageApiFormOf,
  imageApiVendorSwitchPatch,
} from '../../logic/appSettings.js'
import { settingsViewOf } from '../../logic/settings.js'
import { OAuthManualPanel } from '../guidance/DirectLoginCard.jsx'
import { Icon } from '../icons.jsx'
import exampleImage from '../posters/inspire-4.webp'
import { ProviderIcon } from '../settings/providerIcons.jsx'
import { SettingsCloudApiSection } from '../settings/SettingsCloudApiSection.jsx'

const OPTIONS = ['kaggle', 'colab', 'local-gpu']
const ACTIVE_SETUP = ['probing', 'checking', 'downloading', 'saving']

const DEFAULT_SPECS = {
  kaggle: ['2×T4', 'SDXL Lightning', '30m idle'],
  colab: ['T4', 'SDXL Lightning'],
}

/** Only the chosen generation path is configured. GPU sessions are not started here. */
export function OnboardingCompute({
  t,
  compute = {},
  ui = {},
  appView,
  initialProvider = '',
  onSelect,
  onDone,
  onError,
  onBusyChange,
}) {
  const [selected, setSelected] = React.useState(initialProvider)
  const [hovered, setHovered] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [setup, setSetup] = React.useState(null)
  const [localWorking, setLocalWorking] = React.useState(false)
  const [imageForm, setImageForm] = React.useState(() => imageApiFormOf(appView))
  const mounted = React.useRef(true)
  const pending = React.useRef(false)
  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  React.useEffect(() => {
    onBusyChange?.(saving || localWorking)
    return () => onBusyChange?.(false)
  }, [saving, localWorking, onBusyChange])

  React.useEffect(() => {
    if (selected !== 'local-gpu') return undefined
    let alive = true
    fetchLocalGpuSetup().then((result) => {
      if (alive && result.ok) setSetup(result.setup)
    })
    return () => {
      alive = false
    }
  }, [selected])

  React.useEffect(() => {
    if (!ACTIVE_SETUP.includes(setup?.phase)) return undefined
    let alive = true
    let timer
    const poll = async () => {
      const result = await fetchLocalGpuSetup()
      if (!alive) return
      if (result.ok) setSetup(result.setup)
      if (!result.ok || ACTIVE_SETUP.includes(result.setup?.phase)) timer = setTimeout(poll, 1200)
    }
    timer = setTimeout(poll, 1200)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [setup?.phase])

  const login = selected === 'colab' ? compute.colabLogin : compute.kaggleLogin
  const loginState = login?.login?.state || 'idle'
  const authorized =
    loginState === 'done' ||
    (selected === 'colab' && compute.colabAuth?.authorized === true) ||
    (selected === 'kaggle' && compute.probe?.auth?.ok === true)
  const ready =
    selected === 'local-gpu'
      ? setup?.phase === 'ready'
      : selected === 'cloud-api'
        ? true
        : authorized
  const setupActive = ACTIVE_SETUP.includes(setup?.phase)
  const locked = saving || localWorking || setupActive

  async function prepareLocal(action) {
    if (pending.current) return
    pending.current = true
    setLocalWorking(true)
    try {
      const result = await controlLocalGpuSetup(action)
      if (!mounted.current) return
      if (result.ok) setSetup(result.setup)
      else onError(result)
    } finally {
      pending.current = false
      if (mounted.current) setLocalWorking(false)
    }
  }

  async function savePath() {
    if (pending.current || !selected || !ready) return
    if (
      selected === 'cloud-api' &&
      (imageForm.clearApiKey ||
        (!imageForm.apiKey.trim() &&
          !appView?.imageApi?.apiKeysConfigured?.includes(imageForm.vendor)))
    ) {
      onError({ message: t('onboarding.compute.apiKeyRequired') })
      return
    }
    pending.current = true
    setSaving(true)
    try {
      if (selected === 'cloud-api') {
        const saved = await saveAppSettings(buildImageApiPatch(imageForm, appView))
        if (!saved.ok || !saved.data?.settings) {
          onError(saved)
          return
        }
      }
      const result = await saveSettings({
        provider: selected,
        ...(selected === 'kaggle'
          ? { kaggleTransport: 'direct', accelerator: 'NvidiaTeslaT4' }
          : {}),
        ...(selected === 'colab' ? { colabGpu: 'T4', colabHighRam: false } : {}),
        ...(['kaggle', 'colab'].includes(selected) ? { idleTimeoutSec: 1800 } : {}),
      })
      if (!mounted.current) return
      if (!settingsViewOf(result)) {
        onError(result)
        return
      }
      onDone(selected)
    } finally {
      pending.current = false
      if (mounted.current) setSaving(false)
    }
  }

  function selectProvider(id) {
    if (locked) return
    onError(null)
    setSelected(id)
    onSelect?.(id)
  }

  const specs = DEFAULT_SPECS[selected] || null

  return (
    <div className="ofs-onboarding-paths">
      <div
        className="ofs-onboarding-path-choices"
        role="group"
        aria-label={t('onboarding.compute.choose')}
      >
        {OPTIONS.map((id) => (
          <button
            type="button"
            key={id}
            className={selected === id ? 'is-selected' : ''}
            aria-pressed={selected === id}
            disabled={locked}
            onMouseEnter={() => setHovered(id)}
            onMouseLeave={() => setHovered('')}
            onFocus={() => setHovered(id)}
            onBlur={() => setHovered('')}
            onClick={() => selectProvider(id)}
          >
            <span className="ofs-onboarding-path-icon">
              <ProviderIcon id={id} size={22} />
            </span>
            <span className="ofs-onboarding-path-copy">
              <span className="ofs-onboarding-path-title-row">
                <strong>{t(`onboarding.path.${id}.title`)}</strong>
                <span className="ofs-onboarding-path-tag">{t(`onboarding.path.${id}.tag`)}</span>
              </span>
              <span>{t(`onboarding.path.${id}.description`)}</span>
            </span>
            <Icon name="chevronRight" size={16} />
          </button>
        ))}
        <button
          type="button"
          className={`ofs-onboarding-other-path${selected === 'cloud-api' ? ' is-selected' : ''}`}
          aria-pressed={selected === 'cloud-api'}
          disabled={locked}
          onMouseEnter={() => setHovered('cloud-api')}
          onMouseLeave={() => setHovered('')}
          onFocus={() => setHovered('cloud-api')}
          onBlur={() => setHovered('')}
          onClick={() => selectProvider('cloud-api')}
        >
          <ProviderIcon id="cloud-api" size={16} />
          <span>{t('onboarding.compute.other')}</span>
          <Icon name="chevronRight" size={14} />
        </button>
        <p className="ofs-onboarding-path-note">{t('onboarding.compute.onlyOne')}</p>
      </div>

      <section
        className={`ofs-onboarding-path-detail${selected ? ' is-active' : ''}`}
        aria-live="polite"
      >
        {!selected ? (
          <div className="ofs-onboarding-topology" data-hover={hovered || undefined}>
            <svg className="ofs-onboarding-topology-lines" viewBox="0 0 420 340" aria-hidden="true">
              <circle cx="210" cy="170" r="118" className="is-ring" />
              <path d="M108 82 Q165 110 210 170" className={hovered === 'kaggle' ? 'is-lit' : ''} />
              <path d="M324 114 Q270 144 210 170" className={hovered === 'colab' ? 'is-lit' : ''} />
              <path
                d="M106 258 Q162 224 210 170"
                className={hovered === 'local-gpu' ? 'is-lit' : ''}
              />
              <path
                d="M318 256 Q266 220 210 170"
                className={hovered === 'cloud-api' ? 'is-lit' : ''}
              />
            </svg>
            <span className="ofs-onboarding-topology-hub">
              <span className="ofs-onboarding-topology-print" aria-hidden="true">
                <img src={exampleImage} alt="" />
              </span>
              <strong>{t('onboarding.compute.yourWork')}</strong>
              <small>outputs/</small>
            </span>
            {[
              { id: 'kaggle', label: 'Kaggle', pos: 'is-kaggle' },
              { id: 'colab', label: 'Colab', pos: 'is-colab' },
              { id: 'local-gpu', label: t('onboarding.compute.local.title'), pos: 'is-local' },
              { id: 'cloud-api', label: t('onboarding.path.cloud-api.title'), pos: 'is-api' },
            ].map((node) => (
              <button
                key={node.id}
                type="button"
                className={`ofs-onboarding-topology-node ${node.pos}${hovered === node.id ? ' is-lit' : ''}`}
                onMouseEnter={() => setHovered(node.id)}
                onMouseLeave={() => setHovered('')}
                onClick={() => selectProvider(node.id)}
              >
                <ProviderIcon id={node.id} size={15} />
                <span>{node.label}</span>
              </button>
            ))}
          </div>
        ) : (
          <div key={selected} className="ofs-onboarding-path-panel">
            <div className="ofs-onboarding-path-header">
              <span className="ofs-onboarding-path-mark">
                <ProviderIcon id={selected} size={32} />
              </span>
              <div>
                <h2>{t(`onboarding.path.${selected}.setupTitle`)}</h2>
                {authorized && ['kaggle', 'colab'].includes(selected) && !login?.pending ? (
                  <span className="ofs-onboarding-ready-pill">
                    <i className="ofs-onboarding-dot is-ok" aria-hidden="true" />
                    {t('onboarding.compute.authorized')}
                  </span>
                ) : null}
              </div>
            </div>
            <p className="ofs-onboarding-path-desc">
              {t(`onboarding.path.${selected}.setupDescription`)}
            </p>

            {specs ? (
              <div className="ofs-onboarding-spec-strip" aria-hidden="true">
                {specs.map((spec) => (
                  <span key={spec}>{spec}</span>
                ))}
              </div>
            ) : null}

            {['kaggle', 'colab'].includes(selected) ? (
              <>
                {login?.pending ? (
                  <div className="ofs-onboarding-inline-status">
                    <Icon name="clock" size={16} />
                    <span>{t('onboarding.compute.waiting')}</span>
                  </div>
                ) : null}
                {login?.errorKey ? (
                  <p className="ofs-onboarding-error" role="alert">
                    {t(login.errorKey)}
                  </p>
                ) : null}
                <OAuthManualPanel
                  t={t}
                  login={login}
                  provider={selected}
                  copyText={ui.copyText}
                  showNotes={false}
                />
                <div className="ofs-onboarding-path-actions">
                  {login?.pending ? (
                    <button type="button" className="ofs-chip" onClick={login.cancel}>
                      {t('studio.guidance.auth.cancel')}
                    </button>
                  ) : !authorized ? (
                    <button
                      type="button"
                      className="ofs-onboarding-primary"
                      disabled={!login || saving}
                      onClick={login?.start}
                    >
                      {t(`onboarding.path.${selected}.login`)}
                      <Icon name="chevronRight" size={16} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ofs-onboarding-primary"
                      disabled={saving}
                      onClick={savePath}
                    >
                      {t('onboarding.compute.continue')}
                      <Icon name="chevronRight" size={16} />
                    </button>
                  )}
                </div>
                <p className="ofs-onboarding-path-defaults">
                  {t(
                    selected === 'kaggle'
                      ? 'onboarding.path.kaggle.defaults'
                      : 'onboarding.path.colab.defaults',
                  )}
                </p>
              </>
            ) : null}

            {selected === 'local-gpu' ? (
              <>
                {setup?.message ? (
                  <p className="ofs-onboarding-inline-status" role="status">
                    {setup.message}
                  </p>
                ) : null}
                {setupActive ? (
                  <div className="ofs-onboarding-download" role="status">
                    <span>{t(`onboarding.setup.${setup.phase}`)}</span>
                    {setup.totalBytes > 0 ? (
                      <>
                        <progress value={setup.downloadedBytes || 0} max={setup.totalBytes} />
                        <small>
                          {Math.round(
                            100 * Math.min(1, (setup.downloadedBytes || 0) / setup.totalBytes),
                          )}
                          %
                        </small>
                      </>
                    ) : null}
                  </div>
                ) : null}
                <div className="ofs-onboarding-path-actions">
                  {setupActive ? (
                    <button
                      type="button"
                      className="ofs-chip"
                      disabled={localWorking}
                      onClick={() => prepareLocal('cancel')}
                    >
                      {t('studio.guidance.auth.cancel')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ofs-onboarding-primary"
                      disabled={saving || localWorking || setup?.supported === false}
                      onClick={() => (ready ? savePath() : prepareLocal('start'))}
                    >
                      {t(
                        ready ? 'onboarding.compute.continue' : 'onboarding.path.local-gpu.prepare',
                      )}
                      <Icon name="chevronRight" size={16} />
                    </button>
                  )}
                </div>
                {setup?.supported === false ? (
                  <p className="ofs-onboarding-error">{t('onboarding.setup.unsupported')}</p>
                ) : null}
                <p className="ofs-onboarding-path-defaults">
                  {t('onboarding.path.local-gpu.defaults')}
                </p>
              </>
            ) : null}

            {selected === 'cloud-api' ? (
              <>
                <fieldset disabled={saving} className="ofs-onboarding-form">
                  <SettingsCloudApiSection
                    t={t}
                    form={imageForm}
                    view={appView?.imageApi}
                    onPatch={(patch) =>
                      setImageForm((previous) => ({
                        ...previous,
                        ...(patch.vendor
                          ? imageApiVendorSwitchPatch(patch.vendor, appView?.imageApi)
                          : {}),
                        ...patch,
                      }))
                    }
                  />
                </fieldset>
                <div className="ofs-onboarding-path-actions">
                  <button
                    type="button"
                    className="ofs-onboarding-primary"
                    disabled={saving}
                    onClick={savePath}
                  >
                    {t('onboarding.compute.continue')}
                    <Icon name="chevronRight" size={16} />
                  </button>
                </div>
              </>
            ) : null}
          </div>
        )}
      </section>
    </div>
  )
}
