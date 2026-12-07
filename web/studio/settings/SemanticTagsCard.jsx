/**
 * L2-A 提示词语义检索模型卡片（本机模型页签）：
 * 展示 `multilingual-e5-small`（ONNX INT8 · CPU）的就绪/下载/加载/让路暂停/错误状态，
 * 并提供一键下载、暂停、继续与清理缓存入口；生图或下载主模型时宿主会自动让路暂停并在空闲后自动恢复。
 */

import React from 'react'

import { controlSemanticTags, fetchTagStatus } from '../../api/core.js'
import { Icon } from '../icons.jsx'

function statusLabelOf(semantic, isEn) {
  if (!semantic) return isEn ? 'Checking…' : '检测中…'
  if (semantic.ready || semantic.state === 'ready') return isEn ? 'Ready' : '已就绪'
  if (semantic.state === 'loading') return isEn ? 'Loading…' : '加载中…'
  if (semantic.state === 'downloading') {
    const pct = Math.round((Number(semantic.progress) || 0) * 100)
    return isEn ? `Downloading ${pct}%` : `下载中 ${pct}%`
  }
  if (semantic.state === 'paused') {
    if (semantic.pausedReason === 'job_running')
      return isEn ? 'Paused (generating)' : '已让路（生图中）'
    if (semantic.pausedReason === 'model_downloading')
      return isEn ? 'Paused (model download)' : '已让路（主模型下载中）'
    return isEn ? 'Paused' : '已暂停'
  }
  if (semantic.state === 'error') return isEn ? 'Failed' : '下载失败'
  return isEn ? 'Not downloaded' : '未下载'
}

export function SemanticTagsCard({ t }) {
  const isEn = t?.lang === 'en'
  const [semantic, setSemantic] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [requestError, setRequestError] = React.useState('')
  const aliveRef = React.useRef(false)
  const seqRef = React.useRef(0)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const refresh = React.useCallback(async () => {
    const seq = (seqRef.current += 1)
    try {
      const res = await fetchTagStatus()
      if (!aliveRef.current || seq !== seqRef.current) return
      if (res?.ok && res.data?.status?.semantic) {
        setSemantic(res.data.status.semantic)
        setRequestError('')
      } else if (res && !res.ok) {
        setRequestError(String(res.error || (isEn ? 'Failed to read status' : '状态读取失败')))
      }
    } catch (err) {
      if (!aliveRef.current || seq !== seqRef.current) return
      setRequestError(String(err?.message || err))
    }
  }, [isEn])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  const autoYieldPaused =
    semantic?.state === 'paused' && semantic?.pausedReason && semantic.pausedReason !== 'manual_pause'

  React.useEffect(() => {
    if (
      semantic?.state !== 'downloading' &&
      semantic?.state !== 'loading' &&
      !autoYieldPaused
    ) {
      return undefined
    }
    const timer = setInterval(() => {
      void refresh()
    }, autoYieldPaused ? 3000 : 1500)
    return () => clearInterval(timer)
  }, [semantic?.state, autoYieldPaused, refresh])

  const trigger = async (action, profile) => {
    const seq = (seqRef.current += 1)
    setBusy(true)
    setRequestError('')
    try {
      const res = await controlSemanticTags(action, profile)
      if (!aliveRef.current || seq !== seqRef.current) return
      if (res?.ok && res.data?.semantic) {
        setSemantic(res.data.semantic)
      } else {
        setRequestError(String(res?.error || (isEn ? 'Action failed' : '操作失败')))
      }
    } catch (err) {
      if (!aliveRef.current || seq !== seqRef.current) return
      setRequestError(String(err?.message || err))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const state = semantic?.state || 'idle'
  const ready = Boolean(semantic?.ready || state === 'ready')
  const badgeClass = ready ? 'is-ok' : state === 'error' ? 'is-warn' : ''
  const activeProfile = semantic?.profile || 'multilingual-e5-small'
  const sizeMb = Number(semantic?.sizeMb) || 118
  const profiles = Array.isArray(semantic?.profiles) ? semantic.profiles : []
  const title = isEn ? 'Prompt Semantic Search (L2-A)' : '提示词语义找词（L2-A）'
  const subtitle = isEn
    ? `${activeProfile} · INT8 ONNX · CPU only (0 VRAM), yields while generating`
    : `${activeProfile} · INT8 ONNX · 纯 CPU 0 显存，生图或下主模型时自动让路`
  const errorText = requestError || (state === 'error' ? String(semantic?.error || '') : '')

  return (
    <section className="ofs-settings-section" aria-label={title}>
      <div className="ofs-local-model-card">
        <div className="ofs-local-model-head">
          <span className="ofs-aux-glyph" aria-hidden="true">
            <Icon name={ready ? 'check' : 'sparkles'} size={15} />
          </span>
          <div className="ofs-local-model-title-wrap">
            <span className="ofs-local-model-title">{title}</span>
            <span className="ofs-local-model-meta">{subtitle}</span>
          </div>
          <span className={`ofs-settings-block-badge ${badgeClass}`.trim()}>
            {statusLabelOf(semantic, isEn)}
          </span>
        </div>
        {errorText ? (
          <p className="ofs-shelf-error" role="alert">
            {errorText}
          </p>
        ) : null}
        {profiles.length > 0 ? (
          <div className="ofs-local-model-actions" role="group" aria-label={isEn ? 'Semantic encoder tier' : '语义编码器档位'}>
            {profiles
              .filter((p) => p.id !== 'bge-small-zh-v1.5')
              .map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={p.id === activeProfile ? 'ofs-chip is-on' : 'ofs-chip'}
                  disabled={busy || state === 'downloading'}
                  onClick={() => void trigger('select', p.id)}
                  title={`${p.repo} · ${p.dims}d · ~${p.sizeMb} MB`}
                >
                  {p.id === 'qwen3-embedding-0.6b'
                    ? 'Qwen3-0.6B'
                    : p.id === 'embeddinggemma-2'
                      ? 'EmbeddingGemma 2'
                      : p.id === 'multilingual-e5-base'
                        ? 'E5-Base'
                        : 'E5-Small'}
                </button>
              ))}
          </div>
        ) : null}
        <div className="ofs-local-model-actions">
          {!ready ? (
            state === 'downloading' ? (
              <button
                type="button"
                className="ofs-chip"
                disabled={busy}
                onClick={() => void trigger('pause')}
              >
                {isEn ? 'Pause' : '暂停'}
              </button>
            ) : state === 'paused' ? (
              <button
                type="button"
                className="ofs-chip"
                disabled={busy}
                onClick={() => void trigger('resume')}
              >
                {isEn ? 'Resume' : '继续下载'}
              </button>
            ) : (
              <button
                type="button"
                className="ofs-chip"
                disabled={busy || state === 'loading'}
                onClick={() => void trigger('download')}
              >
                {isEn ? `Download (~${sizeMb} MB)` : `下载（约 ${sizeMb} MB）`}
              </button>
            )
          ) : null}
          {ready || semantic?.hasLocalAssets ? (
            <button
              type="button"
              className="ofs-chip"
              disabled={busy}
              onClick={() => void trigger('clear')}
            >
              {isEn ? 'Clear cache' : '清理缓存'}
            </button>
          ) : null}
        </div>
      </div>
    </section>
  )
}
