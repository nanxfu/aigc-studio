/**
 * 底部最近生成栏：显式新建草稿卡 + 待执行暗房卡 + 按根折叠的作品版本卡。
 *
 * 阶段十三（0.13.0）把「按批次平铺」升级为「按根树折叠」：
 *  1. 最左端是新建草稿卡（`workspaceMode === 'new_draft'` 时显示当前表单画幅/预设/未提交态）；
 *  2. 中间是待执行任务的暗房卡（全局队列视图：位次、已用时间、取消按钮——原逻辑不变）；
 *  3. 右侧每棵版本树占一张卡：缩略图取该树最新活跃节点，右上角 `⎇ N` 角标表示派生/在途分支数；
 *     悬停 250ms 或点击角标展开版本派生面板，行内可切到任意版本、看到草稿圆点与在途幽灵节点。
 *
 * 数据来源：`library.lineage`（useWorkLibrary 用已加载历史 + 在途任务建立的索引）、
 * `library.workDrafts`（工具域未提交草稿）、`library.newDraftCard`（新建草稿卡数据）。
 * 阶段十五 A1 起 `newDraftCard` 还带 `draft` / `draftEditing`：只有被托管过的空白画布草稿才标
 * 「未提交草稿」；全新画布上只改比例 / 张数 / 提示词仍算「正在配置新画布」（SPEC §5.19.2），
 * 点草稿卡恢复草稿并切到新建画布焦点（§6.1.2、§6.1.4）。
 * 版本树不完整（还有更早分页）时，面板首次打开会按需 `library.loadTree(root)`；
 * 旧宿主没有该接口（404）时面板显示降级提示，继续只用已加载分页。
 *
 * 接收 { t, ui, compute, library, actions }；缩略图点击交回组合层
 * `actions.previewWork`（换预览 + 表单干净时回填参数），没有该动作时退回纯选图。
 * 幽灵卡的「已等待」读秒在组件内部用 `useNow` 自持，不再由 Studio 顶层定时驱动。
 */

import React from 'react'

import { Icon } from './icons.jsx'
import { beginWorkDrag, endWorkDrag } from './drag.js'
import { useNow } from '../hooks/useNow.js'
import { formatDuration, formatText, jobElapsed } from '../logic/format.js'
import { isJobCancellable, isJobCancelling, jobCardClass } from '../logic/jobs.js'
import { buildLineage, lineagePanelRows, workDraftSummary } from '../logic/lineage.js'
import { jobProgressText, providerLabelOf, providerText } from '../logic/status.js'
import { DraftCard } from './filmstrip/DraftCard.jsx'
import { VersionPanel } from './filmstrip/VersionPanel.jsx'
import { prefetchImageUrl } from './prefetch.js'
import { motionAllowed } from './workMotion.js'
import { useOptionalStudioContext } from './StudioContext.tsx'

/** 草稿圆点聚合时的固定顺序：涂抹 → 提示词 → 参数。 */
const DRAFT_ITEMS = ['mask', 'prompt', 'params']
const EMPTY_ROWS = []

/** 同一棵树的草稿聚合：任意节点有未提交改动就在缩略图角上亮一个圆点。 */
function treeDraftSummary(rootCard, workDrafts, workDraftSummaryFn) {
  if (!rootCard || !Array.isArray(rootCard.nodes) || !workDrafts || typeof workDrafts !== 'object') return null
  const items = []
  let hasMask = false
  let hasPrompt = false
  let hasParams = false
  for (const node of rootCard.nodes) {
    if (!node || node.ghost || !node.path) continue
    const summary = typeof workDraftSummaryFn === 'function'
      ? workDraftSummaryFn(node.path)
      : workDraftSummary(workDrafts[node.path] || null)
    if (!summary || summary.active !== true) continue
    if (summary.hasMask) hasMask = true
    if (summary.hasPrompt) hasPrompt = true
    if (summary.hasParams) hasParams = true
  }
  const flags = { mask: hasMask, prompt: hasPrompt, params: hasParams }
  for (const key of DRAFT_ITEMS) if (flags[key]) items.push(key)
  if (items.length === 0) return null
  return {
    active: true,
    items,
    count: items.length,
    hasMask,
    hasPrompt,
    hasParams,
    tool: '',
    lastTouchedAt: 0,
    coverage: 0,
  }
}

/** 节点 → 作品条目（与历史条目同形，交给组合层切换预览）。 */
function entryOfNode(node) {
  if (!node || !node.path) return null
  return {
    image: {
      ...(node.item?.images?.find((image) => image.path === node.path) || {}),
      path: node.path,
      url: node.url || '',
      file: node.file || '',
      width: node.width,
      height: node.height,
      seed: node.seed,
      mediaType: node.mediaType || 'image',
      previewUrl: node.previewUrl || null,
      mesh: node.mesh || null,
    },
    item: node.item || null,
  }
}

