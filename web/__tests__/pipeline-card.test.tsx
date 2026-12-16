import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { en as enDict } from '../dict/en.js'
import { zh as zhDict } from '../dict/zh.js'
import { agentThreadMessages, toolLabelOf } from '../logic/chat.js'
import { intentFormPatch, intentOverrides } from '../logic/intent.js'
import { IntentCard } from '../studio/chat/ChatCards.jsx'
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

    fireEvent.click(screen.getByRole('button', { name: /开始执行/ }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm.mock.calls[0][0].steps.map((s: { id: string }) => s.id)).toEqual(['s1', 's3'])
  })

  it('uses dictionary copy for English locale and renders started state without inline styles', () => {
    const tEn = (k: string) => (enDict as Record<string, string>)[k] ?? k
    const { container, rerender } = render(
      <PipelineProposalCard
        t={tEn}
        locale="en"
        pipeline={{
          summaryZh: 'Batch icons and cutout',
          steps: [
            { id: 's1', kind: 'batch', label: 'Generate 4 icons', optional: false, enabled: true },
            { id: 's2', kind: 'workshop', label: 'Cutout', optional: true, enabled: false },
          ],
        }}
      />,
    )

    const card = container.querySelector('.ofs-pipeline-card') as HTMLElement
    expect(card.getAttribute('style')).toBeNull()
    expect(screen.getByText('1/2 steps')).toBeInTheDocument()
    expect(screen.getByText('Batch')).toBeInTheDocument()
    expect(screen.getByText('Workshop')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Run steps/ })).toBeInTheDocument()

    rerender(
      <PipelineProposalCard
        t={tEn}
        locale="en"
        pipeline={{
          summaryZh: 'Batch icons and cutout',
          confirmed: true,
          steps: [{ id: 's1', kind: 'generate', label: 'Generate', optional: false, enabled: true }],
        }}
      />,
    )
    expect(screen.getByRole('button', { name: /Started/ })).toBeDisabled()
  })

  it('serializes pipeline cards in agentThreadMessages and resolves readable tool labels', () => {
    const history = agentThreadMessages(
      [
        {
          id: 1,
          role: 'assistant',
          kind: 'pipeline',
          pipeline: {
            summaryZh: '生成图标并抠图',
            confirmed: true,
            steps: [
              { id: 's1', kind: 'batch', label: '批量出图', enabled: true, params: { presetId: 'flux2-klein-4b', count: 4 } },
              { id: 's2', kind: 'workshop', label: '抠图', enabled: false, params: { op: 'cutout' } },
            ],
          },
          images: [{ path: 'outputs/20261215-000000-j_1/01.png', presetId: 'flux2-klein-4b', width: 1024, height: 1024, seed: 42 }],
        },
      ],
      '继续下一步',
    )
    expect(history).toHaveLength(2)
    expect(history[0].role).toBe('assistant')
    expect(history[0].content).toContain('流水线提案 · 已确认')
    expect(history[0].content).toContain('flux2-klein-4b')
    expect(history[0].content).toContain('[已生成图片] outputs/20261215-000000-j_1/01.png (flux2-klein-4b · 1024×1024 · seed 42)')
    expect(history[1]).toEqual({ role: 'user', content: '继续下一步' })

    const tZh = (k: string) => (zhDict as Record<string, string>)[k] ?? k
    const tEn = (k: string) => (enDict as Record<string, string>)[k] ?? k
    for (const toolName of [
      'imagen_workshop',
      'imagen_loras',
      'imagen_poses',
      'imagen_mesh3d',
      'imagen_pipeline',
      'imagen_job_status',
      'imagen_video',
      'agent_load_skill',
      'ui_propose_pipeline',
    ]) {
      expect(toolLabelOf(tZh, toolName)).not.toBe(toolName)
      expect(toolLabelOf(tEn, toolName)).not.toBe(toolName)
    }
  })

  it('renders IntentCard pills and preserves lora/references/steps/cfg in intentFormPatch & intentOverrides', () => {
    const tZh = (k: string) => (zhDict as Record<string, string>)[k] ?? k
    const proposalMsg = {
      id: 99,
      role: 'assistant',
      kind: 'intent',
      proposal: true,
      presetId: 'flux2-klein-4b',
      prompt: 'PXART4, glowing potion',
      summary: '像素药水',
      ratioId: '1:1',
      count: 1,
      steps: 12,
      cfg: 2.5,
      lora: { id: 'pixel-art', scale: 0.85 },
      references: ['outputs/20261208-000000-j_1/01.png'],
    }
    render(
      <IntentCard
        t={tZh}
        message={proposalMsg}
        compute={{ provider: 'local-gpu', presets: [] }}
        negativeActive={false}
        locked={false}
        sending={false}
        canLockSeed={false}
        updateIntentField={vi.fn()}
        generateIntent={vi.fn()}
        handoff={vi.fn()}
        toggleIntentLockSeed={vi.fn()}
      />,
    )
    expect(screen.getByText('12 步')).toBeInTheDocument()
    expect(screen.getByText('CFG 2.5')).toBeInTheDocument()
    expect(screen.getByText('LoRA pixel-art ×0.85')).toBeInTheDocument()
    expect(screen.getByText('参考图 1 张')).toBeInTheDocument()

    const patch = intentFormPatch(proposalMsg, [], { negativeActive: false })
    expect(patch.steps).toBe(12)
    expect(patch.cfg).toBe(2.5)
    expect(patch.styleLora?.id).toBe('pixel-art')
    expect(patch.references?.[0]?.path).toBe('outputs/20261208-000000-j_1/01.png')

    const overrides = intentOverrides(proposalMsg, { negativeActive: false })
    expect(overrides?.steps).toBe(12)
    expect(overrides?.cfg).toBe(2.5)
    expect(overrides?.lora?.id).toBe('pixel-art')
    expect(overrides?.references).toEqual(['outputs/20261208-000000-j_1/01.png'])
  })
})
