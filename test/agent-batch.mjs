/**
 * Agent 批量创作与透明配方库的离线测试（不联网、不启动 daemon）。
 *
 * 做法：用假 cordis Context 收集 `registerTools` 注册的工具，用假队列回放
 * `submit` / `waitFor` / `get` 的返回，逐项断言：
 *   参数 schema 边界来自契约、批量上限、单条失败隔离、部分成功汇总、
 *   saveTo 逐项校验、总等待预算有界、配方检索过滤与数据合法性、空结果提示。
 *
 * 运行：node test/agent-batch.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describeJob, registerTools } from '../server/tools.js'
import { LIMITS, RATIO_IDS, UPSCALE } from '../shared/contract.js'
import { PRESETS } from '../shared/models.js'
import { CLOUD_PRESET_ID_PATTERN, allCloudPresetsFor } from '../shared/image-providers.js'
import {
  CONTROL_MODE_RECIPES,
  RECIPES,
  RECIPE_CATEGORIES,
  SUBJECT_PLACEHOLDER,
  categoryLabelOf,
  controlModeRecipeOf,
  searchRecipes,
  templateFor,
  validateControlModes,
  validateRecipes,
} from '../shared/recipes.js'
import { createCheckRunner } from './helpers/check.mjs'

const PRESET_IDS = PRESETS.map((preset) => preset.id)
// 文生图（imagen_generate / imagen_batch）的 presetId 取值域：本地预设剔除 inpaintOnly 专用重绘权重，
// 并并入商业生图 API 的云端预设（cloud:<vendor>:<model>，视频模型不在其中）。
const CLOUD_TEXT_TO_IMAGE_PRESET_IDS = allCloudPresetsFor(null, { includeAllBuiltins: true })
  .filter((preset) => preset && preset.mediaType !== 'video' && preset.inpaintOnly !== true)
  .map((preset) => preset.id)
const TEXT_TO_IMAGE_PRESET_IDS = [
  ...PRESETS.filter((preset) => preset.inpaintOnly !== true).map((preset) => preset.id),
  ...CLOUD_TEXT_TO_IMAGE_PRESET_IDS,
]
const TOOL_NAMES = [
  'imagen_batch',
  'imagen_cancel',
  'imagen_generate',
  'imagen_history',
  'imagen_job_status',
  'imagen_loras',
  'imagen_mesh3d',
  'imagen_pipeline',
  'imagen_poses',
  'imagen_recipes',
  'imagen_session',
  'imagen_upscale',
  'imagen_video',
  'imagen_workshop',
]

/**
 * 构造「头部可解析」的源图夹具：imagen_upscale 只用 PNG 头部读宽高，测试不引入图像依赖。
 */
function headerOnlyPng(width, height) {
  const buffer = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'latin1')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

/** 假任务：默认立即完成；可按 prompt 指定失败 / 挂起状态。 */
function createFakeJob(id, request, state) {
  const params = {
    prompt: request.prompt,
    negativePrompt: request.negativePrompt ?? '',
    width: request.width ?? 1024,
    height: request.height ?? 1024,
    steps: request.steps ?? 4,
    cfg: request.cfg ?? 0,
    seed: request.seed ?? 1,
    count: 1,
  }
  const base = {
    id,
    // 阶段十五 Phase B：工具可用 tool 指定请求类型（imagen_upscale 提交的是 upscale）。
    tool: request.tool ?? 'generate',
    presetId: request.presetId ?? 'sdxl-lightning',
    params,
    seconds: 1,
    output: null,
    error: null,
  }
  if (state === 'failed') {
    return { ...base, status: 'failed', error: { code: 'generate_failed', message: '远端生成失败' } }
  }
  if (state === 'cancelled') return { ...base, status: 'cancelled' }
  if (state === 'queued' || state === 'running') return { ...base, status: state }
  return {
    ...base,
    status: 'done',
    output: {
      images: [
        {
          path: `imagen-output/fake-${id}/01.png`,
          url: `http://127.0.0.1/api/file?path=fake-${id}`,
          width: params.width,
          height: params.height,
          seed: params.seed,
        },
      ],
      deliveredPaths: request.saveTo ? [request.saveTo] : [],
    },
  }
}

/**
 * 假队列。
 *
 * @param {object} [options]
 * @param {Record<string, string>} [options.submitFailures] prompt → 提交失败原因
 * @param {Record<string, string>} [options.jobStates] prompt → 任务状态（failed / cancelled / queued / running）
 */
function createFakeQueue({ submitFailures = {}, jobStates = {} } = {}) {
  const submits = []
  const waitCalls = []
  const jobs = new Map()
  let sequence = 0
  return {
    submits,
    waitCalls,
    jobs,
    submit(request) {
      submits.push({ ...request })
      if (submitFailures[request.prompt]) {
        return { ok: false, code: 'queue_full', message: submitFailures[request.prompt] }
      }
      sequence += 1
      const job = createFakeJob(`j_batch_${sequence}`, request, jobStates[request.prompt])
      jobs.set(job.id, job)
      return { ok: true, job }
    },
    async waitFor(id, seconds) {
      waitCalls.push({ id, seconds })
      // 离线测试不按真实秒数等待：最多睡 50ms 后返回当前快照。
      await new Promise((resolve) => setTimeout(resolve, Math.min(Number(seconds) || 0, 0.05) * 1000))
      return jobs.get(id) ?? null
    },
    get(id) {
      return jobs.get(id) ?? null
    },
  }
}

