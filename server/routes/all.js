/**
 * HTTP route-table assembly for createApp().
 *
 * Route implementations stay in server/routes/; this module only wires the
 * runtime dependencies into the same ordered table the app has always exposed.
 */

import { join } from 'node:path'

import { ROUTES } from '../../shared/contract.js'
import { createAgentRuntime } from '../agent/runtime.js'
import { buildDiagnosticEnv } from '../diagnostics.js'
import { sendError } from '../http.js'
import { readLibrary } from '../library.js'
import { publicLocalGpuView, readLocalGpuConfig } from '../local-gpu/config.js'
import { createAgentRoutes } from './agent.js'
import { createAppSettingsRoutes } from './app-settings.js'
import { createChatRoutes } from './chat.js'
import { createColabRoutes } from './colab.js'
import { createEventsRoutes } from './events.js'
import { createFeedbackRoutes } from './feedback.js'
import { createTelemetryRoutes } from './telemetry.js'
import { createFileRoutes } from './files.js'
import { createImportRoutes } from './import.js'
import { createImageModelRoutes } from './image-models.js'
import { createInspirationRoutes } from './inspirations.js'
import { createJobRoutes } from './jobs.js'
import { createKaggleRoutes } from './kaggle.js'
import { createLibraryRoutes } from './library.js'
import { createLlmModelRoutes } from './llm-models.js'
import { createLocalGpuRoutes } from './local-gpu.js'
import { createCustomModelsRoutes } from './custom-models.js'
import { createLocalModelsRoutes } from './local-models.js'
import { createLocalUpscaleRoutes } from './local-upscale.js'
import { createLogRoutes } from './logs.js'
import { createPoseRoutes } from './poses.js'
import { createPromptRoutes } from './prompts.js'
import { createRuntimePlanRoutes } from './runtime-plans.js'
import { createSaladRoutes } from './salad.js'
import { createCloudInventoryRoutes } from './cloud-inventory.js'
import { createSessionRoutes } from './session.js'
import { createSettingsRoutes } from './settings.js'
import { createAttributionRoutes } from './attribution.js'
import { createTagRoutes } from './tags.js'
import { createTraceRoutes } from './traces.js'
import { createUiStateRoutes } from './ui-state.js'
import { createUpdateRoutes } from './update.js'
import { createWorkerRoutes } from './worker.js'
import { createVastRoutes } from './vast.js'
import { createVideoRoutes } from './video.js'
import { createWorkshopRoutes } from './workshop.js'
import { createWorkspaceRoutes } from './workspace.js'
import { createMcpRoutes } from './mcp.js'

