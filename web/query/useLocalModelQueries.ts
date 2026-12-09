import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../api.ts'
import {
  deleteLocalModel,
  downloadLocalModel,
  fetchLocalGpuConfig,
  fetchLocalHardware,
  fetchLocalModels,
  probeLocalGpuConfig,
  saveLocalGpuConfig,
  saveLocalModelsDir,
  toggleLocalModel,
} from '../api/localModels.ts'
import { studioQueryKeys } from './keys.ts'

export interface LocalModelItem {
  id: string
  status: string
  disabled?: boolean
  [key: string]: unknown
}

function failureOf(result: unknown, fallbackCode: string): ApiError {
  const shape = (result ?? {}) as { status?: unknown; code?: unknown; message?: unknown }
  return new ApiError(
    Number.isFinite(Number(shape.status)) ? Number(shape.status) : 0,
    typeof shape.code === 'string' && shape.code ? shape.code : fallbackCode,
    typeof shape.message === 'string' ? shape.message : '',
  )
}

/**
 * 本机端侧模型清单（GET /api/local-models）。
 *
 * 只要有条目处于 downloading 就按 500ms 轮询，其余状态自动停表：
 * 旧实现靠组件里的 setInterval 加 refreshSeqRef 双保险，现在由数据决定节拍。
 */
export function useLocalModelsQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<LocalModelItem[], ApiError>({
    queryKey: studioQueryKeys.localModels(),
    enabled,
    queryFn: async () => {
      const result = await fetchLocalModels()
      if (!result.ok) throw failureOf(result, 'local_models_load_failed')
      const models = (result as { models?: unknown }).models
      return Array.isArray(models) ? (models as LocalModelItem[]) : []
    },
    refetchInterval: (query) =>
      query.state.data?.some((item) => item.status === 'downloading') ? 500 : false,
    refetchIntervalInBackground: false,
    staleTime: 0,
  })
}

function invalidateModels(queryClient: ReturnType<typeof useQueryClient>) {
  void queryClient.invalidateQueries({ queryKey: studioQueryKeys.localModels() })
}

/** 下载 / 删除 / 启停本机模型：都是写操作，成功后刷新清单。 */
export function useLocalModelMutations() {
  const queryClient = useQueryClient()
  const onSuccess = () => invalidateModels(queryClient)
  const download = useMutation<void, ApiError, string>({
    mutationFn: async (id) => {
      const result = await downloadLocalModel(id)
      if (!result.ok) throw failureOf(result, 'local_model_download_failed')
    },
    onSuccess,
  })
  const remove = useMutation<void, ApiError, string>({
    mutationFn: async (id) => {
      const result = await deleteLocalModel(id)
      if (!result.ok) throw failureOf(result, 'local_model_delete_failed')
    },
    onSuccess,
  })
  const toggle = useMutation<void, ApiError, { id: string; enabled: boolean }>({
    scope: { id: 'studio:local-models' },
    mutationFn: async ({ id, enabled }) => {
      const result = await toggleLocalModel(id, enabled)
      if (!result.ok) throw failureOf(result, 'local_model_toggle_failed')
    },
    onSuccess,
  })
  return { download, remove, toggle }
}

export interface LocalModelsDirState {
  models: LocalModelItem[]
  dir: string
  defaultDir: string
  customDir: string
  overrideDir: string
}

/**
 * 本机模型目录与清单共用同一个 key：目录页与模型卡片读的是同一份数据，
 * 不会为了拿目录再打一次 GET。
 */
