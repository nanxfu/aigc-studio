/**
 * 工作台界面态域：视图 / 缩放 / 面板形态 / 折叠态 / Toast / 错误 / 剪贴板 /
 * 日志抽屉开关，以及页面隐藏期间的完成提醒。
 *
 * 只持有界面状态，不碰业务数据；error 只存 { code, message }，如何展示由组合层决定。
 */

import React from 'react'

import { useSaveUiStateMutation, useUiStateQuery } from '../../query/useWorkspaceQueries.ts'
import { useUiStore } from '../../stores/useUiStore.ts'
import { useStudioHostState } from '../HostStateContext.tsx'
import { KAGGLE_INSTALL_COMMAND } from '../../logic/guidance.js'
import { completionNotice, isCompletion, stripNoticePrefix } from '../../logic/notice.js'
import { buildUiStatePatch } from '../../logic/uiState.js'

/** 单调递增的 Toast 编号，避免同一毫秒连续提示发生 id 碰撞。 */
let nextToastId = 0
/** 单调递增的本地错误编号，保证每次 ui.fail 都生成独立键，不被旧关闭记录屏蔽。 */
let nextErrorId = 0

/** 已关闭指引键的会话级缓存键与保留上限（跨 HMR / 重载保留「已关闭」状态）。 */
export const DISMISSED_GUIDANCE_STORAGE_KEY = 'our-imagen.studio.dismissed.v1'
const MAX_DISMISSED_GUIDANCE_KEYS = 32

function dismissedStorageOf() {
  try {
    if (typeof window !== 'undefined' && window && window.sessionStorage)
      return window.sessionStorage
  } catch {
    // 隐私模式或受限上下文静默退化为仅内存记录。
  }
  return null
}

function readDismissedGuidanceKeys() {
  const storage = dismissedStorageOf()
  if (!storage || typeof storage.getItem !== 'function') return []
  try {
    const raw = storage.getItem(DISMISSED_GUIDANCE_STORAGE_KEY)
    if (!raw || typeof raw !== 'string') return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item) => typeof item === 'string' && item && !item.startsWith('local:'))
      .slice(-MAX_DISMISSED_GUIDANCE_KEYS)
  } catch {
    return []
  }
}

function writeDismissedGuidanceKeys(keys) {
  const storage = dismissedStorageOf()
  if (!storage || typeof storage.setItem !== 'function') return
  const persisted = Array.isArray(keys)
    ? keys
        .filter((item) => typeof item === 'string' && item && !item.startsWith('local:'))
        .slice(-MAX_DISMISSED_GUIDANCE_KEYS)
    : []
  try {
    if (persisted.length === 0 && typeof storage.removeItem === 'function') {
      storage.removeItem(DISMISSED_GUIDANCE_STORAGE_KEY)
    } else {
      storage.setItem(DISMISSED_GUIDANCE_STORAGE_KEY, JSON.stringify(persisted))
    }
  } catch {
    // 存储配额或写保护失败不影响本地状态更新。
  }
}

