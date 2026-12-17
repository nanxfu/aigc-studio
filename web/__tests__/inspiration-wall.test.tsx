import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithQuery } from '../../test/render-with-query.tsx'
import { LIMITS } from '../../shared/contract.js'
import { INSPIRATION_STORAGE_KEY, inspirationCache } from '../logic/inspirationCache.js'
import { useFormStore } from '../stores/index.ts'
import { useStudioForm } from '../studio/hooks/useStudioForm.js'
import { InspirationWall } from '../studio/stage/InspirationWall.jsx'

const api = vi.hoisted(() => ({
  fetchInspirations: vi.fn(),
  fetchInspirationTagSuggestions: vi.fn(),
  fetchInspirationBookmarks: vi.fn(),
  saveInspirationBookmark: vi.fn(),
  deleteInspirationBookmark: vi.fn(),
}))

const loraApi = vi.hoisted(() => ({
  inspectLoraUrl: vi.fn(),
  importLocalLoraFromUrl: vi.fn(),
}))

const customModelApi = vi.hoisted(() => ({
  fetchCustomModels: vi.fn(),
  inspectCustomModel: vi.fn(),
  saveCustomModel: vi.fn(),
  deleteCustomModel: vi.fn(),
  downloadCustomModel: vi.fn(),
  cancelCustomModelDownload: vi.fn(),
}))

vi.mock('../api/core.ts', () => ({
  fetchInspirations: api.fetchInspirations,
  fetchInspirationTagSuggestions: api.fetchInspirationTagSuggestions,
  fetchInspirationBookmarks: api.fetchInspirationBookmarks,
  saveInspirationBookmark: api.saveInspirationBookmark,
  deleteInspirationBookmark: api.deleteInspirationBookmark,
  analyzeTagsRequest: vi.fn().mockResolvedValue({ ok: true, status: 200, data: {} }),
  lintTagsRequest: vi.fn().mockResolvedValue({ ok: true, status: 200, data: {} }),
  fetchClipBudget: vi.fn().mockResolvedValue({ ok: true, status: 200, data: {} }),
  enhancePromptRequest: vi.fn().mockResolvedValue({ ok: true, status: 200, data: {} }),
  searchTagsRequest: vi.fn().mockResolvedValue({ ok: true, status: 200, data: { items: [] } }),
  fetchTagStatus: vi.fn().mockResolvedValue({ ok: true, status: 200, data: { status: { count: 0 } } }),
  controlSemanticTags: vi.fn().mockResolvedValue({ ok: true, status: 200, data: {} }),
  previewRuntimePlan: vi.fn().mockResolvedValue({ ok: true, status: 200, data: { plan: null } }),
  refreshImageModels: vi.fn().mockResolvedValue({ ok: true, status: 200, data: { presets: [] } }),
}))

vi.mock('../api/localModels.ts', () => ({
  inspectLoraUrl: loraApi.inspectLoraUrl,
  importLocalLoraFromUrl: loraApi.importLocalLoraFromUrl,
}))

