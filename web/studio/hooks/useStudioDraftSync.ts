/**
 * 多作品草稿合并、跨会话防抖持久化与新建画布完成后的自动回填绑定。
 */

import React from 'react'

import { formDraftSummaryOf, mergeWorkDrafts } from '../../logic/form.js'
import { iteratePatch } from '../../logic/generate.js'
import { workDraftSummary as lineageWorkDraftSummary } from '../../logic/lineage.js'
import { releaseStripDraftOf } from '../../logic/shotStrip.js'
import { writeStudioDrafts, writeStudioSession } from '../sessionSnapshot.js'
import { useShotStripStore } from '../../stores/useShotStripStore.ts'

export interface UseStudioDraftSyncDeps {
  t: (key: string, vars?: Record<string, unknown>) => string
  ui: any
  form: any
  chat: any
  library: any
  imageTool: any
  presets: any[]
  jobs: any[]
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
  jobs,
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

  // 新画布提交的草稿槽按 jobId 结算：完成清槽，失败 / 取消退回未提交草稿；
  // 用户在生成期间改写的新草稿与旧 jobId 不匹配，不会被旧任务误清或覆写。
  const settledJobsRef = React.useRef(new Set<string>())
  const settleCtxRef = React.useRef({ t, ui, form })
  settleCtxRef.current = { t, ui, form }
  const jobSignature = (Array.isArray(jobs) ? jobs : [])
    .map((job: any) => (job && job.id ? `${job.id}:${job.status}` : ''))
    .filter(Boolean)
    .join(',')
  React.useEffect(() => {
    void jobSignature
    const { t: translate, ui: currentUi, form: currentForm } = settleCtxRef.current
    const list = Array.isArray(jobs) ? jobs : []
    for (const job of list) {
      if (!job || typeof job.id !== 'string' || !job.id) continue
      const status = job.status
      if (status !== 'done' && status !== 'failed' && status !== 'cancelled') continue
      const key = `${job.id}:${status}`
      if (settledJobsRef.current.has(key)) continue
      const result = currentForm.settleSubmittedDraft?.(job.id, status)
      // 接力条草稿卡按自己的 jobId 独立结算，不依赖 blankDraft 是否仍指向同一任务：
      // 用户在视频生成期间另写新草稿覆盖 blankDraft 时，旧任务结束仍须解挂接力条卡片。
      const strip = useShotStripStore.getState()
      const stripDraft = strip.draft
      // 失败 / 取消把卡片钉住：切去看别的作品也不静默销毁，留给用户重试或手动收起。
      const released = releaseStripDraftOf(stripDraft, job.id, { pin: status !== 'done' })
      const stripChanged = released !== stripDraft
      if (stripChanged) strip.setDraft(released)
      if (!result && !stripChanged) continue
      settledJobsRef.current.add(key)
      if (result?.resumed) currentUi.showToast?.(translate('studio.toast.draftRestored'))
    }
  }, [jobSignature, jobs])

  // 宿主淘汰掉失败 / 取消的任务后（`/state` 里不再有它），草稿槽不该永远停在「生成中」：
  // 只解挂自己那份 jobId，卡片回到可编辑草稿，首帧与提示词都不丢。
  //
  // 必须「先见过它在途、再消失」才判定淘汰：提交后的首个 `/state` 可能还没带上这个任务，
  // 直接按缺失解挂会把刚提交的生成中卡片当场拆掉。
  const liveJobIdsRef = React.useRef(new Set<string>())
  React.useEffect(() => {
    const liveIds = new Set(
      (Array.isArray(jobs) ? jobs : []).map((job: any) => (job && job.id ? String(job.id) : '')).filter(Boolean),
    )
    const seen = liveJobIdsRef.current
    for (const id of liveIds) seen.add(id)
    const strip = useShotStripStore.getState()
    const stripDraft = strip.draft
    if (!stripDraft || !stripDraft.jobId) return
    if (liveIds.has(stripDraft.jobId)) return
    if (!seen.has(stripDraft.jobId)) return
    const released = releaseStripDraftOf(stripDraft, stripDraft.jobId, { pin: true })
    if (released !== stripDraft) strip.setDraft(released)
    settleCtxRef.current.form.settleSubmittedDraft?.(stripDraft.jobId, 'cancelled')
  }, [jobs])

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
