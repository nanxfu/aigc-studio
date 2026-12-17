/**
 * 本机 GPU（Vulkan / stable-diffusion.cpp）配置。
 *
 * 配置刻意不放进工作区：同一台机器的二进制与 GGUF 权重不应随工作区切换重复安装。
 * 读取顺序：
 *  1. `<appConfig.root>/local-gpu.json`（可选，便于用户/设置页持久化）；
 *  2. `AIGC_STUDIO_LOCAL_GPU_*` 环境变量（覆盖文件，便于开发与排障）。
 *
 * 这里只做纯字段归一与路径判断，不启动进程、不探测硬件。
 *
 * @module server/local-gpu/config
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import {
  LOCAL_GPU_ENGINE_MARKER,
  LOCAL_GPU_MODEL_ASSETS,
  localGpuAssetOf,
  localGpuModelKeyOf,
  LOCAL_GPU_VARIANT_ASSETS,
  localGpuEngineOf,
} from '../../shared/local-gpu-assets.js'
import { customModelSharedRefs, isCustomModelPresetId } from '../../shared/custom-models.js'
import { isPlainObject } from '../utils/object.js'

const EXTRA_MODEL_PATH_KEYS = Object.freeze(['clipLPath', 'clipGPath', 't5xxlPath', 'llmPath', 'llmVisionPath', 'tokenizerPath'])
/** SDXL Union ProMax 是跨预设共享的可选控制权重，不参与模型完整性判定。 */
export const LOCAL_GPU_CONTROLNET_PATH_KEY = 'controlNetPath'
/** 变体内置加速/蒸馏 LoRA（如 MOSS 4-step LoRA），运行时挂载到 sd-server --lora-model-dir。 */
export const LOCAL_GPU_BUILTIN_LORA_PATH_KEY = 'builtinLoraPath'

export const LOCAL_GPU_CONFIG_FILE = 'local-gpu.json'
export const LOCAL_GPU_STATE_FILE = 'local-gpu-runtime.json'
const LOCAL_GPU_DEFAULT_PRESET = 'realvisxl-lightning'

/** 与 sd-cli 的 `--params-backend` 对齐；磁盘按需换入可避开低空闲内存机型。 */
export const LOCAL_GPU_PARAMS_BACKENDS = Object.freeze(['auto', 'disk', 'cpu'])

const DEFAULTS = Object.freeze({
  threads: 0,
  idleTimeoutSec: 300,
  paramsBackend: 'auto',
  vaeTiling: null,
  offloadToCpu: null,
  clipOnCpu: false,
  extraArgs: [],
})

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function resolvePath(value, baseDir) {
  const text = cleanString(value)
  if (!text) return ''
  return isAbsolute(text) ? resolve(text) : resolve(baseDir, text)
}

function normalizeInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function normalizeExtraArgs(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 32)
}

/**
 * OOM 自动降档后的持久化覆盖。只接受 sd-server 实际支持的三个开关，
 * 并保留一条给 UI 展示的短消息；`null` 表示清除。
 */
function normalizeRuntimeTuning(value) {
  if (!isPlainObject(value)) return null
  const out = {}
  if (['cpu', 'disk'].includes(value.paramsBackend)) out.paramsBackend = value.paramsBackend
  if (typeof value.vaeTiling === 'boolean') out.vaeTiling = value.vaeTiling
  if (typeof value.offloadToCpu === 'boolean') out.offloadToCpu = value.offloadToCpu
  const level = cleanString(value.level)
  if (level) out.level = level.slice(0, 40)
  const source = cleanString(value.source)
  if (source) out.source = source.slice(0, 40)
  const message = cleanString(value.message)
  if (message) out.message = message.slice(0, 400)
  const updatedAt = cleanString(value.updatedAt)
  if (updatedAt) out.updatedAt = updatedAt.slice(0, 40)
  return Object.keys(out).length > 0 ? out : null
}

function normalizeModelEntries(rawModels, baseDir) {
  if (!isPlainObject(rawModels)) return {}
  const out = {}
  for (const [rawId, entry] of Object.entries(rawModels)) {
    const id = cleanString(rawId)
    if (!id || !isPlainObject(entry)) continue
    const modelPath = resolvePath(entry.modelPath, baseDir)
    const vaePath = resolvePath(entry.vaePath, baseDir)
    if (!modelPath) continue
    const next = { modelPath, vaePath }
    for (const key of [...EXTRA_MODEL_PATH_KEYS, LOCAL_GPU_CONTROLNET_PATH_KEY, LOCAL_GPU_BUILTIN_LORA_PATH_KEY]) {
      const value = resolvePath(entry[key], baseDir)
      if (value) next[key] = value
    }
    const runtimeTuning = normalizeRuntimeTuning(entry.runtimeTuning)
    if (runtimeTuning) next.runtimeTuning = runtimeTuning
    out[id] = next
  }
  return out
}

