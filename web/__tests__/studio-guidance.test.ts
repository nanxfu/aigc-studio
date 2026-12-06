import { describe, expect, it, vi } from 'vitest'
import { WORKSHOP } from '../../shared/contract.js'
import { deriveStudioGuidance } from '../studio/hooks/useStudioGuidance.ts'

describe('deriveStudioGuidance', () => {
  const t = (key: string) => key

  it('suppresses auth_required when Colab OAuth is already authorized', () => {
    const dismissGuidance = vi.fn()
    const result = deriveStudioGuidance({
      state: { provider: 'colab', colabAuth: { authorized: true } },
      control: { session: { provider: 'colab', error: { code: 'auth_required' } }, sessionState: 'idle' },
      ui: { error: null, dismissGuidance },
      t,
    })
    expect(result.code).toBe('')
    expect(result.kind).toBe('')
  })

  it('ignores failed workshop GPU jobs so studio banner does not hijack workshop errors', () => {
    const result = deriveStudioGuidance({
      state: { provider: 'kaggle' },
      control: {
        focusedJob: {
          tool: WORKSHOP.cutout.op,
          status: 'failed',
          error: { code: 'oom', message: 'out of memory' },
        },
        session: null,
        sessionState: 'idle',
      },
      ui: { error: null },
      t,
    })
    expect(result.code).toBe('')
    expect(result.kind).toBe('')
  })

  it('surfaces studio job failure and normalizes network error detail', () => {
    const result = deriveStudioGuidance({
      state: { provider: 'kaggle' },
      control: {
        focusedJob: {
          tool: 'generate',
          status: 'failed',
          error: { code: 'network', message: 'Failed to fetch' },
        },
        session: null,
        sessionState: 'idle',
      },
      ui: { error: null },
      t,
    })
    expect(result.code).toBe('network')
    expect(result.detail).toBe('error.network')
  })
})
