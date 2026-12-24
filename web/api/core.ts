/**
 * 核心 Host 资源访问：状态、日志、历史/版本树、会话、任务队列、探测、提示词与标签。
 */

import { LIMITS } from '../../shared/contract.js'
import { type ApiResult, apiUrl, request, routePath } from '../api.ts'

export function optionalRoutePath(name: string): string {
  try {
    return routePath(name)
  } catch {
    return ''
  }
}

export function missingRoute(name: string): Promise<ApiResult<never>> {
  return Promise.resolve({ ok: false, status: 0, code: 'route_missing', message: `缺少路由：${name}` })
}

export function fetchState() {
  return request(routePath('state'), { method: 'GET' })
}

export function refreshImageModels() {
  return request(routePath('imageModelsRefresh'), { method: 'POST' })
}

export function fetchLogs(since = 0) {
  const cursor = Number.isFinite(Number(since)) && Number(since) > 0 ? Math.floor(Number(since)) : 0
  return request(`${routePath('logs')}?since=${cursor}`, { method: 'GET' })
}

export function fetchHistory(limit: number = LIMITS.history.pageSize, offset = 0) {
  const size =
    Number.isFinite(Number(limit)) && Number(limit) > 0
      ? Math.min(LIMITS.history.maxLimit, Math.floor(Number(limit)))
      : LIMITS.history.pageSize
  const start = Number.isFinite(Number(offset)) && Number(offset) > 0 ? Math.floor(Number(offset)) : 0
  return request(`${routePath('history')}?limit=${size}&offset=${start}`, { method: 'GET' })
}

export function fetchHistoryTree(root: string, limit: number = LIMITS.history.pageSize) {
  const value = typeof root === 'string' ? root.trim() : ''
  if (!value) {
    return Promise.resolve({ ok: false as const, status: 0, code: 'invalid_request', message: 'root 不能为空' })
  }
  const size =
    Number.isFinite(Number(limit)) && Number(limit) > 0
      ? Math.min(LIMITS.history.maxLimit, Math.floor(Number(limit)))
      : LIMITS.history.pageSize
  return request(`${routePath('historyTree')}?root=${encodeURIComponent(value)}&limit=${size}`, {
    method: 'GET',
  })
}

export function startSession(
  presetId: string,
  options: { provider?: string; forceNew?: boolean; replace?: boolean; variantId?: string } = {},
) {
  const body: Record<string, unknown> = { presetId }
  if (options.provider) body.provider = options.provider
  if (options.forceNew === true) body.forceNew = true
  if (options.replace === true) body.replace = true
  const variantId = typeof options.variantId === 'string' ? options.variantId.trim() : ''
  if (variantId) body.variantId = variantId
  return request(routePath('sessionStart'), { method: 'POST', body: JSON.stringify(body) })
}

export function stopSession(options?: { lane?: 'remote-gpu' | 'local-gpu' | 'all' }) {
  const lane = options?.lane
  if (lane) {
    return request(routePath('sessionStop'), { method: 'POST', body: JSON.stringify({ lane }) })
  }
  return request(routePath('sessionStop'), { method: 'POST' })
}

export function submitGenerate(body: Record<string, unknown>) {
  return request(routePath('generate'), { method: 'POST', body: JSON.stringify(body) })
}

export function cancelJob(id: string) {
  return request(routePath('jobCancel'), { method: 'POST', body: JSON.stringify({ id }) })
}

/**
 * 单个任务快照：`GET /api/job?id=<jobId>`。
 *
 * 流水线里 GPU 算子只入队就返回 jobId，产物路径要等任务结束才存在；
 * 需要把它接到下一步的调用方（多步 GPU 链）靠这个接口取 `output.images[0].path`。
 */
export function fetchJob(id: string) {
  const target = optionalRoutePath('job')
  if (!target) return missingRoute('job')
  const value = typeof id === 'string' ? id.trim() : ''
  if (!value) {
    return Promise.resolve({
      ok: false as const,
      status: 0,
      code: 'invalid_request',
      message: 'id 不能为空',
    })
  }
  return request(`${target}?id=${encodeURIComponent(value)}`, { method: 'GET' })
}

