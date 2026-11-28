import React from 'react'

import { LIMITS } from '../../../shared/contract.js'
import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'

/** Draw a real, fixed seed immediately; leaving the field blank still means random per run. */
export function SeedField({ t, seed, patchForm, resetSeed }) {
  const [draw, setDraw] = React.useState({ count: 0, seed: '' })
  const hintId = React.useId()
  const seedText = String(seed ?? '').trim()
  const drawn = Boolean(seedText && draw.seed === seedText)

  function roll() {
    const range = LIMITS.seed.max + 1
    const random = typeof globalThis.crypto?.getRandomValues === 'function'
      ? globalThis.crypto.getRandomValues(new Uint32Array(1))[0]
      : Math.floor(Math.random() * 2 ** 32)
    let next = random % range
    if (String(next) === seedText) next = (next + 1) % range
    const value = String(next)
    patchForm({ seed: value })
    setDraw((previous) => ({ count: previous.count + 1, seed: value }))
  }

  return (
    <div className="ofs-field ofs-seed-field">
      <span className="ofs-field-label">{t('studio.seed')}</span>
      <div className="ofs-seed-row">
        <input
          type="text"
          inputMode="numeric"
          value={seed}
          placeholder={t('studio.random')}
          aria-label={t('studio.seed')}
          aria-describedby={hintId}
          onChange={(event) => patchForm({ seed: event.target.value })}
        />
        <button
          type="button"
          className="ofs-seed-roll"
          aria-label={t('studio.seed.roll')}
          title={t('studio.seed.roll')}
          onClick={roll}
        >
          <span key={draw.count} className="ofs-seed-die" data-rolled={draw.count > 0 ? 'true' : undefined}>
            <Icon name="dice" size={16} />
          </span>
        </button>
        <button
          type="button"
          className="ofs-text-action ofs-seed-reset"
          onClick={() => {
            setDraw({ count: 0, seed: '' })
            if (typeof resetSeed === 'function') resetSeed()
            else patchForm({ seed: '' })
          }}
          disabled={!seedText}
        >
          {t('studio.seed.reset')}
        </button>
      </div>
      <p id={hintId} className="ofs-seed-hint" role="status">
        {drawn ? <Icon name="check" size={11} /> : null}
        {drawn
          ? formatText(t('studio.seed.drawn'), { seed: seedText })
          : t(seedText ? 'studio.seed.fixedHint' : 'studio.seed.randomHint')}
      </p>
    </div>
  )
}
