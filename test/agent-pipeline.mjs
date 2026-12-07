#!/usr/bin/env node
/**
 * 多步流水线 AGUI（ui_propose_pipeline）与领域 Skill（agent_load_skill）离线回归测试。
 *
 * 运行：node test/agent-pipeline.mjs
 */

import assert from 'node:assert/strict'

import { registerAguiTools } from '../server/agent/agui.js'
import { createAgentRuntime } from '../server/agent/runtime.js'
import { createToolRegistry } from '../server/agent/tools.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

function fakeAssistantStream(toolCalls) {
  return () => {
    const message = {
      role: 'assistant',
      content: toolCalls.map((call, idx) => ({
        type: 'toolCall',
        id: `tc_${idx + 1}`,
        name: call.name,
        arguments: call.arguments,
      })),
      stopReason: 'toolUse',
      timestamp: Date.now(),
    }
    const events = [
      { type: 'start', partial: message },
      ...message.content.map((call, contentIndex) => ({
        type: 'toolcall_end',
        contentIndex,
        toolCall: call,
        partial: message,
      })),
      { type: 'done', reason: 'toolUse', message },
    ]
    return {
      async *[Symbol.asyncIterator]() {
        for (const event of events) yield event
      },
      result: async () => message,
    }
  }
}

async function main() {
  await check('agent_load_skill 可按需返回领域指南并拒绝未知 id', async () => {
    const registry = createToolRegistry()
    registerAguiTools(registry, {})
    const skillTool = registry.list().find((item) => item.name === 'agent_load_skill')
    assert.ok(skillTool, '应注册 agent_load_skill')

    const game = await skillTool.execute({ skillId: 'game-assets' })
    assert.match(game.text, /游戏资产工作流规范/)
    assert.equal(game.data.skillId, 'game-assets')

    const missing = await skillTool.execute({ skillId: 'unknown-skill' })
    assert.match(missing.text, /未找到领域指南/)
  })

  await check('ui_propose_pipeline 归一校验步骤并拒绝空步骤/重复 id', async () => {
    const registry = createToolRegistry()
    registerAguiTools(registry, {})
    const tool = registry.list().find((item) => item.name === 'ui_propose_pipeline')
    assert.ok(tool, '应注册 ui_propose_pipeline')

    const bad = await tool.execute({ summaryZh: '空步骤', steps: [] })
    assert.match(bad.text, /至少需要 1 个合法步骤/)
    assert.equal(bad.data, undefined)

    const ok = await tool.execute({
      summaryZh: '批量生成像素药水并抠图转 SVG',
      estimatedCostNote: 'Kaggle 免费 T4 约 30 秒，矢量化本机零显存',
      steps: [
        { id: 's1', kind: 'batch', label: '生成 4 张像素药水', params: { count: 4 } },
        { id: 's1', kind: 'workshop', label: '重复 ID 应被忽略' },
        { id: 's2', kind: 'workshop', label: '批量抠图去背', optional: true, enabled: true, params: { op: 'cutout' } },
        { id: 's3', kind: 'workshop', label: '批量转 SVG', optional: true, enabled: false, params: { op: 'vectorize' } },
      ],
    })
    assert.equal(ok.data.ui.type, 'pipeline')
    assert.equal(ok.data.ui.steps.length, 3)
    assert.equal(ok.data.ui.steps[1].optional, true)
    assert.equal(ok.data.ui.steps[2].enabled, false)
  })

  await check('runtime 收到 ui_propose_pipeline 后发出 pipeline 事件并立即阻断后续工具', async () => {
    const registry = createToolRegistry()
    registerAguiTools(registry, {})
    let secondToolCalled = false
    registry.register({
      name: 'dummy_after_pipeline',
      description: 'should be blocked after pipeline card',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      async execute() {
        secondToolCalled = true
        return { text: 'should not run' }
      },
    })

    const streamFn = fakeAssistantStream([
      {
        name: 'ui_propose_pipeline',
        arguments: {
          summaryZh: '生成并抠图',
          steps: [
            { id: 'gen', kind: 'generate', label: '生成主图' },
            { id: 'cut', kind: 'workshop', label: '抹除背景', optional: true },
          ],
        },
      },
      { name: 'dummy_after_pipeline', arguments: {} },
    ])

    const runtime = createAgentRuntime({
      llm: {
        agentTarget: () => ({
          configured: true,
          apiKey: 'test-key',
          model: { id: 'mock', api: 'openai-completions', provider: 'openai', reasoning: false, input: ['text'] },
          streamFn,
        }),
      },
      tools: registry,
    })

    const emitted = []
    const result = await runtime.run({
      messages: [{ role: 'user', content: '生成一张图标并帮我抠图' }],
      onEvent: (ev) => emitted.push(ev),
    })

    const pipelineEvent = emitted.find((ev) => ev.type === 'pipeline')
    assert.ok(pipelineEvent, '应推送 pipeline SSE 事件')
    assert.equal(pipelineEvent.steps.length, 2)
    assert.equal(result.pending?.type, 'pipeline')
    assert.equal(secondToolCalled, false, '展示流水线卡后必须阻断后续工具执行')
  })

  summary()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
