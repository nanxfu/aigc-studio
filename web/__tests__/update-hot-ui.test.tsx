import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { fallbackTranslate } from '../i18n.js'
import { createStudioQueryClient } from '../query/client.ts'
import { UpdateEntry } from '../studio/UpdateEntry.jsx'

const tZh = fallbackTranslate('zh')
const tEn = fallbackTranslate('en')

function renderEntry(
  t: (key: string) => string,
  stateOverride: Record<string, unknown>,
  extraProps: { gateOverride?: string | null; hostStateOverride?: Record<string, unknown> | null } = {},
) {
  const client = createStudioQueryClient()
  return render(
    <QueryClientProvider client={client}>
      <UpdateEntry t={t} defaultOpen stateOverride={stateOverride} {...extraProps} />
    </QueryClientProvider>,
  )
}

describe('UpdateEntry hot & cold UI', () => {
  it('shows quick-apply CTA for portable hot updates without readonly warning', () => {
    renderEntry(tZh, {
      mode: 'readonly',
      form: 'portable',
      canAutoUpdate: false,
      canHotUpdate: true,
      updateKind: 'hot',
      current: '0.24.1',
      latest: '0.25.1',
      status: 'downloaded',
    })

    expect(screen.getByRole('button', { name: '更新至 v0.25.1' })).toBeInTheDocument()
    expect(screen.getByText('新版本已就绪')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '立即更新' })).toBeInTheDocument()
    expect(screen.queryByText(/便携版不支持应用内更新/)).not.toBeInTheDocument()
  })

  it('shows auto-apply-on-quit status when hot update is queued for next launch', () => {
    renderEntry(tZh, {
      mode: 'readonly',
      form: 'portable',
      canAutoUpdate: false,
      canHotUpdate: true,
      updateKind: 'hot',
      current: '0.25.0',
      latest: '0.25.2',
      status: 'downloaded',
      installOnQuit: true,
    })

    expect(screen.getByRole('button', { name: '更新至 v0.25.2' })).toBeInTheDocument()
    expect(screen.getByText('新版本已就绪，下次重启自动生效')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('keeps readonly release-page CTA when portable receives a cold ABI update', () => {
    renderEntry(tZh, {
      mode: 'readonly',
      form: 'portable',
      canAutoUpdate: false,
      canHotUpdate: true,
      updateKind: 'cold',
      current: '0.24.1',
      latest: '0.26.0',
      hasUpdate: true,
      status: 'available',
      releaseUrl: 'https://github.com/nanxfu/aigc-studio/releases/tag/v0.26.0',
    })

    expect(screen.getByRole('menuitem', { name: '打开发布页' })).toBeInTheDocument()
    expect(screen.getByText('便携版不支持应用内更新：请下载新版便携包替换。')).toBeInTheDocument()
  })

  it('renders localized rollback notice when a hot bundle rolled back', () => {
    renderEntry(tEn, {
      mode: 'electron-updater',
      form: 'nsis',
      canAutoUpdate: true,
      canHotUpdate: true,
      updateKind: null,
      current: '0.24.1',
      latest: '0.24.1',
      status: 'up-to-date',
      rollbackNotice: {
        from: '0.25.1',
        to: '0.24.1',
        reason: 'startup_failed',
      },
    })

    expect(screen.getByText('Hot update v0.25.1 failed to start and rolled back to v0.24.1.')).toBeInTheDocument()
  })

  it('shows local-gpu specific copy and one-click stop-and-update CTA on older shells', () => {
    renderEntry(
      tZh,
      {
        mode: 'electron-updater',
        form: 'nsis',
        canAutoUpdate: true,
        canHotUpdate: true,
        updateKind: 'hot',
        current: '0.24.1',
        latest: '0.25.1',
        status: 'downloaded',
      },
      {
        gateOverride: 'session_active',
        hostStateOverride: {
          provider: 'local-gpu',
          session: { state: 'ready', provider: 'local-gpu' },
          queue: { running: false, pending: 0 },
        },
      },
    )

    expect(screen.getByText(/本机 GPU 引擎正在运行/)).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '关闭引擎并更新' })).toBeInTheDocument()
    expect(screen.queryByText(/云端会话仍在运行/)).not.toBeInTheDocument()
  })

  it('names the background cloud provider when blocked while viewing local-gpu', () => {
    renderEntry(
      tZh,
      {
        mode: 'electron-updater',
        form: 'nsis',
        canAutoUpdate: true,
        canHotUpdate: true,
        updateKind: 'hot',
        current: '0.24.1',
        latest: '0.25.1',
        status: 'downloaded',
      },
      {
        gateOverride: 'session_active',
        hostStateOverride: {
          provider: 'local-gpu',
          session: { state: 'ready', provider: 'local-gpu' },
          laneSessions: {
            'local-gpu': { state: 'ready', provider: 'local-gpu' },
            'remote-gpu': { state: 'ready', provider: 'salad' },
          },
          queue: { running: false, pending: 0 },
        },
      },
    )

    expect(screen.getByText(/SaladCloud 会话仍在运行/)).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '断开并立即更新' })).toBeInTheDocument()
  })

  it('never shows a disconnect button when blocked by active queue jobs', () => {
    renderEntry(
      tZh,
      {
        mode: 'electron-updater',
        form: 'nsis',
        canAutoUpdate: true,
        canHotUpdate: true,
        updateKind: 'hot',
        current: '0.24.1',
        latest: '0.25.1',
        status: 'downloaded',
      },
      {
        gateOverride: 'queue_active',
      },
    )

    expect(screen.getByText(/还有排队 \/ 出图任务/)).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /断开|关闭引擎/ })).not.toBeInTheDocument()
  })
})
