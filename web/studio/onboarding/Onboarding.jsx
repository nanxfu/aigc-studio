import React from 'react'

import { normalizeError } from '../../query/errors.ts'
import {
  useAppSettingsQuery,
  useControlSemanticTagsMutation,
  useSaveAppSettingsMutation,
} from '../../query/useSettingsQueries.ts'
import { useLlmModelsMutation } from '../../query/useSettingsProbeMutations.ts'
import {
  buildLlmPatch,
  llmFormOf,
  providerMetaFromView,
  providerSwitchPatch,
} from '../../logic/appSettings.js'
import { settingsErrorText } from '../../logic/settings.js'
import { trackUiEvent } from '../../logic/telemetry.ts'
import { Icon } from '../icons.jsx'
import { StudioIcon } from '../StudioIcon.jsx'
import { SettingsLlmSection } from '../settings/SettingsAppSections.jsx'
import { ProviderIcon } from '../settings/providerIcons.jsx'
import { WindowControls } from '../WindowControls.jsx'
import { OnboardingCompute } from './OnboardingCompute.jsx'
import { DEMO_FEATURES, OnboardingDemo } from './OnboardingDemo.jsx'

const STEPS = ['discover', 'compute', 'connect', 'create']

const DIRECT_CAPABILITIES = [
  { id: 'directPanel', icon: 'sliders' },
  { id: 'directCatalog', icon: 'images' },
  { id: 'directWorkspace', icon: 'folder' },
]

