/**
 * 日志抽屉的数据域：打开时拉取远端日志并按游标增量轮询，关闭即停。
 *
 * 轮询、游标与行缓冲统一由 `web/query/useLogsQuery` 托管；
 * 本 hook 只把 Query 状态映射成抽屉需要的呈现状态。
 */

import { useLogsQuery } from '../../query/useLogsQuery.ts'

/**
 * @param {boolean} open 抽屉是否打开；关闭时清理定时器并停止请求
 * @returns {{ status: 'idle'|'loading'|'ready'|'empty'|'unavailable',
 *             lines: string[], hostLines: string[],
 *             reason: { code: string, message: string } | null, env: object }}
 *   env 是 /logs 响应里的诊断环境指纹（白名单过滤后），供日志抽屉拼诊断文本。
 */
export function useStudioLogs(open) {
  const query = useLogsQuery({ open })
  const data = query.data

  let status = 'idle'
  if (open) {
    if (!data) status = 'loading'
    else if (data.reason) status = 'unavailable'
    else status = data.lines.length === 0 ? 'empty' : 'ready'
  }

  return {
    status,
    lines: data?.lines ?? [],
    hostLines: data?.hostLines ?? [],
    reason: data?.reason ?? null,
    env: data?.env ?? {},
  }
}
