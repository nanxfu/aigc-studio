import React from 'react'

import { Icon } from '../icons.jsx'
import exampleImage from '../posters/inspire-4.webp'

export const DEMO_FEATURES = [
  { id: 'translate', icon: 'globe' },
  { id: 'polish', icon: 'sparkles' },
  { id: 'agent', icon: 'chat' },
]

const DIMENSIONS = ['light', 'material', 'composition', 'mood']

const POLISH_BASE = 'A plush red panda on a cream ceramic pedestal'

const POLISH_FRAGMENTS = {
  light: 'soft afternoon light from the side',
  material: 'detailed fuzzy fabric texture',
  composition: 'close-up composition, shallow depth of field',
  mood: 'warm cozy atmosphere',
}

/** An offline, authored sequence. No model requests or image jobs run in this preview. */
export function OnboardingDemo({ t, feature, reducedMotion, settled = false }) {
  const demoRef = React.useRef(null)
  const instant = reducedMotion || settled
  const duration = feature === 'translate' ? 9600 : 12800
  const [playing, setPlaying] = React.useState(!instant)
  const [visible, setVisible] = React.useState(true)
  const [elapsed, setElapsed] = React.useState(
    instant ? (feature === 'agent' ? 6800 : duration) : 0,
  )
  const [pageVisible, setPageVisible] = React.useState(
    () => typeof document === 'undefined' || !document.hidden,
  )
  const [confirmed, setConfirmed] = React.useState(false)
  const [pickedDims, setPickedDims] = React.useState(null)

  React.useEffect(() => {
    setElapsed(instant ? (feature === 'agent' ? 6800 : duration) : 0)
    setPlaying(!instant)
    setConfirmed(false)
    setPickedDims(null)
  }, [feature, instant, duration])

  React.useEffect(() => {
    const onVisibility = () => setPageVisible(!document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    const observer =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {
            threshold: 0.15,
          })
        : null
    if (demoRef.current) observer?.observe(demoRef.current)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      observer?.disconnect()
    }
  }, [])

  React.useEffect(() => {
    if (!playing || !visible || !pageVisible) return undefined
    let previous = performance.now()
    const timer = setInterval(() => {
      const now = performance.now()
      const delta = Math.min(now - previous, 1000)
      previous = now
      setElapsed((value) => Math.min(value + delta, duration))
    }, 80)
    return () => clearInterval(timer)
  }, [playing, visible, pageVisible, duration])

  React.useEffect(() => {
    if (elapsed >= duration || (feature === 'agent' && !confirmed && elapsed >= 6800))
      setPlaying(false)
  }, [elapsed, duration, feature, confirmed])

  const agent = feature === 'agent'
  const polish = feature === 'polish'
  const translate = feature === 'translate'
  const phase = elapsed < 900 ? 'input' : elapsed < 1800 ? 'working' : 'output'
  const activeDims = pickedDims ?? (elapsed >= 6200 ? ['light', 'composition'] : [])
  const orderedDims = DIMENSIONS.filter((id) => activeDims.includes(id))
  const merged = polish && (elapsed >= 8000 || (pickedDims !== null && pickedDims.length > 0))
  const polishText =
    orderedDims.length > 0
      ? `${POLISH_BASE}, ${orderedDims.map((id) => POLISH_FRAGMENTS[id]).join(', ')}.`
      : `${POLISH_BASE}.`
  const output = polish ? polishText : t(`onboarding.demo.${feature}.output`)
  const typingDone = instant || pickedDims !== null || elapsed >= 4400
  const typed = typingDone
    ? output
    : output.slice(0, Math.ceil(output.length * Math.min(1, Math.max(0, elapsed - 1800) / 2600)))
  const awaitingConfirmation = agent && !confirmed && elapsed >= 6800
  const imageReady = agent && confirmed && elapsed >= 10500
  const progress = Math.min(100, Math.round((elapsed / duration) * 100))

  function replay() {
    setConfirmed(false)
    setPickedDims(null)
    setElapsed(reducedMotion ? (agent ? 6800 : duration) : 0)
    setPlaying(!reducedMotion)
  }

  function toggleDimension(id) {
    const autoSelected = elapsed >= 6200
    setPlaying(false)
    setElapsed(duration)
    setPickedDims((prev) => {
      const base = prev ?? (autoSelected ? ['light', 'composition'] : [])
      return base.includes(id) ? base.filter((item) => item !== id) : [...base, id]
    })
  }

  return (
    <section
      ref={demoRef}
      className="ofs-onboarding-demo"
      aria-label={t('onboarding.demo.title')}
      data-feature={feature}
      data-phase={phase}
      data-playing={playing && visible && pageVisible ? 'true' : 'false'}
    >
      <div key={feature} className="ofs-onboarding-demo-stage">
        <div className="ofs-onboarding-demo-step is-active">
          <span className="ofs-onboarding-demo-node" aria-hidden="true" />
          <div className="ofs-onboarding-demo-source">
            <div className="ofs-onboarding-demo-head">
              <span className="ofs-onboarding-demo-label">
                {t(agent ? 'onboarding.demo.request' : 'onboarding.demo.original')}
              </span>
              {translate ? <span className="ofs-onboarding-demo-lang">ZH</span> : null}
            </div>
            <p>{t(`onboarding.demo.${feature}.input`)}</p>
          </div>
        </div>

        <div className={`ofs-onboarding-demo-step${phase !== 'input' ? ' is-active' : ''}`}>
          <span className="ofs-onboarding-demo-node" aria-hidden="true" />
          <div className={`ofs-onboarding-demo-action${phase !== 'input' ? ' is-active' : ''}`}>
            <Icon name={agent ? 'chat' : translate ? 'globe' : 'sparkles'} size={15} />
            <span>{t(`onboarding.demo.${feature}.action`)}</span>
            {translate ? (
              <span className="ofs-onboarding-demo-flow-tag" aria-hidden="true">
                ZH → EN
              </span>
            ) : null}
            {phase === 'working' ? (
              <span className="ofs-onboarding-demo-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            ) : null}
          </div>
        </div>

        <div
          className={`ofs-onboarding-demo-step is-last${phase === 'output' ? ' is-active' : ''}`}
        >
          <span className="ofs-onboarding-demo-node" aria-hidden="true" />
          <div
            className={`ofs-onboarding-demo-result${phase === 'output' ? ' is-visible' : ''}${agent ? ' is-agent' : ''}`}
          >
            <div className="ofs-onboarding-demo-result-body">
              <div className="ofs-onboarding-demo-head">
                <span className="ofs-onboarding-demo-label">
                  {t(agent ? 'onboarding.demo.plan' : 'onboarding.demo.result')}
                </span>
                {translate ? <span className="ofs-onboarding-demo-lang is-ink">EN</span> : null}
              </div>
              <p aria-hidden="true">
                {polish && typingDone ? (
                  <>
                    {POLISH_BASE}
                    {orderedDims.map((id) => (
                      <React.Fragment key={id}>
                        {', '}
                        <mark className="ofs-onboarding-demo-fragment" data-dim={id}>
                          {POLISH_FRAGMENTS[id]}
                        </mark>
                      </React.Fragment>
                    ))}
                    {'.'}
                  </>
                ) : (
                  <>
                    {typed || '\u00a0'}
                    {playing && phase === 'output' && elapsed < 4400 ? (
                      <span className="ofs-onboarding-demo-caret" />
                    ) : null}
                  </>
                )}
              </p>

              {polish ? (
                <div
                  className={`ofs-onboarding-demo-refinements${elapsed >= 4500 || pickedDims !== null ? ' is-visible' : ''}`}
                >
                  <div className="ofs-onboarding-demo-dimensions">
                    {DIMENSIONS.map((id) => {
                      const picked = activeDims.includes(id)
                      return (
                        <button
                          key={id}
                          type="button"
                          className={picked ? 'is-picked' : ''}
                          aria-pressed={picked}
                          onClick={() => toggleDimension(id)}
                        >
                          <Icon name={picked ? 'check' : 'plus'} size={12} />
                          <span>{t(`onboarding.demo.dimension.${id}`)}</span>
                        </button>
                      )
                    })}
                  </div>
                  <div className={`ofs-onboarding-demo-merge${merged ? ' is-visible' : ''}`}>
                    <Icon name="compare" size={14} />
                    <span>{t('onboarding.demo.polish.merge')}</span>
                  </div>
                </div>
              ) : null}

              {agent ? (
                <>
                  <div
                    className={`ofs-onboarding-demo-proposal${elapsed >= 4500 ? ' is-visible' : ''}`}
                  >
                    <div className="ofs-onboarding-demo-specs">
                      <span>SDXL Lightning</span>
                      <span>1024 × 1024</span>
                      <span>4 {t('onboarding.demo.steps')}</span>
                    </div>
                    <button
                      type="button"
                      className="ofs-chip"
                      disabled={elapsed < 6800 || confirmed}
                      onClick={() => {
                        setConfirmed(true)
                        setElapsed(instant ? duration : 7200)
                        setPlaying(!instant)
                      }}
                    >
                      {t('onboarding.demo.agent.confirm')}
                      <Icon name="chevronRight" size={14} />
                    </button>
                  </div>
                  <div className="ofs-onboarding-demo-agent-status">
                    {awaitingConfirmation ? (
                      <p className="ofs-onboarding-demo-interact">
                        {t('onboarding.demo.agent.try')}
                      </p>
                    ) : confirmed ? (
                      <div
                        className={`ofs-onboarding-demo-generation${imageReady ? ' is-done' : ''}`}
                        role="status"
                      >
                        <Icon name={imageReady ? 'check' : 'clock'} size={14} />
                        <span>
                          {t(
                            imageReady
                              ? 'onboarding.demo.agent.done'
                              : 'onboarding.demo.agent.queue',
                          )}
                        </span>
                      </div>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="ofs-onboarding-demo-result-note">
                  <Icon name="check" size={14} />
                  <span>{t(`onboarding.demo.${feature}.note`)}</span>
                </div>
              )}
            </div>

            {agent ? (
              <div
                className={`ofs-onboarding-demo-frame${imageReady ? ' is-ready' : ''}${awaitingConfirmation ? ' is-waiting' : ''}`}
              >
                {imageReady ? (
                  <figure className="ofs-onboarding-demo-print">
                    <img src={exampleImage} alt={t('onboarding.demo.agent.imageAlt')} />
                    <figcaption>{t('onboarding.demo.agent.imageCaption')}</figcaption>
                  </figure>
                ) : (
                  <div className="ofs-onboarding-demo-viewfinder" aria-hidden="true">
                    <span className="ofs-onboarding-demo-vf-ratio">1:1</span>
                    <Icon name={confirmed ? 'sparkles' : 'frame'} size={20} />
                    <span className="ofs-onboarding-demo-vf-state">
                      {confirmed
                        ? t('onboarding.demo.agent.queue')
                        : t('onboarding.demo.agent.frameWaiting')}
                    </span>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <p className="ofs-onboarding-sr" role="status">
        {phase === 'output' ? output : t(`onboarding.demo.${feature}.input`)}
      </p>

      <footer className="ofs-onboarding-demo-footer">
        <div className="ofs-onboarding-demo-track" aria-hidden="true">
          <span style={{ width: `${progress}%` }} />
        </div>
        <div className="ofs-onboarding-demo-bar">
          <span>{t('onboarding.demo.offline')}</span>
          <div>
            <button
              type="button"
              disabled={awaitingConfirmation}
              onClick={() => {
                if (elapsed >= duration) {
                  replay()
                  return
                }
                setPlaying((value) => !value)
              }}
              aria-label={t(playing ? 'onboarding.demo.pause' : 'onboarding.demo.play')}
            >
              <svg
                viewBox="0 0 20 20"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                aria-hidden="true"
              >
                {playing ? <path d="M7 4v12M13 4v12" /> : <path d="m6 3 10 7-10 7z" />}
              </svg>
            </button>
            <button type="button" onClick={replay} aria-label={t('onboarding.demo.replay')}>
              <Icon name="refresh" size={14} />
            </button>
          </div>
        </div>
      </footer>
    </section>
  )
}