/**
 * 归一配置对象。
 *
 * @param {object} raw 文件 / 环境变量合并后的原始对象
 * @param {{ baseDir?: string }} [options] 相对路径的基准目录（默认当前目录）
 * @returns {{ ok: boolean, config: object, errors: string[] }}
 */
export function normalizeLocalGpuConfig(raw, { baseDir = process.cwd() } = {}) {
  const source = isPlainObject(raw) ? raw : {}
  const errors = []
  const serverPath = resolvePath(source.serverPath, baseDir)
  let modelPath = resolvePath(source.modelPath, baseDir)
  let vaePath = resolvePath(source.vaePath, baseDir)
  const loraDir = resolvePath(source.loraDir, baseDir)
  const extraPaths = {}
  for (const key of EXTRA_MODEL_PATH_KEYS) {
    const resolved = resolvePath(source[key], baseDir)
    if (resolved) extraPaths[key] = resolved
  }
  const controlNetPath = resolvePath(source[LOCAL_GPU_CONTROLNET_PATH_KEY], baseDir)
  const builtinLoraPath = resolvePath(source[LOCAL_GPU_BUILTIN_LORA_PATH_KEY], baseDir)
  const models = normalizeModelEntries(source.models, baseDir)
  const defaultPreset = cleanString(source.defaultPreset)
  const defaultVariantId = cleanString(source.defaultVariantId)
  if (!modelPath) {
    const first = (defaultPreset && models[localGpuModelKeyOf(defaultPreset, defaultVariantId)])
      || models[LOCAL_GPU_DEFAULT_PRESET]
      || Object.values(models)[0]
      || null
    if (first) {
      modelPath = first.modelPath
      if (!vaePath) vaePath = first.vaePath
      for (const key of EXTRA_MODEL_PATH_KEYS) {
        if (!extraPaths[key] && first[key]) extraPaths[key] = first[key]
      }
    }
  }
  const paramsBackend = LOCAL_GPU_PARAMS_BACKENDS.includes(source.paramsBackend)
    ? source.paramsBackend
    : DEFAULTS.paramsBackend

  // 模型权重不再决定「本机 GPU 算力来源是否可用」：引擎就绪即可在设置/顶栏选中，
  // 具体模型按需从顶栏模型卡下载。这里只在用户显式配置了文件却不存在时报错。
  if (!serverPath && source.useBundledEngine !== true) errors.push('缺少 sd-server 可执行文件路径（serverPath / AIGC_STUDIO_LOCAL_GPU_SERVER）')
  if (serverPath && !existsSync(serverPath)) errors.push(`sd-server 不存在：${serverPath}`)
  if (modelPath && !existsSync(modelPath)) errors.push(`模型文件不存在：${modelPath}`)
  if (vaePath && !existsSync(vaePath)) errors.push(`VAE 文件不存在：${vaePath}`)
  for (const key of EXTRA_MODEL_PATH_KEYS) {
    if (extraPaths[key] && !existsSync(extraPaths[key])) errors.push(`模型组件 ${key} 不存在：${extraPaths[key]}`)
  }
  if (controlNetPath && !existsSync(controlNetPath)) {
    errors.push(`${LOCAL_GPU_CONTROLNET_PATH_KEY} 指向的文件不存在：${controlNetPath}`)
  }
  for (const [id, entry] of Object.entries(models)) {
    if (entry.modelPath && !existsSync(entry.modelPath)) errors.push(`模型 ${id} 文件不存在：${entry.modelPath}`)
    if (entry.vaePath && !existsSync(entry.vaePath)) errors.push(`模型 ${id} VAE 不存在：${entry.vaePath}`)
    for (const key of EXTRA_MODEL_PATH_KEYS) {
      if (entry[key] && !existsSync(entry[key])) errors.push(`模型 ${id} 组件 ${key} 不存在：${entry[key]}`)
    }
    if (entry[LOCAL_GPU_CONTROLNET_PATH_KEY] && !existsSync(entry[LOCAL_GPU_CONTROLNET_PATH_KEY])) {
      errors.push(`模型 ${id} ControlNet 不存在：${entry[LOCAL_GPU_CONTROLNET_PATH_KEY]}`)
    }
  }

  const defaultAsset = localGpuAssetOf(defaultPreset, defaultVariantId)
  const splitDiffusion = Boolean(
    source.splitDiffusion === true
    || defaultAsset?.splitDiffusion === true
    || Object.keys(extraPaths).length > 0,
  )

  const config = {
    serverPath,
    useBundledEngine: source.useBundledEngine === true,
    engineBackend: source.engineBackend === 'cuda' ? 'cuda' : 'vulkan',
    modelPath,
    vaePath,
    ...(loraDir ? { loraDir } : {}),
    ...(controlNetPath ? { [LOCAL_GPU_CONTROLNET_PATH_KEY]: controlNetPath } : {}),
    ...(builtinLoraPath ? { [LOCAL_GPU_BUILTIN_LORA_PATH_KEY]: builtinLoraPath } : {}),
    ...extraPaths,
    splitDiffusion,
    defaultPreset,
    defaultVariantId,
    models,
    threads: normalizeInt(source.threads, DEFAULTS.threads, 0, 128),
    idleTimeoutSec: normalizeInt(source.idleTimeoutSec, DEFAULTS.idleTimeoutSec, 60, 3600),
    paramsBackend,
    vaeTiling: typeof source.vaeTiling === 'boolean' ? source.vaeTiling : DEFAULTS.vaeTiling,
    offloadToCpu: typeof source.offloadToCpu === 'boolean' ? source.offloadToCpu : DEFAULTS.offloadToCpu,
    clipOnCpu: source.clipOnCpu === true,
    extraArgs: normalizeExtraArgs(source.extraArgs),
    runtimeTuning: normalizeRuntimeTuning(source.runtimeTuning),
    // 指向文件所在目录，方便排障面板展示；不是新的配置字段。
    baseDir: serverPath ? dirname(serverPath) : baseDir,
  }
  const marker = serverPath
    ? (() => {
        try {
          return readFileSync(join(dirname(serverPath), LOCAL_GPU_ENGINE_MARKER), 'utf8').trim()
        } catch {
          return ''
        }
      })()
    : ''
  const engineReady = Boolean(
    serverPath
    && existsSync(serverPath)
    && (!marker || marker === localGpuEngineOf(config.engineBackend).sha256),
  )
  return { ok: errors.length === 0 && engineReady, engineReady, config, errors }
}

