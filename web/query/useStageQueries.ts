import { useMutation } from '@tanstack/react-query'
import { ApiError } from '../api.ts'
import { evaluateOutputPrompt, fetchOutputAttribution } from '../api/core.ts'

export interface AttributionSidecar {
  [key: string]: unknown
}

export interface EvaluatePromptInput {
  path: string
  prompt: string
  family?: string
  presetId?: string
  force?: boolean
  signal?: AbortSignal
}

export interface EvaluatePromptResult {
  sidecar: AttributionSidecar | null
  annotations: Record<string, unknown>[]
  clauses: Record<string, unknown>[]
  mode: string
  reason?: string
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * 提示词归因复核（GET outputAttribution + POST outputEvaluate）。
 *
 * 一次点击要并发两个请求，并且结果只对「当时那张图」有效——这是典型的命令式动作，
 * 不是可缓存的服务端状态，所以走 mutation。取消由调用方的 `AbortSignal` 直达 fetch，
 * 结果回来时再用图片路径守卫丢弃已切走的响应。
 */
export function useEvaluatePromptAttributionMutation() {
  return useMutation<EvaluatePromptResult, ApiError, EvaluatePromptInput>({
    scope: { id: 'studio:attribution' },
    mutationFn: async ({ path, prompt, family, presetId, force, signal }) => {
      const [attrResult, evalResult] = await Promise.all([
        fetchOutputAttribution(path, signal),
        evaluateOutputPrompt({ path, prompt, family, presetId, force, signal }),
      ])
      if (signal?.aborted) throw new DOMException('attribution aborted', 'AbortError')
      if (!evalResult.ok) {
        throw new ApiError(evalResult.status, evalResult.code, evalResult.message)
      }
      if (!attrResult.ok && attrResult.status !== 404) {
        throw new ApiError(attrResult.status, attrResult.code, attrResult.message)
      }
      const attrData = attrResult.ok ? objectOf(attrResult.data) : null
      const evalData = evalResult.ok ? objectOf(evalResult.data) : null
      return {
        sidecar:
          attrData?.available === true ? objectOf(attrData.attribution) : objectOf(evalData?.sidecar),
        annotations: Array.isArray(evalData?.annotations)
          ? (evalData.annotations as Record<string, unknown>[])
          : [],
        clauses: Array.isArray(evalData?.clauses) ? (evalData.clauses as Record<string, unknown>[]) : [],
        mode: evalResult.ok ? String(evalData?.mode ?? 'unconfigured') : 'unconfigured',
        reason: evalResult.ok && typeof evalData?.reason === 'string' ? evalData.reason : '',
      }
    },
  })
}
