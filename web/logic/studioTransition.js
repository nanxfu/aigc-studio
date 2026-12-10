/**
 * 创作主循环的纯逻辑状态机（PR 3C Phase 1）。
 *
 * 将 `useStudioForm` 中最易出现语义漂移的持久化恢复与草稿状态流转收口为无 React /
 * DOM / storage 依赖的纯函数，所有状态转换均接收不可变快照：
 *   `{ form, cleanBaseline, origin, workFormDrafts, blankDraft }`
 * 并返回 `{ state, ... }`，由 hook 层 `commitFormState()` 一次性同步 state 与 ref。
 */

import { controlFeatureEnabled, controlStateOf } from './control.js'
import {
  creativeSnapshotOf,
  formDraftChangesOf,
  formSnapshotOf,
  hasBlankDraftContent,
  isExecutionOnlyChange,
  isFormDirty,
  lruWorkFormDrafts,
  newCreationPatch,
  originalPatchOf,
  parkDraftOf,
} from './form.js'
import { applyNegativePatch } from './prompt.js'
import { referenceListOf } from './reference.js'

/** 总闸关闭时净化一份持久化表单：控制槽清空，且不再算作草稿内容。 */
export function sanitizePersistedForm(value) {
  if (!value || typeof value !== 'object' || controlFeatureEnabled()) return value
  return { ...value, control: null }
}

export function sanitizeBlankDraft(entry) {
  if (!entry || typeof entry !== 'object' || !entry.form) return entry
  return { ...entry, form: sanitizePersistedForm(entry.form) }
}

/**
 * 从持久化快照恢复创作表单、作品草稿表与空白画布草稿。
 * 显式传入 `initialPrompt` 时跳过持久化恢复，直接以干净初始表单起步。
 */
export function restoreStudioFormSession({ saved = null, initialPrompt = '', emptyForm }) {
  const persisted = !initialPrompt && saved && typeof saved === 'object' ? saved : null
  const form = persisted && persisted.form && typeof persisted.form === 'object'
    ? sanitizePersistedForm({ ...emptyForm, ...persisted.form })
    : { ...emptyForm, prompt: initialPrompt }

  const cleanBaseline = persisted && typeof persisted.cleanBaseline === 'string'
    ? persisted.cleanBaseline
    : ''
  const origin = persisted && persisted.origin && typeof persisted.origin === 'object'
    ? persisted.origin
    : null

  const workFormDrafts = persisted && persisted.workFormDrafts && typeof persisted.workFormDrafts === 'object'
    ? lruWorkFormDrafts(Object.fromEntries(
        Object.entries(persisted.workFormDrafts).map(([key, entry]) => [
          key,
          entry && typeof entry === 'object' ? { ...entry, form: sanitizePersistedForm(entry.form) } : entry,
        ]),
      ))
    : {}

  const savedFormClean = Boolean(
    persisted
    && typeof persisted.cleanBaseline === 'string'
    && persisted.cleanBaseline
    && !isFormDirty(persisted.form, persisted.cleanBaseline),
  )

  const blankDraft = persisted && hasBlankDraftContent(persisted?.blankDraft?.form)
    && formSnapshotOf(persisted.blankDraft.form) !== persisted.blankDraft.baseline
    && !isExecutionOnlyChange(persisted.blankDraft.form, persisted.blankDraft.baseline)
    && !(!persisted.origin && savedFormClean
      && creativeSnapshotOf(persisted.blankDraft.form) === creativeSnapshotOf(persisted.form))
    && !(!persisted.origin && persisted.blankDraft.editing === true
      && formSnapshotOf(persisted.blankDraft.form) === persisted.cleanBaseline
      && formSnapshotOf(persisted.blankDraft.form) === formSnapshotOf(persisted.form))
    ? sanitizeBlankDraft(persisted.blankDraft)
    : null

  // 会话快照里的在途任务不跨进程延续：恢复时解挂 jobId，草稿回到可编辑态；
  // 同时按恢复的表单重算内容指纹，任务失败时「内容是否被改写」的判断才有依据。
  if (blankDraft?.pendingJobId) {
    blankDraft.pendingJobId = undefined
    blankDraft.pendingSnapshot = undefined
  }

  // 旧快照里的 `previousBlankDrafts` 历史栈已退役：读取时直接忽略，不再恢复。
  return {
    form,
    cleanBaseline,
    origin,
    workFormDrafts,
    blankDraft,
  }
}