export function controlQueue(body: Record<string, unknown>) {
  return request(routePath('queueControl'), { method: 'POST', body: JSON.stringify(body) })
}

export function reorderJob(body: Record<string, unknown>) {
  return request(routePath('jobReorder'), { method: 'POST', body: JSON.stringify(body) })
}

export function retryJob(id: string, remainingOnly = true) {
  return request(routePath('jobRetry'), {
    method: 'POST',
    body: JSON.stringify({ id, remainingOnly }),
  })
}

export function recoverQueue(action: string) {
  return request(routePath('queueRecovery'), { method: 'POST', body: JSON.stringify({ action }) })
}

export function jobGroupAction(groupId: string, action: string) {
  return request(routePath('jobGroupAction'), {
    method: 'POST',
    body: JSON.stringify({ groupId, action }),
  })
}

export function runProbe(signal?: AbortSignal) {
  return request(routePath('probe'), { method: 'POST', ...(signal ? { signal } : {}) })
}

export function previewRuntimePlan(body?: Record<string, unknown>, signal?: AbortSignal) {
  return request(routePath('runtimePlanPreview'), {
    method: 'POST',
    ...(signal ? { signal } : {}),
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })
}

export function enhancePromptRequest({
  prompt,
  presetId,
  locale,
  mode,
  cfg,
  action,
  tweaks,
  firstFramePath,
  lastFramePath,
}: {
  prompt?: string
  presetId?: string
  locale?: string
  mode?: string
  cfg?: number | string | null
  action?: string
  tweaks?: unknown[]
  firstFramePath?: string
  lastFramePath?: string
} = {}) {
  const body: Record<string, unknown> = { prompt, presetId, locale }
  if (typeof mode === 'string' && mode) body.mode = mode
  const cfgValue = Number(cfg)
  if (cfg !== '' && cfg !== null && cfg !== undefined && Number.isFinite(cfgValue)) body.cfg = cfgValue
  if (typeof action === 'string' && action) body.action = action
  if (Array.isArray(tweaks) && tweaks.length > 0) body.tweaks = tweaks
  if (typeof firstFramePath === 'string' && firstFramePath.trim()) body.firstFramePath = firstFramePath.trim()
  if (typeof lastFramePath === 'string' && lastFramePath.trim()) body.lastFramePath = lastFramePath.trim()
  return request(routePath('enhance'), { method: 'POST', body: JSON.stringify(body) })
}

export function concatVideosRequest({
  paths,
  title,
  totalDuration,
}: {
  paths: string[]
  title?: string
  totalDuration?: number | null
}) {
  const path = optionalRoutePath('videoConcat')
  if (!path) return missingRoute('videoConcat')
  const body: Record<string, unknown> = { paths }
  if (typeof title === 'string' && title.trim()) body.title = title.trim()
  if (Number.isFinite(Number(totalDuration)) && Number(totalDuration) > 0) body.totalDuration = Number(totalDuration)
  return request(path, { method: 'POST', body: JSON.stringify(body) })
}

export function parseIntentRequest({
  text,
  previousPrompt,
  locale,
  presetId,
  cfg,
  history,
}: {
  text?: string
  previousPrompt?: string
  locale?: string
  presetId?: string
  cfg?: number | string | null
  history?: unknown[]
} = {}) {
  const body: Record<string, unknown> = { text, previousPrompt, locale, presetId }
  const cfgValue = Number(cfg)
  if (cfg !== '' && cfg !== null && cfg !== undefined && Number.isFinite(cfgValue)) body.cfg = cfgValue
  if (Array.isArray(history) && history.length > 0) body.history = history
  return request(routePath('intent'), { method: 'POST', body: JSON.stringify(body) })
}