export function useStudioUi({
  t,
  initialView,
  initialPanelMode,
  initialCompareOpen = false,
  initialQueueOpen = false,
}) {
  // props 指定的初始视图 / 面板只影响首次挂载（预览与测试）。
  // 在渲染期同步校准一次，避免首帧先渲染 store 里的旧值再跳变。
  const initialAppliedRef = React.useRef(false)
  if (!initialAppliedRef.current) {
    initialAppliedRef.current = true
    const initial = useUiStore.getState()
    if (initial.view !== initialView) initial.setView(initialView)
    if (initial.panelMode !== initialPanelMode) initial.setPanelMode(initialPanelMode)
    if (initialCompareOpen && !initial.compareOpen) initial.setCompareOpen(true)
    if (initialQueueOpen && !initial.queueOpen) initial.setQueueOpen(true)
  }

  // 界面态的单一事实来源：视图、面板、抽屉、提示与错误全部落在 useUiStore。
  const view = useUiStore((state) => state.view)
  const setView = useUiStore((state) => state.setView)
  const panelMode = useUiStore((state) => state.panelMode)
  const setPanelMode = useUiStore((state) => state.setPanelMode)
  const advancedOpen = useUiStore((state) => state.advancedOpen)
  const negativeOpen = useUiStore((state) => state.negativeOpen)
  const setNegativeOpen = useUiStore((state) => state.setNegativeOpen)
  const error = useUiStore((state) => state.error)
  const storeSetError = useUiStore((state) => state.setError)
  const dismissedKeys = useUiStore((state) => state.guidanceDismissedIds)
  const storeDismissGuidance = useUiStore((state) => state.dismissGuidance)
  const storeSetGuidanceDismissed = useUiStore((state) => state.setGuidanceDismissed)
  const toast = useUiStore((state) => state.toast)
  const storeShowToast = useUiStore((state) => state.showToast)
  const storeDismissToast = useUiStore((state) => state.dismissToast)
  const handoffReceipt = useUiStore((state) => state.handoffReceipt)
  const storeSetHandoffReceipt = useUiStore((state) => state.setHandoffReceipt)
  const zoom = useUiStore((state) => state.zoomOpen)
  const storeSetZoom = useUiStore((state) => state.setZoomOpen)
  const queueOpen = useUiStore((state) => state.queueOpen)
  const storeSetQueueOpen = useUiStore((state) => state.setQueueOpen)
  const modelPickerRequest = useUiStore((state) => state.modelPickerRequest)
  const storeSetModelPickerRequest = useUiStore((state) => state.setModelPickerRequest)
  const compareOpen = useUiStore((state) => state.compareOpen)
  const storeSetCompareOpen = useUiStore((state) => state.setCompareOpen)
  const draggingWork = useUiStore((state) => state.draggingWork)
  const storeSetDraggingWork = useUiStore((state) => state.setDraggingWork)
  const logsOpen = useUiStore((state) => state.logsOpen)
  const storeSetLogsOpen = useUiStore((state) => state.setLogsOpen)
  const settingsOpen = useUiStore((state) => state.settingsOpen)
  const settingsTab = useUiStore((state) => state.settingsTab)
  const settingsTarget = useUiStore((state) => state.settingsTarget)
  const storeOpenSettings = useUiStore((state) => state.openSettings)
  const storeCloseSettings = useUiStore((state) => state.closeSettings)
  const promptCompareOpen = useUiStore((state) => state.promptCompareOpen)
  const storeSetPromptCompareOpen = useUiStore((state) => state.setPromptCompareOpen)
  const feedbackOpen = useUiStore((state) => state.feedbackOpen)
  const feedbackContext = useUiStore((state) => state.feedbackContext)
  const storeOpenFeedback = useUiStore((state) => state.openFeedback)
  const storeCloseFeedback = useUiStore((state) => state.closeFeedback)

  const dismissed = dismissedKeys[dismissedKeys.length - 1] || ''

  React.useEffect(() => {
    const restored = readDismissedGuidanceKeys()
    if (restored.length > 0) storeSetGuidanceDismissed(restored)
  }, [storeSetGuidanceDismissed])

  React.useEffect(() => {
    if (!handoffReceipt) return undefined
    const timer = setTimeout(() => storeSetHandoffReceipt(null), 6500)
    return () => clearTimeout(timer)
  }, [handoffReceipt, storeSetHandoffReceipt])
  // 打开日志抽屉前的焦点位置：关闭后还回去（通常是顶栏算力按钮）。
  const logsReturnRef = React.useRef(null)
  const settingsReturnRef = React.useRef(null)
  const promptCompareReturnRef = React.useRef(null)
  const feedbackReturnRef = React.useRef(null)
  const advancedOpenRef = React.useRef(advancedOpen)
  advancedOpenRef.current = advancedOpen

  function setZoom(next) {
    storeSetZoom(typeof next === 'function' ? next(useUiStore.getState().zoomOpen) : next)
  }

  function setQueueOpen(next) {
    storeSetQueueOpen(typeof next === 'function' ? next(useUiStore.getState().queueOpen) : next)
  }

  function setCompareOpen(next) {
    storeSetCompareOpen(typeof next === 'function' ? next(useUiStore.getState().compareOpen) : next)
  }

  function setDraggingWork(next) {
    storeSetDraggingWork(next)
  }

  function setError(next) {
    storeSetError(next)
  }

  function setAdvancedOpen(next) {
    useUiStore.setState({
      advancedOpen: typeof next === 'function' ? next(useUiStore.getState().advancedOpen) : next,
    })
  }

  /**
   * @param {string} text
   * @param {string | { tone?: string, action?: { label: string, onClick: () => void } | null, durationMs?: number }} [toneOrOptions]
   */
  function showToast(text, toneOrOptions) {
    nextToastId += 1
    const opts =
      toneOrOptions && typeof toneOrOptions === 'object'
        ? toneOrOptions
        : { tone: toneOrOptions || 'neutral' }
    const tone = ['success', 'error'].includes(opts.tone) ? opts.tone : 'neutral'
    const action =
      opts.action &&
      typeof opts.action.label === 'string' &&
      typeof opts.action.onClick === 'function'
        ? { label: opts.action.label, onClick: opts.action.onClick }
        : null
    const durationMs =
      typeof opts.durationMs === 'number' && opts.durationMs > 0
        ? opts.durationMs
        : action
          ? 5200
          : 2600
    storeShowToast({ text, id: nextToastId, tone, action, durationMs })
  }

  function dismissToast() {
    storeDismissToast()
  }

  // 界面态只是体验优化：Query 读一次，读失败静默回落默认值（收起），不弹错误提示。
  const uiState = useUiStateQuery()
  const saveUiStateMutation = useSaveUiStateMutation()
  React.useEffect(() => {
    const saved = uiState.data
    if (!saved) return
    advancedOpenRef.current = saved.advancedOpen
    useUiStore.setState({ advancedOpen: saved.advancedOpen })
  }, [uiState.data])

  /**
   * 展开 / 收起「高级设置」：先更新本地状态，再 fire-and-forget 保存。
   * 保存失败不回滚、不提示——界面态丢失不影响出图。
   */
  function toggleAdvancedOpen() {
    setAdvancedOpen((prev) => !prev)
    const next = !advancedOpenRef.current
    advancedOpenRef.current = next
    saveUiStateMutation.mutate(buildUiStatePatch({ advancedOpen: next }))
  }

  // 新的本地错误出现时，附带递增序号，确保不会被之前收起的旧错误键屏蔽。
  function fail(code, message) {
    nextErrorId += 1
    storeSetError({ code, message: message ?? '', id: nextErrorId })
  }

  function isGuidanceDismissed(guidanceKey) {
    return Boolean(guidanceKey && dismissedKeys.includes(guidanceKey))
  }

  /** 收起指引卡：记录唯一键（非 local 键同步写入 sessionStorage），避免热更新或轮询反复弹出。 */
  function dismissGuidance(guidanceKey) {
    if (guidanceKey) {
      const prev = useUiStore.getState().guidanceDismissedIds
      if (!prev.includes(guidanceKey)) {
        const next = [...prev, guidanceKey].slice(-MAX_DISMISSED_GUIDANCE_KEYS)
        writeDismissedGuidanceKeys(next)
        useUiStore.setState({ guidanceDismissedIds: next })
      }
    }
    storeDismissGuidance(guidanceKey)
  }

  // Toast 定时消失；卸载时清理定时器，回调不会在卸载后执行。
  React.useEffect(() => {
    if (!toast) return undefined
    const delay =
      typeof toast.durationMs === 'number' && toast.durationMs > 0 ? toast.durationMs : 2600
    const timer = setTimeout(() => storeDismissToast(), delay)
    return () => clearTimeout(timer)
  }, [toast, storeDismissToast])

  // 拖拽兜底清理：若源缩略图在拖拽途中卸载、释放到窗口外或按 Esc 取消，确保高亮态复位。
  const isDraggingWork = Boolean(draggingWork)
  React.useEffect(() => {
    if (!isDraggingWork) return undefined
    const clear = () => storeSetDraggingWork(null)
    const doc = typeof document === 'undefined' ? null : document
    const win = typeof window === 'undefined' ? null : window
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('dragend', clear)
      doc.addEventListener('drop', clear)
    }
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('blur', clear)
    }
    return () => {
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('dragend', clear)
        doc.removeEventListener('drop', clear)
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('blur', clear)
      }
    }
  }, [isDraggingWork, storeSetDraggingWork])

  async function copyText(text, okKey) {
    const value = String(text ?? '').trim()
    if (!value) return
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(value)
        showToast(t(okKey))
        return
      }
    } catch {
      // 非安全上下文或不给权限：退化为提示用户手动复制
    }
    showToast(value)
  }

  function copyPath(value) {
    return copyText(value, 'studio.toast.copied')
  }

  function copyInstallCommand() {
    return copyText(KAGGLE_INSTALL_COMMAND, 'studio.guidance.cli.copied')
  }

  /** 打开日志抽屉：记下触发按钮，关闭后把焦点还回去。 */
  function openLogs(trigger) {
    logsReturnRef.current = trigger || document.activeElement || null
    storeSetLogsOpen(true)
  }

  function closeLogs() {
    storeSetLogsOpen(false)
    const target = logsReturnRef.current
    logsReturnRef.current = null
    // 触发按钮可能已经随弹层卸载（isConnected 为 false），此时不强行聚焦。
    if (target && typeof target.focus === 'function' && target.isConnected !== false) target.focus()
  }

  /** 打开运行设置抽屉：记下触发元素，关闭后把焦点还回去。tab 可选，默认「创作助手」。 */
  /**
   * @param {EventTarget | null} [trigger]
   * @param {string} [tab]
   * @param {{ provider?: string } | null} [target]
   */
  function openSettings(trigger, tab, target = null) {
    settingsReturnRef.current = trigger || document.activeElement || null
    storeOpenSettings(
      ['compute', 'appearance', 'local-models', 'update'].includes(tab) ? tab : 'assistant',
      target && typeof target === 'object' ? target : null,
    )
  }

  function closeSettings() {
    storeCloseSettings()
    const target = settingsReturnRef.current
    settingsReturnRef.current = null
    if (target && typeof target.focus === 'function' && target.isConnected !== false) target.focus()
  }

  /** 打开提示词双栏对比编辑弹窗。 */
  function openPromptCompare(trigger) {
    promptCompareReturnRef.current =
      trigger || (typeof document !== 'undefined' ? document.activeElement : null)
    storeSetPromptCompareOpen(true)
  }

  function closePromptCompare() {
    storeSetPromptCompareOpen(false)
    const target = promptCompareReturnRef.current
    promptCompareReturnRef.current = null
    if (target && typeof target.focus === 'function' && target.isConnected !== false) target.focus()
  }

  /** 打开用户反馈弹窗：记下触发元素，关闭后把焦点还回去。 */
  /**
   * @param {EventTarget | null} [trigger]
   * @param {import('../../stores/useUiStore.ts').FeedbackContext | null} [context]
   */
  function openFeedback(trigger, context = null) {
    feedbackReturnRef.current =
      trigger || (typeof document !== 'undefined' ? document.activeElement : null)
    storeOpenFeedback(context && typeof context === 'object' ? context : null)
  }

  function closeFeedback() {
    storeCloseFeedback()
    const target = feedbackReturnRef.current
    feedbackReturnRef.current = null
    if (target && typeof target.focus === 'function' && target.isConnected !== false) target.focus()
  }

  return {
    view,
    setView,
    zoom,
    setZoom,
    compareOpen,
    setCompareOpen,
    draggingWork,
    setDraggingWork,
    panelMode,
    setPanelMode,
    queueOpen,
    setQueueOpen,
    modelPickerRequest,
    openModelPicker: (presetId, variantId) =>
      storeSetModelPickerRequest({ presetId, ...(variantId !== undefined ? { variantId } : {}) }),
    clearModelPickerRequest: () => storeSetModelPickerRequest(null),
    advancedOpen,
    // setAdvancedOpen 只给预览 / 测试直接注入折叠态；业务路径请用 toggleAdvancedOpen（会持久化）。
    setAdvancedOpen,
    toggleAdvancedOpen,
    negativeOpen,
    setNegativeOpen,
    toast,
    handoffReceipt,
    showHandoffReceipt: (receipt) => storeSetHandoffReceipt({ ...receipt, id: ++nextToastId }),
    dismissHandoffReceipt: () => storeSetHandoffReceipt(null),
    error,
    setError,
    dismissed,
    isGuidanceDismissed,
    showToast,
    dismissToast,
    fail,
    dismissGuidance,
    copyText,
    copyPath,
    copyInstallCommand,
    logsOpen,
    openLogs,
    closeLogs,
    settingsOpen,
    settingsTab,
    settingsTarget,
    openSettings,
    closeSettings,
    promptCompareOpen,
    openPromptCompare,
    closePromptCompare,
    feedbackOpen,
    feedbackContext,
    openFeedback,
    closeFeedback,
  }
}

