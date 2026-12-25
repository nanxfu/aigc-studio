import React from 'react'

/** 已保存的凭据只显示状态；更换时才展开输入，原值从不回传到界面。 */
export function CredentialField({ t, label, configured, value, clearPending, onChange, onClear, placeholder, savedLabel, clearLabel, pendingLabel, hint, link = null, savedView = null, focusInput = false, onBlur, onPaste }) {
  const [editing, setEditing] = React.useState(focusInput)
  const previousView = React.useRef(savedView)
  const inputRef = React.useRef(null)
  const inputId = React.useId()
  const showInput = !configured || editing || Boolean(value) || clearPending

  React.useEffect(() => {
    if (previousView.current !== savedView) setEditing(false)
    previousView.current = savedView
  }, [savedView])
  React.useEffect(() => {
    if (editing || focusInput) inputRef.current?.focus()
  }, [editing, focusInput])

  return (
    <div className="ofs-settings-field">
      <div className="ofs-settings-label-row ofs-credential-head">
        <div className="ofs-settings-inline">
          <label className="ofs-settings-label" htmlFor={showInput ? inputId : undefined}>{label}</label>
          {link}
        </div>
        {configured ? (
          <div className="ofs-settings-inline">
            <span className="ofs-settings-muted" role="status">{clearPending ? pendingLabel : savedLabel}</span>
            {!showInput ? (
              <button type="button" className="ofs-settings-text-btn" onClick={() => setEditing(true)}>
                {t('studio.settings.credential.change')}
              </button>
            ) : null}
            {!clearPending ? <button type="button" className="ofs-settings-text-btn" onClick={onClear}>{clearLabel}</button> : null}
          </div>
        ) : null}
      </div>
      {showInput ? (
        <>
          <input
            id={inputId}
            ref={inputRef}
            className="ofs-settings-input"
            type="password"
            autoComplete="off"
            aria-label={label}
            value={value}
            placeholder={placeholder}
            onChange={(event) => onChange(event.target.value)}
            onBlur={onBlur}
            onPaste={onPaste}
          />
          {hint ? <small className="ofs-settings-hint">{hint}</small> : null}
        </>
      ) : null}
    </div>
  )
}
