import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { BatchWorkshopMenu } from '../studio/gallery/BatchWorkshopMenu.jsx'

describe('BatchWorkshopMenu', () => {
  it('renders nothing when no paths are selected', () => {
    const { container } = render(<BatchWorkshopMenu paths={[]} />)
    expect(container.firstChild).toBeNull()
  })

  it('runs selected batch preset, isolates single failure, and shows final summary', async () => {
    const onComplete = vi.fn()
    const runner = vi.fn(async ({ op, paths, onProgress }) => {
      onProgress?.({
        completed: 1,
        succeeded: 1,
        failed: 0,
        total: paths.length,
        cancelled: false,
        currentPath: paths[0],
        results: [{ path: paths[0], ok: true, jobId: 'j_1' }],
      })
      const final = {
        completed: 2,
        succeeded: 1,
        failed: 1,
        total: paths.length,
        cancelled: false,
        currentPath: '',
        results: [
          { path: paths[0], ok: true, jobId: 'j_1' },
          { path: paths[1], ok: false, code: 'failed', message: 'mock error' },
        ],
      }
      onProgress?.(final)
      return final
    })

    render(
      <BatchWorkshopMenu
        paths={['outputs/a/01.png', 'outputs/b/01.png']}
        runner={runner}
        onComplete={onComplete}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /批量送入工坊/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /批量抠图/ }))

    await waitFor(() => {
      expect(runner).toHaveBeenCalledTimes(1)
      expect(runner.mock.calls[0][0].op).toBe('cutout')
      expect(runner.mock.calls[0][0].paths).toEqual(['outputs/a/01.png', 'outputs/b/01.png'])
    })

    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledWith(
        expect.objectContaining({ op: 'cutout', succeeded: 1, failed: 1, total: 2 }),
      )
      expect(screen.getByRole('status').textContent).toContain('已入队 1 项')
      expect(screen.getByRole('status').textContent).toContain('失败 1')
    })
  })
})
