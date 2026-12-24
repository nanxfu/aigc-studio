/**
 * 本机 GPU（Vulkan / stable-diffusion.cpp）配置与探测路由：
 *  - GET  /api/local-gpu/config  读取 `<userData>/local-gpu.json` + 环境变量合并后的脱敏视图；
 *  - POST /api/local-gpu/config  保存 `local-gpu.json` 覆盖项（路径 / 参数后端 / 空闲卸载时间 / 多模型映射）；
 *  - POST /api/local-gpu/probe   触发一次只读本机环境探测（校验文件存在性 + `sd-server --list-devices` / `vulkaninfo`）。
 *
 * 路径与方法唯一来源是 `shared/contract.js` 的 ROUTES。
 *
 * @module server/routes/local-gpu
 */

import { join } from 'node:path'

import { LIMITS, ROUTES, TIMEOUTS } from '../../shared/contract.js'
import { localGpuModelKeyOf } from '../../shared/local-gpu-assets.js'
import { readJsonBody, sendError, sendJson } from '../http.js'
import {
  normalizeLocalGpuConfig,
  publicLocalGpuView,
  readLocalGpuConfig,
  resolveLocalGpuModel,
  saveLocalGpuConfig,
} from '../local-gpu/config.js'
import { inspectLoraUrl } from '../local-gpu/lora-reader.js'
import { createLoraRecipeStore } from '../local-gpu/lora-recipes.js'
import { probeLocalGpu } from '../local-gpu/probe.js'
import { localControlImg2imgEngineReady } from '../local-gpu/controlnet.js'
import { collectLocalGpuBudget, resolveLocalGpuTuning } from '../local-gpu/runtime.js'
import { presetById } from '../presets.js'
import { resolveHostRuntimePlan, runtimePlanIdentity } from '../runtime-plans.js'

/**
 * @param {{ appConfig?: object, log?: object, probeImpl?: Function }} [deps]
 */