/** 创建注册好工具的环境。 */
function createTools(workspace, queueOptions = {}, extraDeps = {}) {
  const registered = []
  const ctx = {
    tools: { register: (tool) => registered.push(tool) },
    get: (name) => (name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined),
  }
  const queue = createFakeQueue(queueOptions)
  registerTools(ctx, {
    queue,
    session: { snapshot: () => ({ state: 'ready' }) },
    defaultPreset: 'sdxl-lightning',
    ...extraDeps,
  })
  return {
    registered,
    queue,
    tool(name) {
      const found = registered.find((item) => item.name === name)
      assert.ok(found, `缺少工具 ${name}`)
      return found
    },
  }
}

const { check, summary } = createCheckRunner()

async function main() {
  const workspace = await mkdtemp(join(tmpdir(), 'imagen-agent-batch-'))
  // 夹具用旧目录名 imagen-output/：预建目录固定为 legacy 探测结果（兼容路径）。
  await mkdir(join(workspace, 'imagen-output'), { recursive: true })

  await check('工具注册：13 个工具均带参数 schema 与文本输出', () => {
    const { registered } = createTools(workspace)
    assert.deepEqual(
      registered.map((tool) => tool.name).sort(),
      TOOL_NAMES,
      '注册的工具名单应与任务约定一致',
    )
    for (const tool of registered) {
      assert.equal(tool.parameters?.type, 'object', `${tool.name} 参数根必须是 object`)
      assert.equal(tool.parameters.additionalProperties, false, `${tool.name} 必须禁止未知参数`)
      assert.equal(typeof tool.output?.render, 'function', `${tool.name} 缺少 output.render`)
    }
  })

  await check('imagen_batch 参数 schema 边界来自契约', () => {
    const { tool } = createTools(workspace)
    const batch = tool('imagen_batch').parameters
    const properties = batch.properties

    assert.deepEqual(batch.required, ['items'])
    assert.equal(properties.items.type, 'array')
    assert.equal(properties.items.minItems, 1)
    assert.equal(properties.items.maxItems, LIMITS.batch.maxItems, '批量上限必须引用 LIMITS.batch.maxItems')

    // 公共参数的数字边界与说明必须来自契约，不能各写一份。
    for (const [key, limit] of [
      ['width', LIMITS.width],
      ['height', LIMITS.height],
      ['steps', LIMITS.steps],
      ['cfg', LIMITS.cfg],
    ]) {
      assert.equal(properties[key].type, key === 'cfg' ? 'number' : 'integer', `${key} 类型不正确`)
      assert.ok(
        properties[key].description.includes(`${limit.min}-${limit.max}`),
        `${key} 说明应包含契约边界 ${limit.min}-${limit.max}`,
      )
    }
    assert.ok(
      properties.waitSeconds.description.includes('总等待预算'),
      'waitSeconds 是整批的总等待预算，说明必须写清语义',
    )
    assert.ok(properties.waitSeconds.description.includes(`${LIMITS.waitSeconds.min}-${LIMITS.waitSeconds.max}`))
    assert.ok(properties.waitSeconds.description.includes(`默认 ${LIMITS.waitSeconds.default}`))
    // presetId 取值域：内置预设与内置云端模型走 enum；自定义端点模型（cloud:custom:<model>）
    // 的 id 由用户填写、无法静态枚举，走 pattern 放行——只给静态 enum 会拒传自定义模型。
    assert.equal(properties.presetId.enum, undefined, 'presetId 不能只有静态 enum')
    assert.deepEqual(properties.presetId.anyOf[0].enum, TEXT_TO_IMAGE_PRESET_IDS, '内置预设枚举必须剔除 inpaintOnly 专用重绘权重')
    assert.equal(properties.presetId.anyOf[1].pattern, CLOUD_PRESET_ID_PATTERN, '自定义云端模型走 pattern 放行')
    assert.deepEqual(properties.provider.enum, ['cloud-api'], '批量任务同样只能显式指定商业 API 来源')

    const item = properties.items.items
    assert.equal(item.type, 'object')
    assert.equal(item.additionalProperties, false)
    assert.deepEqual(item.required, ['prompt'])
    assert.deepEqual(Object.keys(item.properties).sort(), ['negativePrompt', 'prompt', 'saveTo', 'seed'])
    assert.ok(item.properties.prompt.description.includes(`${LIMITS.prompt.maxChars}`), 'prompt 上限应引用契约')
  })

  await check('imagen_generate presetId schema 与描述模型库同口径剔除 inpaintOnly 并放行自定义云端模型', () => {
    const { tool } = createTools(workspace)
    const properties = tool('imagen_generate').parameters.properties
    const builtinIds = properties.presetId.anyOf[0].enum

    // 文生图 schema 源头剔除专用重绘权重：此前依赖宿主入队时运行时拒绝。
    assert.equal(properties.presetId.type, 'string')
    assert.equal(properties.presetId.enum, undefined, '自定义端点模型无法静态枚举，不能只用 enum')
    assert.deepEqual(builtinIds, TEXT_TO_IMAGE_PRESET_IDS)
    assert.ok(!builtinIds.includes('sdxl-inpaint'), '文生图枚举不得出现 sdxl-inpaint')
    assert.ok(builtinIds.includes('sdxl-lightning'), '可文生图预设照常可选')
    assert.ok(
      builtinIds.includes('cloud:siliconflow:black-forest-labs/FLUX.1-dev'),
      '商业 API 的云端预设应可提交（用户明确要求换 SiliconFlow 的 FLUX.1 dev）',
    )
    assert.ok(
      !builtinIds.some((id) => id.includes('MiniMax')),
      '视频模型不属于文生图工具的取值域',
    )
    // 自定义端点模型（cloud:custom:<model>）：只能靠 pattern 放行。
    assert.equal(properties.presetId.anyOf[1].pattern, CLOUD_PRESET_ID_PATTERN)
    assert.ok(properties.presetId.description.includes('cloud:custom:<model>'), '说明应给出自定义端点写法')
    // 云端模型的执行来源由宿主按预设自动补齐，schema 仍只放行 cloud-api。
    assert.deepEqual(properties.provider.enum, ['cloud-api'], 'provider 只允许显式指定商业 API')
    assert.ok(properties.provider.description.includes('cloud:<vendor>:<model>'), 'provider 说明应指向云端预设写法')
    const inpaintOnlyCount = PRESETS.filter((preset) => preset.inpaintOnly === true).length
    assert.equal(
      TEXT_TO_IMAGE_PRESET_IDS.length,
      PRESET_IDS.length - inpaintOnlyCount + CLOUD_TEXT_TO_IMAGE_PRESET_IDS.length,
      '文生图取值域 = 本地可文生图预设 + 全部内置云端文生图预设',
    )
    // 描述里的模型库与枚举保持同一份口径：不把枚举外的模型介绍给 Agent。
    const description = tool('imagen_generate').description
    assert.ok(description.includes('sdxl-lightning'), '模型库应包含默认模型')
    assert.ok(!description.includes('sdxl-inpaint'), '模型库不得描述 inpaintOnly 预设')
    // 会话预载可指向任意模型（舞台图片工具要用的专用权重允许先加载）；配方检索是只读过滤。
    assert.deepEqual(tool('imagen_session').parameters.properties.presetId.enum, PRESET_IDS, '会话预载保留全部预设')
    assert.deepEqual(tool('imagen_recipes').parameters.properties.presetId.enum, PRESET_IDS, '配方检索保留全部预设')
  })

  await check('imagen_recipes 参数 schema 引用配方分类与契约预设', () => {
    const { tool } = createTools(workspace)
    const parameters = tool('imagen_recipes').parameters
    assert.deepEqual(parameters.properties.presetId.enum, PRESET_IDS)
    assert.deepEqual(parameters.properties.category.enum, RECIPE_CATEGORIES.map((item) => item.id))
    assert.equal(parameters.properties.tags.type, 'array')
    assert.equal(parameters.properties.limit.type, 'integer')
    assert.ok(
      parameters.properties.limit.description.includes(`${RECIPES.length}`),
      'limit 上界应为配方总数（由数据决定，不写死数字）',
    )
    assert.deepEqual(parameters.required, undefined, 'imagen_recipes 是可选过滤的只读检索，不需要必填参数')
  })

  await check('imagen_upscale：参数 schema、源图宽高读取与 tool=upscale 提交', async () => {
    const { tool, queue } = createTools(workspace)
    const parameters = tool('imagen_upscale').parameters
    assert.deepEqual(parameters.required, ['path'])
    assert.deepEqual(Object.keys(parameters.properties).sort(), ['path', 'saveTo', 'waitSeconds'])
    assert.ok(
      parameters.properties.path.description.includes(`${UPSCALE.maxInputEdge}`),
      'path 说明应给出源图长边上限',
    )

    // 非法路径 / 不存在的作品：直接返回提交失败，不占用队列。
    for (const bad of ['../index.js', '/abs/path.png', 'docs/assets/hero.png', 'imagen-output/no-such/01.png']) {
      const value = await tool('imagen_upscale').execute({ path: bad })
      assert.match(value.text, /^提交失败：/, `${bad} → ${value.text}`)
    }
    assert.equal(queue.submits.length, 0, '非法源图不得提交队列')

    // 合法源图：宽高由 Host 从 PNG 头部读取，固定 1 张、提示词为空、tool=upscale。
    const dir = join(workspace, 'imagen-output', '20260101-000000-upscale-agent')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, '01.png'), headerOnlyPng(1024, 768))
    const value = await tool('imagen_upscale').execute({
      path: 'imagen-output/20260101-000000-upscale-agent/01.png',
      waitSeconds: 1,
    })
    assert.match(value.text, /高清放大（×2）/, value.text)
    assert.match(value.text, /源图 1024×768/, '工具应回显从 PNG 头部读出的源图尺寸')
    assert.equal(queue.submits.length, 1)
    const request = queue.submits[0]
    assert.equal(request.tool, 'upscale')
    assert.equal(request.prompt, '')
    assert.equal(request.width, 1024)
    assert.equal(request.height, 768)
    assert.deepEqual(request.reference, { path: 'imagen-output/20260101-000000-upscale-agent/01.png' })
    assert.equal(request.autoStart, true)

    // 超限源图：Host 读头部后按 UPSCALE.maxInputEdge 拒绝，不提交队列。
    const largeDir = join(workspace, 'imagen-output', '20260101-000000-upscale-large')
    await mkdir(largeDir, { recursive: true })
    await writeFile(join(largeDir, '01.png'), headerOnlyPng(UPSCALE.maxInputEdge + 64, 1024))
    const tooLarge = await tool('imagen_upscale').execute({
      path: 'imagen-output/20260101-000000-upscale-large/01.png',
    })
    assert.match(tooLarge.text, /^提交失败：/)
    assert.match(tooLarge.text, new RegExp(String(UPSCALE.maxInputEdge)))
    assert.equal(queue.submits.length, 1, '超限源图不得提交队列')
  })

  await check('imagen_batch 超过单次上限：整批拒绝且不提交任何任务', async () => {
    const { tool, queue } = createTools(workspace)
    const items = Array.from({ length: LIMITS.batch.maxItems + 1 }, (_, index) => ({ prompt: `上限测试 ${index}` }))
    const value = await tool('imagen_batch').execute({ items })
    assert.match(value.text, new RegExp(`超过单次上限 ${LIMITS.batch.maxItems} 条`))
    assert.match(value.text, /本次未提交任何任务/)
    assert.equal(queue.submits.length, 0, '超限时不得提交任何一条任务')
    assert.equal(queue.waitCalls.length, 0)
  })

  await check('imagen_batch 空 items / 非法 items：直接拒绝，不触碰队列', async () => {
    const { tool, queue } = createTools(workspace)
    for (const args of [{}, { items: [] }, { items: 'not-an-array' }]) {
      const value = await tool('imagen_batch').execute(args)
      assert.match(value.text, /^提交失败：items 必须是非空数组/)
    }
    assert.equal(queue.submits.length, 0)
  })

  await check('imagen_batch 单条失败隔离与部分成功汇总', async () => {
    const { tool, queue } = createTools(workspace, {
      submitFailures: { 提交失败项: '队列已满，请等待当前任务完成' },
      jobStates: { 生成失败项: 'failed' },
    })
    const value = await tool('imagen_batch').execute({
      presetId: 'z-image-turbo',
      width: 768,
      height: 1024,
      steps: 9,
      cfg: 0,
      waitSeconds: 30,
      items: [
        { prompt: '成功的荷花', seed: 7 },
        { prompt: '提交失败项' },
        { prompt: '生成失败项' },
        { prompt: '越界交付', saveTo: '../escape.png' },
        { prompt: '交付成功', saveTo: 'docs/cover' },
      ],
    })
    const text = value.text

    // 汇总头：5 条里 2 成功、3 失败；失败的 3 条分别是提交失败、生成失败、saveTo 校验失败。
    assert.match(text, /共 5 条，成功 2，失败 3，未完成 0/)
    assert.match(text, /\[1\] 成功 · 任务 j_batch_1 · 预设 Z-Image Turbo（z-image-turbo）/)
    assert.match(text, /产物：imagen-output\/fake-j_batch_1\/01\.png（768×1024，seed 7）/)
    assert.match(text, /URL：http:\/\/127\.0\.0\.1\/api\/file\?path=fake-j_batch_1/)
    assert.match(text, /\[2\] 失败（未入队）[\s\S]*原因：queue_full：队列已满/)
    assert.match(text, /\[3\] 失败 · 任务 j_batch_2[\s\S]*原因：generate_failed：远端生成失败/)
    assert.match(text, /\[4\] 失败（未入队）[\s\S]*原因：saveTo 不可用：saveTo 不允许包含 \.\./)
    // 交付目标按归一后的相对路径回显（补 .png）。
    assert.match(text, /\[5\] 成功[\s\S]*已交付至：docs\/cover\.png/)
    assert.match(text, /失败项已逐条隔离/)
    assert.match(text, /!\[描述\]\(URL\)/)

    // 公共参数合并到每条任务；条目 seed 只作用于自己那条。
    assert.equal(queue.submits.length, 4, '校验失败的条目不应占用队列')
    for (const request of queue.submits) {
      assert.equal(request.presetId, 'z-image-turbo')
      assert.equal(request.width, 768)
      assert.equal(request.height, 1024)
      assert.equal(request.steps, 9)
      assert.equal(request.cfg, 0)
    }
    assert.equal(queue.submits[0].seed, 7)
    assert.equal('seed' in queue.submits[1], false, '未指定 seed 的条目不应凭空写入 seed')
    assert.equal(queue.submits[3].saveTo, 'docs/cover.png', 'saveTo 应归一后交给队列')
  })

  await check('imagen_batch 条目参数白名单：未知字段不带进队列', async () => {
    const { tool, queue } = createTools(workspace)
    await tool('imagen_batch').execute({
      items: [{ prompt: '白名单测试', count: 4, reference: { path: 'x.png' }, bogus: true }],
    })
    assert.equal(queue.submits.length, 1)
    const request = queue.submits[0]
    assert.equal(request.count, undefined, '批量条目不允许覆盖 count（每项固定出 1 张）')
    assert.equal(request.reference, undefined, '批量条目不支持参考图字段')
    assert.equal(request.bogus, undefined)
  })

  await check('imagen_batch 总等待预算有界：未完成任务给 jobId 与轮询提示', async () => {
    const { tool, queue } = createTools(workspace, {
      jobStates: { 挂起一: 'queued', 挂起二: 'queued', 挂起三: 'running' },
    })
    const startedAt = Date.now()
    const value = await tool('imagen_batch').execute({
      waitSeconds: 2,
      items: [{ prompt: '挂起一' }, { prompt: '挂起二' }, { prompt: '挂起三' }],
    })
    const elapsedMs = Date.now() - startedAt
    const text = value.text

    assert.match(text, /共 3 条，成功 0，失败 0，未完成 3/)
    assert.match(text, /\[1\] 未完成 · 任务 j_batch_1（queued）/)
    assert.match(text, /\[3\] 未完成 · 任务 j_batch_3（running）/)
    assert.match(text, /总等待预算（2 秒）/)
    assert.match(text, /imagen_job_status 按 jobId 查询进度与产物/)
    assert.match(text, /imagen_cancel 按 jobId 取消/)

    // 每次 waitFor 只领「剩余预算」这一段：单次不会超过总预算，且随预算消耗单调不增。
    for (const call of queue.waitCalls) {
      assert.ok(call.seconds <= 2 + 0.01, `单次等待 ${call.seconds} 秒不应超过总预算 2 秒`)
    }
    assert.ok(
      queue.waitCalls.at(-1).seconds <= queue.waitCalls[0].seconds + 0.01,
      '后续等待领取的预算不应比第一次更多',
    )
    assert.ok(elapsedMs < 2000, `总等待预算 2 秒时不应把调用拖到 ${elapsedMs}ms`)
  })

  await check('imagen_batch waitSeconds 越界按契约钳制（默认值 / 上界）', async () => {
    const { tool, queue } = createTools(workspace, { jobStates: { 挂起: 'queued' } })

    await tool('imagen_batch').execute({ items: [{ prompt: '挂起' }] })
    const defaultSeconds = queue.waitCalls.at(-1).seconds
    assert.ok(
      defaultSeconds <= LIMITS.waitSeconds.default + 0.01 && defaultSeconds > LIMITS.waitSeconds.default - 5,
      `省略 waitSeconds 时应按契约默认值 ${LIMITS.waitSeconds.default} 秒`,
    )

    await tool('imagen_batch').execute({ waitSeconds: 9999, items: [{ prompt: '挂起' }] })
    const clampedSeconds = queue.waitCalls.at(-1).seconds
    assert.ok(
      clampedSeconds <= LIMITS.waitSeconds.max + 0.01 && clampedSeconds > LIMITS.waitSeconds.max - 5,
      `超出上界时应钳制到 ${LIMITS.waitSeconds.max} 秒，实际 ${clampedSeconds}`,
    )
  })

  await check('imagen_batch waitSeconds=0：只提交不等待', async () => {
    const { tool, queue } = createTools(workspace, { jobStates: { 不等待: 'queued' } })
    const value = await tool('imagen_batch').execute({
      waitSeconds: 0,
      items: [{ prompt: '不等待' }],
    })
    assert.equal(queue.submits.length, 1)
    assert.equal(queue.waitCalls.length, 0, 'waitSeconds=0 时不应发起等待')
    assert.match(value.text, /未完成 1/)
    assert.match(value.text, /仍在后台继续/)
  })

  await check('imagen_batch saveTo 重复检测：后一条跳过且不覆盖前一条', async () => {
    const { tool, queue } = createTools(workspace)
    const value = await tool('imagen_batch').execute({
      items: [
        { prompt: '第一张', saveTo: 'docs/x' },
        { prompt: '第二张', saveTo: './docs//x.png' },
      ],
    })
    assert.equal(queue.submits.length, 1, '重复 saveTo 的第二条不应提交')
    assert.match(value.text, /\[2\] 失败（未入队）[\s\S]*saveTo 与第 1 条重复/)
    assert.match(value.text, /共 2 条，成功 1，失败 1/)
  })

  await check('imagen_batch 全部预校验失败：成功 0 且不进入等待', async () => {
    const { tool, queue } = createTools(workspace)
    const value = await tool('imagen_batch').execute({
      items: [{ prompt: '越界一', saveTo: '../a.png' }, { prompt: '越界二', saveTo: 'C:/b.png' }],
    })
    assert.equal(queue.submits.length, 0)
    assert.equal(queue.waitCalls.length, 0)
    assert.match(value.text, /共 2 条，成功 0，失败 2，未完成 0/)
    assert.match(value.text, /已逐条隔离/)
  })

  await check('imagen_recipes 关键词检索：返回可读模板与适配模型', async () => {
    const { tool, queue } = createTools(workspace)
    const value = await tool('imagen_recipes').execute({ keyword: '日系' })
    const text = value.text
    assert.match(text, /找到 1 条配方/)
    assert.match(text, /【日系二次元插画】（anime-illustration）/)
    assert.match(text, /分类：插画/)
    assert.match(text, /建议比例：3:4/)
    assert.match(text, /Danbooru 标签 · Anima Turbo v1\.1（anima-turbo-v1\.1）/)
    assert.match(text, /模板：masterpiece, best quality, \{subject\}/)
    assert.match(text, new RegExp(`把 \\{subject\\} 换成具体英文主体描述`))
    assert.match(text, /不会自动追加任何风格后缀/)
    assert.equal(queue.submits.length, 0, '配方检索是只读工具，不得提交任务')
  })

  await check('imagen_recipes 过滤：分类 / presetId / 标签 / limit', async () => {
    const { tool } = createTools(workspace)

    const byCategory = (await tool('imagen_recipes').execute({ category: 'photography' })).text
    assert.match(byCategory, /【写实人像摄影】（photo-portrait）/)
    assert.doesNotMatch(byCategory, /日系二次元插画/)

    const byPreset = (await tool('imagen_recipes').execute({ presetId: 'anima-turbo-v1.1', limit: 10 })).text
    for (const title of ['日系二次元插画', '水墨水彩插画', '绘本童趣插画']) {
      assert.ok(byPreset.includes(title), `presetId 过滤应命中 ${title}`)
    }
    assert.ok(byPreset.indexOf('Danbooru 标签') < byPreset.indexOf('简短短语'), '按 presetId 过滤时该模型的写法应排在最前')
    assert.match(byPreset, /Anima Turbo v1\.1（anima-turbo-v1\.1）/)

    const byTags = (await tool('imagen_recipes').execute({ tags: ['雨夜', '霓虹'] })).text
    assert.match(byTags, /【赛博霓虹夜景】（cyber-neon）/)

    const limited = (await tool('imagen_recipes').execute({ limit: 2 })).text
    assert.equal((limited.match(/【/g) ?? []).length, 2, 'limit 应限制返回条数')
    assert.match(limited, /已按 limit=2 截断/)

    const keywordAnd = (await tool('imagen_recipes').execute({ keyword: '日系 插画' })).text
    assert.match(keywordAnd, /日系二次元插画/)
    assert.doesNotMatch(keywordAnd, /水墨水彩插画/, '多个关键词应同时命中')
  })

  await check('imagen_recipes 空结果提示可执行', async () => {
    const { tool } = createTools(workspace)
    const text = (await tool('imagen_recipes').execute({ keyword: '不存在的风格xyz' })).text
    assert.match(text, /没有匹配的配方/)
    assert.match(text, /省略过滤条件/)
    assert.ok(text.includes(`全部 ${RECIPES.length} 条配方`), '空结果应提示配方总数')
    assert.ok(text.includes('分类可选'), '空结果应列出可用分类')
    assert.doesNotMatch(text, /【/)
  })

  await check('配方数据与契约一致：预设 id / 比例 / 模板写法 / 占位符', () => {
    assert.deepEqual(validateRecipes(), [], '配方数据自检不应有问题')
    const presetIds = new Set(PRESET_IDS)
    const ratioIds = new Set(RATIO_IDS)
    const categoryIds = new Set(RECIPE_CATEGORIES.map((item) => item.id))
    const seen = new Set()
    for (const recipe of RECIPES) {
      assert.ok(!seen.has(recipe.id), `配方 id 重复：${recipe.id}`)
      seen.add(recipe.id)
      assert.ok(categoryIds.has(recipe.category), `分类未登记：${recipe.category}`)
      assert.equal(categoryLabelOf(recipe.category), RECIPE_CATEGORIES.find((item) => item.id === recipe.category).label)
      assert.ok(ratioIds.has(recipe.ratioId), `比例不在契约内：${recipe.ratioId}`)
      assert.ok(recipe.recommendedPresets.length > 0)
      for (const presetId of recipe.recommendedPresets) {
        assert.ok(presetIds.has(presetId), `推荐预设不存在于契约：${presetId}`)
        const preset = PRESETS.find((item) => item.id === presetId)
        const resolved = templateFor(recipe, presetId)
        assert.ok(resolved, `${recipe.id} 缺少 ${presetId} 的模板`)
        assert.ok(
          resolved.template.includes(SUBJECT_PLACEHOLDER),
          `${recipe.id} 的 ${preset.promptStyle} 模板缺少占位符`,
        )
        assert.ok(resolved.template.length <= LIMITS.prompt.maxChars)
      }
    }
    // searchRecipes 是纯函数：空查询返回全部（按 limit 截断），并带上总数。
    const all = searchRecipes({ limit: RECIPES.length })
    assert.equal(all.total, RECIPES.length)
    assert.equal(all.items.length, RECIPES.length)
    assert.equal(all.hint, '')
  })

  await check('控制模式配方与契约 / 模型能力一致：depth 保持白近黑远且不自动反相', () => {
    assert.deepEqual(validateControlModes(), [], '控制模式配方自检不应有问题')
    assert.deepEqual(
      CONTROL_MODE_RECIPES.map((recipe) => recipe.mode).sort(),
      [...LIMITS.control.modes].sort(),
      '每个契约模式都必须有且只有一条控制配方',
    )
    assert.equal(LIMITS.control.modesIndex.depth, 1)
    assert.equal(LIMITS.control.localTypes.depth, 'depth')
    const depth = controlModeRecipeOf('depth')
    assert.equal(depth.polarity, 'white-near-black-far')
    assert.equal(depth.autoInvert, false)
    assert.equal(controlModeRecipeOf('canny').autoInvert, false)
    assert.equal(controlModeRecipeOf('lineart').autoInvert, true)
    for (const recipe of CONTROL_MODE_RECIPES) {
      for (const presetId of recipe.recommendedPresets) {
        const preset = PRESETS.find((item) => item.id === presetId)
        assert.ok(preset?.supportsControlNet === true, `${presetId} 未声明 ControlNet`)
        assert.ok(preset.controlNetModes.includes(recipe.mode), `${presetId} 未声明 ${recipe.mode}`)
      }
    }
  })

  await check('工具描述引导先检索配方再显式组装 prompt', () => {
    const { tool } = createTools(workspace)
    const generate = tool('imagen_generate').description
    const batch = tool('imagen_batch').description
    const recipes = tool('imagen_recipes').description
    for (const [name, description] of [
      ['imagen_generate', generate],
      ['imagen_batch', batch],
    ]) {
      assert.ok(description.includes('imagen_recipes'), `${name} 描述应引导先检索配方`)
      assert.match(description, /显式改写进/, `${name} 描述应说明模板要显式改写`)
      assert.match(description, /不会自动追加任何风格后缀/, `${name} 描述应声明不做暗箱拼接`)
    }
    assert.match(batch, /单次 1-8 条|单次 1-\d+ 条/, '批量描述应给出条数上限')
    assert.match(batch, /总等待预算/)
    assert.match(recipes, /只读/, '配方工具应声明只读')
    assert.ok(recipes.includes(SUBJECT_PLACEHOLDER), '配方描述应提到占位符')
  })

  await check('Agent 工具支持 variantId 与 lora 透传（含批量透传）', async () => {
    const { tool, queue } = createTools(workspace)
    const genProps = tool('imagen_generate').parameters.properties
    const batchProps = tool('imagen_batch').parameters.properties
    assert.ok(genProps.variantId, 'imagen_generate 应声明 variantId')
    assert.ok(genProps.lora, 'imagen_generate 应声明 lora')
    assert.ok(batchProps.variantId, 'imagen_batch 应声明 variantId')
    assert.ok(batchProps.lora, 'imagen_batch 应声明 lora')

    await tool('imagen_batch').execute({
      presetId: 'flux2-klein-4b',
      variantId: 'quality',
      lora: { id: 'old-gods', scale: 0.8 },
      items: [{ prompt: 'ancient forest shrine' }],
      waitSeconds: 0,
    })
    assert.equal(queue.submits.length, 1)
    assert.equal(queue.submits[0].variantId, 'quality')
    assert.deepEqual(queue.submits[0].lora, { id: 'old-gods', scale: 0.8 })
  })

  await check('失败任务回传 Agent 时明确结束，不提示仍在进行中', () => {
    const job = createFakeJob('j_disabled', { presetId: 'cloud:siliconflow:black-forest-labs/FLUX.1-dev', prompt: 'test' }, 'failed')
    job.error = { code: 'image_api_unsupported', message: 'Model disabled.' }
    const text = describeJob(job)
    assert.match(text, /image_api_unsupported Model disabled\./)
    assert.match(text, /任务已失败/)
    assert.doesNotMatch(text, /任务仍在进行中/)

    const running = describeJob(createFakeJob('j_running', { prompt: 'test' }, 'running'))
    assert.match(running, /任务仍在进行中/, '运行中的任务仍应提示等待')
  })

  await check('云端预设 + provider：直连工具把 cloud-api 固定进任务请求体，漏传时自动补齐', async () => {
    const { tool, queue } = createTools(workspace)
    const presetId = 'cloud:siliconflow:black-forest-labs/FLUX.1-dev'
    await tool('imagen_generate').execute({
      prompt: 'a muscular Chinese man in an industrial gym',
      presetId,
      provider: 'cloud-api',
      waitSeconds: 0,
    })
    assert.equal(queue.submits.length, 1)
    assert.equal(queue.submits[0].presetId, presetId, '云端 presetId 必须原样透传')
    assert.equal(queue.submits[0].provider, 'cloud-api', '云端模型必须在入队时固定 cloud-api 来源')

    // 模型漏传 provider：按云端预设自动兜底，避免被宿主按当前来源拒绝、多烧一轮。
    await tool('imagen_generate').execute({
      prompt: 'missing provider',
      presetId,
      waitSeconds: 0,
    })
    assert.equal(queue.submits.length, 2)
    assert.equal(queue.submits[1].provider, 'cloud-api', '漏传 provider 时云端预设应自动补 cloud-api')

    // 本地模型不会被被动补来源：仍然按当前设置执行。
    await tool('imagen_generate').execute({ prompt: 'local model', presetId: 'sdxl-lightning', waitSeconds: 0 })
    assert.equal(queue.submits.length, 3)
    assert.equal(queue.submits[2].provider, undefined, '本地模型不得被补成商业 API')

    await tool('imagen_batch').execute({
      presetId,
      provider: 'cloud-api',
      items: [{ prompt: 'first take' }, { prompt: 'second take' }],
      waitSeconds: 0,
    })
    assert.equal(queue.submits.length, 5)
    for (const request of queue.submits.slice(3)) {
      assert.equal(request.provider, 'cloud-api', '批量任务的公共 provider 应逐条透传')
      assert.equal(request.presetId, presetId)
    }

    // 批量漏传 provider：同样按公共预设自动补。
    await tool('imagen_batch').execute({
      presetId,
      items: [{ prompt: 'batch missing provider' }],
      waitSeconds: 0,
    })
    assert.equal(queue.submits.length, 6)
    assert.equal(queue.submits[5].provider, 'cloud-api', '批量漏传 provider 时也应自动补 cloud-api')
  })

  await check('imagen_workshop GPU 算子从 job.output.images 读取结构化产物', async () => {
    const { tool, queue } = createTools(workspace)
    await mkdir(join(workspace, 'imagen-output', '20261208-000000-j_src'), { recursive: true })
    await writeFile(join(workspace, 'imagen-output', '20261208-000000-j_src', '01.png'), headerOnlyPng(128, 128))
    const res = await tool('imagen_workshop').execute({
      op: 'remove-bg',
      path: 'imagen-output/20261208-000000-j_src/01.png',
      waitSeconds: 1,
    })
    assert.equal(queue.submits.length, 1)
    assert.equal(res.data?.op, 'remove-bg')
    assert.equal(res.data?.images?.length, 1, '应从 job.output.images 读出产物列表')
    assert.match(res.data.images[0].path, /fake-j_batch_1\/01\.png/)
  })

  await check('Phase 2：imagen_generate / imagen_batch 支持 controlnet(poseId)、reference+strength 互斥、loraRecipeId 展开与 imagen_job_status', async () => {
    const fakePosePng = headerOnlyPng(512, 512)
    const { tool, queue } = createTools(workspace, {}, {
      poses: {
        getCatalog: async () => ({ groups: [], categories: [] }),
        getAsset: async ({ id, kind }) => {
          assert.equal(id, 'pose_sword_front')
          assert.equal(kind, 'depth')
          return { buffer: fakePosePng, contentType: 'image/png', cached: false }
        },
      },
      loraRecipes: {
        list: () => [{
          id: 'rcp_pixel',
          name: '像素风配方',
          basePresetId: 'flux2-klein-4b',
          family: 'flux2',
          loras: [{ mode: 'single', id: 'pixel-art', source: 'hf', scale: 0.85, trigger: 'PXART4' }],
          params: { steps: 8, cfg: 1.5 },
          promptPrefix: 'isometric game sprite',
          negativePrefix: 'blurry',
        }],
      },
    })

    // 1) reference + strength 单图垫图 & 与 references 互斥校验
    const badMixed = await tool('imagen_generate').execute({
      prompt: 'test',
      reference: { path: 'imagen-output/a/01.png', strength: 0.6 },
      references: ['imagen-output/b/01.png'],
    })
    assert.match(badMixed.text, /^提交失败：.*互斥/)
    assert.equal(queue.submits.length, 0)

    await tool('imagen_generate').execute({
      prompt: 'sdxl img2img',
      presetId: 'sdxl-lightning',
      reference: { path: 'imagen-output/a/01.png', strength: 0.7 },
      waitSeconds: 0,
    })
    assert.equal(queue.submits.length, 1)
    assert.deepEqual(queue.submits[0].reference, { path: 'imagen-output/a/01.png', strength: 0.7 })

    // 2) controlnet(poseId) 自动取深度图并对齐 validator 口径
    await tool('imagen_generate').execute({
      prompt: 'knight holding sword',
      presetId: 'biglust-v16',
      controlnet: { poseId: 'pose_sword_front', mode: 'depth', strength: 0.8, end: 0.9 },
      waitSeconds: 0,
    })
    assert.equal(queue.submits.length, 2)
    assert.equal(queue.submits[1].control.mode, 'depth')
    assert.equal(queue.submits[1].control.poseId, 'pose_sword_front')
    assert.equal(queue.submits[1].control.strength, 0.8)
    assert.equal(queue.submits[1].control.end, 0.9)
    assert.equal(queue.submits[1].control.image, fakePosePng.toString('base64'))

    // 3) loraRecipeId 在提交层展开配方（底座/步数/CFG/前缀/LoRA）
    await tool('imagen_batch').execute({
      loraRecipeId: 'rcp_pixel',
      items: [{ prompt: 'health potion' }],
      waitSeconds: 0,
    })
    assert.equal(queue.submits.length, 3)
    assert.equal(queue.submits[2].presetId, 'flux2-klein-4b')
    assert.equal(queue.submits[2].steps, 8)
    assert.equal(queue.submits[2].cfg, 1.5)
    assert.match(queue.submits[2].prompt, /^isometric game sprite, health potion/)
    assert.equal(queue.submits[2].lora.id, 'pixel-art')
    assert.equal(queue.submits[2].lora.scale, 0.85)

    // 3b) lora / loraRecipeId 与 loras 互斥
    const badLoraMix1 = await tool('imagen_generate').execute({
      prompt: 'test',
      lora: { id: 'pixel-art' },
      loras: [{ id: 'old-gods' }],
    })
    assert.match(badLoraMix1.text, /^提交失败：.*互斥/)
    const badLoraMix2 = await tool('imagen_batch').execute({
      loraRecipeId: 'rcp_pixel',
      loras: [{ id: 'old-gods' }],
      items: [{ prompt: 'test' }],
    })
    assert.match(badLoraMix2.text, /^提交失败：.*互斥/)

    // 4) imagen_job_status 查询任务实时状态、进度与产物
    const runningJob = createFakeJob('j_live_1', { prompt: 'running job' }, 'running')
    runningJob.progress = { step: 3, steps: 8 }
    runningJob.stageCode = 'sampling'
    queue.jobs.set('j_live_1', runningJob)
    const statusRes = await tool('imagen_job_status').execute({ jobId: 'j_live_1' })
    assert.match(statusRes.text, /任务 j_live_1：running/)
    assert.match(statusRes.text, /采样进度：3\/8 步/)
    assert.equal(statusRes.data?.status, 'running')
    assert.equal(statusRes.data?.progress?.step, 3)

    const missingRes = await tool('imagen_job_status').execute({ jobId: 'j_missing' })
    assert.match(missingRes.text, /未找到任务 j_missing/)
  })

  await check('Phase 3：imagen_video 生成/校验与 imagen_mesh3d(action="paint") 白模贴图烘焙', async () => {
    const glbDir = join(workspace, 'outputs', '20261215-000000-j_mesh')
    await mkdir(glbDir, { recursive: true })
    const glbPath = join(glbDir, 'white.glb')
    const glbBuf = Buffer.alloc(24)
    glbBuf.writeUInt32LE(0x46546c67, 0)
    glbBuf.writeUInt32LE(2, 4)
    glbBuf.writeUInt32LE(24, 8)
    await writeFile(glbPath, glbBuf)
    await writeFile(join(glbDir, 'bad.png'), Buffer.from('not-a-glb'))

    const { tool, queue } = createTools(workspace)

    // 1) imagen_mesh3d(action="paint")
    const badPaint = await tool('imagen_mesh3d').execute({
      action: 'paint',
      path: 'outputs/20261215-000000-j_1/01.png',
      meshPath: 'outputs/20261215-000000-j_mesh/bad.png',
    })
    assert.match(badPaint.text, /^提交失败：/)

    const paintRes = await tool('imagen_mesh3d').execute({
      action: 'paint',
      path: 'outputs/20261215-000000-j_1/01.png',
      meshPath: 'outputs/20261215-000000-j_mesh/white.glb',
      targetFaces: 20000,
      seed: 123,
      waitSeconds: 0,
    })
    assert.match(paintRes.text, /任务 j_batch_1/)
    assert.equal(queue.submits.length, 1)
    assert.equal(queue.submits[0].tool, 'mesh3d-paint')
    assert.equal(queue.submits[0].mesh3d.model, 'hunyuan3d-2.1')
    assert.equal(queue.submits[0].mesh3d.targetFaces, 20000)
    assert.equal(queue.submits[0].mesh3d.seed, 123)
    assert.equal(queue.submits[0].mesh3d.mesh_b64, glbBuf.toString('base64'))

    // 2) imagen_video(action="generate")
    const badVideo = await tool('imagen_video').execute({ action: 'generate', prompt: '' })
    assert.match(badVideo.text, /^提交失败：.*prompt/)

    const videoRes = await tool('imagen_video').execute({
      prompt: 'slow dolly in around a glowing lantern in rain',
      presetId: 'cloud:siliconflow:MiniMaxAI/MiniMax-H3',
      references: ['outputs/20261215-000000-j_1/01.png'],
      ratio: '16:9',
      resolution: '768p',
      duration: 5,
      waitSeconds: 0,
    })
    assert.match(videoRes.text, /任务 j_batch_2/)
    assert.equal(queue.submits.length, 2)
    assert.equal(queue.submits[1].tool, 'video')
    assert.equal(queue.submits[1].provider, 'cloud-api')
    assert.equal(queue.submits[1].duration, 5)
    assert.equal(queue.submits[1].ratio, '16:9')
    assert.deepEqual(queue.submits[1].references, ['outputs/20261215-000000-j_1/01.png'])
    assert.equal(videoRes.data?.images?.[0]?.mediaType, 'video')

    // 3) imagen_video(action="concat") 缺失片段时返回可读错误
    const concatMissing = await tool('imagen_video').execute({
      action: 'concat',
      paths: ['outputs/missing/a.mp4', 'outputs/missing/b.mp4'],
    })
    assert.match(concatMissing.text, /^视频拼接失败：/)
  })

  await rm(workspace, { recursive: true, force: true })
  summary()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
