import React from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fallbackTranslate } from '../i18n.js'
import { createStudioQueryClient } from '../query/client.ts'
import { useUiStore } from '../stores/useUiStore.ts'
import { FeedbackModal } from '../studio/FeedbackModal.tsx'
import { GuidanceCard } from '../studio/GuidanceCard.jsx'
import { HostStateContext } from '../studio/HostStateContext.tsx'
import { LogsDrawer } from '../studio/LogsDrawer.jsx'
import { TopBar } from '../studio/TopBar.jsx'

const t = fallbackTranslate('zh')

const apiMock = vi.hoisted(() => ({
  submitFeedback: vi.fn(),
}))

vi.mock('../api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.ts')>()
  return {
    ...actual,
    submitFeedback: apiMock.submitFeedback,
  }
})

function FeedbackHarness({
  initialOpen = true,
  context = null,
  onSubmitted = vi.fn(),
  onCloseExternal,
}: {
  initialOpen?: boolean
  context?: Record<string, unknown> | null
  onSubmitted?: () => void
  onCloseExternal?: () => void
}) {
  const [queryClient] = React.useState(() => createStudioQueryClient())
  const open = useUiStore((s) => s.feedbackOpen)
  const storeContext = useUiStore((s) => s.feedbackContext)
  const closeFeedback = useUiStore((s) => s.closeFeedback)

  return (
    <QueryClientProvider client={queryClient}>
      <div className="ofs-root">
        <FeedbackModal
          t={t}
          lang="zh"
          open={initialOpen ? true : open}
          context={context ?? storeContext}
          onClose={() => {
            closeFeedback()
            onCloseExternal?.()
          }}
          onSubmitted={onSubmitted}
          onCopyMessage={vi.fn()}
        />
      </div>
    </QueryClientProvider>
  )
}

