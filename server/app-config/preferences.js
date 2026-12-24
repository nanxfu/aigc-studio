/**
 * 偏好配置域：界面 / 引导 / LLM 非敏感字段 / 更新 / 遥测的合并校验。
 *
 * 工作区切换由 WorkspaceManager 负责，本模块只产生下一份配置状态。
 *
 * @module server/app-config/preferences
 */

import { normalizeLlmPatch } from '../llm/config.js'
import { isPlainObject } from '../utils/object.js'
import {
  DEFAULT_EXPERIMENTAL,
  UI_LANGS,
  UI_SKINS,
  UI_THEMES,
  hasOwn,
  normalizeUiState,
  validateUpdatePatch,
} from './state.js'

/**
 * 合并保存界面 / LLM / 更新 / 遥测设置。
 *
 * @param {object} state 当前已归一的配置（调用方负责克隆）
 * @param {string} apiKey 当前 LLM Key
 * @param {object} patch
 */
export function applyPreferencesPatch(state, apiKey, patch) {
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'invalid_request', message: '设置必须是 JSON 对象' }
  }
  const next = state
  let nextApiKey = apiKey
  let configDirty = false
  let credentialsDirty = false

  if (hasOwn(patch, 'onboarding')) {
    if (!isPlainObject(patch.onboarding) || patch.onboarding.version !== 1
      || !['completed', 'skipped'].includes(patch.onboarding.status)) {
      return { ok: false, code: 'invalid_request', message: 'onboarding 必须包含 version: 1 和 completed / skipped 状态' }
    }
    next.onboarding = { version: 1, status: patch.onboarding.status }
    configDirty = true
  }

  if (hasOwn(patch, 'ui')) {
    if (!isPlainObject(patch.ui)) {
      return { ok: false, code: 'invalid_request', message: 'ui 必须是 JSON 对象' }
    }
    // 与 server/settings.js 的口径一致：显式提交的非法值返回 invalid_request，不静默纠正。
    if (hasOwn(patch.ui, 'lang') && !UI_LANGS.includes(patch.ui.lang)) {
      return { ok: false, code: 'invalid_request', message: `lang 必须是 ${UI_LANGS.join(' / ')} 之一` }
    }
    if (hasOwn(patch.ui, 'theme') && !UI_THEMES.includes(patch.ui.theme)) {
      return { ok: false, code: 'invalid_request', message: `theme 必须是 ${UI_THEMES.join(' / ')} 之一` }
    }
    if (hasOwn(patch.ui, 'skin') && !UI_SKINS.includes(patch.ui.skin)) {
      return { ok: false, code: 'invalid_request', message: `skin 必须是 ${UI_SKINS.join(' / ')} 之一` }
    }
    const ui = normalizeUiState({ ...next.ui, ...patch.ui })
    if (ui.lang !== next.ui.lang || ui.theme !== next.ui.theme || ui.skin !== next.ui.skin) {
      next.ui = ui
      configDirty = true
    }
  }

  if (hasOwn(patch, 'llm')) {
    if (!isPlainObject(patch.llm)) {
      return { ok: false, code: 'invalid_request', message: 'llm 必须是 JSON 对象' }
    }
    const clear = patch.clearLlmApiKey === true || patch.llm.clearLlmApiKey === true
    const normalized = normalizeLlmPatch({ ...patch.llm, ...(clear ? { clearLlmApiKey: true } : {}) })
    if (!normalized.ok) return { ok: false, code: 'invalid_request', message: normalized.message }
    for (const field of ['provider', 'baseUrl', 'model', 'reasoningEffort']) {
      if (hasOwn(normalized.value, field) && normalized.value[field] !== next.llm[field]) {
        next.llm[field] = normalized.value[field]
        configDirty = true
      }
    }
    if (hasOwn(normalized.value, 'apiKey') && normalized.value.apiKey !== nextApiKey) {
      nextApiKey = normalized.value.apiKey
      credentialsDirty = true
    }
  }

  // 顶层 clearLlmApiKey 与 llm.clearLlmApiKey 等价，且优先于同请求里的 apiKey。
  if (patch.clearLlmApiKey === true && nextApiKey !== '') {
    nextApiKey = ''
    credentialsDirty = true
  }

  // 更新配置：独立段，安装包 / 便携版 / 浏览器态统一走这里，不跟随工作区。
  if (hasOwn(patch, 'update')) {
    const validated = validateUpdatePatch(next.update, patch.update)
    if (!validated.ok) {
      return { ok: false, code: 'invalid_request', message: validated.message }
    }
    for (const field of ['updateCheck', 'autoHotUpdate', 'updateSource', 'updateMirrorUrl']) {
      if (validated.value[field] !== next.update[field]) {
        next.update[field] = validated.value[field]
        configDirty = true
      }
    }
  }

  if (hasOwn(patch, 'telemetry')) {
    if (!isPlainObject(patch.telemetry)) {
      return { ok: false, code: 'invalid_request', message: 'telemetry 必须是 JSON 对象' }
    }
    if (hasOwn(patch.telemetry, 'enabled')) {
      if (typeof patch.telemetry.enabled !== 'boolean') {
        return { ok: false, code: 'invalid_request', message: 'telemetry.enabled 必须是布尔值' }
      }
      if (patch.telemetry.enabled !== next.telemetry.enabled) {
        next.telemetry = { ...next.telemetry, enabled: patch.telemetry.enabled }
        configDirty = true
      }
    }
  }

  if (hasOwn(patch, 'experimental')) {
    if (!isPlainObject(patch.experimental)) {
      return { ok: false, code: 'invalid_request', message: 'experimental 必须是 JSON 对象' }
    }
    const currentExp = { ...DEFAULT_EXPERIMENTAL, ...(isPlainObject(next.experimental) ? next.experimental : {}) }
    const nextExp = { ...currentExp }
    let expDirty = false
    for (const key of ['sketchControl', 'spatial3dgs']) {
      if (!hasOwn(patch.experimental, key)) continue
      if (typeof patch.experimental[key] !== 'boolean') {
        return { ok: false, code: 'invalid_request', message: `experimental.${key} 必须是布尔值` }
      }
      if (patch.experimental[key] !== nextExp[key]) {
        nextExp[key] = patch.experimental[key]
        expDirty = true
      }
    }
    if (expDirty) {
      next.experimental = nextExp
      configDirty = true
    }
  }

  if (hasOwn(patch, 'autoWarmupAssets')) {
    if (typeof patch.autoWarmupAssets !== 'boolean') {
      return { ok: false, code: 'invalid_request', message: 'autoWarmupAssets 必须是布尔值' }
    }
    if (patch.autoWarmupAssets !== (next.autoWarmupAssets !== false)) {
      next.autoWarmupAssets = patch.autoWarmupAssets
      configDirty = true
    }
  }

  return { ok: true, next, nextApiKey, configDirty, credentialsDirty }
}