/** 环境变量覆盖（只接受显式设置的键）。 */
function envOverrides(env) {
  const patch = {}
  if (cleanString(env.AIGC_STUDIO_LOCAL_GPU_SERVER)) patch.serverPath = env.AIGC_STUDIO_LOCAL_GPU_SERVER
  if (cleanString(env.AIGC_STUDIO_LOCAL_GPU_MODEL)) patch.modelPath = env.AIGC_STUDIO_LOCAL_GPU_MODEL
  if (cleanString(env.AIGC_STUDIO_LOCAL_GPU_VAE)) patch.vaePath = env.AIGC_STUDIO_LOCAL_GPU_VAE
  if (cleanString(env.AIGC_STUDIO_LOCAL_GPU_ENGINE)) patch.engineBackend = env.AIGC_STUDIO_LOCAL_GPU_ENGINE
  if (cleanString(env.AIGC_STUDIO_LOCAL_GPU_THREADS)) patch.threads = env.AIGC_STUDIO_LOCAL_GPU_THREADS
  if (cleanString(env.AIGC_STUDIO_LOCAL_GPU_IDLE_SEC)) patch.idleTimeoutSec = env.AIGC_STUDIO_LOCAL_GPU_IDLE_SEC
  if (cleanString(env.AIGC_STUDIO_LOCAL_GPU_PARAMS_BACKEND)) {
    patch.paramsBackend = env.AIGC_STUDIO_LOCAL_GPU_PARAMS_BACKEND
  }
  if (cleanString(env.AIGC_STUDIO_LOCAL_GPU_VAE_TILING)) {
    patch.vaeTiling = env.AIGC_STUDIO_LOCAL_GPU_VAE_TILING !== '0'
  }
  return patch
}

/**
 * 同步读取配置（provider 在构造 / provision 时需要同步 getter）。
 *
 * @param {{ root?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{
 *   ok: boolean, config: object, errors: string[], source: 'file+env'|'file'|'env'|'none',
 *   configPath: string, statePath: string,
 * }}
 */
export function readLocalGpuConfig({ root = '', env = process.env } = {}) {
  const configPath = root ? join(root, LOCAL_GPU_CONFIG_FILE) : ''
  const statePath = root ? join(root, LOCAL_GPU_STATE_FILE) : ''
  let fileConfig = null
  if (configPath && existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch (error) {
      return {
        ok: false,
        config: normalizeLocalGpuConfig({}, { baseDir: root }).config,
        errors: [`local-gpu.json 不是合法 JSON：${error?.message ?? error}`],
        source: 'file',
        configPath,
        statePath,
      }
    }
  }
  const envPatch = envOverrides(env)
  const merged = { ...(isPlainObject(fileConfig) ? fileConfig : {}), ...envPatch }
  const bundledDir = cleanString(env.AIGC_STUDIO_BUNDLED_SD_DIR)
  // 正式打包桌面端内置了 Vulkan 引擎：只要未被自定义路径或 CUDA 引擎覆盖，开箱即默认就绪，无需先点击一次准备写配置文件。
  if (bundledDir && !cleanString(merged.serverPath) && merged.engineBackend !== 'cuda' && merged.useBundledEngine !== false) {
    merged.useBundledEngine = true
    merged.serverPath = join(bundledDir, 'sd-server.exe')
  }
  const normalized = normalizeLocalGpuConfig(merged, { baseDir: root || process.cwd() })
  const hasFile = isPlainObject(fileConfig)
  const hasEnv = Object.keys(envPatch).length > 0
  return {
    ...normalized,
    source: hasFile && hasEnv ? 'file+env' : hasFile ? 'file' : hasEnv ? 'env' : 'none',
    overrideByEnv: hasEnv,
    configPath,
    statePath,
  }
}

