/**
 * 前端匿名漏斗事件上报（统一经本地 Host `POST /api/telemetry-event` 复用单一隐私门禁）。
 * 静默 fire-and-forget：任何异常都不抛出、不阻塞界面、不污染 Query 缓存。
 */

import { request, routePath } from '../api.ts'

export type UiTelemetryEvent = 'onboarding_shown' | 'onboarding_choice' | 'feedback_opened'

export function trackUiEvent(
  event: UiTelemetryEvent,
  props: Record<string, string | number | boolean> = {},
): void {
  try {
    void request(routePath('telemetryEvent'), {
      method: 'POST',
      body: JSON.stringify({ event, props }),
    }).catch(() => {})
  } catch {
    // 忽略上报异常，避免影响任何用户交互。
  }
}
