import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrorBoundary } from '../components/ErrorBoundary.tsx'

function Boom({ gate }: { gate: { shouldThrow: boolean } }) {
  if (gate.shouldThrow) throw new Error('boom-render-failure')
  return <div>recovered-content</div>
}

describe('ErrorBoundary', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as unknown as { aigcStudio?: unknown }).aigcStudio
  })

  it('catches child render errors, reports to host bridge, and recovers on retry', () => {
    const reportRendererError = vi.fn()
    ;(window as unknown as { aigcStudio?: { reportRendererError: typeof reportRendererError } }).aigcStudio = {
      reportRendererError,
    }
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const gate = { shouldThrow: true }
    render(
      <ErrorBoundary>
        <Boom gate={gate} />
      </ErrorBoundary>,
    )
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('界面渲染遇到异常')).toBeInTheDocument()
    expect(screen.getByText('boom-render-failure')).toBeInTheDocument()
    expect(reportRendererError).toHaveBeenCalledTimes(1)
    expect(reportRendererError.mock.calls[0][0]).toMatchObject({
      kind: 'react-boundary',
      message: 'boom-render-failure',
    })

    gate.shouldThrow = false
    fireEvent.click(screen.getByRole('button', { name: '尝试恢复' }))
    expect(screen.getByText('recovered-content')).toBeInTheDocument()
  })
})
