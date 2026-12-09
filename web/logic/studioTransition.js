/**
 * 创作主循环的纯逻辑状态机（PR 3C Phase 1）。
 *
 * 将 `useStudioForm` 中最易出现语义漂移的持久化恢复与多草稿状态流转收口为无 React /
 * DOM / storage 依赖的纯函数，所有状态转换均接收不可变快照：
 *   `{ form, cleanBaseline, origin, workFormDrafts, blankDraft, previousBlankDrafts }`
 * 并返回 `{ state, ... }`，由 hook 层 `commitFormState()` 一次性同步 state 与 ref。
 */

import { controlFeatureEnabled, controlStateOf } from './control.js'
import {
  draftIdentityOf,
  formDraftChangesOf,
  formSnapshotOf,
  hasBlankDraftContent,
  isExecutionOnlyChange,
  isFormDirty,
  lruWorkFormDrafts,
  MAX_PREVIOUS_BLANK_DRAFTS,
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
      && draftIdentityOf(persisted.blankDraft.form) === draftIdentityOf(persisted.form))
    && !(!persisted.origin && persisted.blankDraft.editing === true
      && formSnapshotOf(persisted.blankDraft.form) === persisted.cleanBaseline
      && formSnapshotOf(persisted.blankDraft.form) === formSnapshotOf(persisted.form))
    ? sanitizeBlankDraft(persisted.blankDraft)
    : null

  let previousBlankDrafts = []
  if (persisted && Array.isArray(persisted.previousBlankDrafts)) {
    const seen = new Set(blankDraft ? [draftIdentityOf(blankDraft.form)] : [])
    if (!persisted.origin && savedFormClean) {
      seen.add(draftIdentityOf(persisted.form))
    }
    previousBlankDrafts = persisted.previousBlankDrafts
      .map(sanitizeBlankDraft)
      .filter((entry) => {
        if (!hasBlankDraftContent(entry?.form)) return false
        if (formSnapshotOf(entry.form) === entry.baseline) return false
        if (isExecutionOnlyChange(entry.form, entry.baseline)) return false
        const identity = draftIdentityOf(entry.form)
        if (seen.has(identity)) return false
        seen.add(identity)
        return true
      })
      .slice(0, MAX_PREVIOUS_BLANK_DRAFTS)
  }

  return {
    form,
    cleanBaseline,
    origin,
    workFormDrafts,
    blankDraft,
    previousBlankDrafts,
  }
}

/** 将一份空白草稿归档到历史列表顶部，按 `draftIdentityOf` 去重并按上限截断。 */
export function archiveBlankDraftList(previousBlankDrafts, entry) {
  const list = Array.isArray(previousBlankDrafts) ? previousBlankDrafts : []
  if (!hasBlankDraftContent(entry?.form)) return list
  const identity = draftIdentityOf(entry.form)
  return [
    { ...entry, editing: false },
    ...list.filter((item) => draftIdentityOf(item.form) !== identity),
  ].slice(0, MAX_PREVIOUS_BLANK_DRAFTS)
}

/** 替换当前空白草稿槽；同一份内容只属于一个槽位，若历史列表有同身份副本一并移除。 */
export function replaceBlankDraftState(state, entry) {
  const nextBlank = hasBlankDraftContent(entry?.form) ? entry : null
  if (!nextBlank) {
    return state.blankDraft === null ? state : { ...state, blankDraft: null }
  }
  const identity = draftIdentityOf(nextBlank.form)
  const previous = Array.isArray(state.previousBlankDrafts) ? state.previousBlankDrafts : []
  const remaining = previous.filter((item) => draftIdentityOf(item.form) !== identity)
  return {
    ...state,
    blankDraft: nextBlank,
    previousBlankDrafts: remaining.length === previous.length ? previous : remaining,
  }
}

