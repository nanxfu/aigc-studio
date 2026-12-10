import React from 'react'

import { imageRect, motionAllowed, motionDurationFor, takeWorkMotion } from '../workMotion.js'

const ARTWORK = '.ofs-mask-photo, .ofs-outpaint-photo, .ofs-inline-stage img, .ofs-compare-image, .ofs-image'

/** The artwork stays put while its editing surface changes around it. */
export function useStageTransition(stageRef, context, path, enabled = true) {
  const previous = React.useRef(null)

  React.useLayoutEffect(() => {
    void context
    const stage = stageRef.current
    if (!stage?.querySelector) return
    const image = enabled ? stage.querySelector(ARTWORK) : null
    const old = previous.current
    let overlay = null
    let animation = null
    let movement = null
    let disposed = false
    const clean = () => { animation?.cancel(); movement?.cancel(); overlay?.remove(); overlay = null }
    const remember = () => {
      const rect = imageRect(image)
      if (image?.complete && image.naturalWidth && rect) previous.current = { path, rect, url: image.currentSrc || image.src }
    }
    if (!image) { previous.current = null; return }
    // Keep only a decoded previous frame while the selected image loads.
    if (old && motionAllowed() && stage.ownerDocument?.body) {
      overlay = stage.ownerDocument.createElement('img')
      overlay.src = old.url
      overlay.alt = ''
      overlay.setAttribute('aria-hidden', 'true')
      overlay.className = 'ofs-stage-handoff'
      Object.assign(overlay.style, { position: 'fixed', pointerEvents: 'none', zIndex: '8',
        left: `${old.rect.left}px`, top: `${old.rect.top}px`, width: `${old.rect.width}px`, height: `${old.rect.height}px`,
        objectFit: 'fill', borderRadius: '3px', margin: '0' })
      stage.ownerDocument.body.append(overlay)
    }
    function ready() {
      if (disposed || !image.naturalWidth) { clean(); return }
      const to = imageRect(image)
      const handoff = takeWorkMotion(path)
      const from = handoff || (old?.path === path ? old.rect : null)
      const canMove = motionAllowed() && to && typeof image.animate === 'function'
      const moveDuration = canMove ? motionDurationFor('stage', 260) : 0
      const fadeDuration = canMove ? motionDurationFor('stage-fade', from ? 120 : 210) : 0
      if (canMove && from && moveDuration > 0) {
        const dx = from.left - to.left
        const dy = from.top - to.top
        const scaleX = from.width / to.width
        const scaleY = from.height / to.height
        if (Math.abs(dx) + Math.abs(dy) + Math.abs(scaleX - 1) + Math.abs(scaleY - 1) > 0.5) {
          // Move the editing plane as a whole so the mask and its photo never separate.
          const plane = image.closest('.ofs-mask-stage') || image
          movement = plane.animate([
            { transform: `translate(${dx}px, ${dy}px) scale(${scaleX}, ${scaleY})`, transformOrigin: 'top left' },
            { transform: 'none', transformOrigin: 'top left' },
          ], { duration: moveDuration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
        }
      }
      if (overlay && canMove && fadeDuration > 0) {
        animation = overlay.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: fadeDuration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        })
        animation.onfinish = () => { overlay?.remove(); overlay = null }
      } else { overlay?.remove(); overlay = null }
      remember()
    }
    image.addEventListener('load', ready)
    image.addEventListener('error', clean)
    const onVisibility = () => { if (stage.ownerDocument.hidden) clean() }
    stage.ownerDocument.addEventListener('visibilitychange', onVisibility)
    if (image.complete) ready()
    const expiry = setTimeout(() => { overlay?.remove(); overlay = null }, 1500)
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(remember) : null
    resize?.observe(image)
    return () => {
      disposed = true
      clearTimeout(expiry)
      remember()
      clean()
      image.removeEventListener('load', ready)
      image.removeEventListener('error', clean)
      stage.ownerDocument.removeEventListener('visibilitychange', onVisibility)
      resize?.disconnect()
    }
  }, [stageRef, context, path, enabled])
}
