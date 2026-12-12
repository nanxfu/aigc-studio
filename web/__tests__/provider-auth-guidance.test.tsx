import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useProviderSelection } from '../studio/hooks/useProviderSelection.ts'

vi.mock('../query/useComputeMutations.ts', () => ({
  useSwitchProviderMutation: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useVastSessionModeMutation: () => ({ isPending: false, mutateAsync: vi.fn() }),
}))

describe('unconfigured provider guidance at execution entry', () => {
  it('opens Kaggle credentials before wake/generate and allows execution after configuration', async () => {
    const ui = { openSettings: vi.fn() }
    const host = { state: { provider: 'kaggle', configuredProviders: [] as string[], session: { state: 'absent' } } }
    const { result, rerender } = renderHook(() => useProviderSelection({ host, ui }))
    await act(async () => expect(await result.current.waitForProvider()).toBe(''))
    expect(ui.openSettings).toHaveBeenCalledWith(null, 'compute', { provider: 'kaggle' })
    host.state.configuredProviders = ['kaggle']
    rerender()
    expect(await result.current.waitForProvider()).toBe('kaggle')
  })

  it('guides unapproved Colab and preserves a live session during credential refresh', async () => {
    const ui = { openSettings: vi.fn() }
    const host = { state: { provider: 'colab', colabAuth: { authorized: false }, session: { provider: 'colab', state: 'absent' } } }
    const { result, rerender } = renderHook(() => useProviderSelection({ host, ui }))
    expect(await result.current.waitForProvider()).toBe('')
    expect(ui.openSettings).toHaveBeenCalledWith(null, 'compute', { provider: 'colab' })
    host.state.session.state = 'ready'
    rerender()
    expect(await result.current.waitForProvider()).toBe('colab')
  })
})
