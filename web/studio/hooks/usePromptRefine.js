/**
 * 提示词润色 / 英译 / 多选微调语义合并子 Hook。
 *
 * 从 `useStudioForm.js` 抽离的独立子域，负责：
 *  - 润色建议分组、勾选集合、原文备份、未配置引导气泡；
 *  - `enhance`（首次润色 / 换一批）、`translate`（一键英译）、`applyRefineTweaks`（语义揉合）；
 *  - `restoreRefineOrigin`（一键还原首次润色前原文）、`toggleRefine`（旧短语拼接兼容兜底）；
 *  - `clearRefineState`（供表单域在切换作品 / 新建创作 / 切换工作区 / 清空提示词时重置）。
 */

import React from 'react'

import { enhancePromptRequest } from '../../api/resources.js'
import { translateOutcomeOf } from '../../logic/prompt.js'
import {
  collectSelectedTweaks,
  isRefineApplied,
  markAppliedRefineOptions,
  normalizeRefineGroups,
  refineSeparator,
  toggleRefineSelection,
  toggleRefineTerm,
} from '../../logic/refine.js'

export function usePromptRefine({
  t,
  isEn,
  alive,
  ui,
  formPrompt,
  formRef,
  patchForm,
}) {
  const [refineGroups, setRefineGroups] = React.useState([])
  const [refineSource, setRefineSource] = React.useState('')
  const [refineOriginPrompt, setRefineOriginPrompt] = React.useState('')
  const [refineSelectedIds, setRefineSelectedIds] = React.useState([])
  const [refineNotice, setRefineNotice] = React.useState(null)
  const [enhancing, setEnhancing] = React.useState(false)
  const [mergingRefine, setMergingRefine] = React.useState(false)
  const [translating, setTranslating] = React.useState(false)

  const refineOriginPromptRef = React.useRef(refineOriginPrompt)
  refineOriginPromptRef.current = refineOriginPrompt
  const refineGroupsRef = React.useRef(refineGroups)
  refineGroupsRef.current = refineGroups
  const refineSelectedIdsRef = React.useRef(refineSelectedIds)
  refineSelectedIdsRef.current = refineSelectedIds

  /** 清空润色关联态（切换作品 / 新建创作 / 切换工作区时一并清理）。 */
  function clearRefineState() {
    refineOriginPromptRef.current = ''
    refineGroupsRef.current = []
    refineSelectedIdsRef.current = []
    setRefineGroups([])
    setRefineSource('')
    setRefineOriginPrompt('')
    setRefineSelectedIds([])
    setRefineNotice(null)
  }

  function dismissRefineNotice() {
    setRefineNotice(null)
  }

  async function enhance(options = {}) {
    if (enhancing || mergingRefine) return
    const action = options && options.action === 'refresh' ? 'refresh' : 'initial'
    const currentPrompt = formRef.current.prompt
    if (!currentPrompt.trim()) {
      ui.showToast(t('studio.promptHint'))
      return
    }
    setRefineNotice(null)
    setEnhancing(true)
    try {
      const result = await alive(enhancePromptRequest({
        prompt: currentPrompt,
        presetId: formRef.current.presetId,
        cfg: formRef.current.cfg,
        locale: isEn ? 'en' : 'zh',
        action,
      }))
      if (!result) return
      if (!result.ok) {
        ui.fail(result.code, result.message)
        return
      }
      const data = result.data || {}
      if (data.note === 'llm_unconfigured') {
        setRefineNotice({ kind: 'unconfigured', anchor: 'enhance' })
        return
      }
      if (data.source !== 'model') {
        ui.showToast(t(data.note === 'llm_content_filter' ? 'studio.enhance.contentFilter' : 'studio.enhance.unavailable'))
        return
      }
      const groups = normalizeRefineGroups(data.groups)
      const rewritten = typeof data.prompt === 'string' ? data.prompt.trim() : ''
      if (action !== 'refresh' && !refineOriginPromptRef.current) {
        refineOriginPromptRef.current = currentPrompt
        setRefineOriginPrompt(currentPrompt)
      }
      if (action !== 'refresh' && rewritten) {
        patchForm({ prompt: rewritten })
      }
      refineGroupsRef.current = groups
      refineSelectedIdsRef.current = []
      setRefineGroups(groups)
      setRefineSource('model')
      setRefineSelectedIds([])
    } finally {
      setEnhancing(false)
    }
  }

  /** 一键英译：把当前提示词交给宿主模型翻译。 */
  async function translate() {
    if (translating || enhancing || mergingRefine) return
    const currentPrompt = formRef.current.prompt
    if (!currentPrompt.trim()) {
      ui.showToast(t('studio.promptHint'))
      return
    }
    setRefineNotice(null)
    setTranslating(true)
    try {
      const result = await alive(enhancePromptRequest({
        prompt: currentPrompt,
        presetId: formRef.current.presetId,
        locale: isEn ? 'en' : 'zh',
        mode: 'translate',
      }))
      if (!result) return
      if (!result.ok) {
        ui.fail(result.code, result.message)
        return
      }
      const outcome = translateOutcomeOf(result.data)
      if (!outcome.ok) {
        if (outcome.note === 'llm_unconfigured') {
          setRefineNotice({ kind: 'unconfigured', anchor: 'translate' })
          return
        }
        ui.showToast(t(outcome.note === 'llm_content_filter' ? 'studio.enhance.contentFilter' : 'studio.translate.local'))
        return
      }
      patchForm({ prompt: outcome.prompt })
      ui.showToast(t('studio.translate.done'))
    } finally {
      setTranslating(false)
    }
  }

  /** 多选微调：点选/取消某个建议胶囊，只改勾选集合，不立刻改写提示词。 */
  function toggleRefineOption(id) {
    setRefineSelectedIds((prev) => {
      const next = toggleRefineSelection(prev, id)
      refineSelectedIdsRef.current = next
      return next
    })
  }

  /** 清空已勾选的微调方向。 */
  function clearRefineSelection() {
    refineSelectedIdsRef.current = []
    setRefineSelectedIds([])
  }

  /** 将勾选的微调方向交给大模型语义揉合进当前提示词。 */
  async function applyRefineTweaks() {
    if (mergingRefine || enhancing) return
    const selectedIds = refineSelectedIdsRef.current
    const tweaks = collectSelectedTweaks(refineGroupsRef.current, selectedIds)
    if (tweaks.length === 0) return
    const currentPrompt = formRef.current.prompt
    if (!currentPrompt.trim()) {
      ui.showToast(t('studio.promptHint'))
      return
    }
    setRefineNotice(null)
    setMergingRefine(true)
    try {
      const result = await alive(enhancePromptRequest({
        prompt: currentPrompt,
        presetId: formRef.current.presetId,
        cfg: formRef.current.cfg,
        locale: isEn ? 'en' : 'zh',
        action: 'merge',
        tweaks,
      }))
      if (!result) return
      if (!result.ok) {
        ui.fail(result.code, result.message)
        return
      }
      const data = result.data || {}
      if (data.note === 'llm_unconfigured') {
        setRefineNotice({ kind: 'unconfigured', anchor: 'enhance' })
        return
      }
      const merged = typeof data.prompt === 'string' ? data.prompt.trim() : ''
      if (data.source !== 'model' || !merged) {
        ui.showToast(t('studio.enhance.unavailable'))
        return
      }
      if (!refineOriginPromptRef.current) {
        refineOriginPromptRef.current = currentPrompt
        setRefineOriginPrompt(currentPrompt)
      }
      patchForm({ prompt: merged })
      const nextGroups = markAppliedRefineOptions(refineGroupsRef.current, selectedIds)
      refineGroupsRef.current = nextGroups
      refineSelectedIdsRef.current = []
      setRefineGroups(nextGroups)
      setRefineSelectedIds([])
    } finally {
      setMergingRefine(false)
    }
  }

  /** 一键还原到首次润色前的原文，并清理本轮润色状态。 */
  function restoreRefineOrigin() {
    const originText = refineOriginPromptRef.current
    if (!originText) return
    patchForm({ prompt: originText })
    clearRefineState()
  }

  /** 旧短语拼接入口保留作纯兼容兜底。 */
  function toggleRefine(term) {
    patchForm({ prompt: toggleRefineTerm(formPrompt, term, refineSeparator(formPrompt)) })
  }

  return {
    clearRefineState,
    refineGroups: refineGroups.map((group) => ({
      ...group,
      options: group.options.map((option) => ({
        ...option,
        selected: refineSelectedIds.includes(option.id),
        applied: Boolean(option.applied) || isRefineApplied(formPrompt, option.text),
      })),
    })),
    refineSource,
    refineOriginPrompt,
    refineSelectedIds,
    refineNotice,
    dismissRefineNotice,
    enhancing,
    mergingRefine,
    enhance,
    translating,
    translate,
    toggleRefineOption,
    clearRefineSelection,
    applyRefineTweaks,
    restoreRefineOrigin,
    toggleRefine,
  }
}
