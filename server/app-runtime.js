/**
 * Runtime dependency construction for createApp().
 *
 * This module owns every long-lived object (settings, sessions, queue,
 * providers, logs) and returns the same graph previously built inline.
 */

import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { APP_VERSION, PROTOCOL_VERSION, SETTINGS, TIMEOUTS } from '../shared/contract.js'
import {
  allCloudPresetsFor,
  cloudPresetIdOf,
  imageApiVendorOf,
} from '../shared/image-providers.js'
import { accessToken as colabAccessToken, ccuInfo as colabCcuInfo, isColabAuthError } from './colab/client.js'
import { createColabLogin } from './colab/oauth.js'
import { JobQueue } from './jobs.js'
import { hasLocalKaggleCredentials } from './kaggle/client.js'
import { createKaggleLogin } from './kaggle/oauth.js'
import { createKaggleTransport } from './kaggle/transport.js'
import { createHardwareProbe } from './hardware-probe.js'
import { createLogger, installFileLog } from './log.js'
import { createLocalModelManager } from './local-models.js'
import { publicLocalGpuView, readLocalGpuConfig, registerLocalCustomModelsResolver } from './local-gpu/config.js'
import { createLocalGpuSetup } from './local-gpu/setup.js'
import { createCustomModelStore } from './local-gpu/custom-models.js'
import { prepareAsset } from './local-gpu/assets.js'
import {
  LOCAL_GPU_MODEL_ASSETS,
  LOCAL_GPU_VARIANT_ASSETS,
  localGpuAssetOf,
  localGpuControlNetOf,
  localGpuModelStateOf,
} from '../shared/local-gpu-assets.js'
import { localControlNetPathOf } from './local-gpu/controlnet.js'
import { customModelSharedRefs, isCustomModelPresetId } from '../shared/custom-models.js'
import { registerCustomPresetResolver } from '../shared/models.js'
import { DEFAULT_PRESET, presetById, publicPresets } from './presets.js'
import { toInt } from './route-kit.js'
import { createImageModelCatalog } from './image-model-catalog.js'
import { createLocalLoraStore } from './local-gpu/loras.js'
import { createRuntimeEnvironment } from './runtime-environment.js'
import { createLocalWorkshop } from './local-cuda-runner.js'
import { createEventBus } from './events-bus.js'
import { createEventsWatcher } from './events-watcher.js'
import { createWorkspaceSwitcher } from './workspace-switch.js'
import { SessionManager } from './session.js'
import { createCloudInventory } from './cloud-inventory.js'
import { createSettingsStore } from './settings.js'
import { createTelemetry } from './telemetry.js'
import { createTraceLedger } from './traces.js'
import { createUpdateChecker } from './update-check.js'
import { createComputeLaneRouter } from './compute/lanes.ts'
import { WorkspaceDbManager } from './db/manager.ts'
import { createMcpBridge, createMcpTracker } from './mcp-bridge.js'

