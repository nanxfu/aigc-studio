/**
 * `app-config.json` 的默认形状与纯归一函数。
 *
 * 这里不读写磁盘，也不持有凭据；供 facade 与各配置域模块共用。
 *
 * @module server/app-config/state
 */

import { localModelById } from '../../shared/local-models.js'
import { UPDATE_SOURCES, normalizeMirrorUrl } from '../../shared/update-state.js'
import { PROVIDER_IDS, normalizeBaseUrl } from '../llm/config.js'
import { isPlainObject } from '../utils/object.js'
import { normalizeAbsolutePath } from './paths.js'

/** app-config.json 结构版本；未来不兼容变更时递增并在 load 里迁移。 */
export const APP_CONFIG_SCHEMA = 1
/** 最近工作区列表上限。 */
export const MAX_RECENT_WORKSPACES = 12

export const UI_LANGS = Object.freeze(['zh', 'en'])
export const UI_THEMES = Object.freeze(['light', 'dark', 'system'])
export const UI_SKINS = Object.freeze(['studio', 'warm-paper', 'safelight', 'archive'])

/** 可持久化到 app-config.compute 的 createApp config 覆盖项（白名单）。 */
export const COMPUTE_KEYS = Object.freeze([
  'accelerator',
  'idleTimeoutSec',
  'provider',
  'colabGpu',
  'colabHighRam',
  'kaggleTransport',
  'modelSource',
  'hfToken',
  'civitaiApiKey',
  'datasetSources',
  'localModels',
  'pipConstraints',
  'defaultPreset',
  'provisionTimeoutMinutes',
  'queueSlowMinutes',
  'queueStalledMinutes',
  'sessionWaitMinutes',
  'generateTimeoutSeconds',
  'fallbackTunnelCommand',
  'fallbackTunnelUrlRegex',
  'trustedTunnelDomains',
  'privateWorker',
  'imageApi',
  'salad',
  'vast',
])

/**
 * 更新配置的默认值（独立 `update` 段，不跟随工作区）。
 *
 * 历史包袱：`updateCheck` 曾经放在 `compute` 里；读取时一次性迁移到独立段。
 */
export const DEFAULT_UPDATE = Object.freeze({
  updateCheck: true,
  autoHotUpdate: true,
  updateSource: 'github',
  updateMirrorUrl: '',
})

export const DEFAULT_TELEMETRY = Object.freeze({
  enabled: true,
  installId: '',
})

/** 实验特性默认全部关闭；后续新增实验开关统一挂在此段下。 */
export const DEFAULT_EXPERIMENTAL = Object.freeze({
  sketchControl: false,
  spatial3dgs: false,
})

const TELEMETRY_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/
const REASONING_EFFORTS = Object.freeze(['', 'off', 'minimal', 'low', 'medium', 'high'])

export function hasOwn(value, key) {
  return  Object.hasOwn(value, key)
}

export function defaultState(defaultLang = 'zh') {
  const lang = UI_LANGS.includes(defaultLang) ? defaultLang : 'zh'
  return {
    schema: APP_CONFIG_SCHEMA,
    workspace: { current: null, recent: [] },
    ui: { lang, theme: 'system', skin: 'studio' },
    onboarding: { version: 1, status: 'pending' },
    llm: { provider: 'openai', baseUrl: '', model: '', reasoningEffort: '' },
    compute: {},
    update: { ...DEFAULT_UPDATE },
    telemetry: { ...DEFAULT_TELEMETRY },
    experimental: { ...DEFAULT_EXPERIMENTAL },
    localModelsDir: '',
    disabledLocalModels: [],
    autoWarmupAssets: true,
  }
}

