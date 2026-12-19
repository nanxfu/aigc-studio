import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { fallbackTranslate } from '../i18n.js'
import { createStudioQueryClient } from '../query/client.ts'
import { UpdateEntry } from '../studio/UpdateEntry.jsx'

const tZh = fallbackTranslate('zh')
const tEn = fallbackTranslate('en')

function renderEntry(t: (key: string) => string, stateOverride: Record<string, unknown>) {
  const client = createStudioQueryClient()
  return render(
    <QueryClientProvider client={client}>
      <UpdateEntry t={t} defaultOpen stateOverride={stateOverride} />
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

    expect(screen.getByRole('button', { name: '应用 v0.25.1' })).toBeInTheDocument()
    expect(screen.getByText('热更新已就绪，可立即应用')).toBeInTheDocument()
    expect(screen.getByText('退出后自动应用（下次打开生效）')).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '快速应用更新（约 2 秒）' })).toBeInTheDocument()
    expect(screen.getByText('仅重启本地服务并重载界面，无需退出或运行安装程序。')).toBeInTheDocument()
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

    expect(screen.getByRole('button', { name: '应用 v0.25.2' })).toBeInTheDocument()
    expect(screen.getByText('热更新已就绪，将在下次退出后自动应用')).toBeInTheDocument()
    expect(screen.getByRole('checkbox')).toBeChecked()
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
})