vi.mock('../api/customModels.ts', () => ({
  fetchCustomModels: customModelApi.fetchCustomModels,
  inspectCustomModel: customModelApi.inspectCustomModel,
  saveCustomModel: customModelApi.saveCustomModel,
  deleteCustomModel: customModelApi.deleteCustomModel,
  downloadCustomModel: customModelApi.downloadCustomModel,
  cancelCustomModelDownload: customModelApi.cancelCustomModelDownload,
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
  'studio.inspire.filterMatchMode': '匹配规则',
  'studio.inspire.filterMatchAnd': '全部命中',
  'studio.inspire.filterMatchOr': '任一命中',
  'studio.inspire.filterMatchAndHint': '作品需同时包含上方全部包含词',
  'studio.inspire.filterMatchOrHint': '作品包含上方任意一个包含词即可',
  'studio.inspire.filterMatchModeToggleHint': '点击切换全部命中 / 任一命中',
  'studio.inspire.filterSuggested': '当前高频标签',
  'studio.inspire.filterSuggestedIncludeHint': '点击仅看含此标签的作品',
  'studio.inspire.filterSuggestedExcludeHint': '点击屏蔽此标签',
  'studio.inspire.bookmarks': '收藏',
  'studio.inspire.bookmarksTitle': '我的灵感收藏',
  'studio.inspire.bookmarksSubtitle': '已保存在本地的灵感快照与缩略图，离线亦可查看与一键做同款',
  'studio.inspire.bookmarksToggleHint': '查看我收藏的灵感',
  'studio.inspire.bookmarkAdd': '收藏灵感',
  'studio.inspire.bookmarkRemove': '取消收藏',
  'studio.inspire.bookmarked': '已收藏',
  'studio.inspire.bookmarkAddedNotice': '已收藏到全局灵感库',
  'studio.inspire.bookmarkRemovedNotice': '已从灵感收藏中移除',
  'studio.inspire.bookmarkFailedNotice': '收藏操作失败，请稍后重试',
  'studio.inspire.bookmarksEmptyTitle': '还没有收藏任何灵感',
  'studio.inspire.bookmarksEmptyHint': '浏览灵感墙时点击卡片或预览窗里的书签图标，即可将好词好图永久保存到本地。',
  'studio.inspire.bookmarksBackToFeed': '返回发现灵感',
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
  'studio.inspire.willMatchModel': '将自动匹配内置模型：{model}',
  'studio.inspire.willMatchCustomExact': '已匹配同款自定义底模：{model}',
  'studio.inspire.willMatchCustomSubtype': '已匹配同生态自定义底模：{model}',
  'studio.inspire.willMatchCrossArch': '当前算力无同架构底座，将跨架构近似匹配：{model}（原图 LoRA 可能不兼容）',
  'studio.inspire.needsProviderSwitch': '当前算力暂不支持，需切换至 {provider}',
  'studio.inspire.switchProviderNow': '切换算力',
  'studio.inspire.applyAll': '带入创作（做同款）',
  'studio.inspire.loraResourcesTitle': '同款 LoRA 风格',
  'studio.inspire.loraCrossArchWarning': '当前为跨架构近似匹配（{model}），原图 LoRA 可能因架构不同无法直接兼容。',
  'studio.inspire.loraUnsupportedOnModel': '当前匹配模型（{model}）暂不支持挂载外部 LoRA。',
  'studio.customModels.checkpointResourcesTitle': '同款底模',
  'studio.customModels.registerFromInspiration': '注册为自定义底模',
  'studio.customModels.alreadyRegistered': '已注册',
  'studio.customModels.registeredAndSwitched': '已注册并切换至 {model}',
  'studio.customModels.registeredHint': '已注册 {model}',
  'studio.customModels.modalTitle': '添加自定义底模',
  'studio.customModels.inspect': '解析',
  'studio.customModels.save': '保存',
  'studio.customModels.saveAndDownload': '保存并下载',
  'studio.inspire.applyLora': '应用同款 LoRA',
  'studio.inspire.applyingLora': '读取中…',
  'studio.inspire.loraAppliedBtn': '已应用',
  'studio.inspire.loraApplied': '已将同款 LoRA 带入风格栏。',
  'studio.inspire.loraAppliedWithModel': '已切换至 {model} 并应用同款 LoRA。',
  'studio.inspire.loraInspectFailed': 'LoRA 信息读取失败，请稍后重试。',
  'studio.inspire.loraIncompatible': '该 LoRA 适用于 {expected}，与当前模型底座（{current}）不兼容。',
  'studio.inspire.downloadLoraLocal': '下载到本机',
  'studio.style.openCivitaiSettings': '去设置填写 Civitai API Key',
  'studio.inspire.applyPromptOnly': '仅填入提示词',
  'studio.inspire.appliedPromptOnly': '已将提示词填入左栏',
  'studio.inspire.appliedWithModelRatio': '已带入灵感，切换至 {model} · {ratio}',
  'studio.inspire.appliedWithModel': '已带入灵感，并切换至 {model}',
  'studio.inspire.appliedWithModelProvider': '已带入灵感，切换至 {model}（需切换至 {provider}）',
  'studio.inspire.appliedWithCrossArchRatio': '已带入灵感 · 跨架构近似：{model} · {ratio}',
  'studio.inspire.appliedWithCrossArch': '已带入灵感 · 跨架构近似：{model}',
  'studio.inspire.loadingMore': '正在加载更多灵感…',
  'studio.inspire.loadMore': '加载更多',
  'studio.inspire.noMore': '已经到底了',
  'studio.inspire.loadFailed': '请检查网络连接后重试',
  'studio.inspire.emptyTitle': '这个范围内还没有灵感',
  'studio.inspire.emptyHint': '试试其他时间范围',
  'studio.inspire.emptyFilteredTitle': '没有找到匹配的灵感',
  'studio.inspire.emptyFilteredHint': '当前筛选条件下没有匹配作品，可以清空或调整筛选标签。',
  'studio.inspire.showAllTime': '查看全部时间',
  'studio.inspire.scanNextPage': '继续向后查找',
  'studio.inspire.periodFallbackDivider': '以下为全部时间补充结果',
  'studio.inspire.periodFallbackDividerHint': '已优先展示「{period}」内的匹配作品，以下补充来自全部时间',
  'studio.inspire.periodFallbackDividerOnly': '「{period}」内暂无匹配，已展示全部时间结果',
  'studio.inspire.loadFailedTitle': '灵感流暂时无法加载',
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
  inspirationCache.select('Most Reactions', 'Month', 'image')
  inspirationCache.select('Most Reactions', 'Month', 'video')
  inspirationCache.setRating('sfw')
  inspirationCache.setFilters({ include: [], exclude: [], includeMode: 'and' })
  api.fetchInspirations.mockReset()
  api.fetchInspirationTagSuggestions.mockReset()
  api.fetchInspirationBookmarks.mockReset()
  api.saveInspirationBookmark.mockReset()
  api.deleteInspirationBookmark.mockReset()
  loraApi.inspectLoraUrl.mockReset()
  loraApi.importLocalLoraFromUrl.mockReset()
  customModelApi.fetchCustomModels.mockReset()
  customModelApi.inspectCustomModel.mockReset()
  customModelApi.saveCustomModel.mockReset()
  customModelApi.deleteCustomModel.mockReset()
  customModelApi.downloadCustomModel.mockReset()
  customModelApi.cancelCustomModelDownload.mockReset()
  customModelApi.fetchCustomModels.mockResolvedValue({ ok: true, models: [] })
  api.fetchInspirationTagSuggestions.mockResolvedValue({ ok: true, status: 200, data: { tags: ['portrait', 'porcelain'] } })
  api.fetchInspirationBookmarks.mockResolvedValue({
    ok: true,
    status: 200,
    data: {
      items: [],
      counts: { total: 0, image: { sfw: 0, nsfw: 0, total: 0 }, video: { sfw: 0, nsfw: 0, total: 0 } },
    },
  })
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  })
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  })
})