/** 替换当前空白草稿槽；单槽覆盖，不再保留历史副本。 */
export function replaceBlankDraftState(state, entry) {
  let nextBlank = hasBlankDraftContent(entry?.form) ? entry : null
  // 内容已被改写（用户另起新草稿）就解挂旧任务：在途 job 的结算不能落到这份新草稿上。
  if (
    nextBlank
    && nextBlank.pendingJobId
    && nextBlank.pendingSnapshot
    && creativeSnapshotOf(nextBlank.form) !== nextBlank.pendingSnapshot
  ) {
    nextBlank = { ...nextBlank, pendingJobId: undefined, pendingSnapshot: undefined }
  }
  if (state.blankDraft === nextBlank) return state
  return { ...state, blankDraft: nextBlank }
}

/**
 * 托管当前未提交修改：
 *  - 来自作品时写入 `workFormDrafts[origin.path]`（LRU）；
 *  - 空白新建画布时写入唯一的 `blankDraft`：新内容直接覆盖旧内容，不堆历史草稿。
 */
export function parkDraftTransition(state, { now = Date.now() } = {}) {
  const currentOrigin = state.origin
  const baseline = state.cleanBaseline
  const isDirty = isFormDirty(state.form, baseline)
  if (currentOrigin && currentOrigin.path) {
    if (!isDirty) {
      return { state, parked: state.workFormDrafts[currentOrigin.path] || null }
    }
    const nextEntry = {
      source: currentOrigin,
      form: state.form,
      baseline,
      changed: formDraftChangesOf(state.form, baseline),
      lastTouchedAt: now,
    }
    const nextDrafts = lruWorkFormDrafts({
      ...state.workFormDrafts,
      [currentOrigin.path]: nextEntry,
    })
    return {
      state: { ...state, workFormDrafts: nextDrafts },
      parked: nextEntry,
    }
  }
  const prevBlank = state.blankDraft
  const editing = Boolean(prevBlank && prevBlank.editing === true)
  if (!hasBlankDraftContent(state.form)) {
    if (editing) {
      return { state: replaceBlankDraftState(state, null), parked: null }
    }
    return { state, parked: prevBlank }
  }
  if (!isDirty && !editing) return { state, parked: prevBlank }
  // 提交中的草稿只有在「仍在编辑同一份内容」时才保留任务标记；用户已经离开去写
  // 新草稿时必须解挂，否则旧任务结束会按 pendingJobId 结算到这份新草稿上。
  const keepPending = Boolean(
    prevBlank
    && prevBlank.pendingJobId
    && prevBlank.editing === true
    && creativeSnapshotOf(prevBlank.form) === creativeSnapshotOf(state.form),
  )
  const nextBlank = {
    ...parkDraftOf(prevBlank, null, state.form),
    baseline: baseline || (prevBlank && prevBlank.baseline) || '',
    ...(keepPending
      ? { pendingJobId: prevBlank.pendingJobId, pendingSnapshot: prevBlank.pendingSnapshot }
      : { pendingJobId: undefined, pendingSnapshot: undefined }),
  }
  return { state: replaceBlankDraftState(state, nextBlank), parked: nextBlank }
}

/** 点最左端新建画布卡：托管当前作品草稿，恢复空白草稿或升格当前脏空白画布为编辑态。 */
export function openDraftTransition(state, { activePreset = null, now = Date.now() } = {}) {
  let nextState = state
  if (nextState.origin && nextState.origin.path && isFormDirty(nextState.form, nextState.cleanBaseline)) {
    nextState = parkDraftTransition(nextState, { now }).state
  }
  const prevBlank = nextState.blankDraft
  if (prevBlank && prevBlank.form) {
    const fallbackBaseline = formSnapshotOf(
      applyNegativePatch(prevBlank.form, newCreationPatch(prevBlank.form, activePreset)),
    )
    const baseline = typeof prevBlank.baseline === 'string' && prevBlank.baseline
      ? prevBlank.baseline
      : fallbackBaseline
    const nextBlank = { ...prevBlank, editing: true }
    nextState = replaceBlankDraftState({
      ...nextState,
      form: prevBlank.form,
      cleanBaseline: baseline,
      origin: null,
    }, nextBlank)
    return { state: nextState, opened: true }
  }
  if (!nextState.origin && hasBlankDraftContent(nextState.form) && isFormDirty(nextState.form, nextState.cleanBaseline)) {
    const nextBlank = {
      ...parkDraftOf(null, null, nextState.form),
      baseline: nextState.cleanBaseline,
      editing: true,
    }
    return { state: replaceBlankDraftState(nextState, nextBlank), opened: true }
  }
  return { state: nextState, opened: false }
}