export function Filmstrip(props) {
  const ctx = useOptionalStudioContext()
  const { t, ui, compute, library, actions, viewEnter, showPendingJobs = true } = { ...(ctx || {}), ...props }
  const { setView } = ui
  const { pendingJobs, sessionState, startSession, status, cancelJob, cancellingIds } = compute
  const presetMetaById = React.useMemo(() => {
    const map = new Map()
    const presets = Array.isArray(compute.presets) ? compute.presets : []
    for (const preset of presets) {
      if (!preset || !preset.id) continue
      map.set(preset.id, {
        short: preset.family || preset.short || preset.label || preset.id,
        full: preset.label || preset.short || preset.id,
      })
    }
    return map
  }, [compute.presets])
  const visiblePendingJobs = showPendingJobs ? pendingJobs : []
  // 1Hz 读秒沉降到作品条自己身上（阶段十五 Phase C0）：只有存在在途任务、幽灵卡需要显示
  // 「已等待」时才计时，等待期间不再驱动整页每秒重渲染。
  const now = useNow(visiblePendingJobs.length > 0)
  const stopped = Boolean(status && status.stopped)
  const { selected, selectImage } = library
  const previewWork = actions && typeof actions.previewWork === 'function' ? actions.previewWork : null
  const reviewJob = actions && typeof actions.reviewJob === 'function' ? actions.reviewJob : null
  const openWork = previewWork || selectImage

  // 阶段十三数据：优先用 useWorkLibrary 派生的 lineage；渲染测试最小挂载时按 items 兜底重建。
  const items = Array.isArray(library.items) ? library.items : []
  const pendingSignature = pendingJobs.map((job) => `${job.id}:${job.status}`).join(',')
  const pendingJobsRef = React.useRef(pendingJobs)
  pendingJobsRef.current = pendingJobs
  const fallbackLineage = React.useMemo(
    () => {
      void pendingSignature
      return buildLineage({ items, pendingJobs: pendingJobsRef.current })
    },
    [items, pendingSignature],
  )
  const lineage = library.lineage && Array.isArray(library.lineage.roots) ? library.lineage : fallbackLineage
  const roots = Array.isArray(lineage.roots) ? lineage.roots : []
  const byPath = lineage.byPath && typeof lineage.byPath === 'object' ? lineage.byPath : {}
  const workDrafts = library.workDrafts && typeof library.workDrafts === 'object' ? library.workDrafts : {}
  const newDraftCard = library.newDraftCard && typeof library.newDraftCard === 'object' ? library.newDraftCard : {}
  const workspaceMode = library.workspaceMode === 'new_draft' ? 'new_draft' : 'work'
  const clearWorkDraft = typeof library.clearWorkDraft === 'function' ? library.clearWorkDraft : null
  const workDraftSummaryFn = typeof library.workDraftSummary === 'function' ? library.workDraftSummary : null

  const selectedPath = selected && selected.image ? selected.image.path : ''
  const stripRef = React.useRef(null)
  const rollRef = React.useRef(null)
  const previousCardsRef = React.useRef(null)
  const layoutAnimationsRef = React.useRef([])
  const scrollTrackRef = React.useRef(null)
  const scrollThumbRef = React.useRef(null)
  const scrollDragRef = React.useRef(null)
  // 当前展开版本面板的根路径（同一时刻只展开一棵树，避免多个浮层叠在一起）。
  const [openRoot, setOpenRoot] = React.useState('')

  /** 底部只有 70px 宽，显示可辨认的模型家族短名；完整 id 留在 title。 */
  function modelMetaOf(presetId) {
    const id = typeof presetId === 'string' ? presetId.trim() : ''
    if (!id) return { short: '', full: '' }
    const known = presetMetaById.get(id)
    if (known) return known
    const leaf = id.replace(/^cloud:[^:]+:/, '').split('/').pop() || id
    return { short: leaf.split(/[-_.]/)[0], full: id }
  }

  /**
   * 作品条不显示原生滚动条（它会占掉 8~17px 的卡片高度），改为贴在底边上的浮动滑块。
   * 尺寸用 CSS 变量直接写进 DOM，滚动时不再触发整条作品列表重渲染。
   */
  const syncScrollbar = React.useCallback(() => {
    const roll = rollRef.current
    const track = scrollTrackRef.current
    const thumb = scrollThumbRef.current
    if (!roll || !track || !thumb) return
    const viewport = Math.max(0, Number(roll.clientWidth) || 0)
    const content = Math.max(viewport, Number(roll.scrollWidth) || 0)
    const maxScroll = content - viewport
    const overflow = viewport > 0 && maxScroll > 1
    track.classList.toggle('is-on', overflow)
    if (!overflow) {
      track.removeAttribute('data-overflow')
      thumb.style.removeProperty('width')
      thumb.style.removeProperty('transform')
      return
    }
    const trackWidth = Math.max(0, Number(track.clientWidth) || viewport)
    const thumbWidth = Math.max(26, Math.min(trackWidth, Math.round((viewport / content) * viewport)))
    const travel = Math.max(0, trackWidth - thumbWidth)
    const offset = maxScroll > 0
      ? Math.round((Math.min(maxScroll, Math.max(0, roll.scrollLeft)) / maxScroll) * travel)
      : 0
    track.setAttribute('data-overflow', 'true')
    thumb.style.width = `${thumbWidth}px`
    thumb.style.transform = `translate3d(${offset}px, 0, 0)`
  }, [])

  function startScrollbarDrag(event) {
    const roll = rollRef.current
    const track = scrollTrackRef.current
    const thumb = scrollThumbRef.current
    if (!roll || !track || !thumb || (event && event.button !== 0)) return
    const trackWidth = Number(track.clientWidth) || 0
    const thumbWidth = Number(thumb.offsetWidth) || 0
    const maxScroll = Math.max(0, (Number(roll.scrollWidth) || 0) - (Number(roll.clientWidth) || 0))
    const travel = Math.max(0, trackWidth - thumbWidth)
    if (maxScroll <= 1 || travel <= 0) return
    scrollDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScroll: roll.scrollLeft,
      maxScroll,
      travel,
    }
    if (event.preventDefault) event.preventDefault()
    if (event.stopPropagation) event.stopPropagation()
    if (event.currentTarget && typeof event.currentTarget.setPointerCapture === 'function' && event.pointerId !== undefined) {
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // 旧内核 / 测试替身没有指针捕获时仍可依靠普通 move 事件完成拖动。
      }
    }
  }

  function moveScrollbarThumb(event) {
    const drag = scrollDragRef.current
    const roll = rollRef.current
    if (!drag || !roll || event.pointerId !== drag.pointerId) return
    const delta = Number(event.clientX) - drag.startX
    roll.scrollLeft = drag.startScroll + (delta / drag.travel) * drag.maxScroll
  }

  function endScrollbarDrag(event) {
    const drag = scrollDragRef.current
    if (!drag) return
    scrollDragRef.current = null
    if (event && event.currentTarget && typeof event.currentTarget.releasePointerCapture === 'function' && event.pointerId !== undefined) {
      try {
        event.currentTarget.releasePointerCapture(event.pointerId)
      } catch {}
    }
  }

  function jumpScrollbar(event) {
    const roll = rollRef.current
    const thumb = scrollThumbRef.current
    if (!roll || !thumb || event.target === thumb) return
    const thumbRect = typeof thumb.getBoundingClientRect === 'function' ? thumb.getBoundingClientRect() : null
    if (!thumbRect) return
    const direction = Number(event.clientX) < thumbRect.left ? -1 : 1
    const delta = Math.max(120, (Number(roll.clientWidth) || 0) * 0.82) * direction
    if (typeof roll.scrollBy === 'function') roll.scrollBy({ left: delta, behavior: 'smooth' })
    else roll.scrollLeft += delta
    if (event.preventDefault) event.preventDefault()
  }

  // 底部作品条是横向滚动容器：桌面鼠标滚轮默认只有纵向 deltaY，这里转为横向 scrollLeft；
  // 触控板自带横向 deltaX（或系统 Shift+滚轮已转成 deltaX）时交还浏览器原生滚动。
  React.useEffect(() => {
    const strip = stripRef.current
    const roll = rollRef.current
    if (!strip || !roll || typeof strip.addEventListener !== 'function') return undefined

    function onWheel(event) {
      if (roll.scrollWidth <= roll.clientWidth) return
      const deltaX = Number(event.deltaX) || 0
      const deltaY = Number(event.deltaY) || 0
      if (!deltaY || Math.abs(deltaX) > Math.abs(deltaY)) return
      const unit = event.deltaMode === 1 ? 32 : (event.deltaMode === 2 ? roll.clientWidth : 1)
      roll.scrollLeft += deltaY * unit
      if (event.preventDefault) event.preventDefault()
    }

    strip.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      if (typeof strip.removeEventListener === 'function') {
        strip.removeEventListener('wheel', onWheel)
      }
    }
  }, [])

  // 面板行只在展开时计算（收起不付遍历成本）；草稿表或任务列表变化时重算。
  const openRootEntry = roots.find((rootCard) => rootCard && rootCard.path === openRoot) || null
  const panelRows = React.useMemo(
    () => {
      void pendingSignature
      return openRootEntry ? lineagePanelRows(openRootEntry, byPath, workDrafts, pendingJobsRef.current) : EMPTY_ROWS
    },
    [openRootEntry, byPath, workDrafts, pendingSignature],
  )

  // 按需拉版本树：还有更早分页且该根尚未拉过时，面板第一次展开触发一次（loadTree 内部去重/降级）。
  const hasMore = library.hasMore === true
  const loadTree = typeof library.loadTree === 'function' ? library.loadTree : null
  const openRootPath = openRootEntry?.path || ''
  React.useEffect(() => {
    if (!openRootPath || !hasMore || !loadTree) return
    loadTree(openRootPath)
    // openRootEntry 身份每次 lineage 重算都会变，用 path + hasMore 控制触发次数。
  }, [openRootPath, hasMore, loadTree])

  function openVersion(node) {
    const entry = entryOfNode(node)
    if (!entry) return
    if (openWork) openWork(entry)
    setOpenRoot('')
  }

  /** 清空一棵树里所有作品的编辑草稿（缩略图圆点上的「一键清空」）。 */
  function clearTreeDrafts(rootCard) {
    if (!clearWorkDraft || !rootCard || !Array.isArray(rootCard.nodes)) return
    for (const node of rootCard.nodes) {
      if (!node || node.ghost || !node.path) continue
      const summary = typeof workDraftSummaryFn === 'function'
        ? workDraftSummaryFn(node.path)
        : workDraftSummary(workDrafts[node.path] || null)
      if (!summary || summary.active !== true) continue
      clearWorkDraft(node.path)
    }
  }

  // 文案：只在这里组装，展示组件保持纯 props。
  const draftCardLabels = {
    title: t('studio.filmstrip.newDraft'),
    hint: t('studio.filmstrip.draftHint'),
    active: t('studio.filmstrip.draftActive'),
    pending: t('studio.filmstrip.draftPending'),
    ratio: '{width} × {height}',
    // 阶段十五 A1：未提交草稿托管态（§6.1.2）。
    unsaved: t('studio.filmstrip.draftUnsaved'),
    from: t('studio.filmstrip.draftFrom'),
    fromPrompt: t('studio.filmstrip.draftFromPrompt'),
  }
  const panelLabels = {
    title: t('studio.filmstrip.versionPanelTitle'),
    empty: t('studio.filmstrip.versionPanelEmpty'),
    loading: t('studio.filmstrip.versionLoading'),
    unavailable: t('studio.filmstrip.treeUnavailable'),
    inFlight: t('studio.filmstrip.versionInFlight'),
    badge: t('studio.filmstrip.versionBadge'),
    badgeHint: t('studio.filmstrip.versionBadgeHint'),
    kindText: t('studio.filmstrip.versionKind.text'),
    kindImg2img: t('studio.filmstrip.versionKind.img2img'),
    kindInpaint: t('studio.filmstrip.versionKind.inpaint'),
    kindPhotoRetouch: t('studio.filmstrip.versionKind.photoRetouch'),
    kindUpscale: t('studio.filmstrip.versionKind.upscale'),
    kindOutpaint: t('studio.filmstrip.versionKind.outpaint'),
    // 工坊加工（M4.2c）：独立版本类型，优先显示具体工具名与通道数。
    kindWorkshop: t('studio.filmstrip.versionKind.workshop'),
    kindMesh3d: t('studio.mesh3d.convert'),
    workshopChannels: t('studio.filmstrip.workshopChannels'),
    workshopTools: {
      'pixel-snap': t('studio.workshop.tool.pixel-snap'),
      'sprite-slice': t('studio.workshop.tool.sprite-slice'),
      tile: t('studio.workshop.tool.tile'),
      vectorize: t('studio.workshop.tool.vectorize'),
      cutout: t('studio.workshop.tool.cutout'),
      pbr: t('studio.workshop.tool.pbr'),
      'depth-fx': t('studio.workshop.tool.depth-fx'),
      relight: t('studio.workshop.tool.relight'),
    },
    draftItems: {
      mask: t('studio.filmstrip.draftItems.mask'),
      prompt: t('studio.filmstrip.draftItems.prompt'),
      params: t('studio.filmstrip.draftItems.params'),
    },
    draftTitle: t('studio.filmstrip.draftTitle'),
    draftClear: t('studio.filmstrip.draftClear'),
    sourceDeleted: t('studio.filmstrip.sourceDeleted'),
  }

  // 始终在最左端保留「+ 新建绘图」入口卡：任务生成期间它处于非激活态，焦点高亮落在任务卡上，
  // 用户可随时点它开一张新画布；独立托管的 savedBlankDraft / previousBlankDrafts 紧随其后呈现。
  const showDraftCard = roots.length > 0
    || visiblePendingJobs.length > 0
    || newDraftCard.explicit === true
    || newDraftCard.draft === true
  const hasContent = roots.length > 0 || visiblePendingJobs.length > 0 || showDraftCard
    || Boolean(library.savedBlankDraft) || (library.previousBlankDrafts || []).length > 0

  // 每次渲染后只重算滑块几何；事件监听单独挂一次，避免滚动时重渲染整条作品列表。
  React.useLayoutEffect(syncScrollbar)
  React.useLayoutEffect(() => {
    void roots
    const roll = rollRef.current
    if (!roll || typeof roll.querySelectorAll !== 'function') return
    const cards = Array.from(roll.querySelectorAll('[data-root]'))
    const next = new Map(cards.map((card) => [card.dataset.root, { left: card.offsetLeft, path: card.dataset.workPath }]))
    const previous = previousCardsRef.current
    previousCardsRef.current = next
    if (!previous || !motionAllowed()) return
    layoutAnimationsRef.current.forEach((animation) => animation.cancel())
    layoutAnimationsRef.current = []
    for (const card of cards) {
      if (typeof card.animate !== 'function') continue
      const oldCard = previous.get(card.dataset.root)
      const delta = oldCard === undefined ? 0 : oldCard.left - card.offsetLeft
      const rect = card.getBoundingClientRect()
      const bounds = roll.getBoundingClientRect()
      if (rect.right < bounds.left || rect.left > bounds.right) continue
      if (oldCard === undefined || Math.abs(delta) > 1) {
        layoutAnimationsRef.current.push(card.animate(oldCard === undefined
          ? [{ opacity: .35, transform: 'translateY(12px) scale(.88)' }, { opacity: 1, transform: 'none' }]
          : [{ transform: `translateX(${delta}px)` }, { transform: 'none' }],
        { duration: 300, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }))
      } else if (oldCard.path !== card.dataset.workPath) {
        const thumb = card.querySelector('.ofs-thumb')
        if (thumb?.animate) layoutAnimationsRef.current.push(thumb.animate(
          [{ opacity: .5, transform: 'scale(.92)' }, { opacity: 1, transform: 'none' }],
          { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        ))
      }
    }
  }, [roots])
  React.useEffect(() => () => layoutAnimationsRef.current.forEach((animation) => animation.cancel()), [])
  const [revealedRoots, setRevealedRoots] = React.useState(() => new Set())
  React.useEffect(() => {
    void roots
    const roll = rollRef.current
    if (!roll || typeof IntersectionObserver !== 'function') return undefined
    const cards = roll.querySelectorAll('[data-root]')
    if (!cards.length) return undefined
    const observer = new IntersectionObserver(
      (entries) => {
        const newlyVisible = []
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const rootPath = entry.target?.dataset?.root
          if (rootPath) newlyVisible.push(rootPath)
          observer.unobserve(entry.target)
        }
        if (newlyVisible.length === 0) return
        setRevealedRoots((prev) => {
          let changed = false
          for (const path of newlyVisible) {
            if (!prev.has(path)) {
              changed = true
              break
            }
          }
          if (!changed) return prev
          const next = new Set(prev)
          for (const path of newlyVisible) next.add(path)
          return next
        })
      },
      { root: roll, rootMargin: '0px 240px' },
    )
    for (const card of cards) {
      if (card.dataset.eagerThumb === 'true') continue
      observer.observe(card)
    }
    return () => observer.disconnect()
  }, [roots])

  React.useEffect(() => {
    const roll = rollRef.current
    if (!roll || typeof roll.addEventListener !== 'function') return undefined
    let rafId = 0
    const scheduleSync = () => {
      if (rafId) return
      rafId = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => {
            rafId = 0
            syncScrollbar()
          })
        : (syncScrollbar(), 0)
    }
    const onScroll = () => syncScrollbar()
    roll.addEventListener('scroll', onScroll, { passive: true })
    const win = typeof window === 'undefined' ? null : window
    if (win && typeof win.addEventListener === 'function') win.addEventListener('resize', scheduleSync)
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleSync) : null
    if (observer) observer.observe(roll)
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      roll.removeEventListener('scroll', onScroll)
      if (win && typeof win.removeEventListener === 'function') win.removeEventListener('resize', scheduleSync)
      if (observer) observer.disconnect()
    }
  }, [syncScrollbar])

  return (
    <footer
      className={openRoot ? 'ofs-filmstrip is-version-open' : 'ofs-filmstrip'}
      data-view-enter={viewEnter ? 'true' : undefined}
      ref={stripRef}
    >
      <div className="ofs-roll-shell">
        <div className="ofs-roll" ref={rollRef}>
          {showDraftCard ? (
            <DraftCard
              labels={draftCardLabels}
              width={newDraftCard.width}
              height={newDraftCard.height}
              specLabel={newDraftCard.mediaType === 'video'
                ? [newDraftCard.ratio || '16:9', newDraftCard.resolution || ''].filter(Boolean).join(' · ')
                : ''}
              ratioHint={newDraftCard.mediaType === 'video' ? (newDraftCard.ratio || '16:9') : ''}
              presetLabel={newDraftCard.presetLabel}
              prompt={newDraftCard.prompt}
              active={workspaceMode === 'new_draft' && newDraftCard.pending !== true}
              draft={newDraftCard.draft === true}
              draftFrom={newDraftCard.draftFrom}
              draftFromSource={newDraftCard.draftFromSource === true}
              onClick={() => {
                if (newDraftCard.pending === true) {
                  if (actions && typeof actions.newDraft === 'function') {
                    actions.newDraft()
                  } else if (actions && typeof actions.focusNewDraft === 'function') {
                    actions.focusNewDraft()
                  }
                  return
                }
                if (workspaceMode === 'new_draft' && library.savedBlankDraft) return
                if (actions && typeof actions.focusNewDraft === 'function') {
                  actions.focusNewDraft()
                } else if (typeof library.focusDraft === 'function') {
                  library.focusDraft()
                  if (ui && typeof ui.setPanelMode === 'function') ui.setPanelMode('form')
                } else if (ui && typeof ui.setPanelMode === 'function') {
                  ui.setPanelMode('form')
                }
              }}
            />
          ) : null}

          {library.savedBlankDraft ? (
            <div className="ofs-draft-slot">
              <DraftCard
                labels={{ ...draftCardLabels, title: t('studio.filmstrip.savedDraft'), unsaved: t('studio.filmstrip.savedDraft') }}
                width={library.savedBlankDraft.form.width}
                height={library.savedBlankDraft.form.height}
                prompt={library.savedBlankDraft.form.prompt}
                presetLabel={modelMetaOf(library.savedBlankDraft.form.presetId).full}
                draft
                onClick={() => actions?.focusNewDraft?.()}
              />
              <button
                type="button"
                className="ofs-draft-dismiss"
                aria-label={t('studio.filmstrip.draftDismiss')}
                title={t('studio.filmstrip.draftDismiss')}
                onClick={(event) => {
                  event.stopPropagation()
                  actions?.discardSavedDraft?.()
                }}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          ) : null}

          {(library.previousBlankDrafts || []).map((draft, index) => (
            <div className="ofs-draft-slot" key={`saved-draft-${index}`}>
              <DraftCard
                labels={{ ...draftCardLabels, title: t('studio.filmstrip.savedDraft'), unsaved: t('studio.filmstrip.savedDraft') }}
                width={draft.form.width}
                height={draft.form.height}
                prompt={draft.form.prompt}
                presetLabel={modelMetaOf(draft.form.presetId).full}
                draft
                onClick={() => actions?.openPreviousDraft?.(index)}
              />
              <button
                type="button"
                className="ofs-draft-dismiss"
                aria-label={t('studio.filmstrip.draftDismiss')}
                title={t('studio.filmstrip.draftDismiss')}
                onClick={(event) => {
                  event.stopPropagation()
                  actions?.discardPreviousDraft?.(index)
                }}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          ))}

          {visiblePendingJobs.map((job, index) => {
            const queued = job.status === 'queued'
            const cancelling = isJobCancelling(job, cancellingIds)
            const cancelLabel = t(cancelling ? 'studio.job.cancelling' : 'studio.job.cancel')
            const isFocusedJob = workspaceMode === 'new_draft'
              && Boolean(library.newDraftJobId)
              && library.newDraftJobId === job.id
            const ghostClass = isFocusedJob ? `${jobCardClass(job, cancellingIds)} is-on` : jobCardClass(job, cancellingIds)
            // 时间缺失（老快照没有 createdAt）时宁可不写，也不要显示成「0.0秒」或「—」。
            const elapsedMs = jobElapsed(job, now)
            const elapsed = Number.isFinite(elapsedMs) ? formatDuration(t, elapsedMs) : ''
            return (
              <div
                className={ghostClass}
                key={job.id}
                title={job.params && typeof job.params.prompt === 'string' ? job.params.prompt : undefined}
              >
                <button
                  type="button"
                  className="ofs-ghost-main"
                  aria-pressed={isFocusedJob}
                  disabled={!reviewJob}
                  onClick={() => {
                    if (reviewJob) reviewJob(job)
                  }}
                >
                  <span className="ofs-ghost-frame" aria-hidden="true">
                    {queued
                      ? <span className="ofs-ghost-slot">{index + 1}</span>
                      : <span className="ofs-ghost-bar" />}
                  </span>
                  <span className="ofs-ghost-text">
                    <span className="ofs-ghost-label">{jobProgressText(t, job, sessionState)}</span>
                    {elapsed ? <span className="ofs-ghost-time">{elapsed}</span> : null}
                  </span>
                </button>
                {isJobCancellable(job) && typeof cancelJob === 'function' ? (
                  <button
                    type="button"
                    className="ofs-ghost-cancel"
                    aria-label={cancelLabel}
                    title={cancelling ? cancelLabel : t('studio.job.cancelHint')}
                    disabled={cancelling}
                    onClick={() => cancelJob(job.id)}
                  >
                    {cancelLabel}
                  </button>
                ) : null}
              </div>
            )
          })}

          {!hasContent && library.historyLoading ? (
            <div className="ofs-filmstrip-skeleton" aria-busy="true" aria-hidden="true">
              {[0, 1, 2, 3].map((slot) => (
                <div className="ofs-batch is-skeleton" key={slot}>
                  <span className="ofs-thumb is-skeleton" />
                  <span className="ofs-batch-meta-skeleton" />
                </div>
              ))}
            </div>
          ) : !hasContent ? (
            <div className="ofs-filmstrip-empty">
              <div className="ofs-slots" aria-hidden="true">
                <span className="ofs-slot" />
                <span className="ofs-slot" />
                <span className="ofs-slot" />
              </div>
              <span>
                {sessionState === 'absent'
                  ? providerText(t, stopped ? 'studio.filmstrip.offlineClosed' : 'studio.filmstrip.offline', compute.provider)
                  : t('studio.filmstrip.empty')}
                {sessionState === 'absent' ? (
                  <button type="button" className="ofs-link" onClick={startSession}>
                    {providerText(t, 'studio.compute.start', compute.provider)}
                  </button>
                ) : null}
              </span>
            </div>
          ) : null}

          {roots.map((rootCard, cardIndex) => {
            const thumbNode = rootCard.latest || rootCard.node
            if (!thumbNode || !thumbNode.path) return null
            // 首屏前 12 张直接挂载媒体，其余卡片靠近横向视口（rootMargin 240px）再挂载，
            // 避免 Chromium 对横向 loading="lazy" 提前拉取 40~60 张全分辨率原图与视频。
            const eagerThumb = cardIndex < 12 || typeof IntersectionObserver !== 'function'
            const mediaMounted = eagerThumb || revealedRoots.has(rootCard.path) || thumbNode.path === selectedPath
            const modelMeta = modelMetaOf(thumbNode.presetId)
            const badgeCount = Math.max(0, Number(rootCard.badgeCount) || 0)
            const versionCount = badgeCount
            const summary = treeDraftSummary(rootCard, workDrafts, workDraftSummaryFn)
            const metaText = versionCount > 0
              ? formatText(t('studio.filmstrip.versionsCount'), { count: versionCount })
              : thumbNode.mediaType === 'video'
                ? (Number(thumbNode.duration) > 0
                    ? formatText(t('studio.video.seconds'), { seconds: Number(thumbNode.duration) })
                    : t('unit.video'))
                : thumbNode.mediaType === 'mesh3d' ? 'GLB · 3D' : `${Math.max(1, Number(rootCard.count) || 1)} ${t('unit.image')}`
            return (
              <div
                className="ofs-batch"
                key={rootCard.path}
                data-root={rootCard.path}
                data-work-path={thumbNode.path}
                data-eager-thumb={eagerThumb ? 'true' : undefined}
              >
                <div className="ofs-batch-thumbs">
                  <VersionPanel
                    labels={panelLabels}
                    rows={openRoot === rootCard.path ? panelRows : EMPTY_ROWS}
                    currentPath={selectedPath}
                    badgeCount={badgeCount}
                    hasPending={rootCard.pendingCount > 0}
                    loading={library.treeLoadingRoot === rootCard.path}
                    unavailable={library.treeUnavailable === true}
                    draftSummary={summary}
                    onClearTreeDrafts={() => clearTreeDrafts(rootCard)}
                    onSelect={(row) => openVersion(row.node)}
                    onSelectPending={reviewJob ? (row) => {
                      const matched = pendingJobs.find((item) => item && item.id === row?.jobId)
                      if (matched) {
                        reviewJob(matched)
                        return
                      }
                      const fallbackSource = row?.sourcePath || row?.parentPath || rootCard.path
                      if (fallbackSource && actions && typeof actions.openPath === 'function') {
                        actions.openPath(fallbackSource)
                      } else {
                        openWork(entryOfNode(thumbNode))
                      }
                    } : undefined}
                    onDragStartWork={(event, row) => beginWorkDrag(event, entryOfNode(row && row.node), ui)}
                    onDragEndWork={() => endWorkDrag(ui)}
                    onClearDraft={(row) => {
                      if (clearWorkDraft && row && row.path) clearWorkDraft(row.path)
                    }}
                    onOpenChange={(isOpen) => {
                      setOpenRoot((prev) => {
                        if (isOpen) return rootCard.path
                        return prev === rootCard.path ? '' : prev
                      })
                    }}
                  >
                    <button
                      type="button"
                      className={thumbNode.path === selectedPath ? 'ofs-thumb is-on' : 'ofs-thumb'}
                      draggable
                      onPointerEnter={() => {
                        if (thumbNode.mediaType !== 'video') prefetchImageUrl(thumbNode.previewUrl || thumbNode.url)
                      }}
                      onFocus={() => {
                        if (thumbNode.mediaType !== 'video') prefetchImageUrl(thumbNode.previewUrl || thumbNode.url)
                      }}
                      onDragStart={(event) => beginWorkDrag(event, entryOfNode(thumbNode), ui)}
                      onDragEnd={() => endWorkDrag(ui)}
                      onClick={() => openWork(entryOfNode(thumbNode))}
                      title={[
                        thumbNode.prompt || rootCard.path,
                        thumbNode.item ? providerLabelOf(t, thumbNode.item.provider) : '',
                        modelMeta.full,
                      ].filter(Boolean).join(' · ')}
                    >
                      {thumbNode.mediaType === 'mesh3d' ? (
                        <span className="ofs-mesh3d-thumb">{thumbNode.previewUrl && mediaMounted ? <img src={thumbNode.previewUrl} alt={t('studio.mesh3d.convert')} loading="lazy" decoding="async" /> : <Icon name="cube" size={25} />}<span className="ofs-mesh3d-thumb-badge">3D</span></span>
                      ) : thumbNode.mediaType === 'video' ? (
                        mediaMounted ? (
                          <video
                            className="ofs-thumb-video"
                            src={`${thumbNode.url}#t=0.1`}
                            muted
                            playsInline
                            preload="metadata"
                            aria-label={thumbNode.prompt || thumbNode.file || t('studio.image.alt')}
                          />
                        ) : null
                      ) : mediaMounted ? (
                        <img
                          src={thumbNode.url}
                          alt={thumbNode.prompt || thumbNode.file || t('studio.image.alt')}
                          loading="lazy"
                          decoding="async"
                          fetchPriority={cardIndex >= 6 ? 'low' : undefined}
                          draggable={false}
                        />
                      ) : null}
                    </button>
                  </VersionPanel>
                </div>
                <span className="ofs-batch-meta">
                  {modelMeta.short ? <em title={modelMeta.full}>{modelMeta.short}</em> : <em />}
                  <span>{metaText}</span>
                </span>
              </div>
            )
          })}
        </div>

        <div
          className="ofs-roll-scrollbar"
          ref={scrollTrackRef}
          aria-hidden="true"
          onPointerDown={jumpScrollbar}
        >
          <span
            className="ofs-roll-scrollbar-thumb"
            ref={scrollThumbRef}
            onPointerDown={startScrollbarDrag}
            onPointerMove={moveScrollbarThumb}
            onPointerUp={endScrollbarDrag}
            onPointerCancel={endScrollbarDrag}
          />
        </div>
      </div>

      <div className="ofs-filmstrip-side">
        <button type="button" className="ofs-filmstrip-link" onClick={() => setView('gallery')}>
          <Icon name="images" size={15} />
          {t('studio.gallery.title')}
          <Icon name="chevronRight" size={13} />
        </button>
      </div>
    </footer>
  )
}
