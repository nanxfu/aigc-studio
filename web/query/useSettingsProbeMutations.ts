import { useMutation } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { fetchLlmModels, previewVastHosts, probeSalad, probeWorker } from '../api/providers.ts'
import { assertBusinessSuccess } from './errors.ts'

/**
 * 设置抽屉里的「测试连接」动作。
 *
 * 这些都是用户显式点击、结果只用于当前表单校验的一次性请求：没有订阅者，
 * 也不该把未保存的 Key 写进任何缓存。走 mutation 是为了统一 pending / 错误形状。
 */
export interface ProbeResult<T> {
  probe: T | null
  failure: { code: string; message: string } | null
}

function probeOf<T>(data: unknown): T | null {
  if (!data || typeof data !== 'object') return null
  const probe = (data as { probe?: unknown }).probe
  return probe && typeof probe === 'object' ? (probe as T) : null
}

export function useProbeWorkerMutation() {
  return useMutation<
    ProbeResult<Record<string, unknown>>,
    ApiError,
    { endpointUrl?: string; token?: string }
  >({
    mutationFn: async ({ endpointUrl, token }) => {
      const result = await probeWorker({ endpointUrl, token })
      const probe = result.ok ? probeOf<Record<string, unknown>>(result.data) : null
      if (probe) return { probe, failure: null }
      return {
        probe: null,
        failure: {
          code: (result.ok ? 'worker_unreachable' : result.code) || 'worker_unreachable',
          message: (result.ok ? '' : result.message) || '',
        },
      }
    },
  })
}

export function useProbeSaladMutation() {
  return useMutation<
    ProbeResult<Record<string, unknown>>,
    ApiError,
    { apiKey?: string; org?: string; project?: string }
  >({
    mutationFn: async ({ apiKey, org, project }) => {
      const result = await probeSalad({ apiKey, org, project })
      const probe = result.ok ? probeOf<Record<string, unknown>>(result.data) : null
      if (probe) return { probe, failure: null }
      return {
        probe: null,
        failure: {
          code: (result.ok ? 'remote_error' : result.code) || 'remote_error',
          message: (result.ok ? '' : result.message) || '',
        },
      }
    },
  })
}

export interface VastPreviewResult {
  preview: Record<string, unknown> | null
  failure: { code: string; message: string } | null
}

/**
 * Vast 试算：Host 恒以 200 + `{ ok, preview }` 返回，`preview.ok === false`
 * 时仍带空池反推预算，必须保留预览而不是当成错误。
 */
export function useVastSettingsPreviewMutation() {
  return useMutation<VastPreviewResult, ApiError, Record<string, unknown>>({
    mutationFn: async (params) => {
      const result = await previewVastHosts(params)
      const preview =
        result.ok && result.data && typeof result.data === 'object'
          ? ((result.data as { preview?: unknown }).preview as Record<string, unknown> | undefined)
          : undefined
      if (preview && typeof preview === 'object') return { preview, failure: null }
      return {
        preview: null,
        failure: {
          code: (result.ok ? 'remote_error' : result.code) || 'remote_error',
          message: (result.ok ? '' : result.message) || '',
        },
      }
    },
  })
}

export interface LlmModelList {
  models: Record<string, unknown>[]
  source: string
  warning: string
}

/** 按当前草稿的 provider / baseUrl / apiKey 拉模型清单；草稿不入缓存，只在结果里返回。 */
export function useLlmModelsMutation() {
  return useMutation<
    LlmModelList,
    ApiError,
    { provider: string; baseUrl?: string; apiKey?: string; showAll?: boolean }
  >({
    mutationFn: async ({ provider, baseUrl, apiKey, showAll }) => {
      const result = await fetchLlmModels({ provider, baseUrl, apiKey, showAll })
      const data = result.ok ? unwrapApi(result) : null
      if (!data || typeof data !== 'object') {
        throw new ApiError(
          result.status ?? 0,
          result.ok ? 'internal_error' : result.code,
          result.ok ? '' : result.message,
        )
      }
      assertBusinessSuccess(data)
      return {
        models: Array.isArray((data as { models?: unknown }).models)
          ? ((data as { models: Record<string, unknown>[] }).models)
          : [],
        source: typeof (data as { source?: unknown }).source === 'string'
          ? ((data as { source: string }).source)
          : '',
        warning: typeof (data as { warning?: unknown }).warning === 'string'
          ? ((data as { warning: string }).warning)
          : '',
      }
    },
  })
}