export function Onboarding({
  t,
  onClose,
  defaultStep = 0,
  defaultFeature = 'translate',
  defaultComputeProvider = '',
  defaultDemoSettled = false,
  compute = {},
  ui = {},
}) {
  const [{ step, dir: stepDir }, setStepState] = React.useState(() => ({
    step: defaultStep,
    dir: 'forward',
  }))
  const setStep = React.useCallback((nextOrUpdater) => {
    setStepState((prev) => {
      const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(prev.step) : nextOrUpdater
      if (next === prev.step) return prev
      return { step: next, dir: next < prev.step ? 'back' : 'forward' }
    })
  }, [])
  const [feature, setFeature] = React.useState(defaultFeature)
  const [view, setView] = React.useState(null)
  const [form, setForm] = React.useState(null)
  const [status, setStatus] = React.useState('loading')
  const [error, setError] = React.useState(null)
  const [saving, setSaving] = React.useState(false)
  const [models, setModels] = React.useState([])
  const [modelsLoading, setModelsLoading] = React.useState(false)
  const [modelsError, setModelsError] = React.useState(null)
  const [modelsWarning, setModelsWarning] = React.useState('')
  const [reload, setReload] = React.useState(0)
  const [assistantSaved, setAssistantSaved] = React.useState(false)
  const [assistantConfigOpen, setAssistantConfigOpen] = React.useState(false)
  const [assistantProviderPickerOpen, setAssistantProviderPickerOpen] = React.useState(false)
  const [selectedPath, setSelectedPath] = React.useState(compute.onboardingProvider || '')
  const [draftPath, setDraftPath] = React.useState(compute.onboardingProvider || '')
  const [computeBusy, setComputeBusy] = React.useState(false)
  const [reducedMotion, setReducedMotion] = React.useState(
    () =>
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true,
  )
  const headingRef = React.useRef(null)
  const mounted = React.useRef(true)
  const shownTracked = React.useRef(false)
  const busy = React.useRef(false)
  const modelSeq = React.useRef(0)
  const appSettingsQuery = useAppSettingsQuery()
  const saveAppSettingsMutation = useSaveAppSettingsMutation()
  const llmModelsMutation = useLlmModelsMutation()
  const semanticTagsMutation = useControlSemanticTagsMutation()

  React.useEffect(() => {
    mounted.current = true
    if (!shownTracked.current) {
      shownTracked.current = true
      trackUiEvent('onboarding_shown', { defaultStep })
    }
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    const onMotion = () => setReducedMotion(media?.matches === true)
    media?.addEventListener?.('change', onMotion)
    return () => {
      mounted.current = false
      media?.removeEventListener?.('change', onMotion)
    }
  }, [])

  React.useEffect(() => {
    if (STEPS[step]) headingRef.current?.focus()
  }, [step])

  React.useEffect(() => {
    if (appSettingsQuery.isPending) {
      setStatus('loading')
      return
    }
    if (appSettingsQuery.isError || !appSettingsQuery.data) {
      setStatus('error')
      const normalized = appSettingsQuery.error
        ? { code: appSettingsQuery.error.code, message: appSettingsQuery.error.message }
        : { code: 'network_error' }
      setError(normalized)
      return
    }
    const next = appSettingsQuery.data
    const draft = llmFormOf(next)
    draft.model ||= providerMetaFromView(next, draft.provider).defaultModel
    setView(next)
    setForm(draft)
    setAssistantSaved(next.llm?.configured === true)
    setAssistantConfigOpen(next.llm?.configured === true)
    setStatus('ready')
    setError(null)
  }, [appSettingsQuery.data, appSettingsQuery.isPending, appSettingsQuery.isError, appSettingsQuery.error])

  const refetchAppSettingsRef = React.useRef(appSettingsQuery.refetch)
  refetchAppSettingsRef.current = appSettingsQuery.refetch
  React.useEffect(() => {
    if (reload === 0) return
    void refetchAppSettingsRef.current()
  }, [reload])

  function patchForm(patch) {
    if (patch.selectProvider && patch.provider === form?.provider) {
      setAssistantProviderPickerOpen(false)
      setAssistantConfigOpen(true)
      return
    }
    modelSeq.current += 1
    setModelsLoading(false)
    setModelsError(null)
    setModelsWarning('')
    setAssistantSaved(false)
    setError(null)
    if (patch.selectProvider) {
      setAssistantConfigOpen(true)
      setAssistantProviderPickerOpen(false)
      setModels([])
      setForm((previous) => ({
        ...previous,
        ...providerSwitchPatch(view, patch.provider),
        apiKey: '',
        clearApiKey: false,
      }))
    } else {
      if ('baseUrl' in patch || 'apiKey' in patch) setModels([])
      setForm((previous) => ({ ...previous, ...patch }))
    }
  }

  async function loadModels() {
    if (!form || modelsLoading || saving || llmModelsMutation.isPending) return
    const seq = ++modelSeq.current
    setModelsLoading(true)
    setModelsError(null)
    try {
      const result = await llmModelsMutation.mutateAsync(form)
      if (!mounted.current || seq !== modelSeq.current) return
      setModels(result.models)
      setModelsWarning(result.warning)
    } catch (cause) {
      if (mounted.current && seq === modelSeq.current) setModelsError(normalizeError(cause))
    } finally {
      if (mounted.current && seq === modelSeq.current) setModelsLoading(false)
    }
  }

  async function saveAssistant() {
    if (!form || busy.current) return
    const meta = providerMetaFromView(view, form.provider)
    if (
      meta.requiresKey &&
      !form.apiKey.trim() &&
      (!view.llm.hasApiKey || form.clearApiKey || form.provider !== view.llm.provider)
    ) {
      setError({ message: t('onboarding.connect.keyRequired') })
      return
    }
    if (!form.model.trim()) {
      setError({ message: t('onboarding.connect.modelRequired') })
      return
    }
    if (!form.baseUrl.trim() && !meta.defaultBaseUrl) {
      setError({ message: t('onboarding.connect.urlRequired') })
      return
    }
    busy.current = true
    setSaving(true)
    setError(null)
    try {
      const next = await saveAppSettingsMutation.mutateAsync(buildLlmPatch(form, view))
      if (!mounted.current) return
      setView(next)
      setForm({
        ...llmFormOf(next),
        model: next.llm.model || providerMetaFromView(next, next.llm.provider).defaultModel,
      })
      setAssistantSaved(next.llm?.configured === true)
      setStep(3)
    } catch (cause) {
      if (mounted.current) setError(normalizeError(cause))
    } finally {
      busy.current = false
      if (mounted.current) setSaving(false)
    }
  }

  async function finish(skipped = false, settingsTab) {
    if (busy.current) return
    busy.current = true
    setSaving(true)
    setError(null)
    try {
      await saveAppSettingsMutation.mutateAsync({
        onboarding: { version: 1, status: skipped ? 'skipped' : 'completed' },
      })
      if (!mounted.current) return
      trackUiEvent('onboarding_choice', {
        choice: skipped ? 'skip' : 'finish',
        ...(selectedPath ? { provider: selectedPath } : {}),
        ...(settingsTab ? { settingsTab } : {}),
      })
      // 新手引导完成时默认在后台静默准备提示词语义找词包（L2-A），
      // 生图时自动让路，不阻塞首图进入工作台。
      if (!skipped) {
        void semanticTagsMutation.mutateAsync({ action: 'download' }).catch(() => {})
      }
      onClose?.({ settingsTab })
    } catch (cause) {
      if (mounted.current) setError(normalizeError(cause))
    } finally {
      busy.current = false
      if (mounted.current) setSaving(false)
    }
  }

  function jumpToStep(target) {
    if (saving || computeBusy || target >= step) return
    setError(null)
    setStep(target)
  }

  const errorText =
    error?.message ||
    (error ? settingsErrorText(t, error) : '') ||
    (error ? t('onboarding.error') : '')

  return (
    <div className="ofs-onboarding">
      <header className="ofs-onboarding-header">
        <span className="ofs-onboarding-brand">
          <StudioIcon size={23} />
          <span>AIGC Studio</span>
        </span>
        <div className="ofs-onboarding-header-actions">
          <button
            type="button"
            className="ofs-onboarding-text-btn"
            disabled={saving || computeBusy}
            onClick={() => finish(true)}
          >
            {t('onboarding.skip')}
          </button>
          <WindowControls t={t} />
        </div>
      </header>

      <div className="ofs-onboarding-scroll">
        <div className="ofs-onboarding-shell">
          <nav aria-label={t('onboarding.progress')}>
            <ol className="ofs-onboarding-progress">
              {STEPS.map((id, index) => {
                const isDone = index < step
                const isCurrent = index === step
                return (
                  <li
                    key={id}
                    className={isCurrent ? 'is-current' : isDone ? 'is-done' : ''}
                    aria-current={isCurrent ? 'step' : undefined}
                  >
                    {isDone ? (
                      <button
                        type="button"
                        className="ofs-onboarding-step-btn"
                        disabled={saving || computeBusy}
                        onClick={() => jumpToStep(index)}
                      >
                        <span className="ofs-onboarding-step-num">
                          <Icon name="check" size={12} />
                        </span>
                        <span>{t(`onboarding.step.${id}`)}</span>
                      </button>
                    ) : (
                      <span className="ofs-onboarding-step-label">
                        <span className="ofs-onboarding-step-num">{index + 1}</span>
                        <span>{t(`onboarding.step.${id}`)}</span>
                      </span>
                    )}
                    {index < STEPS.length - 1 ? (
                      <span
                        className={`ofs-onboarding-step-line${isDone ? ' is-done' : ''}`}
                        aria-hidden="true"
                      />
                    ) : null}
                  </li>
                )
              })}
            </ol>
          </nav>

          <main
            key={step}
            data-dir={stepDir}
            className={`ofs-onboarding-content${step === 3 ? ' is-finish' : ''}${step === 2 ? ' is-connect' : ''}${step === 1 ? ' is-compute' : ''}${step === 0 ? ' is-discover' : ''}`}
          >
            <div className="ofs-onboarding-copy">
              <h1 ref={headingRef} tabIndex={-1}>
                {t(`onboarding.${STEPS[step]}.title`)}
              </h1>
              <p className="ofs-onboarding-intro">{t(`onboarding.${STEPS[step]}.description`)}</p>

              {step === 0 ? (
                <div
                  className="ofs-onboarding-features"
                  role="group"
                  aria-label={t('onboarding.features')}
                >
                  {DEMO_FEATURES.map(({ id, icon }) => (
                    <button
                      key={id}
                      type="button"
                      className={feature === id ? 'is-selected' : ''}
                      aria-pressed={feature === id}
                      onClick={() => setFeature(id)}
                    >
                      <span className="ofs-onboarding-feature-icon">
                        <Icon name={icon} size={18} />
                      </span>
                      <span>
                        <strong>{t(`onboarding.feature.${id}.title`)}</strong>
                        <span>{t(`onboarding.feature.${id}.description`)}</span>
                      </span>
                      <Icon name="chevronRight" size={16} />
                    </button>
                  ))}
                </div>
              ) : null}

              {step === 2 ? (
                <>
                  <fieldset className="ofs-onboarding-form" disabled={saving}>
                    {!assistantConfigOpen ? (
                      <>
                        <SettingsLlmSection
                          t={t}
                          status={status}
                          loadError={error}
                          onRetry={() => setReload((value) => value + 1)}
                          view={view}
                          form={form}
                          onPatch={patchForm}
                          providerOnly
                        />
                        {status === 'ready' ? (
                          <p className="ofs-onboarding-provider-hint">
                            {t('onboarding.connect.providerHint')}
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="ofs-onboarding-provider-summary"
                          aria-expanded={assistantProviderPickerOpen}
                          aria-label={`${t('settings.llm.provider.label')}: ${form ? providerMetaFromView(view, form.provider).label : t('settings.llm.loading')}. ${t('onboarding.connect.changeProvider')}`}
                          onClick={() =>
                            setAssistantProviderPickerOpen((value) => !value)
                          }
                        >
                          <span className="ofs-onboarding-provider-summary-mark">
                            <ProviderIcon id={form?.provider || 'openai'} size={16} />
                          </span>
                          <span className="ofs-onboarding-provider-summary-copy">
                            <small>{t('settings.llm.provider.label')}</small>
                            <strong>
                              {form
                                ? providerMetaFromView(view, form.provider).label
                                : t('settings.llm.loading')}
                            </strong>
                          </span>
                          <span className="ofs-onboarding-provider-change">
                            {t('onboarding.connect.changeProvider')}
                          </span>
                          <Icon name="chevronDown" size={14} />
                        </button>
                        {assistantProviderPickerOpen ? (
                          <SettingsLlmSection
                            t={t}
                            status={status}
                            loadError={error}
                            onRetry={() => setReload((value) => value + 1)}
                            view={view}
                            form={form}
                            onPatch={patchForm}
                            providerOnly
                          />
                        ) : null}
                        <SettingsLlmSection
                          t={t}
                          status={status}
                          loadError={error}
                          onRetry={() => setReload((value) => value + 1)}
                          view={view}
                          form={form}
                          onPatch={patchForm}
                          models={models}
                          modelsLoading={modelsLoading}
                          modelsError={modelsError}
                          modelsWarning={modelsWarning}
                          onFetchModels={loadModels}
                          compact
                          hideProvider
                        />
                      </>
                    )}
                  </fieldset>
                  {assistantConfigOpen ? (
                    <div className="ofs-onboarding-trust-note">
                      <Icon name="lock" size={14} />
                      <p>
                        {t('onboarding.connect.privacy')} {t('onboarding.connect.keyHelp')}
                      </p>
                    </div>
                  ) : null}
                </>
              ) : null}

              {step === 3 ? (
                <div className="ofs-onboarding-finish-body">
                  {!selectedPath ? (
                    <>
                      <h2>{t('onboarding.create.computeTitle')}</h2>
                      <p className="ofs-onboarding-intro">
                        {t('onboarding.create.computeDescription')}
                      </p>
                      <div className="ofs-onboarding-compute-options">
                        {['local', 'cloud', 'api'].map((id) => (
                          <button
                            type="button"
                            key={id}
                            disabled={saving}
                            onClick={() =>
                              finish(
                                false,
                                id === 'local'
                                  ? { tab: 'compute', provider: 'local-gpu' }
                                  : id === 'api'
                                    ? { tab: 'compute', provider: 'cloud-api' }
                                    : 'compute',
                              )
                            }
                          >
                            <Icon
                              name={id === 'local' ? 'monitor' : id === 'cloud' ? 'cloud' : 'globe'}
                              size={19}
                            />
                            <span>
                              <strong>{t(`onboarding.compute.${id}.title`)}</strong>
                              <span>{t(`onboarding.compute.${id}.description`)}</span>
                            </span>
                            <Icon name="chevronRight" size={16} />
                          </button>
                        ))}
                      </div>
                    </>
                  ) : (
                    <>
                      <h2>{t('onboarding.create.firstTitle')}</h2>
                      <p className="ofs-onboarding-intro">
                        {t('onboarding.create.firstDescription')}
                      </p>
                      <p className="ofs-onboarding-ready-note">
                        {t('onboarding.create.readyNote')}
                      </p>
                    </>
                  )}
                </div>
              ) : null}
            </div>

            {step === 0 ? (
              <div className="ofs-onboarding-preview">
                <OnboardingDemo
                  t={t}
                  feature={feature}
                  reducedMotion={reducedMotion}
                  settled={defaultDemoSettled}
                />
              </div>
            ) : null}

            {step === 1 ? (
              <OnboardingCompute
                t={t}
                compute={compute}
                ui={ui}
                appView={view}
                initialProvider={draftPath || defaultComputeProvider}
                onSelect={setDraftPath}
                onError={setError}
                onBusyChange={setComputeBusy}
                onDone={(provider) => {
                  trackUiEvent('onboarding_choice', {
                    choice: provider ? 'save_compute' : 'defer',
                    ...(provider ? { provider } : {}),
                  })
                  setSelectedPath(provider)
                  setDraftPath(provider)
                  compute.refreshState?.()
                  setError(null)
                  setStep(2)
                }}
              />
            ) : null}

            {step === 2 ? (
              <aside className="ofs-onboarding-connect-aside">
                <section className="ofs-onboarding-capability-section">
                  <div className="ofs-onboarding-capability-heading">
                    <span className="ofs-onboarding-capability-status" aria-hidden="true">
                      <Icon name="check" size={14} />
                    </span>
                    <div>
                      <h2>{t('onboarding.connect.directTitle')}</h2>
                      <p>{t('onboarding.connect.asideNote')}</p>
                    </div>
                  </div>
                  <p className="ofs-onboarding-capability-inline">
                    {DIRECT_CAPABILITIES.map(({ id }, index) => (
                      <React.Fragment key={id}>
                        {index > 0 ? <span aria-hidden="true"> · </span> : null}
                        {t(`onboarding.connect.${id}`)}
                      </React.Fragment>
                    ))}
                  </p>
                </section>

                <section className="ofs-onboarding-assistant-section">
                  <h2>{t('onboarding.connect.asideTitle')}</h2>
                  <ul className="ofs-onboarding-connect-list">
                    {DEMO_FEATURES.map(({ id, icon }) => (
                      <li key={id}>
                        <span className="ofs-onboarding-connect-icon">
                          <Icon name={icon} size={15} />
                        </span>
                        <span className="ofs-onboarding-connect-copy">
                          <strong>{t(`onboarding.feature.${id}.title`)}</strong>
                          <small>{t(`onboarding.feature.${id}.description`)}</small>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              </aside>
            ) : null}

            {step === 3 ? (
              <aside className="ofs-onboarding-finish-card">
                <h2>{t('onboarding.create.workflowTitle')}</h2>
                <ol className="ofs-onboarding-workflow">
                  <li className={assistantSaved ? 'is-ready' : ''}>
                    <span className="ofs-onboarding-workflow-index">
                      {assistantSaved ? <Icon name="check" size={14} /> : '1'}
                    </span>
                    <div>
                      <strong>{t('onboarding.create.workflowStep1')}</strong>
                      <span className="ofs-onboarding-workflow-status">
                        <i
                          className={`ofs-onboarding-dot${assistantSaved ? ' is-ok' : ''}`}
                          aria-hidden="true"
                        />
                        {t(
                          assistantSaved
                            ? 'onboarding.create.connected'
                            : 'onboarding.create.statusOptional',
                        )}
                      </span>
                    </div>
                  </li>
                  <li className={selectedPath ? 'is-ready' : ''}>
                    <span className="ofs-onboarding-workflow-index">
                      {selectedPath ? <Icon name="check" size={14} /> : '2'}
                    </span>
                    <div>
                      <strong>{t('onboarding.create.workflowStep2')}</strong>
                      <span className="ofs-onboarding-workflow-status">
                        <i
                          className={`ofs-onboarding-dot${selectedPath ? ' is-ok' : ''}`}
                          aria-hidden="true"
                        />
                        {selectedPath
                          ? t(`onboarding.path.${selectedPath}.title`)
                          : t('onboarding.create.statusOptional')}
                      </span>
                    </div>
                  </li>
                  <li className="is-ready">
                    <span className="ofs-onboarding-workflow-index">
                      <Icon name="check" size={14} />
                    </span>
                    <div>
                      <strong>{t('onboarding.create.workflowStep3')}</strong>
                      <span className="ofs-onboarding-workflow-status">
                        <i className="ofs-onboarding-dot is-ok" aria-hidden="true" />
                        {t('onboarding.create.statusLocal')} · outputs/
                      </span>
                    </div>
                  </li>
                </ol>
              </aside>
            ) : null}
          </main>
        </div>
      </div>

      <footer className="ofs-onboarding-footer">
        <div>
          <button
            type="button"
            className="ofs-onboarding-text-btn"
            disabled={step === 0 || saving || computeBusy}
            onClick={() => {
              setError(null)
              setStep((value) => value - 1)
            }}
          >
            <Icon name="chevronLeft" size={15} />
            {t('onboarding.back')}
          </button>
          {errorText ? (
            <p className="ofs-onboarding-error" role="alert">
              {errorText}
            </p>
          ) : (
            <span className="ofs-onboarding-footer-hint">{t('onboarding.footerHint')}</span>
          )}
          <div className="ofs-onboarding-footer-actions">
            {step === 1 || step === 2 ? (
              <button
                type="button"
                className="ofs-onboarding-text-btn"
                disabled={saving || computeBusy}
                onClick={() => {
                  setError(null)
                  setStep((value) => value + 1)
                }}
              >
                {t(step === 1 ? 'onboarding.compute.later' : 'onboarding.connect.later')}
              </button>
            ) : null}
            {step !== 1 ? (
              <button
                type="button"
                className="ofs-onboarding-primary"
                disabled={
                  saving ||
                  (step === 2 && (status !== 'ready' || !assistantConfigOpen))
                }
                onClick={() => (step === 0 ? setStep(1) : step === 2 ? saveAssistant() : finish())}
              >
                {saving ? t('onboarding.saving') : t(`onboarding.${STEPS[step]}.action`)}
                <Icon name="chevronRight" size={16} />
              </button>
            ) : null}
          </div>
        </div>
      </footer>
    </div>
  )
}
