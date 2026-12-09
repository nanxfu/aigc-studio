/**
 * 本机 GPU 模型准备（下载 / 取消 / 删除）的兼容外壳。
 *
 * 数据与轮询已经收口到 `web/query/useLocalGpuSetupQuery.ts`：
 *  - 快照来自 Query 缓存，顶栏、设置页、引导页看到的是同一份；
 *  - 下载中由 `refetchInterval` 驱动，其余状态自动停表；
 *  - 取消 / 开始 / 删除都是 mutation，不再自己维护 `generation` 代号与 `startPromise`。
 *
 * 对外仍导出原来的 `{ setup, working, busyKey, cancelling, error, ... , refresh, start, cancel, remove }`，
 * 调用点不需要改。`onReady` / `onCancel` 由「阶段跃迁」驱动，不再在模块级维护订阅表。
 */

import React from 'react'

import { ApiError } from '../api.ts'
import {
  bytesPerSecondOf,
  isSetupActive,
  useCancelLocalGpuSetupMutation,
  useLocalGpuSetupQuery,
  useRemoveLocalGpuModelMutation,
  useStartLocalGpuSetupMutation,
  type LocalGpuSetupSnapshot,
} from '../query/useLocalGpuSetupQuery.ts'

export interface LocalGpuSetupView {
  setup: LocalGpuSetupSnapshot | null
  working: boolean
  busyKey: string
  cancelling: boolean
  error: string
  bytesPerSecond: number | null
  connectionError: string
  actionError: string
  active: boolean
  refresh: (presetId?: string, variantId?: string) => Promise<unknown>
  start: (presetId?: string, variantId?: string, initialSetup?: Record<string, unknown>) => Promise<unknown>
  cancel: (presetId?: string, variantId?: string) => Promise<unknown>
  remove: (presetId: string, variantId?: string) => Promise<unknown>
}

export interface UseLocalGpuSetupOptions {
  onReady?: ((event: { phase: string }) => void) | null
  onCancel?: (() => void) | null
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message || error.code
  if (error instanceof Error) return error.message
  return ''
}

export function useLocalGpuSetup({ onReady = null, onCancel = null }: UseLocalGpuSetupOptions = {}): LocalGpuSetupView {
  const setupQuery = useLocalGpuSetupQuery()
  const startMutation = useStartLocalGpuSetupMutation()
  const cancelMutation = useCancelLocalGpuSetupMutation()
  const removeMutation = useRemoveLocalGpuModelMutation()
  const startPending = startMutation.isPending
  const cancelPending = cancelMutation.isPending
  const removePending = removeMutation.isPending
  const working = startPending || cancelPending || removePending

  const setup = setupQuery.data ?? null
  const [rateSample, setRateSample] = React.useState<{ key: string; phase: string; bytes: number; at: number } | null>(null)
  const [bytesPerSecond, setBytesPerSecond] = React.useState<number | null>(null)
  React.useEffect(() => {
    // 采样点只在 setup 引用变化时推进（轮询 700ms 一次），避免每次渲染重算 Date.now()。
    const rate = bytesPerSecondOf(rateSample, setup, Date.now())
    setBytesPerSecond(rate.rate)
    if (rate.sample) setRateSample(rate.sample)
    // rateSample 不能进依赖：它是本 effect 的输出，进依赖会自激。
  }, [setup])

  const busyKey = String(setup?.presetId || '')
  const active = working || isSetupActive(setup)

  // 阶段跃迁 → onReady：下载完成、取消收敛、删除完成都会经过这里，
  // 与旧实现里 notifyReady 的触发点一一对应（ready / cancelling / idle / removed）。
  const lastPhaseRef = React.useRef<string>('')
  React.useEffect(() => {
    const phase = String(setup?.phase || '')
    if (phase === lastPhaseRef.current) return
    lastPhaseRef.current = phase
    if (phase === 'ready') onReady?.({ phase })
  }, [setup, onReady])
  React.useEffect(() => {
    if (!cancelPending) return
    onCancel?.()
  }, [cancelPending, onCancel])

  const refresh = React.useCallback(
    async (presetId = '', variantId = '') => {
      // 目标（presetId / variantId）只影响 Host 的首次探测；缓存槽按来源无关的单一 key 存，
      // 因此这里只需重取，不必换 key 或手写占位数据。
      void presetId
      void variantId
      try {
        return await setupQuery.refetch()
      } catch (error) {
        return { ok: false, code: 'network', message: messageOf(error) }
      }
    },
    [setupQuery],
  )

  const start = React.useCallback(
    async (presetId = '', variantId = '') => {
      if (active) return { ok: false, busy: true, setup }
      try {
        return { ok: true, setup: await startMutation.mutateAsync({ presetId, variantId }) }
      } catch (error) {
        return { ok: false, code: error instanceof ApiError ? error.code : 'network', message: messageOf(error) }
      }
    },
    [active, setup, startMutation],
  )

  const cancel = React.useCallback(
    async (presetId = '', variantId = '') => {
      try {
        return { ok: true, setup: await cancelMutation.mutateAsync({ presetId, variantId }) }
      } catch (error) {
        return { ok: false, code: error instanceof ApiError ? error.code : 'network', message: messageOf(error) }
      }
    },
    [cancelMutation],
  )

  const remove = React.useCallback(
    async (presetId: string, variantId = '') => {
      if (active) return { ok: false, code: 'busy', message: '' }
      try {
        await removeMutation.mutateAsync({ presetId, variantId })
        return { ok: true }
      } catch (error) {
        return { ok: false, code: error instanceof ApiError ? error.code : 'network', message: messageOf(error) }
      }
    },
    [active, removeMutation],
  )

  return {
    setup,
    working,
    busyKey,
    cancelling: cancelPending,
    error: setupQuery.isError ? messageOf(setupQuery.error) : '',
    bytesPerSecond,
    connectionError: setupQuery.isError ? 'network' : '',
    actionError: startMutation.isError ? messageOf(startMutation.error) : '',
    active,
    refresh,
    start,
    cancel,
    remove,
  }
}