/** 放弃当前保存槽里的空白草稿（提交中的草稿不接受静默丢弃）。 */
export function discardBlankDraftTransition(state) {
  const current = state.blankDraft
  if (!current || current.pendingJobId || !hasBlankDraftContent(current.form)) {
    return { state, discarded: false }
  }
  return { state: { ...state, blankDraft: null }, discarded: true }
}

/**
 * 回到已保存的新画布草稿（接力条卡片 / 入口卡）：把草稿内容装回表单并进入编辑态。
 *
 * 保留 `pendingJobId`：生成中的草稿仍然属于那份在途任务，结算逻辑继续按它对齐。
 */
export function reopenBlankDraftTransition(state) {
  const current = state.blankDraft
  if (!current || !current.form) return { state, opened: false }
  // 在途草稿属于已经提交的那次生成：重开时表单应与提交内容一致（干净），
  // 而不是带着「提交前基线」重新变成未提交修改。
  const baseline = current.pendingJobId
    ? formSnapshotOf(current.form)
    : (typeof current.baseline === 'string' && current.baseline
        ? current.baseline
        : formSnapshotOf(current.form))
  return {
    state: {
      ...state,
      form: current.form,
      cleanBaseline: baseline,
      origin: null,
      blankDraft: { ...current, editing: true },
    },
    opened: true,
  }
}

/** 提交成功后清空当前焦点的草稿槽。 */
export function clearDraftTransition(state) {
  let nextWorkDrafts = state.workFormDrafts
  let nextBlank = state.blankDraft
  let changed = false

  const currentOrigin = state.origin
  if (currentOrigin && currentOrigin.path && nextWorkDrafts[currentOrigin.path]) {
    nextWorkDrafts = { ...nextWorkDrafts }
    delete nextWorkDrafts[currentOrigin.path]
    changed = true
  }

  // 只清「这次提交自己那一份」：从作品提交时，画布上另一份新草稿必须原样保留。
  const sameAsSubmitted = Boolean(
    nextBlank
    && nextBlank.form
    && !state.origin
    && creativeSnapshotOf(nextBlank.form) === creativeSnapshotOf(state.form),
  )
  if (nextBlank && !nextBlank.pendingJobId && ((nextBlank.editing === true && !state.origin) || sameAsSubmitted)) {
    nextBlank = null
    changed = true
  }

  if (!changed) return { state, changed: false }
  return {
    state: {
      ...state,
      workFormDrafts: nextWorkDrafts,
      blankDraft: nextBlank,
    },
    changed: true,
  }
}

/**
 * 新画布提交：把这次提交的内容记成带 `pendingJobId` 的草稿槽。
 *
 * 保留提交前的基线（`baseline`）与提交内容指纹（`pendingSnapshot`）：
 * 任务失败时据此把表单重新标成未提交修改；任务完成时据此只清自己那一份草稿。
 */
export function markBlankDraftSubmittedTransition(state, { jobId, submittedForm, priorBaseline = '' } = {}) {
  const id = typeof jobId === 'string' ? jobId.trim() : ''
  const shape = submittedForm && typeof submittedForm === 'object' ? submittedForm : state.form
  if (!id || !shape) return { state, changed: false }
  const entry = {
    source: null,
    form: shape,
    baseline: typeof priorBaseline === 'string' ? priorBaseline : '',
    editing: true,
    pendingJobId: id,
    pendingSnapshot: creativeSnapshotOf(shape),
  }
  return { state: { ...state, blankDraft: entry }, entry }
}

/**
 * 结算一份新画布提交草稿。
 *
 * 必须严格匹配 `blankDraft.pendingJobId === jobId`：用户在生成期间覆盖写了新草稿时，
 * 旧任务结束绝不能清掉或覆写新草稿。
 */
