/**
 * 多作品草稿合并、跨会话防抖持久化与新建画布完成后的自动回填绑定。
 */

import React from 'react'

import { formDraftSummaryOf, mergeWorkDrafts } from '../../logic/form.js'
import { iteratePatch } from '../../logic/generate.js'
import { workDraftSummary as lineageWorkDraftSummary } from '../../logic/lineage.js'
import { writeStudioDrafts, writeStudioSession } from '../sessionSnapshot.js'

export interface UseStudioDraftSyncDeps {
  t: (key: string, vars?: Record<string, unknown>) => string
  ui: any
  form: any
  chat: any
  library: any
  imageTool: any
  presets: any[]
  entryByPath: (path: unknown) => any
}

export function useStudioDraftSync({
  t,
  ui,
  form,
  chat,
  library,
  imageTool,
  presets,
  entryByPath,
}: UseStudioDraftSyncDeps) {
  // 新建画布任务完成 → 舞台已选中新图，补上「左栏绑定」的最后一厘米。
  const completedRecallRef = React.useRef('')
  const recallCtxRef = React.useRef({ t, ui, form, library, presets, entryByPath })
  recallCtxRef.current = { t, ui, form, library, presets, entryByPath }
  React.useEffect(() => {
    void library.selected
    void form.dirty
    void form.draftEditing
    void form.origin
    const { t: translate, ui: currentUi, form: currentForm, library: currentLibrary, presets: currentPresets, entryByPath: lookupEntry } = recallCtxRef.current
    const pending = library.completedDraft
    if (!pending || !pending.jobId || !pending.path) return
    if (completedRecallRef.current === pending.jobId) return
    if (currentLibrary.selected?.image?.path !== pending.path) {
      currentLibrary.clearCompletedDraft?.()
      return
    }
    const entry = lookupEntry(pending.path)
    if (!entry) return
    completedRecallRef.current = pending.jobId
    currentLibrary.clearCompletedDraft?.()
    if (currentForm.dirty || currentForm.draftEditing) {
      currentUi.showToast(translate('studio.toast.resultKeptDraft'))
      return
    }
    if (currentForm.origin && currentForm.origin.path && currentForm.origin.path !== pending.path) return
    currentForm.applyRecall(iteratePatch(entry, currentForm.form, currentPresets, currentLibrary.items), entry)
  }, [library.completedDraft, library.selected, form.dirty, form.draftEditing, form.origin])

  const mergedWorkDrafts = React.useMemo(
    () => mergeWorkDrafts(imageTool.workDrafts, form.workFormDrafts),
    [imageTool.workDrafts, form.workFormDrafts],
  )

  const clearAnyWorkDraft = React.useCallback(
    (path: unknown) => {
      imageTool.clearWorkDraft(path)
      form.clearWorkDraft(path)
    },
    [form.clearWorkDraft, imageTool.clearWorkDraft],
  )

  const combinedWorkDraftSummary = React.useCallback(
    (value: any) => {
      const key =
        typeof value === 'string'
          ? value.trim()
          : value && value.image && typeof value.image.path === 'string'
            ? value.image.path.trim()
            : ''
      const toolSummary = imageTool.workDraftSummary(key)
      const formEntry = key && form.workFormDrafts ? form.workFormDrafts[key] || null : null
      if (!formEntry) return toolSummary
      const formSummary = formDraftSummaryOf(formEntry)
      if (!toolSummary || !toolSummary.active) return formSummary
      return lineageWorkDraftSummary(mergedWorkDrafts[key] || null)
    },
    [form.workFormDrafts, imageTool.workDraftSummary, mergedWorkDrafts],
  )

  // 跨侧栏切换持久化：400ms 防抖写 sessionStorage + localStorage，卸载时立即 flush。
  const draftPersistTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const draftPersistRef = React.useRef<(() => void) | null>(null)
  const persistCtxRef = React.useRef({ ui, form, chat, library, imageTool })
  persistCtxRef.current = { ui, form, chat, library, imageTool }
  React.useEffect(() => {
    void ui.view
    void ui.panelMode
    void library.workspaceMode
    void library.selectedPath
    void library.newDraftExplicit
    void library.newDraftJobId
    void form.form
    void form.cleanBaseline
    void form.origin
    void form.workFormDrafts
    void form.blankDraft
    void form.previousBlankDrafts
    void chat.draft
    void imageTool.workDrafts
    function persistDraftSnapshot() {
      const { ui: curUi, form: curForm, chat: curChat, library: curLib, imageTool: curTool } = persistCtxRef.current
      const draftSnapshot = {
        workspaceMode: curLib.workspaceMode,
        selectedPath: curLib.selectedPath,
        newDraftExplicit: curLib.newDraftExplicit,
        newDraftJobId: curLib.newDraftJobId,
        form: curForm.form,
        cleanBaseline: curForm.cleanBaseline,
        origin: curForm.origin,
        workFormDrafts: curForm.workFormDrafts,
        blankDraft: curForm.blankDraft,
        previousBlankDrafts: curForm.previousBlankDrafts,
      }
      writeStudioSession({
        ...draftSnapshot,
        view: curUi.view,
        panelMode: curUi.panelMode,
        chatDraft: curChat.draft,
        imageToolWorkDrafts: curTool.workDrafts,
      })
      writeStudioDrafts(draftSnapshot)
    }
    draftPersistRef.current = persistDraftSnapshot
    if (draftPersistTimerRef.current) clearTimeout(draftPersistTimerRef.current)
    draftPersistTimerRef.current = setTimeout(() => {
      draftPersistTimerRef.current = null
      persistDraftSnapshot()
    }, 400)
  }, [
    ui.view,
    ui.panelMode,
    library.workspaceMode,
    library.selectedPath,
    library.newDraftExplicit,
    library.newDraftJobId,
    form.form,
    form.cleanBaseline,
    form.origin,
    form.workFormDrafts,
    form.blankDraft,
    form.previousBlankDrafts,
    chat.draft,
    imageTool.workDrafts,
  ])

  React.useEffect(
    () => () => {
      if (draftPersistTimerRef.current) {
        clearTimeout(draftPersistTimerRef.current)
        draftPersistTimerRef.current = null
        draftPersistRef.current?.()
      }
    },
    [],
  )

  return {
    mergedWorkDrafts,
    clearAnyWorkDraft,
    combinedWorkDraftSummary,
  }
}