let customModelPathResolver = null

/** 注册本机自定义底模路径解析器（供 bridge / setup 解析 `custom:<id>`）。 */
export function registerLocalCustomModelsResolver(fn) {
  customModelPathResolver = typeof fn === 'function' ? fn : null
}

function resolveSharedDepFile(ref, modelsDir) {
  if (!ref || !modelsDir) return ''
  const hashSuffix = ref.split('-').pop()?.toLowerCase() || ''
  for (const table of [LOCAL_GPU_MODEL_ASSETS, LOCAL_GPU_VARIANT_ASSETS]) {
    for (const asset of Object.values(table)) {
      for (const file of asset?.files ?? []) {
        if (hashSuffix && String(file.sha256 || '').toLowerCase().startsWith(hashSuffix)) {
          const candidate = join(modelsDir, file.file)
          if (existsSync(candidate)) return candidate
        }
      }
    }
  }
  return ''
}

/** 按 presetId 解析实际应加载的模型路径；未在 models 映射且非默认本地预设则返回 null。 */
export function resolveLocalGpuModel(config, presetId = '', variantId = '') {
  if (!config || typeof config !== 'object') return null
  const baseId = cleanString(presetId)
  if (isCustomModelPresetId(baseId) && customModelPathResolver) {
    const resolved = customModelPathResolver(baseId)
    if (!resolved?.modelPath || !existsSync(resolved.modelPath)) return null
    const extra = {}
    let vaePath = ''
    for (const dep of customModelSharedRefs(resolved.card)) {
      const depPath = resolveSharedDepFile(dep.ref, resolved.modelsDir)
      if (!depPath) continue
      if (dep.key === 'vaePath') vaePath = depPath
      else extra[dep.key] = depPath
    }
    return {
      presetId: baseId,
      variantId: '',
      modelPath: resolved.modelPath,
      vaePath,
      splitDiffusion: Boolean(resolved.card?.format === 'gguf' || resolved.card?.archetype !== 'sdxl' || Object.keys(extra).length > 0),
      ...extra,
    }
  }
  const requestedVariant = variantId || (!baseId ? config.defaultVariantId : '') || ''
  const id = localGpuModelKeyOf(baseId || config.defaultPreset, requestedVariant)
  const models = isPlainObject(config.models) ? config.models : {}
  if (id && models[id] && models[id].modelPath) {
    const entry = models[id]
    const asset = localGpuAssetOf(id)
    if (!existsSync(entry.modelPath)) return null
    if (entry.vaePath && !existsSync(entry.vaePath)) return null
    for (const key of EXTRA_MODEL_PATH_KEYS) {
      if (entry[key] && !existsSync(entry[key])) return null
    }
    if (entry[LOCAL_GPU_CONTROLNET_PATH_KEY] && !existsSync(entry[LOCAL_GPU_CONTROLNET_PATH_KEY])) return null
    if (entry[LOCAL_GPU_BUILTIN_LORA_PATH_KEY] && !existsSync(entry[LOCAL_GPU_BUILTIN_LORA_PATH_KEY])) return null
    if (asset?.files?.length) {
      const missingRequired = asset.files.some((file) => !entry[file.key] || !existsSync(entry[file.key]))
      if (missingRequired) return null
    }
    const extra = Object.fromEntries(
      [...EXTRA_MODEL_PATH_KEYS, LOCAL_GPU_CONTROLNET_PATH_KEY, LOCAL_GPU_BUILTIN_LORA_PATH_KEY]
        .filter((key) => entry[key])
        .map((key) => [key, entry[key]]),
    )
    return {
      presetId: id.split('::')[0], variantId: id.split('::')[1] || '',
      modelPath: entry.modelPath,
      vaePath: entry.vaePath || '',
      splitDiffusion: Boolean(asset?.splitDiffusion || Object.keys(extra).length > 0),
      ...(entry.runtimeTuning ? { runtimeTuning: entry.runtimeTuning } : {}),
      ...extra,
    }
  }
  if (id.includes('::')) return null
  if (config.defaultVariantId && (baseId || config.defaultPreset) === config.defaultPreset && !models[id]) return null
  if (!config.modelPath || !existsSync(config.modelPath)) return null
  const fallbackId = id || config.defaultPreset || LOCAL_GPU_DEFAULT_PRESET
  if (!id || id === (config.defaultPreset || LOCAL_GPU_DEFAULT_PRESET) || id === LOCAL_GPU_DEFAULT_PRESET) {
    const asset = localGpuAssetOf(fallbackId)
    const extra = Object.fromEntries(
      [...EXTRA_MODEL_PATH_KEYS, LOCAL_GPU_CONTROLNET_PATH_KEY, LOCAL_GPU_BUILTIN_LORA_PATH_KEY]
        .filter((key) => config[key])
        .map((key) => [key, config[key]]),
    )
    return {
      presetId: fallbackId,
      modelPath: config.modelPath,
      vaePath: config.vaePath || '',
      splitDiffusion: Boolean(config.splitDiffusion || asset?.splitDiffusion || Object.keys(extra).length > 0),
      ...(config.runtimeTuning ? { runtimeTuning: config.runtimeTuning } : {}),
      ...extra,
    }
  }
  return null
}

