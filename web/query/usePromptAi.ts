/**
 * 提示词智能的调用面（联想 / 质检 / 翻译 / 重构）。
 *
 * 这些请求由输入节拍驱动：120ms 联想、200ms 质检，且每次都要用「当时的文本」
 * 判断回包是否还有效。它们不是可缓存的服务端状态，所以不包 `useQuery`；
 * 这里只把资源函数收进 Query 层，让 `web/studio/` 不再直接引用 `web/api`。
 */

import {
  analyzeTagsRequest,
  enhancePromptRequest,
  fetchClipBudget,
  lintTagsRequest,
  searchTagsRequest,
} from '../api/core.ts'

export interface AnalyzePromptPayload {
  text: string
  style?: string
  mediaMode?: string
  activeLoras?: unknown[]
  affinity?: Record<string, unknown> | null
  family?: string
  presetId?: string
}

export function analyzePrompt(payload: AnalyzePromptPayload) {
  return analyzeTagsRequest(payload)
}

export function lintPrompt(payload: AnalyzePromptPayload) {
  return lintTagsRequest(payload)
}

export function searchPromptTags(payload: {
  q: string
  candidates?: string[]
  limit?: number
  style?: string
  presetId?: string
  mediaMode?: string
}) {
  return searchTagsRequest(payload)
}

export function promptClipBudget({ text, family }: { text?: string; family?: string } = {}) {
  return fetchClipBudget({ text, family })
}

export interface EnhancePromptInput {
  prompt: string
  presetId?: string
  cfg?: number
  locale?: string
  action?: string
  mode?: string
  firstFramePath?: string
  lastFramePath?: string
}

export function enhancePrompt(input: EnhancePromptInput) {
  return enhancePromptRequest(input)
}
