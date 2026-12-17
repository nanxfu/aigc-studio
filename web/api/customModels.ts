/**
 * 多源自定义底模管理 API（web/api/customModels.ts）。
 */

import { type ApiFailure, request, routePath } from '../api.ts'

function failureOf(result: Partial<ApiFailure> | null | undefined): ApiFailure {
  const status = result && Number.isFinite(Number(result.status)) ? Number(result.status) : 0
  return {
    ok: false,
    status,
    code: (result && result.code) || (status ? `http_${status}` : 'network'),
    message: (result && result.message) || '',
  }
}

export async function fetchCustomModels() {
  const result = await request(routePath('customModelsList'), { method: 'GET' })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    models: Array.isArray(result.data?.models) ? result.data.models : [],
  }
}

export async function inspectCustomModel(payload: { url?: string; path?: string }) {
  const result = await request(routePath('customModelsInspect'), {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    inspected: result.data?.inspected ?? null,
  }
}

export async function saveCustomModel(card: Record<string, unknown>) {
  const result = await request(routePath('customModelsSave'), {
    method: 'POST',
    body: JSON.stringify({ card }),
  })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    model: result.data?.model ?? null,
    models: Array.isArray(result.data?.models) ? result.data.models : [],
  }
}

export async function deleteCustomModel(payload: { id: string; deleteFiles?: boolean }) {
  const result = await request(routePath('customModelsDelete'), {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    removed: Boolean(result.data?.removed),
    models: Array.isArray(result.data?.models) ? result.data.models : [],
  }
}

export async function downloadCustomModel(id: string) {
  const result = await request(routePath('customModelsDownload'), {
    method: 'POST',
    body: JSON.stringify({ id }),
  })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    model: result.data?.model ?? null,
    models: Array.isArray(result.data?.models) ? result.data.models : [],
  }
}

export async function cancelCustomModelDownload(id?: string) {
  const result = await request(routePath('customModelsDownloadCancel'), {
    method: 'POST',
    body: JSON.stringify(id ? { id } : {}),
  })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    models: Array.isArray(result.data?.models) ? result.data.models : [],
  }
}
