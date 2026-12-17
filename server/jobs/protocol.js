/**
 * Shared job protocol helpers.
 *
 * Extracted verbatim from queue.js so submit and execution share one contract.
 */

import { MESH3D, SPATIAL3DGS, WORKSHOP } from '../../shared/contract.js'
import { presetProvidersOf } from '../../shared/models-guide.js'
import { WORKSHOP_TOOLS } from './validator.js'

export { WORKSHOP_TOOLS }

export function loraWireSpec(lora) {
  if (lora.source === 'local') {
    return { source: 'local', assetId: lora.assetId, scale: lora.scale }
  }
  if (lora.source === 'url' && lora.downloadUrl) {
    return {
      source: 'url',
      downloadUrl: lora.downloadUrl,
      weight: lora.weight || 'lora.safetensors',
      scale: lora.scale,
    }
  }
  return { repo: lora.repo, weight: lora.weight, scale: lora.scale }
}

export function photoRetouchOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const id = typeof value.id === 'string' ? value.id.trim().slice(0, 160) : ''
  if (!id) return null
  return {
    source: value.source === 'ys-atlas' ? 'ys-atlas' : 'photo-retouch',
    id,
    title: typeof value.title === 'string' ? value.title.trim().slice(0, 160) : '',
    category: typeof value.category === 'string' ? value.category.trim().slice(0, 40) : '',
  }
}

