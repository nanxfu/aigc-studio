/**
 * 资产工坊（M4.2a / M4.2b）的 Host 接口访问层。
 *
 * 与 web/api/resources.js 同约定：只拼 URL / 方法 / 请求体，失败不抛异常；路径唯一来源是
 * shared/contract.js 的 ROUTES，这里不写路径字面量。
 */

import { WORKSHOP } from '../../shared/contract.js'
import { type ApiFailure, apiUrl, request, resourceFetch, routePath } from '../api.ts'

/** 从错误响应里提取 Host 的错误码，缺省按 HTTP 状态码兜底。 */
function failureOf(result: Partial<ApiFailure> | null | undefined): ApiFailure {
  const status = result && Number.isFinite(Number(result.status)) ? Number(result.status) : 0
  return {
    ok: false,
    status,
    code: (result && result.code) || (status ? `http_${status}` : 'network'),
    message: (result && result.message) || '',
  }
}

/** 保存工坊产物为复合资产作品：`POST /api/workshop/save`。 */
export async function saveWorkshopAsset(body: Record<string, unknown>) {
  const result = await request(routePath('workshopSave'), {
    method: 'POST',
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  const entry = payload.entry && payload.entry.image ? payload.entry : null
  if (!entry) {
    return {
      ok: false as const,
      status: result.status,
      code: 'invalid_response',
      message: '保存响应缺少 entry',
    }
  }
  return { ok: true as const, status: result.status, entry }
}

/** SVG 矢量化：`POST /api/workshop/vectorize`，返回 `{ ok, svg, width, height, bytes }`。 */
export async function vectorizeWorkshopImage(body: Record<string, unknown>) {
  const result = await request(routePath('workshopVectorize'), {
    method: 'POST',
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  const svg = typeof payload.svg === 'string' ? payload.svg : ''
  if (!svg) {
    return {
      ok: false as const,
      status: result.status,
      code: 'invalid_response',
      message: '矢量化响应缺少 svg',
    }
  }
  return {
    ok: true as const,
    status: result.status,
    svg,
    width: Number(payload.width) || 0,
    height: Number(payload.height) || 0,
    bytes: Number(payload.bytes) || svg.length,
  }
}

/** 提交 GPU 后处理算子（remove-bg / pbr）：`POST /api/workshop/op`，返回 `{ ok, jobId }`。 */
export async function submitWorkshopOp(body: Record<string, unknown>) {
  const result = await request(routePath('workshopOp'), {
    method: 'POST',
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  const jobId = typeof payload.jobId === 'string' ? payload.jobId.trim() : ''
  if (!jobId) {
    return {
      ok: false as const,
      status: result.status,
      code: 'invalid_response',
      message: '任务响应缺少 jobId',
    }
  }
  return { ok: true as const, status: result.status, jobId }
}

/** L2 视觉感知：`POST /api/workshop/perceive`。 */
export async function perceiveWorkshopVision(
  pixels: { width: number; height: number; data: string } | null | undefined,
  options: { signal?: AbortSignal } = {},
) {
  if (
    !pixels ||
    Number(pixels.width) !== WORKSHOP.vision.imageSize ||
    Number(pixels.height) !== WORKSHOP.vision.imageSize ||
    typeof pixels.data !== 'string'
  ) {
    return {
      ok: false as const,
      status: 0,
      code: 'invalid_request',
      message: '视觉输入必须是 256×256 RGB base64',
    }
  }
  const result = await request(routePath('workshopPerceive'), {
    method: 'POST',
    signal: options.signal,
    body: JSON.stringify({ pixels }),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  const perception = payload.perception
  if (!perception || typeof perception !== 'object' || !WORKSHOP.scenes.includes(perception.scene)) {
    return {
      ok: false as const,
      status: result.status,
      code: 'invalid_response',
      message: '视觉感知响应缺少有效 perception',
    }
  }
  return { ok: true as const, status: result.status, perception }
}

/** 持久化一张作品的感知标签：`POST /api/workshop/tags`。 */
export async function saveWorkshopPerceptionTag(body: { path: string; tag: Record<string, unknown> }) {
  const result = await request(routePath('workshopTag'), {
    method: 'POST',
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  return {
    ok: true as const,
    status: result.status,
    tag: payload.tag && typeof payload.tag === 'object' ? payload.tag : null,
    skipped: payload.skipped === true,
  }
}

/** 导出 ZIP 的完整 URL：`GET /api/workshop/export?path=<作品目录或图片路径>`。 */
export function exportWorkZipUrl(path: string): string {
  const target = typeof path === 'string' ? path.trim() : ''
  return `${apiUrl(routePath('workshopExport'))}?path=${encodeURIComponent(target)}`
}

/** 从 content-disposition 里取文件名；没有时按作品路径兜底。 */
function zipNameFrom(disposition: string | null | undefined, path: string, stamp: string): string {
  const header = typeof disposition === 'string' ? disposition : ''
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ''))
    } catch {
      // 非法百分号编码：继续按普通文件名解析。
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header)
  if (plain?.[1]) return plain[1].trim()
  const base =
    String(path || '')
      .split(/[\\/]/)
      .filter(Boolean)
      .pop() || 'work'
  return `${base.replace(/\.[a-z0-9]+$/i, '')}-${stamp || ''}.zip`.replace(/-$/, '.zip')
}

/** 下载作品目录的 ZIP：fetch 二进制 → Blob → 隐藏的 `<a download>`。 */
export async function downloadWorkZip(path: string) {
  const target = typeof path === 'string' ? path.trim() : ''
  if (!target) {
    return { ok: false as const, status: 0, code: 'invalid_path', message: '缺少作品路径' }
  }
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
    return {
      ok: false as const,
      status: 0,
      code: 'download_unavailable',
      message: '当前环境不支持文件下载',
    }
  }
  try {
    const response = await resourceFetch(exportWorkZipUrl(target), {
      method: 'GET',
    })
    if (!response.ok) {
      let payload: { error?: { code?: string; message?: string } } | null = null
      try {
        payload = (await response.json()) as { error?: { code?: string; message?: string } }
      } catch {
        payload = null
      }
      const envelope = payload && payload.error ? payload.error : null
      return {
        ok: false as const,
        status: response.status,
        code: (envelope && envelope.code) || `http_${response.status}`,
        message: (envelope && envelope.message) || `HTTP ${response.status}`,
      }
    }
    const blob = await response.blob()
    const name = zipNameFrom(
      typeof response.headers?.get === 'function' ? response.headers.get('content-disposition') : '',
      target,
      String(Date.now()),
    )
    const href = URL.createObjectURL(blob)
    try {
      const link = document.createElement('a')
      link.href = href
      link.download = name
      link.rel = 'noopener'
      link.style.display = 'none'
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
    } finally {
      setTimeout(() => URL.revokeObjectURL(href), 10_000)
    }
    return { ok: true as const, status: response.status, name, bytes: blob.size }
  } catch (cause: unknown) {
    const err = cause as { message?: string } | null
    return {
      ok: false as const,
      status: 0,
      code: 'network',
      message: String((err && err.message) || cause || 'network error'),
    }
  }
}

export type WorkshopBatchOp = 'cutout' | 'pbr' | 'depth' | 'relight' | 'vectorize'

export interface WorkshopBatchItemResult {
  path: string
  ok: boolean
  jobId?: string
  svg?: string
  width?: number
  height?: number
  bytes?: number
  code?: string
  message?: string
}

export interface WorkshopBatchProgress {
  completed: number
  succeeded: number
  failed: number
  total: number
  cancelled: boolean
  currentPath: string
  results: WorkshopBatchItemResult[]
}

/**
 * 批量提交工坊算子（顺序执行、单张失败隔离、支持 AbortSignal 取消剩余项）。
 * 复用现有 `submitWorkshopOp` 与 `vectorizeWorkshopImage`，不新增后端路由。
 */
export async function runWorkshopBatchOps(options: {
  op: WorkshopBatchOp
  paths: string[]
  model?: string
  execution?: 'local' | 'cloud'
  signal?: AbortSignal
  onProgress?: (progress: WorkshopBatchProgress) => void
}): Promise<WorkshopBatchProgress> {
  const uniquePaths = Array.from(
    new Set((Array.isArray(options.paths) ? options.paths : []).map((p) => String(p || '').trim()).filter(Boolean)),
  )
  const total = uniquePaths.length
  const results: WorkshopBatchItemResult[] = []
  let succeeded = 0
  let failed = 0
  let cancelled = false

  const emit = (currentPath: string) => {
    options.onProgress?.({
      completed: results.length,
      succeeded,
      failed,
      total,
      cancelled,
      currentPath,
      results: [...results],
    })
  }

  for (const path of uniquePaths) {
    if (options.signal?.aborted) {
      cancelled = true
      emit('')
      break
    }
    emit(path)
    try {
      if (options.op === 'vectorize') {
        const res = await vectorizeWorkshopImage({ path })
        if (res.ok) {
          succeeded += 1
          results.push({ path, ok: true, svg: res.svg, width: res.width, height: res.height, bytes: res.bytes })
        } else {
          failed += 1
          results.push({ path, ok: false, code: res.code, message: res.message || '矢量化失败' })
        }
      } else {
        const body: Record<string, unknown> = { op: options.op, path }
        if (options.model) body.model = options.model
        if (options.execution) body.execution = options.execution
        const res = await submitWorkshopOp(body)
        if (res.ok) {
          succeeded += 1
          results.push({ path, ok: true, jobId: res.jobId })
        } else {
          failed += 1
          results.push({ path, ok: false, code: res.code, message: res.message || '提交失败' })
        }
      }
    } catch (error: unknown) {
      const err = error as { message?: string } | null
      failed += 1
      results.push({ path, ok: false, code: 'exception', message: String(err?.message || error || 'unknown error') })
    }
    emit(path)
  }

  return {
    completed: results.length,
    succeeded,
    failed,
    total,
    cancelled,
    currentPath: '',
    results,
  }
}
