/**
 * Shot Studio 视频路由：多段分镜 FFmpeg 无损拼接导出。
 */

import { ROUTES } from '../../shared/contract.js'
import { sendError, sendJson } from '../http.js'
import { readBodyOr } from '../route-kit.js'
import { concatWorkspaceVideos } from '../video-concat.js'

export function createVideoRoutes({ ctx, log }) {
  return [
    {
      name: 'video-concat',
      path: ROUTES.videoConcat.path,
      method: ROUTES.videoConcat.method,
      async handler(req, res) {
        const body = await readBodyOr(req, {}, log)
        try {
          const result = await concatWorkspaceVideos(ctx, {
            paths: body?.paths,
            title: body?.title,
            totalDuration: body?.totalDuration,
          })
          sendJson(res, 200, result)
        } catch (error) {
          const status = Number.isInteger(error?.status) ? error.status : 500
          const code = typeof error?.code === 'string' ? error.code : 'video_concat_failed'
          const message = String(error?.message || '视频拼接失败')
          log?.warn?.(`video_concat_failed code=${code} message=${message}`)
          sendError(res, status, code, message)
        }
      },
    },
  ]
}