/** 测试替身可能没有 snapshot()：取状态失败时退化为 unknown，不影响任务路径。 */
export function sessionStateOf(session) {
  try {
    return session?.snapshot?.()?.state ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

export const SESSION_STAGE = {
  provisioning: '排队中',
  connecting: '建立隧道',
  warming: '加载模型',
  ready: '生成中',
  stopping: '正在停止',
  error: '会话失败',
}

/**
 * 会话仍在启动、还没有生成可用连接的状态。
 *
 * absent / stopping 也包含在内：取消可能发生在 start() 的异步清理刚结束、还没写回
 * provisioning 的窗口里，此时仍要作废这一轮启动，不能让进度条之后又冒出来。
 */
export const STARTING_SESSION_STATES = new Set(['absent', 'stopping', 'provisioning', 'connecting', 'warming'])

/**
 * 该 tool 是否需要走「扩散预设能力门控」（providers 白名单 / 预设加载器）。
 *
 * upscale、图生 3D（mesh3d）与工坊 GPU 算子（remove-bg / pbr / depth / relight）都没有扩散
 * 预设语义：它们的 presetId 只是模型标识，`presetById()` 会回落到默认预设，用默认预设的
 * providers 去门控没有意义。
 */
export function usesPresetTool(tool) {
  return tool !== 'upscale' && tool !== MESH3D.op && tool !== SPATIAL3DGS.op && !WORKSHOP_TOOLS.includes(tool)
}

/**
 * 工坊算子的结果通道顺序（契约唯一来源，顺序即落盘/展示顺序）。
 *
 * - remove-bg：单通道 `cutout`（透明底主图）；
 * - pbr：`WORKSHOP.pbr.channels` 四通道；
 * - depth：`WORKSHOP.depth.channels`（depth / normal）；
 * - relight：`relit` 单通道。
 */
export function workshopChannelOrderOf(tool, options = null) {
  if (tool === WORKSHOP.cutout.op) return ['cutout']
  if (tool === WORKSHOP.pbr.op) {
    const channels = Array.isArray(WORKSHOP.pbr.channels) ? WORKSHOP.pbr.channels : []
    // 契约缺 channels 时用同值兜底（正常不会走到：WORKSHOP.pbr.channels 是必填常量）。
    return channels.length > 0 ? [...channels] : ['albedo', 'normal', 'roughness', 'metallic']
  }
  if (tool === WORKSHOP.depth.op) {
    if (options?.ldi === true) {
      const ldiChannels = Array.isArray(WORKSHOP.depth.ldiChannels) ? WORKSHOP.depth.ldiChannels : []
      return ldiChannels.length > 0
        ? [...ldiChannels]
        : ['depth', 'normal', 'bg_inpaint', 'bg_depth', 'fg_alpha']
    }
    const channels = Array.isArray(WORKSHOP.depth.channels) ? WORKSHOP.depth.channels : []
    return channels.length > 0 ? [...channels] : ['depth', 'normal']
  }
  if (tool === WORKSHOP.relight.op) return ['relit']
  return []
}

/**
 * 归一工坊算子的远端 results：校验数量 / 通道，并按契约顺序重排后透传 `channel`。
 *
 * 为什么在队列里做而不是落盘侧：落盘（server/output.js）只负责按 `result.channel` 命名
 * `<role>.png` 与登记 meta.channels[]，通道语义（几张、什么顺序、缺了算不算失败）属于
 * 协议层。inline 模式 results 直接带 channel；binary 模式 daemon 的元数据里若省略了
 * channel，则按 artifact 列表顺序映射回契约顺序（索引即通道）。
 *
 * @param {unknown} results 远端 results 数组（inline 带 image_b64 / binary 带 sha256+tempPath）
 * @param {string} tool 'remove-bg' | 'pbr'
 * @returns {Array<object>} 按契约通道顺序排列、且每项带 `channel` 的结果数组
 */
export function normalizeWorkshopResults(results, tool, options = null) {
  const list = Array.isArray(results) ? results.filter((item) => item && typeof item === 'object') : []
  const expected = workshopChannelOrderOf(tool, options)
  if (expected.length === 0) {
    throw Object.assign(new Error(`不支持工坊结果归一的 tool：${tool}`), { code: 'invalid_request' })
  }
  if (list.length === 0) {
    throw Object.assign(new Error('远端没有返回图片'), { code: 'empty_result' })
  }
  if (list.length !== expected.length) {
    throw Object.assign(
      new Error(`工坊算子返回 ${list.length} 张结果，契约要求 ${expected.length} 张（${expected.join(' / ')}）`),
      { code: 'generation_failed' },
    )
  }
  const byChannel = new Map()
  list.forEach((item, index) => {
    const declared = typeof item.channel === 'string' ? item.channel.trim() : ''
    const channel = declared || expected[index]
    if (!expected.includes(channel)) {
      throw Object.assign(
        new Error(`远端返回未知通道 ${channel}（契约通道：${expected.join(' / ')}）`),
        { code: 'generation_failed' },
      )
    }
    if (byChannel.has(channel)) {
      throw Object.assign(new Error(`远端返回重复通道 ${channel}`), { code: 'generation_failed' })
    }
    byChannel.set(channel, { ...item, channel })
  })
  const missing = expected.filter((channel) => !byChannel.has(channel))
  if (missing.length > 0) {
    throw Object.assign(
      new Error(`远端缺少通道：${missing.join(' / ')}（契约要求 ${expected.join(' / ')}）`),
      { code: 'generation_failed' },
    )
  }
  return expected.map((channel) => byChannel.get(channel))
}

/**
 * 归一图生 3D 的远端 results（M4.4a）。
 *
 * 与工坊算子的通道归一不同：3D 一次只出一个 `.glb`，没有 `channel` 语义，因此这里只做
 * 「数量必须为 1 + 补齐 `mediaType`」两件事。binary 模式下 daemon 的元数据不含
 * `mediaType`（它只带 index/bytes/sha256/media_type），Host 按 tool 补齐，
 * 落盘侧（`saveJobOutput`）据此写 `01.glb`。
 *
 * @param {unknown} results 远端 results 数组
 * @returns {Array<object>} 长度为 1、带 `mediaType: 'mesh3d'` 的结果
 */
export function normalizeMesh3dResults(results) {
  const list = Array.isArray(results) ? results.filter((item) => item && typeof item === 'object') : []
  if (list.length === 0) {
    throw Object.assign(new Error('远端没有返回 3D 模型'), { code: 'empty_result' })
  }
  if (list.length !== 1) {
    throw Object.assign(
      new Error(`图生 3D 应返回 1 个模型，远端返回了 ${list.length} 个`),
      { code: 'generation_failed' },
    )
  }
  const [item] = list
  const hasPayload =
    (typeof item.tempPath === 'string' && item.tempPath !== '')
    || (typeof item.glb_b64 === 'string' && item.glb_b64 !== '')
  if (!hasPayload) {
    throw Object.assign(new Error('远端返回的 3D 结果没有模型字节'), { code: 'empty_result' })
  }
  return [{ ...item, name: '01', mediaType: 'mesh3d' }]
}

export function normalizeSpatial3dgsResults(results) {
  const list = Array.isArray(results) ? results.filter((item) => item && typeof item === 'object') : []
  if (list.length === 0) {
    throw Object.assign(new Error('远端没有返回 3DGS 视差产物'), { code: 'empty_result' })
  }
  if (list.length !== 1) {
    throw Object.assign(
      new Error(`单图 3DGS 应返回 1 个产物，远端返回了 ${list.length} 个`),
      { code: 'generation_failed' },
    )
  }
  const [item] = list
  const hasPayload =
    (typeof item.tempPath === 'string' && item.tempPath !== '')
    || (typeof item.spz_b64 === 'string' && item.spz_b64 !== '')
    || (typeof item.ply_b64 === 'string' && item.ply_b64 !== '')
  if (!hasPayload) {
    throw Object.assign(new Error('远端返回的 3DGS 结果没有模型字节'), { code: 'empty_result' })
  }
  const ext = typeof item.ext === 'string' && item.ext.toLowerCase() === 'ply'
    ? 'ply'
    : item.ply_b64
      ? 'ply'
      : 'spz'
  return [{ ...item, name: '01', mediaType: 'spatial3dgs', ext }]
}

/**
 * 归一开源视频（tool=video）的远端 results（WP4）。
 *
 * 与图生 3D 同构：一次只出 1 段 `.mp4`，补齐 `mediaType: 'video'` 与 `ext: 'mp4'`，
 * 落盘侧（`saveJobOutput`）据此写 `01.mp4` 并归档回 Shot Strip。
 *
 * @param {unknown} results 远端 results 数组
 * @returns {Array<object>} 长度为 1、带 `mediaType: 'video'` 的结果
 */
export function normalizeVideoResults(results) {
  const list = Array.isArray(results) ? results.filter((item) => item && typeof item === 'object') : []
  if (list.length === 0) {
    throw Object.assign(new Error('远端没有返回视频产物'), { code: 'empty_result' })
  }
  if (list.length !== 1) {
    throw Object.assign(
      new Error(`开源视频生成应返回 1 段视频，远端返回了 ${list.length} 段`),
      { code: 'generation_failed' },
    )
  }
  const [item] = list
  const hasPayload =
    (typeof item.tempPath === 'string' && item.tempPath !== '')
    || (typeof item.video_b64 === 'string' && item.video_b64 !== '')
  if (!hasPayload) {
    throw Object.assign(new Error('远端返回的视频结果没有视频字节'), { code: 'empty_result' })
  }
  return [{ ...item, name: '01', mediaType: 'video', ext: 'mp4' }]
}

/**
 * 算力来源门控（Host 兜底）。
 *
 * 模型资产可选 `providers`（如 `flux2-klein-9b` 仅 `colab`）：当前来源不在列表里时返回拒绝载荷，
 * 否则返回 `null` 放行。纯函数，便于离线测试；`submit` 与 Agent 工具路径共用同一口径。
 *
 * @param {object|null} preset 预设对象（可含 `providers` / `id` / `label`）
 * @param {unknown} provider 当前算力来源 id
 * @returns {null | { ok: false, code: 'invalid_request', message: string }}
 */
export function providerGateOf(preset, provider, { localGpuPresets = [] } = {}) {
  if (!preset || typeof preset !== 'object' || typeof provider !== 'string') return null
  // 与模型卡 / 生成预检共用 `presetProvidersOf` 的缺省语义：本地 diffusion 模型
  // 只属于 Kaggle / Colab / 私有 Worker / 本机 GPU，商业生图 API 必须显式声明。
  if (provider === 'local-gpu' && Array.isArray(localGpuPresets) && localGpuPresets.includes(preset.id)) {
    return null
  }
  const required = presetProvidersOf(preset)
  if (required.includes(provider)) return null
  return {
    ok: false,
    code: 'invalid_request',
    message:
      `「${preset.label ?? preset.id}」只能运行在 ${required.join(' / ')} 上，` +
      `当前算力来源是 ${provider}；请切换算力来源或改用其他模型`,
  }
}

