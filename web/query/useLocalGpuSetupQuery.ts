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
  /** Host 下发的平滑速率（B/s）；下载刚启动不足采样跨度或非下载态时为 null。 */
  speedBps?: number | null
  /** Host 按平滑速率估算的剩余秒数；无有效速率时为 null。 */
  etaSec?: number | null
  message?: string
  [key: string]: unknown
}

const ACTIVE_PHASES = new Set(['probing', 'checking', 'downloading', 'saving'])
const POLL_MS = 700
/** 旧快照没有 speedBps 时，本地兜底测速的最小采样间隔。 */
const FALLBACK_MIN_INTERVAL_MS = 500
const FALLBACK_EMA_ALPHA = 0.4

export interface LocalGpuRateSample {
  key: string
  phase: string
  bytes: number
  at: number
  /** 本地兜底平滑后的速率；Host 下发 speedBps 时不使用。 */
  rate?: number | null
}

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

/**
 * 下载速率读数：优先消费 Host 下发的平滑 `speedBps`。
 *
 * 兼容旧快照 / 单测：没有 `speedBps` 字段时，用至少 500ms 的采样间隔和 EMA
 * 兜底；不足间隔时保留上一次速率（或 null），避免 700ms 轮询抖动放大成尖峰。
 */
export function bytesPerSecondOf(
  previous: LocalGpuRateSample | null,
  setup: LocalGpuSetupSnapshot | null,
  now: number,
): { rate: number | null; sample: LocalGpuRateSample | null } {
  if (!setup) return { rate: null, sample: null }
  const key = String(setup.presetId || '')
  const phase = String(setup.phase || '')
  const bytes = Math.max(0, Number(setup.downloadedBytes) || 0)
  const sample: LocalGpuRateSample = { key, phase, bytes, at: now, rate: null }
  if (phase !== 'downloading') {
    return { rate: null, sample }
  }
  // `speedBps: null` 是 Host 明确的「测速中」，不能退回瞬时斜率制造假尖峰。
  if (setup.speedBps !== undefined) {
    const speed = Number(setup.speedBps)
    return {
      rate: setup.speedBps !== null && Number.isFinite(speed) && speed >= 0 ? speed : null,
      sample,
    }
  }
  if (!previous || previous.phase !== 'downloading' || previous.key !== key || bytes < previous.bytes) {
    return { rate: null, sample }
  }
  const elapsed = now - previous.at
  if (elapsed < FALLBACK_MIN_INTERVAL_MS) {
    // 不推进采样点，让下一次调用累积出足够的跨度。
    return { rate: previous.rate ?? null, sample: previous }
  }
  const instant = ((bytes - previous.bytes) * 1000) / elapsed
  const smoothed = typeof previous.rate === 'number'
    ? previous.rate + (instant - previous.rate) * FALLBACK_EMA_ALPHA
    : instant
  return { rate: smoothed, sample: { ...sample, rate: smoothed } }
}

