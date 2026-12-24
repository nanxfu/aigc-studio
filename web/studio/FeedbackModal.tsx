/**
 * 应用内用户反馈弹窗：30 秒内完成提交，无需登录，与被动遥测开关解耦。
 *
 * 视觉与交互遵循「Monochrome Print Room」规范：
 *  - Portal 挂入 `.ofs-root`，使用 `usePresence` + `useFocusTrap` 支持 Esc / 遮罩关闭与焦点归还；
 *  - 分段控件复用 `.ofs-seg` + `useSlidingThumb` 选择反馈类型；
 *  - 诊断信息默认勾选但提供透明 JSON 预览折叠区，取消勾选后请求中 `includeDiagnostics: false`；
 *  - 提交失败（429 限流 / 网络异常）保留用户输入并在弹窗内联提示原因，同时保留 GitHub Issue 外链。
 */

import React from 'react'
import { createPortal } from 'react-dom'

import { FEEDBACK, VERSION } from '../../shared/contract.js'
import { trackUiEvent } from '../logic/telemetry.ts'
import { formatText } from '../logic/format.js'
import {
  type ApiError,
  type FeedbackCategory,
  type FeedbackClientContext,
  useFeedbackMutation,
} from '../query/useFeedbackMutation.ts'
import { bootstrap, desktop } from '../runtime.ts'
import { type FeedbackContext } from '../stores/useUiStore.ts'
import { useFocusTrap } from './hooks/useFocusTrap.js'
import { usePresence } from './hooks/usePresence.js'
import { useSlidingThumb } from './hooks/useSlidingThumb.js'
import { Icon } from './icons.jsx'

const GITHUB_NEW_ISSUE_URL = 'https://github.com/nanxfu/aigc-studio/issues/new'

export interface FeedbackModalProps {
  t: (key: string, vars?: Record<string, unknown>) => string
  lang?: string
  open: boolean
  context?: FeedbackContext | null
  onClose: () => void
  onSubmitted?: () => void
  onCopyMessage?: (text: string) => void
  returnFocusRef?: React.RefObject<HTMLElement | null>
}

function cleanMessageInput(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .trim()
}

function buildSanitizedClientContext(context: FeedbackContext | null | undefined): FeedbackClientContext {
  if (!context || typeof context !== 'object') return {}
  const out: FeedbackClientContext = {}
  if (typeof context.view === 'string' && context.view.trim()) out.view = context.view.trim()
  if (typeof context.provider === 'string' && context.provider.trim()) out.provider = context.provider.trim()
  if (typeof context.presetId === 'string' && context.presetId.trim()) out.presetId = context.presetId.trim()
  if (typeof context.sessionState === 'string' && context.sessionState.trim()) {
    out.sessionState = context.sessionState.trim()
  }
  if (typeof context.lastErrorCode === 'string' && context.lastErrorCode.trim()) {
    out.lastErrorCode = context.lastErrorCode.trim()
  }
  if (typeof context.errorKind === 'string' && context.errorKind.trim()) {
    out.errorKind = context.errorKind.trim()
  }
  if (typeof context.panelMode === 'string' && context.panelMode.trim()) {
    out.panelMode = context.panelMode.trim()
  }
  if (typeof context.mediaType === 'string' && context.mediaType.trim()) {
    out.mediaType = context.mediaType.trim()
  }
  return out
}

function feedbackErrorText(
  t: (key: string, vars?: Record<string, unknown>) => string,
  error: ApiError | null,
): string {
  if (!error) return ''
  if (error.code === 'feedback_rate_limited' || error.status === 429) {
    return t('studio.feedback.error.rateLimited')
  }
  if (error.code === 'feedback_network_error' || error.code === 'network' || error.code === 'timeout') {
    return t('studio.feedback.error.network')
  }
  if (error.code === 'feedback_empty') {
    return t('studio.feedback.error.empty')
  }
  if (error.code === 'feedback_too_long') {
    return formatText(t('studio.feedback.error.tooLong'), { max: FEEDBACK.maxMessageChars })
  }
  return t('studio.feedback.error.generic')
}

