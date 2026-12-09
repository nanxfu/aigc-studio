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
}

export interface EvaluatePromptResult {
  sidecar: AttributionSidecar | null
  annotations: Record<string, unknown>[]
  clauses: Record<string, unknown>[]
  mode: string
  /** sidecar 接口报告 VLM 不可用时为 false，用于区分「没算」与「算不出来」。 */
  vlmAvailable: boolean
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
 * 不是可缓存的服务端状态，所以走 mutation。竞态由调用方的图片路径守卫处理：
 * 结果回来时图片已经切走就丢弃，不再靠序号计数器。
 */
export function useEvaluatePromptAttributionMutation() {
  return useMutation<EvaluatePromptResult, ApiError, EvaluatePromptInput>({
    scope: { id: 'studio:attribution' },
    mutationFn: async ({ path, prompt, family, presetId }) => {
      const [attrResult, evalResult] = await Promise.all([
        fetchOutputAttribution(path),
        evaluateOutputPrompt({ path, prompt, family, presetId }),
      ])
      if (!attrResult.ok && !evalResult.ok) {
        throw new ApiError(
          attrResult.status || evalResult.status,
          attrResult.code || evalResult.code,
          attrResult.message || evalResult.message,
        )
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
        vlmAvailable: attrData?.vlmAvailable !== false,
      }
    },
  })
}