/** 生成 `/api/state` 与 `/api/local-gpu/config` 共用的脱敏配置视图。 */
export function publicLocalGpuView(result) {
  const config = result?.config ?? normalizeLocalGpuConfig({}).config
  const engineReady = Boolean(result?.engineReady ?? result?.ok)
  const modelStates = {}
  const runtimeTunings = {}
  const readyFiles = new Set()
  for (const [id, entry] of Object.entries(config.models ?? {})) {
    const modelAsset = localGpuAssetOf(id)
    const required = modelAsset?.files ?? [{ key: 'modelPath' }]
    const existing = []
    const ready = required.every((file) => {
      const path = entry[file.key]
      if (!path || !existsSync(path)) return false
      if (!file.file || basename(path) !== file.file || !Number.isFinite(Number(file.bytes))) {
        existing.push(basename(path))
        return true
      }
      try {
        const ok = statSync(path).size === Number(file.bytes)
        if (ok) existing.push(file.file)
        return ok
      } catch {
        return false
      }
    })
    const runtimeTuning = normalizeRuntimeTuning(entry.runtimeTuning)
    modelStates[id] = {
      ready,
      available: modelAsset?.available !== false,
      ...(runtimeTuning ? { runtimeTuning } : {}),
    }
    if (runtimeTuning) runtimeTunings[id] = runtimeTuning
    if (ready) {
      for (const name of existing) readyFiles.add(name)
    }
  }
  if (config.modelPath) {
    const defaultId = localGpuModelKeyOf(config.defaultPreset || LOCAL_GPU_DEFAULT_PRESET, config.defaultVariantId)
    if (!modelStates[defaultId]) {
      modelStates[defaultId] = { ready: existsSync(config.modelPath), available: true }
    }
    if (modelStates[defaultId]?.ready) {
      readyFiles.add(basename(config.modelPath))
      if (config.vaePath && existsSync(config.vaePath)) readyFiles.add(basename(config.vaePath))
    }
  }
  const configuredPresets = [...new Set(Object.entries(modelStates)
    .filter(([, state]) => state.ready)
    .map(([id]) => id.split('::')[0]))]
  const activeKey = localGpuModelKeyOf(config.defaultPreset || LOCAL_GPU_DEFAULT_PRESET, config.defaultVariantId)
  const activeEntry = isPlainObject(config.models?.[activeKey]) ? config.models[activeKey] : null
  const activeTuning = normalizeRuntimeTuning(
    activeEntry ? activeEntry.runtimeTuning : config.runtimeTuning,
  )
  if (activeTuning) runtimeTunings[activeKey] = activeTuning
  const availableAssets = Object.values({ ...LOCAL_GPU_MODEL_ASSETS, ...LOCAL_GPU_VARIANT_ASSETS })
    .filter((item) => item.available)
    .map((item) => ({
      id: item.id,
      label: item.label,
      bytes: item.bytes,
      minVramMb: item.minVramMb ?? null,
    }))
  return {
    ok: engineReady,
    configured: engineReady,
    engineReady,
    engineBackend: config.engineBackend === 'cuda' ? 'cuda' : 'vulkan',
    errors: Array.isArray(result?.errors) ? result.errors : [],
    source: result?.source ?? 'none',
    overrideByEnv: Boolean(result?.overrideByEnv),
    configPath: result?.configPath ?? '',
    serverPath: config.serverPath ?? '',
    useBundledEngine: config.useBundledEngine === true,
    modelPath: config.modelPath ?? '',
    vaePath: config.vaePath ?? '',
    modelName: config.modelPath ? basename(config.modelPath) : '',
    models: config.models ?? {},
    modelStates,
    readyFiles: [...readyFiles],
    configuredPresets,
    configuredModels: Object.keys(modelStates).filter((key) => modelStates[key].ready),
    defaultVariantId: config.defaultVariantId || '',
    availableAssets,
    paramsBackend: config.paramsBackend ?? DEFAULTS.paramsBackend,
    threads: config.threads ?? DEFAULTS.threads,
    idleTimeoutSec: config.idleTimeoutSec ?? DEFAULTS.idleTimeoutSec,
    vaeTiling: typeof config.vaeTiling === 'boolean' ? config.vaeTiling : null,
    offloadToCpu: typeof config.offloadToCpu === 'boolean' ? config.offloadToCpu : null,
    runtimeTuning: activeTuning
      ? { ...activeTuning, presetId: activeKey, resetSupported: true }
      : null,
    runtimeTunings,
  }
}

