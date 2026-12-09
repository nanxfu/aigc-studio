/**
 * 姿势库目录与素材地址（`web/api/poses.ts`）。
 *
 * 目录是 JSON 资源，素材是二进制流：只有目录值得进 Query，素材地址仍在
 * `web/studio/rail/poseCatalog.js` 里拼装（allowlist 项，理由：`<img src>` / blob 流）。
 */

import { request, routePath } from '../api.ts'

export function fetchPoseCatalog(sfw: boolean) {
  return request(`${routePath('posesCatalog')}?sfw=${sfw ? '1' : '0'}`, { method: 'GET' })
}
