import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiError } from '../api.ts'
import {
  deleteLocalLoraCard,
  deleteLoraRecipe,
  fetchLocalLoraCards,
  fetchLoraRecipes,
  importLocalLora,
  importLocalLoraFromUrl,
  inspectLoraUrl,
  saveLoraRecipe,
} from '../api/localModels.ts'
import { assertOk } from './errors.ts'
import { studioQueryKeys } from './keys.ts'

/**
 * 本机 LoRA 卡片库与配方（GET local-gpu/loras + local-gpu/lora-recipes）。
 *
 * 两个列表都由用户在本机文件系统里维护，跨工作区、变化频率低：
 * 进缓存后由写操作 mutation 失效，组件不再自己维护 `cancelled` 标记。
 */
export function useLoraCardsQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<Record<string, unknown>[], ApiError>({
    queryKey: studioQueryKeys.loraCards(),
    enabled,
    queryFn: async () => {
      const result = assertOk(await fetchLocalLoraCards())
      return Array.isArray(result.cards) ? (result.cards as Record<string, unknown>[]) : []
    },
    staleTime: 60_000,
  })
}

export function useLoraRecipesQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<Record<string, unknown>[], ApiError>({
    queryKey: studioQueryKeys.loraRecipes(),
    enabled,
    queryFn: async () => {
      const result = assertOk(await fetchLoraRecipes())
      return Array.isArray(result.recipes) ? (result.recipes as Record<string, unknown>[]) : []
    },
    staleTime: 60_000,
  })
}

/** 写操作完成后让两个列表一起失效；卡片里带 recipe / 封面，单独失效会渲染出旧组合。 */
export function useInvalidateLoraLibraryMutation() {
  const queryClient = useQueryClient()
  return useMutation<void, ApiError, void>({
    mutationFn: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: studioQueryKeys.loraCards() }),
        queryClient.invalidateQueries({ queryKey: studioQueryKeys.loraRecipes() }),
      ])
    },
  })
}

/**
 * LoRA 卡片 / 配方的写操作。
 *
 * 都是「用户点一下、返回最新卡片全量」的命令式动作，调用方用 `busy/message`
 * 做局部 UI 反馈；这里只负责把资源函数收进 Query 层，并统一成功后的失效。
 */
export interface LoraWriteOutcome<T> {
  ok: boolean
  message: string
  value: T | null
}

function messageOf(result: unknown): string {
  const shape = (result ?? {}) as { message?: unknown }
  return typeof shape.message === 'string' ? shape.message : ''
}

export async function saveLoraRecipeAndCards(
  recipe: Record<string, unknown>,
): Promise<LoraWriteOutcome<Record<string, unknown>[]>> {
  const result = await saveLoraRecipe(recipe)
  return {
    ok: result.ok,
    message: messageOf(result),
    value: result.ok && Array.isArray(result.recipes) ? (result.recipes as Record<string, unknown>[]) : null,
  }
}

export async function deleteLoraRecipeAndCards(
  id: string,
): Promise<LoraWriteOutcome<Record<string, unknown>[]>> {
  const result = await deleteLoraRecipe(id)
  return {
    ok: result.ok,
    message: messageOf(result),
    value: result.ok && Array.isArray(result.recipes) ? (result.recipes as Record<string, unknown>[]) : null,
  }
}

export async function deleteLoraCardById(
  cardId: string,
): Promise<LoraWriteOutcome<Record<string, unknown>[]>> {
  const result = await deleteLocalLoraCard(cardId)
  return {
    ok: result.ok,
    message: messageOf(result),
    value: result.ok && Array.isArray(result.cards) ? (result.cards as Record<string, unknown>[]) : null,
  }
}

export function importLoraSpec(spec: Record<string, unknown>) {
  return importLocalLora(spec)
}

export function importLoraFromUrl(spec: Record<string, unknown>) {
  return importLocalLoraFromUrl(spec)
}

export function inspectLoraUrlSpec(spec: {
  url: string
  family?: string
  locale?: string
  allowLlm?: boolean
  saveCard?: boolean
}) {
  return inspectLoraUrl(spec)
}

export function useInspectLoraUrlMutation() {
  const queryClient = useQueryClient()
  return useMutation<
    Record<string, unknown>,
    ApiError,
    { url: string; family?: string; locale?: string; allowLlm?: boolean; saveCard?: boolean }
  >({
    mutationFn: async (spec) => assertOk(await inspectLoraUrl(spec)) as Record<string, unknown>,
    onSuccess: (data) => {
      if (Array.isArray(data?.cards)) {
        queryClient.setQueryData(studioQueryKeys.loraCards(), data.cards)
      }
    },
  })
}

export function useImportLoraFromUrlMutation() {
  const queryClient = useQueryClient()
  return useMutation<Record<string, unknown>, ApiError, Record<string, unknown>>({
    mutationFn: async (spec) =>
      assertOk(await importLocalLoraFromUrl(spec)) as Record<string, unknown>,
    onSuccess: (data) => {
      if (Array.isArray(data?.cards)) {
        queryClient.setQueryData(studioQueryKeys.loraCards(), data.cards)
      }
    },
  })
}

/** 一键保存 LoRA 配方（灵感墙资源卡片 / 工作台配方管理共用），成功后同步配方缓存。 */
export function useSaveLoraRecipeMutation() {
  const queryClient = useQueryClient()
  return useMutation<
    { recipe: Record<string, unknown> | null; recipes: Record<string, unknown>[] },
    ApiError,
    Record<string, unknown>
  >({
    mutationFn: async (recipe) => {
      const result = assertOk(await saveLoraRecipe(recipe)) as {
        recipe?: unknown
        recipes?: unknown
      }
      return {
        recipe:
          result.recipe && typeof result.recipe === 'object'
            ? (result.recipe as Record<string, unknown>)
            : null,
        recipes: Array.isArray(result.recipes)
          ? (result.recipes as Record<string, unknown>[])
          : [],
      }
    },
    onSuccess: (data) => {
      queryClient.setQueryData(studioQueryKeys.loraRecipes(), data.recipes)
    },
  })
}

/** 调整配方内 LoRA 权重后保存更新（保持同一配方 id 覆盖写）。 */
export function useUpdateLoraRecipeMutation() {
  return useSaveLoraRecipeMutation()
}
