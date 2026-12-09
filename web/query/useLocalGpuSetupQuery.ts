import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../api.ts'
import {
  controlLocalGpuSetup,
  deleteLocalGpuModel,
  fetchLocalGpuSetup,
} from '../api/localModels.ts'
import { localGpuModelKeyOf } from '../../shared/local-gpu-ui.js'
import { studioQueryKeys } from './keys.ts'

export interface LocalGpuSetupSnapshot {
  presetId?: string
  phase?: string
  downloadedBytes?: number
  totalBytes?: number
  message?: string
  [key: string]: unknown
}

const ACTIVE_PHASES = new Set(['probing', 'checking', 'downloading', 'saving'])
const POLL_MS = 700

export function isSetupActive(setup: LocalGpuSetupSnapshot | null | undefined): boolean {
  return Boolean(setup?.phase && ACTIVE_PHASES.has(setup.phase))
}

/** `localModels` 的资源层返回形状是松散的 `{ ok, status?, code?, message? }`。 */
function failureOf(result: unknown, fallbackCode: string): ApiError {
  const shape = (result ?? {}) as { status?: unknown; code?: unknown; message?: unknown }
  return new ApiError(
    Number.isFinite(Number(shape.status)) ? Number(shape.status) : 0,
    typeof shape.code === 'string' && shape.code ? shape.code : fallbackCode,
    typeof shape.message === 'string' ? shape.message : '',
  )
}

/**
 * 本机 GPU 模型准备状态（GET /api/local-gpu/setup）。
 *
 * 之前是 700ms 的模块级 `setTimeout` 自调度 + `subscribers` 集合 + `generation` 代号；
 * 现在下载中由 `refetchInterval` 驱动，其余状态自动停表。`presetId` / `variantId`
 * 只在第一次探测时作为查询参数，之后由 Host 的 `setup.presetId` 决定（与原实现一致）。
 */
export function useLocalGpuSetupQuery(
  { presetId = '', variantId = '', enabled = true }: {
    presetId?: string
    variantId?: string
    enabled?: boolean
  } = {},
) {
  return useQuery<LocalGpuSetupSnapshot | null, ApiError>({
    queryKey: studioQueryKeys.localGpuSetup(),
    enabled,
    queryFn: async () => {
      const result = await fetchLocalGpuSetup(presetId, variantId)
      if (!result.ok) {
        throw failureOf(result, 'local_gpu_setup_failed')
      }
      const setup = result.setup
      if (!setup || typeof setup !== 'object') return null
      const key = setup.presetId || localGpuModelKeyOf(presetId, variantId)
      return { ...setup, ...(key ? { presetId: key } : {}) }
    },
    refetchInterval: (query) => (isSetupActive(query.state.data) ? POLL_MS : false),
    refetchIntervalInBackground: false,
    staleTime: 0,
    retry: 1,
  })
}

/** 开始下载：POST setup { action: 'start' }，成功后把 Host 返回的 setup 写回缓存。 */
export function useStartLocalGpuSetupMutation() {
  const queryClient = useQueryClient()
  return useMutation<
    LocalGpuSetupSnapshot | null,
    ApiError,
    { presetId?: string; variantId?: string }
  >({
    scope: { id: 'studio:local-gpu-setup' },
    mutationFn: async ({ presetId = '', variantId = '' }) => {
      const result = await controlLocalGpuSetup('start', presetId, variantId)
      if (!result.ok) {
        const error = failureOf(result, 'local_gpu_setup_failed')
        throw error.message ? error : new ApiError(error.status, error.code, result.setup?.message || '')
      }
      const setup = result.setup
      if (!setup || typeof setup !== 'object') return null
      return { ...setup, presetId: setup.presetId || localGpuModelKeyOf(presetId, variantId) }
    },
    onSuccess: (setup) => {
      queryClient.setQueryData(studioQueryKeys.localGpuSetup(), setup)
    },
  })
}

/** 取消下载：POST setup { action: 'cancel' }。Host 对取消回 idle / active 两种收敛，都写回缓存。 */
export function useCancelLocalGpuSetupMutation() {
  const queryClient = useQueryClient()
  return useMutation<
    LocalGpuSetupSnapshot | null,
    ApiError,
    { presetId?: string; variantId?: string }
  >({
    scope: { id: 'studio:local-gpu-setup' },
    mutationFn: async ({ presetId = '', variantId = '' }) => {
      const result = await controlLocalGpuSetup('cancel', presetId, variantId)
      if (!result.ok) {
        throw failureOf(result, 'local_gpu_setup_failed')
      }
      const setup = result.setup
      if (!setup || typeof setup !== 'object') return null
      const idle = setup.phase === 'ready' || isSetupActive(setup) ? setup : {
        ...setup,
        phase: 'idle',
        downloadedBytes: 0,
        totalBytes: 0,
        message: '',
      }
      return idle
    },
    onSuccess: (setup) => {
      queryClient.setQueryData(studioQueryKeys.localGpuSetup(), setup)
    },
  })
}

/** 删除本机 GPU 模型：POST local-gpu/model/delete。 */
export function useRemoveLocalGpuModelMutation() {
  const queryClient = useQueryClient()
  return useMutation<void, ApiError, { presetId: string; variantId?: string }>({
    mutationFn: async ({ presetId, variantId = '' }) => {
      const result = await deleteLocalGpuModel(presetId, variantId)
      if (!result.ok) {
        throw failureOf(result, 'local_gpu_model_delete_failed')
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.localGpuSetup() })
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    },
  })
}

/** 下载速率读数：Query 只给快照，速率按前后两次采样在渲染侧派生。 */
export function bytesPerSecondOf(
  previous: { key: string; phase: string; bytes: number; at: number } | null,
  setup: LocalGpuSetupSnapshot | null,
  now: number,
): { rate: number | null; sample: { key: string; phase: string; bytes: number; at: number } | null } {
  if (!setup) return { rate: null, sample: null }
  const key = String(setup.presetId || '')
  const phase = String(setup.phase || '')
  const bytes = Math.max(0, Number(setup.downloadedBytes) || 0)
  const sample = { key, phase, bytes, at: now }
  if (
    phase !== 'downloading'
    || !previous
    || previous.phase !== 'downloading'
    || previous.key !== key
    || bytes < previous.bytes
  ) {
    return { rate: null, sample }
  }
  const elapsed = now - previous.at
  return { rate: elapsed > 0 ? ((bytes - previous.bytes) * 1000) / elapsed : null, sample }
}

