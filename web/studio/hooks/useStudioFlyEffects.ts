/**
 * 舞台副本飞入（设为参考图）与任务加入队列抛物线飞入动效状态。
 */

import React from 'react'

import { referenceUrlOf } from '../../logic/reference.js'
import { getStudioDomNode, getStudioDomRect } from '../studioDomRefs.js'

export interface DomRectLike {
  left: number
  top: number
  width: number
  height: number
}

export interface ReferenceFlyState {
  id: string
  path: string
  url: string
  fromRect: DomRectLike
}

export interface QueueFlyState {
  id: string
  fromRect: DomRectLike
  url: string
}

export function useStudioFlyEffects() {
  const [referenceFly, setReferenceFly] = React.useState<ReferenceFlyState | null>(null)
  const [queueFly, setQueueFly] = React.useState<QueueFlyState | null>(null)
  const [justQueuedAt, setJustQueuedAt] = React.useState(0)
  const justQueuedTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(
    () => () => {
      if (justQueuedTimerRef.current) clearTimeout(justQueuedTimerRef.current)
    },
    [],
  )

  const captureStagePrintRect = React.useCallback((): DomRectLike | null => {
    return (getStudioDomRect('stagePrint') as DomRectLike | null) || null
  }, [])

  const triggerReferenceFly = React.useCallback(
    (target: { image?: { path?: string; url?: string } } | null | undefined, fromRect: DomRectLike | null) => {
      if (!fromRect || !target?.image?.path) return
      const url = target.image.url || referenceUrlOf(target.image.path)
      if (!url) return
      setReferenceFly({
        id: `${Date.now()}-${Math.random()}`,
        path: target.image.path,
        url,
        fromRect,
      })
    },
    [],
  )

  const clearReferenceFly = React.useCallback(() => {
    setReferenceFly(null)
  }, [])

  const captureGenerateOriginRect = React.useCallback((): DomRectLike | null => {
    if (typeof document === 'undefined') return null
    const active = document.activeElement
    const trigger =
      (active &&
        typeof active.closest === 'function' &&
        active.closest('.ofs-generate, .ofs-tool-submit, .ofs-chat-send, .ofs-dock-button')) ||
      getStudioDomNode('generateOrigin', 'toolSubmit', 'chatSend')
    if (!trigger || typeof trigger.getBoundingClientRect !== 'function') return null
    const rect = trigger.getBoundingClientRect()
    if (!rect || rect.width <= 0 || rect.height <= 0) return null
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
  }, [])

  const triggerQueueFly = React.useCallback((fromRect: DomRectLike | null, meta: { url?: string } = {}) => {
    if (justQueuedTimerRef.current) clearTimeout(justQueuedTimerRef.current)
    setJustQueuedAt(Date.now())
    justQueuedTimerRef.current = setTimeout(() => {
      setJustQueuedAt(0)
      justQueuedTimerRef.current = null
    }, 900)
    if (!fromRect) return
    setQueueFly({
      id: `${Date.now()}-${Math.random()}`,
      fromRect,
      url: typeof meta.url === 'string' ? meta.url : '',
    })
  }, [])

  const clearQueueFly = React.useCallback(() => {
    setQueueFly(null)
  }, [])

  return {
    referenceFly,
    queueFly,
    justQueuedAt,
    captureStagePrintRect,
    triggerReferenceFly,
    clearReferenceFly,
    captureGenerateOriginRect,
    triggerQueueFly,
    clearQueueFly,
  }
}
