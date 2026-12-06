import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { zh } from '../dict/zh.js'
import { SettingsSaladSection } from '../studio/settings/SettingsSaladSection.jsx'

const t = (key: string) => (zh as Record<string, string>)[key] ?? key

function baseForm(overrides: Record<string, unknown> = {}) {
  return {
    org: 'aigc-studio',
    project: 'default',
    tier: 'medium',
    apiKey: '',
    clearApiKey: false,
    ...overrides,
  }
}

describe('SettingsSaladSection', () => {
  it('renders 4 stability tiers with inline hints and switches tier on click', async () => {
    const user = userEvent.setup()
    const onPatch = vi.fn()
    render(
      <SettingsSaladSection
        t={t}
        form={baseForm()}
        view={{ hasApiKey: true }}
        probe={null}
        probing={false}
        onPatch={onPatch}
        onProbe={vi.fn()}
      />,
    )

    expect(screen.getByText('优先调度 · 最高价')).toBeInTheDocument()
    expect(screen.getByText('等待与价格平衡')).toBeInTheDocument()
    expect(screen.getByText('更便宜 · 等待更久')).toBeInTheDocument()
    expect(screen.getByText('最低价 · 易被抢占')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: /高稳定/ }))
    expect(onPatch).toHaveBeenCalledWith({ tier: 'high' })
  })

  it('flags invalid org/project slug inline without waiting for probe', () => {
    render(
      <SettingsSaladSection
        t={t}
        form={baseForm({ org: 'Bad Org!' })}
        view={{ hasApiKey: false }}
        probe={null}
        probing={false}
        onPatch={vi.fn()}
        onProbe={vi.fn()}
      />,
    )

    expect(screen.getByLabelText('组织（Org）')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent(zh['studio.settings.salad.idsHint'])
  })

  it('shows probing scan bar, connected quota + existing containers, and error status', () => {
    const { rerender } = render(
      <SettingsSaladSection
        t={t}
        form={baseForm()}
        view={{ hasApiKey: true }}
        probe={null}
        probing={true}
        onPatch={vi.fn()}
        onProbe={vi.fn()}
      />,
    )

    expect(screen.getByRole('button', { name: '测试中…' })).toBeDisabled()
    expect(screen.queryByText(zh['studio.settings.salad.probeHint'])).not.toBeInTheDocument()

    rerender(
      <SettingsSaladSection
        t={t}
        form={baseForm()}
        view={{ hasApiKey: true }}
        probe={{
          ok: true,
          org: 'aigc-studio',
          project: 'default',
          quota: { replicasUsed: 1, replicasQuota: 4 },
          existingContainers: 2,
        }}
        probing={false}
        onPatch={vi.fn()}
        onProbe={vi.fn()}
      />,
    )

    expect(screen.getByText('已连接 aigc-studio / default')).toBeInTheDocument()
    expect(screen.getByText('副本 1/4')).toBeInTheDocument()
    expect(screen.getByText('现有容器组 2')).toBeInTheDocument()

    rerender(
      <SettingsSaladSection
        t={t}
        form={baseForm()}
        view={{ hasApiKey: true }}
        probe={{
          ok: false,
          error: { code: 'auth_required', message: '尚未填写 Salad API Key' },
        }}
        probing={false}
        onPatch={vi.fn()}
        onProbe={vi.fn()}
      />,
    )

    expect(screen.getByRole('alert')).toHaveTextContent('连接失败')
  })
})
