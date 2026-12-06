/**
 * L1 提示词智能的客户端子 Hook：联想下拉 + 实时质检。
 *
 * 设计要点：
 *  - 联想按光标片段做 120ms 防抖请求；结果只保留最近一次查询，避免竞态把旧候选写回；
 *  - 质检在输入后 200ms 防抖，链路失败（旧宿主没有路由）时静默关闭，不弹错误；
 *  - 两者都不阻塞出图：词库未就绪 / 请求失败时返回空数组，UI 只是不显示。
 *
 * 预留动态插槽：`activeLoras`（自定义 LoRA 卡）与 `mediaMode`（视频工作台）。
 * 当前主表单传空数组 / `image`，LoRA 与 Shot Studio 接入后由上层直接透传即可。
 */

import React from 'react'

import { pinLoraSuggestions } from '../../../shared/lora-card.js'
import { searchVideoLexicon } from '../../../shared/video-prompt.js'
import { fetchClipBudget, fetchTagStatus, lintTagsRequest, searchTagsRequest } from '../../api/resources.js'
import { caretToken } from '../../logic/promptTags.js'

const SUGGEST_DEBOUNCE_MS = 120
const LINT_DEBOUNCE_MS = 220
const SUGGEST_MIN_CHARS = 1
const SUGGEST_LIMIT = 8