/**
 * 完成提醒：页面隐藏期间任务完成 → 标签页标题加「● 生成完成 · 」前缀；
 * 回到页面时恢复原标题并 toast 一次。首次挂载只记录基线，不提示。
 *
 * 宿主状态轮询在页面隐藏时会暂停，所以这里在「有进行中任务且页面隐藏」时
 * 用同样的活跃轮询间隔补一条轻量 /state 请求，才能及时改标题。
 */
export function useCompletionNotice({ t, ui, job, activeJob }) {
  // The shared host-state store remains the single /api/state poller. This
  // subscription only asks it to keep running while the tab is hidden so the
  // title / completion toast can observe a terminal job.
  const host = useStudioHostState({ background: true })
  const latestJob = host.state ? host.state.lastJob || null : job
  // undefined = 还没挂载过；null = 已知的「无任务」快照。
  const previousRef = React.useRef(undefined)
  const pendingRef = React.useRef(false)
  const hiddenJobRef = React.useRef(null)
  const returningRef = React.useRef(null)
  const tRef = React.useRef(t)
  const uiRef = React.useRef(ui)
  tRef.current = t
  uiRef.current = ui

  const judge = React.useCallback((nextJob) => {
    const previous = previousRef.current
    previousRef.current = nextJob || null
    if (previous === undefined) return
    const decision = completionNotice({
      previous,
      next: nextJob,
      hidden: Boolean(document.hidden),
      title: document.title,
    })
    if (decision.notify) {
      pendingRef.current = true
      document.title = decision.title
      return
    }
    if (!decision.completed) return
    // 隐藏期间完成、但没赶上标题前缀（例如隐藏轮询失败）：回到页面后补一次 toast。
    if (returningRef.current && isCompletion(returningRef.current, nextJob)) {
      returningRef.current = null
      uiRef.current.showToast(tRef.current('studio.toast.generationDone'), 'success')
    }
  }, [])

  // 常规轮询带来的任务快照变化。
  const latestJobRef = React.useRef(latestJob)
  latestJobRef.current = latestJob
  const latestJobId = latestJob ? latestJob.id : undefined
  const latestJobStatus = latestJob ? latestJob.status : undefined
  const latestJobFinishedAt = latestJob ? (latestJob.finishedAt ?? '') : undefined
  React.useEffect(() => {
    void latestJobId
    void latestJobStatus
    void latestJobFinishedAt
    judge(latestJobRef.current)
  }, [judge, latestJobId, latestJobStatus, latestJobFinishedAt])

  // 可见性切换：共享 store 在后台继续拉取；这里只负责标题与提示收尾。
  const activeJobId = activeJob ? activeJob.id : undefined
  const hasActiveJobRef = React.useRef(Boolean(activeJob))
  hasActiveJobRef.current = Boolean(activeJob)
  React.useEffect(() => {
    void activeJobId
    function rememberHidden() {
      hiddenJobRef.current = previousRef.current ?? null
    }

    function onVisibility() {
      if (document.hidden) {
        rememberHidden()
        if (hasActiveJobRef.current) host.refresh()
        return
      }
      const hiddenJob = hiddenJobRef.current
      hiddenJobRef.current = null
      if (pendingRef.current) {
        pendingRef.current = false
        returningRef.current = null
        document.title = stripNoticePrefix(document.title)
        uiRef.current.showToast(tRef.current('studio.toast.generationDone'), 'success')
        return
      }
      if (hiddenJob) returningRef.current = hiddenJob
    }

    document.addEventListener('visibilitychange', onVisibility)
    // 挂载时页面已在后台（例如从后台标签打开）也按隐藏处理，开始补轮询。
    if (document.hidden && hasActiveJobRef.current) {
      rememberHidden()
      host.refresh()
    }
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [activeJobId, host.refresh])
}
