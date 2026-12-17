/**
 * 本机 GPU 算力来源（M3.4，Vulkan / stable-diffusion.cpp）。
 *
 * 与远程 Worker 的差异：
 *  - 没有用户填写地址：Host 自己拉起 `sd-server` + 协议桥，地址与 Token 都只在本进程内；
 *  - 断开时必须真正停进程（owned），否则 GUI 退出后 sd-server 会继续占显存；
 *  - 进程异常退出由 runtime 最多重启 2 次，`/health` 再把最终错误交给会话状态机。
 *
 * 配置读取（`<appConfig.root>/local-gpu.json` + 环境变量）见 `server/local-gpu/config.js`。
 *
 * @module server/providers/local-gpu
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { TIMEOUTS } from '../../shared/contract.js'
import { localGpuModelKeyOf } from '../../shared/local-gpu-assets.js'
import { createLogger } from '../log.js'
import { requestLogs } from '../remote.js'
import { createLocalGpuBridge, classifyLocalGpuFailure } from '../local-gpu/bridge.js'
import { localGpuSignatureOf, readLocalGpuConfig, resolveLocalGpuModel, saveLocalGpuConfig } from '../local-gpu/config.js'
import { localControlNetState } from '../local-gpu/controlnet.js'
import { ensureLocalLora } from '../local-gpu/loras.js'
import { ensureLocalPreviewTae } from '../local-gpu/preview-tae.js'
import { verifyLocalRuntimePlan } from '../local-gpu/plan.js'
import {
  getLocalGpuRuntime,
  localGpuClipOnCpuConfigured,
  nextOomTuning,
  resolveLocalGpuTuning,
} from '../local-gpu/runtime.js'
import { ProviderError } from './provider.js'
import { fetchWorkerHealth, workerHandleOf } from './worker-connection.js'

const execFileAsync = promisify(execFile)
const defaultLog = createLogger({ scope: 'local-gpu' })

/** 当前进程内已启动的本机服务；配置变化时整体替换。 */
let service = null
/** 每次服务整体替换 / 停止都递增，旧 transition 据此拒绝写回新实例。 */
let serviceGeneration = 0
/** 模型切换与 OOM 降档共用的一条 stop/start 串行链。 */
let transitionChain = Promise.resolve()
let switchPromise = null
let switchKey = ''

function serializeTransition(task) {
  const run = transitionChain.catch(() => {}).then(task)
  transitionChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function configErrorOf(result) {
  const detail = Array.isArray(result?.errors) && result.errors.length > 0
    ? result.errors.join('；')
    : '本机推理引擎尚未就绪，请先在设置中完成环境准备'
  const where = result?.configPath ? `（配置文件：${result.configPath}）` : ''
  return new ProviderError(
    classifyLocalGpuFailure(new Error(detail), 'worker_unreachable'),
    `本机 GPU 尚未就绪：${detail}${where}`,
  )
}

/** 查询 PID 对应的可执行文件名；查询失败返回空串（调用方必须按「无法确认」处理）。 */
export async function processExecutableName(pid) {
  const target = Number(pid)
  if (!Number.isInteger(target) || target <= 0) return ''
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'tasklist',
        ['/FI', `PID eq ${target}`, '/FO', 'CSV', '/NH'],
        { timeout: 5000, windowsHide: true, maxBuffer: 64 * 1024 },
      )
      const line = String(stdout ?? '').split(/\r?\n/).map((item) => item.trim()).find((item) => item.startsWith('"'))
      const match = line ? /^"([^"]+)"/.exec(line) : null
      return match ? match[1] : ''
    }
    try {
      return (await readFile(`/proc/${target}/comm`, 'utf8')).trim()
    } catch {
      const { stdout } = await execFileAsync('ps', ['-p', String(target), '-o', 'comm='], {
        timeout: 5000,
        maxBuffer: 64 * 1024,
      })
      return String(stdout ?? '').trim().split(/\s+/).pop() ?? ''
    }
  } catch {
    return ''
  }
}

async function killProcessTree(pid, { log = defaultLog } = {}) {
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 8000, windowsHide: true })
    return
  }
  process.kill(pid, 'SIGKILL')
}

