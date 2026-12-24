/**
 * 业务装配层（原 DSH 插件 index.js 的工厂化改造）。
 *
 * 职责（协议见 docs/SPEC.md）：
 *  - 维护单例远端会话（Kaggle Kernel + Cloudflare 隧道 / Colab 实例）的生命周期；
 *  - 串行执行出图任务并把图片落到 `<workspace>/outputs/`（兼容旧 `imagen-output/`）；
 *  - 向 Web Client 暴露状态/任务/历史/文件路由（实现在 server/routes/，本文件只装配）；
 *  - 向 Agent 暴露生图 / 放大 / 会话 / 历史等工具（见 server/tools.js 的工具清单）。
 *
 * 与 DSH 版本的差异只在宿主边界（docs/MIGRATION_SPEC.md §3.4）：
 *  - 从 `apply(ctx, config)` 改为 `createApp({ ctx, config, extra })`，便于 standalone
 *    与测试直接实例化多个 App；
 *  - 新增工作区 / 全局应用设置 / Agent 对话三组桌面端路由；
 *  - 静态默认 config 来自 `server/defaults.js`，这里的逻辑与拆分前逐行一致。
 */


import { join } from 'node:path'

import { registerAguiTools } from './agent/agui.js'
import { createLogger } from './log.js'
import { createRuntimeDeps } from './app-runtime.js'
import { createLoraRecipeStore } from './local-gpu/lora-recipes.js'
import { createAssetWarmup } from './asset-warmup.js'
import { createPoseLibrary } from './poses.js'
import { createCausalScorer } from './prompt-engine/causal-scorer.js'
import { createSemanticEngine, registerDefaultSemanticEngine } from './prompt-engine/semantic.js'
import { registerAllRoutes } from './routes/all.js'
import { registerRoutes } from './route-kit.js'
import { registerTools } from './tools.js'
import { resolveDefaultProvider } from '../shared/provider-default.js'

/**
 * 创建并装配一个 App 实例。
 *
 * @param {object} input
 * @param {object} input.ctx 宿主运行时上下文（server/core/create-studio-core.ts 或测试替身）
 * @param {object} [input.config] 静态配置（默认见 server/defaults.js；由 app-config 的 compute 覆盖）
 * @param {object} [input.extra] 桌面端装配依赖：
 *   - `workspaceManager`：多工作区管理器（缺省则不注册工作区路由、state 里 workspace 为 null）
 *   - `appConfig`：全局应用配置（缺省则不注册 /api/app-settings）
 *   - `llm` / `tools`：Agent 与 LLM 服务（缺省则跳过 Agent 路由）
 *   - `version`：对外展示的应用版本（缺省用契约 APP_VERSION）
 * @returns {object} `{ routes, tools, statePayload, probes, dispose, settings, session, queue,
 *   updateChecker, kaggleLogin, colabLogin, workspaceManager, appConfig }`
 */
