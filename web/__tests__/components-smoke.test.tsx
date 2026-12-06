import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'

function CounterProbe() {
  const [count, setCount] = useState(0)
  return (
    <div>
      <span data-testid="value">{count}</span>
      <button type="button" onClick={() => setCount((n) => n + 1)}>
        increment
      </button>
    </div>
  )
}

describe('React 19 + Testing Library harness', () => {
  it('mounts real React components in jsdom and handles user interactions', async () => {
    const user = userEvent.setup()
    render(<CounterProbe />)
    expect(screen.getByTestId('value')).toHaveTextContent('0')
    await user.click(screen.getByRole('button', { name: 'increment' }))
    expect(screen.getByTestId('value')).toHaveTextContent('1')
  })
})
