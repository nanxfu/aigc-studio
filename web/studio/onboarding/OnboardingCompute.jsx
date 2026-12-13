import React from 'react'
import { useLocalGpuSetup } from '../../hooks/useLocalGpuSetup.ts'
import {
  buildImageApiPatch,
  imageApiFormOf,
  imageApiVendorSwitchPatch,
} from '../../logic/appSettings.js'
import { downloadProgressOf, formatTransferBytes } from '../../logic/download.js'
import { formatDuration, formatText } from '../../logic/format.js'
import { normalizeError } from '../../query/errors.ts'
import {
  useLocalGpuConfigQuery,
  useLocalHardwareQuery,
  useSaveLocalGpuConfigMutation,
} from '../../query/useLocalModelQueries.ts'
import {
  useSaveAppSettingsMutation,
  useSaveRuntimeSettingsMutation,
} from '../../query/useSettingsQueries.ts'
import { OAuthManualPanel } from '../guidance/DirectLoginCard.jsx'
import { Icon } from '../icons.jsx'
import exampleImage from '../posters/inspire-4.webp'
import { ProviderIcon } from '../settings/providerIcons.jsx'
import { SettingsCloudApiSection } from '../settings/SettingsCloudApiSection.jsx'
import { localGpuRecommendationsOf } from './localGpuRecommendations.js'