export function searchTagsRequest({
  q,
  candidates,
  limit,
  style,
  presetId,
  mediaMode,
}: {
  q?: string
  candidates?: string[]
  limit?: number
  style?: string
  presetId?: string
  mediaMode?: string
} = {}) {
  const path = optionalRoutePath('tagsSearch')
  if (!path) return missingRoute('tagsSearch')
  const params = new URLSearchParams()
  const list = Array.isArray(candidates)
    ? candidates.filter((item) => typeof item === 'string' && item.trim().length > 0).slice(0, 6)
    : []
  if (list.length > 0) {
    for (const item of list) params.append('q', item)
  } else {
    params.set('q', typeof q === 'string' ? q : '')
  }
  if (Number.isFinite(Number(limit)) && Number(limit) > 0) params.set('limit', String(Math.floor(Number(limit))))
  if (typeof style === 'string' && style) params.set('style', style)
  if (typeof presetId === 'string' && presetId) params.set('presetId', presetId)
  if (typeof mediaMode === 'string' && mediaMode) params.set('mediaMode', mediaMode)
  return request(`${path}?${params.toString()}`, { method: 'GET' })
}

export function lintTagsRequest({
  text,
  style,
  mediaMode,
  activeLoras,
  affinity,
  family,
  presetId,
}: {
  text?: string
  style?: string
  mediaMode?: string
  activeLoras?: unknown[]
  affinity?: Record<string, unknown> | null
  family?: string
  presetId?: string
} = {}) {
  const path = optionalRoutePath('tagsLint')
  if (!path) return missingRoute('tagsLint')
  const body: Record<string, unknown> = { text: typeof text === 'string' ? text : '' }
  if (typeof style === 'string' && style) body.style = style
  if (typeof mediaMode === 'string' && mediaMode) body.mediaMode = mediaMode
  if (typeof family === 'string' && family) body.family = family
  if (typeof presetId === 'string' && presetId) body.presetId = presetId
  if (Array.isArray(activeLoras) && activeLoras.length > 0) body.activeLoras = activeLoras
  if (affinity && typeof affinity === 'object') body.affinity = affinity
  return request(path, { method: 'POST', body: JSON.stringify(body) })
}

export function analyzeTagsRequest({
  text,
  style,
  mediaMode,
  activeLoras,
  affinity,
  family,
  presetId,
}: {
  text?: string
  style?: string
  mediaMode?: string
  activeLoras?: unknown[]
  affinity?: Record<string, unknown> | null
  family?: string
  presetId?: string
} = {}) {
  const path = optionalRoutePath('tagsAnalyze')
  if (!path) return missingRoute('tagsAnalyze')
  const body: Record<string, unknown> = { text: typeof text === 'string' ? text : '' }
  if (typeof style === 'string' && style) body.style = style
  if (typeof mediaMode === 'string' && mediaMode) body.mediaMode = mediaMode
  if (typeof family === 'string' && family) body.family = family
  if (typeof presetId === 'string' && presetId) body.presetId = presetId
  if (Array.isArray(activeLoras) && activeLoras.length > 0) body.activeLoras = activeLoras
  if (affinity && typeof affinity === 'object') body.affinity = affinity
  return request(path, { method: 'POST', body: JSON.stringify(body) })
}

export function fetchTagStatus() {
  const path = optionalRoutePath('tagsStatus')
  if (!path) return missingRoute('tagsStatus')
  return request(path, { method: 'GET' })
}

export function controlSemanticTags(
  action: 'download' | 'pause' | 'resume' | 'status' | 'clear' | 'select' | 'gpu' = 'status',
  profile?: string,
  enabled?: boolean,
) {
  const path = optionalRoutePath('tagsSemantic')
  if (!path) return missingRoute('tagsSemantic')
  const body: Record<string, unknown> = { action }
  if (typeof profile === 'string' && profile) body.profile = profile
  if (typeof enabled === 'boolean') body.enabled = enabled
  return request(path, { method: 'POST', body: JSON.stringify(body) })
}

export function fetchOutputAttribution(relPath: string, signal?: AbortSignal) {
  const path = optionalRoutePath('outputAttribution')
  if (!path) return missingRoute('outputAttribution')
  const params = new URLSearchParams({ path: relPath })
  return request(`${path}?${params.toString()}`, { method: 'GET', signal })
}