export function createLocalGpuRoutes({
  ctx = null,
  appConfig = null,
  log = null,
  setup = null,
  assetWarmup = null,
  loras = null,
  environment = null,
  getHfToken = null,
  getCivitaiApiKey = null,
  probeImpl = probeLocalGpu,
  controlEngineReady = localControlImg2imgEngineReady,
  inspectLoraUrlImpl = inspectLoraUrl,
} = {}) {
  const rootOf = () => appConfig?.root ?? ''
  const recipeStore = createLoraRecipeStore({ root: rootOf })

  async function controlEditReadiness(state, presetId, variantId, query) {
    if (query?.get('operation') !== 'img2img') return state
    const stored = readLocalGpuConfig({ root: rootOf(), env: process.env })
    const resolved = resolveLocalGpuModel(stored.config, presetId, variantId)
    const supported = await controlEngineReady(stored.config.serverPath)
    const base = { ...state, controlImg2img: supported, runnable: false, blockedKey: '' }
    if (!supported) return { ...base, blockedKey: 'studio.imageTool.controlBackendMissing' }
    if ((stored.engineReady !== true && stored.ok !== true) || !resolved) return { ...base, blockedKey: 'studio.compute.localGpu.configureHint' }
    if (!state.ready) return { ...base, blockedKey: 'studio.control.weightHint' }
    const width = Math.max(256, Math.min(1536, Number(query.get('width')) || 1024))
    const height = Math.max(256, Math.min(1536, Number(query.get('height')) || 1024))
    const config = { ...stored.config, ...resolved, defaultPreset: presetId, defaultVariantId: variantId,
      controlNetPath: state.path, controlNetBytes: state.bytes, width, height }
    const probe = await probeImpl(config).catch(() => null)
    if (!probe?.ok) return { ...base, blockedKey: 'studio.compute.localGpu.configureHint' }
    const hardware = { vramMb: probe.gpu?.vramMb, vramFreeMb: probe.gpu?.vramFreeMb,
      isIntegrated: probe.gpu?.isIntegrated === true, systemRamMb: Number(probe.memory?.totalBytes || 0) / 1024 ** 2,
      systemFreeMb: Number(probe.memory?.freeBytes || 0) / 1024 ** 2 }
    const budget = await collectLocalGpuBudget(config)
    const tuning = resolveLocalGpuTuning({ config, hardware, budget })
    const paged = ['disk', 'cpu'].includes(tuning.paramsBackend) || tuning.offloadToCpu
    const fitsGpu = tuning.availableBytes > 0 && budget.requiredBytes <= tuning.availableBytes * 0.88
    const fitsRam = hardware.systemFreeMb >= (budget.weightBytes / 1024 ** 2 + 1024)
    if (!fitsGpu && !(paged && fitsRam)) return { ...base, blockedKey: 'studio.imageTool.controlMemory' }
    return { ...base, runnable: true, tuning: { paramsBackend: tuning.paramsBackend, offloadToCpu: tuning.offloadToCpu } }
  }

  async function readConfig(_req, res) {
    if (appConfig) await appConfig.whenReady()
    const result = readLocalGpuConfig({ root: rootOf(), env: process.env })
    sendJson(res, 200, { ok: true, config: publicLocalGpuView(result) })
  }

  async function saveConfig(req, res) {
    let body
    try {
      body = await readJsonBody(req, { maxBytes: TIMEOUTS.bodyMaxBytes, strictObject: true })
    } catch (error) {
      return sendError(res, 400, 'invalid_body', String(error?.message ?? error))
    }
    if (appConfig) await appConfig.whenReady()
    if (setup?.busy())
      return sendError(res, 409, 'invalid_request', '本机 GPU 正在准备，暂不能保存手动配置')
    const saved = await saveLocalGpuConfig({ root: rootOf(), patch: body, env: process.env })
    if (!saved.ok) {
      const code = saved.code === 'internal_error' ? 'internal_error' : 'invalid_request'
      return sendError(res, code === 'internal_error' ? 500 : 400, code, saved.message)
    }
    log?.info?.(`local_gpu_config_saved ok=${saved.result.ok}`)
    sendJson(res, 200, { ok: true, config: publicLocalGpuView(saved.result) })
  }

  async function runSetup(req, res) {
    if (!setup) return sendError(res, 404, 'invalid_request', '当前运行模式不支持自动准备本机 GPU')
    if (appConfig) await appConfig.whenReady()
    if (req.method === ROUTES.localGpuSetup.method) {
      const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
      if (query.has('generationTier')) {
        const model = presetById(query.get('presetId'))
        if (model.id !== query.get('presetId'))
          return sendError(res, 400, 'invalid_request', '未知模型')
        const facts = (await environment?.inspect('local-gpu', model)) ?? {}
        const planned = resolveHostRuntimePlan(
          model,
          { generationTier: query.get('generationTier'), variantId: query.get('variantId') },
          'local-gpu',
          facts,
        )
        if (!planned.ok) return sendError(res, 400, planned.code, planned.message)
        return sendJson(res, 200, {
          ok: true,
          runtimePlan: runtimePlanIdentity(planned.binding),
          setup: await setup.snapshot(
            localGpuModelKeyOf(model.id, planned.binding.legacyVariantId),
          ),
        })
      }
      return sendJson(res, 200, {
        ok: true,
        setup: await setup.snapshot(
          localGpuModelKeyOf(
            String(query.get('presetId') || '').trim(),
            query.get('variantId') || '',
          ),
        ),
      })
    }
    let body
    try {
      body = await readJsonBody(req, { maxBytes: 1024, strictObject: true })
    } catch (error) {
      return sendError(res, 400, 'invalid_body', error.message)
    }
    if (!['start', 'cancel'].includes(body.action))
      return sendError(res, 400, 'invalid_request', '无效的准备操作')
    const modelId = typeof body.presetId === 'string' ? body.presetId.trim().slice(0, 80) : ''
    if (
      (body.generationTier !== undefined || body.runtimePlan !== undefined) &&
      presetById(modelId).id !== modelId
    ) {
      return sendError(res, 400, 'invalid_request', '未知模型，无法解析执行方案')
    }
    const facts =
      body.action !== 'cancel' &&
      (body.generationTier !== undefined || body.runtimePlan !== undefined)
        ? ((await environment?.inspect('local-gpu', presetById(modelId))) ?? {})
        : {}
    const planned = resolveHostRuntimePlan(presetById(modelId), body, 'local-gpu', facts)
    if (!planned.ok) return sendError(res, 400, planned.code, planned.message)
    const presetId = localGpuModelKeyOf(
      modelId,
      planned.binding?.legacyVariantId ?? body.variantId ?? '',
    )
    if (planned.binding && setup.busy() && (await setup.snapshot(presetId)).phase === 'busy') {
      return sendError(res, 409, 'invalid_request', '另一个本机模型正在准备，请等待完成')
    }
    const result =
      body.action === 'start' ? await setup.start(presetId) : await setup.cancel(presetId)
    if (!result)
      return sendError(res, 400, 'invalid_request', '此安装包未包含 Windows x64 Vulkan 引擎')
    if (result.phase === 'error' && result.message) {
      return sendJson(res, 200, { ok: false, setup: result, message: result.message })
    }
    sendJson(res, 200, {
      ok: true,
      setup: result,
      ...(planned.binding ? { runtimePlan: runtimePlanIdentity(planned.binding) } : {}),
    })
  }

  async function runProbe(req, res) {
    let body = {}
    try {
      body = await readJsonBody(req, { maxBytes: TIMEOUTS.bodyMaxBytes, strictObject: false })
    } catch (error) {
      return sendError(res, 400, 'invalid_body', String(error?.message ?? error))
    }
    if (appConfig) await appConfig.whenReady()
    const stored = readLocalGpuConfig({ root: rootOf(), env: process.env })
    const rawDraft =
      body && typeof body === 'object' && !Array.isArray(body)
        ? {
            serverPath:
              typeof body.serverPath === 'string' ? body.serverPath : stored.config.serverPath,
            modelPath:
              typeof body.modelPath === 'string' ? body.modelPath : stored.config.modelPath,
            vaePath: typeof body.vaePath === 'string' ? body.vaePath : stored.config.vaePath,
            paramsBackend:
              typeof body.paramsBackend === 'string'
                ? body.paramsBackend
                : stored.config.paramsBackend,
            threads: body.threads ?? stored.config.threads,
          }
        : stored.config
    const normalized = normalizeLocalGpuConfig(rawDraft, { baseDir: rootOf() || process.cwd() })
    const probe = await probeImpl(normalized.config, { env: process.env })
    log?.info?.(`local_gpu_probe ok=${probe.ok} source=${probe.source ?? 'none'}`)
    sendJson(res, 200, { ok: true, probe })
  }

  return [
    {
      name: 'local-gpu-loras',
      path: ROUTES.localGpuLoras.path,
      method: ROUTES.localGpuLoras.method,
      async handler(_req, res) {
        try {
          const cards = typeof loras?.listCards === 'function' ? loras.listCards() : []
          sendJson(res, 200, { ok: true, cards })
        } catch (error) {
          const code =
            error?.code === 'auth_required' || error?.code === 'api_rate_limited'
              ? error.code
              : 'invalid_request'
          const status =
            error?.status === 429 || error?.status === 401 || error?.status === 403
              ? error.status
              : 400
          sendError(res, status, code, error.message)
        }
      },
    },
    {
      name: 'local-gpu-lora-cards',
      path: ROUTES.localGpuLoraCardSave.path,
      method: [ROUTES.localGpuLoraCardSave.method, ROUTES.localGpuLoraCardDelete.method],
      async handler(req, res) {
        try {
          if (!loras || typeof loras.saveCard !== 'function') {
            return sendError(res, 400, 'invalid_request', '当前模式不支持 LoRA 卡片库')
          }
          const body = await readJsonBody(req, { maxBytes: 64 * 1024, strictObject: true })
          if (req.method === ROUTES.localGpuLoraCardDelete.method) {
            const result = await loras.deleteCard(body?.cardId)
            return sendJson(res, 200, { ok: true, ...result })
          }
          const result = await loras.saveCard(body)
          sendJson(res, 200, { ok: true, ...result })
        } catch (error) {
          const code =
            error?.code === 'auth_required' || error?.code === 'api_rate_limited'
              ? error.code
              : 'invalid_request'
          const status =
            error?.status === 429 || error?.status === 401 || error?.status === 403
              ? error.status
              : 400
          sendError(res, status, code, error.message)
        }
      },
    },
    {
      name: 'local-gpu-lora-import',
      path: ROUTES.localGpuLoraImport.path,
      method: 'POST',
      async handler(req, res) {
        try {
          const body = await readJsonBody(req, { maxBytes: 16 * 1024, strictObject: true })
          if (!loras) return sendError(res, 400, 'invalid_request', '当前模式不支持导入本地 LoRA')
          const hfToken = typeof getHfToken === 'function' ? String(getHfToken() || '').trim() : ''
          const civitaiApiKey = typeof getCivitaiApiKey === 'function' ? String(getCivitaiApiKey() || '').trim() : ''
          const lora = await loras.importFile({ ...body, ctx, hfToken, civitaiApiKey })
          const cards = typeof loras.listCards === 'function' ? loras.listCards() : []
          sendJson(res, 200, { ok: true, lora, cards })
        } catch (error) {
          const code =
            error?.code === 'auth_required' || error?.code === 'api_rate_limited'
              ? error.code
              : 'invalid_request'
          const status =
            error?.status === 429 || error?.status === 401 || error?.status === 403
              ? error.status
              : 400
          sendError(res, status, code, error.message)
        }
      },
    },
    {
      name: 'local-gpu-lora-import-url',
      path: ROUTES.localGpuLoraImportUrl.path,
      method: ROUTES.localGpuLoraImportUrl.method,
      async handler(req, res) {
        try {
          const body = await readJsonBody(req, { maxBytes: 64 * 1024, strictObject: true })
          if (!loras || typeof loras.importFromUrl !== 'function') {
            return sendError(res, 400, 'invalid_request', '当前模式不支持下载远端 LoRA')
          }
          const hfToken = typeof getHfToken === 'function' ? String(getHfToken() || '').trim() : ''
          const civitaiApiKey = typeof getCivitaiApiKey === 'function' ? String(getCivitaiApiKey() || '').trim() : ''
          const lora = await loras.importFromUrl({ ...body, ctx, hfToken, civitaiApiKey })
          const cards = typeof loras.listCards === 'function' ? loras.listCards() : []
          sendJson(res, 200, { ok: true, lora, cards })
        } catch (error) {
          const code =
            error?.code === 'auth_required' || error?.code === 'api_rate_limited'
              ? error.code
              : 'invalid_request'
          const status =
            error?.status === 429 || error?.status === 401 || error?.status === 403
              ? error.status
              : 400
          sendError(res, status, code, error.message)
        }
      },
    },
    {
      name: 'local-gpu-lora-download',
      path: ROUTES.localGpuLoraDownload.path,
      method: ROUTES.localGpuLoraDownload.method,
      handler(_req, res) {
        const snap =
          typeof loras?.downloadSnapshot === 'function'
            ? loras.downloadSnapshot()
            : { downloads: [] }
        sendJson(res, 200, { ok: true, ...snap })
      },
    },
    {
      name: 'local-gpu-lora-download-cancel',
      path: ROUTES.localGpuLoraDownloadCancel.path,
      method: ROUTES.localGpuLoraDownloadCancel.method,
      async handler(req, res) {
        try {
          const body = await readJsonBody(req, { maxBytes: 8 * 1024, strictObject: true }).catch(
            () => ({}),
          )
          const snap =
            typeof loras?.cancelDownload === 'function'
              ? loras.cancelDownload(typeof body?.id === 'string' ? body.id : '')
              : { downloads: [] }
          sendJson(res, 200, { ok: true, ...snap })
        } catch (error) {
          const code =
            error?.code === 'auth_required' || error?.code === 'api_rate_limited'
              ? error.code
              : 'invalid_request'
          const status =
            error?.status === 429 || error?.status === 401 || error?.status === 403
              ? error.status
              : 400
          sendError(res, status, code, error.message)
        }
      },
    },
    {
      name: 'local-gpu-lora-inspect',
      path: ROUTES.localGpuLoraInspect.path,
      method: ROUTES.localGpuLoraInspect.method,
      async handler(req, res) {
        try {
          const body = await readJsonBody(req, { maxBytes: 16 * 1024, strictObject: true })
          const url = typeof body?.url === 'string' ? body.url.trim() : ''
          if (!url)
            return sendError(
              res,
              400,
              'invalid_request',
              '请提供 Civitai、HuggingFace 或 ModelScope 链接',
            )
          const hfToken = typeof getHfToken === 'function' ? String(getHfToken() || '').trim() : ''
          const civitaiApiKey = typeof getCivitaiApiKey === 'function' ? String(getCivitaiApiKey() || '').trim() : ''
          const root = rootOf()
          const result = await inspectLoraUrlImpl(url, {
            declaredFamily: typeof body?.family === 'string' ? body.family : '',
            locale: body?.locale === 'en' ? 'en' : 'zh',
            allowLlm: body?.allowLlm !== false,
            ctx,
            hfToken,
            civitaiApiKey,
            aiCacheFile: root ? join(root, 'cache', 'lora-ai-cards.json') : '',
            sha256: typeof body?.sha256 === 'string' ? body.sha256 : '',
            log,
          })
          if (!result.ok) {
            const errorCode =
              result.reason === 'checkpoint'
                ? 'lora_checkpoint'
                : result.reason === 'not_lora'
                  ? 'lora_wrong_type'
                  : result.reason === 'auth_required'
                    ? 'auth_required'
                    : result.reason === 'rate_limited'
                      ? 'api_rate_limited'
                      : 'invalid_request'
            if (
              (result.reason === 'checkpoint' || result.reason === 'not_lora') &&
              typeof loras?.removeCardsByUrl === 'function'
            ) {
              await loras.removeCardsByUrl(url).catch(() => {})
            }
            return sendError(
              res,
              result.status === 429 ? 429 : result.status === 401 ? 401 : result.status === 403 ? 403 : 400,
              errorCode,
              result.message || '无法解析该 LoRA 链接',
            )
          }
          let cards = null
          if (loras && typeof loras.saveCard === 'function' && body?.saveCard !== false) {
            try {
              const saved = await loras.saveCard({
                provider: result.provider,
                url: result.url || url,
                repo: result.repo || '',
                weight: result.weight || '',
                downloadUrl: result.downloadUrl || '',
                sha256: result.sha256 || result.card?.sha256 || '',
                name: result.card?.name || result.weight || result.repo || '',
                family: result.card?.family || body?.family || '',
                trigger: result.trigger || '',
                weightRange: result.weightRange || null,
                bytes: result.bytes || result.card?.bytes || null,
                modelType: result.card?.modelType || '',
                assetType: result.card?.assetType || '',
                card: result.card || null,
              })
              cards = saved.cards
            } catch {}
          }
          sendJson(res, 200, { ok: true, inspected: result, ...(cards ? { cards } : {}) })
        } catch (error) {
          const code =
            error?.code === 'auth_required' || error?.code === 'api_rate_limited'
              ? error.code
              : 'invalid_request'
          const status =
            error?.status === 429 || error?.status === 401 || error?.status === 403
              ? error.status
              : 400
          sendError(res, status, code, error.message)
        }
      },
    },
    {
      name: 'lora-recipes',
      path: ROUTES.loraRecipes.path,
      method: [
        ROUTES.loraRecipes.method,
        ROUTES.loraRecipeSave.method,
        ROUTES.loraRecipeDelete.method,
      ],
      async handler(req, res) {
        try {
          if (appConfig) await appConfig.whenReady()
          if (req.method === ROUTES.loraRecipes.method) {
            return sendJson(res, 200, { ok: true, recipes: recipeStore.list() })
          }
          const body = await readJsonBody(req, { maxBytes: 64 * 1024, strictObject: true })
          if (req.method === ROUTES.loraRecipeSave.method) {
            const saved = recipeStore.save(body)
            if (!saved.ok) return sendError(res, 400, 'invalid_request', saved.message)
            return sendJson(res, 200, { ok: true, recipe: saved.recipe, recipes: saved.recipes })
          }
          const removed = recipeStore.remove(body?.id)
          if (!removed.ok) return sendError(res, 400, 'invalid_request', removed.message)
          return sendJson(res, 200, {
            ok: true,
            removed: removed.removed,
            recipes: removed.recipes,
          })
        } catch (error) {
          const code =
            error?.code === 'auth_required' || error?.code === 'api_rate_limited'
              ? error.code
              : 'invalid_request'
          const status =
            error?.status === 429 || error?.status === 401 || error?.status === 403
              ? error.status
              : 400
          sendError(res, status, code, error.message)
        }
      },
    },
    {
      name: 'local-gpu-config',
      path: ROUTES.localGpuConfig.path,
      method: [ROUTES.localGpuConfig.method, ROUTES.localGpuConfigSave.method],
      handler(req, res) {
        if (req.method === ROUTES.localGpuConfigSave.method) return saveConfig(req, res)
        return readConfig(req, res)
      },
    },
    {
      name: 'local-gpu-probe',
      path: ROUTES.localGpuProbe.path,
      method: ROUTES.localGpuProbe.method,
      handler: runProbe,
    },
    {
      name: 'local-gpu-setup',
      path: ROUTES.localGpuSetup.path,
      method: [ROUTES.localGpuSetup.method, ROUTES.localGpuSetupAction.method],
      handler: runSetup,
    },
    {
      name: 'local-gpu-model-delete',
      path: ROUTES.localGpuModelDelete.path,
      method: ROUTES.localGpuModelDelete.method,
      async handler(req, res) {
        if (!setup)
          return sendError(res, 404, 'invalid_request', '当前运行模式不支持管理本机 GPU 模型')
        let body
        try {
          body = await readJsonBody(req, { maxBytes: 1024, strictObject: true })
        } catch (error) {
          return sendError(res, 400, 'invalid_body', error.message)
        }
        if (appConfig) await appConfig.whenReady()
        const presetId = typeof body.presetId === 'string' ? body.presetId.trim().slice(0, 80) : ''
        const variantId =
          typeof body.variantId === 'string' ? body.variantId.trim().slice(0, 80) : ''
        const result = await setup.removeModel(presetId, variantId)
        if (!result.ok) {
          const status = result.busy ? 409 : 400
          return sendError(
            res,
            status,
            result.code || 'invalid_request',
            result.message || '删除本机模型失败',
          )
        }
        const currentConfig = readLocalGpuConfig({ root: rootOf(), env: process.env })
        log?.info?.(`local_gpu_model_deleted key=${result.key} files=${result.removedFiles.length}`)
        sendJson(res, 200, {
          ok: true,
          key: result.key,
          removedFiles: result.removedFiles,
          setup: result.setup,
          config: publicLocalGpuView(currentConfig),
        })
      },
    },
    {
      name: 'local-gpu-controlnet',
      path: ROUTES.localGpuControlNet.path,
      method: [ROUTES.localGpuControlNet.method, ROUTES.localGpuControlNetAction.method],
      async handler(req, res) {
        // 结构控制总闸关闭时，权重状态查询与准备入口一并停用，
        // 避免面板隐藏后仍有后台接口在拉取 / 下载 2.5 GB 权重。
        if (LIMITS.controlEnabled !== true) {
          return sendError(
            res,
            404,
            'capability_missing',
            '结构控制（ControlNet）当前版本已暂时关闭',
          )
        }
        if (!setup || typeof setup.prepareControlNet !== 'function') {
          return sendError(res, 404, 'invalid_request', '当前运行模式不支持准备本机 ControlNet')
        }
        if (appConfig) await appConfig.whenReady()
        if (req.method === ROUTES.localGpuControlNet.method) {
          const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
          const state = await setup.snapshotControlNet(
            String(query.get('presetId') || '').trim(),
            String(query.get('variantId') || '').trim(),
          )
          const checked = await controlEditReadiness(state, String(query.get('presetId') || ''), String(query.get('variantId') || ''), query)
          return sendJson(res, 200, {
            ok: true,
            controlNet: checked,
            warmup: assetWarmup?.snapshot?.() ?? null,
          })
        }
        let body
        try {
          body = await readJsonBody(req, { maxBytes: 1024, strictObject: true })
        } catch (error) {
          return sendError(res, 400, 'invalid_body', error.message)
        }
        const action = typeof body.action === 'string' ? body.action.trim() : ''
        if (action === 'pause-warmup') {
          return sendJson(res, 200, { ok: true, warmup: assetWarmup?.pause?.() ?? null })
        }
        if (action === 'resume-warmup') {
          return sendJson(res, 200, { ok: true, warmup: assetWarmup?.resume?.() ?? null })
        }
        if (action === 'skip-warmup') {
          const id = typeof body.id === 'string' ? body.id.trim().slice(0, 80) : ''
          return sendJson(res, 200, { ok: true, warmup: assetWarmup?.skip?.(id) ?? null })
        }
        if (action === 'cancel') {
          const cancelled = setup.cancelControlNet?.() ?? false
          return sendJson(res, 200, { ok: true, cancelled, warmup: assetWarmup?.snapshot?.() ?? null })
        }
        try {
          const state = await setup.prepareControlNet(
            typeof body.presetId === 'string' ? body.presetId.trim().slice(0, 80) : '',
            typeof body.variantId === 'string' ? body.variantId.trim().slice(0, 80) : '',
            { priority: 'user' },
          )
          sendJson(res, 200, {
            ok: true,
            controlNet: state,
            warmup: assetWarmup?.snapshot?.() ?? null,
          })
        } catch (error) {
          sendError(
            res,
            503,
            'local_model_prepare_failed',
            String(error?.message ?? error).slice(0, 900),
          )
        }
      },
    },
  ]
}