/**
 * 托管当前未提交修改：
 *  - 来自作品时写入 `workFormDrafts[origin.path]`（LRU）；
 *  - 空白新建画布时写入 `blankDraft`（必要时归档旧空白草稿）。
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
  const nextBlank = {
    ...parkDraftOf(prevBlank, null, state.form),
    baseline: baseline || (prevBlank && prevBlank.baseline) || '',
  }
  let nextState = state
  if (prevBlank && !editing && formSnapshotOf(prevBlank.form) !== formSnapshotOf(nextBlank.form)) {
    nextState = {
      ...nextState,
      previousBlankDrafts: archiveBlankDraftList(nextState.previousBlankDrafts, prevBlank),
    }
  }
  nextState = replaceBlankDraftState(nextState, nextBlank)
  return { state: nextState, parked: nextBlank }
}

/** 点最左端新建画布卡：托管当前作品草稿，恢复空白草稿或升格当前脏空白画布为编辑态。 */
export function openDraftTransition(state, { activePreset = null, now = Date.now() } = {}) {
  let nextState = state
  if (nextState.origin && nextState.origin.path && isFormDirty(nextState.form, nextState.cleanBaseline)) {
    nextState = parkDraftTransition(nextState, { now }).state
  }
  const prevBlank = nextState.blankDraft
  if (prevBlank && prevBlank.form) {
    if (
      !nextState.origin
      && !prevBlank.editing
      && isFormDirty(nextState.form, nextState.cleanBaseline)
      && formSnapshotOf(nextState.form) !== formSnapshotOf(prevBlank.form)
    ) {
      nextState = {
        ...nextState,
        previousBlankDrafts: archiveBlankDraftList(nextState.previousBlankDrafts, {
          form: nextState.form,
          baseline: nextState.cleanBaseline,
          editing: false,
        }),
      }
    }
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

/** 从历史空白草稿列表打开指定条目。 */
export function openPreviousDraftTransition(state, index, { activePreset = null, now = Date.now() } = {}) {
  const list = Array.isArray(state.previousBlankDrafts) ? state.previousBlankDrafts : []
  const target = list[index]
  if (!target?.form) return { state, opened: false }
  let nextState = parkDraftTransition(state, { now }).state
  nextState = {
    ...nextState,
    previousBlankDrafts: archiveBlankDraftList(nextState.previousBlankDrafts, nextState.blankDraft),
  }
  const signature = formSnapshotOf(target.form)
  nextState = {
    ...nextState,
    previousBlankDrafts: nextState.previousBlankDrafts.filter((entry) => formSnapshotOf(entry.form) !== signature),
  }
  nextState = replaceBlankDraftState(nextState, { ...target, editing: true })
  return openDraftTransition(nextState, { activePreset, now })
}

/** 放弃当前保存槽里的空白草稿（正在编辑的草稿不走此路径）。 */
export function discardSavedBlankDraftTransition(state) {
  const current = state.blankDraft
  if (!current || current.editing === true) return { state, discarded: false }
  return { state: { ...state, blankDraft: null }, discarded: true }
}

/** 放弃历史列表中的一份空白草稿。 */
export function discardPreviousDraftTransition(state, index) {
  const list = Array.isArray(state.previousBlankDrafts) ? state.previousBlankDrafts : []
  if (!list[index]) return { state, discarded: false }
  return {
    state: {
      ...state,
      previousBlankDrafts: list.filter((_, position) => position !== index),
    },
    discarded: true,
  }
}

/** 提交成功后清空当前焦点的草稿槽与同身份历史空白草稿副本。 */
export function clearDraftTransition(state) {
  let nextWorkDrafts = state.workFormDrafts
  let nextBlank = state.blankDraft
  let nextPrevious = state.previousBlankDrafts
  let changed = false

  const currentOrigin = state.origin
  if (currentOrigin && currentOrigin.path && nextWorkDrafts[currentOrigin.path]) {
    nextWorkDrafts = { ...nextWorkDrafts }
    delete nextWorkDrafts[currentOrigin.path]
    changed = true
  }

  const identity = draftIdentityOf(state.form)
  const hasIdentity = (entry) => Boolean(entry?.form) && draftIdentityOf(entry.form) === identity
  if (nextBlank && (nextBlank.editing || hasIdentity(nextBlank))) {
    nextBlank = null
    changed = true
  }

  const previous = Array.isArray(nextPrevious) ? nextPrevious : []
  const remaining = previous.filter((entry) => !hasIdentity(entry))
  if (remaining.length !== previous.length) {
    nextPrevious = remaining
    changed = true
  }

  if (!changed) return { state, changed: false }
  return {
    state: {
      ...state,
      workFormDrafts: nextWorkDrafts,
      blankDraft: nextBlank,
      previousBlankDrafts: nextPrevious,
    },
    changed: true,
  }
}

/**
 * 组装「还原来源作品」补丁：保留作品原本的参考图 / 视频首尾帧与控制图，
 * 仅在来源作品本身没有记录时回落到空槽，避免把原图自带的首帧图一并清空。
 */
function restoredPatchOf(source) {
  const patch = originalPatchOf(source)
  if (!patch) return null
  const references = Object.prototype.hasOwnProperty.call(patch, 'references')
    ? referenceListOf(patch.references)
    : []
  const control = controlFeatureEnabled() && Object.prototype.hasOwnProperty.call(patch, 'control')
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