export async function cleanupOrphan(statePath, { processNameOf = processExecutableName, kill = killProcessTree, log = defaultLog } = {}) {
  if (!statePath || !existsSync(statePath)) return false
  let state = null
  try {
    state = JSON.parse(await readFile(statePath, 'utf8'))
  } catch {
    await rm(statePath, { force: true }).catch(() => {})
    return false
  }
  const pid = Number(state?.pid)
  if (!Number.isInteger(pid) || pid <= 0) {
    await rm(statePath, { force: true }).catch(() => {})
    return false
  }
  try {
    process.kill(pid, 0)
  } catch {
    await rm(statePath, { force: true }).catch(() => {})
    return false
  }

  // PID 会被系统复用：必须先核对进程身份，绝不能对任意同号进程 taskkill /T /F。
  const fallbackName = process.platform === 'win32' ? 'sd-server.exe' : 'sd-server'
  const expected = basename(String(state?.executableName || state?.serverPath || fallbackName)).toLowerCase()
  const actual = String(await processNameOf(pid).catch(() => '') || '').trim().toLowerCase()
  const actualBase = actual ? basename(actual).toLowerCase() : ''
  if (!actualBase) {
    log?.warn?.(`跳过清理本机 GPU 遗留 PID=${pid}：无法确认进程身份`)
    await rm(statePath, { force: true }).catch(() => {})
    return false
  }
  if (actualBase !== expected) {
    log?.warn?.(`跳过清理本机 GPU 遗留 PID=${pid}：进程名 ${actualBase} != ${expected}`)
    await rm(statePath, { force: true }).catch(() => {})
    return false
  }
  try {
    await kill(pid, { log })
    log?.warn?.(`已清理上一次运行遗留的本机 GPU 进程 pid=${pid} executable=${actualBase}`)
  } catch (error) {
    log?.warn?.(`清理遗留本机 GPU 进程失败，保留状态文件待下次重试：${error?.message ?? error}`)
    return false
  }
  await rm(statePath, { force: true }).catch(() => {})
  return true
}

async function stopService() {
  serviceGeneration += 1
  switchPromise = null
  switchKey = ''
  const current = service
  service = null
  await transitionChain.catch(() => {})
  if (!current) return { ok: true }
  await current.bridge.stop().catch(() => {})
  await current.runtime.stop().catch(() => {})
  return { ok: true }
}

/**
 * 创建本机 GPU provider。
 *
 * @param {{ ctx?: object, log?: object, manager?: object, options?: object }} [input]
 */
