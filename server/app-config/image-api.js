/**
 * 商业生图 API 配置：非敏感字段归一与保存 patch。
 *
 * Key 不进入本模块的返回值；由 facade 写入 credentials/image-api.json。
 *
 * @module server/app-config/image-api
 */

import { IMAGE_API } from '../../shared/contract.js'
import {
  IMAGE_API_VENDOR_IDS,
  imageApiVendorOf,
  normalizeImageApiBaseUrl,
  parseCustomModelIds,
} from '../../shared/image-providers.js'
import { isPlainObject } from '../utils/object.js'
import { hasOwn } from './state.js'

/**
 * 商业生图 API 的非敏感配置（`compute.imageApi`）：只含 vendor / model / baseUrl。
 *
 * 读取时逐字段回退（未知服务商回到默认项；非法 Base URL 丢弃回默认端点），
 * 保证手改坏一个字段不会让设置页整体不可用。Key 从不进入这里。
 */
export function normalizeImageApiState(raw) {
  const value = isPlainObject(raw) ? raw : {}
  const vendorId = IMAGE_API_VENDOR_IDS.includes(value.vendor) ? value.vendor : IMAGE_API_VENDOR_IDS[0]
  const vendor = imageApiVendorOf(vendorId)
  const model = typeof value.model === 'string' ? value.model.trim().slice(0, IMAGE_API.modelMaxChars) : ''
  const baseRaw = typeof value.baseUrl === 'string' ? value.baseUrl.trim().slice(0, IMAGE_API.baseUrlMaxChars) : ''
  const allowInsecure = process.env.AIGC_STUDIO_IMAGE_API_DEV === '1'
  const baseUrl = baseRaw ? normalizeImageApiBaseUrl(baseRaw, { allowInsecure }) : ''
  const customModelRaw = typeof value.customModel === 'string'
    ? value.customModel.trim().slice(0, IMAGE_API.modelMaxChars)
    : vendorId === 'custom'
      ? model
      : ''
  const customBaseRaw = typeof value.customBaseUrl === 'string'
    ? value.customBaseUrl.trim().slice(0, IMAGE_API.baseUrlMaxChars)
    : vendorId === 'custom'
      ? baseRaw
      : ''
  const customBaseUrl = customBaseRaw ? normalizeImageApiBaseUrl(customBaseRaw, { allowInsecure }) : ''
  return {
    vendor: vendorId,
    model: model || vendor.models[0]?.id || '',
    baseUrl: baseUrl === null ? '' : baseUrl,
    customModel: customModelRaw,
    customBaseUrl: customBaseUrl === null ? '' : customBaseUrl,
  }
}

/** 凭据文件里的 Key 映射：只保留已登记服务商与非空字符串。 */
export function normalizeImageApiKeys(raw) {
  const value = isPlainObject(raw) ? raw : {}
  const keys = {}
  for (const id of IMAGE_API_VENDOR_IDS) {
    const item = value[id]
    if (typeof item === 'string' && item.trim()) keys[id] = item.trim().slice(0, IMAGE_API.apiKeyMaxChars)
  }
  return keys
}

/** 读取时把 `compute.imageApi` 归一；其它 compute 字段原样保留。 */
export function withNormalizedImageApi(compute) {
  const next = { ...compute }
  next.imageApi = normalizeImageApiState(next.imageApi)
  return next
}

/**
 * 合并保存商业生图 API 配置（M3.5 Phase A）。
 *
 * 校验与状态更新是纯函数；落盘、串行化与内存状态替换由 facade 负责。
 */
export function applyImageApiSettingsPatch({ current, keys = {}, patch, allowInsecure = false }) {
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'invalid_request', message: '生图 API 设置必须是 JSON 对象' }
  }
  const base = normalizeImageApiState(current)
  let vendorId = base.vendor
  let model = base.model
  let baseUrl = base.baseUrl
  let customModel = base.customModel
  let customBaseUrl = base.customBaseUrl
  let nextKeys = { ...keys }
  let configDirty = false
  let credentialsDirty = false

  if (hasOwn(patch, 'vendor')) {
    if (!IMAGE_API_VENDOR_IDS.includes(patch.vendor)) {
      return { ok: false, code: 'invalid_request', message: `vendor 必须是 ${IMAGE_API_VENDOR_IDS.join(' / ')} 之一` }
    }
    if (patch.vendor !== vendorId) {
      vendorId = patch.vendor
      if (vendorId === 'custom') {
        model = customModel
        baseUrl = customBaseUrl
      } else {
        // 换内置服务商时回落其首个模型（实际选模由顶栏模型胶囊决定）；保留 custom 配置不丢失。
        model = imageApiVendorOf(vendorId).models[0]?.id ?? ''
        baseUrl = ''
      }
      configDirty = true
    }
  }

  if (hasOwn(patch, 'model')) {
    if (typeof patch.model !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'model 必须是字符串' }
    }
    const value = patch.model.trim().slice(0, IMAGE_API.modelMaxChars)
    const vendor = imageApiVendorOf(vendorId)
    if (!value && !vendor.dynamicModel) {
      return { ok: false, code: 'invalid_request', message: 'model 不能为空' }
    }
    if (value !== model) {
      model = value
      configDirty = true
    }
    if (vendor.dynamicModel && value !== customModel) {
      customModel = value
      configDirty = true
    }
  }

  if (hasOwn(patch, 'baseUrl')) {
    if (typeof patch.baseUrl !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'baseUrl 必须是字符串' }
    }
    const raw = patch.baseUrl.trim().slice(0, IMAGE_API.baseUrlMaxChars)
    const normalized = raw
      ? normalizeImageApiBaseUrl(raw, { allowInsecure })
      : ''
    if (normalized === null) {
      return {
        ok: false,
        code: 'invalid_request',
        message: 'baseUrl 必须是 https://（开发态允许回环 http），且不能包含用户名/密码、查询串或片段',
      }
    }
    if (normalized !== baseUrl) {
      baseUrl = normalized
      configDirty = true
    }
    if (imageApiVendorOf(vendorId).dynamicModel && normalized !== customBaseUrl) {
      customBaseUrl = normalized
      configDirty = true
    }
  }

  // 自定义端点必须有端点与至少 1 个模型，否则「保存成功但永远调不通」。
  if (imageApiVendorOf(vendorId).dynamicModel) {
    if (!baseUrl) {
      return { ok: false, code: 'invalid_request', message: '自定义端点必须填写 Base URL' }
    }
    if (parseCustomModelIds(model).length === 0) {
      return { ok: false, code: 'invalid_request', message: '自定义端点必须填写至少一个模型 id' }
    }
  }

  if (patch.clearApiKey === true) {
    if (nextKeys[vendorId]) {
      delete nextKeys[vendorId]
      credentialsDirty = true
    }
  } else if (hasOwn(patch, 'apiKey')) {
    if (typeof patch.apiKey !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'apiKey 必须是字符串' }
    }
    const key = patch.apiKey.trim()
    if (key.length > IMAGE_API.apiKeyMaxChars) {
      return { ok: false, code: 'invalid_request', message: `apiKey 不能超过 ${IMAGE_API.apiKeyMaxChars} 字符` }
    }
    if (key && key !== nextKeys[vendorId]) {
      nextKeys[vendorId] = key
      credentialsDirty = true
    }
  }

  return {
    ok: true,
    value: { vendor: vendorId, model, baseUrl, customBaseUrl, customModel },
    keys: normalizeImageApiKeys(nextKeys),
    configDirty,
    credentialsDirty,
  }
}