export function evaluateOutputPrompt({
  path: relPath,
  prompt,
  family,
  presetId,
  force,
  signal,
}: {
  path: string
  prompt?: string
  family?: string
  presetId?: string
  force?: boolean
  signal?: AbortSignal
}) {
  const endpoint = optionalRoutePath('outputEvaluate')
  if (!endpoint) return missingRoute('outputEvaluate')
  return request(endpoint, {
    method: 'POST',
    signal,
    body: JSON.stringify({
      path: relPath,
      prompt: typeof prompt === 'string' ? prompt : '',
      family: typeof family === 'string' ? family : '',
      presetId: typeof presetId === 'string' ? presetId : '',
      ...(force ? { force: true } : {}),
    }),
  })
}

export function fetchClipBudget({ text, family }: { text?: string; family?: string } = {}) {
  const path = optionalRoutePath('tagsBudget')
  if (!path) return missingRoute('tagsBudget')
  return request(path, {
    method: 'POST',
    body: JSON.stringify({
      text: typeof text === 'string' ? text : '',
      family: typeof family === 'string' ? family : '',
    }),
  })
}

export function fetchInspirations({
  type,
  rating,
  sort,
  period,
  cursor,
  limit,
  include,
  exclude,
  includeMode,
  refresh,
  signal,
}: {
  type?: 'image' | 'video'
  rating?: 'sfw' | 'nsfw'
  sort?: string
  period?: string
  cursor?: string
  limit?: number
  include?: string
  exclude?: string
  includeMode?: 'and' | 'or'
  refresh?: boolean
  signal?: AbortSignal
} = {}) {
  const params = new URLSearchParams()
  if (type === 'image' || type === 'video') params.set('type', type)
  if (rating === 'nsfw') params.set('rating', 'nsfw')
  if (typeof sort === 'string' && sort) params.set('sort', sort)
  if (typeof period === 'string' && period) params.set('period', period)
  if (typeof cursor === 'string' && cursor) params.set('cursor', cursor)
  if (Number.isFinite(Number(limit)) && Number(limit) > 0) params.set('limit', String(Math.round(Number(limit))))
  if (typeof include === 'string' && include.trim()) {
    params.set('include', include.trim())
    params.set('includeMode', includeMode === 'or' ? 'or' : 'and')
  }
  if (typeof exclude === 'string' && exclude.trim()) params.set('exclude', exclude.trim())
  if (refresh) params.set('refresh', '1')
  const query = params.toString()
  const path = query ? `${routePath('inspirations')}?${query}` : routePath('inspirations')
  return request(path, { method: 'GET', signal })
}

export function fetchInspirationTagSuggestions({
  q,
  rating,
  limit = 10,
  signal,
}: {
  q: string
  rating?: 'sfw' | 'nsfw'
  limit?: number
  signal?: AbortSignal
}) {
  const params = new URLSearchParams()
  params.set('suggest', q.trim())
  if (rating === 'nsfw') params.set('rating', 'nsfw')
  if (Number.isFinite(Number(limit)) && Number(limit) > 0) params.set('limit', String(Math.round(Number(limit))))
  return request(`${routePath('inspirations')}?${params.toString()}`, { method: 'GET', signal })
}

export function fetchInspirationBookmarks({ signal }: { signal?: AbortSignal } = {}) {
  return request(routePath('inspirationBookmarks'), { method: 'GET', signal })
}

export function fetchInspirationResource({
  versionId,
  rating,
  signal,
}: {
  versionId: string
  rating?: 'sfw' | 'nsfw'
  signal?: AbortSignal
}) {
  const params = new URLSearchParams({ versionId: String(versionId).trim() })
  if (rating === 'nsfw') params.set('rating', 'nsfw')
  return request(`${routePath('inspirationResource')}?${params.toString()}`, { method: 'GET', signal })
}

export function saveInspirationBookmark(item: Record<string, unknown>) {
  return request(routePath('inspirationBookmarkSave'), {
    method: 'POST',
    body: JSON.stringify({ item }),
  })
}

export function deleteInspirationBookmark(id: string) {
  const params = new URLSearchParams({ id })
  return request(`${routePath('inspirationBookmarkDelete')}?${params.toString()}`, {
    method: 'DELETE',
  })
}

export function inspirationBookmarkThumbUrl(id: string): string {
  return apiUrl(`${routePath('inspirationBookmarkThumb')}?id=${encodeURIComponent(id)}`)
}
