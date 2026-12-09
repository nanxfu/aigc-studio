/**
 * 3D 交付相关的命令式动作（预览落盘 / 游戏级优化）。
 *
 * 两者都是「用户点一下、结果落回作品库」的写操作：
 * 不缓存，成功后由调用方通知外层刷新（`onPreviewSaved`）。
 */

import { request, routePath } from '../api.ts'
import { ApiError } from '../api.ts'
import { optimizeMesh3dWork } from '../api/workshop.ts'

export interface Mesh3dOptimizeResult {
  entry: Record<string, unknown>
  report: Record<string, unknown> | null
}

export async function optimizeMesh3d(input: Record<string, unknown>): Promise<Mesh3dOptimizeResult> {
  const result = await optimizeMesh3dWork(input)
  if (!result.ok) {
    throw new ApiError(
      Number.isFinite(Number(result.status)) ? Number(result.status) : 0,
      result.code || 'mesh3d_optimize_failed',
      result.message || '',
    )
  }
  const payload = result as { entry?: unknown; report?: unknown }
  const entry = payload.entry
  if (!entry || typeof entry !== 'object') {
    throw new ApiError(0, 'invalid_response', 'Optimize returned no entry')
  }
  return {
    entry: entry as Record<string, unknown>,
    report:
      payload.report && typeof payload.report === 'object'
        ? (payload.report as Record<string, unknown>)
        : null,
  }
}

/**
 * 保存 3D 查看器生成的预览图（POST /api/mesh3d/preview）。
 *
 * `data` 是渲染出的 PNG data URL；失败只让面板标记「预览未保存」，不打断查看。
 */
export async function saveMesh3dPreview(input: {
  path: string
  data: string
  signal?: AbortSignal
}) {
  return request(routePath('mesh3dPreview'), {
    method: 'POST',
    body: JSON.stringify({ path: input.path, data: input.data }),
    ...(input.signal ? { signal: input.signal } : {}),
  })
}
