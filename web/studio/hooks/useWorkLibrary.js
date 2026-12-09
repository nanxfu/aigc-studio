/**
 * 作品库域：生成历史 / 画廊分页 / 选中图 / 收藏 / 删除 / 导出。
 *
 * 负责两处加载 effect、首图提示与任务完成后的历史刷新。
 * 依赖入参：{ t, alive, ui, state, initialWorkspaceMode, onImagesRemoved }；
 * ui 提供 toast/错误通道与视图切换；`onImagesRemoved` 由组合层注入，用于按被删路径
 * 级联清理舞台图片工具的 `workDrafts` 与左栏表单的来源引用（阶段十五 Phase C0）。
 *
 * 分页约定（见 docs/SPEC.md 2.2 的 history 接口）：
 *  - 首屏先取 24 条，空闲时补满首个分页（HISTORY_PAGE_SIZE），之后每次一页；
 *  - 「加载更多」按下一页 offset 追加并去重，失败保留已有列表；
 *  - 任务完成后的刷新总是重新从第 0 页开始，而不是只换第一页；
 *    轮询本身不会触发展开刷新，已加载的分页不会被反复重置。
 *
 * 工作区热切换（独立客户端 Phase 1）：`/api/state.workspace.current` 变化说明数据根变了，
 * 旧工作区的历史 / 收藏 / 选中图 / 版本树 / 新建草稿态全部作废；查询缓存整体移除后，
 * 挂载中的 TanStack Query 自动按新工作区重新取数，在途请求由 Query 的取消机制丢弃。
 * 作品库之外、同样按旧工作区作品路径索引的状态由组合层通过 `onWorkspaceChanged` 级联清理。
 */

import React from 'react'

import { useQueryClient } from '@tanstack/react-query'

import { exportWorkshopZip } from '../../query/useWorkshopJobs.ts'
import {
  mergeHistoryPages,
  pendingJobsOf,
  stateJobs,
} from '../../logic/jobs.js'
import { buildLineage } from '../../logic/lineage.js'
import { formatText } from '../../logic/format.js'
import { studioQueryKeys } from '../../query/keys.ts'
import {
  loadHistoryTree,
  useDeleteImagesMutation,
  useFavoriteImageMutation,
  useHistoryInfiniteQuery,
  useLibraryCollectionsMutation,
  useLibraryQuery,
} from '../../query/useWorkLibraryQueries.ts'

function flattenHistory(items) {
  const images = []
  for (const item of items) {
    const list = Array.isArray(item.images) ? item.images.filter(Boolean) : []
    for (const image of list) images.push({ image, item })
  }
  return images
}