/**
 * 持久化保存 `<root>/local-gpu.json`（先校验结构再原子替换；允许保存正在填写的部分配置但会如实返回 ok/errors）。
 */
export async function saveLocalGpuConfig({ root = '', patch = {}, env = process.env, managed = false } = {}) {
  if (!root) {
    return { ok: false, code: 'invalid_request', message: '当前运行模式不支持写入 local-gpu.json' }
  }
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'invalid_request', message: '配置必须是 JSON 对象' }
  }
  const configPath = join(root, LOCAL_GPU_CONFIG_FILE)
  let currentFile = {}
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
      if (isPlainObject(parsed)) currentFile = parsed
    } catch {}
  }

  const next = { ...currentFile }
  if (Object.hasOwn(patch, 'serverPath')) {
    next.serverPath = cleanString(patch.serverPath)
    if (next.serverPath) next.useBundledEngine = false
    else if (env.AIGC_STUDIO_BUNDLED_SD_DIR) next.useBundledEngine = true
    else next.useBundledEngine = false
  }
  if (managed && env.AIGC_STUDIO_BUNDLED_SD_DIR && !cleanString(patch.serverPath)) {
    next.useBundledEngine = true
    delete next.serverPath
  }
  if (managed && env.AIGC_STUDIO_BUNDLED_SD_DIR && patch.modelPath && patch.defaultPreset === LOCAL_GPU_DEFAULT_PRESET) {
    next.models = {
      ...(isPlainObject(currentFile.models) ? currentFile.models : {}),
      [LOCAL_GPU_DEFAULT_PRESET]: {
        modelPath: cleanString(patch.modelPath),
        vaePath: cleanString(patch.vaePath),
      },
    }
  }
  if (Object.hasOwn(patch, 'serverPath') && !patch.serverPath && next.serverPath) {
    next.useBundledEngine = false
  }
  if (Object.hasOwn(patch, 'modelPath')) {
    next.modelPath = cleanString(patch.modelPath)
  }
  if (Object.hasOwn(patch, 'vaePath')) {
    next.vaePath = cleanString(patch.vaePath)
  }
  if (isPlainObject(next.models) &&
      (Object.hasOwn(patch, 'modelPath') || Object.hasOwn(patch, 'vaePath')) &&
      isPlainObject(next.models[LOCAL_GPU_DEFAULT_PRESET])) {
    if (!next.modelPath) {
      const models = { ...next.models }
      delete models[LOCAL_GPU_DEFAULT_PRESET]
      next.models = models
    } else {
      next.models = {
        ...next.models,
        [LOCAL_GPU_DEFAULT_PRESET]: {
          modelPath: next.modelPath,
          vaePath: next.vaePath || '',
        },
      }
    }
  }
  if (Object.hasOwn(patch, 'defaultPreset')) {
    if (next.defaultPreset !== cleanString(patch.defaultPreset) && !Object.hasOwn(patch, 'defaultVariantId')) delete next.defaultVariantId
    next.defaultPreset = cleanString(patch.defaultPreset)
  }
  if (Object.hasOwn(patch, 'defaultVariantId')) next.defaultVariantId = cleanString(patch.defaultVariantId)
  if (Object.hasOwn(patch, 'engineBackend')) {
    next.engineBackend = patch.engineBackend === 'cuda' ? 'cuda' : 'vulkan'
  }
  if (Object.hasOwn(patch, 'paramsBackend') && LOCAL_GPU_PARAMS_BACKENDS.includes(patch.paramsBackend)) {
    next.paramsBackend = patch.paramsBackend
  }
  if (Object.hasOwn(patch, 'threads')) {
    next.threads = normalizeInt(patch.threads, DEFAULTS.threads, 0, 128)
  }
  if (Object.hasOwn(patch, 'idleTimeoutSec')) {
    next.idleTimeoutSec = normalizeInt(patch.idleTimeoutSec, DEFAULTS.idleTimeoutSec, 60, 3600)
  }
  if (Object.hasOwn(patch, 'vaeTiling')) {
    if (typeof patch.vaeTiling === 'boolean') next.vaeTiling = patch.vaeTiling
    else delete next.vaeTiling
  }
  if (Object.hasOwn(patch, 'offloadToCpu')) {
    if (typeof patch.offloadToCpu === 'boolean') next.offloadToCpu = patch.offloadToCpu
    else delete next.offloadToCpu
  }
  if (Object.hasOwn(patch, LOCAL_GPU_CONTROLNET_PATH_KEY)) {
    if (cleanString(patch[LOCAL_GPU_CONTROLNET_PATH_KEY])) {
      next[LOCAL_GPU_CONTROLNET_PATH_KEY] = cleanString(patch[LOCAL_GPU_CONTROLNET_PATH_KEY])
    } else {
      delete next[LOCAL_GPU_CONTROLNET_PATH_KEY]
    }
  }
  if (Object.hasOwn(patch, 'runtimeTuning')) {
    const runtimeTuning = normalizeRuntimeTuning(patch.runtimeTuning)
    if (runtimeTuning) next.runtimeTuning = runtimeTuning
    else delete next.runtimeTuning
  }
  if (Object.hasOwn(patch, 'models') && isPlainObject(patch.models)) {
    const models = isPlainObject(next.models) ? { ...next.models } : {}
    for (const [rawId, entry] of Object.entries(patch.models)) {
      const id = cleanString(rawId)
      if (!id || !isPlainObject(entry)) continue
      const existing = isPlainObject(models[id]) ? models[id] : {}
      const mPath = cleanString(entry.modelPath) || cleanString(existing.modelPath)
      if (!mPath) continue
      const nextEntry = {
        ...existing,
        modelPath: mPath,
      }
      if (Object.hasOwn(entry, 'vaePath')) {
        if (cleanString(entry.vaePath)) nextEntry.vaePath = cleanString(entry.vaePath)
        else delete nextEntry.vaePath
      }
      for (const key of [...EXTRA_MODEL_PATH_KEYS, LOCAL_GPU_CONTROLNET_PATH_KEY, LOCAL_GPU_BUILTIN_LORA_PATH_KEY]) {
        if (!Object.hasOwn(entry, key)) continue
        if (cleanString(entry[key])) nextEntry[key] = cleanString(entry[key])
        else delete nextEntry[key]
      }
      if (Object.hasOwn(entry, 'runtimeTuning')) {
        const runtimeTuning = normalizeRuntimeTuning(entry.runtimeTuning)
        if (runtimeTuning) nextEntry.runtimeTuning = runtimeTuning
        else delete nextEntry.runtimeTuning
      }
      models[id] = nextEntry
    }
    next.models = models
  }
  if (isPlainObject(next.models) && next.defaultPreset && next.models[localGpuModelKeyOf(next.defaultPreset, next.defaultVariantId)]) {
    const activeEntry = next.models[localGpuModelKeyOf(next.defaultPreset, next.defaultVariantId)]
    next.modelPath = activeEntry.modelPath
    if (activeEntry.vaePath) next.vaePath = activeEntry.vaePath
    else delete next.vaePath
    for (const key of [...EXTRA_MODEL_PATH_KEYS, LOCAL_GPU_CONTROLNET_PATH_KEY, LOCAL_GPU_BUILTIN_LORA_PATH_KEY]) {
      if (activeEntry[key]) next[key] = activeEntry[key]
      else delete next[key]
    }
    const activeAsset = localGpuAssetOf(next.defaultPreset, next.defaultVariantId)
    next.splitDiffusion = Boolean(activeAsset?.splitDiffusion || EXTRA_MODEL_PATH_KEYS.some((key) => activeEntry[key]))
  }

  if (patch.resetRuntimeTuning === true) {
    const explicitPreset = cleanString(patch.presetId)
    const explicitVariant = cleanString(patch.variantId)
    const resetKey = localGpuModelKeyOf(
      explicitPreset || next.defaultPreset || LOCAL_GPU_DEFAULT_PRESET,
      explicitPreset ? explicitVariant : next.defaultVariantId,
    )
    if (resetKey && isPlainObject(next.models?.[resetKey])) {
      const models = { ...next.models }
      const entry = { ...models[resetKey] }
      delete entry.runtimeTuning
      models[resetKey] = entry
      next.models = models
    }
    if (!explicitPreset || resetKey === localGpuModelKeyOf(next.defaultPreset || LOCAL_GPU_DEFAULT_PRESET, next.defaultVariantId)) {
      delete next.runtimeTuning
    }
  }

  if (managed && env.AIGC_STUDIO_BUNDLED_SD_DIR && patch.defaultPreset === LOCAL_GPU_DEFAULT_PRESET && patch.modelPath && isPlainObject(next.models)) {
    next.models[LOCAL_GPU_DEFAULT_PRESET] = {
      modelPath: cleanString(patch.modelPath),
      ...(cleanString(patch.vaePath) ? { vaePath: cleanString(patch.vaePath) } : {}),
    }
  }

  await mkdir(root, { recursive: true })
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  await rename(tmpPath, configPath)
  return { ok: true, result: readLocalGpuConfig({ root, env }) }
}

