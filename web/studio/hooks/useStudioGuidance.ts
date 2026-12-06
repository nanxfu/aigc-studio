import { WORKSHOP } from '../../../shared/contract.js'
import {
  guidanceDetailOf,
  guidanceKeyOf,
  guidanceKindOf,
  guidanceSurfaceOf,
  isConnectionCode,
} from '../../logic/guidance.js'
import { accountStatusOf } from '../../logic/probe.js'

export interface StudioGuidanceInput {
  state: Record<string, any> | null
  control: Record<string, any>
  ui: Record<string, any>
  t: (key: string) => string
}

export interface StudioGuidanceResult {
  kind: string
  code: string
  surface: string
  detail: string
  key: string
  dismissed: boolean
  dismiss: () => void
}

const WORKSHOP_GPU_OPS = [
  WORKSHOP.cutout.op,
  WORKSHOP.pbr.op,
  WORKSHOP.depth.op,
  WORKSHOP.relight.op,
]

/**
 * 纯函数推导当前工作台异常指引视图，从 useStudio.js 剥离以便单测覆盖。
 */
export function deriveStudioGuidance({
  state,
  control,
  ui,
  t,
}: StudioGuidanceInput): StudioGuidanceResult {
  const isWorkshopFocusedJob = Boolean(
    control.focusedJob && WORKSHOP_GPU_OPS.includes(control.focusedJob.tool),
  )
  const failedStudioJob =
    control.focusedJob && control.focusedJob.status === 'failed' && !isWorkshopFocusedJob
      ? control.focusedJob
      : null

  const rawGuidanceCode =
    (ui.error && ui.error.code) ||
    (control.session && control.session.error && control.session.error.code) ||
    (failedStudioJob && failedStudioJob.error && failedStudioJob.error.code) ||
    ''

  const isColabActive =
    (state && state.provider === 'colab') ||
    (control.session && control.session.provider === 'colab')
  const authProven = isColabActive
    ? Boolean(
        (state && state.colabAuth && state.colabAuth.authorized === true) ||
          control.sessionState === 'ready',
      )
    : accountStatusOf(control.probe, control.sessionState) === 'ok'

  const suppressAuth =
    authProven && (rawGuidanceCode === 'auth_required' || rawGuidanceCode === 'cli_missing')
  const code = suppressAuth ? '' : rawGuidanceCode

  const detail = isConnectionCode(code)
    ? t('error.network')
    : guidanceDetailOf({ error: ui.error, session: control.session, job: failedStudioJob })

  const key = guidanceKeyOf({
    code,
    detail,
    error: ui.error,
    session: control.session,
    job: failedStudioJob,
  })

  const dismissed =
    Boolean(key) &&
    (typeof ui.isGuidanceDismissed === 'function'
      ? Boolean(ui.isGuidanceDismissed(key))
      : ui.dismissed === key)

  const kind = code && !dismissed ? guidanceKindOf(code) : ''
  const surface = guidanceSurfaceOf(kind)

  return {
    kind,
    code,
    surface,
    detail,
    key,
    dismissed,
    dismiss: () => {
      ui.dismissGuidance?.(key)
    },
  }
}