export function settleBlankDraftJobTransition(state, { jobId, status } = {}) {
  const id = typeof jobId === 'string' ? jobId.trim() : ''
  const current = state.blankDraft
  if (!id || !current || current.pendingJobId !== id) return { state, settled: false, resumed: false }
  if (status === 'done') {
    // 只有表单仍是这次提交的内容时才把干净基准推进到提交内容；用户已改写的新草稿
    // 保留自己的脏状态，不被旧任务的成功结算洗白。
    const unchanged = !current.pendingSnapshot
      || creativeSnapshotOf(state.form) === current.pendingSnapshot
    if (!unchanged) {
      return {
        state: {
          ...state,
          blankDraft: {
            ...current,
            pendingJobId: undefined,
            pendingSnapshot: undefined,
          },
        },
        settled: true,
        resumed: false,
      }
    }
    return {
      state: {
        ...state,
        blankDraft: null,
        cleanBaseline: formSnapshotOf(state.form),
      },
      settled: true,
      resumed: false,
    }
  }
  if (status !== 'failed' && status !== 'cancelled') return { state, settled: false, resumed: false }
  const unchanged = !current.pendingSnapshot
    || creativeSnapshotOf(state.form) === current.pendingSnapshot
  const nextBlank = unchanged
    ? { ...current, editing: true, pendingJobId: undefined, pendingSnapshot: undefined }
    : { ...current, pendingJobId: undefined, pendingSnapshot: undefined }
  // 提交前基线缺失时按「同一份内容的新画布」重算，保证表单真的变回未提交状态。
  const fallbackBaseline = formSnapshotOf(
    applyNegativePatch(current.form, newCreationPatch(current.form, null)),
  )
  const nextState = {
    ...state,
    blankDraft: nextBlank,
    ...(unchanged
      ? { cleanBaseline: current.baseline || fallbackBaseline }
      : {}),
  }
  return { state: nextState, settled: true, resumed: unchanged }
}

/**
 * 组装「还原来源作品」补丁：保留作品原本的参考图 / 视频首尾帧与控制图，
 * 仅在来源作品本身没有记录时回落到空槽，避免把原图自带的首帧图一并清空。
 */
function restoredPatchOf(source) {
  const patch = originalPatchOf(source)
  if (!patch) return null
  const references = Object.hasOwn(patch, 'references')
    ? referenceListOf(patch.references)
    : []
  const control = controlFeatureEnabled() && Object.hasOwn(patch, 'control')
    ? controlStateOf(patch.control)
    : null
  return { ...patch, references, control }
}

/** 按路径清空某张作品的左栏表单草稿；若当前正编辑该作品且有改动，同步还原到原始参数。 */
export function clearWorkDraftTransition(state, path) {
  const key = typeof path === 'string' ? path.trim() : ''
  if (!key) return { state, cleared: false }
  let nextState = state
  const hadStored = Boolean(nextState.workFormDrafts[key])
  if (hadStored) {
    const nextDrafts = { ...nextState.workFormDrafts }
    delete nextDrafts[key]
    nextState = { ...nextState, workFormDrafts: nextDrafts }
  }
  const currentOrigin = nextState.origin
  if (currentOrigin && currentOrigin.path === key && isFormDirty(nextState.form, nextState.cleanBaseline)) {
    const patch = restoredPatchOf(currentOrigin)
    if (patch) {
      const nextForm = applyNegativePatch(nextState.form, patch)
      nextState = {
        ...nextState,
        form: nextForm,
        cleanBaseline: formSnapshotOf(nextForm),
      }
    }
    return { state: nextState, cleared: true }
  }
  return { state: nextState, cleared: hadStored }
}

/** 还原原图：恢复来源作品原始参数（含原本参考图 / 视频首尾帧）并清空该作品草稿，回到干净基准。 */
export function restoreOriginalTransition(state) {
  const source = state.origin
  const patch = restoredPatchOf(source)
  if (!patch) return { state, source: null }
  const nextForm = applyNegativePatch(state.form, patch)
  const nextBaseline = formSnapshotOf(nextForm)
  let nextWorkDrafts = state.workFormDrafts
  if (source && source.path && nextWorkDrafts[source.path]) {
    nextWorkDrafts = { ...nextWorkDrafts }
    delete nextWorkDrafts[source.path]
  }
  return {
    state: {
      ...state,
      form: nextForm,
      cleanBaseline: nextBaseline,
      origin: source,
      workFormDrafts: nextWorkDrafts,
    },
    source,
  }
}
