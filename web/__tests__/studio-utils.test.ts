import { describe, expect, it, vi } from 'vitest'
import { useStageStore } from '../stores/useStageStore.ts'
import {
  applyImagesRemovedCascade,
  applyWorkspaceChangedCascade,
} from '../studio/hooks/useStudioCascade.ts'
import {
  queueJobMatchesEntry,
  queueJobTimestamp,
  retainedQueueKey,
} from '../studio/hooks/useStudioUtils.ts'

describe('useStudioUtils & useStudioCascade', () => {
  it('computes stable queue keys, timestamps, and entry matching', () => {
    const job = {
      id: 'job-42',
      status: 'done',
      finishedAt: '2026-12-06T08:00:00.000Z',
      seconds: 3.2,
      output: { images: [{ path: 'outputs/1/a.png', url: '/api/file?path=outputs/1/a.png' }] },
    }
    expect(queueJobTimestamp(job)).toBeGreaterThan(0)
    expect(retainedQueueKey(job)).toContain('outputs/1/a.png')
    expect(queueJobMatchesEntry(job, { item: { jobId: 'job-42' } })).toBe(true)
    expect(queueJobMatchesEntry(job, { image: { path: 'outputs/1/a.png' } })).toBe(true)
    expect(queueJobMatchesEntry(job, { image: { path: 'outputs/2/b.png' } })).toBe(false)
  })

  it('cascades image removal to draft cleanup, origin detach, and stage store reset', () => {
    useStageStore.getState().selectWork('outputs/1/a.png')
    const clearWorkDraft = vi.fn()
    const forgetRemovedPaths = vi.fn()
    const detachOrigin = vi.fn()
    const recallTarget = vi.fn()

    applyImagesRemovedCascade(
      {
        imageTool: { clearWorkDraft },
        form: { origin: { path: 'outputs/1/a.png' }, forgetRemovedPaths, detachOrigin },
        library: { selected: null },
        recallTarget,
      },
      { removed: ['outputs/1/a.png'], fallback: null, selectedRemoved: true },
    )

    expect(clearWorkDraft).toHaveBeenCalledWith('outputs/1/a.png')
    expect(forgetRemovedPaths).toHaveBeenCalledWith(['outputs/1/a.png'])
    expect(detachOrigin).toHaveBeenCalledOnce()
    expect(useStageStore.getState().selectedPath).toBe(null)
  })

  it('resets stage store and all workspace-scoped hooks on workspace switch', () => {
    useStageStore.getState().selectWork('outputs/1/a.png')
    const deps = {
      ui: { dismissHandoffReceipt: vi.fn(), setQueueOpen: vi.fn() },
      imageTool: { resetWorkspace: vi.fn() },
      form: { rebaseWorkspace: vi.fn() },
      chat: { rebaseWorkspace: vi.fn() },
      onResetWorkspaceExtras: vi.fn(),
    }

    applyWorkspaceChangedCascade(deps, { previous: '/ws1', current: '/ws2' })
    expect(deps.imageTool.resetWorkspace).toHaveBeenCalledOnce()
    expect(deps.form.rebaseWorkspace).toHaveBeenCalledOnce()
    expect(deps.chat.rebaseWorkspace).toHaveBeenCalledWith({ previous: '/ws1', current: '/ws2' })
    expect(deps.ui.setQueueOpen).toHaveBeenCalledWith(false)
    expect(useStageStore.getState().selectedPath).toBe(null)
  })
})
