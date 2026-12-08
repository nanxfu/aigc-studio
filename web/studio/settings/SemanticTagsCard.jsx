/**
 * L2-A 提示词语义检索模型卡片（本机模型页签）：
 * 展示 `multilingual-e5-small`（ONNX INT8 · CPU）的就绪/下载/加载/让路暂停/错误状态，
 * 并提供一键下载、暂停、继续与清理缓存入口；生图或下载主模型时宿主会自动让路暂停并在空闲后自动恢复。
 */

import React from 'react'

import { controlSemanticTags, fetchTagStatus } from '../../api/core.js'
import { deleteLocalModel, downloadLocalModel } from '../../api/localModels.js'
import { VLM_DEFAULT_TIER, vlmTierEntries } from '../../../shared/local-models.js'
import { Icon } from '../icons.jsx'

function statusLabelOf(semantic, isEn) {
  if (!semantic) return isEn ? 'Checking…' : '检测中…'
  if (semantic.ready || semantic.state === 'ready' || (semantic.state === 'idle' && semantic.hasLocalAssets)) {
    return isEn ? 'Ready' : '已就绪'
  }
  if (semantic.state === 'loading') return isEn ? 'Loading…' : '加载中…'
  if (semantic.state === 'downloading') {
    const pct = Math.round((Number(semantic.progress) || 0) * 100)
    if (semantic.modelReady && !semantic.vectorReady) {
      return isEn ? `Building vectors ${pct}%` : `建立向量库 ${pct}%`
    }
    return isEn ? `Downloading ${pct}%` : `下载中 ${pct}%`
  }
  if (semantic.state === 'paused') {
    if (semantic.pausedReason === 'job_running')
      return isEn ? 'Paused (generating)' : '已让路（生图中）'
    if (semantic.pausedReason === 'model_downloading')
      return isEn ? 'Paused (model download)' : '已让路（主模型下载中）'
    return isEn ? 'Paused' : '已暂停'
  }
  if (semantic.state === 'error') return isEn ? 'Failed' : '建库/加载失败'
  if (semantic.modelReady && !semantic.vectorReady) {
    return isEn ? 'Vectors pending' : '待建向量库'
  }
  return isEn ? 'Not downloaded' : '未下载'
}

