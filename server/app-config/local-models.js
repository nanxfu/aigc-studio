/**
 * 本机端侧模型配置域：启用开关与自定义目录的纯校验。
 *
 * @module server/app-config/local-models
 */

import { localModelById } from '../../shared/local-models.js'
import { normalizeAbsolutePath } from './paths.js'

/** 切换指定本机模型启用状态；返回新的停用列表与是否有变化。 */
export function applyLocalModelToggle(disabledLocalModels, id, enabled) {
  if (!localModelById(id)) {
    return { ok: false, code: 'invalid_request', message: `未知本机模型：${id}` }
  }
  if (typeof enabled !== 'boolean') {
    return { ok: false, code: 'invalid_request', message: 'enabled 必须是布尔值' }
  }
  const set = new Set(Array.isArray(disabledLocalModels) ? disabledLocalModels : [])
  if (enabled) set.delete(id)
  else set.add(id)
  const nextList = [...set]
  const prevList = Array.isArray(disabledLocalModels) ? disabledLocalModels : []
  return {
    ok: true,
    disabledLocalModels: nextList,
    changed: nextList.length !== prevList.length || nextList.some((value, index) => value !== prevList[index]),
  }
}

/** 归一自定义本机模型目录；空串表示恢复默认。目录创建由 facade 负责。 */
export function normalizeLocalModelsDir(rawDir) {
  if (typeof rawDir !== 'string') {
    return { ok: false, code: 'invalid_request', message: 'dir 必须是字符串' }
  }
  const trimmed = rawDir.trim()
  if (!trimmed) return { ok: true, dir: '' }
  const normalized = normalizeAbsolutePath(trimmed)
  if (!normalized) {
    return { ok: false, code: 'invalid_request', message: '本机模型目录必须是有效的绝对路径' }
  }
  return { ok: true, dir: normalized }
}
