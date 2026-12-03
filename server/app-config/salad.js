/**
 * SaladCloud 配置域：非敏感字段归一与保存 patch。
 *
 * @module server/app-config/salad
 */

import { SALAD } from '../../shared/contract.js'
import { isPlainObject } from '../utils/object.js'
import { hasOwn } from './state.js'

/** Salad 组织 / 项目 id：转小写并为空或符合 API 约束；供读取时逐字段兜底。 */
function normalizeSaladId(value, pattern) {
  if (typeof value !== 'string') return ''
  const text = value.trim().toLowerCase()
  return text && pattern.test(text) ? text : ''
}

/**
 * SaladCloud 的非敏感配置（`compute.salad`）：org / project / tier。
 *
 * API Key 从不进入这里；未知档位回到默认 medium，空项目回到 default，
 * 非法 id 丢弃为空串，避免手改坏配置后启动阶段反复打 API。
 */
export function normalizeSaladState(raw) {
  const value = isPlainObject(raw) ? raw : {}
  return {
    org: normalizeSaladId(value.org, SALAD.orgPattern),
    project: normalizeSaladId(value.project, SALAD.projectPattern) || SALAD.defaultProject,
    tier: SALAD.tierIds.includes(value.tier) ? value.tier : SALAD.defaultTier,
  }
}

/** 读取时把 `compute.salad` 归一；不改变其它 compute 字段。 */
export function withNormalizedSalad(compute) {
  const next = { ...compute }
  next.salad = normalizeSaladState(next.salad)
  return next
}

/**
 * 合并保存 SaladCloud 连接配置。
 *
 * - `org` / `project`：小写字母开头，仅 a-z / 0-9 / -；project 留空回退 `default`；
 * - `tier`：high / medium / low / batch；
 * - `apiKey`：留空表示保持不变；`clearApiKey: true` 删除加密凭据。
 */
export function applySaladSettingsPatch({ current, apiKey = '', patch }) {
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'invalid_request', message: 'Salad 设置必须是 JSON 对象' }
  }
  const base = normalizeSaladState(current)
  let org = base.org
  let project = base.project
  let tier = base.tier
  let nextApiKey = apiKey
  let configDirty = false
  let credentialsDirty = false

  if (hasOwn(patch, 'org')) {
    if (typeof patch.org !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'org 必须是字符串' }
    }
    const value = patch.org.trim().toLowerCase()
    if (value && !SALAD.orgPattern.test(value)) {
      return { ok: false, code: 'invalid_request', message: 'org 只能包含小写字母、数字和连字符，且以字母开头' }
    }
    if (value !== org) {
      org = value
      configDirty = true
    }
  }

  if (hasOwn(patch, 'project')) {
    if (typeof patch.project !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'project 必须是字符串' }
    }
    const value = patch.project.trim().toLowerCase() || SALAD.defaultProject
    if (!SALAD.projectPattern.test(value)) {
      return { ok: false, code: 'invalid_request', message: 'project 只能包含小写字母、数字和连字符，且以字母开头' }
    }
    if (value !== project) {
      project = value
      configDirty = true
    }
  }

  if (hasOwn(patch, 'tier')) {
    if (!SALAD.tierIds.includes(patch.tier)) {
      return { ok: false, code: 'invalid_request', message: `tier 必须是 ${SALAD.tierIds.join(' / ')} 之一` }
    }
    if (patch.tier !== tier) {
      tier = patch.tier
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
    if (key.length > SALAD.apiKeyMaxChars) {
      return { ok: false, code: 'invalid_request', message: `apiKey 不能超过 ${SALAD.apiKeyMaxChars} 字符` }
    }
    if (key && key !== apiKey) {
      nextApiKey = key
      credentialsDirty = true
    }
  }

  return {
    ok: true,
    value: { org, project, tier },
    apiKey: nextApiKey,
    configDirty,
    credentialsDirty,
  }
}
