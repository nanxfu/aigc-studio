#!/usr/bin/env node
/**
 * 创作 Agent 运行时测试（基于 `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）。
 *
 * 覆盖：
 *  1. OpenAI 兼容多轮工具调用：模型首轮返回 tool_calls → pi-agent-core 执行工具并回传标准 toolResult → 模型次轮输出终稿；
 *  2. Anthropic Messages 多轮工具调用：content_block tool_use → tool_result 交替消息合法性；
 *  3. `extractGeneratedImages` 与 `tool-result` 事件自动提取产物图信息；
 *  4. `convertToLlm` 过滤 UI 自定义消息、保留标准上下文；
 *  5. `/api/agent/chat` 路由的非流式与 SSE 流式事件契约（含 `text-delta` / `tool-start` / `tool-result` / `done`）。
 *
 * 运行：node test/agent-runtime.mjs
 */

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { createCheckRunner } from './helpers/check.mjs'
import { createAppConfig } from '../server/app-config.js'
import { createAgentRuntime } from '../server/agent/runtime.js'
import { buildAgentSystemPrompt } from '../server/agent/prompt.js'
import { requestedModelOf } from '../server/agent/model-selection.js'
import { storedChatMessage } from '../shared/chat-history.js'
import { runWithTurnContext } from '../server/agent/turn-context.js'
import { registerTools } from '../server/tools.js'
import { registerAguiTools } from '../server/agent/agui.js'
import { buildInspectBlocks } from '../server/agent/inspect.js'
import { convertToLlm } from '../server/agent/message-adapter.js'
import { createToolRegistry, extractGeneratedImages } from '../server/agent/tools.js'
import { DEFAULT_PRESET, presetById, publicPresets } from '../shared/contract.js'
import { CLOUD_PRESET_ID_PATTERN } from '../shared/image-providers.js'
import { piModelOf } from '../server/llm/config.js'
import { createLlmService } from '../server/llm/service.js'
import { hasLocalKaggleCredentials } from '../server/kaggle/client.js'
import { createAgentRoutes } from '../server/routes/agent.js'
import { createChatRoutes } from '../server/routes/chat.js'

const { check, summary } = createCheckRunner()

await check('明确指定模型跨澄清保留，仅用户明确换模时更新；版本就绪事实不混淆', () => {
  const presets = publicPresets()
  const history = [{ role: 'user', content: '使用BigLust生成一张照片' }, { role: 'assistant', content: '建议用Lustify' }, { role: 'user', content: '晨光，手机随手拍' }]
  assert.equal(requestedModelOf(history, presets), 'biglust-v16')
  assert.equal(requestedModelOf([...history, { role: 'user', content: '改用Lustify DMD2' }], presets), 'lustify-endgame-dmd2')
  assert.equal(requestedModelOf([{ role: 'user', content: '不要使用BigLust' }], presets), '')
  const system = buildAgentSystemPrompt({ provider: 'local-gpu', presets: presets.filter(p => p.id === 'lustify-endgame-dmd2'), localGpu: { modelStates: { 'lustify-endgame-dmd2::quality-q8': { ready: true } } } })
  assert.match(system, /full（极速 \/ Q8_0 \/ 6步 \/ CFG 1.5）：需下载/)
  assert.match(system, /quality-q8（质量 \/ Q8_0 \/ 25步 \/ CFG 5）：已下载/)
})

await check('历史UI工具凭已展示卡片恢复完成，未收到结果的普通工具标为中断', () => {
  const message = storedChatMessage({ role: 'assistant', stage: 'done', proposal: true, tools: [{ name: 'ui_propose_generation', status: 'running' }, { name: 'imagen_history', status: 'running' }] })
  assert.equal(message.tools[0].status, 'done')
  assert.equal(message.tools[1].status, 'interrupted')
})

await check('提案固定本机版本与采样参数，质量Q8不能冒充默认DMD2 Q8', async () => {
  const registry = makeAguiRegistry()
  const fast = await runWithTurnContext({ provider: 'local-gpu' }, () => registry.execute('ui_propose_generation', { presetId: 'lustify-endgame-dmd2', prompt: 'a ceramic mug', variantId: 'full' }))
  assert.equal(fast.data.ui.variantId, 'full')
  assert.equal(fast.data.ui.steps, 6)
  assert.equal(fast.data.ui.cfg, 1.5)
  const quality = await runWithTurnContext({ provider: 'local-gpu' }, () => registry.execute('ui_propose_generation', { presetId: 'lustify-endgame-dmd2', prompt: 'a ceramic mug', variantId: 'quality-q8' }))
  assert.equal(quality.data.ui.variantId, 'quality-q8')
  assert.equal(quality.data.ui.steps, 25)
})

await check('Agent 本机目录：分别告知已下载、需下载与无本机权重', () => {
  const system = buildAgentSystemPrompt({ provider: 'local-gpu', presets: [
    { id: 'realvisxl-lightning' }, { id: 'flux2-klein-4b' }, { id: 'sdxl-lightning' },
  ], localGpu: { configuredPresets: ['realvisxl-lightning'] } })
  assert.ok(system.includes('realvisxl-lightning：已下载'))
  assert.ok(system.includes('flux2-klein-4b：需先下载'))
  assert.ok(system.includes('sdxl-lightning：暂无受支持的本机权重'))
})