/** 从 `<root>/local-gpu.json` 移除指定模型映射；若删掉的是默认绑定模型则切换到其余已配置模型或清空绑定。 */
export async function removeLocalGpuModelConfig({ root = '', key = '', env = process.env } = {}) {
  if (!root) {
    return { ok: false, code: 'invalid_request', message: '当前运行模式不支持写入 local-gpu.json' }
  }
  const targetKey = cleanString(key)
  if (!targetKey) {
    return { ok: false, code: 'invalid_request', message: '缺少要移除的模型标识' }
  }
  const configPath = join(root, LOCAL_GPU_CONFIG_FILE)
  let currentFile = {}
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
      if (isPlainObject(parsed)) currentFile = parsed
    } catch {}
  }
  const next = { ...currentFile }
  const models = isPlainObject(currentFile.models) ? { ...currentFile.models } : {}
  const removedEntry = isPlainObject(models[targetKey]) ? models[targetKey] : null
  delete models[targetKey]
  next.models = models

  const activeKey = next.defaultPreset ? localGpuModelKeyOf(next.defaultPreset, next.defaultVariantId) : ''
  const isRemovingActive = activeKey === targetKey
    || (removedEntry?.modelPath && next.modelPath && resolve(removedEntry.modelPath) === resolve(next.modelPath))
    || (!activeKey && targetKey === LOCAL_GPU_DEFAULT_PRESET)

  if (isRemovingActive) {
    const presetPrefix = next.defaultPreset ? `${next.defaultPreset}::` : ''
    const remainingKeys = Object.keys(models).filter((itemKey) => isPlainObject(models[itemKey]) && cleanString(models[itemKey].modelPath))
    const fallbackKey = remainingKeys.find((itemKey) => itemKey === next.defaultPreset || (presetPrefix && itemKey.startsWith(presetPrefix)))
      || remainingKeys[0]
      || ''
    if (fallbackKey) {
      const [fallbackPreset, fallbackVariant = ''] = fallbackKey.split('::')
      const entry = models[fallbackKey]
      next.defaultPreset = fallbackPreset
      next.defaultVariantId = fallbackVariant
      next.modelPath = cleanString(entry.modelPath)
      if (cleanString(entry.vaePath)) next.vaePath = cleanString(entry.vaePath)
      else delete next.vaePath
      for (const extraKey of EXTRA_MODEL_PATH_KEYS) {
        if (cleanString(entry[extraKey])) next[extraKey] = cleanString(entry[extraKey])
        else delete next[extraKey]
      }
      const fallbackAsset = localGpuAssetOf(fallbackPreset, fallbackVariant)
      next.splitDiffusion = Boolean(fallbackAsset?.splitDiffusion || EXTRA_MODEL_PATH_KEYS.some((extraKey) => cleanString(entry[extraKey])))
    } else {
      delete next.defaultPreset
      delete next.defaultVariantId
      delete next.modelPath
      delete next.vaePath
      for (const extraKey of [...EXTRA_MODEL_PATH_KEYS, LOCAL_GPU_CONTROLNET_PATH_KEY, LOCAL_GPU_BUILTIN_LORA_PATH_KEY]) delete next[extraKey]
      delete next.splitDiffusion
      delete next.runtimeTuning
    }
  }

  await mkdir(root, { recursive: true })
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  await rename(tmpPath, configPath)
  return { ok: true, result: readLocalGpuConfig({ root, env }) }
}

