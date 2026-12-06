import { useEffect, useRef } from 'react'
import { desktop } from '../../runtime.ts'

export interface DesktopNotificationsInput {
  state: Record<string, any> | null
  t: (key: string) => string
}

/**
 * 桌面原生能力闭环：任务栏角标计数 + 窗口隐藏时的出图完成/失败系统通知。
 * 从 useStudio.js 拆出为独立 Strict TS Hook。
 */
export function useDesktopNotifications({ state, t }: DesktopNotificationsInput): void {
  const queueRunning = Boolean(state && state.queue && state.queue.running)
  const queuePending = Number(state && state.queue && state.queue.pending) || 0
  const activeBadgeCount = (queueRunning ? 1 : 0) + (queuePending > 0 ? queuePending : 0)

  useEffect(() => {
    const bridge = desktop() as { setBadge?: (text: string) => void } | null
    if (!bridge || typeof bridge.setBadge !== 'function') return undefined
    bridge.setBadge(activeBadgeCount > 0 ? String(activeBadgeCount) : '')
    return () => {
      bridge.setBadge?.('')
    }
  }, [activeBadgeCount])

  const notifyBaselineRef = useRef(false)
  const notifyJobKeyRef = useRef('')
  const latestJob = state && state.lastJob ? state.lastJob : null
  const latestJobKey = latestJob
    ? `${latestJob.id}:${latestJob.status}:${latestJob.finishedAt ?? ''}`
    : ''
  const hasState = Boolean(state)

  useEffect(() => {
    if (!hasState) return
    if (!notifyBaselineRef.current) {
      notifyBaselineRef.current = true
      notifyJobKeyRef.current = latestJobKey
      return
    }
    if (!latestJob || !latestJobKey || notifyJobKeyRef.current === latestJobKey) return
    notifyJobKeyRef.current = latestJobKey
    if (latestJob.status !== 'done' && latestJob.status !== 'failed') return
    if (typeof document === 'undefined' || !document.hidden) return
    const bridge = desktop() as { notify?: (title: string, body: string) => void } | null
    if (!bridge || typeof bridge.notify !== 'function') return
    const title =
      latestJob.status === 'done'
        ? t('studio.notify.jobDoneTitle')
        : t('studio.notify.jobFailedTitle')
    const promptText = String((latestJob.params && latestJob.params.prompt) || '').trim()
    const body =
      latestJob.status === 'done'
        ? promptText.slice(0, 120)
        : String((latestJob.error && latestJob.error.message) || promptText).slice(0, 120)
    bridge.notify(title, body)
  }, [hasState, latestJobKey])
}