const sse = (data) => `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`
const anthropicEvent = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`

async function startMultiTurnMock() {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    let body = null
    try {
      body = raw ? JSON.parse(raw) : null
    } catch {
      body = null
    }
    const pathname = String(req.url || '/').split('?')[0]
    requests.push({ method: req.method, pathname, headers: req.headers, body })

    const sendSse = (text) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.end(text)
    }

    if (pathname === '/v1/chat/completions') {
      const hasToolResult = Array.isArray(body?.messages) && body.messages.some((m) => m.role === 'tool')
      if (!hasToolResult) {
        return sendSse([
          sse({
            choices: [{
              delta: {
                tool_calls: [{ index: 0, id: 'call_gen_1', type: 'function', function: { name: 'imagen_generate', arguments: '{"prompt":"blue cat"}' } }],
              },
            }],
          }),
          sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
          sse('[DONE]'),
        ].join(''))
      }
      return sendSse([
        sse({ choices: [{ delta: { content: '已经' } }] }),
        sse({ choices: [{ delta: { content: '帮你画好啦。' } }] }),
        sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        sse('[DONE]'),
      ].join(''))
    }

    if (pathname === '/v1/messages') {
      const hasToolResult = Array.isArray(body?.messages)
        && body.messages.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'))
      if (!hasToolResult) {
        return sendSse([
          anthropicEvent('message_start', { type: 'message_start', message: { usage: { input_tokens: 4 } } }),
          anthropicEvent('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'toolu_1', name: 'imagen_recipes', input: {} },
          }),
          anthropicEvent('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"keyword":"cyberpunk"}' },
          }),
          anthropicEvent('content_block_stop', { type: 'content_block_stop', index: 0 }),
          anthropicEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } }),
          anthropicEvent('message_stop', { type: 'message_stop' }),
        ].join(''))
      }
      return sendSse([
        anthropicEvent('message_start', { type: 'message_start', message: { usage: { input_tokens: 6 } } }),
        anthropicEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        anthropicEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '找到赛博朋克配方。' } }),
        anthropicEvent('content_block_stop', { type: 'content_block_stop', index: 0 }),
        anthropicEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }),
        anthropicEvent('message_stop', { type: 'message_stop' }),
      ].join(''))
    }

    res.writeHead(404)
    res.end('not found')
  })

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolveClose) => {
      server.closeAllConnections?.()
      server.close(() => resolveClose())
    }),
  }
}

/**
 * AGUI 专用 mock：第一轮按用户意图返回对应工具调用，第二轮（若发生）返回终稿。
 * 记录每个请求，供断言「UI 工具展示后本轮立即结束、不再多跑一次 LLM」。
 */
async function startAguiMock() {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    let body = null
    try {
      body = raw ? JSON.parse(raw) : null
    } catch {
      body = null
    }
    requests.push({ pathname: String(req.url || '/').split('?')[0], body })
    const sendSse = (text) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.end(text)
    }
    if (String(req.url || '').split('?')[0] !== '/v1/chat/completions') {
      res.writeHead(404)
      res.end('not found')
      return
    }
    const hasToolResult = Array.isArray(body?.messages) && body.messages.some((m) => m.role === 'tool')
    const lastUser = [...(Array.isArray(body?.messages) ? body.messages : [])]
      .reverse()
      .find((m) => m.role === 'user')
    const text = typeof lastUser?.content === 'string'
      ? lastUser.content
      : Array.isArray(lastUser?.content) ? lastUser.content.map((b) => b.text || '').join('') : ''

    if (hasToolResult) {
      return sendSse([
        sse({ choices: [{ delta: { content: '已经处理好了。' } }] }),
        sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        sse('[DONE]'),
      ].join(''))
    }

    let call = null
    if (text.includes('提案')) {
      call = {
        name: 'ui_propose_generation',
        arguments: JSON.stringify({
          prompt: 'a black cat on a neon rooftop in the rain, cinematic 16:9',
          summaryZh: '雨夜霓虹屋顶上的黑猫',
          negativePrompt: 'blurry',
          presetId: 'sdxl-lightning',
          ratioId: '16:9',
          count: 2,
          notes: '建议 16:9 电影感',
        }),
      }
    } else if (text.includes('澄清')) {
      call = {
        name: 'ui_ask_clarify',
        arguments: JSON.stringify({
          question: '想要什么风格？',
          dimensions: [{
            id: 'style',
            label: '风格',
            multi: false,
            options: [{ label: '写实', value: '写实' }, { label: '插画', value: '插画' }],
          }],
          draft: { prompt: 'draft cat in rain', summaryZh: '雨夜猫草稿', presetId: 'sdxl-lightning', count: 1 },
        }),
      }
    } else if (text.includes('决策')) {
      call = {
        name: 'ui_offer_choices',
        arguments: JSON.stringify({
          question: '接下来想怎么调整？',
          options: [
            { label: '调整光线', description: '保留构图，让画面更柔和。', value: '保留构图并调整柔和光线', recommended: true },
            { label: '探索构图', description: '尝试不同的取景方向。' },
          ],
        }),
      }
    } else if (text.includes('舞台')) {
      call = { name: 'imagen_stage_context', arguments: '{}' }
    } else if (text.includes('探索')) {
      call = {
        name: 'ui_propose_explore',
        arguments: JSON.stringify({
          strategy: '第 1 轮测 4 种构图方向，挑最优 1 张后做 4 张细节变体',
          maxRounds: 2,
          maxImages: 8,
          estCost: '约 ¥0.3',
          presetId: 'sdxl-lightning',
          basePrompt: 'a cat on neon rooftop',
        }),
      }
    } else if (text.includes('回看')) {
      call = { name: 'imagen_inspect', arguments: JSON.stringify({ paths: ['outputs/2026/11/23/cat/01.png'], focus: '检查手部畸变' }) }
    } else if (text.includes('直接生成')) {
      call = { name: 'imagen_generate', arguments: JSON.stringify({ prompt: 'a cat' }) }
    }

    if (text.includes('同轮并发')) {
      return sendSse([
        sse({
          choices: [{
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_prop_1',
                  type: 'function',
                  function: {
                    name: 'ui_propose_generation',
                    arguments: JSON.stringify({ prompt: 'safe cat prompt', summaryZh: '安全提案' }),
                  },
                },
                {
                  index: 1,
                  id: 'call_gen_2',
                  type: 'function',
                  function: {
                    name: 'imagen_generate',
                    arguments: JSON.stringify({ prompt: 'should not run' }),
                  },
                },
              ],
            },
          }],
        }),
        sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        sse('[DONE]'),
      ].join(''))
    }
    if (call) {
      return sendSse([
        sse({
          choices: [{
            delta: { tool_calls: [{ index: 0, id: `call_${call.name}`, type: 'function', function: call }] },
          }],
        }),
        sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        sse('[DONE]'),
      ].join(''))
    }
    return sendSse([
      sse({ choices: [{ delta: { content: '好的。' } }] }),
      sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      sse('[DONE]'),
    ].join(''))
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolveClose) => {
      server.closeAllConnections?.()
      server.close(() => resolveClose())
    }),
  }
}

/** 带 AGUI 工具的注册表：业务工具与提案 / 澄清 / 舞台上下文共存。 */
function makeAguiRegistry() {
  const registry = makeRegistry()
  registerAguiTools(registry)
  return registry
}

function makeRegistry() {  const registry = createToolRegistry()
  registry.register({
    name: 'imagen_generate',
    description: 'generate image',
    parameters: {
      type: 'object',
      properties: { prompt: { type: 'string' } },
      required: ['prompt'],
    },
    async execute(args) {
      return {
        text: [
          '任务 j_1：done（1.2s）',
          '产物：',
          '- outputs/20261121-100000-j_1/01.png（1024×1024，seed 42）',
          '  /api/file?path=outputs%2F20261121-100000-j_1%2F01.png',
        ].join('\n'),
        data: {
          prompt: args.prompt,
          jobId: 'j_1',
          jobIds: ['j_1'],
          presetId: 'sdxl-lightning',
          count: 1,
        },
      }
    },
  })
  registry.register({
    name: 'imagen_recipes',
    description: 'search recipes',
    parameters: {
      type: 'object',
      properties: { keyword: { type: 'string' } },
    },
    async execute(args) {
      return { text: `找到配方：${args.keyword || 'all'}` }
    },
  })
  return registry
}

async function main() {
  const mock = await startMultiTurnMock()
  try {
    await check('pi-agent-core OpenAI 多轮工具循环与图片产物提取', async () => {
      const llm = createLlmService({
        getConfig: () => ({
          provider: 'openai',
          baseUrl: `${mock.origin}/v1`,
          model: 'gpt-4o-mini',
          apiKey: 'sk-test',
        }),
      })
      const runtime = createAgentRuntime({ llm, tools: makeRegistry() })
      const events = []
      const result = await runtime.run({
        messages: [{ role: 'user', content: '帮我画一只蓝猫' }],
        system: '你是创作助手',
        onEvent: (event) => events.push(event),
      })
      assert.equal(result.text, '已经帮你画好啦。')
      assert.equal(result.steps, 2, '首轮调工具 + 次轮输出终稿应为 2 步')
      assert.equal(result.toolResults.length, 1)
      assert.equal(result.toolResults[0].name, 'imagen_generate')
      assert.equal(result.images.length, 1)
      assert.equal(result.images[0].path, 'outputs/20261121-100000-j_1/01.png')
      assert.ok(events.some((e) => e.type === 'tool-start' && e.name === 'imagen_generate'))
      assert.ok(events.some((e) => e.type === 'tool-result' && e.images?.length === 1))
      assert.ok(events.some((e) => e.type === 'text-delta'))

      const secondReq = mock.requests.filter((r) => r.pathname === '/v1/chat/completions').at(-1)
      assert.ok(secondReq.body.messages.some((m) => m.role === 'tool'), '第二轮应发送标准 role=tool 消息而非 user 文本')
    })

    await check('Agent 思考档位默认 low，显式配置优先', async () => {
      const runWith = async (reasoningEffort) => {
        const llm = createLlmService({
          getConfig: () => ({
            provider: 'openai',
            baseUrl: `${mock.origin}/v1`,
            model: 'gpt-5',
            apiKey: 'sk-test',
            ...(reasoningEffort ? { reasoningEffort } : {}),
          }),
        })
        const start = mock.requests.length
        await createAgentRuntime({ llm, tools: makeRegistry() }).run({
          messages: [{ role: 'user', content: '帮我画一只蓝猫' }],
        })
        const first = mock.requests.slice(start).find((r) => r.pathname === '/v1/chat/completions')
        return first?.body ?? null
      }

      assert.equal((await runWith(''))?.reasoning_effort, 'low', '未配置时应默认 low')
      assert.equal((await runWith('high'))?.reasoning_effort, 'high', '显式档位优先于默认值')
      assert.equal((await runWith('off'))?.reasoning_effort, undefined, '显式 off 时不应发送思考参数')
    })

    await check('Agent 模型门控：即使 LLM 继续选择旧模型，也不展示提案或提交任务', async () => {
      const uiMock = await startAguiMock()
      try {
        const llm = createLlmService({ getConfig: () => ({ provider: 'openai',
          baseUrl: `${uiMock.origin}/v1`, model: 'gpt-4o-mini', apiKey: 'sk-test' }) })
        const registry = createToolRegistry()
        registerTools({ tools: registry }, { queue: {}, session: {}, defaultPreset: 'sdxl-lightning' })
        registerAguiTools(registry)
        const runtime = createAgentRuntime({ llm, tools: registry })
        const result = await runtime.run({ messages: [{ role: 'user', content: '提案' }],
          allowedPresetIds: ['cloud:siliconflow:Qwen/Qwen-Image'] })
        assert.equal(result.pending, null, 'mock 选择的 sdxl-lightning 不在本轮目录，不能生成确认卡')
        assert.ok(result.toolResults.some((item) => !item.ok), 'schema 校验或执行前门控必须返回失败')
        const schema = uiMock.requests[0].body.tools.find((item) => item.function.name === 'ui_propose_generation')
        assert.ok(!schema.function.parameters.properties.presetId.anyOf[0].enum.includes('sdxl-lightning'))
        const generate = uiMock.requests[0].body.tools.find((item) => item.function.name === 'imagen_generate')
        assert.ok(!generate.function.description.includes('cloud:siliconflow:black-forest-labs/FLUX.1-dev'),
          '生图工具说明不能重新塞回静态目录里的不可用模型')
      } finally { await uiMock.close() }
    })

    await check('Agent 显式选模约束：目录里其他模型可用也不能替换用户指定模型', async () => {
      const uiMock = await startAguiMock()
      try {
        const llm = createLlmService({ getConfig: () => ({ provider: 'openai', baseUrl: `${uiMock.origin}/v1`, model: 'gpt-4o-mini', apiKey: 'sk-test' }) })
        const result = await createAgentRuntime({ llm, tools: makeAguiRegistry() }).run({
          messages: [{ role: 'user', content: '使用BigLust，给我提案' }],
          requestedModelId: 'biglust-v16', allowedPresetIds: ['sdxl-lightning', 'biglust-v16'],
        })
        assert.equal(result.pending, null, 'mock 试图推荐 sdxl-lightning 必须被阻止')
        assert.ok(result.toolResults.some(item => !item.ok))
      } finally { await uiMock.close() }
    })

    await check('pi-agent-core Anthropic 原生 tool_use / tool_result 多轮循环', async () => {
      const llm = createLlmService({
        getConfig: () => ({
          provider: 'anthropic',
          baseUrl: mock.origin,
          model: 'claude-sonnet-4-5',
          apiKey: 'sk-ant-test',
        }),
      })
      const runtime = createAgentRuntime({ llm, tools: makeRegistry() })
      const result = await runtime.run({
        messages: [{ role: 'user', content: '查一下赛博朋克配方' }],
      })
      assert.equal(result.text, '找到赛博朋克配方。')
      assert.equal(result.steps, 2)
      const secondReq = mock.requests.filter((r) => r.pathname === '/v1/messages').at(-1)
      const toolResultMsg = secondReq.body.messages.find(
        (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'),
      )
      assert.ok(toolResultMsg, 'Anthropic 第二轮应带原生 tool_result 内容块')
    })

    await check('convertToLlm 过滤 UI 自定义消息并保留标准消息', async () => {
      const converted = convertToLlm([
        { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 },
        { role: 'ui-card', kind: 'intent', prompt: 'ignore me' },
        { role: 'custom', content: '补充说明', timestamp: 2 },
        { role: 'toolResult', toolCallId: 'c1', toolName: 't', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 3 },
      ])
      assert.equal(converted.length, 3)
      assert.equal(converted[0].role, 'user')
      assert.equal(converted[1].role, 'user')
      assert.equal(converted[2].role, 'toolResult')
    })

    await check('/api/agent/chat SSE 路由输出流式事件与终态图片', async () => {
      const llm = createLlmService({
        getConfig: () => ({
          provider: 'openai',
          baseUrl: `${mock.origin}/v1`,
          model: 'gpt-4o-mini',
          apiKey: 'sk-test',
        }),
      })
      const tools = makeRegistry()
      const routes = createAgentRoutes({ llm, tools })
      const route = routes.find((r) => r.name === 'agentChat')
      assert.ok(route)

      const apiServer = createServer((req, res) => route.handler(req, res))
      await new Promise((resolveListen) => apiServer.listen(0, '127.0.0.1', resolveListen))
      try {
        const { port } = apiServer.address()
        const response = await fetch(`http://127.0.0.1:${port}/api/agent/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: '画蓝猫' }] }),
        })
        assert.equal(response.status, 200)
        const raw = await response.text()
        const events = raw
          .split(/\n\n+/)
          .filter((block) => block.startsWith('data: '))
          .map((block) => JSON.parse(block.slice(6)))
        assert.ok(events.some((e) => e.type === 'tool-start'))
        assert.ok(events.some((e) => e.type === 'tool-result' && e.images?.length === 1))
        const done = events.find((e) => e.type === 'done')
        assert.ok(done, '应有 done 事件')
        assert.equal(done.text, '已经帮你画好啦。')
        assert.equal(done.images.length, 1)
      } finally {
        await new Promise((resolveClose) => {
          apiServer.closeAllConnections?.()
          apiServer.close(() => resolveClose())
        })
      }
    })

    await check('Agent 系统提示词：参考图槽、跨后端目录与凭据账本（M2.7）', async () => {
      const mock = await startMultiTurnMock()
      const llm = createLlmService({
        getConfig: () => ({
          provider: 'openai',
          baseUrl: `${mock.origin}/v1`,
          model: 'gpt-4o-mini',
          apiKey: 'sk-test',
        }),
      })
      const tools = makeRegistry()
      const routes = createAgentRoutes({
        llm,
        tools,
        getProvider: () => 'kaggle',
        getBackends: () => [
          { id: 'kaggle', configured: true, note: '账号可用' },
          { id: 'colab', configured: true, note: 'Google 账号已授权' },
        ],
        getHfTokenConfigured: () => false,
        getSession: () => ({ state: 'ready', provider: 'kaggle', device: 'T4' }),
        getQueue: () => ({ running: false, pending: 0 }),
      })
      const route = routes.find((item) => item.name === 'agentChat')
      const apiServer = createServer((req, res) => route.handler(req, res))
      await new Promise((resolveListen) => apiServer.listen(0, '127.0.0.1', resolveListen))
      try {
        const { port } = apiServer.address()
        const response = await fetch(`http://127.0.0.1:${port}/api/agent/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            messages: [{ role: 'user', content: '参考这张图画一只猫' }],
            presetId: 'sdxl-lightning',
            references: [
              'outputs/2026/11/22/ref-a.png',
              'outputs/2026/11/22/ref-a.png',
              '../etc/passwd',
              'outputs/2026/11/22/ref-b.png',
            ],
            stream: false,
          }),
        })
        assert.equal(response.status, 200)
        await response.json()
        const system = (mock.requests[0]?.body?.messages ?? [])
          .filter((message) => message.role === 'system')
          .map((message) => (typeof message.content === 'string' ? message.content : ''))
          .join('\n')
        assert.ok(system.includes('待生成参考图槽'), '应把 references 注入 Layer 2')
        assert.ok(system.includes('outputs/2026/11/22/ref-a.png'))
        assert.ok(system.includes('outputs/2026/11/22/ref-b.png'))
        assert.ok(!system.includes('ref-a.png、outputs/2026/11/22/ref-a.png'), '重复路径应去重')
        assert.ok(!system.includes('../etc/passwd'), '非法路径应丢弃，不进入模型上下文')
        assert.ok(system.includes('当前表单模型：SDXL Lightning'), '应注入当前表单模型及其参考能力')
        assert.ok(system.includes('不支持原生参考图'))
        assert.ok(system.includes('FLUX.2 Klein 9B'), '跨已配置后端的目录应包含 9B 模型（Colab / 私有 Worker）')
        assert.ok(!system.includes('仅 Colab'), '9B 已补 private-worker 来源，不再只有 Colab')
        assert.ok(system.includes('可切换后端：Colab'), '应告知可切换的后端')
        assert.ok(system.includes('HuggingFace Token：未配置'), '应注入 HF Token 门控事实')
        assert.ok(system.includes('需 HF Token'), '目录里的 gated 标签应可见')
      } finally {
        await new Promise((resolveClose) => {
          apiServer.closeAllConnections?.()
          apiServer.close(() => resolveClose())
        })
        await mock.close().catch(() => {})
      }
    })

    await check('Agent 系统提示词：商业生图 API 按张计费、无冷启动，不沿用 GPU 会话说明', () => {
      const cloudId = 'cloud:siliconflow:black-forest-labs/FLUX.1-dev'
      const backends = [
        { id: 'local-gpu', configured: true, note: '本机引擎已就绪（Vulkan）' },
        { id: 'cloud-api', configured: true, note: '已配置：SiliconFlow' },
      ]
      const system = buildAgentSystemPrompt({
        provider: 'local-gpu',
        backends,
        presets: [presetById('realvisxl-lightning'), presetById(cloudId)],
        localGpu: { configuredPresets: ['realvisxl-lightning'] },
        session: { state: 'ready', provider: 'local-gpu', device: 'Vulkan' },
        queue: { running: false, pending: 0 },
      })
      assert.ok(system.includes(cloudId), '已配置厂商的云端模型应进入模型目录')
      assert.ok(system.includes('仅 商业生图 API'), '云端模型应标注只能走商业 API')
      assert.ok(system.includes('切到商业生图 API：按张计费'), '跨来源决策应给出商业 API 的真实代价')
      assert.ok(!system.includes('切换到它需要冷启动'), '不得把商业 API 切换描述成冷启动')
      // 当前生效来源就是商业 API 时，会话段落不能再说「云端会话已就绪」。
      const onCloud = buildAgentSystemPrompt({
        provider: 'cloud-api',
        backends,
        presets: [presetById(cloudId)],
        session: { state: 'ready', provider: 'local-gpu', device: 'Vulkan' },
        queue: { running: false, pending: 0 },
      })
      assert.ok(onCloud.includes('没有 GPU 会话需要唤醒'), '商业 API 应说明没有可管理的 GPU 会话')
      assert.ok(onCloud.includes('不会关闭它'), '当前仍有 GPU 实例时，应说明商业 API 出图不会关掉它')
      assert.ok(!onCloud.includes('云端会话已就绪'), '商业 API 没有会话，不能沿用就绪文案')
    })

    await check('Agent 目录：只把已配置 Key 的商业 API 厂商模型写进提示词', async () => {
      const mock = await startMultiTurnMock()
      const siliconflowId = 'cloud:siliconflow:black-forest-labs/FLUX.1-dev'
      const falId = 'cloud:fal:fal-ai/flux/dev'
      const routes = createAgentRoutes({
        llm: createLlmService({
          getConfig: () => ({
            provider: 'openai',
            baseUrl: `${mock.origin}/v1`,
            model: 'gpt-4o-mini',
            apiKey: 'sk-test',
          }),
        }),
        tools: makeRegistry(),
        getProvider: () => 'local-gpu',
        getPresets: () => [presetById('realvisxl-lightning'), presetById(siliconflowId), presetById(falId)],
        getCloudVendors: () => ['siliconflow'],
        getBackends: () => [
          { id: 'local-gpu', configured: true, note: '本机引擎已就绪（Vulkan）' },
          { id: 'cloud-api', configured: true, note: '已配置：SiliconFlow' },
        ],
        getHfTokenConfigured: () => false,
        getSession: () => ({ state: 'ready', provider: 'local-gpu', device: 'Vulkan' }),
        getQueue: () => ({ running: false, pending: 0 }),
      })
      const route = routes.find((item) => item.name === 'agentChat')
      const apiServer = createServer((req, res) => route.handler(req, res))
      await new Promise((resolveListen) => apiServer.listen(0, '127.0.0.1', resolveListen))
      try {
        const { port } = apiServer.address()
        const response = await fetch(`http://127.0.0.1:${port}/api/agent/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: '换成 FLUX.1 dev 重画' }], stream: false }),
        })
        assert.equal(response.status, 200)
        await response.json()
        const system = (mock.requests[0]?.body?.messages ?? [])
          .filter((message) => message.role === 'system')
          .map((message) => (typeof message.content === 'string' ? message.content : ''))
          .join('\n')
        assert.ok(system.includes(siliconflowId), '已配置 Key 的 SiliconFlow 模型应可见')
        assert.ok(!system.includes(falId), '未配置 Key 的 fal 模型不应诱导模型推荐')
      } finally {
        await new Promise((resolveClose) => {
          apiServer.closeAllConnections?.()
          apiServer.close(() => resolveClose())
        })
        await mock.close().catch(() => {})
      }
    })

    await check('AGUI 提案卡：云端预设原样进入卡片，自定义端点与视频模型边界正确', async () => {
      const registry = createToolRegistry()
      registerAguiTools(registry)
      const propose = registry.get('ui_propose_generation')
      const presetSchema = propose.parameters.properties.presetId
      const ids = presetSchema.anyOf[0].enum
      const cloudId = 'cloud:siliconflow:black-forest-labs/FLUX.1-dev'
      assert.equal(presetSchema.enum, undefined, '不能只给静态 enum：自定义端点模型 id 无法枚举')
      assert.ok(ids.includes(cloudId), '提案工具的 presetId 枚举必须包含云端预设')
      assert.ok(!ids.some((id) => id.includes('MiniMax')), '视频模型不属于文生图提案')
      assert.equal(presetSchema.anyOf[1].pattern, CLOUD_PRESET_ID_PATTERN, '自定义云端模型走 pattern 放行')
      const card = await registry.execute('ui_propose_generation', {
        prompt: 'a muscular Chinese man in an industrial gym',
        presetId: cloudId,
      })
      assert.equal(card.ok, true)
      assert.equal(card.data.ui.presetId, cloudId, '云端预设不得被静默回退成本地预设')
      assert.match(card.text, /确认卡/, '工具应回执卡片已展示')
      // 自定义端点（cloud:custom:<model>）：id 由用户填写，必须原样进卡片。
      const customId = 'cloud:custom:my-finetune-v2'
      const custom = await registry.execute('ui_propose_generation', {
        prompt: 'a custom model scene',
        presetId: customId,
      })
      assert.equal(custom.ok, true)
      assert.equal(custom.data.ui.presetId, customId, '自定义云端模型 id 不得被回退')
      const video = await registry.execute('ui_propose_generation', {
        prompt: 'x',
        presetId: 'cloud:siliconflow:MiniMaxAI/MiniMax-H3',
      })
      assert.equal(video.data.ui.presetId, DEFAULT_PRESET, '视频模型不能生成文生图确认卡')
    })

    await check('Agent 本地兜底：挂了参考图且当前模型不支持时优先改选支持参考的模型（M2.7）', async () => {
      const llm = createLlmService({ getConfig: () => ({}) })
      assert.equal(llm.getSelection(), null, '无配置时应走本地兜底')
      const routes = createAgentRoutes({ llm, tools: makeRegistry(), getProvider: () => 'kaggle' })
      const route = routes.find((item) => item.name === 'agentChat')
      const apiServer = createServer((req, res) => route.handler(req, res))
      await new Promise((resolveListen) => apiServer.listen(0, '127.0.0.1', resolveListen))
      try {
        const { port } = apiServer.address()
        const post = async (references) => {
          const response = await fetch(`http://127.0.0.1:${port}/api/agent/chat`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              messages: [{ role: 'user', content: '参考这张图生成一张新海报' }],
              presetId: 'sdxl-lightning',
              ...(references ? { references } : {}),
              stream: false,
            }),
          })
          assert.equal(response.status, 200)
          return response.json()
        }
        const withRefs = await post(['outputs/2026/11/22/ref-a.png'])
        assert.equal(withRefs.pending?.type, 'proposal')
        assert.equal(withRefs.pending.presetId, 'flux2-klein-4b', 'kaggle 上应改选支持参考的 flux2-klein-4b')
        assert.ok(withRefs.pending.notes.includes('已为参考图改选'), '本地兜底应说明为什么换模型')
        // 没有参考图时不改模型，仍是当前预设。
        const noRefs = await post(null)
        assert.equal(noRefs.pending.presetId, 'sdxl-lightning')
        assert.ok(noRefs.pending.notes.includes('本地模式'))
      } finally {
        await new Promise((resolveClose) => {
          apiServer.closeAllConnections?.()
          apiServer.close(() => resolveClose())
        })
      }
    })

    await check('AGUI 提案卡：ui_propose_generation 触发 proposal 事件并立即结束本轮', async () => {
      const agui = await startAguiMock()
      try {
        const llm = createLlmService({
          getConfig: () => ({
            provider: 'openai',
            baseUrl: `${agui.origin}/v1`,
            model: 'gpt-4o-mini',
            apiKey: 'sk-test',
          }),
        })
        const runtime = createAgentRuntime({ llm, tools: makeAguiRegistry() })
        const events = []
        const result = await runtime.run({
          messages: [{ role: 'user', content: '帮我提案画一只雨夜黑猫' }],
          system: '你是创作助手',
          locale: 'zh',
          onEvent: (event) => events.push(event),
        })
        const proposal = events.find((event) => event.type === 'proposal')
        assert.ok(proposal, '应发出 proposal 事件')
        assert.equal(proposal.prompt, 'a black cat on a neon rooftop in the rain, cinematic 16:9')
        assert.equal(proposal.summaryZh, '雨夜霓虹屋顶上的黑猫')
        assert.equal(proposal.presetId, 'sdxl-lightning')
        assert.equal(proposal.ratioId, '16:9')
        assert.equal(proposal.count, 2)
        assert.equal(result.pending?.type, 'proposal', 'done 应带 pending 供非流式客户端兜底')
        assert.equal(result.stopReason, 'awaiting-user', '展示卡片后本轮应以 awaiting-user 结束')
        assert.equal(result.text, '', '提案卡轮不应再输出第二段正文')
        assert.equal(agui.requests.length, 1, '卡片展示后不得再跑一次 LLM（省 Token 且避免重复提交）')
        assert.equal(events.some((event) => event.type === 'tool-result'), false, 'UI 工具不再重复发 tool-result')
      } finally {
        await agui.close().catch(() => {})
      }
    })

    await check('AGUI 澄清卡：dimensions + draft 进入 clarify 事件', async () => {
      const agui = await startAguiMock()
      try {
        const llm = createLlmService({
          getConfig: () => ({
            provider: 'openai',
            baseUrl: `${agui.origin}/v1`,
            model: 'gpt-4o-mini',
            apiKey: 'sk-test',
          }),
        })
        const runtime = createAgentRuntime({ llm, tools: makeAguiRegistry() })
        const events = []
        const result = await runtime.run({
          messages: [{ role: 'user', content: '先澄清一下要什么风格' }],
          onEvent: (event) => events.push(event),
        })
        const clarify = events.find((event) => event.type === 'clarify')
        assert.ok(clarify, '应发出 clarify 事件')
        assert.equal(clarify.question, '想要什么风格？')
        assert.equal(clarify.dimensions[0].id, 'style')
        assert.deepEqual(clarify.dimensions[0].options.map((option) => option.value), ['写实', '插画'])
        assert.equal(clarify.options.length, 2, '旧版 options 字段也要有，兼容旧客户端')
        assert.equal(clarify.draft.prompt, 'draft cat in rain', '草稿方案随澄清卡下发')
        assert.equal(result.pending?.type, 'clarify')
        assert.equal(result.stopReason, 'awaiting-user')
        assert.equal(agui.requests.length, 1)
      } finally {
        await agui.close().catch(() => {})
      }
    })

    await check('AGUI 决策选项：发出 decision 并结束本轮，非法选项不挂起', async () => {
      const agui = await startAguiMock()
      try {
        const registry = makeAguiRegistry()
        const invalid = await registry.execute('ui_offer_choices', {
          question: '怎么调整？', options: [{ label: '同一个' }, { label: '同一个' }],
        })
        assert.equal(invalid.data?.ui, undefined, '去重后不足两个选项不能挂起')
        const llm = createLlmService({
          getConfig: () => ({ provider: 'openai', baseUrl: `${agui.origin}/v1`, model: 'gpt-4o-mini', apiKey: 'sk-test' }),
        })
        const events = []
        const result = await createAgentRuntime({ llm, tools: registry }).run({
          messages: [{ role: 'user', content: '给我几个决策选项' }],
          onEvent: event => events.push(event),
        })
        const decision = events.find(event => event.type === 'decision')
        assert.equal(decision?.question, '接下来想怎么调整？')
        assert.equal(decision.options[0].recommended, true)
        assert.equal(decision.options[1].value, '探索构图', '未给 value 时使用可见标题')
        assert.equal(result.pending?.type, 'decision', '非流式响应同样携带方案卡')
        assert.equal(result.stopReason, 'awaiting-user')
        assert.equal(agui.requests.length, 1, '等待选择期间不继续调用模型')
      } finally {
        await agui.close().catch(() => {})
      }
    })

    await check('AGUI 作业绑定：工具返回 jobIds 时发出 job-bound', async () => {
      const agui = await startAguiMock()
      try {
        const llm = createLlmService({
          getConfig: () => ({
            provider: 'openai',
            baseUrl: `${agui.origin}/v1`,
            model: 'gpt-4o-mini',
            apiKey: 'sk-test',
          }),
        })
        const runtime = createAgentRuntime({ llm, tools: makeAguiRegistry() })
        const events = []
        const result = await runtime.run({
          messages: [{ role: 'user', content: '直接生成一只猫' }],
          onEvent: (event) => events.push(event),
        })
        const bound = events.find((event) => event.type === 'job-bound')
        assert.ok(bound, '直接生成应发出 job-bound，前端据此显示进度')
        assert.equal(bound.jobId, 'j_1')
        assert.equal(bound.presetId, 'sdxl-lightning')
        assert.equal(result.stopReason, 'stop', '直接执行路径应正常跑完第二轮到终稿')
        assert.equal(result.text, '已经处理好了。')
        assert.equal(agui.requests.length, 2, '直接执行需要第二轮把工具结果交回模型')
      } finally {
        await agui.close().catch(() => {})
      }
    })

    await check('舞台上下文工具：读取本轮 stage 并返回当前作品信息', async () => {
      const agui = await startAguiMock()
      try {
        const llm = createLlmService({
          getConfig: () => ({
            provider: 'openai',
            baseUrl: `${agui.origin}/v1`,
            model: 'gpt-4o-mini',
            apiKey: 'sk-test',
          }),
        })
        const runtime = createAgentRuntime({ llm, tools: makeAguiRegistry() })
        const events = []
        await runtime.run({
          messages: [{ role: 'user', content: '把舞台这张图记下来' }],
          stage: {
            imagePath: 'imagen-output/20260101-120000-j_1/01.png',
            presetId: 'sdxl-lightning',
            width: 1024,
            height: 1024,
            seed: 42,
            prompt: 'stage prompt',
          },
          onEvent: (event) => events.push(event),
        })
        const toolResult = events.find((event) => event.type === 'tool-result' && event.name === 'imagen_stage_context')
        assert.ok(toolResult, '应产生 imagen_stage_context 的工具结果')
        assert.ok(toolResult.text.includes('imagen-output/20260101-120000-j_1/01.png'), '应返回舞台作品路径')
        assert.ok(toolResult.text.includes('seed：42'), '应返回 seed')
        assert.ok(toolResult.text.includes('stage prompt'), '应返回原始 Prompt')
      } finally {
        await agui.close().catch(() => {})
      }
    })

    await check('M3.5 Phase B：imagen_inspect 回看产物图返回 pi-ai image 块（视觉门控交给底座）', async () => {
      // 1×1 透明 PNG：足够验证读字节 → base64 → ImageContent 的链路，无需真实大模型产物。
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      )
      const dir = await mkdtemp(join(tmpdir(), 'aigc-inspect-'))
      try {
        await mkdir(join(dir, 'outputs', 'cat'), { recursive: true })
        await writeFile(join(dir, 'outputs', 'cat', '01.png'), png)
        // ctx 只需提供 workingDirectory.defaultDirectory 供 resolveOutputPath 解析工作区。
        const ctx = { get: (key) => (key === 'workingDirectory' ? { defaultDirectory: dir } : undefined) }
        const { blocks, skipped } = await buildInspectBlocks(ctx, ['outputs/cat/01.png', '../etc/passwd'])
        assert.equal(blocks.length, 1, '合法产物应生成 1 个 image 块')
        assert.equal(blocks[0].type, 'image')
        assert.equal(blocks[0].mimeType, 'image/png')
        assert.equal(Buffer.from(blocks[0].data, 'base64').toString('base64'), png.toString('base64'))
        assert.equal(skipped.length, 1, '越界路径应被跳过')
        assert.ok(skipped[0].reason.includes('不在产物目录'))

        // 体积护栏：超过 inspectMaxBytes 的图片不注入。
        await writeFile(join(dir, 'outputs', 'cat', 'huge.png'), Buffer.alloc(3 * 1024 * 1024, 1))
        const huge = await buildInspectBlocks(ctx, ['outputs/cat/huge.png'])
        assert.equal(huge.blocks.length, 0, '超大文件不应注入视觉上下文')
        assert.ok(huge.skipped[0].reason.includes('文件过大'))
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    })

    await check('M3.5 Phase B：imagen_inspect 工具注册并返回 content 图片块', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'aigc-inspect-tool-'))
      try {
        await mkdir(join(dir, 'outputs', 'cat'), { recursive: true })
        const png = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          'base64',
        )
        await writeFile(join(dir, 'outputs', 'cat', '01.png'), png)
        const ctx = { get: (key) => (key === 'workingDirectory' ? { defaultDirectory: dir } : undefined) }
        const registry = createToolRegistry()
        registerAguiTools(registry, { ctx })
        const executed = await registry.execute('imagen_inspect', { paths: ['outputs/cat/01.png'], focus: '手部' })
        assert.equal(executed.ok, true)
        assert.equal(executed.content.length, 1, '应返回 1 个 image 块')
        assert.equal(executed.content[0].type, 'image')
        assert.ok(executed.text.includes('手部'))
        assert.ok(executed.text.includes('评估维度'))
        // toPiAgentTools 应把 image 块透传到 AgentToolResult.content。
        const piTool = registry.toPiAgentTools().find((tool) => tool.name === 'imagen_inspect')
        const result = await piTool.execute('call_1', { paths: ['outputs/cat/01.png'] })
        assert.ok(result.content.some((block) => block.type === 'image'), 'pi-agent 工具结果应含 image 块')
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    })

    await check('M3.5 Phase C：ui_propose_explore 触发 explore 事件并立即结束本轮', async () => {
      const agui = await startAguiMock()
      try {
        const llm = createLlmService({
          getConfig: () => ({ provider: 'openai', baseUrl: `${agui.origin}/v1`, model: 'gpt-4o-mini', apiKey: 'sk-test' }),
        })
        const runtime = createAgentRuntime({ llm, tools: makeAguiRegistry() })
        const events = []
        const result = await runtime.run({
          messages: [{ role: 'user', content: '帮我探索多试几个方向' }],
          onEvent: (event) => events.push(event),
        })
        const explore = events.find((event) => event.type === 'explore')
        assert.ok(explore, '应发出 explore 事件')
        assert.equal(explore.strategy, '第 1 轮测 4 种构图方向，挑最优 1 张后做 4 张细节变体')
        assert.equal(explore.maxRounds, 2)
        assert.equal(explore.maxImages, 8)
        assert.equal(explore.estCost, '约 ¥0.3')
        assert.equal(result.pending?.type, 'explore')
        assert.equal(result.stopReason, 'awaiting-user', '探索卡展示后本轮应等待授权')
        assert.equal(agui.requests.length, 1, '卡片展示后不得再跑一次 LLM')
        assert.equal(events.some((event) => event.type === 'tool-result'), false)
      } finally {
        await agui.close().catch(() => {})
      }
    })

    await check('M3.5 Phase C：探索预算护栏达到 maxImages 后自动收敛', async () => {
      // 构造一个"每次调用都提交 4 张图"的批量工具，预算 maxImages=4，一次即触顶。
      const registry = createToolRegistry()
      registerAguiTools(registry)
      registry.register({
        name: 'imagen_batch',
        description: 'batch generate',
        parameters: { type: 'object', properties: { items: { type: 'array' } } },
        async execute() {
          return {
            text: 'batch done',
            data: { jobIds: ['j1', 'j2', 'j3', 'j4'], presetId: 'sdxl-lightning', count: 4 },
          }
        },
      })
      // mock：首轮调 imagen_batch，之后回到模型；预算触顶后 finishTurn 应直接收敛。
      const mock = await startMultiTurnMock()
      try {
        // 用 AguiMock 风格：首轮返回 imagen_batch 调用。这里直接复用 run 的 budget 逻辑，
        // 用一个自定义 mock 让它首轮输出 imagen_batch 工具调用。
        const custom = createServer(async (req, res) => {
          let raw = ''
          for await (const chunk of req) raw += chunk
          let body = null
          try { body = raw ? JSON.parse(raw) : null } catch { body = null }
          const hasToolResult = Array.isArray(body?.messages) && body.messages.some((m) => m.role === 'tool')
          const chunks = hasToolResult
            ? [
                { choices: [{ delta: { content: '探索完成' }, finish_reason: 'stop' }] },
              ]
            : [
                { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_b', type: 'function', function: { name: 'imagen_batch', arguments: '{"items":[]}' } }] }, finish_reason: 'tool_calls' }] },
              ]
          const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.end(text)
        })
        await new Promise((resolveListen) => custom.listen(0, '127.0.0.1', resolveListen))
        try {
          const customLlm = createLlmService({
            getConfig: () => ({ provider: 'openai', baseUrl: `http://127.0.0.1:${custom.address().port}/v1`, model: 'gpt-4o-mini', apiKey: 'sk-test' }),
          })
          const runtime = createAgentRuntime({ llm: customLlm, tools: registry })
          const events = []
          const result = await runtime.run({
            messages: [{ role: 'user', content: '开始探索' }],
            exploreBudget: { maxImages: 4, maxRounds: 2 },
            onEvent: (event) => events.push(event),
          })
          assert.ok(events.some((event) => event.type === 'explore-progress' && event.produced === 4), '应发探索进度事件')
          assert.ok(events.some((event) => event.type === 'budget-exhausted'), '达到 maxImages 应发预算耗尽事件')
          assert.equal(result.stopReason, 'budget-exhausted', '应以预算耗尽收敛')
          assert.equal(result.text, '探索完成', '达到上限后仍应允许模型输出最终对比总结')
        } finally {
          await new Promise((resolveClose) => { custom.closeAllConnections?.(); custom.close(() => resolveClose()) })
        }
      } finally {
        await mock.close().catch(() => {})
      }
    })

    await check('M3.5 Phase B：非 opencode 厂商视觉模型在 piModelOf 与端到端调用中均注入 image_url，纯文本模型自动剥离', async () => {
      assert.deepEqual(piModelOf({ provider: 'openai', model: 'gpt-4o' }).input, ['text', 'image'])
      assert.deepEqual(piModelOf({ provider: 'anthropic', model: 'claude-sonnet-4-5' }).input, ['text', 'image'])
      assert.deepEqual(piModelOf({ provider: 'gemini', model: 'gemini-2.5-flash' }).input, ['text', 'image'])
      assert.deepEqual(piModelOf({ provider: 'deepseek', model: 'deepseek-chat' }).input, ['text'])
      assert.deepEqual(piModelOf({ provider: 'siliconflow', model: 'THUDM/GLM-4.1V-9B-Thinking' }).input, ['text', 'image'])

      const dir = await mkdtemp(join(tmpdir(), 'aigc-vision-e2e-'))
      const capturedBodies = []
      const server = createServer(async (req, res) => {
        let raw = ''
        for await (const chunk of req) raw += chunk
        const body = raw ? JSON.parse(raw) : null
        capturedBodies.push(body)
        const hasTool = Array.isArray(body?.messages) && body.messages.some((m) => m.role === 'tool')
        const chunks = hasTool
          ? [{ choices: [{ delta: { content: '审图完成' }, finish_reason: 'stop' }] }]
          : [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_insp', type: 'function', function: { name: 'imagen_inspect', arguments: '{"paths":["outputs/cat/01.png"]}' } }] }, finish_reason: 'tool_calls' }] }]
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.end(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n')
      })
      try {
        await mkdir(join(dir, 'outputs', 'cat'), { recursive: true })
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
        await writeFile(join(dir, 'outputs', 'cat', '01.png'), png)
        const ctx = { get: (key) => (key === 'workingDirectory' ? { defaultDirectory: dir } : undefined) }
        const registry = createToolRegistry()
        registerAguiTools(registry, { ctx })
        await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
        const baseUrl = `http://127.0.0.1:${server.address().port}/v1`

        // 1) OpenAI 视觉模型 gpt-4o：二次请求必须携带 data:image/png;base64 image_url。
        const visionRuntime = createAgentRuntime({
          llm: createLlmService({ getConfig: () => ({ provider: 'openai', baseUrl, model: 'gpt-4o', apiKey: 'sk-test' }) }),
          tools: registry,
        })
        await visionRuntime.run({ messages: [{ role: 'user', content: '回看产物图' }] })
        const visionSecond = capturedBodies.at(-1)
        const hasImageUrl = JSON.stringify(visionSecond?.messages || []).includes('data:image/png;base64,')
        assert.equal(hasImageUrl, true, 'OpenAI gpt-4o 必须真正把图片 base64 发到上游 LLM')

        // 2) 纯文本模型 deepseek-chat：图片应由 pi-ai 自动过滤，不发 image_url。
        const textRuntime = createAgentRuntime({
          llm: createLlmService({ getConfig: () => ({ provider: 'deepseek', baseUrl, model: 'deepseek-chat', apiKey: 'sk-test' }) }),
          tools: registry,
        })
        await textRuntime.run({ messages: [{ role: 'user', content: '回看产物图' }] })
        const textSecond = capturedBodies.at(-1)
        assert.equal(JSON.stringify(textSecond?.messages || []).includes('data:image/png;base64,'), false, '纯文本模型不得发 image_url')
      } finally {
        await new Promise((resolveClose) => { server.closeAllConnections?.(); server.close(() => resolveClose()) })
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    })

    await check('M3.5 Phase C：探索前瞻配额拦截超额调用，失败提交不扣预算，批量文本可提取产物图', async () => {
      const extracted = extractGeneratedImages(
        '[1] 成功 · 任务 j1\n  产物：outputs/2026/11/23/cat/01.png（1024×1024，seed 42）\n  URL：/api/file?path=outputs%2F2026%2F11%2F23%2Fcat%2F01.png',
        { jobIds: ['j1'], count: 1 },
      )
      assert.equal(extracted.length, 1, 'imagen_batch 的 产物： 行应被提取进 images')
      assert.equal(extracted[0].path, 'outputs/2026/11/23/cat/01.png')

      let step = 0
      const registry = createToolRegistry()
      registerAguiTools(registry)
      registry.register({
        name: 'imagen_generate',
        description: 'generate',
        parameters: { type: 'object', properties: { count: { type: 'integer' }, fail: { type: 'boolean' } } },
        async execute(args) {
          if (args.fail) return { text: '提交失败：queue_full' }
          return { text: 'done', data: { jobId: 'jg', jobIds: ['jg'], count: args.count || 1 } }
        },
      })
      registry.register({
        name: 'imagen_batch',
        description: 'batch',
        parameters: { type: 'object', properties: { items: { type: 'array' } } },
        async execute(args) {
          return { text: 'batch ok', data: { jobIds: (args.items || []).map((_, i) => `jb-${i}`), count: (args.items || []).length } }
        },
      })

      const blockedReasons = []
      const server = createServer(async (req, res) => {
        let raw = ''
        for await (const chunk of req) raw += chunk
        const body = raw ? JSON.parse(raw) : null
        const toolMsgs = (body?.messages || []).filter((m) => m.role === 'tool')
        for (const msg of toolMsgs) {
          if (typeof msg.content === 'string' && msg.content.includes('超出当前剩余预算')) {
            blockedReasons.push(msg.content)
          }
        }
        step += 1
        let chunks
        if (step === 1) {
          chunks = [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'imagen_generate', arguments: '{"fail":true,"count":2}' } }] }, finish_reason: 'tool_calls' }] }]
        } else if (step === 2) {
          chunks = [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c2', type: 'function', function: { name: 'imagen_generate', arguments: '{"count":2}' } }] }, finish_reason: 'tool_calls' }] }]
        } else if (step === 3) {
          // 剩余 2 张时尝试一次批量 4 张，应被 beforeToolCall 拦截。
          chunks = [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c3', type: 'function', function: { name: 'imagen_batch', arguments: '{"items":[{},{},{},{}]}' } }] }, finish_reason: 'tool_calls' }] }]
        } else if (step === 4) {
          chunks = [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c4', type: 'function', function: { name: 'imagen_batch', arguments: '{"items":[{},{}]}' } }] }, finish_reason: 'tool_calls' }] }]
        } else {
          chunks = [{ choices: [{ delta: { content: '4 张对比总结完毕' }, finish_reason: 'stop' }] }]
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.end(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n')
      })
      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      try {
        const llm = createLlmService({
          getConfig: () => ({ provider: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'gpt-4o-mini', apiKey: 'sk-test' }),
        })
        const runtime = createAgentRuntime({ llm, tools: registry })
        const events = []
        const result = await runtime.run({
          messages: [{ role: 'user', content: '探索 4 张' }],
          exploreBudget: { maxImages: 4, maxRounds: 2 },
          onEvent: (event) => events.push(event),
        })
        const progress = events.filter((e) => e.type === 'explore-progress').map((e) => e.produced)
        assert.deepEqual(progress, [2, 4], '失败提交与被拦截超额批量均不得扣减预算')
        assert.ok(blockedReasons.length >= 1, '超剩余预算的批量调用应被 beforeToolCall 拦截')
        assert.equal(result.stopReason, 'budget-exhausted')
        assert.equal(result.text, '4 张对比总结完毕')
      } finally {
        await new Promise((resolveClose) => { server.closeAllConnections?.(); server.close(() => resolveClose()) })
      }
    })

    await check('M3.5 Phase C：探索授权注入 system prompt 并覆盖默认确认护栏', async () => {
      const routeMock = await startMultiTurnMock()
      const llm = createLlmService({
        getConfig: () => ({ provider: 'openai', baseUrl: `${routeMock.origin}/v1`, model: 'gpt-4o-mini', apiKey: 'sk-test' }),
      })
      const routes = createAgentRoutes({ llm, tools: makeAguiRegistry(), getProvider: () => 'kaggle' })
      const route = routes.find((item) => item.name === 'agentChat')
      const apiServer = createServer((req, res) => route.handler(req, res))
      await new Promise((resolveListen) => apiServer.listen(0, '127.0.0.1', resolveListen))
      try {
        const { port } = apiServer.address()
        const response = await fetch(`http://127.0.0.1:${port}/api/agent/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            messages: [{ role: 'user', content: '先测 4 种构图再精修' }],
            exploreBudget: { maxRounds: 2, maxImages: 8 },
            stream: false,
          }),
        })
        assert.equal(response.status, 200)
        const system = (routeMock.requests[0]?.body?.messages ?? [])
          .filter((message) => message.role === 'system')
          .map((message) => (typeof message.content === 'string' ? message.content : ''))
          .join('\n')
        assert.ok(system.includes('用户已点击「开始探索」并授权本次预算'), '探索授权应注入 Layer 1')
        assert.ok(system.includes('最多 2 轮、最多 8 张图片'), '授权文案应带具体硬预算')
        assert.ok(system.includes('本轮不要再调用 ui_propose_generation'), '应明确覆盖默认确认护栏')
      } finally {
        await new Promise((resolveClose) => { apiServer.closeAllConnections?.(); apiServer.close(() => resolveClose()) })
        await routeMock.close().catch(() => {})
      }
    })

    await check('无 LLM Key：/api/agent/chat 本地兜底返回提案卡而不是 503', async () => {
      const llm = createLlmService({ getConfig: () => ({}) })
      const tools = makeAguiRegistry()
      const routes = createAgentRoutes({ llm, tools })
      const route = routes.find((r) => r.name === 'agentChat')
      const apiServer = createServer((req, res) => route.handler(req, res))
      await new Promise((resolveListen) => apiServer.listen(0, '127.0.0.1', resolveListen))
      try {
        const { port } = apiServer.address()
        const response = await fetch(`http://127.0.0.1:${port}/api/agent/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: '画一只橘猫' }], locale: 'zh' }),
        })
        assert.equal(response.status, 200, '未配置模型时应静默降级，不返回 503')
        const raw = await response.text()
        const events = raw.split(/\n\n+/).filter((block) => block.startsWith('data: ')).map((block) => JSON.parse(block.slice(6)))
        const proposal = events.find((event) => event.type === 'proposal')
        assert.ok(proposal, '降级路径也应产出提案卡')
        assert.equal(proposal.source, 'local')
        assert.ok(proposal.prompt.includes('橘猫'))
        const done = events.find((event) => event.type === 'done')
        assert.equal(done.pending?.type, 'proposal')
      } finally {
        await new Promise((resolveClose) => {
          apiServer.closeAllConnections?.()
          apiServer.close(() => resolveClose())
        })
      }
    })

    await check('并发工具护栏：同轮出现 ui_propose_generation 后阻止后续 imagen_generate 执行', async () => {
      const agui = await startAguiMock()
      let generateCalls = 0
      const registry = createToolRegistry()
      registerAguiTools(registry)
      registry.register({
        name: 'imagen_generate',
        description: 'generate image',
        parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
        async execute() {
          generateCalls += 1
          return { text: 'should not execute' }
        },
      })
      try {
        const llm = createLlmService({
          getConfig: () => ({
            provider: 'openai',
            baseUrl: `${agui.origin}/v1`,
            model: 'gpt-4o-mini',
            apiKey: 'sk-test',
          }),
        })
        const runtime = createAgentRuntime({ llm, tools: registry })
        const events = []
        const result = await runtime.run({
          messages: [{ role: 'user', content: '同轮并发测试' }],
          onEvent: (event) => events.push(event),
        })
        assert.equal(generateCalls, 0, '产生交互卡片后同轮后续生成工具必须被拦截，不得消耗 GPU')
        assert.equal(result.stopReason, 'awaiting-user')
        assert.equal(result.pending?.type, 'proposal')
        assert.ok(events.some((event) => event.type === 'proposal'))
      } finally {
        await agui.close().catch(() => {})
      }
    })

    await check('SSE 断连透传 AbortSignal：前端中止时立即 abort agent.run', async () => {
      let receivedSignal = null
      let abortedObserved = false
      const fakeRuntime = {
        run(input) {
          receivedSignal = input.signal
          return new Promise((_resolve, reject) => {
            input.onEvent?.({ type: 'text-delta', step: 1, text: 'hi' })
            input.signal?.addEventListener('abort', () => {
              abortedObserved = true
              const err = new Error('aborted')
              err.code = 'llm_aborted'
              reject(err)
            }, { once: true })
          })
        },
      }
      const llm = { getSelection: () => ({ provider: 'openai', model: 'gpt-4o-mini' }) }
      const routes = createAgentRoutes({ llm, tools: makeRegistry(), runtime: fakeRuntime })
      const route = routes.find((r) => r.name === 'agentChat')
      const apiServer = createServer((req, res) => route.handler(req, res))
      await new Promise((resolveListen) => apiServer.listen(0, '127.0.0.1', resolveListen))
      try {
        const { port } = apiServer.address()
        const clientAbort = new AbortController()
        const response = await fetch(`http://127.0.0.1:${port}/api/agent/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
          signal: clientAbort.signal,
        })
        const reader = response.body.getReader()
        await reader.read()
        clientAbort.abort()
        await reader.cancel().catch(() => {})
        await new Promise((resolveWait) => setTimeout(resolveWait, 60))
        assert.ok(receivedSignal, 'agent.run 必须收到 AbortSignal')
        assert.equal(receivedSignal.aborted, true, '连接断开后 signal.aborted 必须变为 true')
        assert.equal(abortedObserved, true, 'agent.run 的 abort 监听器应被触发')
      } finally {
        await new Promise((resolveClose) => {
          apiServer.closeAllConnections?.()
          apiServer.close(() => resolveClose())
        })
      }
    })

    await check('app-config 使用 AES-256-GCM 加密存放 llm.json 并自动迁移明文旧配置', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'aigc-appcfg-enc-'))
      try {
        const keyHex = randomBytes(32).toString('hex')
        const cfg1 = createAppConfig({ dataDir: dir, credentialKey: keyHex })
        await cfg1.whenReady()
        const saved = await cfg1.saveSettings({ llm: { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-secret-abc123' } })
        assert.equal(saved.ok, true)

        const rawDisk = JSON.parse(await readFile(join(dir, 'credentials', 'llm.json'), 'utf8'))
        assert.equal(rawDisk.enc, 'aes-256-gcm', '有主密钥时磁盘应写入 AES-256-GCM 密文')
        assert.equal(rawDisk.apiKey, undefined, '加密模式下磁盘不得出现明文 apiKey')

        const cfg2 = createAppConfig({ dataDir: dir, credentialKey: keyHex })
        await cfg2.whenReady()
        assert.equal(cfg2.getLlmConfig().apiKey, 'sk-secret-abc123', '用同一主密钥应能正确解密恢复')

        // 明文迁移：写入旧版明文 llm.json，再用带主密钥的实例读取应自动升级为密文。
        const dirLegacy = await mkdtemp(join(tmpdir(), 'aigc-appcfg-legacy-'))
        try {
          await mkdir(join(dirLegacy, 'credentials'), { recursive: true })
          await writeFile(join(dirLegacy, 'credentials', 'llm.json'), JSON.stringify({ schema: 1, apiKey: 'sk-legacy-plain' }), 'utf8')
          const cfgLegacy = createAppConfig({ dataDir: dirLegacy, credentialKey: keyHex })
          await cfgLegacy.whenReady()
          assert.equal(cfgLegacy.getLlmConfig().apiKey, 'sk-legacy-plain')
          const migratedDisk = JSON.parse(await readFile(join(dirLegacy, 'credentials', 'llm.json'), 'utf8'))
          assert.equal(migratedDisk.enc, 'aes-256-gcm', '旧明文配置应在加载后自动升级为密文')
        } finally {
          await rm(dirLegacy, { recursive: true, force: true }).catch(() => {})
        }
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    })

    await check('chat-store 与 /api/chat 路由：工作区对话落盘、临时文件隔离、损坏回落与清空', async () => {
      const wsDir = await mkdtemp(join(tmpdir(), 'aigc-chat-ws-'))
      try {
        const ctx = {
          config: { outputDir: wsDir },
          get(name) {
            return name === 'workingDirectory' ? { defaultDirectory: wsDir } : undefined
          },
        }
        const metaDir = join(wsDir, '.aigc-studio')
        const inflightTemp = join(metaDir, 'chat.json.tmp-inflight')
        await mkdir(metaDir, { recursive: true })
        await writeFile(inflightTemp, '{"partial":', 'utf8')
        const routes = createChatRoutes({ ctx, log: console })
        const route = routes[0]
        const apiServer = createServer((req, res) => route.handler(req, res))
        await new Promise((resolveListen) => apiServer.listen(0, '127.0.0.1', resolveListen))
        try {
          const { port } = apiServer.address()
          const base = `http://127.0.0.1:${port}/api/chat`
          const empty = await (await fetch(base)).json()
          assert.deepEqual(empty.messages, [])
          assert.equal(
            await readFile(inflightTemp, 'utf8'),
            '{"partial":',
            '读取路径不得删除并发写入中的 chat.json.tmp-*',
          )

          const saved = await (await fetch(base, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              messages: [
                { id: 1, role: 'user', text: '画一只猫' },
                { id: 2, role: 'assistant', kind: 'job', jobId: 'j1', stage: 'running', text: '生成中' },
                { id: 3, role: 'assistant', kind: 'agent', stage: 'running', text: '这是猫' },
              ],
            }),
          })).json()
          assert.equal(saved.ok, true)
          assert.equal(saved.messages.length, 2, '未完成任务气泡不应落盘')
          assert.equal(saved.messages[1].stage, 'done', '中断中的 Agent 气泡应收敛为 done')
          await assert.rejects(() => readFile(inflightTemp, 'utf8'), /ENOENT/, '写入路径才清理遗留临时文件')

          const completed = await (await fetch(base, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              messages: [
                { id: 4, role: 'user', text: '生成一张猫' },
                {
                  id: 5,
                  role: 'assistant',
                  kind: 'job',
                  jobId: 'j2',
                  stage: 'done',
                  prompt: 'a cat',
                  images: [{ path: 'outputs/job/01.png', url: '/api/file?path=outputs%2Fjob%2F01.png', width: 1024, height: 1024 }],
                },
                { id: 6, role: 'assistant', kind: 'job', jobId: 'j3', stage: 'running', images: [{ path: 'outputs/job/02.png' }] },
              ],
            }),
          })).json()
          assert.equal(completed.messages.length, 2, '完成任务要保留，进行中的任务要跳过')
          assert.equal(completed.messages[1].kind, 'job')
          assert.equal(completed.messages[1].images[0].path, 'outputs/job/01.png', '完成结果路径应落盘以恢复缩略图')
          assert.equal(completed.messages[1].prompt, 'a cat')

          const reloaded = await (await fetch(base)).json()
          assert.equal(reloaded.messages.length, 2)
          assert.equal(reloaded.messages[1].images[0].path, 'outputs/job/01.png', '重载后完成结果仍可用于图片网格')

          const cleared = await (await fetch(base, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ messages: [] }),
          })).json()
          assert.deepEqual(cleared.messages, [])
          const afterClear = await (await fetch(base)).json()
          assert.deepEqual(afterClear.messages, [])
        } finally {
          await new Promise((resolveClose) => {
            apiServer.closeAllConnections?.()
            apiServer.close(() => resolveClose())
          })
        }
      } finally {
        await rm(wsDir, { recursive: true, force: true }).catch(() => {})
      }
    })

    await check('hasLocalKaggleCredentials：纯本地识别 Kaggle 凭据且无凭据时返回 false', async () => {
      const home = await mkdtemp(join(tmpdir(), 'aigc-kaggle-home-'))
      try {
        assert.equal(await hasLocalKaggleCredentials({}, { homeDir: home, env: {} }), false)
        await mkdir(join(home, '.kaggle'), { recursive: true })
        await writeFile(join(home, '.kaggle', 'kaggle.json'), JSON.stringify({ username: 'demo', key: 'k123' }), 'utf8')
        assert.equal(await hasLocalKaggleCredentials({}, { homeDir: home, env: {} }), true)
        assert.equal(await hasLocalKaggleCredentials({}, { homeDir: join(home, 'empty'), env: { KAGGLE_API_TOKEN: 'tok' } }), true)
      } finally {
        await rm(home, { recursive: true, force: true }).catch(() => {})
      }
    })

    await check('imagen_batch 与 ui_propose_pipeline 模型护栏校验 requestedModelId 与 allowedPresetIds', async () => {
      const registry = makeRegistry()
      registerAguiTools(registry, {})
      let batchExecCount = 0
      registry.register({
        name: 'imagen_batch',
        description: 'batch generate',
        parameters: {
          type: 'object',
          properties: { presetId: { type: 'string' }, items: { type: 'array' } },
          required: ['items'],
        },
        async execute(args) {
          batchExecCount += 1
          return { text: `batch ok: ${args.presetId}`, data: { jobIds: ['j_b1'], presetId: args.presetId } }
        },
      })

      // 1) requestedModelId 为非默认模型时，imagen_batch 顶层 presetId 匹配即应放行。
      const streamBatchOk = () => {
        let turn = 0
        return () => {
          turn += 1
          const msg = turn === 1
            ? {
                role: 'assistant',
                content: [{
                  type: 'toolCall',
                  id: 'tc_b1',
                  name: 'imagen_batch',
                  arguments: { presetId: 'flux2-klein-4b', items: [{ prompt: 'cat' }, { prompt: 'dog' }] },
                }],
                stopReason: 'toolUse',
                timestamp: Date.now(),
              }
            : { role: 'assistant', content: [{ type: 'text', text: 'batch ok' }], stopReason: 'stop', timestamp: Date.now() }
          const events = [{ type: 'start', partial: msg }, { type: 'done', reason: msg.stopReason, message: msg }]
          return { async *[Symbol.asyncIterator]() { for (const ev of events) yield ev }, result: async () => msg }
        }
      }
      const rtOk = createAgentRuntime({
        llm: {
          agentTarget: () => ({
            configured: true,
            apiKey: 'k',
            model: { id: 'm', api: 'openai-completions', provider: 'openai', reasoning: false, input: ['text'] },
            streamFn: streamBatchOk(),
          }),
        },
        tools: registry,
      })
      const okRes = await rtOk.run({
        messages: [{ role: 'user', content: '用 flux2-klein-4b 批量出图' }],
        requestedModelId: 'flux2-klein-4b',
        allowedPresetIds: ['flux2-klein-4b', 'sdxl-lightning'],
      })
      assert.equal(batchExecCount, 1, 'imagen_batch 顶层 presetId 匹配 requestedModelId 时不应被误拦')
      assert.equal(okRes.toolResults[0].ok, true)

      // 2) ui_propose_pipeline steps[].params.presetId 违反 requestedModelId 或 allowedPresetIds 时应被拦。
      const streamPipeBad = () => {
        let turn = 0
        return () => {
          turn += 1
          const msg = turn === 1
            ? {
                role: 'assistant',
                content: [{
                  type: 'toolCall',
                  id: 'tc_p1',
                  name: 'ui_propose_pipeline',
                  arguments: {
                    summaryZh: 'test',
                    steps: [{ id: 's1', kind: 'generate', label: '生成', params: { presetId: 'sdxl-lightning' } }],
                  },
                }],
                stopReason: 'toolUse',
                timestamp: Date.now(),
              }
            : { role: 'assistant', content: [{ type: 'text', text: 'blocked' }], stopReason: 'stop', timestamp: Date.now() }
          const events = [{ type: 'start', partial: msg }, { type: 'done', reason: msg.stopReason, message: msg }]
          return { async *[Symbol.asyncIterator]() { for (const ev of events) yield ev }, result: async () => msg }
        }
      }
      const rtPipe = createAgentRuntime({
        llm: {
          agentTarget: () => ({
            configured: true,
            apiKey: 'k',
            model: { id: 'm', api: 'openai-completions', provider: 'openai', reasoning: false, input: ['text'] },
            streamFn: streamPipeBad(),
          }),
        },
        tools: registry,
      })
      const pipeBlocked = await rtPipe.run({
        messages: [{ role: 'user', content: '用 flux2-klein-4b 建流水线' }],
        requestedModelId: 'flux2-klein-4b',
        allowedPresetIds: ['flux2-klein-4b'],
      })
      assert.equal(pipeBlocked.toolResults[0].ok, false, 'ui_propose_pipeline 换模必须被拦截')
      assert.match(pipeBlocked.toolResults[0].text, /必须保留该模型/)
    })

    await check('stage.workshopPerception 通过 stageOf 白名单进入 System Prompt', async () => {
      let capturedSystem = ''
      const fakeRuntime = {
        async run(input) {
          capturedSystem = input.system
          return { text: 'ok', steps: 1, stopReason: 'stop', toolResults: [], images: [], pending: null }
        },
      }
      const llm = { getSelection: () => ({ provider: 'openai', model: 'gpt-4o-mini' }) }
      const routes = createAgentRoutes({ llm, tools: makeRegistry(), runtime: fakeRuntime })
      const route = routes.find((r) => r.name === 'agentChat')
      const apiServer = createServer((req, res) => route.handler(req, res))
      await new Promise((resolveListen) => apiServer.listen(0, '127.0.0.1', resolveListen))
      try {
        const { port } = apiServer.address()
        const response = await fetch(`http://127.0.0.1:${port}/api/agent/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            stream: false,
            messages: [{ role: 'user', content: '这张图适合做什么处理' }],
            stage: {
              imagePath: 'outputs/20261208-000000-j_1/01.png',
              presetId: 'flux2-klein-4b',
              workshopPerception: {
                scene: 'pixel_art',
                recommendedTools: ['pixel-snap', 'sprite-slice'],
                unsafeBlob: 'should-drop',
              },
            },
          }),
        })
        assert.equal(response.status, 200)
        assert.match(capturedSystem, /工坊感知标签：场景 pixel_art，推荐工坊工具：pixel-snap \/ sprite-slice/)
      } finally {
        await new Promise((resolveClose) => {
          apiServer.closeAllConnections?.()
          apiServer.close(() => resolveClose())
        })
      }
    })

    await check('pipelineBudget 为已确认流水线放宽步数上限（突破 DEFAULT_MAX_STEPS=6）', async () => {
      const registry = makeRegistry()
      let turnCount = 0
      const streamFn = () => {
        turnCount += 1
        const msg = turnCount <= 7
          ? {
              role: 'assistant',
              content: [{ type: 'toolCall', id: `tc_step_${turnCount}`, name: 'imagen_history', arguments: { limit: 1 } }],
              stopReason: 'toolUse',
              timestamp: Date.now(),
            }
          : { role: 'assistant', content: [{ type: 'text', text: '全部 7 步执行完毕' }], stopReason: 'stop', timestamp: Date.now() }
        const events = [{ type: 'start', partial: msg }, { type: 'done', reason: msg.stopReason, message: msg }]
        return { async *[Symbol.asyncIterator]() { for (const ev of events) yield ev }, result: async () => msg }
      }
      const rt = createAgentRuntime({
        llm: {
          agentTarget: () => ({
            configured: true,
            apiKey: 'k',
            model: { id: 'm', api: 'openai-completions', provider: 'openai', reasoning: false, input: ['text'] },
            streamFn,
          }),
        },
        tools: registry,
      })
      const res = await rt.run({
        messages: [{ role: 'user', content: '直接执行已确认的流水线' }],
        pipelineBudget: { steps: 3 },
      })
      assert.equal(res.stopReason, 'stop', 'pipelineBudget 应允许超过 6 步并正常收口')
      assert.equal(res.steps, 8)
      assert.equal(res.text, '全部 7 步执行完毕')
    })

    await check('ui_propose_generation 支持可选 lora / references / steps / cfg 并写入提案卡', async () => {
      const registry = makeAguiRegistry()
      const res = await runWithTurnContext({ provider: 'local-gpu' }, () =>
        registry.execute('ui_propose_generation', {
          presetId: 'flux2-klein-4b',
          prompt: 'PXART4, a glowing potion bottle',
          summaryZh: '像素药水瓶（挂载 LoRA 与参考图）',
          steps: 12,
          cfg: 2.5,
          lora: { id: 'pixel-art', scale: 0.85 },
          references: ['outputs/20261208-000000-j_1/01.png'],
        }),
      )
      assert.equal(res.data.ui.type, 'proposal')
      assert.equal(res.data.ui.steps, 12)
      assert.equal(res.data.ui.cfg, 2.5)
      assert.equal(res.data.ui.lora.id, 'pixel-art')
      assert.equal(res.data.ui.lora.scale, 0.85)
      assert.deepEqual(res.data.ui.references, ['outputs/20261208-000000-j_1/01.png'])
    })

    await check('Phase 3：Layer 2 注入受字符上限保护的工作区 LoRA 配方摘要与收藏集合名录', async () => {
      const prompt = buildAgentSystemPrompt({
        loraRecipes: [
          {
            id: 'rcp_game',
            name: '像素复古配方',
            basePresetId: 'flux2-klein-4b',
            loras: [{ id: 'pixel-art', trigger: 'PXART4' }],
          },
        ],
        collections: [
          { id: 'col_rpg', name: 'RPG 道具集', paths: ['outputs/a/01.png', 'outputs/a/02.png'] },
        ],
      })
      assert.match(prompt, /已保存 LoRA 配方摘要/)
      assert.match(prompt, /rcp_game/)
      assert.match(prompt, /PXART4/)
      assert.match(prompt, /工作区收藏集合名录/)
      assert.match(prompt, /RPG 道具集（id: col_rpg，2 项）/)

      // 硬字符上限保护：传入 25 条超长配方/集合时截断，避免撑爆上下文
      const manyRecipes = Array.from({ length: 25 }, (_, i) => ({
        id: `rcp_${i}`,
        name: `超长风格配方名称_${i}_${'X'.repeat(30)}`,
        basePresetId: 'flux2-klein-4b',
        loras: [{ id: 'pixel-art', trigger: `TRIG_${i}_${'T'.repeat(30)}` }],
      }))
      const manyCols = Array.from({ length: 25 }, (_, i) => ({
        id: `col_${i}`,
        name: `超长收藏集合名称_${i}_${'C'.repeat(40)}`,
        paths: ['outputs/a/01.png'],
      }))
      const bounded = buildAgentSystemPrompt({ loraRecipes: manyRecipes, collections: manyCols })
      assert.match(bounded, /…共 25 条/)
      const sliceStart = bounded.indexOf('已保存 LoRA 配方摘要')
      const sliceEnd = bounded.indexOf('【Layer 3')
      assert.ok(sliceEnd > sliceStart && sliceEnd - sliceStart < 1700, `Layer 2 扩展块应严格受控，实际 ${sliceEnd - sliceStart} 字符`)

      // createAgentRoutes 透传 getLoraRecipes & getCollections 到 runtime.run 的 system prompt
      let capturedSystem = ''
      const routes = createAgentRoutes({
        llm: { getSelection: () => ({ provider: 'openai', modelId: 'gpt-4o' }) },
        tools: createToolRegistry(),
        runtime: {
          async run(runInput) {
            capturedSystem = runInput.system
            return { text: 'ok', steps: 1, stopReason: 'stop', toolResults: [], images: [], pending: null }
          },
        },
        getLoraRecipes: () => [{ id: 'rcp_wired', name: '透传配方', basePresetId: 'sdxl-lightning', loras: [{ id: 'l1', trigger: 'WTRIG' }] }],
        getCollections: async () => [{ id: 'col_wired', name: '透传集合', paths: ['outputs/1/01.png'] }],
      })
      const agentChat = routes.find((r) => r.name === 'agentChat')
      const bodyPayload = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: false })
      const fakeReq = Readable.from([Buffer.from(bodyPayload)])
      let jsonOut = null
      const fakeRes = {
        writeHead() {},
        end(buf) {
          jsonOut = JSON.parse(String(buf))
        },
      }
      await agentChat.handler(fakeReq, fakeRes)
      assert.equal(jsonOut?.text, 'ok')
      assert.match(capturedSystem, /rcp_wired/)
      assert.match(capturedSystem, /WTRIG/)
      assert.match(capturedSystem, /透传集合（id: col_wired，1 项）/)
    })
  } finally {
    await mock.close().catch(() => {})
  }

  const result = summary()
  process.exitCode = result.failed > 0 ? 1 : process.exitCode
}

main().catch((error) => {
  console.error(error?.stack ?? error)
  process.exitCode = 1
})