export function normalizeDisabledLocalModels(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id) || !localModelById(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export function cloneState(current, overrides = {}) {
  return {
    schema: APP_CONFIG_SCHEMA,
    workspace: { current: current.workspace.current, recent: [...current.workspace.recent] },
    ui: { ...current.ui },
    onboarding: { ...current.onboarding },
    llm: { ...current.llm },
    compute: { ...current.compute },
    update: { ...current.update },
    telemetry: { ...current.telemetry },
    experimental: { ...DEFAULT_EXPERIMENTAL, ...(current.experimental || {}) },
    localModelsDir: current.localModelsDir || '',
    disabledLocalModels: [...(current.disabledLocalModels || [])],
    autoWarmupAssets: current.autoWarmupAssets !== false,
    ...overrides,
  }
}

/** 工作区状态：current 必须是绝对路径；recent 去重、限长、只留绝对路径。 */
export function normalizeWorkspaceState(raw) {
  const value = isPlainObject(raw) ? raw : {}
  const current = normalizeAbsolutePath(value.current)
  const recent = []
  if (Array.isArray(value.recent)) {
    for (const item of value.recent) {
      const path = normalizeAbsolutePath(item)
      if (!path || recent.includes(path)) continue
      recent.push(path)
      if (recent.length >= MAX_RECENT_WORKSPACES) break
    }
  }
  if (current && !recent.includes(current)) {
    recent.unshift(current)
    if (recent.length > MAX_RECENT_WORKSPACES) recent.length = MAX_RECENT_WORKSPACES
  }
  return { current, recent }
}

/** 界面设置：非法值逐字段回退默认。 */
export function normalizeUiState(raw, defaultLang = 'zh') {
  const value = isPlainObject(raw) ? raw : {}
  const fallbackLang = UI_LANGS.includes(defaultLang) ? defaultLang : 'zh'
  return {
    lang: UI_LANGS.includes(value.lang) ? value.lang : fallbackLang,
    theme: UI_THEMES.includes(value.theme) ? value.theme : 'system',
    skin: UI_SKINS.includes(value.skin) ? value.skin : 'studio',
  }
}

/** 遥测配置：默认开启；installId 只允许合法短标识符，缺失时由 load() 生成并落盘。 */
export function normalizeTelemetryState(raw) {
  const value = isPlainObject(raw) ? raw : {}
  const installId = typeof value.installId === 'string' && TELEMETRY_ID_RE.test(value.installId.trim())
    ? value.installId.trim()
    : ''
  return {
    enabled: typeof value.enabled === 'boolean' ? value.enabled : true,
    installId,
  }
}

/** 实验特性：默认全部关闭，非法值回退为 false。 */
export function normalizeExperimentalState(raw) {
  const value = isPlainObject(raw) ? raw : {}
  return {
    sketchControl: value.sketchControl === true,
    spatial3dgs: value.spatial3dgs === true,
  }
}

/**
 * LLM 非敏感字段：provider / baseUrl / model / reasoningEffort（apiKey 不在这里）。
 *
 * 这里存「用户实际填写的值」而不是预设补全值：空 baseUrl 落盘仍是空串，
 * 由调用侧（server/llm/config.js）在运行期回填预设默认地址。
 */
export function normalizeLlmStored(raw) {
  const value = isPlainObject(raw) ? raw : {}
  return {
    provider: PROVIDER_IDS.includes(value.provider) ? value.provider : 'openai',
    baseUrl: normalizeBaseUrl(value.baseUrl) ?? '',
    model: typeof value.model === 'string' ? value.model.trim().slice(0, 200) : '',
    reasoningEffort:
      typeof value.reasoningEffort === 'string' && REASONING_EFFORTS.includes(value.reasoningEffort.trim())
        ? value.reasoningEffort.trim()
        : '',
  }
}

/** 算力覆盖项：只保留白名单键，浅拷贝原值（深校验交给 settings / app.js 的既有逻辑）。 */
export function normalizeComputeState(raw) {
  if (!isPlainObject(raw)) return {}
  const value = {}
  for (const key of COMPUTE_KEYS) {
    if (!hasOwn(raw, key)) continue
    const item = raw[key]
    if (item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      value[key] = item
    } else if (Array.isArray(item)) {
      value[key] = item.filter((entry) => entry === null || ['string', 'number', 'boolean'].includes(typeof entry))
    } else if (isPlainObject(item)) {
      value[key] = { ...item }
    }
  }
  return value
}

/**
 * 更新配置：独立 `update` 段（规格 §3.5）。
 *
 * 读取时逐字段回退默认值；旧版把 `updateCheck` 写在 `compute` 里，这里做一次性迁移，
 * 迁移后以 `update.updateCheck` 为准（`compute` 不再保留该键）。
 */
export function normalizeUpdateSettings(raw, legacyUpdateCheck) {
  const value = isPlainObject(raw) ? raw : {}
  const fallbackSource = UPDATE_SOURCES.includes(value.updateSource) ? value.updateSource : DEFAULT_UPDATE.updateSource
  const mirror = normalizeMirrorUrl(value.updateMirrorUrl, {
    allowInsecure: process.env.AIGC_STUDIO_UPDATE_DEV === '1',
  })
  return {
    updateCheck: typeof value.updateCheck === 'boolean'
      ? value.updateCheck
      : typeof legacyUpdateCheck === 'boolean' ? legacyUpdateCheck : DEFAULT_UPDATE.updateCheck,
    autoHotUpdate: typeof value.autoHotUpdate === 'boolean'
      ? value.autoHotUpdate
      : DEFAULT_UPDATE.autoHotUpdate,
    updateSource: fallbackSource,
    updateMirrorUrl: mirror ?? '',
  }
}

/**
 * 校验并合并一次 update patch（POST /api/app-settings）。
 *
 * 与读取不同，显式提交的非法值必须报错，不能静默纠正。
 */
export function validateUpdatePatch(current, patch, options = {}) {
  if (!isPlainObject(patch)) return { ok: false, message: 'update 必须是 JSON 对象' }
  const next = { ...DEFAULT_UPDATE, ...(isPlainObject(current) ? current : {}) }
  if (hasOwn(patch, 'updateCheck')) {
    if (typeof patch.updateCheck !== 'boolean') {
      return { ok: false, message: 'updateCheck 必须是布尔值' }
    }
    next.updateCheck = patch.updateCheck
  }
  if (hasOwn(patch, 'autoHotUpdate')) {
    if (typeof patch.autoHotUpdate !== 'boolean') {
      return { ok: false, message: 'autoHotUpdate 必须是布尔值' }
    }
    next.autoHotUpdate = patch.autoHotUpdate
  }
  if (hasOwn(patch, 'updateSource')) {
    if (!UPDATE_SOURCES.includes(patch.updateSource)) {
      return { ok: false, message: `updateSource 必须是 ${UPDATE_SOURCES.join(' / ')} 之一` }
    }
    next.updateSource = patch.updateSource
  }
  if (hasOwn(patch, 'updateMirrorUrl')) {
    if (typeof patch.updateMirrorUrl !== 'string') {
      return { ok: false, message: 'updateMirrorUrl 必须是字符串' }
    }
    const normalized = normalizeMirrorUrl(patch.updateMirrorUrl, {
      allowInsecure: options.allowInsecure === true || process.env.AIGC_STUDIO_UPDATE_DEV === '1',
    })
    if (normalized === null) {
      return { ok: false, message: '更新镜像地址必须是 https://，且不能包含用户名/密码、查询串或片段' }
    }
    next.updateMirrorUrl = normalized
  }
  if (next.updateSource === 'custom' && !next.updateMirrorUrl) {
    return { ok: false, message: '使用自定义更新源时必须填写镜像地址' }
  }
  return { ok: true, value: next }
}