export function createApp({ ctx, config = {}, extra = {} } = {}) {
  const log = createLogger({ scope: 'app' })
  const deps = createRuntimeDeps({ ctx, config, extra, log })
  const {
    appConfig, appVersion, backendSummaries, cloudInventory, colabLogin, defaultPreset, eventBus, eventsWatcher, workspaceDbManager,
    hardwareProbe, hasReadySdxlModel, imageModelCatalog, kaggleLogin, localGpuSetup, localModels,
    localSession, localWorkshop, loras, customModels, mcpBridge, mcpTracker, probes, queue, remoteSession,
    runtimeEnvironment, session, settings, statePayload, telemetry, toolRegistry,
    trackTelemetry, traces, updateChecker, updateOwner, workspaceManager, workspaceSwitcher, llm,
  } = deps

  const semanticEngineOptions = {
    dataDir: () => localModels?.effectiveDir?.() || (appConfig?.root ? join(appConfig.root, 'cache') : undefined),
    legacyDataDir: appConfig?.root ? join(appConfig.root, 'cache') : undefined,
    mirrorBase: () => {
      const envMirror = process.env.HF_ENDPOINT
      if (envMirror) return envMirror
      return settings.current()?.modelSource === 'hf-mirror'
        ? 'https://hf-mirror.com'
        : 'https://huggingface.co'
    },
    shouldYield: () => {
      if (localGpuSetup?.modelBusy?.() ?? localGpuSetup?.busy?.()) return 'model_downloading'
      const stats = queue?.queueStats?.()
      if (stats && (stats.running || stats.pending > 0)) return 'job_running'
      return false
    },
  }
  // 生产默认档按本机内存自动选择；`createSemanticEngine` 内部会读取上次
  // 用户手动切换后持久化的 `active-profile.json`，这里只提供装配依赖。
  const semanticEngine = createSemanticEngine(semanticEngineOptions)
  // 让 `getSemanticEngine()` / 设置页切换共用同一套数据目录与让路回调。
  registerDefaultSemanticEngine(semanticEngine, semanticEngineOptions)

  // 白盒单步因果差分（Δε）：与语义引擎共用同一条让路判定，按图片来源路由至
  // Diffusers Worker（/attribution_delta）或本机 sd-server（/sdcpp/v1/dgl/script）。
  const causalScorer = createCausalScorer({
    ctx,
    remoteSession,
    getE2ee: () => queue.e2ee,
    shouldYield: semanticEngineOptions.shouldYield,
    logger: log,
  })

  const loraRecipes = createLoraRecipeStore({ root: () => appConfig?.root ?? '' })
  const poses = createPoseLibrary({
    cacheDir: () => (localModels?.effectiveDir?.()
      ? join(localModels.effectiveDir(), 'poses')
      : (appConfig?.root ? join(appConfig.root, 'cache', 'poses') : '')),
    legacyCacheDir: appConfig?.root ? join(appConfig.root, 'cache', 'poses') : '',
  })
  const assetWarmup = createAssetWarmup({
    isEnabled: () => appConfig?.getAutoWarmupAssets?.() !== false,
    modelsDir: () => localModels?.effectiveDir?.() || (appConfig?.root ? join(appConfig.root, 'models') : ''),
    isQueueBusy: () => {
      const stats = queue?.queueStats?.()
      return Boolean(stats && (stats.running || stats.pending > 0))
    },
    isModelDownloading: () => Boolean(localGpuSetup?.modelBusy?.()),
    hasReadySdxlModel: () => Boolean(hasReadySdxlModel?.()),
    localGpuSetup,
    localModels,
    poses,
    onChange: (snap) => eventBus?.emit?.('asset.warmup', snap),
    log,
  })
  queue?.onChange?.(() => assetWarmup.notifyActivity())
  const routes = registerAllRoutes({
    ctx, config, appConfig, appVersion, assetWarmup, eventBus, workspaceDbManager, workspaceManager, workspaceSwitcher, llm,
    toolRegistry, settings, session, queue, probes, statePayload, backendSummaries,
    defaultPreset, remoteSession, localSession, runtimeEnvironment, imageModelCatalog,
    localModels, localWorkshop, hardwareProbe, localGpuSetup, loras, customModels, kaggleLogin,
    colabLogin, updateChecker, updateOwner, trackTelemetry, traces, log, semanticEngine,
    causalScorer, cloudInventory, loraRecipes, mcpBridge,
  })
  registerRoutes(ctx, routes)

  registerTools(ctx, { queue, session, defaultPreset, loras, loraRecipes, poses })
  // AGUI 交互工具（提案 / 澄清）与舞台上下文工具：与业务工具同一注册表，
  // 由 Agent 运行时把 `data.ui` 翻译成 proposal / clarify SSE 事件。
  if (ctx.tools) registerAguiTools(ctx.tools, { ctx })

  // 服务重启或热重载后：
  //  1. 先补发上次卸载失败的关机（释放 Kernel 占用的每周 GPU 配额）；
  //  2. 恢复或清理挂起的本机 GPU 准备与旧会话记录。
  // 两步顺序执行、各自吞掉异常，都不阻塞装配。
  void (async () => {
    try {
      await remoteSession.cleanupPendingSession()
      await localSession.cleanupPendingSession()
    } catch (error) {
      log.warn('启动补清理待关机会话异常（已忽略）', error?.message ?? error)
    }
    try {
      if (!queue.recoverableCount) {
        await remoteSession.restore()
        await localSession.restore()
      }
    } catch (error) {
      log.warn('启动恢复会话异常（已忽略）', error?.message ?? error)
    }
    try {
      await localGpuSetup.restore()
    } catch (error) {
      log.warn('恢复本机 GPU 准备状态异常（可重新验证）', error?.message ?? error)
    }
    try {
      await cloudInventory.sync({ force: true })
      cloudInventory.start()
    } catch (error) {
      log.warn('启动同步云端算力账本异常（已忽略）', error?.message ?? error)
    }
    try {
      assetWarmup.start()
    } catch (error) {
      log.warn('启动后台资产预热异常（已忽略）', error?.message ?? error)
    }
  })()

  const dispose = () => {
    assetWarmup.dispose()
    cloudInventory.dispose()
    eventsWatcher?.dispose?.()
    workspaceDbManager?.close?.()
    eventBus.closeAll()
    telemetry.dispose()
    queue.dispose()
    remoteSession.dispose()
    localSession.dispose()
    updateChecker.dispose()
    // 登录管理器可能正在等待浏览器回调：卸载时取消并释放回环端口（不阻塞卸载）。
    const loginShutdown = [kaggleLogin.dispose(), colabLogin.dispose()]
    // 等会话把「待清理会话 / 关机通知」尽力处理完，再关文件日志；整体由调用方限时。
    const settle = [
      remoteSession.disposeCleanup,
      localSession.disposeCleanup,
      deps.fileLog.dispose(),
      localGpuSetup.dispose(),
      semanticEngine.dispose(),
      ...loginShutdown,
    ].filter((item) => item && typeof item.then === 'function')
    return Promise.allSettled(settle)
  }

  ctx.effect(
    () => dispose,
    'aigc-studio:dispose',
  )

  void settings.whenReady()
    .then(() => {
      const savedProvider = settings.hasSavedProvider?.() ? settings.current().provider : null
      const defaultChoice = resolveDefaultProvider({
        savedProvider,
        hardware: hardwareProbe?.getCached?.() ?? null,
        localGpuSupported: process.platform === 'win32' && process.arch === 'x64',
        colabAuthorized: colabLogin?.authSummary?.()?.authorized === true,
      })
      telemetry.track('app_launch', {
        provider: savedProvider || defaultChoice.provider,
        updateOwner,
        defaultReason: defaultChoice.reason,
      })
    })
    .catch(() => {})

  return {
    routes,
    eventBus,
    tools: typeof ctx.tools?.list === 'function' ? ctx.tools.list() : [],
    statePayload,
    probes,
    dispose,
    settings,
    session,
    queue,
    telemetry,
    updateChecker,
    kaggleLogin,
    colabLogin,
    workspaceManager,
    workspaceSwitcher,
    appConfig,
    cloudInventory,
    recordApiRequest: mcpTracker?.recordRequest,
  }
}
