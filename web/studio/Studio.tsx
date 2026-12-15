/**
 * 生图工作台（Studio）：顶栏 + 顶部生图流水线 + 单轨创作面板 + 画面预览 + 最近生成 + 画廊。
 *
 * Wave 1.4 升级为 Strict TS，并接入 StudioProvider 与 Zustand Store 切片镜像，
 * 为子组件彻底告别 90+ Props 透传打通管道。
 */

import React from 'react'

import { promptMaxCharsOf } from '../../shared/models-guide.js'
import { guidanceSurfaceOf } from '../logic/guidance.js'
import { ChatPanel } from './ChatPanel.jsx'
import { CommandPalette } from './CommandPalette.jsx'
import { CompletedWorksNotice } from './CompletedWorksNotice.jsx'
import { FeedbackModal } from './FeedbackModal.tsx'
import { Filmstrip } from './Filmstrip.jsx'
import { Gallery } from './Gallery.jsx'
import { HostStateProvider } from './HostStateContext.tsx'
import { JobFlyOverlay } from './JobFlyOverlay.jsx'
import { LogsDrawer } from './LogsDrawer.jsx'
import { Onboarding } from './onboarding/Onboarding.jsx'
import { PanelModeTabs } from './PanelModeTabs.jsx'
import { Rail } from './Rail.jsx'
import { InpaintPanel } from './rail/InpaintPanel.tsx'
import { PromptCompareModal } from './rail/PromptCompareModal.jsx'
import { ReferenceFlyOverlay } from './ReferenceFlyOverlay.jsx'
import { SettingsDrawer } from './SettingsDrawer.jsx'
import { Stage } from './Stage.jsx'
import { StudioProvider } from './StudioContext.tsx'
import { Toast } from './Toast.jsx'
import { TopBar } from './TopBar.jsx'
import { SaladPreflightModal } from './SaladPreflightModal.jsx'
import { VastPreflightModal } from './VastPreflightModal.jsx'
import { canAnimatePresence, usePresence } from './hooks/usePresence.js'
import { useStudioLogs } from './hooks/useStudioLogs.js'
import { useStudioShortcuts } from './hooks/useStudioShortcuts.ts'
import { useCompletionNotice } from './hooks/useStudioUi.js'
import { useStudio } from './useStudio.ts'
import { Workshop } from './workshop/Workshop.jsx'

export interface StudioProps {
  t?: (key: string, vars?: Record<string, unknown>) => string
  onAppearanceChange?: (next: { lang?: string; theme?: string; skin?: string }) => void
  defaultOnboardingOpen?: boolean
  defaultOnboardingStep?: number
  defaultOnboardingFeature?: string
  defaultOnboardingProvider?: string
  defaultDemoSettled?: boolean
  defaultModelOpen?: boolean
  defaultQueueOpen?: boolean
  workshopProps?: Record<string, unknown>
  [key: string]: unknown
}

export function Studio(props: StudioProps) {
  return (
    <HostStateProvider>
      <StudioView {...props} />
    </HostStateProvider>
  )
}