const OPTIONS = ['local-gpu', 'kaggle', 'colab']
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
  const [selectedLocalModelKey, setSelectedLocalModelKey] = React.useState('')
  const [hovered, setHovered] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  // 本机 GPU 准备状态复用全应用共享的那一份轮询（顶栏 / 设置 / 引导看到同一个进度）。
  const gpuSetup = useLocalGpuSetup()
  const setup = gpuSetup.setup
  const localWorking = gpuSetup.working
  const hardwareQuery = useLocalHardwareQuery()
  const localGpuConfigQuery = useLocalGpuConfigQuery()
  const saveLocalGpuConfigMutation = useSaveLocalGpuConfigMutation()
  const saveAppSettingsMutation = useSaveAppSettingsMutation()
  const saveRuntimeSettingsMutation = useSaveRuntimeSettingsMutation()
  const [imageForm, setImageForm] = React.useState(() => imageApiFormOf(appView))
  const mounted = React.useRef(true)
  const pending = React.useRef(false)
  const continueAfterSetup = React.useRef('')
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

  const refreshGpuSetup = gpuSetup.refresh
  React.useEffect(() => {
    if (selected !== 'local-gpu') return
    void refreshGpuSetup()
  }, [selected, refreshGpuSetup])

  const hardware = hardwareQuery.data ?? null
  const hwProfile = hardware?.evaluation?.profile || null
  const hwTier = hardware?.evaluation?.tier || null
  const gpuName = hwProfile?.shortName || ''
  const vramGb = Number(hwProfile?.vramGb) || 0

  const login = selected === 'colab' ? compute.colabLogin : compute.kaggleLogin
  const loginState = login?.login?.state || 'idle'
  const authorized =
    loginState === 'done' ||
    (selected === 'colab' && compute.colabAuth?.authorized === true) ||
    (selected === 'kaggle' && compute.probe?.auth?.ok === true)
  const localReady = setup?.phase === 'ready'
  const localUnsupported = setup?.supported === false
  const ready = selected === 'local-gpu' ? localReady : selected === 'cloud-api' ? true : authorized
  const setupActive = ACTIVE_SETUP.includes(setup?.phase)
  const locked = saving || localWorking || setupActive

  async function cancelLocal(presetKey = '') {
    if (pending.current) return
    continueAfterSetup.current = ''
    pending.current = true
    try {
      const [presetId = '', variantId = ''] = presetKey.split('::')
      const result = await gpuSetup.cancel(presetId, variantId)
      if (!mounted.current) return
      if (!result?.ok) onError(normalizeError(result, 'local_gpu_setup_failed'))
    } finally {
      pending.current = false
    }
  }

  async function refreshLocalChecks() {
    if (setupActive || hardwareQuery.isFetching) return
    await Promise.all([hardwareQuery.refetch(), refreshGpuSetup()])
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
        await saveAppSettingsMutation.mutateAsync(buildImageApiPatch(imageForm, appView))
      }
      await saveRuntimeSettingsMutation.mutateAsync({
        provider: selected,
        ...(selected === 'kaggle'
          ? { kaggleTransport: 'direct', accelerator: 'NvidiaTeslaT4' }
          : {}),
        ...(selected === 'colab' ? { colabGpu: 'T4', colabHighRam: false } : {}),
        ...(['kaggle', 'colab'].includes(selected) ? { idleTimeoutSec: 1800 } : {}),
      })
      if (!mounted.current) return
      onDone(selected)
    } catch (cause) {
      if (mounted.current) onError(normalizeError(cause))
    } finally {
      pending.current = false
      if (mounted.current) setSaving(false)
    }
  }

  async function saveLocalPath(item) {
    if (pending.current || saving || setupActive) return
    pending.current = true
    setSaving(true)
    try {
      await persistLocalSettings(item)
      if (mounted.current) onDone('local-gpu')
    } catch (cause) {
      if (mounted.current) onError(normalizeError(cause))
    } finally {
      pending.current = false
      if (mounted.current) setSaving(false)
    }
  }

  const persistLocalSettings = React.useCallback(
    async (item) => {
      await saveLocalGpuConfigMutation.mutateAsync({
        defaultPreset: item.presetId,
        defaultVariantId: item.variantId || '',
      })
      await saveRuntimeSettingsMutation.mutateAsync({ provider: 'local-gpu' })
    },
    [saveLocalGpuConfigMutation, saveRuntimeSettingsMutation],
  )

  function selectProvider(id) {
    if (locked) return
    continueAfterSetup.current = ''
    onError(null)
    setSelected(id)
    onSelect?.(id)
  }

  const specs = DEFAULT_SPECS[selected] || null

  const downloadInfo = downloadProgressOf(setup || {})
  const needBytes = Math.max(
    0,
    (Number(setup?.missingBytes) || 0) + (Number(setup?.engineBytes) || 0),
  )
  const freeBytes = setup?.freeBytes != null ? Number(setup.freeBytes) : null
  const lowDisk =
    !localReady &&
    !localUnsupported &&
    freeBytes !== null &&
    needBytes > 0 &&
    freeBytes < needBytes + 512 * 1024 ** 2
  const etaSec = setup?.etaSec != null ? Number(setup.etaSec) : null
  const speedBps = gpuSetup.bytesPerSecond
  const localRecommendations = localGpuRecommendationsOf(
    hardware
      ? {
          ...hardware,
          localGpu: {
            ...(localGpuConfigQuery.data || {}),
            ...(compute.localGpu || {}),
            models: {
              ...(localGpuConfigQuery.data?.modelStates || {}),
              ...(compute.localGpu?.modelStates || {}),
              ...(setup?.models || {}),
            },
          },
        }
      : hardware,
    setup?.presetId || '',
  )
  const currentDefaultKey = [
    localGpuConfigQuery.data?.defaultPreset || compute.defaultPreset,
    localGpuConfigQuery.data?.defaultVariantId || compute.localGpu?.defaultVariantId,
  ]
    .filter(Boolean)
    .join('::')
  const localEngineReady = Boolean(
    setup?.engineReady || compute.localGpu?.engineReady || compute.localGpu?.ok,
  )
  const selectedLocalModel =
    localRecommendations.find((item) => item.key === selectedLocalModelKey) ||
    localRecommendations.find((item) => item.key === currentDefaultKey) ||
    localRecommendations.find((item) => item.key === setup?.presetId && item.downloaded) ||
    localRecommendations[0] ||
    null
  const selectedModelReady = Boolean(
    selectedLocalModel &&
      (selectedLocalModel.downloaded ||
        (localReady && setup?.presetId === selectedLocalModel.key)) &&
      localEngineReady,
  )
  React.useEffect(() => {
    if (localRecommendations.some((item) => item.key === selectedLocalModelKey)) return
    setSelectedLocalModelKey(currentDefaultKey || localRecommendations[0]?.key || '')
  }, [currentDefaultKey, localRecommendations, selectedLocalModelKey])
  const preparingRecommended = Boolean(
    setupActive && selectedLocalModel && setup?.presetId === selectedLocalModel.key,
  )
  React.useEffect(() => {
    const key = continueAfterSetup.current
    if (!key || !localReady || setup?.presetId !== key || !localEngineReady) return
    const item = localRecommendations.find((recommendation) => recommendation.key === key)
    if (!item || pending.current || saving) return
    continueAfterSetup.current = ''
    pending.current = true
    setSaving(true)
    void persistLocalSettings(item)
      .then(() => {
        if (mounted.current) onDone('local-gpu')
      })
      .catch((cause) => {
        if (mounted.current) onError(normalizeError(cause))
      })
      .finally(() => {
        pending.current = false
        if (mounted.current) setSaving(false)
      })
  }, [
    localEngineReady,
    localReady,
    localRecommendations,
    onDone,
    onError,
    persistLocalSettings,
    saving,
    setup?.presetId,
  ])
  async function continueWithLocalGpu() {
    if (pending.current || saving || setupActive || !selectedLocalModel) return
    if (selectedModelReady) return saveLocalPath(selectedLocalModel)
    pending.current = true
    setSaving(true)
    onError(null)
    continueAfterSetup.current = selectedLocalModel.key
    try {
      const result = await gpuSetup.start(selectedLocalModel.presetId, selectedLocalModel.variantId)
      if (!mounted.current) return
      if (!result?.ok || result.setup?.phase === 'error') {
        continueAfterSetup.current = ''
        onError(normalizeError(result, 'local_gpu_setup_failed'))
      }
    } catch (cause) {
      continueAfterSetup.current = ''
      if (mounted.current) onError(normalizeError(cause))
    } finally {
      pending.current = false
      if (mounted.current) setSaving(false)
    }
  }

  return (
    <div className="ofs-onboarding-paths">
      <div
        className="ofs-onboarding-path-choices"
        role="group"
        aria-label={t('onboarding.compute.choose')}
      >
        {OPTIONS.map((id) => {
          const isLocal = id === 'local-gpu'
          const localSummary = isLocal
            ? gpuName
              ? `${gpuName}${vramGb ? ` · ${vramGb} GB` : ''}`
              : localReady
                ? t('onboarding.path.local-gpu.stepDone')
                : ''
            : ''
          return (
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
                  {isLocal && localSummary ? (
                    <span className="ofs-onboarding-path-hw">
                      {localReady ? (
                        <i className="ofs-onboarding-dot is-ok" aria-hidden="true" />
                      ) : null}
                      {localSummary}
                    </span>
                  ) : null}
                </span>
                <span>{t(`onboarding.path.${id}.description`)}</span>
              </span>
              <Icon name="chevronRight" size={16} />
            </button>
          )
        })}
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
              {
                id: 'local-gpu',
                label: gpuName
                  ? `${t('onboarding.compute.local.title')} · ${gpuName}`
                  : t('onboarding.compute.local.title'),
                pos: 'is-local',
                dot: localReady ? 'is-ok' : localUnsupported ? 'is-warn' : '',
              },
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
                {node.dot ? (
                  <i className={`ofs-onboarding-dot ${node.dot}`} aria-hidden="true" />
                ) : null}
              </button>
            ))}
          </div>
        ) : (
          <div
            key={selected}
            className={`ofs-onboarding-path-panel${selected === 'local-gpu' ? ' is-local-gpu' : ''}`}
          >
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
                {selected === 'local-gpu' && localReady ? (
                  <span className="ofs-onboarding-ready-pill">
                    <i className="ofs-onboarding-dot is-ok" aria-hidden="true" />
                    {t('onboarding.path.local-gpu.readyBadge')}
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
                <div className="ofs-onboarding-hw-card">
                  <div className="ofs-onboarding-hw-grid">
                    <div className="ofs-onboarding-hw-cell">
                      <div className="ofs-onboarding-hw-head">
                        <span>{t('onboarding.path.local-gpu.hwGpu')}</span>
                        <button
                          type="button"
                          className="ofs-onboarding-hw-refresh"
                          onClick={refreshLocalChecks}
                          disabled={setupActive || hardwareQuery.isFetching}
                          aria-label={t('onboarding.path.local-gpu.hwRefresh')}
                          title={t('onboarding.path.local-gpu.hwRefresh')}
                        >
                          <Icon
                            name="refresh"
                            size={12}
                            className={hardwareQuery.isFetching ? 'ofs-spin' : ''}
                          />
                        </button>
                      </div>
                      <strong>
                        {gpuName
                          ? gpuName
                          : hardwareQuery.isPending
                            ? t('onboarding.path.local-gpu.hwDetecting')
                            : t('onboarding.path.local-gpu.hwUnknown')}
                      </strong>
                      <small>
                        {vramGb
                          ? formatText(t('onboarding.path.local-gpu.hwVram'), { vram: vramGb })
                          : null}
                        {vramGb && hwTier?.badge ? ' · ' : null}
                        {hwTier?.badge || (!gpuName ? '\u00a0' : '')}
                      </small>
                    </div>

                    <div className="ofs-onboarding-hw-cell">
                      <div className="ofs-onboarding-hw-head">
                        <span>{t('onboarding.path.local-gpu.hwEngine')}</span>
                      </div>
                      <strong>{setup?.engineLabel || 'Vulkan / CUDA'}</strong>
                      <small>
                        {setup?.engineReady
                          ? t('onboarding.path.local-gpu.hwEngineBundled')
                          : t('onboarding.path.local-gpu.hwEnginePending')}
                      </small>
                    </div>

                    <div className="ofs-onboarding-hw-cell">
                      <div className="ofs-onboarding-hw-head">
                        <span>{t('onboarding.path.local-gpu.hwDisk')}</span>
                      </div>
                      <strong>{freeBytes !== null ? formatTransferBytes(freeBytes) : '—'}</strong>
                      <small className={lowDisk ? 'is-warn' : ''}>
                        {localReady
                          ? t('onboarding.path.local-gpu.stepDone')
                          : needBytes > 0
                            ? formatText(t('onboarding.path.local-gpu.hwNeed'), {
                                size: formatTransferBytes(needBytes),
                              })
                            : t('onboarding.path.local-gpu.hwDiskOk')}
                      </small>
                    </div>
                  </div>
                </div>

                {!localUnsupported && localRecommendations.length ? (
                  <section
                    aria-busy={setupActive || saving}
                    className="ofs-onboarding-local-recommendations"
                    aria-labelledby="onboarding-local-recommendations-title"
                  >
                    <div className="ofs-onboarding-local-recommendations-head">
                      <h3 id="onboarding-local-recommendations-title">
                        {t('onboarding.path.local-gpu.recommendationsTitle')}
                      </h3>
                      <span>{t('onboarding.path.local-gpu.recommendationsHint')}</span>
                    </div>
                    <ul>
                      {localRecommendations.map((item) => {
                        const downloaded = item.downloaded
                        const preparingModel = setup?.presetId === item.key && setupActive
                        return (
                          <li key={item.key}>
                            <button
                              type="button"
                              className="ofs-onboarding-recommendation-choice"
                              disabled={setupActive || saving || localUnsupported}
                              aria-pressed={selectedLocalModel?.key === item.key}
                              onClick={() => setSelectedLocalModelKey(item.key)}
                            >
                              <span
                                className="ofs-onboarding-recommendation-fit"
                                data-fit={item.fit?.verdict || 'tight'}
                              >
                                <i className="ofs-onboarding-dot" aria-hidden="true" />
                                {t(
                                  `onboarding.path.local-gpu.fit.${item.fit?.verdict === 'ready' ? 'ready' : 'tight'}`,
                                )}
                              </span>
                              <span className="ofs-onboarding-recommendation-copy">
                                <strong>{item.modelShort}</strong>
                                <small>
                                  {formatText(t('onboarding.path.local-gpu.recommendationMeta'), {
                                    precision: item.precision,
                                    vram: (item.minVramMb / 1024).toFixed(1).replace(/\.0$/, ''),
                                    size: formatTransferBytes(item.bytes),
                                  })}
                                </small>
                              </span>
                              <span className="ofs-onboarding-recommendation-state">
                                {preparingModel
                                  ? t('onboarding.path.local-gpu.modelPreparing')
                                  : downloaded
                                    ? t('onboarding.path.local-gpu.modelReady')
                                    : t('onboarding.path.local-gpu.modelMissing')}
                              </span>
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  </section>
                ) : null}

                {lowDisk ? (
                  <div className="ofs-onboarding-disk-warn" role="status">
                    <Icon name="alert" size={14} />
                    <span>
                      {formatText(t('onboarding.path.local-gpu.hwDiskWarn'), {
                        free: formatTransferBytes(freeBytes),
                        need: formatTransferBytes(needBytes),
                      })}
                    </span>
                  </div>
                ) : null}

                {setupActive ? (
                  <div className="ofs-onboarding-local-progress" role="status">
                    <div className="ofs-onboarding-local-progress-head">
                      <span>
                        <i className="ofs-onboarding-dot is-active" aria-hidden="true" />
                        {preparingRecommended
                          ? formatText(t('onboarding.path.local-gpu.preparingModel'), {
                              model:
                                localRecommendations.find((item) => item.key === setup?.presetId)
                                  ?.modelShort || '',
                            })
                          : t(`onboarding.setup.${setup?.phase || 'checking'}`)}
                      </span>
                      {setup?.phase === 'downloading' && downloadInfo.percent !== null ? (
                        <span>{downloadInfo.percent}%</span>
                      ) : null}
                    </div>
                    {setup?.phase === 'downloading' ? (
                      <>
                        <div
                          className="ofs-onboarding-progress-bar"
                          role="progressbar"
                          aria-label={t(`onboarding.setup.${setup?.phase}`)}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={downloadInfo.percent ?? undefined}
                        >
                          <span style={{ width: `${downloadInfo.percent ?? 0}%` }} />
                        </div>
                        <div className="ofs-onboarding-telemetry-meta">
                          <span>
                            {downloadInfo.total > 0
                              ? `${formatTransferBytes(downloadInfo.bytes)} / ${formatTransferBytes(downloadInfo.total)}`
                              : formatTransferBytes(downloadInfo.bytes)}
                          </span>
                          <span>
                            {typeof speedBps === 'number' && speedBps > 0
                              ? `${formatTransferBytes(speedBps)}/s`
                              : t('onboarding.path.local-gpu.measuring')}
                            {etaSec && etaSec > 0
                              ? ` · ${formatText(t('onboarding.path.local-gpu.eta'), {
                                  eta: formatDuration(t, etaSec * 1000),
                                })}`
                              : ''}
                          </span>
                        </div>
                      </>
                    ) : null}
                  </div>
                ) : null}

                {localUnsupported ? (
                  <div className="ofs-onboarding-unsupported-box" role="status">
                    <p>{t('onboarding.path.local-gpu.unsupportedHint')}</p>
                    <div className="ofs-onboarding-unsupported-actions">
                      <button
                        type="button"
                        className="ofs-chip"
                        onClick={() => selectProvider('kaggle')}
                      >
                        <ProviderIcon id="kaggle" size={14} />
                        {t('onboarding.path.local-gpu.switchToKaggle')}
                      </button>
                      <button
                        type="button"
                        className="ofs-chip"
                        onClick={() => selectProvider('colab')}
                      >
                        <ProviderIcon id="colab" size={14} />
                        {t('onboarding.path.local-gpu.switchToColab')}
                      </button>
                    </div>
                  </div>
                ) : null}

                {setup?.phase === 'error' && setup?.message ? (
                  <p className="ofs-onboarding-error" role="alert">
                    {setup.message}
                  </p>
                ) : null}

                {!localUnsupported && !localRecommendations.length && !hardwareQuery.isPending ? (
                  <div className="ofs-onboarding-unsupported-box" role="status">
                    <p>{t('onboarding.path.local-gpu.noRecommendation')}</p>
                    <div className="ofs-onboarding-unsupported-actions">
                      <button
                        type="button"
                        className="ofs-chip"
                        onClick={refreshLocalChecks}
                        disabled={setupActive || hardwareQuery.isFetching}
                      >
                        <Icon name="refresh" size={14} />
                        {t('onboarding.path.local-gpu.hwRefresh')}
                      </button>
                      <button
                        type="button"
                        className="ofs-chip"
                        onClick={() => selectProvider('kaggle')}
                      >
                        <ProviderIcon id="kaggle" size={14} />
                        {t('onboarding.path.local-gpu.switchToKaggle')}
                      </button>
                    </div>
                  </div>
                ) : null}

                <div className="ofs-onboarding-path-actions">
                  {setupActive ? (
                    <button
                      type="button"
                      className="ofs-chip"
                      disabled={localWorking || setup?.phase === 'saving'}
                      onClick={() => cancelLocal(setup?.presetId || '')}
                    >
                      {t('onboarding.path.local-gpu.cancel')}
                    </button>
                  ) : selectedModelReady ? (
                    <button
                      type="button"
                      className="ofs-onboarding-primary"
                      disabled={saving || localWorking || localUnsupported}
                      onClick={() => void saveLocalPath(selectedLocalModel)}
                    >
                      {t('onboarding.compute.continue')}
                      <Icon name="chevronRight" size={16} />
                    </button>
                  ) : !localUnsupported && selectedLocalModel ? (
                    <button
                      type="button"
                      className="ofs-onboarding-primary"
                      disabled={saving || localWorking || !selectedLocalModel}
                      onClick={() => void continueWithLocalGpu()}
                    >
                      {t(
                        selectedModelReady
                          ? 'onboarding.path.local-gpu.changeModel'
                          : setup?.phase === 'error'
                            ? 'onboarding.path.local-gpu.retry'
                            : 'onboarding.path.local-gpu.prepare',
                      )}
                      <Icon name="chevronRight" size={16} />
                    </button>
                  ) : null}
                </div>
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
