import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

function Harness({
  initialForm,
  view,
  probe = null,
  probing = false,
  onProbe,
}: {
  initialForm: Record<string, unknown>
  view: Record<string, unknown>
  probe?: Record<string, unknown> | null
  probing?: boolean
  onProbe: ReturnType<typeof vi.fn>
}) {
  const [form, setForm] = React.useState(initialForm)
  return (
    <SettingsSaladSection
      t={t}
      form={form}
      view={view}
      probe={probe}
      probing={probing}
      onPatch={(patch: Record<string, unknown>) =>
        setForm((prev) => ({ ...prev, ...patch }))
      }
      onProbe={onProbe}
    />
  )
}

afterEach(() => {
  vi.useRealTimers()
})

describe('SettingsSaladSection', () => {
  it('renders 4 stability tiers immediately when already configured', async () => {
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

  it('collapses stability tiers into a summary row before setup and expands on adjust or probe success', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <SettingsSaladSection
        t={t}
        form={baseForm({ org: '', apiKey: '' })}
        view={{ hasApiKey: false }}
        probe={null}
        probing={false}
        onPatch={vi.fn()}
        onProbe={vi.fn()}
      />,
    )

    expect(screen.queryByRole('radiogroup', { name: '稳定性档位' })).not.toBeInTheDocument()
    expect(screen.getByText(zh['studio.settings.salad.autoProbeHint'])).toBeInTheDocument()
    expect(screen.getByText(zh['studio.settings.salad.billingSummary'])).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '调整' }))
    expect(screen.getByRole('radiogroup', { name: '稳定性档位' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '收起' }))
    expect(screen.queryByRole('radiogroup', { name: '稳定性档位' })).not.toBeInTheDocument()

    rerender(
      <SettingsSaladSection
        t={t}
        form={baseForm({ org: 'aigc-studio', apiKey: 'sk-test' })}
        view={{ hasApiKey: false }}
        probe={{
          ok: true,
          org: 'aigc-studio',
          project: 'default',
          quota: { replicasUsed: 1, replicasQuota: 4 },
          existingContainers: 0,
        }}
        probing={false}
        onPatch={vi.fn()}
        onProbe={vi.fn()}
      />,
    )

    expect(screen.getByRole('radiogroup', { name: '稳定性档位' })).toBeInTheDocument()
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

  it('auto-probes on blur outside credential group, not while tabbing between fields', async () => {
    const onProbe = vi.fn()
    render(
      <Harness
        initialForm={baseForm({ org: '', apiKey: 'sk-ready' })}
        view={{ hasApiKey: false }}
        onProbe={onProbe}
      />,
    )

    const orgInput = screen.getByLabelText('组织（Org）')
    const projectInput = screen.getByLabelText('项目（Project）')

    fireEvent.change(orgInput, { target: { value: 'aigc-studio' } })
    fireEvent.blur(orgInput, { relatedTarget: projectInput })
    expect(onProbe).not.toHaveBeenCalled()

    fireEvent.blur(projectInput, { relatedTarget: null })
    expect(onProbe).toHaveBeenCalledTimes(1)
    expect(onProbe).toHaveBeenCalledWith({
      apiKey: 'sk-ready',
      org: 'aigc-studio',
      project: 'default',
    })
  })

  it('auto-probes after pasting the final required credential without requiring blur', () => {
    vi.useFakeTimers()
    const onProbe = vi.fn()
    render(
      <Harness
        initialForm={baseForm({ org: 'aigc-studio', apiKey: '' })}
        view={{ hasApiKey: false }}
        onProbe={onProbe}
      />,
    )

    const keyInput = screen.getByLabelText('Salad API Key')
    fireEvent.paste(keyInput)
    fireEvent.change(keyInput, { target: { value: 'sk-pasted' } })

    expect(onProbe).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(450)
    })
    expect(onProbe).toHaveBeenCalledTimes(1)
    expect(onProbe).toHaveBeenCalledWith({
      apiKey: 'sk-pasted',
      org: 'aigc-studio',
      project: 'default',
    })
  })

  it('does not leak an incomplete paste trigger when typing another field later', () => {
    vi.useFakeTimers()
    const onProbe = vi.fn()
    render(
      <Harness
        initialForm={baseForm({ org: '', apiKey: '' })}
        view={{ hasApiKey: false }}
        onProbe={onProbe}
      />,
    )

    const keyInput = screen.getByLabelText('Salad API Key')
    const orgInput = screen.getByLabelText('组织（Org）')

    fireEvent.paste(keyInput)
    fireEvent.change(keyInput, { target: { value: 'sk-pasted' } })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onProbe).not.toHaveBeenCalled()

    fireEvent.change(orgInput, { target: { value: 'm' } })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onProbe).not.toHaveBeenCalled()
  })

  it('shows verifying status, connected quota with re-check, and error status with retry', async () => {
    const user = userEvent.setup()
    const onProbe = vi.fn()
    const { rerender } = render(
      <SettingsSaladSection
        t={t}
        form={baseForm()}
        view={{ hasApiKey: true }}
        probe={null}
        probing={true}
        onPatch={vi.fn()}
        onProbe={onProbe}
      />,
    )

    expect(screen.getByText('正在验证连接…')).toBeInTheDocument()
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
        onProbe={onProbe}
      />,
    )

    expect(screen.getByText('已连接 aigc-studio / default')).toBeInTheDocument()
    expect(screen.getByText('副本 1/4')).toBeInTheDocument()
    expect(screen.getByText('现有容器组 2')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重新校验' }))
    expect(onProbe).toHaveBeenCalledTimes(1)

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
        onProbe={onProbe}
      />,
    )

    expect(screen.getByRole('alert')).toHaveTextContent('连接失败')
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(onProbe).toHaveBeenCalledTimes(2)
  })
})
