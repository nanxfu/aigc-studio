import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { fetchAppSettings, fetchSettings, saveAppSettings, saveSettings } from '../api/resources.ts'
import { controlSemanticTags, fetchTagStatus } from '../api/core.ts'
import { appSettingsViewOf } from '../logic/appSettings.js'
import { settingsViewOf } from '../logic/settings.js'
import { assertBusinessSuccess, assertOk, businessFailureOf } from './errors.ts'
import { studioQueryKeys } from './keys.ts'

export interface RuntimeSettingsView {
  [key: string]: unknown
}

export interface AppSettingsView {
  [key: string]: unknown
}

export interface TagStatusView {
  semantic?: Record<string, unknown>
  [key: string]: unknown
}

/** 运行设置（GET /api/settings）：工作区级只读，保存后原地回填。 */
export function useRuntimeSettingsQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<RuntimeSettingsView, ApiError>({
    queryKey: studioQueryKeys.settings(),
    enabled,
    queryFn: async () => {
      const result = await fetchSettings()
      const view = settingsViewOf(result)
      if (!view) throw new ApiError(0, 'invalid_response', 'Invalid settings response')
      return view as RuntimeSettingsView
    },
    staleTime: Number.POSITIVE_INFINITY,
  })
}

/** 应用设置（GET /api/app-settings）：脱敏视图，含 update / llm / imageApi / salad / vast。 */
export function useAppSettingsQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<AppSettingsView, ApiError>({
    queryKey: studioQueryKeys.appSettings(),
    enabled,
    queryFn: async () => {
      const result = await fetchAppSettings()
      const view = appSettingsViewOf(result)
      if (!view) {
        throw new ApiError(
          result.status ?? 0,
          result.ok ? 'invalid_response' : result.code,
          result.ok ? 'Invalid app settings response' : result.message,
        )
      }
      return view as AppSettingsView
    },
    staleTime: Number.POSITIVE_INFINITY,
  })
}

/**
 * 保存运行设置：只失效运行设置自身与宿主快照。
 *
 * 不能连带失效 `app-settings`：抽屉里「助手模型」页签可能还有未保存的草稿，
 * 一次算力页保存就把那份表单重置回服务端值等于吞掉用户输入。
 */
export function useSaveRuntimeSettingsMutation() {
  const queryClient = useQueryClient()
  return useMutation<unknown, ApiError, Record<string, unknown>>({
    scope: { id: 'studio:runtime-settings' },
    mutationFn: async (payload) => {
      const data = unwrapApi(await saveSettings(payload))
      assertBusinessSuccess(data)
      return data
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.settings() })
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    },
  })
}

/**
 * 保存应用设置：返回归一化后的设置视图，调用方直接用返回值回填抽屉，
 * 不必等下一次 GET 回来（旧实现也是用返回值渲染）。
 */
export function useSaveAppSettingsMutation() {
  const queryClient = useQueryClient()
  return useMutation<AppSettingsView, ApiError, Record<string, unknown>>({
    scope: { id: 'studio:app-settings' },
    mutationFn: async (payload) => {
      const result = await saveAppSettings(payload)
      const view = appSettingsViewOf(result)
      if (!view) {
        throw new ApiError(
          result.status ?? 0,
          result.ok ? 'invalid_response' : result.code,
          result.ok ? 'Invalid app settings response' : result.message,
        )
      }
      return view as AppSettingsView
    },
    onSuccess: (view) => {
      queryClient.setQueryData(studioQueryKeys.appSettings(), view)
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    },
  })
}

/**
 * 语义标签状态（GET /api/tags/status）。
 *
 * 轮询周期由数据自身决定：下载 / 加载 / 自动让路期间 1.5s（让路 3s），
 * 其余状态 `false` 自动停表。组件不再自己 `setInterval` + `clearInterval`。
 */
export function useTagStatusQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<TagStatusView, ApiError>({
    queryKey: studioQueryKeys.tagStatus(),
    enabled,
    queryFn: async () => {
      const data = unwrapApi(await fetchTagStatus()) as { status?: unknown } | null
      const status = data && typeof data === 'object' ? data.status : null
      if (!status || typeof status !== 'object' || Array.isArray(status)) {
        throw new ApiError(0, 'invalid_response', 'Invalid tag status response')
      }
      return status as TagStatusView
    },
    refetchInterval: (query) => tagStatusPollInterval(query.state.data),
    refetchIntervalInBackground: false,
    staleTime: 30_000,
  })
}

/**
 * 语义模型下载 / 建库 / 自动让路期间的轮询周期；其余状态返回 `false` 停表。
 * 单独导出是为了让单测直接断言「什么时候停」，不必等真实定时器。
 */
export function tagStatusPollInterval(data: TagStatusView | undefined): number | false {
  const semantic = data?.semantic
  const state = semantic?.state
  const pausedReason = semantic?.pausedReason
  const yielded = state === 'paused' && typeof pausedReason === 'string' && pausedReason !== 'manual_pause'
  if (yielded) return 3000
  if (state === 'downloading' || state === 'loading') return 1500
  return false
}

export interface SemanticControlInput {
  action: 'download' | 'pause' | 'resume' | 'status' | 'clear' | 'select' | 'gpu'
  profile?: string
  enabled?: boolean
}

/** 语义标签控制：返回服务端回传的最新 semantic 状态并直接写回缓存。 */
export function useControlSemanticTagsMutation() {
  const queryClient = useQueryClient()
  return useMutation<Record<string, unknown>, ApiError, SemanticControlInput>({
    scope: { id: 'studio:semantic-tags' },
    mutationFn: async ({ action, profile, enabled }) => {
      const data = unwrapApi(await controlSemanticTags(action, profile, enabled)) as {
        semantic?: unknown
      } | null
      const semantic = data && typeof data === 'object' ? data.semantic : null
      if (!semantic || typeof semantic !== 'object' || Array.isArray(semantic)) {
        throw new ApiError(0, 'invalid_response', 'Invalid semantic tag response')
      }
      return semantic as Record<string, unknown>
    },
    onSuccess: (semantic) => {
      queryClient.setQueryData<TagStatusView>(studioQueryKeys.tagStatus(), (prev) => ({
        ...(prev ?? {}),
        semantic,
      }))
    },
  })
}

/** 供 onboarding 之类「拿到结果自己判断」的调用方使用的直接校验。 */
export { assertOk, businessFailureOf }
