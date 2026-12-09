/**
 * 算力提供方（Kaggle / Colab / Worker / Salad / Vast）、LLM 模型列表、更新检查与本地性能账本接口。
 */

import { apiUrl, request, resourceFetch, routePath } from '../api.ts'
import { loginActionBody } from '../logic/kaggleLogin.js'
import { missingRoute, optionalRoutePath } from './core.ts'

function postLoginAction(routeName: string, action: string, code?: string) {
  const body = loginActionBody(action, code)
  if (!body) {
    return Promise.resolve({
      ok: false as const,
      status: 0,
      code: 'invalid_request',
      message: `未知的登录动作：${action}`,
    })
  }
  return request(routePath(routeName), { method: 'POST', body: JSON.stringify(body) })
}

export function fetchKaggleLogin() {
  return request(routePath('kaggleLogin'), { method: 'GET' })
}

export function kaggleLoginAction(action: string, code?: string) {
  return postLoginAction('kaggleLoginAction', action, code)
}

export function startKaggleLogin() {
  return kaggleLoginAction('start')
}

export function cancelKaggleLogin() {
  return kaggleLoginAction('cancel')
}

export function submitKaggleLoginCode(code: string) {
  return kaggleLoginAction('submit-code', code)
}

export function fetchColabLogin() {
  return request(routePath('colabLogin'), { method: 'GET' })
}

export function colabLoginAction(action: string, code?: string) {
  return postLoginAction('colabLoginAction', action, code)
}

export function startColabLogin() {
  return colabLoginAction('start')
}

export function cancelColabLogin() {
  return colabLoginAction('cancel')
}

export function submitColabLoginCode(code: string) {
  return colabLoginAction('submit-code', code)
}

export function fetchTracesSummary({
  range = '30d',
  provider = '',
  presetId = '',
}: { range?: string; provider?: string; presetId?: string } = {}) {
  const path = optionalRoutePath('tracesSummary')
  if (!path) return missingRoute('tracesSummary')
  const query = new URLSearchParams({ range })
  if (provider) query.set('provider', provider)
  if (presetId) query.set('presetId', presetId)
  return request(`${path}?${query.toString()}`, { method: 'GET' })
}

export function fetchTracesRuns({
  range = '30d',
  type = 'all',
  provider = '',
  presetId = '',
  status = '',
  limit = 50,
  offset = 0,
}: {
  range?: string
  type?: string
  provider?: string
  presetId?: string
  status?: string
  limit?: number
  offset?: number
} = {}) {
  const path = optionalRoutePath('tracesRuns')
  if (!path) return missingRoute('tracesRuns')
  const query = new URLSearchParams({ range, type, limit: String(limit), offset: String(offset) })
  if (provider) query.set('provider', provider)
  if (presetId) query.set('presetId', presetId)
  if (status) query.set('status', status)
  return request(`${path}?${query.toString()}`, { method: 'GET' })
}

export async function fetchTracesExport({
  format = 'json',
  range = 'all',
  provider = '',
}: { format?: string; range?: string; provider?: string } = {}) {
  const path = optionalRoutePath('tracesExport')
  if (!path) return missingRoute('tracesExport')
  const query = new URLSearchParams({ format, range })
  if (provider) query.set('provider', provider)
  try {
    const res = await resourceFetch(apiUrl(`${path}?${query.toString()}`), { method: 'GET' })
    if (!res.ok) {
      return { ok: false as const, status: res.status, code: `http_${res.status}`, message: `HTTP ${res.status}` }
    }
    const blob = await res.blob()
    const disposition = res.headers.get('content-disposition') ?? ''
    const match = /filename="([^"]+)"/.exec(disposition)
    return {
      ok: true as const,
      status: res.status,
      blob,
      filename: match?.[1] ? match[1] : `aigc-studio-traces.${format}`,
    }
  } catch (cause: unknown) {
    const err = cause as { message?: string } | null
    return { ok: false as const, status: 0, code: 'network', message: String(err?.message ?? cause) }
  }
}

export function clearTraces() {
  const path = optionalRoutePath('tracesClear')
  if (!path) return missingRoute('tracesClear')
  return request(path, { method: 'DELETE' })
}