export function registerAllRoutes({
  ctx,
  config,
  appConfig,
  appVersion,
  assetWarmup,
  eventBus,
  workspaceDbManager,
  workspaceManager,
  workspaceSwitcher,
  llm,
  toolRegistry,
  settings,
  session,
  queue,
  probes,
  statePayload,
  backendSummaries,
  defaultPreset,
  remoteSession,
  localSession,
  runtimeEnvironment,
  imageModelCatalog,
  localModels,
  localWorkshop,
  hardwareProbe,
  localGpuSetup,
  loras,
  customModels = null,
  kaggleLogin,
  colabLogin,
  updateChecker,
  updateOwner,
  trackTelemetry,
  traces,
  log,
  semanticEngine,
  causalScorer,
  cloudInventory,
  loraRecipes = null,
  mcpBridge = null,
}) {
  return [
    // 独立浏览器态的一次性票据兑换由 HTTP 层的未鉴权分支执行（见 http-server.js）；
    // 这里注册同一路径只为契约 / 路由表完整。带 Bearer 再调用没有意义，明确拒绝。
    {
      name: 'launch',
      path: ROUTES.launch.path,
      method: ROUTES.launch.method,
      handler(req, res) {
        return sendError(res, 400, 'invalid_request', '启动票据只能在页面启动时兑换一次')
      },
    },
    ...(eventBus ? createEventsRoutes({ eventBus, workspaceManager }) : []),
    ...createSessionRoutes({ session, probes, statePayload, defaultPreset, log, eventBus }),
    ...createRuntimePlanRoutes({ environment: runtimeEnvironment, getProvider: () => settings.current().provider, defaultPreset }),
    // 诊断环境指纹只在 /logs 响应里下发：只含布尔开关、版本号与毫秒耗时，不含配置原文。
    ...createLogRoutes({
      session,
      log,
      ctx,
      env: () => buildDiagnosticEnv({ config, session, settings: settings.current() }),
    }),
    // 应用内用户反馈：本地脱敏装配诊断快照后转发云端，与被动遥测开关解耦。
    ...createFeedbackRoutes({ ctx, appConfig, config, settings, session, appVersion, log }),
    // 受限遥测中继：供前端引导/反馈弹窗与 Electron 主进程更新检查共用隐私门禁。
    ...createTelemetryRoutes({ onTelemetry: trackTelemetry }),
    // 桌面端 MCP 接入中心：环境自检、配置写入与实时活动。
    ...createMcpRoutes({ mcpBridge, log }),
    ...createJobRoutes({ ctx, queue, log, eventBus }),
    ...createFileRoutes({ ctx, log }),
    // 本地图片导入：拖入 / 选择 / 粘贴的 PNG、JPEG 落盘成与生成产物同构的「导入作品」。
    ...createImportRoutes({ ctx, log }),
    // 本机端侧超分：渲染进程完成像素放大后回传，按 tool=upscale 归档并继承版本树。
    ...createLocalUpscaleRoutes({ ctx, log }),
    ...createLibraryRoutes({ ctx, log, eventBus, workspaceDbManager }),
    // 资产工坊（M4.2a/b）：复合资产包保存 / ZIP 导出 / SVG 矢量 / 抹除背景与 PBR 的算子提交。
    // 三条本地能力直接落盘，op 路由走同一个串行任务队列（queue 由装配层注入）。
    ...createWorkshopRoutes({ ctx, log, queue, localModels, onTelemetry: trackTelemetry }),
    // 本机端侧模型统一管理（视觉感知 / 本机抠图）：清单、预下载、清理、目录设置与流式读取。
    ...createLocalModelsRoutes({ ctx, appConfig, localModels, hardwareProbe, localWorkshop, log }),
    // 本机 GPU 可视化配置与探测（M3.4 架构收敛）：读写 local-gpu.json + 设备探测。
    ...createLocalGpuRoutes({
      ctx,
      appConfig,
      log,
      setup: localGpuSetup,
      assetWarmup,
      loras,
      environment: runtimeEnvironment,
      getHfToken: () => settings.current().hfToken,
      getCivitaiApiKey: () => settings.current().civitaiApiKey,
    }),
    ...createCustomModelsRoutes({
      customModels,
      getHfToken: () => settings.current().hfToken,
      getCivitaiApiKey: () => settings.current().civitaiApiKey,
      log,
    }),
    // 提示词路由（润色 / 意图解析）：意图的模型推荐按当前算力来源过滤，
    // 与 JobQueue 的 getProvider 同一份设置读数，切换来源后下一次解析即生效。
    ...createPromptRoutes({ ctx, log, getProvider: () => settings.current().provider, getPresets: () => statePayload().presets }),
    // Shot Studio 多段视频拼接（Phase 2）：将工作区内多段视频无损拼成完整 MP4 并归档。
    ...createVideoRoutes({ ctx, log }),
    // L1/L2-A/L3 提示词智能：L1 随包词库 + 工作区可选 `.txt` Wildcards；L2-A 由 app 装配层统一托管与卸载。
    ...createTagRoutes({ ctx, log, semanticEngine }),
    // 成图白盒归因热力图读取与按需生效度复盘（Diffusers / sd-server 热力图与 Δε 因果差分）。
    ...createAttributionRoutes({
      ctx,
      log,
      causal: causalScorer,
    }),
    // 灵感提示词：代理公开生图社区作品流（Civitai），清洗后返回给草稿舞台预览，并支持全局收藏与缩略图缓存。
    ...createInspirationRoutes({
      log,
      cacheFile: appConfig?.root ? join(appConfig.root, 'cache', 'inspirations.json') : undefined,
      bookmarksFile: appConfig?.root ? join(appConfig.root, 'cache', 'inspiration-bookmarks.json') : undefined,
      bookmarkThumbDir: appConfig?.root ? join(appConfig.root, 'cache', 'inspiration-thumbs') : undefined,
    }),
    // 姿势库：代理并按需缓存 ai-pose-gallery-zh 索引、白模缩略图与高清深度图。
    ...createPoseRoutes({ log, cacheDir: appConfig?.root ? join(appConfig.root, 'cache', 'poses') : undefined }),
    // 运行设置：GET 读脱敏视图 / POST 保存覆盖项（hfToken 只回布尔与来源）。
    ...createSettingsRoutes({ settings, session, log, onTelemetry: trackTelemetry }),
    // 本地性能账本：设置抽屉「性能与统计」看板的汇总 / 明细 / 导出 / 清空。
    ...createTraceRoutes({ traces, log }),
    // 工作台界面状态：GET 读归一化视图 / POST 合并白名单字段（同一 path、method 分发）。
    ...createUiStateRoutes({ ctx, log }),
    // 创作助手对话历史：GET 读 / POST 写 `<workspace>/.aigc-studio/chat.json`（跨重启保留）。
    ...createChatRoutes({ ctx, log, workspaceDbManager }),
    // Kaggle 直连登录（试验特性）：GET 读登录态 / POST 发起、取消或提交授权码（同一 path、method 分发）。
    ...createKaggleRoutes({ login: kaggleLogin, log, onTelemetry: trackTelemetry }),
    // Colab Google OAuth 登录：GET 读登录态与授权摘要 / POST 发起、取消或提交回调（同一 path、method 分发）。
    ...createColabRoutes({ login: colabLogin, log, onTelemetry: trackTelemetry }),
    // 桌面端多工作区：GET 读当前工作区，POST 切换（有活跃任务时 409 workspace_busy）。
    // 两个入口共用 workspaceSwitcher，保证队列 / 设置 / 日志 / runtime.json 同步。
    ...createWorkspaceRoutes({ workspaceManager, session, queue, settings, switcher: workspaceSwitcher, log }),
    // 全局应用设置：ui / llm / clearLlmApiKey / workspace / update（LLM Key 只回布尔与来源）。
    ...createAppSettingsRoutes({
      appConfig,
      workspaceManager,
      session,
      queue,
      switcher: workspaceSwitcher,
      version: appVersion,
      log,
      // 更新配置保存后立即按新源重新排期（关闭 / 换镜像都不需要重启）。
      onUpdateChanged: () => updateChecker.refresh(),
      onImageApiChanged: () => { void imageModelCatalog.refresh() },
      onTelemetry: trackTelemetry,
    }),
    // 版本检查（只读）：POST 手动触发一次；NSIS 安装态回占位。
    ...createUpdateRoutes({ updateChecker, owner: updateOwner, log }),
    // 模型列表：Host 代理各厂商 /models（避免 CORS 与 Key 前置），失败降级内置目录。
    ...createImageModelRoutes({ catalog: imageModelCatalog, appConfig, statePayload }),
    ...createLlmModelRoutes({ appConfig, log }),
    // 私有 Worker 连接探测（M3.1）：设置抽屉「测试连接」，只回脱敏诊断。
    ...createWorkerRoutes({ appConfig, ctx, log }),
    // SaladCloud 连接探测（M3.6）：只读校验 API Key / org / project 与配额。
    ...createSaladRoutes({ appConfig, ctx, log }),
    // Vast.ai 主机选择器实时预览（只读）：按心理预期档位返回 Top-K 候选与空池预算提示。
    ...createVastRoutes({ appConfig, ctx, log }),
    // 云端付费算力控制面账本（SaladCloud / Vast.ai）：同步受管实例并在控制面复验销毁。
    ...createCloudInventoryRoutes({ cloudInventory, log }),
    // 创作 Agent 对话（SSE）：仅在装配层注入 llm + tools 时注册，测试替身环境自动跳过。
    ...(llm && toolRegistry
      ? createAgentRoutes({
          llm,
          tools: toolRegistry,
          runtime: createAgentRuntime({ llm, tools: toolRegistry, log }),
          getProvider: () => settings.current().provider,
          // GPU 会话与队列摘要进系统提示词（冷启动 / 排队预期），避免 Agent 盲目提交任务。
          getSession: () => session.snapshot(),
          getQueue: () => queue.queueStats(),
          // 多后端凭据账本与 HF Token 门控（M2.7）：让 Agent 在提案时能权衡跨后端切换。
          getBackends: backendSummaries,
          getHfTokenConfigured: () => Boolean(settings.current().hfToken),
          getLocalGpu: () => publicLocalGpuView(readLocalGpuConfig({ root: appConfig?.root ?? '', env: process.env })),
          // 当前来源的模型目录（商业 API 下是云端预设），与 /state.presets 同源。
          getPresets: () => statePayload().presets,
          preparePresets: async () => {
            await appConfig?.whenReady?.()
            await imageModelCatalog.refresh()
          },
          // 已配置 Key 的商业 API 厂商：Agent 目录只列这些厂商的云端模型，避免推荐注定失败的目标。
          getCloudVendors: () => {
            const imageApi = appConfig?.publicImageView?.() ?? null
            return Array.isArray(imageApi?.apiKeysConfigured) ? imageApi.apiKeysConfigured : []
          },
          getLoraRecipes: () => (typeof loraRecipes?.list === 'function' ? loraRecipes.list() : []),
          getCollections: async () => {
            const db = workspaceDbManager?.current?.()
            if (db && typeof db.listCollections === 'function') return db.listCollections()
            const lib = ctx ? await readLibrary(ctx) : null
            return Array.isArray(lib?.collections) ? lib.collections : []
          },
        })
      : []),
  ]
}
