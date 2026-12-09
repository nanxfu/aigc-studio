/**
 * 作品库域：生成历史 / 画廊分页 / 选中图 / 收藏 / 删除 / 导出。
 *
 * 负责两处加载 effect、首图提示与任务完成后的历史刷新。
 * 依赖入参：{ t, alive, ui, state, initialWorkspaceMode, onImagesRemoved }；
 * ui 提供 toast/错误通道与视图切换；`onImagesRemoved` 由组合层注入，用于按被删路径
 * 级联清理舞台图片工具的 `workDrafts` 与左栏表单的来源引用（阶段十五 Phase C0）。
 *
 * 分页约定（见 docs/SPEC.md 2.2 的 history 接口）：
 *  - 首屏请求 limit=LIMITS.history.pageSize、offset=0；
 *  - 「加载更多」按下一页 offset 追加并去重，失败保留已有列表；
 *  - 任务完成后的刷新总是重新从第 0 页开始，而不是只换第一页；
 *    轮询本身不会触发展开刷新，已加载的分页不会被反复重置。
 *
 * 工作区热切换（独立客户端 Phase 1）：`/api/state.workspace.current` 变化说明数据根变了，
 * 旧工作区的历史 / 收藏 / 选中图 / 版本树 / 新建草稿态全部作废，再从第 0 页重载新工作区数据；
 * 在途请求按数据代次（dataEpochRef）丢弃，旧工作区响应不会写进新工作区。
 * 作品库之外、同样按旧工作区作品路径索引的状态由组合层通过 `onWorkspaceChanged` 级联清理。
 */

import React from 'react'

import { LIMITS } from '../../../shared/contract.js'

import {
  deleteImages as deleteImagesRequest,
  favoriteImage,
  fetchHistory,
  fetchHistoryTree,
  fetchLibrary,
  exportLibraryZip,
  updateLibraryCollections,
} from '../../api/resources.js'
import {
  historyHasMore,
  mergeHistoryPages,
  nextHistoryOffset,
  pendingJobsOf,
  stateJobs,
} from '../../logic/jobs.js'
import { buildLineage } from '../../logic/lineage.js'
import { formatText } from '../../logic/format.js'

const PAGE_SIZE = LIMITS.history.pageSize
// 启动 / 切换工作区时先拉一小批首屏作品快速呈现，再在空闲时静默补齐剩余首分页，
// 避免冷启动一口气扫描与渲染 100 条历史拖慢首屏响应。
const INITIAL_PAGE_SIZE = Math.min(24, PAGE_SIZE)

function flattenHistory(items) {
  const images = []
  for (const item of items) {
    const list = Array.isArray(item.images) ? item.images.filter(Boolean) : []
    for (const image of list) images.push({ image, item })
  }
  return images
}

function applyFavorite(list, target, on) {
  const base = Array.isArray(list) ? list : []
  if (on) return base.includes(target) ? base : [...base, target]
  return base.filter((item) => item !== target)
}

function mergePendingFavorites(serverList, pendingMap) {
  let merged = Array.isArray(serverList) ? serverList : []
  for (const [target, entry] of pendingMap.entries()) {
    merged = applyFavorite(merged, target, entry.next)
  }
  return merged
}