export function useLocalModelsDirQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<LocalModelsDirState, ApiError>({
    queryKey: studioQueryKeys.localModels(),
    enabled,
    queryFn: async () => {
      const result = await fetchLocalModels()
      if (!result.ok) throw failureOf(result, 'local_models_load_failed')
      const data = result as {
        models?: unknown
        dir?: unknown
        defaultDir?: unknown
        customDir?: unknown
        overrideDir?: unknown
      }
      return {
        models: Array.isArray(data.models) ? (data.models as LocalModelItem[]) : [],
        dir: typeof data.dir === 'string' ? data.dir : '',
        defaultDir: typeof data.defaultDir === 'string' ? data.defaultDir : '',
        customDir: typeof data.customDir === 'string' ? data.customDir : '',
        overrideDir: typeof data.overrideDir === 'string' ? data.overrideDir : '',
      }
    },
    refetchInterval: (query) =>
      query.state.data?.models.some((item) => item.status === 'downloading') ? 500 : false,
    refetchIntervalInBackground: false,
    staleTime: 0,
  })
}

/** 保存本机模型目录：成功后失效清单，让新目录立即反映到卡片上。 */
export function useSaveLocalModelsDirMutation() {
  const queryClient = useQueryClient()
  return useMutation<string, ApiError, string>({
    mutationFn: async (dir) => {
      const result = await saveLocalModelsDir(dir)
      if (!result.ok) throw failureOf(result, 'local_models_dir_save_failed')
      const next = (result as { dir?: unknown }).dir
      return typeof next === 'string' ? next : ''
    },
    onSuccess: () => {
      invalidateModels(queryClient)
    },
  })
}

export interface LocalGpuConfig {
  [key: string]: unknown
}

/** 本机 GPU 配置（GET /api/local-gpu/config）：设置页与本机模型页共用。 */
export function useLocalGpuConfigQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<LocalGpuConfig, ApiError>({
    queryKey: studioQueryKeys.localGpuConfig(),
    enabled,
    queryFn: async () => {
      const result = await fetchLocalGpuConfig()
      if (!result.ok) throw failureOf(result, 'local_gpu_config_load_failed')
      const config = (result as { config?: unknown }).config
      if (!config || typeof config !== 'object') {
        throw new ApiError(0, 'invalid_response', 'Invalid local GPU config')
      }
      return config as LocalGpuConfig
    },
    staleTime: Number.POSITIVE_INFINITY,
  })
}

/** 保存本机 GPU 配置：成功后失效配置与宿主快照。 */
export function useSaveLocalGpuConfigMutation() {
  const queryClient = useQueryClient()
  return useMutation<unknown, ApiError, Record<string, unknown>>({
    scope: { id: 'studio:local-gpu-config' },
    mutationFn: async (patch) => {
      const result = await saveLocalGpuConfig(patch)
      if (!result.ok) throw failureOf(result, 'local_gpu_config_save_failed')
      return (result as { config?: unknown }).config ?? null
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.localGpuConfig() })
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    },
  })
}

/** 试跑本机 GPU 配置：一次性的可执行性探测，结果只用于当前表单。 */
export function useProbeLocalGpuConfigMutation() {
  return useMutation<Record<string, unknown>, ApiError, Record<string, unknown>>({
    mutationFn: async (draft) => {
      const result = await probeLocalGpuConfig(draft)
      if (!result.ok) throw failureOf(result, 'local_gpu_probe_failed')
      const probe = (result as { probe?: unknown }).probe
      return probe && typeof probe === 'object' ? (probe as Record<string, unknown>) : {}
    },
  })
}

/** 本机硬件（GET /api/local-hardware）：GPU 型号与显存，跨工作区、变化极慢。 */
export function useLocalHardwareQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<Record<string, unknown>, ApiError>({
    queryKey: studioQueryKeys.localHardware(),
    enabled,
    queryFn: async () => {
      const result = await fetchLocalHardware()
      if (!result.ok) throw failureOf(result, 'local_hardware_load_failed')
      const hardware = (result as { hardware?: unknown }).hardware
      if (!hardware || typeof hardware !== 'object') {
        throw new ApiError(0, 'invalid_response', 'Invalid local hardware payload')
      }
      return hardware as Record<string, unknown>
    },
    staleTime: 5 * 60 * 1000,
  })
}
