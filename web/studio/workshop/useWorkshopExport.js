/** Save/export concerns for workshop results (asset payload + SVG clipboard). */

import React from 'react'

import { WORKSHOP } from '../../../shared/contract.js'
import { useSaveWorkshopAssetMutation } from '../../query/useWorkshopMutations.ts'
import { channelLabelOf, workKeyOf, workNameOf } from './workshopState.js'

function svgStatsOf(svg) {
  if (typeof svg !== 'string' || !svg.trim()) return null
  const matches = svg.match(/<(?:path|circle|rect|polygon|polyline|line|ellipse)\b/gi)
  const paths = matches ? matches.length : 0
  const bytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(svg).length : svg.length
  const kb = Math.max(0.1, Math.round((bytes / 1024) * 10) / 10)
  return { paths, kb }
}

export function useWorkshopExport({
  t,
  ui,
  actions,
  dispatch,
  tool,
  sourcePath,
  activeWork,
  setSavedWorks,
  selfSavedPathRef,
  resultSvg,
  fetchedSvg,
}) {
  const saveAssetMutation = useSaveWorkshopAssetMutation()
  const activeSvgText = resultSvg || fetchedSvg
  const svgStats = React.useMemo(() => svgStatsOf(activeSvgText), [activeSvgText])

  function payloadOf(target) {
    if (!target || !target.primary || !target.primary.data) return null
    const channels = Array.isArray(target.channels) ? target.channels : []
    const cleanChannels = channels
      .filter((item) => item && item.role && typeof item.data === 'string' && item.data)
      .slice(0, WORKSHOP.channels.maxCount)
      .map((item) => ({
        role: item.role,
        label: item.label || channelLabelOf(t, item.role),
        format: item.format || 'png',
        data: item.data,
      }))
    const toolId = WORKSHOP.tools.includes(target.tool) ? target.tool : tool
    const baseName = workNameOf(activeWork && activeWork.image) || 'workshop'
    return {
      base: sourcePath ? { path: sourcePath } : undefined,
      tool: toolId,
      name: `${baseName.replace(/\.[a-z0-9]+$/i, '')}-${toolId}.png`.slice(0, WORKSHOP.save.maxNameChars),
      primary: {
        data: target.primary.data,
        width: Number(target.primary.width) || 0,
        height: Number(target.primary.height) || 0,
      },
      channels: cleanChannels,
      meta: target.meta && typeof target.meta === 'object' ? target.meta : undefined,
    }
  }

  async function commitResult(nextResult, toastKey, options = {}) {
    if (!nextResult) return null
    const payload = payloadOf(nextResult)
    dispatch({ type: 'SET_RESULT', result: nextResult })
    if (!payload) {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.canvasUnavailable') })
      return null
    }
    dispatch({ type: 'SET_BUSY', busy: 'save' })
    try {
      let entry
      try {
        entry = await saveAssetMutation.mutateAsync(payload)
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        dispatch({
          type: 'SET_STATUS',
          status: `${t('studio.workshop.saveFailed')}${message ? `：${message}` : ''}`,
        })
        if (ui && typeof ui.showToast === 'function') ui.showToast(t('studio.workshop.saveFailed'), 'error')
        return null
      }
      if (entry && entry.image) {
        selfSavedPathRef.current = entry.image.path || ''
        setSavedWorks((previous) => [entry, ...previous.filter((item) => workKeyOf(item) !== workKeyOf(entry))])
      }
      dispatch({
        type: 'COMMIT_SAVED',
        result: nextResult,
        entry,
        autoChannel: options.autoChannel || '',
        opDone: options.opDone,
      })
      if (entry && entry.image && actions && typeof actions.workshopSaved === 'function') {
        actions.workshopSaved(entry)
      }
      if (ui && typeof ui.showToast === 'function') {
        ui.showToast(t(toastKey || 'studio.workshop.saved'), 'success')
      }
      return entry
    } finally {
      dispatch({ type: 'SET_BUSY', busy: '' })
    }
  }

  function handleCopySvg() {
    if (!activeSvgText) return
    if (ui && typeof ui.copyText === 'function') {
      ui.copyText(activeSvgText, t('studio.workshop.vector.copied'))
      return
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(activeSvgText).then(() => {
        if (ui && typeof ui.showToast === 'function') ui.showToast(t('studio.workshop.vector.copied'), 'success')
      }).catch(() => {})
    }
  }

  return { payloadOf, commitResult, handleCopySvg, activeSvgText, svgStats }
}