export function usePromptTags({
  alive,
  prompt,
  caret,
  style,
  activeLoras,
  mediaMode,
  affinity,
  family,
  presetId,
}) {
  const [suggestions, setSuggestions] = React.useState([])
  const [suggestOpen, setSuggestOpen] = React.useState(false)
  const [suggestIndex, setSuggestIndex] = React.useState(-1)
  const [issues, setIssues] = React.useState([])
  const [introspect, setIntrospect] = React.useState(null)
  const [status, setStatus] = React.useState(null)
  const [clipBudget, setClipBudget] = React.useState(null)

  // `natural` 模型按词边界取片段（写连贯英文时也能联想），标签串按逗号取。
  const token = React.useMemo(() => caretToken(prompt, caret, { style }), [prompt, caret, style])
  const query = token ? token.query : ''
  const suggestTimer = React.useRef(null)
  const lintTimer = React.useRef(null)
  const budgetTimer = React.useRef(null)
  const sequence = React.useRef(0)
  const lintSequence = React.useRef(0)
  const budgetSequence = React.useRef(0)
  // 「忽略这条」按「规则 id + 当时的完整文本」记：文本没变就继续忽略，
  // 用户改了提示词就重新评估（那条诊断可能已经不成立，或位置已经变了）。
  const dismissedRef = React.useRef(new Map())
  const affinityRef = React.useRef(affinity)
  affinityRef.current = affinity
  const lorasKey = Array.isArray(activeLoras)
    ? activeLoras
        .map((lora) => {
          const triggers = Array.isArray(lora?.triggers) ? lora.triggers.join(',') : ''
          const range = lora?.weightRange ? `${lora.weightRange.min}-${lora.weightRange.max}` : ''
          const conflicts = Array.isArray(lora?.conflicts) ? lora.conflicts.join(',') : ''
          return `${lora?.name ?? ''}:${lora?.weight ?? ''}:${triggers}:${range}:${conflicts}`
        })
        .join('|')
    : ''
  // 传参用 ref：数组每次渲染都是新引用，但只有内容真的变了才需要重新质检。
  const lorasRef = React.useRef(activeLoras)
  lorasRef.current = activeLoras

  // 联想：光标片段变化后防抖查询；片段太短 / 光标不在词内时立即收起。
  React.useEffect(() => {
    if (suggestTimer.current !== null) clearTimeout(suggestTimer.current)
    if (!token || query.length < SUGGEST_MIN_CHARS) {
      setSuggestions([])
      setSuggestOpen(false)
      setSuggestIndex(-1)
      return undefined
    }
    suggestTimer.current = setTimeout(async () => {
      suggestTimer.current = null
      sequence.current += 1
      const id = sequence.current
      const result = await alive(
        searchTagsRequest({ q: query, limit: SUGGEST_LIMIT, style, presetId }),
      )
      if (!result || sequence.current !== id) return
      const baseItems = result.ok && Array.isArray(result.data?.items) ? result.data.items : []
      let mergedBase = baseItems
      if (mediaMode && mediaMode !== 'image') {
        const videoHits = searchVideoLexicon(query, { limit: SUGGEST_LIMIT }).map((entry) => ({
          tag: entry.tag,
          zh: entry.zh,
          cat: 6,
          count: 0,
          source: 'video',
          badge: entry.category === 'camera' ? 'Camera' : entry.category === 'motion' ? 'Motion' : 'Pacing',
        }))
        if (videoHits.length > 0) {
          const seen = new Set(videoHits.map((item) => item.tag.toLowerCase()))
          mergedBase = [
            ...videoHits,
            ...baseItems.filter((item) => !seen.has(String(item?.tag ?? '').toLowerCase())),
          ].slice(0, SUGGEST_LIMIT)
        }
      }
      const items = pinLoraSuggestions(lorasRef.current, query, mergedBase, SUGGEST_LIMIT)
      setSuggestions(items)
      setSuggestOpen(items.length > 0)
      setSuggestIndex(items.length > 0 ? 0 : -1)
    }, SUGGEST_DEBOUNCE_MS)
    return () => {
      if (suggestTimer.current !== null) {
        clearTimeout(suggestTimer.current)
        suggestTimer.current = null
      }
    }
  }, [alive, mediaMode, presetId, query, style, token])

  // 质检：整段文本变化后防抖；空文本直接清空。
  React.useEffect(() => {
    if (lintTimer.current !== null) clearTimeout(lintTimer.current)
    const text = String(prompt ?? '')
    if (!text.trim()) {
      setIssues([])
      return undefined
    }
    // 读一次内容键，让 effect 的依赖与「何时该重新质检」保持一致（数组引用本身每次渲染都变）。
    void lorasKey
    lintTimer.current = setTimeout(async () => {
      lintTimer.current = null
      lintSequence.current += 1
      const id = lintSequence.current
      const result = await alive(
        lintTagsRequest({
          text,
          style,
          mediaMode,
          activeLoras: lorasRef.current,
          affinity: affinityRef.current || undefined,
          family,
          presetId,
        }),
      )
      if (!result || lintSequence.current !== id) return
      setIntrospect(result.ok ? 'ready' : 'unavailable')
      const next = result.ok && Array.isArray(result.data?.issues) ? result.data.issues : []
      setIssues(next.filter((issue) => dismissedRef.current.get(issue.id) !== text))
    }, LINT_DEBOUNCE_MS)
    return () => {
      if (lintTimer.current !== null) {
        clearTimeout(lintTimer.current)
        lintTimer.current = null
      }
    }
  }, [alive, family, lorasKey, mediaMode, presetId, prompt, style])

  // 词库状态只问一次：拿到条数后 UI 才显示「内置 N 个标签」这类确定信息。
  React.useEffect(() => {
    let cancelled = false
    ;(async () => {
      const result = await alive(fetchTagStatus())
      if (cancelled || !result || !result.ok) return
      const next = result.data?.status
      if (next && typeof next === 'object') setStatus(next)
    })()
    return () => {
      cancelled = true
    }
  }, [alive])

  // CLIP 75-token 预算：只有 SDXL 家族有意义；其它模型后端会返回 enabled:false。
  React.useEffect(() => {
    if (budgetTimer.current !== null) clearTimeout(budgetTimer.current)
    const text = String(prompt ?? '')
    if (!text.trim() || String(family ?? '').toLowerCase() !== 'sdxl') {
      setClipBudget(null)
      return undefined
    }
    budgetTimer.current = setTimeout(async () => {
      budgetTimer.current = null
      budgetSequence.current += 1
      const id = budgetSequence.current
      const result = await alive(fetchClipBudget({ text, family }))
      if (!result || budgetSequence.current !== id) return
      setClipBudget(result.ok && result.data?.enabled ? result.data.budget : null)
    }, LINT_DEBOUNCE_MS)
    return () => {
      if (budgetTimer.current !== null) {
        clearTimeout(budgetTimer.current)
        budgetTimer.current = null
      }
    }
  }, [alive, family, prompt])

  function closeSuggestions() {
    setSuggestOpen(false)
    setSuggestIndex(-1)
  }

  function moveSuggestion(delta) {
    setSuggestIndex((index) => {
      if (suggestions.length === 0) return -1
      const next = index + delta
      if (next < 0) return suggestions.length - 1
      if (next >= suggestions.length) return 0
      return next
    })
  }

  function dismissIssues(id) {
    if (typeof id !== 'string' || !id) return
    dismissedRef.current.set(id, String(prompt ?? ''))
    setIssues((list) => list.filter((issue) => issue.id !== id))
  }

  return {
    status,
    clipBudget,
    token,
    suggestions,
    suggestOpen,
    suggestIndex,
    setSuggestIndex,
    closeSuggestions,
    moveSuggestion,
    issues,
    introspect,
    dismissIssues,
  }
}
