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
import {
  analyzeTagsRequest,
  fetchClipBudget,
  fetchTagStatus,
  lintTagsRequest,
  searchTagsRequest,
} from '../../api/resources.js'
import { caretToken } from '../../logic/promptTags.js'

const SUGGEST_DEBOUNCE_MS = 120
const ANALYZE_DEBOUNCE_MS = 200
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
  const [annotations, setAnnotations] = React.useState([])
  const [terms, setTerms] = React.useState([])
  const [fixAllPatch, setFixAllPatch] = React.useState(null)
  const [analyzedPrompt, setAnalyzedPrompt] = React.useState('')
  const [telemetry, setTelemetry] = React.useState(null)
  const [introspect, setIntrospect] = React.useState(null)
  const [status, setStatus] = React.useState(null)
  const [clipBudget, setClipBudget] = React.useState(null)

  // `natural` 模型按词边界取片段（写连贯英文时也能联想），标签串按逗号取。
  const token = React.useMemo(() => caretToken(prompt, caret, { style }), [prompt, caret, style])
  const query = token ? token.query : ''
  const suggestTimer = React.useRef(null)
  const analyzeTimer = React.useRef(null)
  const sequence = React.useRef(0)
  const analyzeSequence = React.useRef(0)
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

  // 联想：CodeMirror 6 通过 `fetchSuggestions` 按光标按需拉取，此处不再重复发 `/api/tags/search` 避免双倍请求。
  React.useEffect(() => {
    if (!token || query.length < SUGGEST_MIN_CHARS) {
      setSuggestions([])
      setSuggestOpen(false)
      setSuggestIndex(-1)
    }
  }, [query, token])

  // 聚合分析：单次防抖（200ms）调用 `/api/tags/analyze` 同步返回质检、正文标注、悬停词典、CLIP 分块与全量修复补丁；
  // 旧宿主无该路由时静默回退到 `/api/tags/lint` + `/api/tags/budget`。
  React.useEffect(() => {
    if (analyzeTimer.current !== null) clearTimeout(analyzeTimer.current)
    const text = String(prompt ?? '')
    if (!text.trim()) {
      // 清空提示词时立即递增序号，使此前仍在途的异步 analyze 响应被丢弃，防止过期偏移写回空文档。
      analyzeSequence.current += 1
      setIssues([])
      setAnnotations([])
      setTerms([])
      setFixAllPatch(null)
      setAnalyzedPrompt('')
      setClipBudget(null)
      return undefined
    }
    // 读一次内容键，让 effect 的依赖与「何时该重新质检」保持一致（数组引用本身每次渲染都变）。
    void lorasKey
    analyzeTimer.current = setTimeout(async () => {
      analyzeTimer.current = null
      analyzeSequence.current += 1
      const id = analyzeSequence.current
      const payload = {
        text,
        style,
        mediaMode,
        activeLoras: lorasRef.current,
        affinity: affinityRef.current || undefined,
        family,
        presetId,
      }
      const result = await alive(analyzeTagsRequest(payload))
      if (!result || analyzeSequence.current !== id) return
      if (result.ok && result.data) {
        setIntrospect('ready')
        const rawIssues = Array.isArray(result.data.issues) ? result.data.issues : []
        setIssues(rawIssues.filter((issue) => dismissedRef.current.get(issue.id) !== text))
        setAnnotations(Array.isArray(result.data.annotations) ? result.data.annotations : [])
        setTerms(Array.isArray(result.data.terms) ? result.data.terms : [])
        setFixAllPatch(
          result.data.fixAllPatch && typeof result.data.fixAllPatch === 'object'
            ? { ...result.data.fixAllPatch, sourceText: text }
            : null,
        )
        setAnalyzedPrompt(text)
        setTelemetry(result.data.telemetry ?? null)
        setClipBudget(result.data.clipEnabled ? result.data.clipBudget : null)
        return
      }
      // 兼容回退：旧宿主没有 `/api/tags/analyze` 时退回原双接口。
      const [lintRes, budgetRes] = await Promise.all([
        alive(lintTagsRequest(payload)),
        String(family ?? '').toLowerCase() === 'sdxl'
          ? alive(fetchClipBudget({ text, family }))
          : Promise.resolve(null),
      ])
      if (analyzeSequence.current !== id) return
      setIntrospect(lintRes?.ok ? 'ready' : 'unavailable')
      const next = lintRes?.ok && Array.isArray(lintRes.data?.issues) ? lintRes.data.issues : []
      setIssues(next.filter((issue) => dismissedRef.current.get(issue.id) !== text))
      setAnnotations([])
      setTerms([])
      setFixAllPatch(null)
      setAnalyzedPrompt(text)
      setClipBudget(budgetRes?.ok && budgetRes.data?.enabled ? budgetRes.data.budget : null)
    }, ANALYZE_DEBOUNCE_MS)
    return () => {
      if (analyzeTimer.current !== null) {
        clearTimeout(analyzeTimer.current)
        analyzeTimer.current = null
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

  /** 供 CodeMirror 6 光标联想直接调用的单次异步查询源（后端选窗 + L1/L2-A/L3 + 视频词典 + LoRA 置顶）。 */
  const fetchSuggestions = React.useCallback(
    async (q, candidates) => {
      const textQuery = String(q ?? '').trim()
      const candidateList =
        Array.isArray(candidates) && candidates.length > 0
          ? candidates.map((item) => String(item ?? '').trim()).filter(Boolean)
          : textQuery
            ? [textQuery]
            : []
      if (candidateList.length === 0 || textQuery.length < SUGGEST_MIN_CHARS) {
        return { items: [], matchedIndex: 0 }
      }
      const result = await alive(
        searchTagsRequest({
          q: textQuery,
          candidates: candidateList.length > 1 ? candidateList : undefined,
          limit: SUGGEST_LIMIT,
          style,
          presetId,
          mediaMode,
        }),
      )
      if (!result) return { items: [], matchedIndex: 0 }
      const baseItems = result.ok && Array.isArray(result.data?.items) ? result.data.items : []
      let matchedIndex =
        candidateList.length > 1 &&
        Number.isInteger(result.data?.matchedIndex) &&
        result.data.matchedIndex >= 0 &&
        result.data.matchedIndex < candidateList.length
          ? result.data.matchedIndex
          : candidateList.length - 1
      let activeQuery = candidateList[matchedIndex] ?? textQuery
      let mergedBase = baseItems
      if (mediaMode && mediaMode !== 'image') {
        const videoCategoryBadge = (category) => {
          if (category === 'camera') return 'Camera'
          if (category === 'motion') return 'Motion'
          if (category === 'framing') return 'Framing'
          if (category === 'audio') return 'Audio'
          return 'Pacing'
        }
        let videoHits = []
        for (let i = 0; i <= matchedIndex; i += 1) {
          const hits = searchVideoLexicon(candidateList[i], { limit: SUGGEST_LIMIT })
          if (hits.length > 0) {
            videoHits = hits.map((entry) => ({
              tag: entry.tag,
              zh: [entry.zh],
              cat: 7,
              count: 0,
              source: 'video',
              badge: videoCategoryBadge(entry.category),
            }))
            if (i < matchedIndex) {
              matchedIndex = i
              activeQuery = candidateList[i]
            }
            break
          }
        }
        if (videoHits.length > 0) {
          const seen = new Set(videoHits.map((item) => item.tag.toLowerCase()))
          mergedBase = [
            ...videoHits,
            ...baseItems.filter((item) => !seen.has(String(item?.tag ?? '').toLowerCase())),
          ].slice(0, SUGGEST_LIMIT)
        }
      }
      const items = pinLoraSuggestions(lorasRef.current, activeQuery, mergedBase, SUGGEST_LIMIT)
      return { items, matchedIndex }
    },
    [alive, mediaMode, presetId, style],
  )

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
    telemetry,
    token,
    suggestions,
    suggestOpen,
    suggestIndex,
    setSuggestIndex,
    closeSuggestions,
    moveSuggestion,
    fetchSuggestions,
    issues,
    annotations,
    terms,
    fixAllPatch,
    analyzedPrompt,
    introspect,
    dismissIssues,
  }
}