export function probeWorker({ endpointUrl, token }: { endpointUrl?: string; token?: string } = {}) {
  const path = optionalRoutePath('workerProbe')
  if (!path) return missingRoute('workerProbe')
  const body: Record<string, string> = {}
  if (typeof endpointUrl === 'string' && endpointUrl.trim()) body.endpointUrl = endpointUrl.trim()
  if (typeof token === 'string' && token.trim()) body.token = token.trim()
  return request(path, { method: 'POST', body: JSON.stringify(body) })
}

export function probeSalad({ apiKey, org, project }: { apiKey?: string; org?: string; project?: string } = {}) {
  const path = optionalRoutePath('saladProbe')
  if (!path) return missingRoute('saladProbe')
  const body: Record<string, string> = {}
  if (typeof apiKey === 'string' && apiKey.trim()) body.apiKey = apiKey.trim()
  if (typeof org === 'string' && org.trim()) body.org = org.trim()
  if (typeof project === 'string' && project.trim()) body.project = project.trim()
  return request(path, { method: 'POST', body: JSON.stringify(body) })
}

export function checkUpdate() {
  const path = optionalRoutePath('updateCheck')
  if (!path) return missingRoute('updateCheck')
  return request(path, { method: 'POST' })
}

export function fetchLlmModels({
  provider,
  baseUrl,
  apiKey,
  showAll,
}: { provider?: string; baseUrl?: string; apiKey?: string; showAll?: boolean } = {}) {
  const path = optionalRoutePath('llmModels')
  if (!path) return missingRoute('llmModels')
  const body: Record<string, unknown> = { provider: typeof provider === 'string' ? provider : '' }
  if (typeof baseUrl === 'string' && baseUrl.trim()) body.baseUrl = baseUrl.trim()
  if (typeof apiKey === 'string' && apiKey.trim()) body.apiKey = apiKey.trim()
  if (showAll === true) body.showAll = true
  return request(path, { method: 'POST', body: JSON.stringify(body) })
}

export function previewVastHosts(input: Record<string, unknown> = {}) {
  const path = optionalRoutePath('vastPreview')
  if (!path) return missingRoute('vastPreview')
  const body: Record<string, unknown> = {}
  const strings = [
    'apiKey',
    'presetId',
    'variantId',
    'workloadId',
    'quantTier',
    'preference',
    'sessionMode',
    'preferredMachineId',
  ]
  for (const field of strings) {
    const val = input[field]
    if (typeof val === 'string' && val.trim()) body[field] = val.trim()
  }
  const numbers = ['maxHourlyBudget', 'minReliability', 'topK']
  for (const field of numbers) {
    const value = Number(input[field])
    if (Number.isFinite(value)) body[field] = value
  }
  return request(path, { method: 'POST', body: JSON.stringify(body) })
}

export function previewSaladGpus(input: Record<string, unknown> = {}) {
  const path = optionalRoutePath('saladPreview')
  if (!path) return missingRoute('saladPreview')
  const body: Record<string, unknown> = {}
  const strings = ['apiKey', 'org', 'presetId', 'variantId', 'tier', 'resolution']
  for (const field of strings) {
    const val = input[field]
    if (typeof val === 'string' && val.trim()) body[field] = val.trim()
  }
  if (Array.isArray(input.countryCodes)) {
    body.countryCodes = input.countryCodes
  }
  const numbers = ['durationSec', 'count']
  for (const field of numbers) {
    const value = Number(input[field])
    if (Number.isFinite(value)) body[field] = value
  }
  return request(path, { method: 'POST', body: JSON.stringify(body) })
}

export function syncCloudInventory(providers?: string[]) {
  const path = optionalRoutePath('cloudInventorySync')
  if (!path) return missingRoute('cloudInventorySync')
  const body = Array.isArray(providers) && providers.length > 0 ? { providers } : {}
  return request(path, { method: 'POST', body: JSON.stringify(body) })
}

export function destroyCloudResource(input: { provider?: string; resourceId?: string; all?: boolean }) {
  const path = optionalRoutePath('cloudInventoryDestroy')
  if (!path) return missingRoute('cloudInventoryDestroy')
  return request(path, { method: 'POST', body: JSON.stringify(input || {}) })
}