export function FeedbackModal({
  t,
  lang = 'zh',
  open,
  context = null,
  onClose,
  onSubmitted,
  onCopyMessage,
  returnFocusRef,
}: FeedbackModalProps) {
  const presence = usePresence(open, 175)
  const mutation = useFeedbackMutation()

  const [category, setCategory] = React.useState<FeedbackCategory>('bug')
  const [message, setMessage] = React.useState('')
  const [contact, setContact] = React.useState('')
  const [includeDiagnostics, setIncludeDiagnostics] = React.useState(true)
  const [previewOpen, setPreviewOpen] = React.useState(false)

  const panelRef = React.useRef<HTMLDivElement | null>(null)
  const messageRef = React.useRef<HTMLTextAreaElement | null>(null)
  const segRef = React.useRef<HTMLDivElement | null>(null)
  const titleId = React.useId()
  const messageId = React.useId()
  const contactId = React.useId()
  const diagCheckId = React.useId()
  const previewId = React.useId()

  const resetMutationRef = React.useRef(mutation.reset)
  resetMutationRef.current = mutation.reset
  const prevOpenRef = React.useRef(false)
  const initialCategory =
    context?.category && (FEEDBACK.categories as readonly string[]).includes(context.category)
      ? context.category
      : 'bug'

  React.useEffect(() => {
    if (open && !prevOpenRef.current) {
      setCategory(initialCategory)
      setMessage('')
      setContact('')
      setIncludeDiagnostics(true)
      setPreviewOpen(false)
      resetMutationRef.current()
      trackUiEvent('feedback_opened', {
        category: initialCategory,
        ...(context?.view ? { source: String(context.view).slice(0, 32) } : { source: 'manual' }),
        ...(context?.lastErrorCode ? { errorCode: String(context.lastErrorCode).slice(0, 48) } : {}),
      })
    }
    prevOpenRef.current = open
  }, [open, initialCategory, context?.view, context?.lastErrorCode])

  useSlidingThumb(segRef, category)

  useFocusTrap({
    active: open,
    panelRef,
    initialFocusRef: messageRef,
    returnFocusRef,
    onClose: presence.exiting ? undefined : onClose,
  })

  const clientContext = React.useMemo(() => buildSanitizedClientContext(context), [context])

  const previewJson = React.useMemo(() => {
    const runtimeInfo = bootstrap()
    const payload = {
      category,
      version: VERSION,
      os: runtimeInfo.platform || 'desktop',
      lang,
      includeDiagnostics,
      context: includeDiagnostics ? clientContext : {},
    }
    return JSON.stringify(payload, null, 2)
  }, [category, lang, includeDiagnostics, clientContext])

  const portalHost = React.useMemo(
    () => (presence.mounted && typeof document !== 'undefined' ? document.querySelector('.ofs-root') || document.body : null),
    [presence.mounted],
  )

  if (!presence.mounted) return null

  const cleanedMessage = cleanMessageInput(message)
  const charCount = cleanedMessage.length
  const overLimit = charCount > FEEDBACK.maxMessageChars
  const canSubmit = charCount > 0 && !overLimit && !mutation.isPending
  const errorMessage = mutation.isError ? feedbackErrorText(t, mutation.error) : ''
  const isNetworkError = Boolean(
    mutation.isError &&
      (mutation.error?.code === 'feedback_network_error' ||
        mutation.error?.code === 'network' ||
        mutation.error?.code === 'timeout'),
  )

  const categories: Array<{ id: FeedbackCategory; label: string }> = [
    { id: 'bug', label: t('studio.feedback.category.bug') },
    { id: 'feature', label: t('studio.feedback.category.feature') },
    { id: 'other', label: t('studio.feedback.category.other') },
  ]

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSubmit) return
    try {
      await mutation.mutateAsync({
        category,
        message: cleanedMessage,
        contact: contact.trim().slice(0, FEEDBACK.maxContactChars),
        includeDiagnostics,
        ...(includeDiagnostics ? { clientContext } : {}),
      })
      onClose()
      onSubmitted?.()
    } catch {
      // 错误状态交由 mutation.isError 在弹窗内联展示，保留用户输入内容。
    }
  }

  function handleOpenGithub(event: React.MouseEvent<HTMLAnchorElement>) {
    const bridge = desktop()
    if (bridge && typeof bridge.openExternal === 'function') {
      event.preventDefault()
      void bridge.openExternal(GITHUB_NEW_ISSUE_URL)
    }
  }

  const node = (
    <div
      className="ofs-feedback"
      data-exiting={presence.exiting ? 'true' : undefined}
      role="presentation"
      onClick={presence.exiting ? undefined : onClose}
    >
      <div
        className="ofs-feedback-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={panelRef}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="ofs-feedback-head">
          <h2 id={titleId} className="ofs-feedback-title">
            {t('studio.feedback.title')}
          </h2>
          <button
            type="button"
            className="ofs-icon-btn"
            onClick={onClose}
            title={t('studio.feedback.close')}
            aria-label={t('studio.feedback.close')}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <form className="ofs-feedback-form" onSubmit={handleSubmit}>
          <div className="ofs-feedback-body">
            <div className="ofs-feedback-field">
              <span className="ofs-feedback-label">{t('studio.feedback.categoryLabel')}</span>
              <div
                className="ofs-seg ofs-feedback-seg"
                ref={segRef}
                role="radiogroup"
                aria-label={t('studio.feedback.categoryLabel')}
              >
                <span className="ofs-seg-thumb" aria-hidden="true" />
                {categories.map((item) => {
                  const selected = category === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-thumb-key={item.id}
                      data-thumb-active={selected ? 'true' : undefined}
                      className={selected ? 'is-on' : undefined}
                      onClick={() => setCategory(item.id)}
                    >
                      {item.label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="ofs-feedback-field">
              <div className="ofs-feedback-label-row">
                <label className="ofs-feedback-label" htmlFor={messageId}>
                  {t('studio.feedback.messageLabel')}
                </label>
                <span className={`ofs-feedback-count${overLimit ? ' is-error' : ''}`}>
                  {charCount} / {FEEDBACK.maxMessageChars}
                </span>
              </div>
              <textarea
                id={messageId}
                ref={messageRef}
                className="ofs-feedback-textarea"
                value={message}
                maxLength={FEEDBACK.maxMessageChars}
                placeholder={t('studio.feedback.messagePlaceholder')}
                onChange={(event) => setMessage(event.target.value)}
              />
            </div>

            <div className="ofs-feedback-field">
              <label className="ofs-feedback-label" htmlFor={contactId}>
                {t('studio.feedback.contactLabel')}
              </label>
              <input
                id={contactId}
                type="text"
                className="ofs-feedback-input"
                value={contact}
                maxLength={FEEDBACK.maxContactChars}
                placeholder={t('studio.feedback.contactPlaceholder')}
                onChange={(event) => setContact(event.target.value)}
              />
              <p className="ofs-feedback-hint">{t('studio.feedback.contactHint')}</p>
            </div>

            <div className="ofs-feedback-diag">
              <label className="ofs-feedback-check" htmlFor={diagCheckId}>
                <input
                  id={diagCheckId}
                  type="checkbox"
                  checked={includeDiagnostics}
                  onChange={(event) => setIncludeDiagnostics(event.target.checked)}
                />
                <span>{t('studio.feedback.includeDiagnostics')}</span>
              </label>
              <p className="ofs-feedback-hint">{t('studio.feedback.diagnosticsHint')}</p>

              <button
                type="button"
                className="ofs-feedback-preview-toggle"
                aria-expanded={previewOpen}
                aria-controls={previewId}
                onClick={() => setPreviewOpen((prev) => !prev)}
              >
                <Icon
                  name="chevronDown"
                  size={13}
                  className={previewOpen ? 'ofs-feedback-chevron is-open' : 'ofs-feedback-chevron'}
                />
                {t('studio.feedback.previewToggle')}
              </button>

              {previewOpen ? (
                <pre id={previewId} className="ofs-feedback-preview">
                  {previewJson}
                </pre>
              ) : null}
            </div>

            {errorMessage ? (
              <div className="ofs-feedback-error" role="alert">
                <Icon name="alert" size={15} />
                <span className="ofs-feedback-error-text">{errorMessage}</span>
                {isNetworkError && cleanedMessage && onCopyMessage ? (
                  <button
                    type="button"
                    className="ofs-chip ofs-feedback-copy-btn"
                    onClick={() => onCopyMessage(cleanedMessage)}
                  >
                    {t('studio.feedback.copyContent')}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <footer className="ofs-feedback-foot">
            <a
              className="ofs-feedback-github"
              href={GITHUB_NEW_ISSUE_URL}
              target="_blank"
              rel="noreferrer noopener"
              onClick={handleOpenGithub}
            >
              {t('studio.feedback.githubLink')}
            </a>
            <button
              type="submit"
              className="ofs-btn is-primary"
              disabled={!canSubmit}
            >
              {mutation.isPending ? t('studio.feedback.submitting') : t('studio.feedback.submit')}
            </button>
          </footer>
        </form>
      </div>
    </div>
  )

  return portalHost ? createPortal(node, portalHost) : node
}
