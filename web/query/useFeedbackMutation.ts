import { useMutation } from '@tanstack/react-query'
import {
  ApiError,
  type FeedbackCategory,
  type FeedbackClientContext,
  type FeedbackPayload,
  type FeedbackResponse,
  submitFeedback,
  unwrapApi,
} from '../api.ts'

export { ApiError, type FeedbackCategory, type FeedbackClientContext }

/**
 * 提交用户反馈（POST /api/feedback）：按规范用 unwrapApi 解包为 ApiError，
 * 业务 `{ ok: false }` 同样抛出，保证失败保留用户表单输入并在弹层内联报错。
 */
export function useFeedbackMutation() {
  return useMutation<FeedbackResponse, ApiError, FeedbackPayload>({
    mutationFn: async (payload) => {
      const data = unwrapApi(await submitFeedback(payload))
      if (!data || data.ok === false) {
        throw new ApiError(
          200,
          data?.error?.code || 'feedback_rejected',
          data?.error?.message || 'feedback_rejected',
        )
      }
      return data
    },
  })
}
