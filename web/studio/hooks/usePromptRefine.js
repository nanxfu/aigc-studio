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

import { applyAllLintFixes, applyLintFix } from '../../../shared/prompt-linter.js'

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
import { useAttributionStore } from '../editor/attributionStore.ts'
import { usePromptTags } from './usePromptTags.js'

export function usePromptRefine({
  t,
  isEn,
  alive,
  ui,
  formPrompt,
  formRef,
  patchForm,
  activePreset,
  mediaMode = 'image',
  activeLoras = [],
}) {
  const [refineGroups, setRefineGroups] = React.useState([])
  const [refineSource, setRefineSource] = React.useState('')
  const [refineOriginPrompt, setRefineOriginPrompt] = React.useState('')
  const [refineSelectedIds, setRefineSelectedIds] = React.useState([])
  const [refineNotice, setRefineNotice] = React.useState(null)
  const [enhancing, setEnhancing] = React.useState(false)
  const [mergingRefine, setMergingRefine] = React.useState(false)
  const [translating, setTranslating] = React.useState(false)
  const [translatingI2v, setTranslatingI2v] = React.useState(false)
  // 光标位置由输入框回报：联想需要知道「用户正在写哪个词」，中段编辑才不会失效。
  const [promptCaret, setPromptCaret] = React.useState(0)

  // L1：联想与质检。模型口径来自当前预设的 `promptStyle`；`activeLoras` / `mediaMode`
  // 是给自定义 LoRA 卡与视频工作台预留的插槽，主表单目前按纯文生图处理。
  const promptStyle =
    activePreset && typeof activePreset.promptStyle === 'string' ? activePreset.promptStyle : ''
  const promptFamily =
    activePreset && typeof activePreset.family === 'string' ? activePreset.family : ''
  const promptPresetId =
    activePreset && typeof activePreset.id === 'string' ? activePreset.id : ''
  const tags = usePromptTags({
    alive,
    prompt: formPrompt,
    caret: promptCaret,
    style: promptStyle,
    activeLoras,
    mediaMode,
    affinity: null,
    family: promptFamily,
    presetId: promptPresetId,
  })

  const refineOriginPromptRef = React.useRef(refineOriginPrompt)
  refineOriginPromptRef.current = refineOriginPrompt
  const refineGroupsRef = React.useRef(refineGroups)
  refineGroupsRef.current = refineGroups
  const refineSelectedIdsRef = React.useRef(refineSelectedIds)
  refineSelectedIdsRef.current = refineSelectedIds
  // 业务上下文代次：切换作品 / 新建画布 / 清空润色态时递增，丢弃此前在途的慢异步回写。
  const contextEpochRef = React.useRef(0)

  /** 清空润色关联态（切换作品 / 新建创作 / 切换工作区时一并清理）。 */
  function clearRefineState() {
    contextEpochRef.current += 1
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
    const epoch = contextEpochRef.current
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
      if (!result || contextEpochRef.current !== epoch || formRef.current.prompt !== currentPrompt) return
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
    const epoch = contextEpochRef.current
    setRefineNotice(null)
    setTranslating(true)
    try {
      const result = await alive(enhancePromptRequest({
        prompt: currentPrompt,
        presetId: formRef.current.presetId,
        locale: isEn ? 'en' : 'zh',
        mode: 'translate',
      }))
      if (!result || contextEpochRef.current !== epoch || formRef.current.prompt !== currentPrompt) return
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

  /**
   * 多模态「图转影（I2V）」提示词翻译：
   * 将当前首帧（及可选尾帧）+ 用户一句话动作意图交给已配置的外部 VLM/LLM，
   * 只输出动作、运镜与节奏描述；未配置模型时自动退回本地动作词兜底。
   */
  async function translateI2v() {
    if (translatingI2v || translating || enhancing || mergingRefine) return
    const refs = Array.isArray(formRef.current.references) ? formRef.current.references : []
    const firstFramePath = refs[0]?.path || ''
    const lastFramePath = refs[1]?.path || ''
    if (!firstFramePath) {
      ui.showToast(t('studio.video.i2vNeedFirstFrame'))
      return
    }
    const epoch = contextEpochRef.current
    const basePrompt = formRef.current.prompt
    setRefineNotice(null)
    setTranslatingI2v(true)
    try {
      const result = await alive(
        enhancePromptRequest({
          prompt: basePrompt,
          presetId: formRef.current.presetId,
          locale: isEn ? 'en' : 'zh',
          mode: 'i2v',
          firstFramePath,
          lastFramePath,
        }),
      )
      if (!result || contextEpochRef.current !== epoch || formRef.current.prompt !== basePrompt) return
      if (!result.ok) {
        ui.fail(result.code, result.message)
        return
      }
      const data = result.data || {}
      const nextPrompt = typeof data.prompt === 'string' ? data.prompt.trim() : ''
      if (nextPrompt) {
        patchForm({ prompt: nextPrompt })
      }
      if (data.source === 'model') {
        ui.showToast(t(data.visionUsed ? 'studio.video.i2vDoneVision' : 'studio.video.i2vDone'))
      } else {
        ui.showToast(t('studio.video.i2vDoneLocal'))
      }
    } finally {
      setTranslatingI2v(false)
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
    const epoch = contextEpochRef.current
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
      if (!result || contextEpochRef.current !== epoch || formRef.current.prompt !== currentPrompt) return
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

  /** L1 一键修复：应用质检补丁；修复后不关闭润色态，用户可继续编辑或再修下一条。 */
  function applyLintRecommendation(issue) {
    if (!issue || !issue.fix) return
    const separator = promptStyle === 'danbooru' ? ', ' : promptStyle === 'natural' ? '. ' : ', '
    const next = applyLintFix(formRef.current.prompt, issue.fix, { separator })
    if (next === formRef.current.prompt) return
    patchForm({ prompt: next })
    setPromptCaret(next.length)
  }

  /** 一键应用全部确定性无冲突修复补丁（PromptLintBar「修复全部 (N)」）。 */
  function applyAllLintRecommendations() {
    const current = formRef.current.prompt
    if (
      tags.fixAllPatch &&
      typeof tags.fixAllPatch.text === 'string' &&
      tags.fixAllPatch.sourceText === current &&
      tags.fixAllPatch.text !== current
    ) {
      patchForm({ prompt: tags.fixAllPatch.text })
      setPromptCaret(tags.fixAllPatch.text.length)
      return
    }
    const separator = promptStyle === 'danbooru' ? ', ' : promptStyle === 'natural' ? '. ' : ', '
    const { text: next } = applyAllLintFixes(current, tags.issues, { separator })
    if (next === current) return
    patchForm({ prompt: next })
    setPromptCaret(next.length)
  }

  /** 应用编辑器 hoverTooltip 标注卡片上的局部补丁。 */
  function applyAnnotationFix(ann) {
    if (!ann || !ann.fix) return
    const current = formRef.current.prompt
    // 校验偏移仍属于当前文本快照，避免把旧图/旧词的 replaceFrom..replaceTo 误切进新内容。
    if (ann.source === 'post_vqa' || ann.source === 'post_attn') {
      if (useAttributionStore.getState().sourcePrompt !== current) return
    } else if (tags.analyzedPrompt && tags.analyzedPrompt !== current) {
      return
    }
    const from = Math.max(0, Math.min(current.length, ann.fix.replaceFrom))
    const to = Math.max(from, Math.min(current.length, ann.fix.replaceTo))
    const next = current.slice(0, from) + ann.fix.replacement + current.slice(to)
    if (next === current) return
    patchForm({ prompt: next })
    setPromptCaret(from + ann.fix.replacement.length)
  }

  /** 输入框回报光标：用于联想上下文。 */
  function trackCaret(caret) {
    if (Number.isFinite(caret)) setPromptCaret(caret)
  }

  /** 忽略一条质检建议：只从当前会话的列表里移除，不写盘。 */
  function dismissLintIssue(id) {
    if (typeof id !== 'string' || !id) return
    tags.dismissIssues(id)
  }

  /** 旧短语拼接入口保留作纯兼容兜底。 */
  function toggleRefine(term) {
    patchForm({ prompt: toggleRefineTerm(formPrompt, term, refineSeparator(formPrompt)) })
  }

  const lintFixAllCount = tags.fixAllPatch?.count ?? tags.issues.filter((i) => i && i.fix && i.id !== 'model.strong_affinity').length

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
    translatingI2v,
    translateI2v,
    toggleRefineOption,
    clearRefineSelection,
    applyRefineTweaks,
    restoreRefineOrigin,
    toggleRefine,
    // L1 提示词智能：联想候选、质检结果与一键修复；`trackCaret` 由输入框回报光标。
    promptStyle,
    promptCaret,
    trackCaret,
    tagSuggestions: tags.suggestions,
    tagSuggestOpen: tags.suggestOpen,
    tagSuggestIndex: tags.suggestIndex,
    tagSuggestStyle: promptStyle,
    tagSuggestMove: tags.moveSuggestion,
    tagSuggestClose: tags.closeSuggestions,
    tagSuggestHover: tags.setSuggestIndex,
    fetchTagSuggestions: tags.fetchSuggestions,
    lintIssues: tags.issues,
    promptAnnotations: tags.annotations,
    promptTerms: tags.terms,
    promptTelemetry: tags.telemetry,
    lintFixAllCount,
    lintIntrospect: tags.introspect,
    lexiconStatus: tags.status,
    clipBudget: tags.clipBudget,
    dismissLintIssue,
    applyLintRecommendation,
    applyAllLintRecommendations,
    applyAnnotationFix,
  }
}
