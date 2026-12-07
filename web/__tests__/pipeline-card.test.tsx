import { fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { PipelineProposalCard } from '../studio/chat/PipelineProposalCard.jsx'

describe('PipelineProposalCard', () => {
  it('allows toggling optional steps and emits only checked steps on confirm', () => {
    const onConfirm = vi.fn()
    render(
      <PipelineProposalCard
        pipeline={{
          summaryZh: '生成 4 张像素药水并抠图',
          estimatedCostNote: '约 30 秒',
          steps: [
            { id: 's1', kind: 'batch', label: '生成 4 张药水', optional: false, enabled: true },
            { id: 's2', kind: 'workshop', label: '批量抠图', optional: true, enabled: true },
            { id: 's3', kind: 'workshop', label: '批量转 SVG', optional: true, enabled: false },
          ],
        }}
        onConfirm={onConfirm}
      />,
    )

    const checkboxes = screen.getAllByRole('checkbox')
    expect(checkboxes).toHaveLength(3)
    expect(checkboxes[0]).toBeDisabled()
    expect(checkboxes[1]).toBeChecked()
    expect(checkboxes[2]).not.toBeChecked()

    // 取消 s2，勾选 s3
    fireEvent.click(checkboxes[1])
    fireEvent.click(checkboxes[2])

    fireEvent.click(screen.getByRole('button', { name: /启动流水线/ }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm.mock.calls[0][0].steps.map((s: { id: string }) => s.id)).toEqual(['s1', 's3'])
  })
})