/** 供 provider 句柄 / 日志使用的稳定签名（不含任何凭据）。 */
export function localGpuSignatureOf(config) {
  return [
    config?.serverPath ?? '',
    config?.engineBackend ?? '',
    config?.splitDiffusion === true ? '1' : '0',
    config?.modelPath ?? '',
    config?.vaePath ?? '',
    config?.taesdPath ?? '',
    config?.loraDir ?? '',
    ...EXTRA_MODEL_PATH_KEYS.map((key) => config?.[key] ?? ''),
    config?.[LOCAL_GPU_CONTROLNET_PATH_KEY] ?? '',
    config?.paramsBackend ?? '',
    config?.threads ?? 0,
    config?.idleTimeoutSec ?? 0,
    config?.vaeTiling === true ? '1' : config?.vaeTiling === false ? '0' : 'auto',
    config?.offloadToCpu === true ? '1' : config?.offloadToCpu === false ? '0' : 'auto',
    config?.clipOnCpu === true ? '1' : '0',
    Array.isArray(config?.extraArgs) ? config.extraArgs.join('\u0000') : '',
    config?.runtimeTuning
      ? [
          config.runtimeTuning.paramsBackend ?? '',
          config.runtimeTuning.vaeTiling === true ? '1' : config.runtimeTuning.vaeTiling === false ? '0' : '',
          config.runtimeTuning.offloadToCpu === true ? '1' : '',
          config.runtimeTuning.level ?? '',
        ].join(',')
      : '',
  ].join('|')
}

