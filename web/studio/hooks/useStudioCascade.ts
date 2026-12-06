import { useStageStore } from '../../stores/useStageStore.ts'

export interface ImagesRemovedEvent {
  removed?: string[]
  fallback?: unknown
  selectedRemoved?: boolean
}

export interface CascadeDeps {
  imageTool: {
    clearWorkDraft: (path: string) => void
    resetWorkspace: () => void
  }
  form: {
    origin?: { path?: string } | null
    forgetRemovedPaths: (paths: string[]) => void
    detachOrigin: () => void
    rebaseWorkspace: () => void
  }
  library: {
    selected?: unknown
  }
  chat: {
    rebaseWorkspace: (event: { previous?: string; current?: string }) => void
  }
  ui: {
    dismissHandoffReceipt?: () => void
    setQueueOpen: (open: boolean) => void
  }
  recallTarget: (target: unknown, options?: { notice?: boolean }) => void
  onResetWorkspaceExtras: () => void
}

/**
 * 作品删除与工作区热切换的级联清理纯编排，从 useStudio.js 拆出以便独立测试。
 */
export function applyImagesRemovedCascade(
  deps: {
    imageTool: Pick<CascadeDeps['imageTool'], 'clearWorkDraft'>
    form: Pick<CascadeDeps['form'], 'origin' | 'forgetRemovedPaths' | 'detachOrigin'>
    library: CascadeDeps['library']
    recallTarget: CascadeDeps['recallTarget']
  },
  event: ImagesRemovedEvent,
): void {
  const list = Array.isArray(event.removed) ? event.removed.filter(Boolean) : []
  if (list.length === 0) return
  for (const path of list) deps.imageTool.clearWorkDraft(path)
  const originRemoved = Boolean(deps.form.origin?.path && list.includes(deps.form.origin.path))
  deps.form.forgetRemovedPaths(list)
  if (!(event.selectedRemoved === true || originRemoved)) return
  const next = event.selectedRemoved === true ? event.fallback : deps.library.selected
  if (next) {
    deps.recallTarget(next, { notice: false })
    return
  }
  deps.form.detachOrigin()
  useStageStore.getState().selectWork(null)
}

export function applyWorkspaceChangedCascade(
  deps: {
    ui: CascadeDeps['ui']
    imageTool: Pick<CascadeDeps['imageTool'], 'resetWorkspace'>
    form: Pick<CascadeDeps['form'], 'rebaseWorkspace'>
    chat: CascadeDeps['chat']
    onResetWorkspaceExtras: CascadeDeps['onResetWorkspaceExtras']
  },
  event: { previous?: string; current?: string } | null | undefined,
): void {
  deps.ui.dismissHandoffReceipt?.()
  deps.onResetWorkspaceExtras()
  deps.imageTool.resetWorkspace()
  deps.form.rebaseWorkspace()
  deps.chat.rebaseWorkspace({ previous: event?.previous, current: event?.current })
  deps.ui.setQueueOpen(false)
  useStageStore.getState().reset()
}
