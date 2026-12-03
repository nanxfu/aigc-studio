import React from 'react'

import { chatDecisionOf } from '../../../shared/chat-decision.js'
import { Icon } from '../icons.jsx'

/** A proposal is answered in place, so the question and the decision survive in history. */
export function ChatDecisionCard({ t, message, resolve, disabled, onCustom, children }) {
  const decision = chatDecisionOf(message.decision)
  if (!decision) return null
  const selected = decision.options.find(option => option.value === message.decision.selected)
  const closed = Boolean(selected || message.decision.dismissed)
  return (
    <div className={`ofs-msg-card ofs-decision${closed ? ' is-resolved' : ''}`}>
      {message.text?.trim() ? <p className="ofs-decision-context">{message.text}</p> : null}
      {children}
      <p className="ofs-decision-question">{decision.question}</p>
      {closed ? (
        <p className="ofs-decision-receipt" role="status">
          <Icon name={selected ? 'check' : 'message'} size={13} />
          <span>{selected ? `${t('studio.chat.decision.selected')}${selected.label}` : t('studio.chat.decision.dismissed')}</span>
        </p>
      ) : (
        <>
          <div className="ofs-decision-options" role="group" aria-label={decision.question}>
            {decision.options.map(option => (
              <button
                type="button"
                className="ofs-decision-option"
                key={option.value}
                disabled={disabled || typeof resolve !== 'function'}
                onClick={() => resolve(message.id, option.value)}
              >
                <span className="ofs-decision-option-body">
                  <span className="ofs-decision-option-title">
                    <span>{option.label}</span>
                    {option.recommended ? <span className="ofs-decision-recommended">{t('studio.chat.decision.recommended')}</span> : null}
                  </span>
                  {option.description ? <span className="ofs-decision-description">{option.description}</span> : null}
                </span>
                <Icon name="chevronRight" size={14} className="ofs-decision-arrow" />
              </button>
            ))}
          </div>
          <button type="button" className="ofs-decision-custom" disabled={disabled} onClick={onCustom}>
            {t('studio.chat.decision.custom')}
          </button>
          <p className="ofs-decision-hint">{t('studio.chat.decision.hint')}</p>
        </>
      )}
    </div>
  )
}
