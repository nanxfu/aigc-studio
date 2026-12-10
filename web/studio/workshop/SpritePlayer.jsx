import React from 'react'

import { formatText } from '../../logic/format.js'
import { loadImage } from './pixels.js'
import { Icon } from '../icons.jsx'

/** The frame under the playhead remains on the canvas when playback stops. */
export function SpritePlayer({ t, frames, sourceUrl, sourceWidth, sourceHeight, playing, frameMs, onTogglePlay, hidden = false }) {
  const [index, setIndex] = React.useState(0)
  const [image, setImage] = React.useState(null)
  const [failed, setFailed] = React.useState(false)
  const canvasRef = React.useRef(null)
  const stripRef = React.useRef(null)
  const indexRef = React.useRef(0)
  const count = frames.length
  const current = Math.min(index, Math.max(0, count - 1))
  const frame = frames[current]
  const frameKey = frames.map(item => `${item.x},${item.y},${item.w},${item.h}`).join('|')

  React.useEffect(() => {
    void frameKey
    indexRef.current = 0
    setIndex(0)
  }, [frameKey])

  React.useEffect(() => {
    let alive = true
    setImage(null)
    setFailed(false)
    setIndex(0)
    indexRef.current = 0
    loadImage(sourceUrl).then((next) => {
      if (!alive) return
      setImage(next)
      setFailed(!next)
    })
    return () => { alive = false }
  }, [sourceUrl])

  React.useEffect(() => {
    indexRef.current = current
    const canvas = canvasRef.current
    const context = canvas?.getContext?.('2d')
    if (!context || !image || !frame) return
    if (canvas.width !== frame.w) canvas.width = frame.w
    if (canvas.height !== frame.h) canvas.height = frame.h
    context.imageSmoothingEnabled = false
    context.clearRect(0, 0, frame.w, frame.h)
    context.drawImage(image, frame.x, frame.y, frame.w, frame.h, 0, 0, frame.w, frame.h)
  }, [image, frame, current])

  // Reveal only inside the frame strip; playback must never scroll the whole page.
  React.useEffect(() => {
    void current
    const strip = stripRef.current
    const active = strip?.querySelector('[aria-pressed="true"]')
    if (!active || hidden) return
    if (active.offsetLeft < strip.scrollLeft) strip.scrollLeft = active.offsetLeft
    else if (active.offsetLeft + active.offsetWidth > strip.scrollLeft + strip.clientWidth) {
      strip.scrollLeft = active.offsetLeft + active.offsetWidth - strip.clientWidth
    }
  }, [current, hidden])

  React.useEffect(() => {
    if (!playing || !image || !count || typeof requestAnimationFrame !== 'function') return undefined
    let raf = null
    let last = null
    const interval = Math.max(20, Number(frameMs) || 120)
    const tick = (time) => {
      if (document.hidden) { raf = null; return }
      if (last === null) last = time
      if (time - last >= interval) {
        const steps = Math.floor((time - last) / interval)
        last += steps * interval
        indexRef.current = (indexRef.current + steps) % count
        setIndex(indexRef.current)
      }
      raf = requestAnimationFrame(tick)
    }
    const resume = () => {
      if (document.hidden) {
        if (raf !== null) cancelAnimationFrame(raf)
        raf = null
      } else if (raf === null) { last = null; raf = requestAnimationFrame(tick) }
    }
    resume()
    document.addEventListener('visibilitychange', resume)
    return () => {
      if (raf !== null) cancelAnimationFrame(raf)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [playing, image, count, frameMs])

  function seek(value) {
    if (playing) onTogglePlay?.()
    const next = Math.max(0, Math.min(count - 1, Number(value) || 0))
    indexRef.current = next
    setIndex(next)
  }

  const positionText = formatText(t('studio.workshop.sprite.position'), { current: current + 1, total: count })
  return (
    <div className="ofs-sprite-player" hidden={hidden}>
      <div className="ofs-sprite-screen" role="group" tabIndex={0} aria-label={t('studio.workshop.sprite.frames')}
        aria-description={t('studio.workshop.sprite.keyboard')} onKeyDown={(event) => {
          if (event.key === ' ' && image) { event.preventDefault(); onTogglePlay?.(); return }
          const next = { ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: count - 1 }[event.key]
          if (next === undefined) return
          event.preventDefault()
          seek(next)
        }}>
        <canvas ref={canvasRef} className="ofs-sprite-canvas" aria-label={positionText} style={{ aspectRatio: frame ? `${frame.w} / ${frame.h}` : '1' }} />
        {!image ? <p role="status">{t(failed ? 'studio.workshop.sprite.loadFailed' : 'studio.workshop.sprite.loading')}</p> : null}
      </div>
      <div className="ofs-sprite-timeline">
        <div className="ofs-sprite-readout">
          <div className="ofs-sprite-controls">
            <button type="button" className="ofs-sprite-step" aria-label={t('studio.workshop.sprite.previous')}
              title={t('studio.workshop.sprite.previous')} disabled={!image || current === 0} onClick={() => seek(current - 1)}><Icon name="chevronLeft" size={14} /></button>
            <button type="button" className="ofs-sprite-play" disabled={!image} onClick={onTogglePlay}
              aria-label={t(playing ? 'studio.workshop.pause' : 'studio.workshop.play')} aria-pressed={playing}>
              <Icon name={playing ? 'pause' : 'play'} size={14} />{t(playing ? 'studio.workshop.pause' : 'studio.workshop.play')}
            </button>
            <button type="button" className="ofs-sprite-step" aria-label={t('studio.workshop.sprite.next')}
              title={t('studio.workshop.sprite.next')} disabled={!image || current === count - 1} onClick={() => seek(current + 1)}><Icon name="chevronRight" size={14} /></button>
            <span>{positionText}</span>
          </div>
          <span className="ofs-sprite-hint">{t('studio.workshop.sprite.seekHint')}</span>
        </div>
        <input type="range" min={0} max={Math.max(0, count - 1)} value={current} step={1}
          aria-label={t('studio.workshop.sprite.playhead')} aria-valuetext={positionText}
          onChange={(event) => seek(event.target.value)} />
        <div ref={stripRef} className="ofs-sprite-frames" role="group" aria-label={t('studio.workshop.sprite.frames')}>
          {frames.map((item, number) => {
            const width = Number(sourceWidth) || image?.naturalWidth || item.w
            const height = Number(sourceHeight) || image?.naturalHeight || item.h
            return (
              <button key={item.name || number} type="button" className="ofs-sprite-frame" aria-pressed={number === current}
                aria-label={formatText(t('studio.workshop.sprite.position'), { current: number + 1, total: count })}
                onClick={() => seek(number)}>
                <span style={{ backgroundImage: `url("${sourceUrl}")`,
                  backgroundSize: `${width / item.w * 100}% ${height / item.h * 100}%`,
                  backgroundPosition: `${width > item.w ? item.x / (width - item.w) * 100 : 0}% ${height > item.h ? item.y / (height - item.h) * 100 : 0}%` }} />
                <small>{number + 1}</small>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
