import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { queryWrapper } from '../../test/render-with-query.tsx'
import { usePromptTags } from '../studio/hooks/usePromptTags.js'

const api = vi.hoisted(() => ({
  searchTagsRequest: vi.fn(),
  fetchTagStatus: vi.fn(),
  analyzeTagsRequest: vi.fn(),
  lintTagsRequest: vi.fn(),
  fetchClipBudget: vi.fn(),
  enhancePromptRequest: vi.fn(),
}))

vi.mock('../api/core.ts', () => ({
  searchTagsRequest: api.searchTagsRequest,
  fetchTagStatus: api.fetchTagStatus,
  analyzeTagsRequest: api.analyzeTagsRequest,
  lintTagsRequest: api.lintTagsRequest,
  fetchClipBudget: api.fetchClipBudget,
  enhancePromptRequest: api.enhancePromptRequest,
}))

// 与组合层 `useAlive()` 一样保持稳定引用，避免测试自身触发质检 effect 反复执行。
const alive = async <T,>(promise: Promise<T>) => promise

describe('usePromptTags autocomplete', () => {
  it('fetchSuggestions resolves candidates through searchPromptTags', async () => {
    api.fetchTagStatus.mockResolvedValue({
      ok: true,
      status: 200,
      data: { status: { count: 42 } },
    })
    api.searchTagsRequest.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        items: [{ tag: 'serafuku', zh: ['水手服'], cat: 0, count: 342_100 }],
        matchedIndex: 0,
      },
    })

    const { result } = renderHook(
      () =>
        usePromptTags({
          alive,
          prompt: '',
          caret: 0,
          style: 'danbooru',
          activeLoras: [],
          mediaMode: 'image',
          affinity: null,
          family: 'sdxl',
          presetId: 'chroma1-hd',
        }),
      { wrapper: queryWrapper() },
    )

    const suggestions = await result.current.fetchSuggestions('seraf', ['seraf'])

    expect(api.searchTagsRequest).toHaveBeenCalledTimes(1)
    expect(api.searchTagsRequest.mock.calls[0]?.[0]).toMatchObject({
      q: 'seraf',
      limit: 8,
      style: 'danbooru',
      presetId: 'chroma1-hd',
      mediaMode: 'image',
    })
    expect(suggestions).toMatchObject({
      matchedIndex: 0,
      items: [{ tag: 'serafuku' }],
    })
  })
})
