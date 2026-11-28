import React from 'react'

import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'

/** Read an idea on the paper before bringing its exact text into the prompt. */
export function InspirationPicker({ t, keys, onUse }) {
  const [hovered, setHovered] = React.useState('')
  const [focused, setFocused] = React.useState('')
  const [chosen, setChosen] = React.useState('')
  const chosenKey = keys.includes(chosen) ? chosen : ''
  const previewKey = [hovered, focused, chosenKey].find((key) => keys.includes(key)) || ''
  const descriptionId = React.useId()

  return (
    <div className="ofs-inspiration">
      <div className="ofs-examples" onPointerLeave={() => setHovered('')}>
        <span className="ofs-examples-label">{t('studio.stage.examples')}</span>
        {keys.map((key) => (
          <button
            type="button"
            key={key}
            className={`ofs-example${chosenKey === key ? ' is-chosen' : ''}`}
            aria-describedby={previewKey === key ? descriptionId : undefined}
            onPointerEnter={(event) => {
              if (event.pointerType !== 'touch') setHovered(key)
            }}
            onFocus={() => setFocused(key)}
            onBlur={() => setFocused('')}
            onClick={() => {
              onUse(t(key))
              setChosen(key)
            }}
          >
            {t(`${key}.label`)}
          </button>
        ))}
      </div>
      <p id={descriptionId} className="ofs-inspiration-preview">
        {previewKey ? t(previewKey) : t('studio.inspire.previewHint')}
      </p>
      <p className="ofs-inspiration-status" role="status">
        {chosenKey ? (
          <><Icon name="check" size={12} />{formatText(t('studio.inspire.added'), { label: t(`${chosenKey}.label`) })}</>
        ) : null}
      </p>
    </div>
  )
}
