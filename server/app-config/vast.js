/**
 * Vast.ai 配置域：非敏感选机偏好归一与保存 patch。
 *
 * API Key 从不进入这里（走独立的加密凭据文件），`compute.vast` 只保存
 * 偏好 / 预算上限 / 会话模式 / 可靠性下限，供 Provider 与只读预览共用。
 *
 * @module server/app-config/vast
 */

import { VAST } from '../../shared/contract.js'
import { isPlainObject } from '../utils/object.js'
import { hasOwn } from './state.js'

function finiteOf(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

/**
 * Vast 的非敏感配置（`compute.vast`）：preference / maxHourlyBudget /
 * sessionMode / minReliability。非法值逐字段回退默认，避免手改坏配置后反复出错。
 */
export function normalizeVastState(raw) {
  const value = isPlainObject(raw) ? raw : {}
  const preference = VAST.preferenceIds.includes(value.preference)
    ? value.preference
    : VAST.defaultPreference
  const sessionMode = VAST.sessionModeIds.includes(value.sessionMode)
    ? value.sessionMode
    : VAST.defaultSessionMode
  const maxHourlyBudget = clamp(
    finiteOf(value.maxHourlyBudget, VAST.defaultMaxHourlyBudget),
    VAST.minHourlyBudget,
    VAST.maxHourlyBudget,
  )
  const minReliability = clamp(
    finiteOf(value.minReliability, VAST.defaultMinReliability),
    0.9,
    0.999,
  )
  return { preference, maxHourlyBudget, sessionMode, minReliability }
}

/** 读取时把 `compute.vast` 归一；不改变其它 compute 字段。 */
export function withNormalizedVast(compute) {
  const next = { ...compute }
  next.vast = normalizeVastState(next.vast)
  return next
}

/**
 * 合并保存 Vast 连接配置。
 *
 * - `preference`：budget / balanced / fast；
 * - `maxHourlyBudget`：$0.1–$10 / 小时（数字）；
 * - `sessionMode`：quick / standard / heavy；
 * - `minReliability`：0.9–0.999；
 * - `apiKey`：留空表示保持不变；`clearApiKey: true` 删除加密凭据。
 */
export function applyVastSettingsPatch({ current, apiKey = '', patch }) {
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'invalid_request', message: 'Vast 设置必须是 JSON 对象' }
  }
  const base = normalizeVastState(current)
  let next = { ...base }
  let nextApiKey = apiKey
  let configDirty = false
  let credentialsDirty = false

  if (hasOwn(patch, 'preference')) {
    if (!VAST.preferenceIds.includes(patch.preference)) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `preference 必须是 ${VAST.preferenceIds.join(' / ')} 之一`,
      }
    }
    if (patch.preference !== next.preference) {
      next.preference = patch.preference
      configDirty = true
    }
  }

  if (hasOwn(patch, 'sessionMode')) {
    if (!VAST.sessionModeIds.includes(patch.sessionMode)) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `sessionMode 必须是 ${VAST.sessionModeIds.join(' / ')} 之一`,
      }
    }
    if (patch.sessionMode !== next.sessionMode) {
      next.sessionMode = patch.sessionMode
      configDirty = true
    }
  }

  if (hasOwn(patch, 'maxHourlyBudget')) {
    if (typeof patch.maxHourlyBudget !== 'number' || !Number.isFinite(patch.maxHourlyBudget)) {
      return { ok: false, code: 'invalid_request', message: 'maxHourlyBudget 必须是数字' }
    }
    const value = clamp(patch.maxHourlyBudget, VAST.minHourlyBudget, VAST.maxHourlyBudget)
    if (value !== next.maxHourlyBudget) {
      next.maxHourlyBudget = value
      configDirty = true
    }
  }

  if (hasOwn(patch, 'minReliability')) {
    if (typeof patch.minReliability !== 'number' || !Number.isFinite(patch.minReliability)) {
      return { ok: false, code: 'invalid_request', message: 'minReliability 必须是数字' }
    }
    const value = clamp(patch.minReliability, 0.9, 0.999)
    if (value !== next.minReliability) {
      next.minReliability = value
      configDirty = true
    }
  }

  if (patch.clearApiKey === true) {
    if (apiKey) {
      nextApiKey = ''
      credentialsDirty = true
    }
  } else if (hasOwn(patch, 'apiKey')) {
    if (typeof patch.apiKey !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'apiKey 必须是字符串' }
    }
    const key = patch.apiKey.trim()
    if (key.length > VAST.apiKeyMaxChars) {
      return { ok: false, code: 'invalid_request', message: `apiKey 不能超过 ${VAST.apiKeyMaxChars} 字符` }
    }
    if (key && key !== apiKey) {
      nextApiKey = key
      credentialsDirty = true
    }
  }

  return {
    ok: true,
    value: next,
    apiKey: nextApiKey,
    configDirty,
    credentialsDirty,
  }
}