export function useWorkLibrary({ t, alive, ui, state, initialWorkspaceMode, initialSelectedPath, initialNewDraftExplicit, initialNewDraftJobId, onImagesRemoved, onWorkspaceChanged }) {
  const [selectedPath, setSelectedPath] = React.useState(() => (
    typeof initialSelectedPath === 'string' ? initialSelectedPath : ''
  ))
  // 事件回调里要读最新选中路径（删除后判断「删的是不是当前预览」），不依赖渲染闭包。
  const selectedPathRef = React.useRef(selectedPath)
  selectedPathRef.current = selectedPath
  const queryClient = useQueryClient()

  // 首屏先渲染 24 条，空闲时再补满首个分页（与迁移前的渐进加载等价）。
  const progressiveHydratedRef = React.useRef(false)
  const historyQuery = useHistoryInfiniteQuery()
  const libraryQuery = useLibraryQuery()
  const favoriteMutation = useFavoriteImageMutation()
  const collectionsMutation = useLibraryCollectionsMutation()
  const deleteMutation = useDeleteImagesMutation()

  // 已加载分页按顺序合并去重；TanStack Query 负责缓存与竞态，不再手写请求代号。
  const historyItems = React.useMemo(() => {
    const pages = historyQuery.data?.pages || []
    let merged = []
    for (const page of pages) merged = mergeHistoryPages(merged, page.items)
    return merged
  }, [historyQuery.data])
  const historyLoading = historyQuery.isPending
  const historyHasMoreState = historyQuery.hasNextPage === true
  const historyLoadingMore = historyQuery.isFetchingNextPage
  const favorites = libraryQuery.data?.favorites || []
  // 作品集合（项目 / 素材组）：路径是成员，集合本身由 Host 持久化到 library.json。
  const collections = libraryQuery.data?.collections || []
  const collectionsBusy = collectionsMutation.isPending

  // 阶段十三：显式新建绘图态与版本树按需拉取（打开工作台默认从新建画布起步）。
  const [workspaceMode, setWorkspaceMode] = React.useState(() => (initialWorkspaceMode === 'work' ? 'work' : 'new_draft'))
  const [newDraftExplicit, setNewDraftExplicit] = React.useState(() => Boolean(initialNewDraftExplicit))
  const [newDraftJobId, setNewDraftJobId] = React.useState(() => (
    initialWorkspaceMode !== 'work' && typeof initialNewDraftJobId === 'string' ? initialNewDraftJobId.trim() : ''
  ))
  const newDraftPending = Boolean(newDraftJobId)
  // 新建画布任务刚完成、等待组合层把表单绑定到新图的交接点。
  const [completedDraft, setCompletedDraft] = React.useState(null)
  const completedDraftRef = React.useRef(null)
  completedDraftRef.current = completedDraft
  const [treeUnavailable, setTreeUnavailable] = React.useState(false)
  const [treeLoadingRoot, setTreeLoadingRoot] = React.useState('')
  // 已提交、等待出图的 new_draft 任务 id：完成后切回 work 并选中新图。
  const restoringNewDraftRef = React.useRef(Boolean(newDraftJobId))
  const completionRefreshRef = React.useRef('')
  const treeUnavailableRef = React.useRef(false)
  const treeLoadedRef = React.useRef(new Map())

  // 最新回调函数与收藏视图放进 ref：异步回调与 effect 不依赖渲染闭包。
  const tRef = React.useRef(t)
  const uiRef = React.useRef(ui)
  tRef.current = t
  uiRef.current = ui
  // 工作区切换时的级联清理回调放进 ref：effect 不依赖组合层每次渲染新建的函数身份。
  const onWorkspaceChangedRef = React.useRef(onWorkspaceChanged)
  onWorkspaceChangedRef.current = onWorkspaceChanged
  /**
   * 从第 0 页重新加载（首屏 / 任务完成 / 删除后的刷新都走这里）。
   * `progressive` 的首屏 24 条由 useInfiniteQuery 的 initialPageParam 承担，
   * 第二个 pageParam 自动补满首个分页。
   *
   * @returns {Promise<Array<object>|null>} 本次加载到的历史条目；失败时返回当前缓存
   */
  const loadHistory = React.useCallback(async () => {
    try {
      await queryClient.resetQueries({ queryKey: studioQueryKeys.history() })
    } catch (error) {
      uiRef.current.fail(error?.code || 'history_failed', error?.message)
      return null
    }
    const pages = queryClient.getQueryData(studioQueryKeys.history())?.pages || []
    let merged = []
    for (const page of pages) merged = mergeHistoryPages(merged, page.items)
    return merged
  }, [queryClient])

  /** 追加下一页；失败只提示不清空已有分页。 */
  const loadMoreHistory = React.useCallback(async () => {
    if (historyQuery.isFetchingNextPage || !historyQuery.hasNextPage) return
    try {
      await historyQuery.fetchNextPage()
    } catch (error) {
      uiRef.current.fail(error?.code || 'history_failed', error?.message)
    }
  }, [historyQuery])

  // 首屏先渲染 24 条，空闲时再补满首个分页（与迁移前的渐进加载等价）。
  React.useEffect(() => {
    if (progressiveHydratedRef.current || !historyQuery.hasNextPage) return
    progressiveHydratedRef.current = true
    const hydrate = () => {
      if (historyQuery.hasNextPage) void historyQuery.fetchNextPage()
    }
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(hydrate, { timeout: 220 })
    } else {
      setTimeout(hydrate, 60)
    }
  }, [historyQuery.hasNextPage, historyQuery.fetchNextPage])

  const loadLibrary = React.useCallback(async () => {
    try {
      await queryClient.invalidateQueries({ queryKey: studioQueryKeys.library() })
    } catch (error) {
      uiRef.current.fail(error?.code || 'library_failed', error?.message)
    }
  }, [queryClient])

  // 查询错误进入现有错误 / 指引通道，按 code+message 去重，避免每轮重试重复弹窗。
  const queryErrorKeyRef = React.useRef('')
  React.useEffect(() => {
    const error = historyQuery.error || libraryQuery.error
    if (!error) {
      queryErrorKeyRef.current = ''
      return
    }
    const key = `${error.code}|${error.message || ''}`
    if (queryErrorKeyRef.current === key) return
    queryErrorKeyRef.current = key
    uiRef.current.fail(error.code, error.message)
  }, [historyQuery.error, libraryQuery.error])

  // 首张出图提示 / 任务完成刷新历史的基线先声明：工作区切换时两者都要按新工作区重建。
  const hasState = Boolean(state)
  const lastJob = state && state.lastJob ? state.lastJob : null
  const lastJobKey = lastJob ? `${lastJob.id}:${lastJob.status}` : ''
  const sessionState = (state && state.session && state.session.state) || 'absent'
  const lastJobId = state && state.lastJob ? `${state.lastJob.id}:${state.lastJob.finishedAt ?? ''}` : ''
  const baselineRef = React.useRef(false)
  const seenJobRef = React.useRef('')
  const announcedRef = React.useRef(false)
  const historyBaselineRef = React.useRef(false)
  const lastSeenRef = React.useRef('')

  // ── 工作区热切换（独立客户端 Phase 1）────────────────────────────────────
  // `/api/state.workspace.current` 变化说明数据根变了：作品库的状态全部按旧工作区解释，
  // 必须先整体作废、再按新工作区重新加载，否则旧图片会继续留在舞台 / 作品条上（请求 404 裂图）。
  // 首次拿到 current 只记基线：挂载 effect 已经拉过当前工作区的数据，避免首屏重复请求；
  // 之后的变化才触发重置 + 重载。`workspaceSeenRef` 同时用于去重：服务端刷新 /state 与
  // 顶栏切换后的确认可能是多次快照，同一个 current 只处理一次。
  const workspaceCurrent = state && state.workspace && typeof state.workspace === 'object'
    && typeof state.workspace.current === 'string'
    ? state.workspace.current.trim()
    : ''
  const workspaceSeenRef = React.useRef('')
  const workspaceBaselineRef = React.useRef(false)

  /**
   * 工作区切换后的作品库重置：清空一切按旧工作区解释的状态。
   *
   * 历史 / 收藏 / 集合由 TanStack Query 缓存整体移除；这里只处理客户端焦点、
   * 删除撤销计时器、版本树降级标记与完成提示基线。
   *
   * @param {object|null} currentJob 新工作区 `/state.lastJob`（可能为 null）
   */
  function resetWorkspaceLibrary(currentJob) {
    progressiveHydratedRef.current = false
    // 取消上一个工作区尚未落盘的延迟删除计时器，避免切工作区后误删新工作区文件。
    for (const batch of pendingDeleteBatchesRef.current.values()) {
      clearTimeout(batch.timer)
    }
    pendingDeleteBatchesRef.current.clear()
    setPendingDeletedPaths(new Set())
    // 历史分页与收藏 / 集合：整域清空缓存，下一次渲染自动按新工作区重新取数。
    queryClient.removeQueries({ queryKey: studioQueryKeys.history() })
    queryClient.removeQueries({ queryKey: studioQueryKeys.library() })
    queryClient.removeQueries({ queryKey: studioQueryKeys.historyTrees() })
    // 焦点与新建草稿态：新工作区从新建画布起步，旧工作区的选中图 / 草稿卡不再显示。
    setNewDraftJobId('')
    restoringNewDraftRef.current = false
    setNewDraftExplicit(false)
    setWorkspaceMode('new_draft')
    setSelectedPath('')
    selectedPathRef.current = ''
    // 版本树按需拉取的缓存
    treeLoadedRef.current = new Map()
    treeUnavailableRef.current = false
    setTreeUnavailable(false)
    setTreeLoadingRoot('')
    // 提示 / 刷新基线
    const job = currentJob && typeof currentJob === 'object' ? currentJob : null
    baselineRef.current = true
    seenJobRef.current = job && job.id ? String(job.id) : ''
    announcedRef.current = false
    historyBaselineRef.current = true
    lastSeenRef.current = job ? `${job.id}:${job.finishedAt ?? ''}` : ''
  }

  const workspaceResetCtxRef = React.useRef({ resetWorkspaceLibrary, lastJob })
  workspaceResetCtxRef.current = { resetWorkspaceLibrary, lastJob }
  React.useEffect(() => {
    void queryClient
    if (!workspaceCurrent) return
    if (!workspaceBaselineRef.current) {
      workspaceBaselineRef.current = true
      workspaceSeenRef.current = workspaceCurrent
      return
    }
    if (workspaceSeenRef.current === workspaceCurrent) return
    const previous = workspaceSeenRef.current
    workspaceSeenRef.current = workspaceCurrent
    workspaceResetCtxRef.current.resetWorkspaceLibrary(workspaceResetCtxRef.current.lastJob)
    // 组合层级联清理本 hook 之外、同样按旧工作区路径索引的状态（草稿 / 参考图槽 / 对话结果图）。
    if (typeof onWorkspaceChangedRef.current === 'function') {
      onWorkspaceChangedRef.current({ previous, current: workspaceCurrent })
    }
    // 移除缓存后，仍在挂载的 useInfiniteQuery / useQuery 会自动重新取数。
    // lastJob 只用于「切换瞬间」重建基线，取本次渲染的最新值即可，不单独作为依赖。
  }, [workspaceCurrent, queryClient])

  // 首张出图提示：只对本次页面观察到的新完成批次、且云端仍就绪时报一次。
  // 首次拿到 /state 时把历史 lastJob 记为基线，避免重挂载后对旧结果再次提示；
  // 云端已关闭时不再宣称「云端就绪」。
  const firstImageJobRef = React.useRef(lastJob)
  firstImageJobRef.current = lastJob
  React.useEffect(() => {
    void lastJobKey
    if (!hasState) return
    const curLastJob = firstImageJobRef.current
    if (!baselineRef.current) {
      baselineRef.current = true
      seenJobRef.current = curLastJob ? curLastJob.id : ''
      return
    }
    if (!curLastJob || curLastJob.id === seenJobRef.current) return
    seenJobRef.current = curLastJob.id
    if (announcedRef.current || curLastJob.status !== 'done' || sessionState !== 'ready') return
    const images = Array.isArray(curLastJob.output?.images) ? curLastJob.output.images : []
    if (images.length === 0) return
    announcedRef.current = true
    uiRef.current.showToast(tRef.current('studio.toast.firstImage'))
  }, [hasState, lastJobKey, sessionState])

  // 任务完成后刷新历史：重新从第 0 页加载（新图可能连带改变后续分页边界），
  // 首次拿到 /state 时只记下基线（挂载 effect 已拉过第 0 页），避免首屏重复请求 /history。
  React.useEffect(() => {
    if (!hasState) return
    if (!historyBaselineRef.current) {
      historyBaselineRef.current = true
      lastSeenRef.current = lastJobId
      return
    }
    if (!lastJobId || lastSeenRef.current === lastJobId) return
    lastSeenRef.current = lastJobId
    loadHistory()
  }, [hasState, lastJobId, loadHistory])

  // 阶段十三：显式新建绘图提交后保持 new_draft，直到该任务完成再切回 work 并选中新图。
  // 恢复时按确切任务 id 对齐宿主；多通道并行时 lastJob 可能是另一项任务。
  React.useEffect(() => {
    const jobId = newDraftJobId
    if (!jobId || !state) return
    const curLastJob = state.lastJob || null
    const job = stateJobs(state).find((item) => item.id === jobId)
      || (curLastJob?.id === jobId ? curLastJob : null)
    if (!job) {
      // 只清理恢复后已被宿主淘汰的任务；刚提交的任务可能尚未进入下一轮 /state。
      if (restoringNewDraftRef.current) {
        restoringNewDraftRef.current = false
        setNewDraftJobId('')
      }
      return
    }
    restoringNewDraftRef.current = false
    if (job.status === 'failed' || job.status === 'cancelled') {
      setNewDraftJobId('')
      return
    }
    if (job.status !== 'done') return
    const first = Array.isArray(job.output?.images) ? job.output.images[0] : null
    // /state can announce completion before /history arrives. Keep the waiting frame until
    // its own image is available, rather than briefly selecting an unrelated older work.
    if (first?.path && !historyItems.some((item) => item.images?.some((image) => image?.path === first.path))) {
      // lastJob 的历史刷新由上面的 effect 负责；仅补上其它通道先结束的情况。
      if (curLastJob?.id !== jobId && completionRefreshRef.current !== jobId) {
        completionRefreshRef.current = jobId
        loadHistory()
      }
      return
    }
    setNewDraftJobId('')
    setWorkspaceMode('work')
    setSelectedPath(first && first.path ? first.path : '')
    // 交给组合层做「舞台已选中 → 左栏绑定」的最后一厘米；用户若已写了新内容，
    // 组合层会保留输入并给出提示，不会覆盖。
    if (first?.path && completedDraftRef.current?.jobId !== jobId) {
      setCompletedDraft({ jobId, path: first.path })
    }
  }, [state, newDraftJobId, historyItems, loadHistory])

  const [pendingDeletedPaths, setPendingDeletedPaths] = React.useState(() => new Set())
  const pendingDeleteBatchesRef = React.useRef(new Map())
  const nextDeleteBatchIdRef = React.useRef(0)

  const visibleHistoryItems = React.useMemo(() => {
    if (pendingDeletedPaths.size === 0) return historyItems
    return historyItems
      .map((item) => {
        const imgs = Array.isArray(item.images) ? item.images : []
        const kept = imgs.filter((img) => !img?.path || !pendingDeletedPaths.has(img.path))
        return kept.length === imgs.length ? item : { ...item, images: kept }
      })
      .filter((item) => Array.isArray(item.images) && item.images.length > 0)
  }, [historyItems, pendingDeletedPaths])

  const gallery = flattenHistory(visibleHistoryItems)
  // 最近生成按批次分组：一次生成（1~4 张）就是一组。
  const batches = visibleHistoryItems
    .map((item) => ({
      key: item.jobId || item.dir || String(item.prompt),
      prompt: item.prompt || '',
      presetId: item.presetId || '',
      entries: (Array.isArray(item.images) ? item.images.filter(Boolean) : []).map((image) => ({ image, item })),
    }))
    .filter((batch) => batch.entries.length > 0)
  const newest = gallery[0] || null
  // new_draft 时没有选中作品：舞台显示显式新建背景，而不是上一张旧图。
  const selected = workspaceMode === 'new_draft'
    ? null
    : ((selectedPath && gallery.find((entry) => entry.image.path === selectedPath)) || newest)

  // 阶段十三版本树：已加载历史 + 在途活动任务 → 按根折叠的作品卡索引。
  // pendingJobs 每次渲染都是新数组，用 id+status 指纹做依赖（任务参数不会中途变化）。
  const pendingJobs = pendingJobsOf(state)
  const pendingSignature = pendingJobs.map((job) => `${job.id}:${job.status}`).join(',')
  const pendingJobsRef = React.useRef(pendingJobs)
  pendingJobsRef.current = pendingJobs
  const lineage = React.useMemo(
    () => {
      void pendingSignature
      return buildLineage({ items: visibleHistoryItems, pendingJobs: pendingJobsRef.current })
    },
    [visibleHistoryItems, pendingSignature],
  )

  /** 把焦点切回新建绘图画布（退出在途任务聚焦，保留表单内容）。 */
  function focusDraft() {
    setNewDraftJobId('')
    restoringNewDraftRef.current = false
    setNewDraftExplicit(true)
    setWorkspaceMode('new_draft')
    setSelectedPath('')
    clearCompletedDraft()
  }

  /** 组合层已处理完「完成后绑定」交接（或用户已导航离开），清掉一次性标记。 */
  function clearCompletedDraft() {
    if (!completedDraftRef.current) return false
    completedDraftRef.current = null
    setCompletedDraft(null)
    return true
  }

  /** 进入显式新建绘图态：清空选中，Stage 切「模糊背景 + 取景框」，作品条出现草稿卡。 */
  function newDraft() {
    setNewDraftJobId('')
    restoringNewDraftRef.current = false
    setNewDraftExplicit(true)
    setWorkspaceMode('new_draft')
    setSelectedPath('')
    clearCompletedDraft()
  }

  /** 新建绘图提交成功：记下任务 id，等它完成后自动切回 work 并选中新图。 */
  function markNewDraftSubmitted(jobId) {
    setNewDraftJobId(typeof jobId === 'string' ? jobId : '')
    restoringNewDraftRef.current = false
    setNewDraftExplicit(true)
    setWorkspaceMode('new_draft')
    setSelectedPath('')
  }

  /** 切到某张作品：用户显式点选即退出新建态，并作废自动跳转（不抢用户焦点）。 */
  function selectImage(entry) {
    setNewDraftJobId('')
    restoringNewDraftRef.current = false
    setNewDraftExplicit(false)
    setWorkspaceMode('work')
    clearCompletedDraft()
    const path = entry && entry.image ? entry.image.path : ''
    setSelectedPath(path)
    // 本地导入刚落盘返回完整 item 时，在 /history 尚未完成新一轮拉取前先并入本地列表，
    // 避免舞台在等待 /history 期间暂时回退成上一张旧图或空白。
    if (path && entry && entry.item && Array.isArray(entry.item.images) && entry.item.images.length > 0) {
      // 本地已落盘的完整条目先并入查询缓存，等下一次 /history 刷新再以宿主为准。
      const current = queryClient.getQueryData(studioQueryKeys.history())
      if (current?.pages?.length) {
        const first = current.pages[0]
        const exists = first.items.some((item) =>
          Array.isArray(item.images) && item.images.some((img) => img && img.path === path),
        )
        if (!exists) {
          queryClient.setQueryData(studioQueryKeys.history(), {
            ...current,
            pages: [{ ...first, items: mergeHistoryPages([entry.item], first.items) }, ...current.pages.slice(1)],
          })
        }
      }
    }
  }

  function openMessage(path) {
    if (!path) return
    setNewDraftJobId('')
    restoringNewDraftRef.current = false
    setNewDraftExplicit(false)
    setWorkspaceMode('work')
    clearCompletedDraft()
    setSelectedPath(path)
  }

  /**
   * 版本面板按需拉树：`GET /history/tree?root=` 补齐跨分页的子版本，条目并入已加载分页。
   * 旧宿主没有该路由（404）时只降级一次：标记 `treeUnavailable`，面板提示后用已加载分页继续。
   */
  async function loadTree(root) {
    const path = typeof root === 'string' ? root.trim() : ''
    if (!path || treeLoadedRef.current.has(path) || treeUnavailableRef.current) return null
    setTreeLoadingRoot(path)
    try {
      const result = await loadHistoryTree(path)
      treeLoadedRef.current.set(path, result)
      if (result.unavailable) {
        treeUnavailableRef.current = true
        setTreeUnavailable(true)
        return null
      }
      if (result.items.length > 0) {
        // 跨分页的子版本并入首页缓存，保持 Filmstrip 的单一 items 视图。
        const current = queryClient.getQueryData(studioQueryKeys.history())
        if (current?.pages?.length) {
          const first = current.pages[0]
          queryClient.setQueryData(studioQueryKeys.history(), {
            ...current,
            pages: [
              { ...first, items: mergeHistoryPages(first.items, result.items) },
              ...current.pages.slice(1),
            ],
          })
        }
      }
      return result
    } catch (error) {
      // 其它失败（网络/5xx）允许下次再试；不改动已有分页。
      uiRef.current.fail(error?.code || 'tree_failed', error?.message)
      return null
    } finally {
      setTreeLoadingRoot('')
    }
  }

  function isFavorite(path) {
    return Boolean(path) && favorites.includes(String(path))
  }

  async function toggleFavorite(path) {
    const target = String(path ?? '')
    if (!target) return
    const next = !favorites.includes(target)
    try {
      // 串行化由 useFavoriteImageMutation 的 scope 保证，快速连击按发出顺序落地。
      await favoriteMutation.mutateAsync({ path: target, favorite: next })
      uiRef.current.showToast(next ? tRef.current('studio.toast.favorited') : tRef.current('studio.toast.unfavorited'))
    } catch (error) {
      uiRef.current.fail(error?.code || 'favorite_failed', error?.message)
    }
  }

  /**
   * 集合写操作统一入口：先乐观更新本地列表保证 <16ms 反馈，再以 Host 返回为准对齐；
   * 失败时自动回滚，连点时只让最后一次响应落地。
   */
  async function mutateCollections(payload, successKey = '') {
    try {
      const result = await collectionsMutation.mutateAsync(payload)
      if (successKey) uiRef.current.showToast(tRef.current(successKey), 'success')
      return result.collections
    } catch (error) {
      uiRef.current.fail(error?.code || 'collection_failed', error?.message)
      return null
    }
  }

  function createCollection(name, paths = []) {
    return mutateCollections({ action: 'create', name, paths }, 'studio.gallery.collectionCreated')
  }

  function renameCollection(id, name) {
    return mutateCollections({ action: 'rename', id, name }, 'studio.gallery.collectionRenamed')
  }

  function deleteCollection(id) {
    return mutateCollections({ action: 'delete', id }, 'studio.gallery.collectionDeleted')
  }

  function addToCollection(id, paths) {
    return mutateCollections({ action: 'add', id, paths }, 'studio.gallery.collectionAdded')
  }

  function removeFromCollection(id, paths) {
    return mutateCollections({ action: 'remove', id, paths }, 'studio.gallery.collectionRemoved')
  }

  async function commitDeleteImages(list, { silentSuccess = false } = {}) {
    let result
    try {
      result = await deleteMutation.mutateAsync(list)
    } catch (error) {
      setPendingDeletedPaths((prev) => {
        if (prev.size === 0) return prev
        const next = new Set(prev)
        for (const p of list) next.delete(p)
        return next
      })
      uiRef.current.fail(error?.code || 'delete_failed', error?.message)
      return null
    }
    setPendingDeletedPaths((prev) => {
      if (prev.size === 0) return prev
      const next = new Set(prev)
      for (const p of list) next.delete(p)
      return next
    })
    const removed = result.removed
    if (!silentSuccess && removed.length > 0) uiRef.current.showToast(tRef.current('studio.toast.deleted'))
    if (result.failed.length > 0) {
      uiRef.current.fail('delete_failed', tRef.current('studio.error.deleteFailed'))
    }
    const removedSet = new Set(removed)
    const selectedRemoved = removedSet.has(selectedPathRef.current)
    if (selectedRemoved) setSelectedPath('')
    const [items] = await Promise.all([loadHistory(), loadLibrary()])
    const failed = result.failed
    if (removed.length > 0 && typeof onImagesRemoved === 'function') {
      const fallback = flattenHistory(Array.isArray(items) ? items : []).find(
        (entry) => entry.image && entry.image.path && !removedSet.has(entry.image.path),
      ) || null
      if (selectedRemoved && fallback) setSelectedPath(fallback.image.path)
      onImagesRemoved({ removed, failed, fallback, selectedRemoved })
    }
    return { removed, failed }
  }

  function undoPendingDelete(batchId) {
    const batch = pendingDeleteBatchesRef.current.get(batchId)
    if (!batch) return
    clearTimeout(batch.timer)
    pendingDeleteBatchesRef.current.delete(batchId)
    setPendingDeletedPaths((prev) => {
      const next = new Set(prev)
      for (const p of batch.paths) next.delete(p)
      return next
    })
    const restoredLabel = tRef.current('studio.toast.restored')
    uiRef.current.showToast(restoredLabel === 'studio.toast.restored' ? '已恢复作品' : restoredLabel, 'success')
  }

  React.useEffect(() => {
    return () => {
      for (const batch of pendingDeleteBatchesRef.current.values()) {
        clearTimeout(batch.timer)
        void deleteMutation.mutate(batch.paths)
      }
      pendingDeleteBatchesRef.current.clear()
    }
  }, [deleteMutation])

  async function deleteImages(paths, options = {}) {
    const list = (Array.isArray(paths) ? paths : []).filter(Boolean)
    if (list.length === 0) return
    if (options && options.immediate === true) {
      return commitDeleteImages(list)
    }
    // 若删掉了当前预览作品，立刻解除选中，避免 5 秒落盘时把用户已切走的新预览拉回。
    if (selectedPathRef.current && list.includes(selectedPathRef.current)) {
      setSelectedPath('')
    }
    // 连续删除时合并进同一个撤销批次并续期 5.2s，防止后一条 Toast 顶掉前一条导致无法撤销。
    const mergedPaths = new Set(list)
    for (const [prevId, prevBatch] of pendingDeleteBatchesRef.current.entries()) {
      clearTimeout(prevBatch.timer)
      for (const p of prevBatch.paths) mergedPaths.add(p)
      pendingDeleteBatchesRef.current.delete(prevId)
    }
    const batchPaths = [...mergedPaths]
    nextDeleteBatchIdRef.current += 1
    const batchId = nextDeleteBatchIdRef.current
    setPendingDeletedPaths((prev) => {
      const next = new Set(prev)
      for (const p of batchPaths) next.add(p)
      return next
    })
    const timer = setTimeout(() => {
      pendingDeleteBatchesRef.current.delete(batchId)
      void commitDeleteImages(batchPaths, { silentSuccess: true })
    }, 5200)
    pendingDeleteBatchesRef.current.set(batchId, { paths: batchPaths, timer })

    const undoText = tRef.current('studio.toast.undo')
    const undoLabel = undoText === 'studio.toast.undo' ? '撤销' : undoText
    const deletedText =
      batchPaths.length > 1
        ? (() => {
            const raw = tRef.current('studio.toast.deletedWithCount')
            return raw === 'studio.toast.deletedWithCount'
              ? `已删除 ${batchPaths.length} 项`
              : formatText(raw, { count: batchPaths.length })
          })()
        : tRef.current('studio.toast.deleted')
    uiRef.current.showToast(deletedText, {
      tone: 'neutral',
      durationMs: 5200,
      action: {
        label: undoLabel,
        onClick: () => undoPendingDelete(batchId),
      },
    })
    return { removed: list, failed: [], pending: true }
  }

  /** 从画廊打开大图：切回创作页并直接进放大层。 */
  function zoomImage(entry) {
    if (!entry) return
    selectImage(entry)
    uiRef.current.setView('studio')
    uiRef.current.setZoom(true)
  }

  /**
   * 批量导出所选作品为 ZIP（图片 + 同目录 meta.json）。
   * 二进制响应直接落成浏览器下载；失败走统一错误通道。
   */
  async function exportCollectionZip(paths, name = 'collection') {
    const list = (Array.isArray(paths) ? paths : []).filter(Boolean)
    if (list.length === 0) return false
    const result = await alive(exportWorkshopZip(list, name))
    if (!result) return false
    if (!result.ok) {
      uiRef.current.fail(result.code, result.message)
      return false
    }
    try {
      const url = URL.createObjectURL(result.blob)
      const link = document.createElement('a')
      link.href = url
      link.download = result.filename || 'collection.zip'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 0)
    } catch {
      uiRef.current.fail('download_failed', tRef.current('studio.gallery.copyFailed'))
      return false
    }
    uiRef.current.showToast(formatText(tRef.current('studio.toast.zipExported'), { name: result.filename || 'collection.zip' }), 'success')
    return true
  }

  async function exportPaths(paths) {
    const list = (Array.isArray(paths) ? paths : []).filter(Boolean)
    if (list.length === 0) return false
    // 导出的是「复制文件路径」，用宿主给的绝对路径；老记录没有绝对路径时退回原值。
    const absoluteOf = new Map()
    for (const entry of gallery) {
      const image = (entry && entry.image) || {}
      if (image.path && image.absolute) absoluteOf.set(image.path, image.absolute)
    }
    const text = list.map((item) => absoluteOf.get(item) || item).join('\n')
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text)
        uiRef.current.showToast(tRef.current('studio.toast.exported'), 'success')
        return true
      }
    } catch {
      // 退化为提示
    }
    uiRef.current.showToast(text)
    return false
  }

  return {
    gallery,
    batches,
    selected,
    selectImage,
    openMessage,
    favorites,
    isFavorite,
    toggleFavorite,
    collections,
    collectionsBusy,
    createCollection,
    renameCollection,
    deleteCollection,
    addToCollection,
    removeFromCollection,
    deleteImages,
    exportPaths,
    exportCollectionZip,
    zoomImage,
    loadHistory,
    // 画廊分页：hasMore 决定底部显示「加载更多」还是「已加载全部作品」。
    offset: historyItems.length,
    hasMore: historyHasMoreState,
    historyLoading,
    loadingMore: historyLoadingMore,
    loadMore: loadMoreHistory,
    // 阶段十三：原始历史条目与版本树索引（Filmstrip 按根折叠、版本面板取数据）。
    items: visibleHistoryItems,
    lineage,
    // 工作区焦点：new_draft 时 selected 为 null，作品条显示新建草稿卡。
    selectedPath,
    workspaceMode,
    newDraftExplicit,
    newDraftPending,
    newDraftJobId,
    completedDraft,
    clearCompletedDraft,
    focusDraft,
    newDraft,
    markNewDraftSubmitted,
    // 版本树按需拉取与旧宿主降级状态。
    loadTree,
    treeUnavailable,
    treeLoadingRoot,
  }
}
