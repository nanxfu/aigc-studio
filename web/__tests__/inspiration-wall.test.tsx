import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithQuery } from '../../test/render-with-query.tsx'
import { INSPIRATION_STORAGE_KEY, inspirationCache } from '../logic/inspirationCache.js'
import { InspirationWall } from '../studio/stage/InspirationWall.jsx'

const api = vi.hoisted(() => ({
  fetchInspirations: vi.fn(),
  fetchInspirationTagSuggestions: vi.fn(),
}))

vi.mock('../api/core.ts', () => ({
  fetchInspirations: api.fetchInspirations,
  fetchInspirationTagSuggestions: api.fetchInspirationTagSuggestions,
}))

const LABELS: Record<string, string> = {
  'studio.inspire.wallTitle': '发现灵感',
  'studio.inspire.wallSubtitle': '点击预览大图与提示词，一键带入左栏开始创作',
  'studio.inspire.sortLabel': '排序方式',
  'studio.inspire.sort.hot': '热门',
  'studio.inspire.sort.collected': '高收藏',
  'studio.inspire.sort.newest': '最新',
  'studio.inspire.periodLabel': '时间范围',
  'studio.inspire.period.day': '今日',
  'studio.inspire.period.week': '本周',
  'studio.inspire.period.month': '本月',
  'studio.inspire.period.all': '全部',
  'studio.inspire.ratingLabel': '内容分级',
  'studio.inspire.rating.sfw': 'SFW',
  'studio.inspire.rating.nsfw': 'NSFW',
  'studio.inspire.filter': '筛选',
  'studio.inspire.filterToggle': '标签与关键词筛选',
  'studio.inspire.filterInclude': '包含',
  'studio.inspire.filterIncludePlaceholder': '输入标签/词回车',
  'studio.inspire.filterExclude': '屏蔽',
  'studio.inspire.filterExcludePlaceholder': '输入不想看的标签/词',
  'studio.inspire.filterRemove': '移除',
  'studio.inspire.filterAdd': '添加',
  'studio.inspire.filterSearchingTags': '正在联想标签…',
  'studio.inspire.filterClear': '清空筛选',
  'studio.inspire.filterSuggested': '当前高频标签',
  'studio.inspire.filterSuggestedIncludeHint': '点击仅看含此标签的作品',
  'studio.inspire.filterSuggestedExcludeHint': '点击屏蔽此标签',
  'studio.inspire.refresh': '刷新灵感流',
  'studio.inspire.useNow': '做同款',
  'studio.inspire.appliedShort': '已带入',
  'studio.inspire.previewModalTitle': '灵感画面预览',
  'studio.inspire.browse': '浏览灵感画面',
  'studio.inspire.detail': '查看细节',
  'studio.inspire.inspectHint': '双击画面查看细节',
  'studio.inspire.dragHint': '拖动画面查看 · 双击复位',
  'studio.inspire.prev': '上一张',
  'studio.inspire.next': '下一张',
  'studio.inspire.copyPrompt': '复制',
  'studio.inspire.copied': '已复制',
  'studio.inspire.copyFailed': '复制失败',
  'studio.inspire.negativePrompt': '负向提示词',
  'studio.inspire.tags': '画面标签',
  'studio.inspire.tagsShowAll': '展开全部 ({count})',
  'studio.inspire.tagsCollapse': '收起',
  'studio.inspire.filterTagHint': '点击仅看含此标签的作品',
  'studio.inspire.filterTagActiveHint': '已加入包含筛选，点击移除',
  'studio.inspire.keepCurrentModel': '保留当前所选模型',
  'studio.inspire.applyAll': '带入创作（做同款）',
  'studio.inspire.applyPromptOnly': '仅填入提示词',
  'studio.inspire.appliedPromptOnly': '已将提示词填入左栏',
  'studio.inspire.loadingMore': '正在加载更多灵感…',
  'studio.inspire.loadMore': '加载更多',
  'studio.inspire.noMore': '已经到底了',
  'studio.inspire.loadFailed': '请检查网络连接后重试',
  'studio.inspire.emptyTitle': '这个范围内还没有灵感',
  'studio.inspire.emptyHint': '试试其他时间范围',
  'studio.inspire.emptyFilteredHint': '当前筛选条件下没有匹配作品，可以清空或调整筛选标签。',
  'studio.inspire.retry': '重试',
  'studio.inspire.imageFailed': '图片暂时无法显示',
  'studio.inspire.imageLoading': '正在加载画面…',
  'studio.guidance.close': '关闭',
  'studio.prompt': '提示词',
  'studio.stage.zoomIn': '放大细节',
  'studio.stage.fit': '适应画面',
}