describe('FeedbackModal & triggers', () => {
  beforeEach(() => {
    useUiStore.getState().reset()
    apiMock.submitFeedback.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('opens from TopBar and LogsDrawer, closes on Escape, and restores focus', async () => {
    const user = userEvent.setup()
    const openFeedback = vi.fn()

    const { rerender } = render(
      <QueryClientProvider client={createStudioQueryClient()}>
        <HostStateContext.Provider
          value={{
            state: {
              version: '0.24.1',
              provider: 'local-gpu',
              session: { state: 'error', error: { code: 'model_load_failed' } },
              lastJob: { error: { code: 'model_load_failed' } },
            },
            refresh: vi.fn(),
            isLoading: false,
            isFetching: false,
            error: null,
          } as any}
        >
          <TopBar
            t={t}
            isEn={false}
            ui={{
              view: 'studio',
              setView: vi.fn(),
              openLogs: vi.fn(),
              openSettings: vi.fn(),
              openFeedback,
            }}
            compute={{
              provider: 'local-gpu',
              session: { state: 'ready', provider: 'local-gpu' },
              presets: [],
              pendingJobs: [],
              retainedJobs: [],
              queueJobs: [],
            }}
            form={{
              form: { presetId: 'flux2-klein-4b', mediaType: 'image' },
              patchForm: vi.fn(),
              selectPreset: vi.fn(),
            }}
            library={{}}
            actions={{}}
          />
        </HostStateContext.Provider>
      </QueryClientProvider>,
    )

    const topBtn = screen.getByRole('button', { name: t('studio.feedback.open') })
    await user.click(topBtn)
    expect(openFeedback).toHaveBeenCalledTimes(1)
    expect(openFeedback.mock.calls[0][1]).toMatchObject({
      view: 'studio',
      provider: 'local-gpu',
      presetId: 'flux2-klein-4b',
    })

    const onCloseLogs = vi.fn()
    rerender(
      <QueryClientProvider client={createStudioQueryClient()}>
        <HostStateContext.Provider
          value={{
            state: {
              version: '0.24.1',
              provider: 'colab',
              session: { state: 'error', error: { code: 'tunnel_timeout' } },
              lastJob: { error: { code: 'generate_failed' } },
            },
            refresh: vi.fn(),
            isLoading: false,
            isFetching: false,
            error: null,
          } as any}
        >
          <LogsDrawer
            t={t}
            ui={{ copyText: vi.fn(), openFeedback }}
            compute={{ provider: 'colab', session: { state: 'error' } }}
            logs={{ status: 'empty', lines: [], hostLines: [] }}
            onClose={onCloseLogs}
          />
        </HostStateContext.Provider>
      </QueryClientProvider>,
    )

    const logsBtn = screen.getByRole('button', { name: t('studio.feedback.reportIssue') })
    await user.click(logsBtn)
    expect(onCloseLogs).toHaveBeenCalledTimes(1)
    expect(openFeedback).toHaveBeenCalledTimes(2)
    expect(openFeedback.mock.calls[1][1]).toMatchObject({
      category: 'bug',
      provider: 'colab',
      lastErrorCode: 'generate_failed',
    })

    // Esc closes modal and returns focus to opener
    cleanup()
    const opener = document.createElement('button')
    opener.textContent = 'trigger'
    document.body.appendChild(opener)
    opener.focus()

    const onClose = vi.fn()
    const { unmount } = render(<FeedbackHarness initialOpen onCloseExternal={onClose} />)
    await screen.findByRole('dialog')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    unmount()
    expect(opener).toHaveFocus()
    opener.remove()
  })

  it('opens from GuidanceCard with errorCode and presetId', async () => {
    const user = userEvent.setup()
    const openFeedback = vi.fn()
    render(
      <QueryClientProvider client={createStudioQueryClient()}>
        <GuidanceCard
          t={t}
          guidance={{ kind: 'generate', code: 'model_load_failed', detail: 'boom', dismiss: vi.fn() }}
          compute={{
            provider: 'local-gpu',
            session: { state: 'error' },
            activePresetId: 'flux2-klein-4b',
          }}
          actions={{ resetToSafe: vi.fn(), retryFocusedJob: vi.fn() }}
          ui={{ copyText: vi.fn(), openLogs: vi.fn(), openSettings: vi.fn(), openFeedback }}
        />
      </QueryClientProvider>,
    )

    await user.click(screen.getByRole('button', { name: t('studio.feedback.reportIssue') }))
    expect(openFeedback).toHaveBeenCalledTimes(1)
    expect(openFeedback.mock.calls[0][1]).toMatchObject({
      category: 'bug',
      provider: 'local-gpu',
      presetId: 'flux2-klein-4b',
      lastErrorCode: 'model_load_failed',
      errorKind: 'generate',
    })
  })

  it('blocks empty submission, toggles diagnostic preview, and respects unchecking diagnostics', async () => {
    const user = userEvent.setup()
    apiMock.submitFeedback.mockResolvedValue({ ok: true, status: 200, data: { ok: true } })
    const onSubmitted = vi.fn()
    const onClose = vi.fn()

    render(
      <FeedbackHarness
        initialOpen
        context={{ view: 'studio', provider: 'kaggle', presetId: 'sdxl-base', lastErrorCode: 'oom' }}
        onSubmitted={onSubmitted}
        onCloseExternal={onClose}
      />,
    )

    const dialog = screen.getByRole('dialog')
    const submitBtn = within(dialog).getByRole('button', { name: t('studio.feedback.submit') })
    expect(submitBtn).toBeDisabled()

    // Expand diagnostic preview
    const previewToggle = within(dialog).getByRole('button', { name: t('studio.feedback.previewToggle') })
    await user.click(previewToggle)
    expect(previewToggle.getAttribute('aria-expanded')).toBe('true')
    const previewPre = dialog.querySelector('.ofs-feedback-preview')
    expect(previewPre?.textContent).toContain('"provider": "kaggle"')
    expect(previewPre?.textContent).toContain('"lastErrorCode": "oom"')

    // Uncheck diagnostics -> preview context becomes {} and payload sends includeDiagnostics: false
    const diagCheckbox = within(dialog).getByRole('checkbox')
    await user.click(diagCheckbox)
    expect(previewPre?.textContent).toContain('"includeDiagnostics": false')

    // Switch category & enter message
    await user.click(within(dialog).getByRole('radio', { name: t('studio.feedback.category.feature') }))
    await user.type(within(dialog).getByLabelText(t('studio.feedback.messageLabel')), '希望新增快捷键说明')
    expect(submitBtn).toBeEnabled()

    await user.click(submitBtn)
    await waitFor(() => expect(apiMock.submitFeedback).toHaveBeenCalledTimes(1))
    expect(apiMock.submitFeedback.mock.calls[0][0]).toEqual({
      category: 'feature',
      message: '希望新增快捷键说明',
      contact: '',
      includeDiagnostics: false,
    })
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(1))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps user input and displays inline error on 429 rate limit or network error', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()

    apiMock.submitFeedback.mockResolvedValueOnce({
      ok: false,
      status: 429,
      code: 'feedback_rate_limited',
      message: '提交过于频繁',
    })

    render(<FeedbackHarness initialOpen onCloseExternal={onClose} />)

    const dialog = screen.getByRole('dialog')
    const textarea = within(dialog).getByLabelText(t('studio.feedback.messageLabel')) as HTMLTextAreaElement
    const contactInput = within(dialog).getByLabelText(t('studio.feedback.contactLabel')) as HTMLInputElement

    await user.type(textarea, '切换模型卡偶发卡顿')
    await user.type(contactInput, 'tester@example.com')
    await user.click(within(dialog).getByRole('button', { name: t('studio.feedback.submit') }))

    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toContain(t('studio.feedback.error.rateLimited'))
    expect(onClose).not.toHaveBeenCalled()
    expect(textarea.value).toBe('切换模型卡偶发卡顿')
    expect(contactInput.value).toBe('tester@example.com')

    // Network error also preserves text and offers Copy text button
    apiMock.submitFeedback.mockResolvedValueOnce({
      ok: false,
      status: 502,
      code: 'feedback_network_error',
      message: '网络错误',
    })
    await user.click(within(dialog).getByRole('button', { name: t('studio.feedback.submit') }))
    await waitFor(() => {
      expect(within(dialog).getByRole('alert').textContent).toContain(t('studio.feedback.error.network'))
    })
    expect(within(dialog).getByRole('button', { name: t('studio.feedback.copyContent') })).toBeInTheDocument()
    expect(textarea.value).toBe('切换模型卡偶发卡顿')
  })
})
