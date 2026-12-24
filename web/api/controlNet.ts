/**
 * ControlNet Union 权重的读取与准备（`web/api/controlNet.ts`）。
 *
 * 契约里 GET / POST 共用 `/api/local-gpu/controlnet`，路由名分两个常量；
 * 这里只做 URL 与请求体的拼装，成不与失败的判断留给 Query 边界。
 */

import { request, routePath } from '../api.ts'

export function fetchControlNetWeight(presetId: string, edit?: { variantId: string; width: number; height: number }) {
  const id = encodeURIComponent(typeof presetId === 'string' ? presetId : '')
  const extra = edit ? `&operation=img2img&variantId=${encodeURIComponent(edit.variantId)}&width=${edit.width}&height=${edit.height}` : ''
  return request(`${routePath('localGpuControlNet')}?presetId=${id}${extra}`, { method: 'GET' })
}

export function prepareControlNetWeight(presetId: string) {
  return request(routePath('localGpuControlNetAction'), {
    method: 'POST',
    body: JSON.stringify({ presetId }),
  })
}

export function controlNetWarmupAction(action: 'pause-warmup' | 'resume-warmup' | 'skip-warmup' | 'cancel', id?: string) {
  return request(routePath('localGpuControlNetAction'), {
    method: 'POST',
    body: JSON.stringify(id ? { action, id } : { action }),
  })
}
