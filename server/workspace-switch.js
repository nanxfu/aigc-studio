/**
 * 工作区切换的唯一事务入口。
 *
 * 切换工作区会影响五处状态：工作区管理器、任务队列的落盘根、设置存储、宿主日志文件、
 * 以及供 MCP 发现的 `runtime.json`。任何一处漏掉都会出现「界面已经换了目录，但队列仍写
 * 旧工作区 / MCP 仍读旧目录」的分裂。这里用一把进程内串行锁把整组动作串起来，并在中途
 * 失败时回滚到原工作区。
 */

import { createLogger } from './log.js'

const defaultLog = createLogger({ scope: 'workspace-switch' })

function busySnapshot({ session, queue }) {
  try {
    if (session?.isActive) return { busy: true, reason: '会话进行中' }
    const stats = queue?.queueStats?.() ?? null
    if (stats && (stats.running || (Number(stats.pending) || 0) > 0)) {
      return { busy: true, reason: '队列有进行中的任务' }
    }
  } catch {
    // 状态查询失败按「不忙」处理：真正的队列切换会再次抛出 busy 错误。
  }
  return { busy: false, reason: '' }
}

function busyError(message = '有正在进行的任务，完成或取消后才能切换工作区') {
  return { ok: false, status: 409, code: 'workspace_busy', message }
}

/**
 * @param {object} input
 * @param {object} input.workspaceManager createWorkspaceManager() 返回值
 * @param {object} [input.session]
 * @param {object} [input.queue]
 * @param {object} [input.settings]
 * @param {object} [input.log]
 * @param {() => void} [input.rebindFileLog] 把日志文件重新绑定到当前工作区
 * @param {(workspace: string) => Promise<void>} [input.publishWorkspace] 更新 runtime.json 等外部发现信息
 */
export function createWorkspaceSwitcher({
  workspaceManager,
  session = null,
  queue = null,
  settings = null,
  log = defaultLog,
  rebindFileLog = null,
  publishWorkspace = null,
} = {}) {
  let chain = Promise.resolve()

  async function apply(target, previous) {
    const result = await workspaceManager.switchTo(target)
    if (!result?.ok) {
      const status = result?.code === 'internal_error' ? 500 : 400
      return {
        ok: false,
        status,
        code: status === 500 ? 'internal_error' : 'invalid_request',
        message: result?.message || '工作区切换失败',
      }
    }

    try {
      queue?.switchWorkspace?.()
      await settings?.reload?.()
      rebindFileLog?.()
      await publishWorkspace?.(workspaceManager.current?.() ?? result.workspace?.current ?? '')
    } catch (error) {
      log?.warn?.(`workspace_switch_apply_failed target=${target} detail=${String(error?.message ?? error).slice(0, 300)}`)
      let rollbackError = null
      if (previous) {
        try {
          const rolledBack = await workspaceManager.switchTo(previous)
          if (!rolledBack?.ok) throw new Error(rolledBack?.message || 'unknown rollback failure')
          queue?.switchWorkspace?.()
          await settings?.reload?.()
          rebindFileLog?.()
          await publishWorkspace?.(workspaceManager.current?.() ?? previous)
        } catch (rollbackCause) {
          rollbackError = rollbackCause
        }
      }
      const busy = /Queue workspace is busy/i.test(String(error?.message ?? error))
      if (busy) {
        return busyError('队列已经进入新任务，工作区切换已取消')
      }
      return {
        ok: false,
        status: 500,
        code: 'internal_error',
        message: rollbackError
          ? `工作区切换失败且回滚失败：${String(error?.message ?? error).slice(0, 200)}；${String(rollbackError?.message ?? rollbackError).slice(0, 200)}`
          : '工作区切换未完成，已回滚到原工作区',
      }
    }

    return { ok: true, workspace: result.workspace }
  }

  return {
    /**
     * 串行执行一次切换。忙碌判定在锁内进行，两个并发请求不会同时产生副作用；
     * 后到者会看到先到者的最新状态。
     */
    switchTo(target) {
      const request = chain.then(async () => {
        await workspaceManager.whenReady()
        const busy = busySnapshot({ session, queue })
        if (busy.busy) return busyError()
        const previous = workspaceManager.current?.() ?? ''
        return apply(target, previous)
      })
      chain = request.then(
        () => undefined,
        (error) => {
          log?.warn?.(`workspace_switch_unhandled detail=${String(error?.message ?? error).slice(0, 300)}`)
        },
      )
      return request
    },
  }
}