afterEach(() => {
  useFormStore.getState().reset()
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

  it('applies inspiration prompt, negativePrompt, matched model, and aspect via real useStudioForm without crashing', async () => {
    const fluxPreset = {
      id: 'flux2-klein-4b',
      label: 'FLUX.2 Klein 4B',
      family: 'FLUX',
      tier: 'fast',
      size: 1024,
      sizeStep: 16,
      sizeRange: { min: 256, max: 2048, maxPixels: 2048 * 2048, step: 16 },
      steps: 4,
      cfg: 1,
      negativeHint: '',
      supportsNegative: false,
      providers: ['kaggle', 'colab', 'salad', 'vast'],
    }
    const sdxlPreset = {
      id: 'realvisxl-lightning',
      label: 'RealVisXL V5 Lightning',
      family: 'SDXL',
      tier: 'fast',
      size: 1024,
      sizeStep: 8,
      sizeRange: { min: 512, max: 1536, maxPixels: 1536 * 1536, step: 8 },
      steps: 4,
      cfg: 1.5,
      negativeHint: 'lowres, bad anatomy',
      supportsNegative: true,
      providers: ['kaggle', 'colab', 'salad', 'vast'],
    }
    const overlongNegative = `${'ugly, deformed, '.repeat(120)}end`
    const item = makeItem('neg-1', {
      baseModel: 'SDXL 1.0',
      modelName: 'RealVisXL realistic portrait',
      width: 768,
      height: 1024,
      negativePrompt: overlongNegative,
    })

    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [item], nextCursor: null, stale: false },
    })

    const stableAlive = <T,>(promise: Promise<T>) => promise
    const stableUi = { fail: vi.fn(), warn: vi.fn(), toast: vi.fn(), showToast: vi.fn() }
    const stablePreset = { presets: [fluxPreset, sdxlPreset], defaultPreset: fluxPreset.id }

    let latestForm: ReturnType<typeof useStudioForm> | null = null
    function Harness() {
      const studioForm = useStudioForm({
        t,
        isEn: false,
        alive: stableAlive,
        ui: stableUi,
        preset: stablePreset,
        provider: 'kaggle',
        initialPrompt: '',
        initialSession: null,
      })
      latestForm = studioForm
      return <InspirationWall t={t} onApplyItem={studioForm.applyInspirationItem} />
    }

    renderWithQuery(<Harness />)
    await screen.findByText(item.prompt)

    // Card quick-apply ("做同款") directly executes real applyInspirationItem.
    fireEvent.click(screen.getByRole('button', { name: '做同款' }))

    await waitFor(() => {
      const current = useFormStore.getState().form
      expect(current.presetId).toBe('realvisxl-lightning')
      expect(current.prompt).toBe(item.prompt)
      expect(current.negativeLayers.user).toBe(overlongNegative.slice(0, LIMITS.negativePrompt.maxChars))
      expect(current.negativeLayers.user).toHaveLength(LIMITS.negativePrompt.maxChars)
      expect(current.negative).toContain('lowres, bad anatomy')
      expect(current.width).toBeLessThan(current.height)
      expect(latestForm?.form.presetId).toBe('realvisxl-lightning')
    })

    // Also verify modal "带入创作（做同款）" and "仅填入提示词" paths run end-to-end without error.
    fireEvent.click(screen.getByRole('button', { name: `灵感画面预览: ${item.prompt}` }))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: '仅填入提示词' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(useFormStore.getState().form.prompt).toBe(item.prompt)
    expect(useFormStore.getState().form.negativeLayers.user).toHaveLength(LIMITS.negativePrompt.maxChars)

    fireEvent.click(screen.getByRole('button', { name: `灵感画面预览: ${item.prompt}` }))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: '带入创作（做同款）' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(useFormStore.getState().form.prompt).toBe(item.prompt)
    expect(useFormStore.getState().form.negativeLayers.user).toHaveLength(LIMITS.negativePrompt.maxChars)
  })

  it('syncs hiresFix when applying inspiration items across hires-fix and native presets', async () => {
    const fluxPreset = {
      id: 'flux2-klein-4b',
      label: 'FLUX.2 Klein 4B',
      family: 'FLUX',
      tier: 'fast',
      size: 1024,
      sizeStep: 16,
      sizeRange: { min: 256, max: 2048, maxPixels: 2048 * 2048, step: 16 },
      recommendedMaxPixels: 2048 * 1024,
      supportsHiresFix: false,
      steps: 4,
      cfg: 1,
      negativeHint: '',
      supportsNegative: false,
      providers: ['kaggle', 'colab', 'salad', 'vast'],
    }
    const sdxlLightning = {
      id: 'sdxl-lightning',
      label: 'SDXL Lightning',
      family: 'SDXL',
      tier: 'fast',
      size: 1024,
      sizeStep: 8,
      sizeRange: { min: 256, max: 1536, maxPixels: 2097152, step: 8 },
      recommendedMaxPixels: 1048576,
      hiresFixMaxPixels: 4194304,
      supportsHiresFix: true,
      steps: 4,
      cfg: 0,
      negativeHint: 'blurry, low quality',
      supportsNegative: true,
      providers: ['kaggle', 'colab', 'salad', 'vast'],
    }
    const sdxlItem = makeItem('sdxl-1', {
      prompt: 'misty ink mountain portrait',
      baseModel: 'SDXL 1.0',
      modelName: 'SDXL Lightning',
      width: 768,
      height: 1024,
    })
    const fluxItem = makeItem('flux-1', {
      prompt: 'neon rainy alley',
      baseModel: 'Flux.2',
      width: 1024,
      height: 1536,
    })
    api.fetchInspirations
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [sdxlItem], nextCursor: null, stale: false },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [fluxItem], nextCursor: null, stale: false },
      })

    const stableAlive = <T,>(promise: Promise<T>) => promise
    const stableUi = { fail: vi.fn(), warn: vi.fn(), toast: vi.fn(), showToast: vi.fn() }
    const stablePreset = { presets: [fluxPreset, sdxlLightning], defaultPreset: sdxlLightning.id }

    let latestForm: ReturnType<typeof useStudioForm> | null = null
    function Harness() {
      const studioForm = useStudioForm({
        t,
        isEn: false,
        alive: stableAlive,
        ui: stableUi,
        preset: stablePreset,
        provider: 'kaggle',
        initialPrompt: '',
        initialSession: null,
      })
      latestForm = studioForm
      return <InspirationWall t={t} onApplyItem={studioForm.applyInspirationItem} />
    }

    renderWithQuery(<Harness />)
    await screen.findByText(sdxlItem.prompt)

    // 先在 SDXL Lightning 上开启 1.5K 精修，再点击做同款（3:4）：保留 1.5K 精修与 hiresFix。
    latestForm?.applyResolutionTier('1.5k')
    await waitFor(() => {
      expect(useFormStore.getState().form.hiresFix?.enabled).toBe(true)
    })
    fireEvent.click(screen.getByRole('button', { name: '做同款' }))
    await waitFor(() => {
      const current = useFormStore.getState().form
      expect(current.presetId).toBe('sdxl-lightning')
      expect(current.width).toBe(1256)
      expect(current.height).toBe(1672)
      expect(current.hiresFix?.enabled).toBe(true)
    })

    // 再切到支持原生 1.5K 的 FLUX 做同款时，hiresFix 必须清零。
    fireEvent.click(screen.getByRole('button', { name: '刷新灵感流' }))
    await screen.findByText(fluxItem.prompt)
    fireEvent.click(screen.getByRole('button', { name: '做同款' }))
    await waitFor(() => {
      const current = useFormStore.getState().form
      expect(current.presetId).toBe('flux2-klein-4b')
      expect(current.hiresFix).toBeNull()
    })
  })

  it('supports bookmarking cards, switching to saved bookmarks view, and toggling via modal shortcut', async () => {
    const item1 = makeItem('101')
    const item2 = makeItem('102', { prompt: 'alpine mountain cabin in mist', tags: ['landscape', 'mist'] })
    const savedList = [
      { ...item2, hasLocalThumb: false, bookmarkedAt: 1700000000000 },
    ]
    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [item1, item2], nextCursor: null, stale: false },
    })
    api.fetchInspirationBookmarks.mockImplementation(async () => ({
      ok: true,
      status: 200,
      data: { items: [...savedList] },
    }))
    api.saveInspirationBookmark.mockImplementation(async (item) => {
      const entry = { ...item, hasLocalThumb: false, bookmarkedAt: Date.now() }
      savedList.unshift(entry)
      return { ok: true, status: 200, data: { item: entry, added: true } }
    })
    api.deleteInspirationBookmark.mockImplementation(async (id) => {
      const idx = savedList.findIndex((entry) => entry.id === id)
      if (idx >= 0) savedList.splice(idx, 1)
      return { ok: true, status: 200, data: { id, removed: true } }
    })

    const { container } = renderWithQuery(<InspirationWall t={t} onApplyItem={vi.fn()} />)
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(2))

    // 1. 点击未收藏卡片的书签按钮进行收藏。
    const addButtons = screen.getAllByRole('button', { name: '收藏灵感' })
    fireEvent.click(addButtons[0])
    await waitFor(() => expect(api.saveInspirationBookmark).toHaveBeenCalledTimes(1))
    expect(screen.getByText('已收藏到全局灵感库')).toBeInTheDocument()

    // 2. 切到「收藏」视图：顶栏应隐藏排序、时间、刷新按钮，仅展示已收藏的两条。
    const bookmarksTab = screen.getByRole('button', { name: '查看我收藏的灵感' })
    fireEvent.click(bookmarksTab)
    expect(screen.getByRole('heading', { name: '我的灵感收藏' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: '排序方式' })).toBeNull()
    expect(screen.queryByRole('button', { name: '刷新灵感流' })).toBeNull()
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(2))

    // 3. 在预览弹窗里按 B 快捷键取消收藏。
    fireEvent.click(screen.getByRole('button', { name: `灵感画面预览: ${item2.prompt}` }))
    await screen.findByRole('dialog')
    fireEvent.keyDown(window, { key: 'b' })
    await waitFor(() => expect(api.deleteInspirationBookmark).toHaveBeenCalledWith('102'))
  })

  it('applies compatible LoRA from inspiration resources with trigger lock and handles auth shortcut', async () => {
    const item = makeItem('201', {
      baseModel: 'Flux.1 D',
      resources: [{ type: 'lora', modelVersionId: '555666', name: 'Neon Ink', weight: 0.75 }],
    })
    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [item], nextCursor: null, stale: false },
    })
    const onApplyLora = vi.fn()
    const onOpenSettings = vi.fn()
    const activePreset = { id: 'flux2-klein-9b', family: 'FLUX', pipeline: { loader: 'flux2' } }

    // 1. 兼容 LoRA：读取信息、锁定触发词并带入 sha256/weight
    loraApi.inspectLoraUrl.mockResolvedValueOnce({
      ok: true,
      cards: [],
      inspected: {
        provider: 'civitai',
        url: 'https://civitai.com/api/download/models/555666',
        downloadUrl: 'https://civitai.com/api/download/models/555666',
        sha256: 'b'.repeat(64),
        bytes: 1024,
        trigger: 'cyber_ink',
        card: {
          name: 'Neon Ink',
          family: 'flux2',
          requiredTriggers: ['cyber_ink'],
          triggers: ['cyber_ink'],
        },
      },
    })

    renderWithQuery(
      <InspirationWall
        t={t}
        presets={[activePreset]}
        activePreset={activePreset}
        provider="local-gpu"
        onApplyItem={vi.fn()}
        onApplyLora={onApplyLora}
        onOpenSettings={onOpenSettings}
      />,
    )

    await screen.findByRole('button', { name: `灵感画面预览: ${item.prompt}` })
    fireEvent.click(screen.getByRole('button', { name: `灵感画面预览: ${item.prompt}` }))
    await screen.findByRole('dialog')

    expect(screen.getByText(/Neon Ink/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '应用同款 LoRA' }))

    await waitFor(() => expect(onApplyLora).toHaveBeenCalledTimes(1))
    expect(onApplyLora).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'url',
        downloadUrl: 'https://civitai.com/api/download/models/555666',
        sha256: 'b'.repeat(64),
        scale: 0.75,
        trigger: 'cyber_ink',
      }),
    )

    // 2. 未授权（401）时展示前往设置按钮
    loraApi.inspectLoraUrl.mockResolvedValueOnce({
      ok: false,
      status: 401,
      code: 'auth_required',
      message: '需要 Civitai API Key',
    })
    fireEvent.click(screen.getByRole('button', { name: '已应用' }))
    const jumpBtn = await screen.findByRole('button', { name: '去设置填写 Civitai API Key' })
    fireEvent.click(jumpBtn)
    expect(onOpenSettings).toHaveBeenCalledWith(null, 'compute', { field: 'civitaiApiKey' })
  })

  it('switches time period via compact dropdown and keeps active filter chips visible when popover collapses', async () => {
    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [makeItem('p1')], nextCursor: null, stale: false },
    })

    const { container } = renderWithQuery(<InspirationWall t={t} onApplyItem={vi.fn()} />)
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenCalledTimes(1))

    const periodBtn = screen.getByRole('button', { name: /时间范围:/ })
    fireEvent.click(periodBtn)
    const listbox = screen.getByRole('listbox', { name: '时间范围' })
    expect(listbox).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: '本周' }))
    expect(screen.queryByRole('listbox', { name: '时间范围' })).toBeNull()
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenLastCalledWith(
      expect.objectContaining({ period: 'Week' }),
    ))

    // Open filter popover, add a term, collapse with Escape -> active strip remains visible.
    fireEvent.click(screen.getByRole('button', { name: '标签与关键词筛选' }))
    expect(container.querySelector('.ofs-inspire-filter-popover')).not.toBeNull()
    const includeInput = screen.getByRole('combobox', { name: '包含' })
    fireEvent.change(includeInput, { target: { value: 'portrait' } })
    fireEvent.keyDown(includeInput, { key: 'Enter' })

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(container.querySelector('.ofs-inspire-filter-popover')).toBeNull()
    expect(container.querySelector('.ofs-inspire-active-strip')).not.toBeNull()
    expect(screen.getByRole('button', { name: '移除 portrait' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '清空筛选' }))
    expect(container.querySelector('.ofs-inspire-active-strip')).toBeNull()
  })

  it('renders dedicated 404 filtered title and recovery actions for empty states', async () => {
    api.fetchInspirations
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [], nextCursor: 'page-2', stale: false },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [makeItem('all-1')], nextCursor: null, stale: false },
      })

    const { container } = renderWithQuery(
      <InspirationWall
        t={t}
        fallbackKeys={['studio.inspire.1']}
        onUseText={vi.fn()}
        onApplyItem={vi.fn()}
      />,
    )

    // Unfiltered empty on default period (Week) offers "查看全部时间" and "继续向后查找".
    await screen.findByRole('heading', { name: '这个范围内还没有灵感' })
    expect(container.querySelector('.ofs-inspire-state-icon')).not.toBeNull()
    expect(container.querySelector('.ofs-inspire-local-wrap')).not.toBeNull()
    expect(screen.getByRole('button', { name: '继续向后查找' })).toBeInTheDocument()

    // Switch to AllTime via quick recovery action.
    fireEvent.click(screen.getByRole('button', { name: '查看全部时间' }))
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(1))

    // Filtered empty shows dedicated 404 heading and primary Clear action.
    api.fetchInspirations
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [], nextCursor: null, stale: false },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { items: [makeItem('all-1')], nextCursor: null, stale: false },
      })
    fireEvent.click(screen.getByRole('button', { name: '标签与关键词筛选' }))
    const includeInput = screen.getByRole('combobox', { name: '包含' })
    fireEvent.change(includeInput, { target: { value: 'missing-tag' } })
    fireEvent.keyDown(includeInput, { key: 'Enter' })

    await screen.findByRole('heading', { name: '没有找到匹配的灵感' })
    const emptyClearButtons = screen.getAllByRole('button', { name: '清空筛选' })
    expect(emptyClearButtons.at(-1)).toHaveClass('is-primary')
    fireEvent.click(emptyClearButtons.at(-1)!)
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(1))

    // Error state with empty feed shows error icon badge and retry action.
    api.fetchInspirations.mockResolvedValueOnce({
      ok: false,
      status: 503,
      message: 'Network down',
    })
    fireEvent.change(includeInput, { target: { value: 'err-tag' } })
    fireEvent.keyDown(includeInput, { key: 'Enter' })
    await screen.findByRole('heading', { name: '灵感流暂时无法加载' })
    expect(container.querySelector('.ofs-inspire-state-icon.is-error')).not.toBeNull()
    expect(screen.getByRole('button', { name: '重试' })).toHaveClass('is-primary')
  })

  it('keeps NSFW rating when filtering in video mode and isolates filters/cache across image-to-video switch', async () => {
    api.fetchInspirations.mockImplementation(async (params: Record<string, unknown>) => {
      if (params.type === 'video') {
        return {
          ok: true,
          status: 200,
          data: {
            items: [
              makeItem('vid-1', {
                mediaType: 'video',
                rating: params.rating === 'nsfw' ? 'nsfw' : 'sfw',
                posterUrl: 'https://example.com/vid-1-poster.jpg',
                videoUrl: 'https://example.com/vid-1.mp4',
                prompt: params.include ? `video ${params.include}` : 'video motion',
              }),
            ],
            nextCursor: null,
            stale: false,
          },
        }
      }
      return {
        ok: true,
        status: 200,
        data: {
          items: [makeItem('img-1', { rating: params.rating === 'nsfw' ? 'nsfw' : 'sfw' })],
          nextCursor: null,
          stale: false,
        },
      }
    })

    const { rerender, unmount } = renderWithQuery(
      <InspirationWall t={t} mediaType="image" onApplyItem={vi.fn()} />,
    )
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'image', rating: 'sfw' }),
    ))

    // Switch to NSFW and apply an image-only filter.
    fireEvent.click(screen.getByRole('button', { name: 'NSFW' }))
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'image', rating: 'nsfw' }),
    ))
    fireEvent.click(screen.getByRole('button', { name: '标签与关键词筛选' }))
    const imageInclude = screen.getByRole('combobox', { name: '包含' })
    fireEvent.change(imageInclude, { target: { value: '1girl' } })
    fireEvent.keyDown(imageInclude, { key: 'Enter' })
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'image', rating: 'nsfw', include: '1girl' }),
    ))

    // Switch from image generation to video generation: image filter must not leak into video, NSFW stays active.
    rerender(<InspirationWall t={t} mediaType="video" onApplyItem={vi.fn()} />)
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'video', rating: 'nsfw', include: undefined }),
    ))
    expect(screen.getByRole('button', { name: 'NSFW' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('button', { name: '移除 1girl' })).toBeNull()

    // Apply a filter in video NSFW mode: NSFW classification must stay active.
    const videoInclude = screen.getByRole('combobox', { name: '包含' })
    fireEvent.change(videoInclude, { target: { value: 'dance' } })
    fireEvent.keyDown(videoInclude, { key: 'Enter' })
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'video', rating: 'nsfw', include: 'dance' }),
    ))
    expect(screen.getByRole('button', { name: 'NSFW' })).toHaveAttribute('aria-pressed', 'true')

    // Remounting (e.g. after locking/clearing a cover frame) restores NSFW rating and video filter.
    unmount()
    renderWithQuery(<InspirationWall t={t} mediaType="video" onApplyItem={vi.fn()} />)
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'video', rating: 'nsfw', include: 'dance' }),
    ))
    expect(screen.getByRole('button', { name: 'NSFW' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps newly registered custom checkpoint active when applying inspiration item and warns on cross-architecture fallback', async () => {
    const animaPreset = {
      id: 'anima-turbo-v1.1',
      label: 'Anima Turbo v1.1',
      short: 'Anima Turbo',
      family: 'Anima',
      loraLoader: 'anima',
      tier: 'fast',
      size: 1024,
      sizeStep: 16,
      sizeRange: { min: 256, max: 1536, maxPixels: 2097152, step: 16 },
      steps: 10,
      cfg: 1,
      negativeHint: '',
      supportsNegative: true,
      providers: ['kaggle', 'colab'],
    }
    const ponyItem = makeItem('pony-1', {
      prompt: '1girl, anime illustration, sunset rooftop',
      negativePrompt: 'lowres, bad anatomy',
      baseModel: 'Pony',
      modelName: 'Pony Diffusion V6 XL',
      rating: 'sfw',
      resources: [
        { type: 'checkpoint', modelVersionId: '290640', modelName: 'Pony Diffusion V6 XL' },
        { type: 'lora', modelVersionId: '777888', modelName: 'Pony Lineart Style', weight: 0.8 },
      ],
    })
    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [ponyItem], nextCursor: null, stale: false },
    })

    const savedCard = {
      id: 'civitai-290640-pony',
      name: 'Pony Diffusion V6 XL',
      archetype: 'sdxl',
      subtype: 'Pony',
      sourceType: 'civitai',
      storageMode: 'managed',
      format: 'safetensors',
      fileName: 'pony_v6.safetensors',
      sourceUrl: 'https://civitai.com/api/download/models/290640',
      downloadUrl: 'https://civitai.com/api/download/models/290640',
      baseModel: 'Pony',
      triggers: [],
    }
    customModelApi.inspectCustomModel.mockResolvedValue({ ok: true, inspected: savedCard })
    customModelApi.saveCustomModel.mockResolvedValue({ ok: true, model: savedCard, models: [savedCard] })

    const stableAlive = <T,>(promise: Promise<T>) => promise
    const stableUi = { fail: vi.fn(), warn: vi.fn(), toast: vi.fn(), showToast: vi.fn() }
    const stablePreset = { presets: [animaPreset], defaultPreset: animaPreset.id }

    function Harness() {
      const studioForm = useStudioForm({
        t,
        isEn: false,
        alive: stableAlive,
        ui: stableUi,
        preset: stablePreset,
        provider: 'kaggle',
        configuredProviders: ['kaggle', 'vast'],
        initialPrompt: '',
        initialSession: null,
      })
      return (
        <InspirationWall
          t={t}
          presets={stablePreset.presets}
          activePreset={studioForm.activePreset}
          provider="kaggle"
          configuredProviders={['kaggle', 'vast']}
          onApplyItem={studioForm.applyInspirationItem}
          onApplyLora={(nextLora) => studioForm.patchForm({ styleLora: nextLora })}
          onSelectPreset={studioForm.selectPreset}
        />
      )
    }

    renderWithQuery(<Harness />)
    await screen.findByText(ponyItem.prompt)

    fireEvent.click(screen.getByRole('button', { name: `灵感画面预览: ${ponyItem.prompt}` }))
    await screen.findByRole('dialog')

    // 未注册同款 Pony 模型且在 kaggle（无 SDXL 二次元内置）时，应诚实标为跨架构兜底并提示原图 LoRA 可能不兼容，
    // 且目标模型 Anima Turbo 不支持挂载外部 LoRA 时禁用按钮
    expect(screen.getByText(/当前算力无同架构底座，将跨架构近似匹配：Anima Turbo/)).toBeInTheDocument()
    expect(screen.getByText(/当前为跨架构近似匹配（Anima Turbo），原图 LoRA 可能因架构不同无法直接兼容/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '应用同款 LoRA' })).toBeDisabled()

    // 在弹窗内点击「注册为自定义底模」，应自动触发解析并直接出现保存按钮
    fireEvent.click(screen.getByRole('button', { name: '注册为自定义底模' }))
    await screen.findByRole('button', { name: '保存' })
    expect(customModelApi.inspectCustomModel).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(useFormStore.getState().form.presetId).toBe('custom:civitai-290640-pony')
    })

    // 弹窗应立即更新为命中同款自定义底模，不再提示跨架构 LoRA 警告且按钮可用
    expect(await screen.findByText(/已匹配同款自定义底模：Pony Diffusion V6 XL/)).toBeInTheDocument()
    expect(screen.queryByText(/当前为跨架构近似匹配/)).toBeNull()
    expect(screen.getByRole('button', { name: '应用同款 LoRA' })).toBeEnabled()

    // 再点击「带入创作（做同款）」，不能被回切覆盖回 Anima Turbo，并提示需切换算力
    fireEvent.click(screen.getByRole('button', { name: '带入创作（做同款）' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(useFormStore.getState().form.presetId).toBe('custom:civitai-290640-pony')
    expect(useFormStore.getState().form.prompt).toBe(ponyItem.prompt)
    expect(screen.getByText(/已带入灵感，切换至 Pony Diffusion V6 XL（需切换至 vast）/)).toBeInTheDocument()
  })

  it('auto-switches to matched base preset when applying compatible LoRA from preview modal', async () => {
    const fluxPreset = {
      id: 'flux2-klein-4b',
      label: 'FLUX.2 Klein 4B',
      short: 'Klein 4B',
      family: 'FLUX',
      pipeline: { loader: 'flux2' },
      tier: 'fast',
      size: 1024,
      sizeStep: 16,
      sizeRange: { min: 256, max: 2048, maxPixels: 4194304, step: 16 },
      steps: 4,
      cfg: 1,
      negativeHint: '',
      supportsNegative: false,
      providers: ['vast', 'local-gpu'],
    }
    const waiPreset = {
      id: 'wai-nsfw-illustrious',
      label: 'WAI-NSFW-Illustrious v14',
      short: 'WAI-Illustrious',
      family: 'SDXL',
      loraLoader: 'sdxl',
      tier: 'usable',
      size: 1024,
      sizeStep: 8,
      sizeRange: { min: 256, max: 1536, maxPixels: 2097152, step: 8 },
      steps: 26,
      cfg: 6,
      negativeHint: 'bad quality',
      supportsNegative: true,
      providers: ['vast', 'local-gpu'],
    }
    const sdxlItem = makeItem('sdxl-lora-sync', {
      baseModel: 'Illustrious',
      modelName: 'WAI Illustrious',
      resources: [{ type: 'lora', modelVersionId: '901234', modelName: 'Anime Watercolor', weight: 0.7 }],
    })
    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [sdxlItem], nextCursor: null, stale: false },
    })
    loraApi.inspectLoraUrl.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        inspected: {
          provider: 'civitai',
          family: 'sdxl',
          card: {
            name: 'Anime Watercolor',
            family: 'sdxl',
            requiredTriggers: ['watercolor_anime'],
            triggers: ['watercolor_anime'],
          },
        },
      },
    })

    const stableAlive = <T,>(promise: Promise<T>) => promise
    const stableUi = { fail: vi.fn(), warn: vi.fn(), toast: vi.fn(), showToast: vi.fn() }
    const stablePreset = { presets: [fluxPreset, waiPreset], defaultPreset: fluxPreset.id }

    function Harness() {
      const studioForm = useStudioForm({
        t,
        isEn: false,
        alive: stableAlive,
        ui: stableUi,
        preset: stablePreset,
        provider: 'local-gpu',
        initialPrompt: '',
        initialSession: null,
      })
      return (
        <InspirationWall
          t={t}
          presets={stablePreset.presets}
          activePreset={studioForm.activePreset}
          provider="local-gpu"
          onApplyItem={studioForm.applyInspirationItem}
          onApplyLora={(nextLora) => studioForm.patchForm({ styleLora: nextLora })}
          onSelectPreset={studioForm.selectPreset}
        />
      )
    }

    renderWithQuery(<Harness />)
    await screen.findByText(sdxlItem.prompt)
    fireEvent.click(screen.getByRole('button', { name: `灵感画面预览: ${sdxlItem.prompt}` }))
    await screen.findByRole('dialog')

    fireEvent.click(screen.getByRole('button', { name: '应用同款 LoRA' }))
    await waitFor(() => {
      expect(useFormStore.getState().form.presetId).toBe('wai-nsfw-illustrious')
      expect(useFormStore.getState().form.styleLora?.family).toBe('sdxl')
    })
    expect(screen.getByText('已切换至 WAI-Illustrious 并应用同款 LoRA。')).toBeInTheDocument()
  })

  it('toggles AND/OR match mode, persists it, resolves include/exclude conflicts, and filters bookmarks', async () => {
    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [makeItem('m1')], nextCursor: null, stale: false },
    })
    api.fetchInspirationBookmarks.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        items: [
          makeItem('bm-both', { tags: ['gay', 'realistic'], prompt: 'gay realistic photo', bookmarkedAt: 2 }),
          makeItem('bm-one', { tags: ['realistic'], prompt: 'realistic landscape', bookmarkedAt: 1 }),
        ],
      },
    })

    const { container, unmount } = renderWithQuery(<InspirationWall t={t} onApplyItem={vi.fn()} />)
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: '标签与关键词筛选' }))
    const matchAllBtn = screen.getByRole('button', { name: '全部命中' })
    const matchAnyBtn = screen.getByRole('button', { name: '任一命中' })
    expect(matchAllBtn).toHaveAttribute('aria-pressed', 'true')
    expect(matchAnyBtn).toHaveAttribute('aria-pressed', 'false')

    // Add gay and realistic under default AND mode.
    const includeInput = screen.getByRole('combobox', { name: '包含' })
    fireEvent.change(includeInput, { target: { value: 'gay' } })
    fireEvent.keyDown(includeInput, { key: 'Enter' })
    fireEvent.change(includeInput, { target: { value: 'realistic' } })
    fireEvent.keyDown(includeInput, { key: 'Enter' })
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenLastCalledWith(
      expect.objectContaining({ include: 'gay,realistic', includeMode: 'and' }),
    ))

    // Adding 'gay' to exclude removes it from include (no silent conflict).
    const excludeInput = screen.getByRole('combobox', { name: '屏蔽' })
    fireEvent.change(excludeInput, { target: { value: 'gay' } })
    fireEvent.keyDown(excludeInput, { key: 'Enter' })
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenLastCalledWith(
      expect.objectContaining({ include: 'realistic', exclude: 'gay' }),
    ))

    // Re-add 'gay' to include -> removes from exclude automatically.
    fireEvent.change(includeInput, { target: { value: 'gay' } })
    fireEvent.keyDown(includeInput, { key: 'Enter' })
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenLastCalledWith(
      expect.objectContaining({ include: 'realistic,gay', exclude: undefined, includeMode: 'and' }),
    ))

    // Check bookmarks view: AND shows only 1, switching to OR shows both.
    fireEvent.click(screen.getByRole('button', { name: '查看我收藏的灵感' }))
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(1))

    fireEvent.click(screen.getByRole('button', { name: '任一命中' }))
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(2))

    // Collapse popover -> active strip shows one-click toggle pill for 2+ include terms.
    fireEvent.keyDown(document, { key: 'Escape' })
    const quickToggle = screen.getByRole('button', { name: '匹配规则: 任一命中' })
    fireEvent.click(quickToggle)
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '匹配规则: 全部命中' }))
    await waitFor(() => expect(container.querySelectorAll('.ofs-inspire-card')).toHaveLength(2))

    // Remount preserves OR mode.
    unmount()
    renderWithQuery(<InspirationWall t={t} onApplyItem={vi.fn()} />)
    await waitFor(() => expect(api.fetchInspirations).toHaveBeenLastCalledWith(
      expect.objectContaining({ include: 'realistic,gay', includeMode: 'or' }),
    ))
  })

  it('renders period priority divider and keeps modal navigation contiguous across period and AllTime items', async () => {
    const p1 = makeItem('p1', { periodScope: 'period', prompt: 'week item one' })
    const a1 = makeItem('a1', { periodScope: 'alltime', prompt: 'alltime item one' })
    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [p1, a1], nextCursor: null, stale: false, periodFallbackUsed: true },
    })

    const { container, unmount } = renderWithQuery(<InspirationWall t={t} onApplyItem={vi.fn()} />)
    await screen.findByText('以下为全部时间补充结果')
    expect(container.querySelectorAll('.ofs-inspire-masonry')).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: '灵感画面预览: week item one' }))
    const dialog = await screen.findByRole('dialog')
    await screen.findByText('1 / 2')
    fireEvent.click(screen.getByRole('button', { name: '下一张' }))
    await screen.findByText('2 / 2')
    expect(dialog.querySelector('.ofs-inspire-prompt-box')).toHaveTextContent('alltime item one')

    // When selected period has zero matches (all items are alltime), show the top-only banner.
    unmount()
    api.fetchInspirations.mockResolvedValue({
      ok: true,
      status: 200,
      data: { items: [a1], nextCursor: null, stale: false, periodFallbackUsed: true },
    })
    renderWithQuery(<InspirationWall t={t} onApplyItem={vi.fn()} />)
    await screen.findByText('「本月」内暂无匹配，已展示全部时间结果')
  })
})