export function useWorkLibrary({ t, alive, ui, state, initialWorkspaceMode, initialSelectedPath, initialNewDraftExplicit, initialNewDraftJobId, onImagesRemoved, onWorkspaceChanged }) {
  const [selectedPath, setSelectedPath] = React.useState(() => (
    typeof initialSelectedPath === 'string' ? initialSelectedPath : ''
  ))
  // 事件回调里要读最新选中路径（删除后判断「删的是不是当前预览」），不依赖渲染闭包。
  const selectedPathRef = React.useRef(selectedPath)
  selectedPathRef.current = selectedPath
  const [historyItems, setHistoryItems] = React.useState([])
  const [historyLoading, setHistoryLoading] = React.useState(true)
  const [historyHasMoreState, setHistoryHasMoreState] = React.useState(false)
  const [historyLoadingMore, setHistoryLoadingMore] = React.useState(false)
  const [favorites, setFavorites] = React.useState([])
  // 作品集合（项目 / 素材组）：路径是成员，集合本身由 Host 持久化到 library.json。
  const [collections, setCollections] = React.useState([])
  const collectionsRef = React.useRef(collections)
  collectionsRef.current = collections
  const [collectionsBusy, setCollectionsBusy] = React.useState(false)
  const collectionSeqRef = React.useRef(0)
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
  const treeLoadedRef = React.useRef(new Set())

  // 最新回调函数与收藏视图放进 ref：异步回调与 effect 不依赖渲染闭包。
  const tRef = React.useRef(t)
  const uiRef = React.useRef(ui)
  tRef.current = t
  uiRef.current = ui
  const favoritesRef = React.useRef(favorites)
  favoritesRef.current = favorites
  // 按路径记录收藏请求代号与在途乐观态：防快速连击或慢响应乱序覆盖/回滚新状态。
  const favSeqRef = React.useRef(new Map())
  const favPendingRef = React.useRef(new Map())
  // 工作区切换时的级联清理回调放进 ref：effect 不依赖组合层每次渲染新建的函数身份。
  const onWorkspaceChangedRef = React.useRef(onWorkspaceChanged)
  onWorkspaceChangedRef.current = onWorkspaceChanged
  // 数据代次 + 单调请求序号：工作区切换及同工作区并发刷新都只认最新一次响应，防乱序覆盖。
  const dataEpochRef = React.useRef(0)
  const historySeqRef = React.useRef(0)
  const librarySeqRef = React.useRef(0)

  // 分页推进用 ref：loadMore 在异步回调里读最新位置，不依赖 state 的提交时序。
  const offsetRef = React.useRef(0)
  const hasMoreRef = React.useRef(false)
  const loadingMoreRef = React.useRef(false)

  /**
   * 从第 0 页重新加载（首屏 / 任务完成 / 删除后的刷新都走这里）。
   *
   * @param {{ progressive?: boolean }} [options]
   * @returns {Promise<Array<object>|null>} 本次加载到的历史条目；失败或卸载时返回 null
   */
  const loadHistory = React.useCallback(async ({ progressive = false } = {}) => {
    const epoch = dataEpochRef.current
    historySeqRef.current += 1
    const seq = historySeqRef.current
    const firstLimit = progressive && INITIAL_PAGE_SIZE < PAGE_SIZE ? INITIAL_PAGE_SIZE : PAGE_SIZE
    const result = await alive(fetchHistory(firstLimit, 0))
    if (!result || epoch !== dataEpochRef.current || seq !== historySeqRef.current) return null
    setHistoryLoading(false)
    if (result.ok && result.data && Array.isArray(result.data.items)) {
      const items = result.data.items.filter(Boolean)
      setHistoryItems(items)
      const nextOffset = nextHistoryOffset(Number(result.data.offset) || 0, items.length)
      offsetRef.current = nextOffset
      const more = historyHasMore(result.data, firstLimit)
      hasMoreRef.current = more
      setHistoryHasMoreState(more)
      const remaining = PAGE_SIZE - items.length
      if (progressive && more && remaining > 0) {
        const hydrateRest = async () => {
          if (epoch !== dataEpochRef.current || seq !== historySeqRef.current) return
          const tail = await alive(fetchHistory(remaining, nextOffset))
          if (!tail || epoch !== dataEpochRef.current || seq !== historySeqRef.current) return
          if (tail.ok && tail.data && Array.isArray(tail.data.items)) {
            const page = tail.data.items.filter(Boolean)
            if (page.length > 0) {
              setHistoryItems((prev) => mergeHistoryPages(prev, page))
              offsetRef.current = nextHistoryOffset(nextOffset, page.length)
            }
            const tailMore = page.length > 0 && historyHasMore(tail.data, remaining)
            hasMoreRef.current = tailMore
            setHistoryHasMoreState(tailMore)
          }
        }
        if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
          window.requestIdleCallback(() => { void hydrateRest() }, { timeout: 220 })
        } else {
          setTimeout(() => { void hydrateRest() }, 60)
        }
      }
      return items
    }
    if (!result.ok) {
      // 加载失败走错误/指引通道，且不清空已有列表。
      uiRef.current.fail(result.code, result.message)
    }
    return null
  }, [alive])

  /** 追加下一页；失败只提示不清空已有分页。 */
  const loadMoreHistory = React.useCallback(async () => {
    if (loadingMoreRef.current || !hasMoreRef.current) return
    // 分页追加同样受数据代次保护：旧工作区的下一页不能追加到新工作区的列表里。
    const epoch = dataEpochRef.current
    loadingMoreRef.current = true
    setHistoryLoadingMore(true)
    const offset = offsetRef.current
    try {
      const result = await alive(fetchHistory(PAGE_SIZE, offset))
      if (!result) return
      if (epoch !== dataEpochRef.current) return
      if (result.ok && result.data && Array.isArray(result.data.items)) {
        const page = result.data.items.filter(Boolean)
        setHistoryItems((prev) => mergeHistoryPages(prev, page))
        offsetRef.current = nextHistoryOffset(offset, page.length)
        // 空页说明已经到底（offset 已越过最后一条），即便宿主误报 hasMore 也不再请求。
        const more = page.length > 0 && historyHasMore(result.data, PAGE_SIZE)
        hasMoreRef.current = more
        setHistoryHasMoreState(more)
        return
      }
      if (!result.ok) uiRef.current.fail(result.code, result.message)
    } finally {
      // 工作区已切换时复位由切换重置负责，晚到的旧请求不再改动新工作区的加载态。
      if (epoch === dataEpochRef.current) {
        loadingMoreRef.current = false
        setHistoryLoadingMore(false)
      }
    }
  }, [alive])

  React.useEffect(() => {
    loadHistory({ progressive: true })
  }, [loadHistory])

  const loadLibrary = React.useCallback(async () => {
    const epoch = dataEpochRef.current
    librarySeqRef.current += 1
    const seq = librarySeqRef.current
    const result = await alive(fetchLibrary())
    if (!result || epoch !== dataEpochRef.current || seq !== librarySeqRef.current) return
    if (result.ok && result.data && Array.isArray(result.data.favorites)) {
      const merged = mergePendingFavorites(result.data.favorites, favPendingRef.current)
      favoritesRef.current = merged
      setFavorites(merged)
      if (Array.isArray(result.data.collections)) {
        collectionsRef.current = result.data.collections
        setCollections(result.data.collections)
      }
    } else if (!result.ok) {
      uiRef.current.fail(result.code, result.message)
    }
  }, [alive])

  React.useEffect(() => {
    loadLibrary()
  }, [loadLibrary])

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
   * 逐项覆盖本 hook 的状态机：
   *  - 历史分页（列表 / offset / hasMore / loading）；
   *  - 焦点（selectedPath 与 ref、workspaceMode、显式新建草稿标记、在途新建绘图任务）；
   *  - 收藏（列表、按路径的乐观态与请求代号）；
   *  - 版本树（已拉取根 / 不可用降级标记 / loading）；
   *  - 提示与刷新基线：用新工作区当前的 lastJob 重建，旧工作区的完成事件不会再触发首图提示
   *    或重复刷新历史。
   *
   * @param {object|null} currentJob 新工作区 `/state.lastJob`（可能为 null）
   */
  function resetWorkspaceLibrary(currentJob) {
    // 取消上一个工作区尚未落盘的延迟删除计时器，避免切工作区后误删新工作区文件。
    for (const batch of pendingDeleteBatchesRef.current.values()) {
      clearTimeout(batch.timer)
    }
    pendingDeleteBatchesRef.current.clear()
    setPendingDeletedPaths(new Set())
    // 历史分页
    setHistoryItems([])
    setHistoryLoading(true)
    offsetRef.current = 0
    hasMoreRef.current = false
    setHistoryHasMoreState(false)
    loadingMoreRef.current = false
    setHistoryLoadingMore(false)
    // 焦点与新建草稿态：新工作区从新建画布起步，旧工作区的选中图 / 草稿卡不再显示。
    setNewDraftJobId('')
    restoringNewDraftRef.current = false
    setNewDraftExplicit(false)
    setWorkspaceMode('new_draft')
    setSelectedPath('')
    selectedPathRef.current = ''
    // 收藏与在途乐观态：收藏是「路径 → 工作区」的映射，换工作区后整体失效。
    favoritesRef.current = []
    setFavorites([])
    favSeqRef.current = new Map()
    favPendingRef.current = new Map()
    // 集合同样按工作区隔离：旧工作区的集合不能带到新工作区。
    collectionsRef.current = []
    setCollections([])
    collectionSeqRef.current += 1
    setCollectionsBusy(false)
    // 版本树按需拉取的缓存
    treeLoadedRef.current = new Set()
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

  React.useEffect(() => {
    if (!workspaceCurrent) return
    if (!workspaceBaselineRef.current) {
      workspaceBaselineRef.current = true
      workspaceSeenRef.current = workspaceCurrent
      return
    }
    if (workspaceSeenRef.current === workspaceCurrent) return
    const previous = workspaceSeenRef.current
    workspaceSeenRef.current = workspaceCurrent
    // 代次先自增：从这一刻起，旧工作区所有在途响应回来都直接丢弃。
    dataEpochRef.current += 1
    resetWorkspaceLibrary(lastJob)
    // 组合层级联清理本 hook 之外、同样按旧工作区路径索引的状态（草稿 / 参考图槽 / 对话结果图）。
    if (typeof onWorkspaceChangedRef.current === 'function') {
      onWorkspaceChangedRef.current({ previous, current: workspaceCurrent })
    }
    // 新工作区从第 0 页重载历史与收藏；失败走各自的错误提示通道，不用 loading 卡住界面。
    loadHistory({ progressive: true })
    loadLibrary()
    // lastJob 只用于「切换瞬间」重建基线，取本次渲染的最新值即可，不单独作为依赖。
  }, [workspaceCurrent, loadHistory, loadLibrary])

  // 首张出图提示：只对本次页面观察到的新完成批次、且云端仍就绪时报一次。
  // 首次拿到 /state 时把历史 lastJob 记为基线，避免重挂载后对旧结果再次提示；
  // 云端已关闭时不再宣称「云端就绪」。
  React.useEffect(() => {
    if (!hasState) return
    if (!baselineRef.current) {
      baselineRef.current = true
      seenJobRef.current = lastJob ? lastJob.id : ''
      return
    }
    if (!lastJob || lastJob.id === seenJobRef.current) return
    seenJobRef.current = lastJob.id
    if (announcedRef.current || lastJob.status !== 'done' || sessionState !== 'ready') return
    const images = Array.isArray(lastJob.output?.images) ? lastJob.output.images : []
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
    if (!jobId || !hasState) return
    const job = stateJobs(state).find((item) => item.id === jobId)
      || (lastJob?.id === jobId ? lastJob : null)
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
      if (lastJob?.id !== jobId && completionRefreshRef.current !== jobId) {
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
  const lineage = React.useMemo(
    () => buildLineage({ items: visibleHistoryItems, pendingJobs }),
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
      setHistoryItems((prev) => {
        const exists = prev.some((item) => Array.isArray(item.images) && item.images.some((img) => img && img.path === path))
        return exists ? prev : mergeHistoryPages([entry.item], prev)
      })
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
    // 旧工作区的版本树请求不能把节点并进新工作区列表，也不能改写新工作区的降级标记。
    const epoch = dataEpochRef.current
    treeLoadedRef.current.add(path)
    setTreeLoadingRoot(path)
    try {
      const result = await alive(fetchHistoryTree(path))
      if (!result || epoch !== dataEpochRef.current) {
        treeLoadedRef.current.delete(path)
        return null
      }
      if (result.ok && result.data && Array.isArray(result.data.items)) {
        const treeItems = result.data.items.filter(Boolean)
        if (treeItems.length > 0) setHistoryItems((prev) => mergeHistoryPages(prev, treeItems))
        return result.data
      }
      if (result.status === 404 || result.code === 'http_404') {
        treeUnavailableRef.current = true
        setTreeUnavailable(true)
        return null
      }
      // 其它失败（网络/5xx）允许下次再试；不改动已有分页。
      treeLoadedRef.current.delete(path)
      uiRef.current.fail(result.code, result.message)
      return null
    } finally {
      if (epoch === dataEpochRef.current) setTreeLoadingRoot('')
    }
  }

  function isFavorite(path) {
    return Boolean(path) && favorites.includes(String(path))
  }

  async function toggleFavorite(path) {
    const target = String(path ?? '')
    if (!target) return
    const next = !favoritesRef.current.includes(target)
    const seq = (favSeqRef.current.get(target) || 0) + 1
    favSeqRef.current.set(target, seq)
    favPendingRef.current.set(target, { seq, next })
    // 先本地翻转（同步写 ref 避免快速连击读到旧值），再以宿主返回的列表为准。
    const optimistic = applyFavorite(favoritesRef.current, target, next)
    favoritesRef.current = optimistic
    setFavorites(optimistic)
    const epoch = dataEpochRef.current
    const result = await alive(favoriteImage(target, next))
    // 工作区已切换：旧工作区的收藏结果不写回；乐观态已由切换重置清空。
    if (!result || epoch !== dataEpochRef.current) return
    // 同路径已有更新的点击发出后，旧响应（成功或失败）直接丢弃。
    if (favSeqRef.current.get(target) !== seq) return
    favPendingRef.current.delete(target)
    if (result.ok && result.data && Array.isArray(result.data.favorites)) {
      const merged = mergePendingFavorites(result.data.favorites, favPendingRef.current)
      favoritesRef.current = merged
      setFavorites(merged)
      uiRef.current.showToast(next ? tRef.current('studio.toast.favorited') : tRef.current('studio.toast.unfavorited'))
      return
    }
    setFavorites((prev) => {
      const rolled = applyFavorite(prev, target, !next)
      favoritesRef.current = rolled
      return rolled
    })
    uiRef.current.fail(result.code, result.message)
  }

  function applyOptimisticCollection(list, payload) {
    if (!Array.isArray(list) || !payload || typeof payload !== 'object') return null
    const { action, id, name, paths } = payload
    const normalizedPaths = Array.isArray(paths)
      ? paths.map((p) => String(p ?? '').trim().replace(/\\/g, '/')).filter(Boolean)
      : []
    if (action === 'add' && id) {
      return list.map((item) =>
        item && item.id === id
          ? { ...item, paths: [...new Set([...(item.paths || []), ...normalizedPaths])] }
          : item,
      )
    }
    if (action === 'remove' && id) {
      const removeSet = new Set(normalizedPaths)
      return list.map((item) =>
        item && item.id === id
          ? { ...item, paths: (item.paths || []).filter((p) => !removeSet.has(p)) }
          : item,
      )
    }
    if (action === 'rename' && id && typeof name === 'string' && name.trim()) {
      return list.map((item) => (item && item.id === id ? { ...item, name: name.trim() } : item))
    }
    if (action === 'delete' && id) {
      return list.filter((item) => item && item.id !== id)
    }
    return null
  }

  /**
   * 集合写操作统一入口：先乐观更新本地列表保证 <16ms 反馈，再以 Host 返回为准对齐；
   * 失败时自动回滚，连点时只让最后一次响应落地。
   */
  async function mutateCollections(payload, successKey = '') {
    const seq = collectionSeqRef.current + 1
    collectionSeqRef.current = seq
    const epoch = dataEpochRef.current
    const snapshot = collectionsRef.current
    const optimistic = applyOptimisticCollection(snapshot, payload)
    if (optimistic) {
      collectionsRef.current = optimistic
      setCollections(optimistic)
    }
    setCollectionsBusy(true)
    const result = await alive(updateLibraryCollections(payload))
    if (!result || epoch !== dataEpochRef.current) {
      if (seq === collectionSeqRef.current) setCollectionsBusy(false)
      return null
    }
    if (seq !== collectionSeqRef.current) return null
    setCollectionsBusy(false)
    if (!result.ok) {
      if (optimistic) {
        collectionsRef.current = snapshot
        setCollections(snapshot)
      }
      uiRef.current.fail(result.code, result.message)
      return null
    }
    const next = Array.isArray(result.data?.collections) ? result.data.collections : []
    collectionsRef.current = next
    setCollections(next)
    if (successKey) uiRef.current.showToast(tRef.current(successKey), 'success')
    return next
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
    const result = await alive(deleteImagesRequest(list))
    setPendingDeletedPaths((prev) => {
      if (prev.size === 0) return prev
      const next = new Set(prev)
      for (const p of list) next.delete(p)
      return next
    })
    if (!result) return null
    if (!result.ok) {
      uiRef.current.fail(result.code, result.message)
      return null
    }
    const removed = Array.isArray(result.data.removed) ? result.data.removed : []
    if (!silentSuccess && removed.length > 0) uiRef.current.showToast(tRef.current('studio.toast.deleted'))
    if (Array.isArray(result.data.failed) && result.data.failed.length > 0) {
      uiRef.current.fail('delete_failed', tRef.current('studio.error.deleteFailed'))
    }
    const removedSet = new Set(removed)
    const selectedRemoved = removedSet.has(selectedPathRef.current)
    if (selectedRemoved) setSelectedPath('')
    const [items] = await Promise.all([loadHistory(), loadLibrary()])
    const failed = Array.isArray(result.data.failed) ? result.data.failed : []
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
        void deleteImagesRequest(batch.paths)
      }
      pendingDeleteBatchesRef.current.clear()
    }
  }, [])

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
    const result = await alive(exportLibraryZip(list, name))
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
    offset: offsetRef.current,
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