export function createLocalGpuProvider({ ctx = null, log = defaultLog, manager = null, options = {} } = {}) {
  function readConfig() {
    if (typeof options.getLocalGpuConfig === 'function') {
      const live = options.getLocalGpuConfig()
      if (live && typeof live === 'object') return live
    }
    return readLocalGpuConfig({ root: options.configRoot ?? '', env: process.env })
  }

  function applyResolvedModel(baseConfig, resolved) {
    if (!resolved) return baseConfig
    const next = { ...baseConfig }
    for (const key of ['vaePath', 'llmPath', 'llmVisionPath', 'clipLPath', 'clipGPath', 't5xxlPath', 'tokenizerPath']) {
      if (resolved[key]) next[key] = resolved[key]
      else delete next[key]
    }
    next.modelPath = resolved.modelPath
    next.vaePath = resolved.vaePath || ''
    // ControlNet 不在普通模型切换中沿用：只有当前请求显式带 control 时才由
    // switchControlNet() 重新挂载，避免正常任务背着一份 2.5GB 控制权重。
    if (resolved.controlNetPath) next.controlNetPath = resolved.controlNetPath
    else delete next.controlNetPath
    if (resolved.taesdPath) next.taesdPath = resolved.taesdPath
    else delete next.taesdPath
    if (resolved.runtimeTuning) next.runtimeTuning = resolved.runtimeTuning
    else delete next.runtimeTuning
    next.loraDir = baseConfig.loraDir || (resolved.modelPath ? join(dirname(resolved.modelPath), 'loras') : '')
    next.splitDiffusion = Boolean(
      resolved.splitDiffusion
      || resolved.llmPath
      || resolved.clipLPath
      || resolved.clipGPath
      || resolved.t5xxlPath,
    )
    if (resolved.presetId) next.defaultPreset = resolved.presetId
    next.defaultVariantId = resolved.variantId || ''
    return next
  }

  async function resolvePreviewTae(resolved) {
    if (!resolved?.modelPath) return ''
    if (resolved.taesdPath) return resolved.taesdPath
    const modelsDir = dirname(resolved.modelPath)
    const ensure = typeof options.ensurePreviewTae === 'function' ? options.ensurePreviewTae : ensureLocalPreviewTae
    try {
      const prepared = await ensure(resolved.presetId || '', {
        modelsDir,
        variantId: resolved.variantId || '',
        hfToken: options.getHfToken?.() || '',
        log,
      })
      return typeof prepared === 'string' ? prepared : (prepared?.path || '')
    } catch (error) {
      log?.warn?.(`准备本机 TAE 预览解码器失败（忽略并降级为 proj）：${String(error?.message ?? error).slice(0, 300)}`)
      return ''
    }
  }

  async function performSwitch(resolvedModel, generation) {
    if (generation !== serviceGeneration || !service) return null
    const owner = service
    const taesdPath = await resolvePreviewTae(resolvedModel)
    const nextConfig = applyResolvedModel(owner.config, taesdPath ? { ...resolvedModel, taesdPath } : resolvedModel)
    if (
      owner.runtime
      && localGpuSignatureOf(owner.config) === localGpuSignatureOf(nextConfig)
      && owner.runtime.alive
    ) {
      return { runtime: owner.runtime, config: owner.config }
    }
    // 单进程串行切换：先真正结束旧进程，再拉起新模型，避免两份权重叠加占显存。
    await owner.runtime?.stop().catch(() => {})
    const nextRuntime = getLocalGpuRuntime(nextConfig, {
      log,
      statePath: owner.statePath,
      env: process.env,
    })
    await nextRuntime.start()
    if (generation !== serviceGeneration || service !== owner) {
      await nextRuntime.stop().catch(() => {})
      return null
    }
    owner.runtime = nextRuntime
    owner.config = nextConfig
    owner.signature = localGpuSignatureOf(nextConfig)
    log?.info?.(`local_gpu_model_switched model=${nextConfig.modelPath}`)
    return { runtime: nextRuntime, config: nextConfig }
  }

  async function switchRuntime(resolvedModel) {
    if (!service) return null
    const generation = serviceGeneration
    const targetKey = localGpuSignatureOf(applyResolvedModel(service.config, resolvedModel))
    if (switchPromise && switchKey === targetKey) return switchPromise
    const previous = switchPromise
    switchKey = targetKey
    const task = (async () => {
      if (previous) await previous.catch(() => {})
      return serializeTransition(() => performSwitch(resolvedModel, generation))
    })()
    switchPromise = task
    try {
      return await task
    } finally {
      if (switchPromise === task) {
        switchPromise = null
        switchKey = ''
      }
    }
  }

  /**
   * 按当前任务切换 sd-server 的 `--control-net`。
   *
   * `enabled=true` 时才下载 / 校验共享 ProMax 权重并重启进程；随后的普通任务会再次
   * 调本函数把路径清掉，保证「不用 ControlNet 的常规出图不挂控制权重」。
   */
  async function switchControlNet(enabled, resolvedModel = null) {
    if (!service) return null
    const generation = serviceGeneration
    const owner = service
    return serializeTransition(async () => {
      if (generation !== serviceGeneration || service !== owner) return null
      let controlNetPath = ''
      if (enabled === true) {
        const model = resolvedModel || resolveLocalGpuModel(
          readConfig().config,
          owner.config.defaultPreset,
          owner.config.defaultVariantId,
        )
        if (!model?.modelPath) throw new ProviderError('local_model_missing', 'ControlNet 需要先准备一个 SDXL 本机模型')
        const state = await localControlNetState(model.presetId || owner.config.defaultPreset, {
          modelsDir: dirname(model.modelPath),
          variantId: model.variantId || owner.config.defaultVariantId || '',
        })
        if (!state.ready) {
          throw new ProviderError(
            'local_model_missing',
            'SDXL ControlNet Union 权重尚未准备：请先在结构控制面板点「准备共享权重」后重试',
          )
        }
        controlNetPath = state.path
        if (!controlNetPath) throw new ProviderError('local_model_missing', 'SDXL ControlNet Union 权重不可用')
      }
      const nextConfig = { ...owner.config }
      if (controlNetPath) nextConfig.controlNetPath = controlNetPath
      else delete nextConfig.controlNetPath
      if (owner.runtime?.alive && localGpuSignatureOf(owner.config) === localGpuSignatureOf(nextConfig)) {
        return { runtime: owner.runtime, config: owner.config }
      }
      await owner.runtime?.stop().catch(() => {})
      const runtime = getLocalGpuRuntime(nextConfig, {
        log,
        statePath: owner.statePath,
        env: process.env,
      })
      await runtime.start()
      if (generation !== serviceGeneration || service !== owner) {
        await runtime.stop().catch(() => {})
        return null
      }
      owner.runtime = runtime
      owner.config = nextConfig
      owner.signature = localGpuSignatureOf(nextConfig)
      log?.info?.(
        `local_gpu_controlnet_switch enabled=${controlNetPath ? '1' : '0'} ` +
          `model=${nextConfig.modelPath} path=${controlNetPath || 'none'}`,
      )
      return { runtime, config: nextConfig }
    })
  }

  /**
   * 高分请求首次进入时把文本编码器固定到 CPU。`sd-server` 的后端分配只在
   * 模型加载阶段生效，因此沿用现有串行 stop/start，而不是给 img_gen 请求传伪参数。
   * 该模式在本次本机服务生命周期内保持，避免低分/高分来回重启。
   */
  async function switchHighResolutionClipOnCpu() {
    if (!service) return null
    const generation = serviceGeneration
    return serializeTransition(async () => {
      const owner = service
      if (generation !== serviceGeneration || service !== owner) return null
      if (localGpuClipOnCpuConfigured(owner.config)) {
        return { runtime: owner.runtime, config: owner.config }
      }
      const nextConfig = { ...owner.config, clipOnCpu: true }
      await owner.runtime?.stop().catch(() => {})
      const runtime = getLocalGpuRuntime(nextConfig, {
        log,
        statePath: owner.statePath,
        env: process.env,
      })
      await runtime.start()
      if (generation !== serviceGeneration || service !== owner) {
        await runtime.stop().catch(() => {})
        return null
      }
      owner.runtime = runtime
      owner.config = nextConfig
      owner.signature = localGpuSignatureOf(nextConfig)
      log?.info?.(`local_gpu_high_res_clip_on_cpu model=${nextConfig.modelPath}`)
      return { runtime, config: nextConfig }
    })
  }

  function oomTuningMessage(level) {
    if (level === 'vae-tiling') return '显存不足：已自动开启 VAE 分块并重试本机生成。'
    if (level === 'cpu-offload') return '显存不足：已自动切换 CPU offload 并重试本机生成。'
    return '显存不足：已自动切换磁盘换页并重试本机生成。'
  }

  async function persistRuntimeTuning(presetId, variantId, resolvedModel, tuning) {
    const currentConfigResult = readConfig()
    const root = options.configRoot
      || (currentConfigResult?.configPath ? dirname(currentConfigResult.configPath) : '')
    if (!root) return null
    const currentConfig = service?.config ?? currentConfigResult.config
    const key = localGpuModelKeyOf(
      presetId || currentConfig.defaultPreset || '',
      variantId || currentConfig.defaultVariantId || '',
    )
    const existingEntry = key && currentConfig.models?.[key] && typeof currentConfig.models[key] === 'object'
      ? currentConfig.models[key]
      : null
    const patch = existingEntry
      ? {
          models: {
            [key]: {
              ...existingEntry,
              modelPath: resolvedModel?.modelPath || existingEntry.modelPath,
              vaePath: resolvedModel?.vaePath || existingEntry.vaePath || '',
              runtimeTuning: tuning,
            },
          },
        }
      : { runtimeTuning: tuning }
    const saved = await saveLocalGpuConfig({ root, env: process.env, patch })
    if (!saved.ok) log?.warn?.(`保存本机 GPU OOM 降档覆盖失败（忽略）：${saved.message ?? saved.code ?? 'unknown'}`)
    return saved
  }

  /**
   * 单次 OOM 降档：VAE 分块 → CPU offload → 磁盘换页。
   * 先落盘覆盖，再重启 sd-server；调用方（bridge）保证每个任务只重试一次。
   */
  async function downgradeRuntime({ presetId = '', variantId = '', resolvedModel = null, error = null } = {}) {
    if (!service) return null
    const generation = serviceGeneration
    return serializeTransition(async () => {
      if (generation !== serviceGeneration || !service) return null
      const owner = service
      const currentTuning = owner.runtime?.tuning ?? resolveLocalGpuTuning({
        config: owner.config,
        hardware: owner.runtime?.hardware ?? {},
        budget: owner.runtime?.budget ?? null,
      })
      const next = nextOomTuning({
        paramsBackend: currentTuning.paramsBackend,
        vaeTiling: currentTuning.vaeTiling,
        offloadToCpu: currentTuning.offloadToCpu,
      })
      if (!next) return null
      const tuning = {
        ...next,
        source: 'oom-downgrade',
        message: oomTuningMessage(next.level),
        updatedAt: new Date().toISOString(),
      }
      await persistRuntimeTuning(presetId, variantId, resolvedModel, tuning)
      const nextConfig = { ...owner.config, runtimeTuning: tuning }
      await owner.runtime?.stop().catch(() => {})
      const runtime = getLocalGpuRuntime(nextConfig, {
        log,
        statePath: owner.statePath,
        env: process.env,
      })
      await runtime.start()
      if (generation !== serviceGeneration || service !== owner) {
        await runtime.stop().catch(() => {})
        return null
      }
      owner.runtime = runtime
      owner.config = nextConfig
      owner.signature = localGpuSignatureOf(nextConfig)
      log?.warn?.(
        `local_gpu_oom_downgrade presetId=${presetId || nextConfig.defaultPreset || 'default'} level=${next.level} ` +
          `params=${tuning.paramsBackend || 'auto'} offload=${tuning.offloadToCpu ? '1' : '0'} ` +
          `vaeTiling=${tuning.vaeTiling ? '1' : '0'} error=${String(error?.message ?? error ?? '').slice(0, 200)}`,
      )
      return { runtime, config: nextConfig, tuning }
    })
  }

  async function ensureService(presetId = '', variantId = '', binding = null) {
    const configResult = readConfig()
    if (!configResult?.ok) throw configErrorOf(configResult)
    const target = resolveLocalGpuModel(configResult.config, presetId, variantId)
    if (!target) {
      throw new ProviderError(
        'local_model_missing',
        '当前模型尚未下载。请打开顶栏模型卡下载本机模型后再启动。',
      )
    }
    const effectiveConfig = applyResolvedModel(configResult.config, target)
    if (service?.config?.clipOnCpu === true
      && effectiveConfig.modelPath === service.config.modelPath
      && effectiveConfig.defaultVariantId === service.config.defaultVariantId) {
      effectiveConfig.clipOnCpu = true
    }
    if (binding) await verifyLocalRuntimePlan(binding, effectiveConfig, target)
    const taesdPath = await resolvePreviewTae(target)
    if (taesdPath) effectiveConfig.taesdPath = taesdPath
    const signature = localGpuSignatureOf(effectiveConfig)
    if (service && service.signature === signature && service.runtime.alive) {
      return service
    }
    if (service) await stopService()
    await cleanupOrphan(configResult.statePath, { log })
    const runtime = getLocalGpuRuntime(effectiveConfig, {
      log,
      statePath: configResult.statePath,
      env: process.env,
    })
    await runtime.start()
    const bridge = createLocalGpuBridge({
      runtime,
      config: effectiveConfig,
      log,
      resolveModel: (id, variant) => resolveLocalGpuModel(readConfig().config, id, variant),
      onEnsureModel: (_id, resolved) => switchRuntime(resolved),
      onEnsureControlNet: (enabled, resolved) => switchControlNet(enabled, resolved),
      onEnsureClipOnCpu: () => switchHighResolutionClipOnCpu(),
      onOomDowngrade: (details) => downgradeRuntime(details),
      ensureLora: (lora, cfg) => ensureLocalLora(lora, {
        loraDir: cfg?.loraDir || (cfg?.modelPath ? join(dirname(cfg.modelPath), 'loras') : ''),
        hfToken: options.getHfToken?.() || '',
        civitaiApiKey: options.getCivitaiApiKey?.() || '',
        store: options.loraStore,
        log,
      }),
      onShutdown: () => {
        void stopService()
      },
    })
    const endpointUrl = await bridge.start()
    const health = await bridge.health()
    serviceGeneration += 1
    service = {
      signature,
      statePath: configResult.statePath,
      runtime,
      bridge,
      token: bridge.token,
      endpointUrl,
      config: effectiveConfig,
      health,
    }
    log?.info?.(
      `local_gpu_ready endpoint=${endpointUrl} pid=${runtime.pid} gpu=${runtime.gpu?.name ?? 'unknown'} ` +
        `model=${effectiveConfig.modelPath}`,
    )
    return service
  }

  return {
    id: 'local-gpu',
    kind: 'worker',
    label: '本机 GPU',
    sessionPolicy: Object.freeze({
      handlesShutdownInTeardown: true,
      restorePolicy: 'skip',
      workerLabel: '本机 GPU',
      unknownHealthErrorCode: 'sd_server_crash',
    }),
    owned: true,

    async provision(run, { onProgress = () => {}, presetId = '', variantId = '', runtimePlanBinding = null } = {}) {
      if (run && typeof run.isCurrent === 'function' && !run.isCurrent()) {
        throw new ProviderError('stale', '启动流程已作废')
      }
      onProgress({ phase: 'push', detail: '正在启动本机 sd-server' })
      let current
      try {
        current = await ensureService(presetId, variantId, runtimePlanBinding)
      } catch (error) {
        if (error instanceof ProviderError) throw error
        throw new ProviderError(
          classifyLocalGpuFailure(error, 'worker_unreachable'),
          `本机 GPU 启动失败：${String(error?.message ?? error).slice(0, 900)}`,
          { cause: error },
        )
      }
      if (run && typeof run.isCurrent === 'function' && !run.isCurrent()) {
        await stopService()
        throw new ProviderError('stale', '启动流程已作废')
      }
      const health = await current.bridge.health()
      current.health = health
      if (health.phase === 'error') {
        throw new ProviderError(classifyLocalGpuFailure(health.last_error, 'sd_server_crash'), `本机 GPU 处于错误状态：${String(health.last_error ?? '未知')}`)
      }
      manager?.applyHealthDetails?.(health)
      onProgress({ phase: 'push', detail: '本机 GPU 已就绪' })
      const handle = workerHandleOf(health, {
        endpointUrl: current.endpointUrl,
        provider: 'local-gpu',
        owned: true,
        workerId: `local-gpu-${current.runtime.pid ?? 'pending'}`,
      })
      return { handle, token: current.token }
    },

    async pollEndpoint() {
      const current = await ensureService()
      return { endpointUrl: current.endpointUrl }
    },

    async checkAlive(run, handle = {}) {
      const endpointUrl = handle.endpointUrl ?? service?.endpointUrl ?? ''
      const token = handle.token ?? run?.secret?.token ?? service?.token ?? ''
      if (!endpointUrl) return { alive: false, status: 'worker_unreachable', missing: false }
      try {
        const payload = await fetchWorkerHealth({ ctx, endpointUrl, token, timeoutMs: TIMEOUTS.remoteHealthMs })
        return { alive: true, status: payload?.phase ?? 'ready' }
      } catch (error) {
        return { alive: false, status: error?.code ?? 'worker_unreachable', missing: false }
      }
    },

    async keepAlive() {
      return { ok: true, detail: 'local-gpu: noop' }
    },

    /** 本机来源是 owned：断开即停进程；幂等。 */
    async teardown() {
      return stopService()
    },

    /** 应用重启后按状态文件清理上一次遗留的 sd-server，避免孤儿进程占显存。 */
    async cleanupPending() {
      const configResult = readConfig()
      if (!configResult?.statePath) return null
      return cleanupOrphan(configResult.statePath, { log })
    },

    /**
     * 本机进程没有远端 Token / endpoint，补清理靠 runtime 自己写的 `local-gpu-runtime.json`：
     * 下一次 `ensureService()` 会先按 pid 回收孤儿进程，不把本机路径塞进远端补清理记录
     * （那个文件的 normalizeRecord 只认 kaggle / colab 形状）。
     */
    buildPendingCleanupRecord() {
      return null
    },

    async readLogs(run, handle = {}, { since = 0 } = {}) {
      const endpointUrl = handle.endpointUrl ?? service?.endpointUrl ?? ''
      const token = handle.token ?? run?.secret?.token ?? service?.token ?? ''
      if (!endpointUrl) return null
      try {
        const payload = await requestLogs(endpointUrl, token, since, TIMEOUTS.remoteLogsMs, ctx)
        const lines = Array.isArray(payload?.lines) ? payload.lines.filter((line) => typeof line === 'string') : []
        return lines.length > 0 ? lines.join('\n') : null
      } catch {
        return null
      }
    },

    async attach(record = {}) {
      if (!record.endpointUrl) throw new ProviderError('worker_unreachable', '本机 GPU 记录缺少地址')
      const payload = await fetchWorkerHealth({
        ctx,
        endpointUrl: record.endpointUrl,
        token: record.token,
        timeoutMs: TIMEOUTS.remoteHealthMs,
      })
      return workerHandleOf(payload, {
        endpointUrl: record.endpointUrl,
        provider: 'local-gpu',
        owned: true,
        workerId: 'local-gpu',
      })
    },
  }
}

export function getActiveLocalGpuEndpoint() {
  const runtime = service?.runtime
  if (!runtime || !runtime.alive || !runtime.baseUrl) return null
  return runtime.baseUrl
}

export const __test = { cleanupOrphan, processExecutableName, stopService }

export default createLocalGpuProvider
