/**
 * 私有 Worker 配置域：地址 / Token patch 的纯校验。
 *
 * @module server/app-config/worker
 */

import { isPlainObject } from '../utils/object.js'
import { normalizeWorkerEndpoint } from '../providers/worker-url.js'
import { hasOwn } from './state.js'

/** Worker Token 上限：防止手改 / 粘贴超大内容拖慢请求与日志。 */
export const WORKER_TOKEN_MAX_CHARS = 512

/**
 * 合并保存私有 Worker 连接配置（M3.1）。
 *
 * - `endpointUrl` 为空串表示清除；非空必须通过 worker-url 的 HTTPS / 凭据校验；
 * - `token` 非空才更新，空串表示保持不变；`clearToken: true` 显式清除。
 */
export function applyWorkerSettingsPatch({ endpointUrl = '', token = '', patch }) {
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'invalid_request', message: 'worker 设置必须是 JSON 对象' }
  }
  let nextEndpoint = endpointUrl
  let nextToken = token
  let configDirty = false
  let credentialsDirty = false

  if (hasOwn(patch, 'endpointUrl')) {
    if (typeof patch.endpointUrl !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'endpointUrl 必须是字符串' }
    }
    const raw = patch.endpointUrl.trim()
    if (!raw) {
      nextEndpoint = ''
    } else {
      const normalized = normalizeWorkerEndpoint(raw)
      if (!normalized.ok) return { ok: false, code: 'invalid_request', message: normalized.message }
      nextEndpoint = normalized.endpointUrl
    }
    if (nextEndpoint !== endpointUrl) configDirty = true
  }

  if (patch.clearToken === true) {
    if (token) {
      nextToken = ''
      credentialsDirty = true
    }
  } else if (hasOwn(patch, 'token')) {
    if (typeof patch.token !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'token 必须是字符串' }
    }
    const value = patch.token.trim()
    if (value.length > WORKER_TOKEN_MAX_CHARS) {
      return { ok: false, code: 'invalid_request', message: `Token 不能超过 ${WORKER_TOKEN_MAX_CHARS} 字符` }
    }
    if (value && value !== token) {
      nextToken = value
      credentialsDirty = true
    }
  }

  return { ok: true, endpointUrl: nextEndpoint, token: nextToken, configDirty, credentialsDirty }
}
