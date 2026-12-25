import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { zh } from '../dict/zh.js'
import { SettingsVastSection } from '../studio/settings/SettingsVastSection.jsx'

const t = (key: string) => (zh as Record<string, string>)[key] ?? key

function baseForm(overrides: Record<string, unknown> = {}) {
  return {
    apiKey: '',
    clearApiKey: false,
    preference: 'balanced',
    sessionMode: 'standard',
    maxHourlyBudget: 0.6,
    ...overrides,
  }
}

describe('SettingsVastSection progressive disclosure', () => {
  it('collapses strategy controls into a summary row when API key is not configured', async () => {
    const user = userEvent.setup()
    render(
      <SettingsVastSection
        t={t}
        form={baseForm()}
        view={{ hasApiKey: false }}
        preview={null}
        previewing={false}
        onPatch={vi.fn()}
        onPreview={vi.fn()}
      />,
    )

    expect(screen.queryByRole('radiogroup', { name: '选机偏好' })).not.toBeInTheDocument()
    expect(screen.getByText('均衡 · 常规创作 · $0.60/h')).toBeInTheDocument()
    expect(screen.getByText(zh['studio.settings.vast.billingSummary'])).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '调整' }))
    expect(screen.getByRole('radiogroup', { name: '选机偏好' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: '预计使用方式' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '收起' }))
    expect(screen.queryByRole('radiogroup', { name: '选机偏好' })).not.toBeInTheDocument()
  })

  it('shows strategy controls directly when API key is already saved', () => {
    render(
      <SettingsVastSection
        t={t}
        form={baseForm()}
        view={{ hasApiKey: true }}
        preview={null}
        previewing={false}
        onPatch={vi.fn()}
        onPreview={vi.fn()}
      />,
    )

    expect(screen.getByRole('radiogroup', { name: '选机偏好' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: '预计使用方式' })).toBeInTheDocument()
  })
})