function StudioView(props: StudioProps) {
  const studio = useStudio(props)
  const { t, isEn, ui, compute, form, library, guidance, actions } = studio
  const [onboardingOpen, setOnboardingOpen] = React.useState(Boolean(props.defaultOnboardingOpen))
  const [commandOpen, setCommandOpen] = React.useState(false)
  const [galleryState, setGalleryState] = React.useState<{ workspace: string; value: Record<string, unknown> }>({
    workspace: '',
    value: {},
  })
  const workspaceKey = library.workspaceKey || ''
  const rememberGalleryState = React.useCallback(
    (value: Record<string, unknown>) => {
      setGalleryState({ workspace: workspaceKey, value })
    },
    [workspaceKey],
  )

  const mesh3dMode = ui.panelMode === 'mesh3d'
  const chatMode = !mesh3dMode && ui.panelMode === 'chat'
  const inpaintMode = Boolean(studio.imageTool.editorOpen && studio.imageTool.activeTool?.id === 'inpaint')
  const logs = useStudioLogs(ui.logsOpen)
  const logsPresence = usePresence(ui.logsOpen, 175)
  const settingsPresence = usePresence(ui.settingsOpen, 175)
  useCompletionNotice({ t, ui, job: compute.focusedJob, activeJob: compute.activeJob })

  const prevPanelModeRef = React.useRef(ui.panelMode)
  const panelEnterClass =
    prevPanelModeRef.current === ui.panelMode
      ? ''
      : ui.panelMode === 'chat'
        ? ' is-enter-right'
        : ' is-enter-left'
  React.useEffect(() => {
    prevPanelModeRef.current = ui.panelMode
  }, [ui.panelMode])

  React.useEffect(() => {
    if (!form.refineOriginPrompt && ui.promptCompareOpen) {
      ui.closePromptCompare()
    }
  }, [form.refineOriginPrompt, ui.promptCompareOpen, ui.closePromptCompare])

  const prevViewRef = React.useRef(ui.view)
  const viewDirRef = React.useRef('')
  if (prevViewRef.current !== ui.view) {
    viewDirRef.current = canAnimatePresence()
      ? ui.view === 'gallery'
        ? 'to-gallery'
        : 'to-studio'
      : ''
    prevViewRef.current = ui.view
  }
  const enteringGallery = viewDirRef.current === 'to-gallery'
  const enteringStudio = viewDirRef.current === 'to-studio'

  const startNewCreation =
    form && typeof form.newCreation === 'function'
      ? form.newCreation
      : actions && typeof actions.newDraft === 'function'
        ? actions.newDraft
        : undefined

  useStudioShortcuts({
    enabled: !onboardingOpen,
    modalOpen: Boolean(commandOpen || ui.settingsOpen || ui.logsOpen || ui.promptCompareOpen || ui.feedbackOpen || ui.zoom || actions?.vastPreflight || actions?.saladPreflight),
    onToggleCommandPalette: () => setCommandOpen((prev) => !prev),
    onToggleGallery: () => ui.setView(ui.view === 'gallery' ? 'studio' : 'gallery'),
    onNewDraft: startNewCreation,
    onReroll: typeof actions?.reroll === 'function' ? actions.reroll : undefined,
  })

  const panel = (
    <aside
      className={`ofs-panel ${inpaintMode ? 'ofs-panel--inpaint' : mesh3dMode ? 'ofs-panel--mesh3d' : chatMode ? 'ofs-panel--chat' : 'ofs-panel--form'}`}
      data-view-enter={enteringStudio ? 'true' : undefined}
    >
      {inpaintMode ? null : (
        <PanelModeTabs
          t={t}
          mode={ui.panelMode}
          setMode={ui.setPanelMode}
          creationMode={form.creationMode}
          switchCreationMode={actions.switchCreationMode}
          hasVideo={compute.presets.some((preset: any) => preset && preset.mediaType === 'video')}
          onNewCreation={
            mesh3dMode
              ? typeof actions?.newMesh3dCreation === 'function'
                ? actions.newMesh3dCreation
                : startNewCreation
              : startNewCreation
          }
        />
      )}
      <div key={inpaintMode ? 'inpaint' : ui.panelMode} className={`ofs-panel-body${panelEnterClass}`}>
        {inpaintMode ? (
          <InpaintPanel key={studio.imageTool.target?.path} t={t} imageTool={studio.imageTool} />
        ) : chatMode ? (
          <ChatPanel embedded />
        ) : (
          <Rail embedded />
        )}
      </div>
    </aside>
  )

  const guidanceSurface =
    guidance && guidance.kind ? guidance.surface || guidanceSurfaceOf(guidance.kind) : ''
  const bannerGuidance = guidanceSurface === 'banner' ? guidance : null
  const noticeGuidance = guidanceSurface === 'toast' ? guidance : null

  if (onboardingOpen) {
    return (
      <StudioProvider value={studio}>
        <div className="ofs-root ofs-root--onboarding">
          <Onboarding
            t={t}
            compute={compute}
            ui={ui}
            defaultStep={props.defaultOnboardingStep}
            defaultFeature={props.defaultOnboardingFeature}
            defaultComputeProvider={props.defaultOnboardingProvider}
            defaultDemoSettled={Boolean(props.defaultDemoSettled)}
            onClose={({ settingsTab }: { settingsTab?: string | { tab?: string; provider?: string } } = {}) => {
              setOnboardingOpen(false)
              compute.refreshState()
              if (settingsTab) {
                const target = typeof settingsTab === 'object' ? settingsTab : { tab: settingsTab }
                ui.openSettings(null, target.tab, target.provider ? { provider: target.provider } : null)
              }
            }}
          />
        </div>
      </StudioProvider>
    )
  }

  return (
    <StudioProvider value={studio}>
      <div className="ofs-root">
        <div className="ofs-app">
          <TopBar
            defaultModelOpen={props.defaultModelOpen}
            defaultQueueOpen={props.defaultQueueOpen}
          />

          <div className="ofs-status-area">
            <Toast
              t={t}
              toast={ui.toast}
              guidance={noticeGuidance}
              bannerGuidance={bannerGuidance}
              compute={compute}
              actions={actions}
              ui={ui}
            />
            <CompletedWorksNotice
              t={t}
              view={ui.view}
              compute={{ ...compute, setQueueOpen: ui.setQueueOpen }}
              actions={actions}
              library={library}
            />
          </div>

          <div
            className={`ofs-body${ui.view === 'gallery' ? ' is-gallery' : ''}${ui.view === 'workshop' ? ' is-workshop' : ''}`}
          >
            {ui.view === 'studio' ? panel : null}

            <main className="ofs-main">
              {/* 视图名是这一屏唯一的 h1；视觉上由顶栏导航承担，这里只给读屏。 */}
              <h1 className="ofs-sr-only">
                {ui.view === 'gallery'
                  ? t('studio.tab.gallery')
                  : ui.view === 'workshop'
                    ? t('studio.tab.workshop')
                    : t('studio.tab.studio')}
              </h1>
              {ui.view === 'gallery' ? (
                <Gallery
                  key={workspaceKey}
                  t={t}
                  viewState={galleryState.workspace === workspaceKey ? galleryState.value : undefined}
                  onViewStateChange={rememberGalleryState}
                  viewEnter={enteringGallery}
                  gallery={library.gallery}
                  presets={compute.presets}
                  favorites={library.favorites}
                  collections={library.collections}
                  collectionsBusy={library.collectionsBusy}
                  onCreateCollection={library.createCollection}
                  onRenameCollection={library.renameCollection}
                  onDeleteCollection={library.deleteCollection}
                  onAddToCollection={library.addToCollection}
                  onRemoveFromCollection={library.removeFromCollection}
                  hasMore={library.hasMore}
                  loading={Boolean(library.historyLoading)}
                  loadingMore={library.loadingMore}
                  onLoadMore={library.loadMore}
                  onRefresh={library.loadHistory}
                  onDelete={library.deleteImages}
                  onExport={library.exportPaths}
                  onExportZip={library.exportCollectionZip}
                  onRedraw={(entry: unknown) => actions.openImageTool('inpaint', entry, { recall: true })}
                  onToggleFavorite={library.toggleFavorite}
                  onOpenStudio={(entry: unknown) => {
                    actions.previewWork(entry)
                    ui.setView('studio')
                    ui.setZoom(false)
                  }}
                />
              ) : ui.view === 'workshop' ? (
                <Workshop
                  t={t}
                  isEn={isEn}
                  ui={ui}
                  compute={compute}
                  library={library}
                  actions={actions}
                  initialEntry={actions.workshopEntry}
                  initialTool={actions.workshopInitialTool}
                  launchRequest={actions.workshopLaunchOptions}
                  {...(actions.workshopLaunchOptions || {})}
                  viewEnter={enteringStudio}
                  {...(props.workshopProps || {})}
                />
              ) : (
                <Stage viewEnter={enteringStudio} />
              )}
            </main>
          </div>

          {ui.view === 'studio' ? <Filmstrip viewEnter={enteringStudio} /> : null}
        </div>

        {logsPresence.mounted ? (
          <LogsDrawer
            t={t}
            ui={ui}
            compute={compute}
            logs={logs}
            exiting={logsPresence.exiting}
            onClose={ui.closeLogs}
          />
        ) : null}

        {settingsPresence.mounted ? (
          <SettingsDrawer
            t={t}
            ui={ui}
            compute={compute}
            defaultTab={ui.settingsTab}
            colabAuth={compute.colabAuth}
            colabLogin={compute.colabLogin}
            copyText={ui.copyText}
            exiting={settingsPresence.exiting}
            onClose={ui.closeSettings}
            onOpenWorkshop={(tool: string, task?: string) => {
              if (tool === 'upscale') {
                ui.setView('studio')
                ui.showToast(t('settings.localModels.upscaleNext'))
              } else {
                actions.openWorkshop(
                  null,
                  tool,
                  task === 'cutout'
                    ? { initialCutoutTier: 'speed' }
                    : task === 'depth'
                      ? { initialDepthExecution: 'edge' }
                      : {},
                )
              }
            }}
            onSaved={compute.refreshState}
            onAppearanceChange={props.onAppearanceChange}
            onOpenOnboarding={() => {
              ui.closeSettings()
              setOnboardingOpen(true)
            }}
          />
        ) : null}

        {ui.promptCompareOpen && form.refineOriginPrompt ? (
          <PromptCompareModal
            t={t}
            open
            onClose={ui.closePromptCompare}
            originPrompt={form.refineOriginPrompt}
            prompt={form.form.prompt}
            maxLength={promptMaxCharsOf(form.form.presetId)}
            patchForm={form.patchForm}
            onRestoreOrigin={form.restoreRefineOrigin}
          />
        ) : null}

        <VastPreflightModal
          t={t}
          open={Boolean(actions?.vastPreflight)}
          request={actions?.vastPreflight ?? null}
          vastConfig={compute?.vast || null}
          onConfirm={actions.confirmVastPreflight}
          onCancel={actions.cancelVastPreflight}
        />

        <SaladPreflightModal
          t={t}
          open={Boolean(actions?.saladPreflight)}
          request={actions?.saladPreflight ?? null}
          saladConfig={compute?.salad || null}
          onConfirm={actions.confirmSaladPreflight}
          onCancel={actions.cancelSaladPreflight}
        />

        <FeedbackModal
          t={t}
          lang={isEn ? 'en' : 'zh'}
          open={Boolean(ui.feedbackOpen)}
          context={ui.feedbackContext ?? null}
          onClose={ui.closeFeedback}
          onSubmitted={() => ui.showToast(t('studio.feedback.success'), 'success')}
          onCopyMessage={(text) => ui.copyText(text, 'studio.toast.copied')}
        />

        <ReferenceFlyOverlay
          fly={actions && actions.referenceFly ? actions.referenceFly : null}
          onDone={
            actions && typeof actions.clearReferenceFly === 'function'
              ? actions.clearReferenceFly
              : undefined
          }
        />

        <JobFlyOverlay
          fly={actions && actions.queueFly ? actions.queueFly : null}
          onDone={
            actions && typeof actions.clearQueueFly === 'function'
              ? actions.clearQueueFly
              : undefined
          }
        />

        <CommandPalette
          open={commandOpen}
          onClose={() => setCommandOpen(false)}
          t={t}
          ui={ui}
          form={form}
          compute={compute}
          library={library}
          actions={actions}
          onNewDraft={startNewCreation}
        />
      </div>
    </StudioProvider>
  )
}
