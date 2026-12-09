/**
 * 作品库、导入、本机超分落盘、设置、界面态、对话历史与工作区接口。
 */

import { apiUrl, request, resourceFetch, routePath } from '../api.ts'
import { missingRoute, optionalRoutePath } from './core.ts'

export function fetchLibrary() {
  return request(routePath('library'), { method: 'GET' })
}

export function revealOutput() {
  return request(routePath('reveal'), { method: 'POST', body: JSON.stringify({}) })
}

export function favoriteImage(path: string, favorite: boolean) {
  return request(routePath('libraryFavorite'), {
    method: 'POST',
    body: JSON.stringify({ path, favorite }),
  })
}

export function deleteImages(paths: string[]) {
  return request(routePath('libraryDelete'), {
    method: 'POST',
    body: JSON.stringify({ paths }),
  })
}

export function updateLibraryCollections(payload?: Record<string, unknown>) {
  return request(routePath('libraryCollections'), {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  })
}

export async function exportLibraryZip(paths: string[], name?: string) {
  try {
    const res = await resourceFetch(apiUrl(routePath('libraryExport')), {
      method: 'POST',
      headers: {
        accept: 'application/zip',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ paths, name }),
    })
    if (!res.ok) {
      let envelope: { code?: string; message?: string } | null = null
      try {
        const payload = (await res.json()) as { error?: { code?: string; message?: string } }
        envelope = payload && payload.error ? payload.error : null
      } catch {
        envelope = null
      }
      return {
        ok: false as const,
        status: res.status,
        code: (envelope && envelope.code) || `http_${res.status}`,
        message: (envelope && envelope.message) || `HTTP ${res.status}`,
      }
    }
    const blob = await res.blob()
    const disposition = res.headers.get('content-disposition') || ''
    const matched = /filename="([^"]+)"/.exec(disposition)
    return {
      ok: true as const,
      status: res.status,
      blob,
      filename: matched?.[1] ? matched[1] : 'collection.zip',
    }
  } catch (cause: unknown) {
    const err = cause as { message?: string } | null
    return { ok: false as const, status: 0, code: 'network_error', message: String(err?.message ?? cause) }
  }
}

export function fetchSettings() {
  return request(routePath('settings'), { method: 'GET' })
}

export function saveSettings(payload?: Record<string, unknown>) {
  return request(routePath('settingsSave'), {
    method: 'POST',
    body: JSON.stringify(payload && typeof payload === 'object' ? payload : {}),
  })
}

export function fetchUiState() {
  return request(routePath('uiState'), { method: 'GET' })
}

export function saveUiState(patch?: Record<string, unknown>) {
  return request(routePath('uiStateSave'), {
    method: 'POST',
    body: JSON.stringify(patch && typeof patch === 'object' ? patch : {}),
  })
}

export function fetchChatHistory() {
  return request(routePath('chatHistory'), { method: 'GET' })
}

export function saveChatHistory(messages: unknown[]) {
  return request(routePath('chatHistorySave'), {
    method: 'POST',
    body: JSON.stringify({ messages: Array.isArray(messages) ? messages : [] }),
  })
}

export function importImageFile({
  data,
  name,
  purpose,
}: {
  data?: string
  name?: string
  /** `frame_ref`：隐藏参考帧（尾帧续写素材），不进历史 / 胶片条 / 画廊。 */
  purpose?: 'frame_ref'
} = {}) {
  const body: Record<string, unknown> = { data: typeof data === 'string' ? data : '' }
  const label = typeof name === 'string' ? name.trim() : ''
  if (label) body.name = label
  if (purpose === 'frame_ref') body.purpose = purpose
  return request(routePath('importFile'), { method: 'POST', body: JSON.stringify(body) })
}

export function saveLocalUpscale({
  blob,
  data,
  sourcePath,
  width,
  height,
  prompt,
  model,
  ep,
  elapsedMs,
}: {
  blob?: Blob | Uint8Array | null
  data?: string
  sourcePath?: string
  width?: number
  height?: number
  prompt?: string
  model?: string
  ep?: string
  elapsedMs?: number
} = {}) {
  const path = optionalRoutePath('localUpscaleSave')
  if (!path) return missingRoute('localUpscaleSave')
  if (blob && ((typeof Blob !== 'undefined' && blob instanceof Blob) || blob instanceof Uint8Array)) {
    const query = new URLSearchParams()
    if (typeof sourcePath === 'string' && sourcePath) query.set('sourcePath', sourcePath)
    if (Number.isFinite(Number(width))) query.set('width', String(Math.round(Number(width))))
    if (Number.isFinite(Number(height))) query.set('height', String(Math.round(Number(height))))
    if (typeof prompt === 'string' && prompt.trim()) query.set('prompt', prompt.trim().slice(0, 1200))
    if (typeof model === 'string' && model.trim()) query.set('model', model.trim().slice(0, 120))
    if (typeof ep === 'string' && ep.trim()) query.set('ep', ep.trim())
    if (Number.isFinite(Number(elapsedMs))) query.set('elapsedMs', String(Math.round(Number(elapsedMs))))
    const qs = query.toString()
    const contentType =
      blob instanceof Blob && blob.type && blob.type.startsWith('image/') ? blob.type : 'image/png'
    return request(qs ? `${path}?${qs}` : path, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: blob as BodyInit,
    })
  }
  return request(path, {
    method: 'POST',
    body: JSON.stringify({
      data: typeof data === 'string' ? data : '',
      sourcePath: typeof sourcePath === 'string' ? sourcePath : '',
      ...(Number.isFinite(Number(width)) ? { width: Number(width) } : {}),
      ...(Number.isFinite(Number(height)) ? { height: Number(height) } : {}),
      ...(typeof prompt === 'string' && prompt.trim() ? { prompt: prompt.trim() } : {}),
      ...(typeof model === 'string' && model.trim() ? { model: model.trim() } : {}),
      ...(typeof ep === 'string' && ep.trim() ? { ep: ep.trim() } : {}),
      ...(Number.isFinite(Number(elapsedMs)) ? { elapsedMs: Number(elapsedMs) } : {}),
    }),
  })
}

export function fetchWorkspace() {
  const path = optionalRoutePath('workspace')
  if (!path) return missingRoute('workspace')
  return request(path, { method: 'GET' })
}

export function switchWorkspace(workspacePath: string) {
  const target = optionalRoutePath('workspaceSwitch')
  if (!target) return missingRoute('workspaceSwitch')
  return request(target, {
    method: 'POST',
    body: JSON.stringify({ path: typeof workspacePath === 'string' ? workspacePath.trim() : '' }),
  })
}

export function fetchAppSettings() {
  const path = optionalRoutePath('appSettings')
  if (!path) return missingRoute('appSettings')
  return request(path, { method: 'GET' })
}

export function saveAppSettings(payload?: Record<string, unknown>) {
  const path = optionalRoutePath('appSettingsSave')
  if (!path) return missingRoute('appSettingsSave')
  return request(path, {
    method: 'POST',
    body: JSON.stringify(payload && typeof payload === 'object' ? payload : {}),
  })
}