const t = (key: string) => LABELS[key] || key

function makeItem(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    mediaType: 'image',
    rating: 'sfw',
    thumbUrl: `https://example.com/${id}-thumb.jpg`,
    previewUrl: `https://example.com/${id}-preview.jpg`,
    originalUrl: `https://example.com/${id}-orig.jpg`,
    width: 1024,
    height: 1280,
    prompt: `cinematic portrait ${id}, soft neon light`,
    negativePrompt: 'blurry',
    tags: ['portrait', 'cinematic', 'neon'],
    baseModel: 'Flux.1 D',
    modelName: 'flux-dev',
    reactions: 128,
    ...overrides,
  }
}

beforeEach(() => {
  window.localStorage.removeItem(INSPIRATION_STORAGE_KEY)
  inspirationCache.setFilters({ include: [], exclude: [] })
  api.fetchInspirations.mockReset()
  api.fetchInspirationTagSuggestions.mockReset()
  api.fetchInspirationTagSuggestions.mockResolvedValue({ ok: true, status: 200, data: { tags: ['portrait', 'porcelain'] } })
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  })
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('InspirationWall interactions', () => {
  it('supports combobox filter input without blur auto-commit, IME premature commit, or Escape lockup', async () => {
    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [makeItem('1'), makeItem('2')], nextCursor: null, stale: false },
    })

    renderWithQuery(<InspirationWall t={t} onApplyItem={vi.fn()} />)
    await screen.findByText('做同款', { selector: 'button span' }).catch(() => null)
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: '标签与关键词筛选' }))
    const includeInput = screen.getByRole('combobox', { name: '包含' })

    fireEvent.focus(includeInput)
    fireEvent.change(includeInput, { target: { value: 'por' } })

    const listbox = await screen.findByRole('listbox')
    expect(includeInput).toHaveAttribute('aria-controls', listbox.id)
    expect(includeInput).toHaveAttribute('aria-expanded', 'true')

    // Escape closes dropdown while input remains focused; typing re-opens it.
    fireEvent.keyDown(includeInput, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(includeInput).toHaveAttribute('aria-expanded', 'false')

    fireEvent.change(includeInput, { target: { value: 'port' } })
    await screen.findByRole('listbox')

    // Blur must NOT silently auto-commit partial text as a filter chip.
    fireEvent.blur(includeInput)
    expect(screen.queryByRole('button', { name: '移除 port' })).toBeNull()
    expect((includeInput as HTMLInputElement).value).toBe('port')

    // IME composition Enter must NOT commit prematurely.
    fireEvent.focus(includeInput)
    fireEvent.keyDown(includeInput, { key: 'Enter', keyCode: 229 })
    expect(screen.queryByRole('button', { name: '移除 port' })).toBeNull()

    // ArrowDown + Enter picks the active suggestion and commits the chip.
    fireEvent.keyDown(includeInput, { key: 'ArrowDown' })
    const firstOption = screen.getAllByRole('option')[0]
    expect(includeInput).toHaveAttribute('aria-activedescendant', firstOption.id)
    fireEvent.keyDown(includeInput, { key: 'Enter' })

    await waitFor(() => expect(screen.getByRole('button', { name: '移除 portrait' })).toBeInTheDocument())
    expect((includeInput as HTMLInputElement).value).toBe('')
  })

  it('shows spinning busy state on manual refresh and empty-filter recovery action', async () => {
    let resolveRefresh!: (val: unknown) => void
    api.fetchInspirations
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [makeItem('1')], nextCursor: null, stale: false },
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRefresh = resolve
      }))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [], nextCursor: null, stale: false },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [makeItem('1')], nextCursor: null, stale: false },
      })

    const { container } = renderWithQuery(<InspirationWall t={t} onApplyItem={vi.fn()} />)
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(1))

    const refreshBtn = screen.getByRole('button', { name: '刷新灵感流' })
    fireEvent.click(refreshBtn)

    await waitFor(() => {
      expect(refreshBtn).toHaveClass('is-spinning')
      expect(refreshBtn).toBeDisabled()
      expect(container.querySelector('.ofs-inspire-progress')).not.toBeNull()
    })

    resolveRefresh({
      ok: true,
      status: 200,
      data: { items: [makeItem('1')], nextCursor: null, stale: false },
    })
    await waitFor(() => {
      expect(refreshBtn).not.toBeDisabled()
      expect(refreshBtn).not.toHaveClass('is-spinning')
    })

    // Open filters, add a term that yields empty results, then use empty-state Clear button.
    fireEvent.click(screen.getByRole('button', { name: '标签与关键词筛选' }))
    const includeInput = screen.getByRole('combobox', { name: '包含' })
    fireEvent.change(includeInput, { target: { value: 'nonexistent-tag' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    await screen.findByText('当前筛选条件下没有匹配作品，可以清空或调整筛选标签。')
    const clearButtons = screen.getAllByRole('button', { name: '清空筛选' })
    fireEvent.click(clearButtons[clearButtons.length - 1])

    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(1))
  })

  it('prefetches next page while browsing modal and handles zoom, copy, and apply', async () => {
    const itemsPage1 = [makeItem('a'), makeItem('b'), makeItem('c'), makeItem('d')]
    const itemsPage2 = [makeItem('e')]
    api.fetchInspirations
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: itemsPage1, nextCursor: 'cursor-2', stale: false },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: itemsPage2, nextCursor: null, stale: false },
      })

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const onApplyItem = vi.fn(() => ({ matchedPreset: null, ratioId: '3:4', attachedFirstFrame: false }))
    const { container } = renderWithQuery(<InspirationWall t={t} onApplyItem={onApplyItem} />)
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(4))

    // Open item 'b' (index 1 = total - 3), which triggers prefetch of page 2.
    fireEvent.click(screen.getByRole('button', { name: '灵感画面预览: cinematic portrait b, soft neon light' }))

    await screen.findByRole('dialog')
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenCalledTimes(2))
    await screen.findByText('2 / 5')

    // Copy prompt works and shows copied state.
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    await screen.findByText('已复制')
    expect(writeText).toHaveBeenCalledWith(itemsPage1[1].prompt)

    // Zoom button enables after image load and toggles 200%.
    const modalImg = container.closest('body')?.querySelector('.ofs-inspire-modal-img') as HTMLImageElement
    fireEvent.load(modalImg)
    const zoomBtn = screen.getByRole('button', { name: '放大细节' })
    expect(zoomBtn).not.toBeDisabled()
    fireEvent.click(zoomBtn)
    expect(screen.getByText('200%')).toBeInTheDocument()

    // Apply closes modal and marks card with applied pill.
    fireEvent.click(screen.getByRole('button', { name: '带入创作（做同款）' }))
    expect(onApplyItem).toHaveBeenCalledWith(itemsPage1[1], { switchModel: true, applyFrame: true })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(container.querySelector('.ofs-inspire-applied-pill')).not.toBeNull()
  })

  it('displays image tags in preview modal with expand toggle and click-to-filter', async () => {
    const manyTags = Array.from({ length: 15 }, (_, idx) => `tag-${idx + 1}`)
    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [makeItem('t1', { tags: manyTags })], nextCursor: null, stale: false },
    })

    const { container } = renderWithQuery(<InspirationWall t={t} onApplyItem={vi.fn()} />)
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(1))

    fireEvent.click(screen.getByRole('button', { name: '灵感画面预览: cinematic portrait t1, soft neon light' }))
    await screen.findByRole('dialog')

    expect(screen.getByText('画面标签')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'tag-1' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'tag-15' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '展开全部 (15)' }))
    expect(screen.getByRole('button', { name: 'tag-15' })).toBeInTheDocument()

    // Clicking a tag adds it to include filters, opens the filter bar, and closes the modal.
    fireEvent.click(screen.getByRole('button', { name: 'tag-15' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('button', { name: '移除 tag-15' })).toBeInTheDocument()
  })
})