export function SemanticTagsCard({ t, promptEvalModels = [], onRefreshModels = null }) {
  const isEn = t?.lang === 'en'
  const [semantic, setSemantic] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [evalBusy, setEvalBusy] = React.useState(false)
  const [evalError, setEvalError] = React.useState('')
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
  const vectorBuild = semantic?.vectorBuild && typeof semantic.vectorBuild === 'object'
    ? semantic.vectorBuild
    : null
  const vectorPct = vectorBuild && Number(vectorBuild.total) > 0
    ? Math.round((Number(vectorBuild.nextRow) / Number(vectorBuild.total)) * 100)
    : null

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

  const trigger = async (action, profile, enabled) => {
    const seq = (seqRef.current += 1)
    setBusy(true)
    setRequestError('')
    try {
      const res = await controlSemanticTags(action, profile, enabled)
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
  const ready = Boolean(semantic?.ready || state === 'ready' || (state === 'idle' && semantic?.hasLocalAssets))
  const badgeClass = ready ? 'is-ok' : state === 'error' ? 'is-warn' : ''
  const activeProfile = semantic?.profile || 'multilingual-e5-small'
  const sizeMb = Number(semantic?.sizeMb) || 118
  const profiles = Array.isArray(semantic?.profiles) ? semantic.profiles : []
  const gpuAccel = Boolean(semantic?.gpuAccel)
  const title = isEn ? 'Prompt Semantic Search (L2-A)' : '提示词语义找词（L2-A）'
  const backendNote = gpuAccel
    ? isEn
      ? 'GPU when idle, auto-falls back to 0-VRAM CPU while generating'
      : '空闲时 GPU 加速，本机生图自动退回 0 显存 CPU'
    : isEn
      ? 'CPU only (0 VRAM), yields while generating'
      : '纯 CPU 0 显存，生图或下主模型时自动让路'
  const subtitle = isEn
    ? `${activeProfile} · INT8 ONNX · ${backendNote}${vectorPct !== null ? ` · building vectors ${vectorPct}%` : ''}`
    : `${activeProfile} · INT8 ONNX · ${backendNote}${vectorPct !== null ? ` · 正在建立向量库 ${vectorPct}%` : ''}`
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
                {semantic?.modelReady && !semantic?.vectorReady
                  ? isEn
                    ? 'Build vectors'
                    : '建立向量库'
                  : isEn
                    ? `Download (~${sizeMb} MB)`
                    : `下载（约 ${sizeMb} MB）`}
              </button>
            )
          ) : null}
          <button
            type="button"
            className={gpuAccel ? 'ofs-chip is-on' : 'ofs-chip'}
            disabled={busy}
            aria-pressed={gpuAccel}
            onClick={() => void trigger('gpu', undefined, !gpuAccel)}
          >
            {gpuAccel
              ? isEn
                ? 'Idle GPU: On'
                : '空闲 GPU 加速：开'
              : isEn
                ? 'Idle GPU: Off'
                : '空闲 GPU 加速：关'}
          </button>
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

      {promptEvalModels.length > 0
        ? (() => {
            // 复盘包按档位组织：引擎 + 权重 + mmproj 三件套。默认只装高精档，
            // 避免一次性拉满两档（约 3.9 GB）——2B 档留给弱机在设置里按需补装。
            const defaultTierIds = new Set(vlmTierEntries(VLM_DEFAULT_TIER)?.ids ?? [])
            const bundleModels = promptEvalModels.filter((item) => defaultTierIds.has(item.id))
            const bundle = bundleModels.length > 0 ? bundleModels : promptEvalModels
            const totalBytes = bundle.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0)
            const totalMb = Math.max(1, Math.round(totalBytes / (1024 * 1024)))
            const evalReady = bundle.every((item) => item.status === 'ready' && !item.disabled)
            const evalDownloading = bundle.some((item) => item.status === 'downloading')
            const evalHasAny = bundle.some((item) => item.status === 'ready')
            const evalFailed = bundle.find((item) => item.status === 'error')
            const downloadedBytes = bundle.reduce((sum, item) => {
              if (item.status === 'ready') return sum + (Number(item.bytes) || 0)
              if (item.status === 'downloading') return sum + (Number(item.downloadedBytes) || 0)
              return sum
            }, 0)
            const evalPct = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0
            const evalBadgeClass = evalReady ? 'is-ok' : evalFailed ? 'is-warn' : ''
            const evalStatusText = evalReady
              ? isEn
                ? 'Ready'
                : '已就绪'
              : evalDownloading
                ? isEn
                  ? `Downloading ${evalPct}%`
                  : `下载中 ${evalPct}%`
                : evalFailed
                  ? isEn
                    ? 'Failed'
                    : '下载失败'
                  : isEn
                    ? 'Not downloaded'
                    : '未下载'
            const evalTitle = isEn ? 'Prompt Attribution Bundle (local uncensored VLM)' : '提示词复盘包（端侧无审查 VLM）'
            const evalSub = isEn
              ? `Qwen3-VL + llama.cpp runtime (~${totalMb} MB) · verifies every clause against the finished image`
              : `Qwen3-VL + llama.cpp 运行时（约 ${totalMb} MB）· 逐条核对从句是否真的画进画面`
            const evalErrMsg = evalError || (evalFailed?.error ? String(evalFailed.error) : '')
            // 档位说明：默认高精档是实测结论（2B 会凭空确认不存在的物体），2B 仅作弱机备选。
            const tierNote = isEn
              ? 'Precision tier (4B) is the default: the 2B tier confidently confirms objects that are not in the image.'
              : '默认使用高精档（4B）：实测 2B 档会以高置信度确认画面里不存在的物体。'

            const downloadBundle = async () => {
              setEvalBusy(true)
              setEvalError('')
              try {
                const pending = bundle.filter((item) => item.status !== 'ready')
                const results = await Promise.all(pending.map((item) => downloadLocalModel(item.id)))
                const failed = results.find((res) => res && !res.ok)
                if (failed && aliveRef.current) {
                  setEvalError(String(failed.error || failed.message || (isEn ? 'Download failed' : '下载失败')))
                }
                await onRefreshModels?.()
              } catch (err) {
                if (aliveRef.current) setEvalError(String(err?.message || err))
              } finally {
                if (aliveRef.current) setEvalBusy(false)
              }
            }

            const clearBundle = async () => {
              setEvalBusy(true)
              setEvalError('')
              try {
                const installed = promptEvalModels.filter((item) => item.status === 'ready')
                await Promise.all(installed.map((item) => deleteLocalModel(item.id).catch(() => null)))
                await onRefreshModels?.()
              } catch (err) {
                if (aliveRef.current) setEvalError(String(err?.message || err))
              } finally {
                if (aliveRef.current) setEvalBusy(false)
              }
            }

            return (
              <div className="ofs-local-model-card" style={{ marginTop: 10 }}>
                <div className="ofs-local-model-head">
                  <span className="ofs-aux-glyph" aria-hidden="true">
                    <Icon name={evalReady ? 'check' : 'sparkles'} size={15} />
                  </span>
                  <div className="ofs-local-model-title-wrap">
                    <span className="ofs-local-model-title">{evalTitle}</span>
                    <span className="ofs-local-model-meta">{evalSub}</span>
                  </div>
                  <span className={`ofs-settings-block-badge ${evalBadgeClass}`.trim()}>
                    {evalStatusText}
                  </span>
                </div>
                {evalErrMsg ? (
                  <p className="ofs-shelf-error" role="alert">
                    {evalErrMsg}
                  </p>
                ) : null}
                <p className="ofs-local-model-meta">{tierNote}</p>
                <div className="ofs-local-model-actions">
                  {!evalReady ? (
                    <button
                      type="button"
                      className="ofs-chip"
                      disabled={evalBusy || evalDownloading}
                      onClick={() => void downloadBundle()}
                    >
                      {evalDownloading
                        ? isEn
                          ? `Downloading ${evalPct}%`
                          : `下载中 ${evalPct}%`
                        : isEn
                          ? `Download bundle (~${totalMb} MB)`
                          : `一键下载（约 ${totalMb} MB）`}
                    </button>
                  ) : null}
                  {evalHasAny ? (
                    <button
                      type="button"
                      className="ofs-chip"
                      disabled={evalBusy || evalDownloading}
                      onClick={() => void clearBundle()}
                    >
                      {isEn ? 'Clear cache' : '清理缓存'}
                    </button>
                  ) : null}
                </div>
              </div>
            )
          })()
        : null}
    </section>
  )
}
