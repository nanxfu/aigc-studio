import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { fetchChatHistory, saveChatHistory } from '../api/library.ts'
import { studioQueryKeys } from './keys.ts'

export interface ChatHistorySnapshot {
  messages: Record<string, unknown>[]
  workspace: string
}

function readHistory(payload: unknown): ChatHistorySnapshot {
  const data = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  return {
    messages: Array.isArray(data.messages) ? (data.messages as Record<string, unknown>[]) : [],
    workspace: typeof data.workspace === 'string' ? data.workspace : '',
  }
}

/**
 * 当前工作区的对话历史（GET /api/chat/history）。
 *
 * 只在「本地线程为空、工作区已知」时开启；工作区热切换会清掉整域缓存，
 * 所以 key 不需要带 workspace —— 同一份缓存永远只对应一个活动工作区。
 */
export function useChatHistoryQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<ChatHistorySnapshot, ApiError>({
    queryKey: studioQueryKeys.chat(),
    enabled,
    queryFn: async () => readHistory(unwrapApi(await fetchChatHistory())),
    staleTime: Number.POSITIVE_INFINITY,
  })
}

/**
 * 保存对话历史（POST /api/chat/history）。
 *
 * 调用方仍保留 250ms 防抖（输入节流，不是轮询），mutation 只负责串行化写盘：
 * 同 scope 的保存按提交顺序执行，较慢的旧请求不会覆盖新内容。
 */
export function useSaveChatHistoryMutation() {
  const queryClient = useQueryClient()
  return useMutation<void, ApiError, unknown[]>({
    scope: { id: 'studio:chat-history' },
    mutationFn: async (messages) => {
      unwrapApi(await saveChatHistory(messages))
    },
    onSuccess: (_data, messages) => {
      queryClient.setQueryData<ChatHistorySnapshot>(studioQueryKeys.chat(), (prev) => ({
        workspace: prev?.workspace ?? '',
        messages: messages as Record<string, unknown>[],
      }))
    },
  })
}