export function createRuntimeDeps({ ctx, config = {}, extra = {}, log = createLogger({ scope: 'app' }) } = {}) {
  const workspaceManager = extra.workspaceManager ?? null
  const appConfig = extra.appConfig ?? null
  const llm = extra.llm ?? null
  const toolRegistry = extra.tools ?? null
  const appVersion = typeof extra.version === 'string' && extra.version ? extra.version : APP_VERSION
  const localModels = extra.localModels ?? createLocalModelManager({ ctx, appConfig, log })
  let settings = null
  const loras = createLocalLoraStore({
    root: appConfig?.root,
    modelsDir: () => localModels.effectiveDir(),
    onDownloadChange: (snap) => eventBus.emit('local-lora.download', snap),
  })
  const customModels = createCustomModelStore({
    root: appConfig?.root,
    modelsDir: () => localModels.effectiveDir(),
    getHfToken: () => settings?.current?.()?.hfToken ?? config.hfToken,
    getCivitaiApiKey: () => settings?.current?.()?.civitaiApiKey ?? config.civitaiApiKey,
  })
  registerCustomPresetResolver((id) => customModels.presetById(id))
  registerLocalCustomModelsResolver((presetId) => {
    const card = customModels.get(presetId)
    if (!card) return null
    return {
      card,
      modelPath: customModels.resolvedModelPathOf(card),
      modelsDir: localModels.effectiveDir(),
    }
  })
  const localGpuSetup = createLocalGpuSetup({
    appConfig,
    localModels,
    log,
    getHfToken: () => settings?.current?.()?.hfToken ?? config.hfToken,
    getModelSource: () => settings?.current?.()?.modelSource ?? config.modelSource,
    onTelemetry: (event, props) => trackTelemetry(event, props),
  })
  const hardwareProbe = extra.hardwareProbe ?? createHardwareProbe()
  const localWorkshop = extra.localWorkshop
    ?? extra.localPbr
    ?? createLocalWorkshop({
      ctx,
      appConfig,
      localModels,
      hardwareProbe,
      getModelSource: () => settings?.current?.()?.modelSource ?? config.modelSource,
      getHfToken: () => settings?.current?.()?.hfToken ?? config.hfToken,
    })
  void localWorkshop.readInfo?.().catch(() => {})

  // 本地滚动日志：尽早安装，保证后续模块（含模块级 createLogger）的日志都能落盘。
  let fileLog = installFileLog(ctx)
  const defaultPreset = presetById(config.defaultPreset ?? DEFAULT_PRESET).id
  const devEndpoint = config.devEndpoint ?? process.env.AIGC_STUDIO_ENDPOINT ?? process.env.OUR_IMAGEN_ENDPOINT ?? null
  const devToken = config.devToken ?? process.env.AIGC_STUDIO_DEV_TOKEN ?? process.env.OUR_IMAGEN_TOKEN ?? 'dev-token'

  // probe：当前探测状态；lastGood：最近一次成功结果（配额不可用时客户端回退展示）。
  // colabUsage / colabProbe：无需唤醒 GPU 即可拉取的 Colab CCU 余额与授权探测缓存。
  const cache = {
    probe: null,
    probeAt: 0,
    probing: null,
    lastGood: null,
    lastGoodAt: null,
    colabUsage: null,
    colabUsageAt: 0,
    colabProbe: null,
    colabProbing: null,
    localKaggleCreds: false,
  }
  void hasLocalKaggleCredentials(ctx)
    .then((ok) => {
      cache.localKaggleCreds = Boolean(ok)
    })
    .catch(() => {})

  // 运行设置：磁盘覆盖项（工作台设置抽屉保存）与静态 config 合并后的生效值。
  // 构造时立即异步加载 `<workspace>/.aigc-studio/settings.json`；读取失败静默降级为仅静态 config。
  settings = createSettingsStore({ ctx, config })
  void settings.whenReady()

  // Kaggle 访问方式（v0.9 M2 试验特性）：cli = 本机 CLI（默认）；direct = Node 直连 Kaggle API。
  // 传输层每次调用都读最新设置，因此在工作台里切换后，下一次探测 / 唤醒 / 状态轮询即生效。
  const kaggleTransport = createKaggleTransport({ ctx, getSettings: () => settings.current(), log })

  const getUiLocale = () => appConfig?.publicSettingsView?.().ui?.lang ?? null

  // 内置 OAuth 登录（直连模式用）：单实例，成功凭据写入 ~/.kaggle/credentials.json（与 CLI 同格式）。
  // 与传输方式解耦：CLI 模式下也能调用（两者写同一份凭据文件）。
  const kaggleLogin = createKaggleLogin({ ctx, log, getLocale: getUiLocale })

  // 内置 Colab Google OAuth 登录：单实例，成功凭据写入 ~/.aigc-studio/colab-credentials.json（0600）。
  // 启动时异步读一次本地授权摘要（不联网、不暴露令牌）供顶栏与设置抽屉展示。
  const colabLogin = createColabLogin({ ctx, log, getLocale: getUiLocale })
  void colabLogin.refreshAuth()

  // 客户端版本检查（M2.8 阶段 B）：只读检查器。
  //  - 默认源 GitHub Releases；可在应用设置里切到自定义 https 镜像（读取 latest.yml）；
  //  - NSIS 安装态由主进程 electron-updater 独占更新（环境变量 AIGC_STUDIO_UPDATE_OWNER=electron），
  //    此时服务端不发起任何请求，/api/state.update 只回占位，避免双源互相覆盖；
  //  - 开发模式（devEndpoint）与 updateCheck=false 不自动检查，但手动「立即检查」仍可用。
  const updateOwner = (config.updateOwner === 'electron' || process.env.AIGC_STUDIO_UPDATE_OWNER === 'electron')
    ? 'electron'
    : 'local'
  const initialUpdate = appConfig?.getUpdate?.() ?? {
    updateCheck: config.updateCheck !== false,
    updateSource: config.updateSource,
    updateMirrorUrl: config.updateMirrorUrl,
  }
  const updateChecker = createUpdateChecker({
    ctx,
    currentVersion: appVersion,
    cacheFile: appConfig?.root ? join(appConfig.root, 'update-check.json') : undefined,
    enabled: updateOwner !== 'electron' && initialUpdate.updateCheck !== false && !devEndpoint,
    source: initialUpdate.updateSource,
    mirrorUrl: initialUpdate.updateMirrorUrl,
    allowInsecure: config.updateAllowInsecure === true,
    onTelemetry: (event, props) => trackTelemetry(event, props),
    getOptions: appConfig?.getUpdate
      ? () => {
          const current = appConfig.getUpdate()
          return {
            enabled: updateOwner !== 'electron' && current.updateCheck === true && !devEndpoint,
            source: current.updateSource,
            mirrorUrl: current.updateMirrorUrl,
            allowInsecure: config.updateAllowInsecure === true,
          }
        }
      : null,
  })
  updateChecker.start()

  const telemetry = extra.telemetry ?? createTelemetry({
    ctx,
    appConfig,
    version: appVersion,
    updateOwner,
    getLang: getUiLocale,
    enabled: config.telemetryEnabled !== false && !devEndpoint,
    log,
  })
  const trackTelemetry = (event, props) => telemetry.track(event, props)
  // 本地性能账本（跨工作区）：与匿名遥测同源事件，但无条件落盘；
  // 关闭遥测只停止上报，本地看板数据不受影响。
  // 落盘根目录必须脱离工作区：用 appConfig 的系统数据目录（生产 standalone 恒有值）。
  // appConfig 缺失（测试替身 / 嵌入且未注入 app-config）时根为空串，账本自动禁用——
  // 绝不能让测试写进开发者的 %APPDATA% 或仓库源码树。
  const traces = extra.traces ?? createTraceLedger({
    root: appConfig?.root ?? '',
    log,
  })
  /** 会话 / 任务埋点统一入口：先写本地账本，再按需上报精简遥测。 */
  const onTrace = (event) => {
    if (!event || typeof event !== 'object') return
    if (event.type === 'session') {
      void traces.recordSession(event)
      if (event.status === 'failed') {
        trackTelemetry('session_fail', {
          provider: event.provider ?? '',
          provisionMs: event.provisionMs,
          errorCode: event.errorCode || 'unknown',
          ...(event.detailCode ? { detailCode: event.detailCode } : {}),
          ...(Number.isInteger(event.httpStatus) ? { httpStatus: event.httpStatus } : {}),
          ...(event.kernelStatus ? { kernelStatus: event.kernelStatus } : {}),
          ...(Number.isFinite(event.attempts) ? { attempts: event.attempts } : {}),
          ...(event.lastStage ? { lastStage: event.lastStage } : {}),
          ...(Number.isFinite(event.heartbeatAgeMs) ? { heartbeatAgeMs: event.heartbeatAgeMs } : {}),
        }, event.attemptId ? { attemptId: event.attemptId } : undefined)
      } else {
        trackTelemetry('session_ready', {
          provider: event.provider ?? '',
          device: event.device ?? '',
          vramTotalMb: event.vramTotalMb ?? 0,
          provisionMs: event.provisionMs,
          coldStart: event.coldStart === true,
          ...(Number.isFinite(event.attempts) ? { attempts: event.attempts } : {}),
        }, event.attemptId ? { attemptId: event.attemptId } : undefined)
      }
      return
    }
    void traces.recordRun(event)
  }
  const runtimeEnvironment = extra.runtimeEnvironment ?? createRuntimeEnvironment({
    root: appConfig?.root ?? '', modelsDir: () => localModels.effectiveDir(), getSession: () => remoteSession,
  })

  const remoteSession = new SessionManager({
    ctx,
    defaultPreset,
    options: {
      devEndpoint,
      devToken,
      accelerator: config.accelerator ?? 'NvidiaTeslaT4',
      provider: config.provider,
      colabGpu: config.colabGpu,
      colabHighRam: config.colabHighRam,
      idleTimeoutSec: toInt(config.idleTimeoutSec, TIMEOUTS.idleShutdownSec, 300, 10800),
      provisionTimeoutMs: toInt(config.provisionTimeoutMinutes, TIMEOUTS.provisionMs / 60000, 5, 240) * 60 * 1000,
      // 排队分级提示阈值：超过慢档只做状态提示，超过卡住档才建议换新实例重排。
      queueSlowMs: toInt(config.queueSlowMinutes, TIMEOUTS.queueSlowMs / 60000, 1, 60) * 60 * 1000,
      queueStalledMs: toInt(config.queueStalledMinutes, TIMEOUTS.queueStalledMs / 60000, 2, 120) * 60 * 1000,
      // 冷启动可靠性（P1.2）：可选 HuggingFace Token、模型下载源、依赖约束、备用隧道命令。
      hfToken: typeof config.hfToken === 'string' && config.hfToken.trim() ? config.hfToken.trim() : null,
      modelSource: config.modelSource,
      pipConstraints: Array.isArray(config.pipConstraints) ? config.pipConstraints.filter((item) => typeof item === 'string') : [],
      fallbackTunnelCommand: Array.isArray(config.fallbackTunnelCommand)
        ? config.fallbackTunnelCommand.filter((item) => typeof item === 'string')
        : [],
      // 备用通道的输出格式千差万别（frpc / bore / 自建脚本），允许用户给提取正则。
      fallbackTunnelUrlRegex:
        typeof config.fallbackTunnelUrlRegex === 'string' && config.fallbackTunnelUrlRegex.trim()
          ? config.fallbackTunnelUrlRegex.trim()
          : null,
      // 权重预挂载（P2.1）：kernel 的 dataset_sources 与本地权重目录映射。
      datasetSources: Array.isArray(config.datasetSources) ? config.datasetSources.filter((item) => typeof item === 'string') : [],
      localModels:
        config.localModels && typeof config.localModels === 'object' && !Array.isArray(config.localModels)
          ? config.localModels
          : null,
      // 备用隧道（P2.2）：用户自建通道的域名后缀，用于 Host 侧校验会合地址可信。
      trustedTunnelDomains: Array.isArray(config.trustedTunnelDomains)
        ? config.trustedTunnelDomains.filter((item) => typeof item === 'string')
        : [],
      // 私有 Worker 连接参数（M3.1）：endpoint 来自 app-config，Token 来自加密凭据。
      // 用 getter 读取，设置抽屉保存后下一次「连接」立即生效；Token 不进入任何快照。
      getWorkerConfig: () => appConfig?.getWorkerConfig?.() ?? null,
      // 商业生图 API 配置（M3.5）：同样用 getter，保存后下一个任务立即生效。
      getImageApiConfig: () => appConfig?.getImageApiConfig?.() ?? null,
      // SaladCloud（M3.6）：API Key / org / project / 档位，保存后下次连接生效。
      getSaladConfig: () => appConfig?.getSaladConfig?.() ?? null,
      // Vast.ai（M3.7）：API Key + 选机偏好 / 预算 / 使用方式，保存后下次连接生效。
      getVastConfig: () => appConfig?.getVastConfig?.() ?? null,
      getHfToken: () => settings.current().hfToken,
      getCivitaiApiKey: () => settings.current().civitaiApiKey,
      loraStore: loras,
      // 本机 GPU（M3.4）：local-gpu.json + AIGC_STUDIO_LOCAL_GPU_* 环境变量；
      // 配置在会话启动 / 断开后重新读取，改文件后重新点「连接」即可生效。
      getLocalGpuConfig: () => readLocalGpuConfig({ root: appConfig?.root ?? '', env: process.env }),
      getBusyJob: () => queue.runningByLane.get('remote-gpu').values().next().value ?? null,
      inspectRuntimeEnvironment: (provider, model) => runtimeEnvironment.inspect(provider, model),
      getRuntimeEnvironment: (provider, modelId) => runtimeEnvironment.snapshot(provider, modelId),
      allowInsecureEndpoint: config.imageApiAllowInsecure === true || process.env.AIGC_STUDIO_IMAGE_API_DEV === '1',
      onTrace,
      onCloudStateChanged: (_reason, providerId) => {
        if (providerId === 'salad' || providerId === 'vast') {
          void cloudInventory.sync({ force: true, providers: [providerId] }).catch(() => {})
        }
      },
    },
    // 每次启动会话前读取最新合并设置（工作台修改后无需重启服务即可在下次唤醒生效）。
    // Kaggle 相关调用统一经传输层分发：cli / direct 同形状，SessionManager 状态机不感知差异。
    deps: {
      getSettings: () => settings.current(),
      kaggleUsername: (context) => kaggleTransport.kaggleUsername(context),
      pushKernel: (context, folder, options) => kaggleTransport.pushKernel(context, folder, options),
      kernelStatus: (context, kernelId) => kaggleTransport.kernelStatus(context, kernelId),
      kernelLogs: (context, kernelId) => kaggleTransport.kernelLogs(context, kernelId),
      // 放弃排队 / 换新实例重排时清理旧 Kernel：直连与 CLI 两种传输都有 deleteKernel。
      deleteKernel: (context, kernelId) => kaggleTransport.deleteKernel(context, kernelId),
    },
  })

  const imageModelCatalog = createImageModelCatalog({ getConfig: () => appConfig?.getImageApiConfig?.() })
  const localSessionContext = Object.create(ctx)
  localSessionContext.queueSessionNamespace = 'local-gpu'
  const localSession = new SessionManager({
    ctx: localSessionContext, defaultPreset,
    options: { ...remoteSession.options, provider: 'local-gpu', devEndpoint: null, devToken: null,
      getBusyJob: () => queue.runningByLane.get('local-gpu').values().next().value ?? null },
    deps: { ...remoteSession.deps, getSettings: () => ({ ...settings.current(), provider: 'local-gpu' }) },
  })
  // User controls follow the selected source. Execution uses a fixed manager per GPU lane.
  const selectedSession = () => settings.current().provider === 'local-gpu' ? localSession : remoteSession
  const session = createComputeLaneRouter({
    getRemote: () => remoteSession,
    getLocal: () => localSession,
    selectedSession,
  })
  const findSharedAssetByRef = (ref) => {
    const hashSuffix = String(ref || '').split('-').pop()?.toLowerCase() || ''
    if (!hashSuffix) return null
    for (const table of [LOCAL_GPU_MODEL_ASSETS, LOCAL_GPU_VARIANT_ASSETS]) {
      for (const asset of Object.values(table)) {
        for (const file of asset?.files ?? []) {
          if (String(file.sha256 || '').toLowerCase().startsWith(hashSuffix)) return file
        }
      }
    }
    return null
  }
  const jobNeedsControlNet = (job, presetId, variantId) => {
    if (!job || !job.control || typeof job.control !== 'object') return false
    const cnAsset = localGpuControlNetOf(presetId, variantId)
    return Boolean(cnAsset)
  }
  const isControlNetReadySync = (presetId, variantId) => {
    const cnAsset = localGpuControlNetOf(presetId, variantId)
    if (!cnAsset) return true
    const dir = localModels.effectiveDir()
    const path = localControlNetPathOf(dir, cnAsset)
    if (!path || !existsSync(path)) return false
    try {
      return statSync(path).size === cnAsset.bytes
    } catch {
      return false
    }
  }
  const hasReadySdxlModel = () => {
    const view = publicLocalGpuView(readLocalGpuConfig({ root: appConfig?.root ?? '', env: process.env }))
    if (!view.engineReady) return false
    const configured = Array.isArray(view.configuredPresets) ? view.configuredPresets : []
    return configured.some((id) => {
      const asset = localGpuAssetOf(id)
      return asset?.loader === 'sdxl' && Boolean(localGpuModelStateOf(id, view, 'full').downloaded)
    })
  }
  const isLocalGpuModelReady = (presetId, variantId, job = null) => {
    const view = publicLocalGpuView(readLocalGpuConfig({ root: appConfig?.root ?? '', env: process.env }))
    if (!view.engineReady) return false
    let baseReady = false
    if (isCustomModelPresetId(presetId)) {
      const card = customModels.get(presetId)
      if (!card || !customModels.modelReadyStateOf(card).ready) return false
      const dir = localModels.effectiveDir()
      baseReady = customModelSharedRefs(card).every((dep) => {
        const asset = findSharedAssetByRef(dep.ref)
        return !asset || (dir && existsSync(join(dir, asset.file)))
      })
    } else {
      baseReady = Boolean(localGpuModelStateOf(presetId, view, variantId || 'full').downloaded)
    }
    if (!baseReady) return false
    if (jobNeedsControlNet(job, presetId, variantId)) {
      return isControlNetReadySync(presetId, variantId)
    }
    return true
  }
  const queue = new JobQueue({
    ctx,
    session: remoteSession,
    defaultPreset,
    options: {
      sessionWaitMs: toInt(config.sessionWaitMinutes, TIMEOUTS.sessionWaitMs / 60000, 5, 240) * 60 * 1000,
      generateTimeoutMs: toInt(config.generateTimeoutSeconds, TIMEOUTS.remoteJobMs / 1000, 30, 1800) * 1000,
      // 模型算力来源能力位（如 9B 仅 Colab）的 Host 侧兜底：每次入队按当前设置判断，切换 provider 即时生效。
      getProvider: () => settings.current().provider,
      getHfToken: () => settings.current().hfToken,
      getCivitaiApiKey: () => settings.current().civitaiApiKey,
      persistence: true,
      onStoreError: error => log.warn('队列快照读写失败', error?.message ?? error),
      getSessionForLane: lane => lane === 'local-gpu' ? localSession : remoteSession,
      getWorkshopCloudProvider: () => settings.current().workshopCloudProvider,
      getWorkshopConfiguredProviders: () => statePayload().workshopConfiguredProviders,
      localWorkshop,
      getHardwareSnapshot: () => {
        const hw = hardwareProbe.getCached?.()
        if (!hw) return null
        return {
          ...hw,
          localWorkshop: localWorkshop.getCachedInfo?.() ?? hw.localWorkshop ?? null,
        }
      },
      loraStore: loras,
      getLocalGpuPresets: () => publicLocalGpuView(readLocalGpuConfig({ root: appConfig?.root ?? '', env: process.env })).configuredPresets,
      isLocalGpuModelReady,
      prepareLocalGpuModel: async (presetId, variantId, options) => {
        if (isCustomModelPresetId(presetId)) {
          const card = customModels.get(presetId)
          if (!card) throw Object.assign(new Error('未找到对应的自定义模型'), { code: 'not_found' })
          const view = publicLocalGpuView(readLocalGpuConfig({ root: appConfig?.root ?? '', env: process.env }))
          if (!view.engineReady) {
            await localGpuSetup.start('')
          }
          const dir = localModels.effectiveDir()
          const hfToken = settings?.current?.()?.hfToken ?? config.hfToken ?? ''
          const modelSource = settings?.current?.()?.modelSource ?? config.modelSource ?? 'huggingface'
          for (const dep of customModelSharedRefs(card)) {
            const asset = findSharedAssetByRef(dep.ref)
            if (asset && dir) {
              await prepareAsset(asset, join(dir, asset.file), {
                signal: options?.signal,
                hfToken,
                modelSource,
                onProgress: (downloaded, total) => options?.onProgress?.({
                  phase: 'downloading',
                  downloadedBytes: downloaded,
                  totalBytes: total || asset.bytes || downloaded,
                }),
              })
            }
          }
          if (!customModels.modelReadyStateOf(card).ready) {
            if (card.storageMode === 'reference') {
              throw Object.assign(new Error(`原地引用的模型文件不存在：${card.localPath}`), { code: 'model_file_missing' })
            }
            await customModels.downloadModel(card.id, options)
          }
          return
        }
        if (!isLocalGpuModelReady(presetId, variantId)) {
          await localGpuSetup.ensure(presetId, variantId, options)
        }
        if (jobNeedsControlNet(options?.job, presetId, variantId) && !isControlNetReadySync(presetId, variantId)) {
          await localGpuSetup.prepareControlNet(presetId, variantId, {
            signal: options?.signal,
            onProgress: (progress) => options?.onProgress?.({
              phase: progress.phase === 'ready' ? 'ready' : 'downloading',
              downloadedBytes: progress.downloadedBytes || 0,
              totalBytes: progress.totalBytes || 0,
              speedBps: progress.speedBps ?? null,
              etaSec: progress.etaSec ?? null,
              file: 'SDXL ControlNet Union ProMax',
            }),
            priority: 'user',
          })
        }
      },
      // 商业生图 API 的连接配置（含 Key，仅进程内使用）。
      getImageApiConfig: () => appConfig?.getImageApiConfig?.() ?? null,
      imageModelCatalog,
      onJobTelemetry: trackTelemetry,
      onTrace,
      inspectRuntimeEnvironment: (provider, model) => runtimeEnvironment.inspect(provider, model),
      getRuntimeEnvironment: (provider, modelId) => runtimeEnvironment.snapshot(provider, modelId),
    },
  })

  /** 当前工作区视图（桌面端 TopBar 依赖；没有 workspaceManager 时为 null）。 */
  const workspaceView = () => {
    if (!workspaceManager) return null
    const snapshot = workspaceManager.snapshot?.() ?? { current: null, recent: [] }
    let busy = false
    try {
      const stats = queue.queueStats()
      busy = Boolean(session.isActive) || Boolean(stats.running) || (Number(stats.pending) || 0) > 0
    } catch {}
    return {
      current: snapshot.current ?? null,
      recent: Array.isArray(snapshot.recent) ? snapshot.recent : [],
      switchable: !busy,
    }
  }

  const eventBus = createEventBus()
  const cloudInventory = createCloudInventory({
    appConfig,
    ctx,
    log,
    eventBus,
    saladApi: extra.saladApi ?? null,
    vastApi: extra.vastApi ?? null,
  })
  const eventsWatcher = createEventsWatcher({ eventBus, session, queue })
  const mcpTracker = createMcpTracker({ eventBus, queue })
  const mcpBridge = extra.mcpBridge ?? createMcpBridge({
    dataDir: extra.dataDir || appConfig?.root || '',
    appRoot: extra.appRoot || '',
    tracker: mcpTracker,
  })
  const workspaceDbManager = new WorkspaceDbManager({ dataDir: appConfig?.root, logger: log })
  const initialWorkspaceDir = workspaceManager?.current?.() || workspaceManager?.snapshot?.()?.current || ''
  if (initialWorkspaceDir) {
    try {
      workspaceDbManager.open(initialWorkspaceDir)
    } catch (error) {
      log.warn(`workspace_db_open_failed dir=${initialWorkspaceDir} detail=${String(error?.message ?? error)}`)
    }
  }

  // 两条切换入口（/api/workspace 与 /api/app-settings 的 workspace 字段）共用同一条事务链：
  // 忙碌判定、队列重绑、设置重读、日志重绑与 runtime.json 更新必须原子完成。
  const workspaceSwitcher = workspaceManager
    ? createWorkspaceSwitcher({
        workspaceManager,
        session,
        queue,
        settings,
        log,
        rebindFileLog: () => {
          fileLog = installFileLog(ctx)
        },
        publishWorkspace: async (nextWorkspace) => {
          if (nextWorkspace) {
            try {
              workspaceDbManager.switchWorkspace(nextWorkspace)
            } catch (error) {
              log.warn(`workspace_db_switch_failed dir=${nextWorkspace} detail=${String(error?.message ?? error)}`)
            }
          }
          if (typeof extra.onWorkspaceChanged === 'function') {
            await extra.onWorkspaceChanged(nextWorkspace)
          }
          eventBus.emit('workspace.switched', { workspace: nextWorkspace })
        },
      })
    : null

  /**
   * 已配置后端摘要（M2.7，只给创作 Agent 的 Layer 2 用）。
   *
   * 判定只用宿主「确知的证据」，不猜用户可能有的凭据：
   *  - 当前生效来源：一定放进目录（用户正在用它），备注标注探测 / 会话证据；
   *  - 其它来源：Kaggle 除探测/会话外，还本地检查凭据文件/环境变量（纯本地读盘、无网络请求），
   *    避免在 Colab 下从未探测 Kaggle 时误报「未配置」；Colab 看 OAuth 授权摘要。
   * 只回 id / 布尔 / 一句状态说明，不含任何凭据原文。
   */
  const backendSummaries = async () => {
    const currentProvider = settings.current().provider
    const snapshot = (() => {
      try {
        return session.snapshot() || {}
      } catch {
        return {}
      }
    })()
    const probeAuthOk = Boolean(cache.probe && cache.probe.auth && cache.probe.auth.ok === true)
    const hadGoodProbe = Boolean(cache.lastGood)
    const sessionProvesKaggle = snapshot.provider === 'kaggle' && ['provisioning', 'connecting', 'warming', 'ready', 'stopping'].includes(snapshot.state)
    const localKaggleCreds = probeAuthOk || hadGoodProbe || sessionProvesKaggle
      ? true
      : await hasLocalKaggleCredentials(ctx)
    cache.localKaggleCreds = Boolean(localKaggleCreds)
    const colabAuthorized = colabLogin.authSummary()?.authorized === true
    const kaggleNote = probeAuthOk || hadGoodProbe
      ? '账号可用'
      : sessionProvesKaggle
        ? '会话运行中'
        : localKaggleCreds
          ? '已发现本地凭据（尚未探测）'
          : '尚未探测'
    // 只列「当前可选」的来源：私有 Worker / 本机 GPU 在开放选择前不进入 Agent 目录，
    // 避免模型看到一堆「未配置凭据」的选项而乱推荐。新增来源时在这里补一条证据判断。
    return SETTINGS.providers.map((id) => {
      if (id === 'kaggle') {
        return { id, configured: localKaggleCreds || probeAuthOk || sessionProvesKaggle, note: kaggleNote }
      }
      if (id === 'colab') {
        return {
          id,
          configured: colabAuthorized,
          note: colabAuthorized ? 'Google 账号已授权' : '未完成 Google 授权',
        }
      }
      if (id === 'private-worker') {
        const worker = appConfig?.publicWorkerView?.() ?? null
        const hasEndpoint = Boolean(worker?.endpointUrl)
        return {
          id,
          configured: hasEndpoint,
          note: !hasEndpoint
            ? '未填写 Worker 地址'
            : worker.tokenConfigured
              ? '已配置地址与 Token'
              : '已配置地址，缺少 Token',
        }
      }
      if (id === 'cloud-api') {
        const imageApi = appConfig?.publicImageView?.() ?? null
        const configuredKeys = Array.isArray(imageApi?.apiKeysConfigured) ? imageApi.apiKeysConfigured : []
        const configured = configuredKeys.length > 0 || Boolean(imageApi?.hasApiKey)
        const names = configuredKeys
          .map((vendorId) => imageApiVendorOf(vendorId)?.short ?? vendorId)
          .filter(Boolean)
        return {
          id,
          configured,
          note: !configured
            ? '未填写生图 API Key'
            : `已配置：${names.join(' / ')}`,
        }
      }
      if (id === 'salad') {
        const salad = appConfig?.publicSaladView?.() ?? null
        const configured = Boolean(salad?.org && salad?.hasApiKey)
        return {
          id,
          configured,
          note: !salad?.hasApiKey
            ? '未填写 Salad API Key'
            : !salad?.org
              ? '已填写 Key，缺少组织 id'
              : `已配置：${salad.org} / ${salad.project} · ${salad.tier}`,
        }
      }
      if (id === 'vast') {
        const vast = appConfig?.publicVastView?.() ?? null
        const configured = Boolean(vast?.hasApiKey)
        const preferenceLabels = { budget: '省钱优先', balanced: '均衡', fast: '速度优先' }
        const label = preferenceLabels[vast?.preference] ?? '均衡'
        return {
          id,
          configured,
          note: configured
            ? `已配置：${label} · ≤$${Number(vast.maxHourlyBudget).toFixed(2)}/h`
            : '未填写 Vast API Key',
        }
      }
      if (id === 'local-gpu') {
        const localGpuResult = readLocalGpuConfig({ root: appConfig?.root ?? '', env: process.env })
        const localGpu = publicLocalGpuView(localGpuResult)
        const configured = localGpu.engineReady
        return {
          id,
          configured,
          note: configured
            ? `本机引擎已就绪（${localGpu.engineBackend === 'cuda' ? 'CUDA' : 'Vulkan'}）`
            : '本机推理引擎尚未准备',
        }
      }
      return { id, configured: currentProvider === id, note: currentProvider === id ? '长驻服务连接中' : '未配置' }
    })
  }

  const statePayload = () => {
    // Snapshot the disk-backed settings/session views once per request; the
    // configured-provider and hardware blocks below reuse this same snapshot.
    const currentSettings = settings.current()
    const currentProvider = currentSettings.provider
    const stateSnapshot = (() => {
      try {
        return session.snapshot() || {}
      } catch {
        return {}
      }
    })()
    const imageApi = appConfig?.publicImageView?.() ?? null
    const privateWorker = appConfig?.publicWorkerView?.() ?? null
    const salad = appConfig?.publicSaladView?.() ?? null
    const vast = appConfig?.publicVastView?.() ?? null
    const localGpuResult = readLocalGpuConfig({ root: appConfig?.root ?? '', env: process.env })
    // 统一把「本地模型 + 全部内置商业 API 精选模型」一起下发给工作台模型胶囊：
    // 未接入/未配置 Key 的模型在胶囊里置灰展示并引导去设置，避免用户在模型列表里“找不到入口”；
    // 当前算力来源可直接使用的模型排在前面，defaultPreset 始终落在当前来源默认模型上。
    const localPresets = publicPresets()
    const customPresets = customModels.presets()
    const cloudPresets = imageModelCatalog.decorate(allCloudPresetsFor(imageApi, { includeAllBuiltins: true }))
    const configuredCloudSet = new Set(Array.isArray(imageApi?.apiKeysConfigured) ? imageApi.apiKeysConfigured : [])
    const cloudReady = (item) => configuredCloudSet.has(item?.cloud?.vendor) && item.cloud?.availability?.status !== 'unavailable'
    const readyCloudPresets = cloudPresets.filter(cloudReady)
    const pendingCloudPresets = cloudPresets.filter((item) => !cloudReady(item))
    const orderedCloudPresets = [...readyCloudPresets, ...pendingCloudPresets]
    const presets = currentProvider === 'cloud-api'
      ? [...orderedCloudPresets, ...localPresets, ...customPresets]
      : [...localPresets, ...customPresets, ...orderedCloudPresets]
    const configuredCloudPreset = currentProvider === 'cloud-api' && imageApi
      ? cloudPresetIdOf(imageApi.vendor, imageApi.model)
      : ''
    const activeDefaultPreset = currentProvider === 'cloud-api'
      ? (readyCloudPresets.some((item) => item.id === configuredCloudPreset)
        ? configuredCloudPreset
        : orderedCloudPresets[0]?.id ?? defaultPreset)
      : defaultPreset
    const configuredProvidersOf = () => {
      const snapshot = stateSnapshot
      const activeSessionProvider = ['provisioning', 'connecting', 'warming', 'ready', 'stopping'].includes(snapshot.state)
        ? snapshot.provider
        : ''
      const configured = []
      const hasKaggle = activeSessionProvider === 'kaggle'
        || Boolean(cache.probe?.auth?.ok)
        || Boolean(cache.lastGood)
        || Boolean(cache.localKaggleCreds)
      if (hasKaggle) configured.push('kaggle')
      const hasColab = activeSessionProvider === 'colab'
        || colabLogin.authSummary()?.authorized === true
      if (hasColab) configured.push('colab')
      const worker = privateWorker
      if (currentProvider === 'private-worker' || activeSessionProvider === 'private-worker'
        || Boolean(worker?.endpointUrl)) {
        configured.push('private-worker')
      }
      if (currentProvider === 'local-gpu' || activeSessionProvider === 'local-gpu' || localGpuResult.ok) {
        configured.push('local-gpu')
      }
      if (currentProvider === 'cloud-api' || configuredCloudSet.size > 0 || Boolean(imageApi?.hasApiKey)) {
        configured.push('cloud-api')
      }
      if (currentProvider === 'salad' || activeSessionProvider === 'salad'
        || (salad?.org && salad?.hasApiKey)) {
        configured.push('salad')
      }
      if (currentProvider === 'vast' || activeSessionProvider === 'vast' || vast?.hasApiKey) {
        configured.push('vast')
      }
      return configured
    }
    const workshopConfiguredProvidersOf = () => {
      const configured = new Set(configuredProvidersOf())
      const saved = currentSettings.workshopCloudProvider
      if (['kaggle', 'colab', 'salad', 'private-worker'].includes(saved)) configured.add(saved)
      const current = currentSettings.provider
      if ((current === 'cloud-api' || current === 'local-gpu') && configured.size === 0) {
        configured.add('colab')
      }
      return ['colab', 'kaggle', 'salad', 'private-worker'].filter((id) => configured.has(id))
    }
    const localGpu = publicLocalGpuView(localGpuResult)
    return {
      version: appVersion,
      protocol: PROTOCOL_VERSION,
      defaultPreset: activeDefaultPreset,
      presets,
      session: stateSnapshot,
      laneSessions: { 'remote-gpu': remoteSession.snapshot(), 'local-gpu': localSession.snapshot() },
      queuePolicy: session.queuePolicy(),
      update: updateOwner === 'electron' ? { mode: 'electron' } : updateChecker.snapshot(),
      probe: cache.probe,
      probeAt: cache.probeAt,
      probeLastGood: cache.lastGood,
      probeLastGoodAt: cache.lastGoodAt,
      colabUsage: cache.colabUsage,
      colabUsageAt: cache.colabUsageAt,
      colabProbe: cache.colabProbe,
      jobs: queue.list(10),
      lastJob: queue.lastFinished,
      queue: queue.queueStats(),
      devMode: Boolean(devEndpoint),
      kaggleTransport: kaggleTransport.id(),
      provider: currentProvider,
      settings: { workshopCloudProvider: currentSettings.workshopCloudProvider ?? null },
      configuredProviders: configuredProvidersOf(),
      workshopConfiguredProviders: workshopConfiguredProvidersOf(),
      colabAuth: colabLogin.authSummary(),
      privateWorker,
      localGpu,
      hardware: hardwareProbe.getCached()
        ? (() => {
            const info = localWorkshop.getCachedInfo?.()
              ?? { prepared: false, envCached: false, cachedModels: {} }
            return {
              ...hardwareProbe.getCached(),
              localWorkshop: info,
              // 旧客户端只读 localPbr.prepared；保留一个版本周期。
              localPbr: { prepared: info.envCached === true },
            }
          })()
        : null,
      // 商业生图 API 的脱敏摘要（服务商 / 模型 / 端点 + 是否已配置 Key）。
      imageApi,
      salad,
      vast,
      cloudInventory: cloudInventory.snapshot(),
      hfTokenConfigured: Boolean(currentSettings.hfToken),
      civitaiApiKeyConfigured: Boolean(currentSettings.civitaiApiKey),
      workspace: workspaceView(),
      llmConfigured: Boolean(llm?.getSelection?.()),
    }
  }

  const probes = {
    async run(options = {}) {
      const targetProvider = options?.provider || settings.current().provider
      // 商业生图 API：没有可探测的会话端点，只回报「是否已配置 Key」，不发任何付费请求。
      if (targetProvider === 'cloud-api') {
        const imageApi = appConfig?.publicImageView?.() ?? null
        const configuredKeys = Array.isArray(imageApi?.apiKeysConfigured) ? imageApi.apiKeysConfigured : []
        const configured = configuredKeys.length > 0 || Boolean(imageApi?.hasApiKey)
        const names = configuredKeys.map((id) => imageApiVendorOf(id)?.label ?? id)
        return {
          provider: 'cloud-api',
          auth: configured
            ? { ok: true, checkedAt: new Date().toISOString() }
            : { ok: false, checkedAt: new Date().toISOString(), errorCode: 'auth_required' },
          usage: null,
          notes: configured
            ? [`已配置服务商：${names.join('、')}`]
            : ['尚未填写商业生图 API Key'],
        }
      }
      if (targetProvider === 'colab') {
        if (cache.colabProbing) return cache.colabProbing
        cache.colabProbing = (async () => {
          const checkedAt = new Date().toISOString()
          try {
            const auth = await colabLogin.refreshAuth().catch(() => colabLogin.authSummary())
            if (!auth || auth.authorized !== true) {
              const probe = {
                provider: 'colab',
                auth: { ok: false, checkedAt, errorCode: 'auth_required' },
                usage: null,
                notes: ['Colab 尚未授权'],
              }
              cache.colabProbe = probe
              cache.colabUsage = null
              cache.colabUsageAt = Date.now()
              return probe
            }
            const token = await colabAccessToken({ log })
            const info = await colabCcuInfo(token)
            const balance = Number(info?.currentBalance)
            const rate = Number(info?.consumptionRateHourly)
            const assignments = Number(info?.assignmentsCount ?? 0)
            const usage = Number.isFinite(balance)
              ? {
                  balance,
                  rate: Number.isFinite(rate) ? rate : null,
                  assignments: Number.isFinite(assignments) ? assignments : 0,
                }
              : null
            cache.colabUsage = usage
            cache.colabUsageAt = Date.now()
            const probe = {
              provider: 'colab',
              auth: { ok: true, checkedAt },
              usage,
              notes: [],
            }
            cache.colabProbe = probe
            return probe
          } catch (error) {
            const message = String(error?.message ?? error).slice(0, 300)
            const isAuth = isColabAuthError(error)
            if (isAuth) await colabLogin.refreshAuth()
            log.warn('Colab 额度/授权探测异常', message)
            const probe = {
              provider: 'colab',
              auth: { ok: false, checkedAt, errorCode: isAuth ? 'auth_required' : 'unknown' },
              usage: cache.colabUsage,
              notes: [message],
            }
            cache.colabProbe = probe
            return probe
          } finally {
            cache.colabProbing = null
          }
        })()
        return cache.colabProbing
      }

      // 非 Kaggle 来源不能穿透到 Kaggle CLI/直连探测：那既会浪费时间，也会污染
      // `cache.probe`，让 UI 把 worker / 本机 GPU 的状态误显示成 Kaggle 账号状态。
      if (targetProvider !== 'kaggle') {
        const checkedAt = new Date().toISOString()
        if (targetProvider === 'local-gpu') {
          let localGpu = null
          try {
            localGpu = await localGpuSetup.snapshot()
          } catch (error) {
            log.warn('本机 GPU 准备状态读取失败', error?.message ?? error)
          }
          return {
            provider: 'local-gpu',
            notApplicable: true,
            auth: { ok: true, checkedAt },
            localGpu,
            notes: ['本机 GPU 不使用 Kaggle 探测；此处仅返回本机准备状态'],
          }
        }
        return {
          provider: targetProvider,
          notApplicable: true,
          auth: { ok: true, checkedAt },
          notes: ['该算力来源不使用 Kaggle 探测；连接状态请查看会话与 Worker 健康'],
        }
      }

      if (cache.probing) return cache.probing
      cache.probing = (async () => {
        try {
          const probe = await kaggleTransport.probeKaggle(ctx)
          cache.probe = probe
          cache.probeAt = Date.now()
          // 配额接口偶发不可用：保留最近一次成功结果，客户端可回退展示配额与检查时间。
          if (probe?.auth?.ok === true) {
            cache.lastGood = probe
            cache.lastGoodAt = new Date().toISOString()
          }
          return probe
        } catch (error) {
          // 探测崩溃不等于「环境不可用」，必须留 warn 才能和真正的鉴权失败区分开。
          log.warn('Kaggle 环境探测异常', error?.message ?? error)
          const probe = {
            provider: 'kaggle',
            cli: { present: false },
            auth: { ok: false, checkedAt: new Date().toISOString(), errorCode: 'unknown' },
            notes: [String(error?.message ?? error).slice(0, 300)],
          }
          cache.probe = probe
          cache.probeAt = Date.now()
          return probe
        } finally {
          cache.probing = null
        }
      })()
      return cache.probing
    },
  }


  return {
    appConfig, appVersion, backendSummaries, cache, cloudInventory, colabLogin, defaultPreset,
    devEndpoint, devToken, eventBus, eventsWatcher, fileLog, getUiLocale, hardwareProbe, hasReadySdxlModel, imageModelCatalog,
    kaggleLogin, kaggleTransport, localGpuSetup, localModels, localSession,
    localWorkshop, log, loras, customModels, probes, queue, remoteSession, runtimeEnvironment,
    selectedSession, session, settings, statePayload, telemetry, toolRegistry,
    trackTelemetry, traces, onTrace, updateChecker, updateOwner, workspaceDbManager, workspaceManager, workspaceSwitcher,
    workspaceView, llm, mcpTracker, mcpBridge,
  }
}
