/**
 * 本地产物：图片落盘、meta.json、历史扫描与预览 URL。
 *
 * 目录结构固定为 `<workspace>/outputs/<YYYYMMDD-HHmmss>-<jobId>/`，
 * 目录名以时间戳开头，因此字典序即时间序，历史列表不需要额外索引。
 *
 * 版本树（阶段十三）：图生图/局部重绘产物在 meta 里记录 `rootImage`（根作品图片路径），
 * 落盘时按父作品 meta 继承；旧数据缺失该字段时按 `sourceImage` 链回溯（≤8 层）。
 * 历史接口透传这条链，`/history/tree` 按根跨分页拉整棵树。
 */

import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'

import { LIMITS, MESH3D, PROVIDER_IDS, SPATIAL3DGS, UPSCALE, WORKSHOP } from '../shared/contract.js'
import { normalizeWorkshopPerceptionTag } from '../shared/workshop-scenes.js'
import { writeFileAtomic } from './fs-atomic.js'
import { parseImageHeader, writeGenerationMeta } from './image-meta.js'
import { normalizeOutpaintContent } from './jobs/validator.js'
import { inspectGlb } from './mesh3d.js'
import { inspectSpzOrPly } from './spatial3dgs.js'
import { isOutputDirName, isWithin, outputDirName, outputRoot, resolveOutputPath, resolveWorkspaceWritePath, toRelative } from './paths.js'
import { sidecarPathFor } from './prompt-engine/post-eval.js'
import { runtimePlanIdentity } from './runtime-plans.js'

function pad(value, size = 2) {
  return String(value).padStart(size, '0')
}

export function stamp(date = new Date()) {
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/**
 * 产物图片的对外 URL：**工作区相对路径** `/api/file?path=...`，不带 origin。
 *
 * 为什么不再拼绝对 origin：渲染进程（Electron 生产页面 / 浏览器打开本地服务）与本地服务同源，
 * 只有相对 URL 才会按页面 origin 解析——生产态直连本地服务（带同源 Session Cookie），
 * 开发态走 Vite 代理（代理注入 Bearer；直连端口则既无 Token 也无 Cookie，必然 401）。
 *
 * @param {object} _ctx 历史签名保留（曾经用于取 `webServer.getOrigin()`），当前不再使用。
 * @param {string} relativePath 工作区相对路径，如 `outputs/20260101-000000-x/01.png`
 * @returns {string} `/api/file?path=<encodeURIComponent 后的相对路径>`
 */
export function fileUrl(_ctx, relativePath) {
  const query = new URLSearchParams({ path: relativePath })
  return `/api/file?${query.toString()}`
}

/**
 * 多张交付时的文件名：`docs/assets/hero.png` → `docs/assets/hero-01.png`。
 * 序号插在扩展名前；单张交付直接用目标文件名。
 *
 * @param {string} relative 校验过的 saveTo 相对路径（已补扩展名）
 * @param {number} index 0 起的图片序号
 * @param {number} total 本批张数
 */
function deliveredName(relative, index, total) {
  if (total <= 1) return relative
  const slash = relative.lastIndexOf('/')
  const dir = slash === -1 ? '' : relative.slice(0, slash + 1)
  const name = slash === -1 ? relative : relative.slice(slash + 1)
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  return `${dir}${stem}-${String(index + 1).padStart(2, '0')}${ext}`
}

/** 版本链回溯深度上限：旧 meta 没有 rootImage 时沿 sourceImage 链最多读 8 层。 */
const ROOT_IMAGE_MAX_DEPTH = 8

/**
 * 把 meta / 请求里记录的图片路径归一成 `outputs/` 内的 POSIX 相对路径；非法返回 null。
 *
 * meta 是本地文件，但旧版本写入或被用户手改的字段不能把后续读取带出产物目录：
 * 绝对路径、盘符、`..` / `.` 段与非 `outputs/` 前缀一律视为无效。
 */
function outputImagePathOf(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || text.includes('\0')) return null
  const segments = text.split(/[\\/]+/).filter((segment) => segment !== '')
  if (segments.length < 2) return null
  if (segments.some((segment) => segment === '..' || segment === '.')) return null
  if (!isOutputDirName(segments[0])) return null
  return segments.join('/')
}

/**
 * 读取产物目录的 meta.json（按目录名缓存，扫描时同一目录只读一次）。
 * 目录不存在、meta 缺失或 JSON 损坏都返回 null：版本链读取只是尽力而为，不能让历史/版本树接口失败。
 */
async function readWorkMeta(rootAbsolute, dirName, memo) {
  const cached = memo?.metas?.get(dirName)
  if (cached) return cached
  const task = readFile(join(rootAbsolute, dirName, 'meta.json'), 'utf8')
    .then((text) => {
      const meta = JSON.parse(text)
      return meta && typeof meta === 'object' ? meta : null
    })
    .catch(() => null)
  memo?.metas?.set(dirName, task)
  return task
}

/**
 * 解析一张作品图的版本树根作品路径。
 *
 * 规则（.tmp/plan/INTERFACES.md §3.1 / §3.2）：
 *  - 父作品 meta 有 `rootImage` 就直接继承；
 *  - 旧 meta 没有 `rootImage` 但有 `sourceImage`：沿链继续向上，最多 8 层；
 *  - 读不到 meta / 没有 `sourceImage`：当前这张就是根；
 *  - 链出现环或超过深度上限：停在当前这张，返回它的路径（不能回溯时退回来源图）。
 *
 * @param {object} ctx 宿主上下文
 * @param {string|null} sourceImage 来源图工作区相对路径（params.reference.sourcePath 或 meta.sourceImage）
 * @param {{ maxDepth?: number, memo?: { metas?: Map, roots?: Map, contexts?: Map } }} [options]
 * @returns {Promise<string|null>} 根作品图片路径；没有有效来源图时 null
 */
async function resolveRootImage(ctx, sourceImage, { maxDepth = ROOT_IMAGE_MAX_DEPTH, memo = null } = {}) {
  const start = outputImagePathOf(sourceImage)
  if (!start) return null
  if (memo?.roots?.has(start)) return memo.roots.get(start)

  const root = outputRoot(ctx)
  const seen = new Set([start])
  let current = start
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const meta = await readWorkMeta(root, current.split('/')[1], memo)
    const inherited = meta ? outputImagePathOf(meta.rootImage) : null
    if (inherited) {
      current = inherited
      break
    }
    const parent = meta ? outputImagePathOf(meta.sourceImage) : null
    if (!parent || seen.has(parent)) break
    seen.add(parent)
    current = parent
  }
  memo?.roots?.set(start, current)
  return current
}

/** 通道标签的展示长度上限：meta 是本地文件，可能被手改，截断避免列表被超长文本拖慢。 */
const CHANNEL_LABEL_MAX_CHARS = 80

/**
 * 根作品提示词的透传长度上限。
 *
 * `rootPrompt` 只供工坊感知层做场景先验（关键词匹配），完整提示词可能在几千字符量级，
 * 历史列表每条都带着走会白白撑大响应体，所以按这句上限截断。
 */
const ROOT_PROMPT_MAX_CHARS = 600

/**
 * 从作品 meta 里取「根作品先验」：原生提示词与预设 id。
 *
 * 本地导入图没有生图语义（prompt 是文件名），一律按 null 处理；`params.prompt` 为非字符串
 * 或空白时同样 null。
 */
function rootContextOfMeta(meta) {
  const empty = { prompt: null, presetId: null }
  if (!meta || typeof meta !== 'object') return empty
  if (meta.source === 'import') return empty
  const params = meta.params && typeof meta.params === 'object' && !Array.isArray(meta.params) ? meta.params : null
  const rawPrompt = params && typeof params.prompt === 'string' ? params.prompt.trim() : ''
  const rawPreset = typeof meta.presetId === 'string' ? meta.presetId.trim() : ''
  return {
    prompt: rawPrompt ? Array.from(rawPrompt).slice(0, ROOT_PROMPT_MAX_CHARS).join('') : null,
    presetId: rawPreset || null,
  }
}

/**
 * 解析根作品的先验上下文（`rootPrompt` / `rootPresetId`）。
 *
 * 工坊感知层需要「这张图最初是被什么提示词 / 模型生出来的」作为场景先验，而工坊产物
 * 会把 `params.prompt` 覆写成作品名或工具 id，当前作品的 prompt 已经不可信。
 * 沿 `rootImage` 读到根作品目录的 meta 即可拿回原始意图；读不到时按 null 处理，
 * 前端会退回「只看图像特征」的降级路径。
 *
 * @param {object} ctx 宿主上下文
 * @param {string|null} rootImage 根作品图片路径（`outputs/<目录>/<文件>`）
 * @param {{ metas?: Map, contexts?: Map }} [memo] 同一次历史扫描内的缓存，避免重复读盘
 * @returns {Promise<{ prompt: string|null, presetId: string|null }>}
 */
async function resolveRootContext(ctx, rootImage, memo) {
  const path = outputImagePathOf(rootImage)
  if (!path) return { prompt: null, presetId: null }
  const cached = memo?.contexts?.get(path)
  if (cached) return cached
  const dirName = path.split('/')[1]
  const task = dirName
    ? readWorkMeta(outputRoot(ctx), dirName, memo).then(rootContextOfMeta)
    : Promise.resolve({ prompt: null, presetId: null })
  memo?.contexts?.set(path, task)
  return task
}

/** 归一通道标签：去控制字符、首尾空白并截断；为空时回落角色名（前端总有可读文案）。 */
export function channelLabelOf(value, role) {
  if (typeof value !== 'string') return role
  const stripped = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
  if (!stripped) return role
  return Array.from(stripped).slice(0, CHANNEL_LABEL_MAX_CHARS).join('')
}

/** 宽高归一：有限正整数才透传，其余 null（SVG / JSON 通道没有像素尺寸）。 */
function channelEdgeOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null
}

/**
 * 在已占用文件名集合里给通道分配 `<role>.<ext>`（重复 role 依次追加 -2、-3）。
 * 通道文件与主图同目录，重名会互相覆盖，必须先占位再写入。
 * 与 `/api/workshop/save` 的落盘共用同一套命名规则（server/workshop.js 也调用它）。
 */
export function channelFileName(role, extension, used) {
  let name = `${role}.${extension}`
  let index = 2
  while (used.has(name)) {
    name = `${role}-${index}.${extension}`
    index += 1
  }
  used.add(name)
  return name
}

/**
 * 读取并校验 meta.channels[]，归一成历史条目里的 `channels` 数组。
 *
 * 校验口径与 images 一致（meta 可能被手改或来自更早版本）：
 *  - `file` 必须落在本作品目录内（isWithin），且实际存在（stat isFile）；
 *  - `role` / `format` 必须在契约白名单内；
 *  - 非法项直接丢弃，不让一条坏记录毁掉整个历史条目。
 * 没有通道的旧产物返回空数组（读取端不必判断字段是否存在）。
 *
 * @returns {Promise<Array<{ file: string, role: string, label: string, format: string,
 *   width: number|null, height: number|null, bytes: number, absolute: string, url: string }>>}
 */
async function readChannels(ctx, resolvedDir, meta) {
  const raw = Array.isArray(meta?.channels) ? meta.channels : []
  const channels = []
  for (const channel of raw) {
    if (!channel || typeof channel !== 'object') continue
    const file = typeof channel.file === 'string' ? channel.file : ''
    if (!file) continue
    const role = WORKSHOP.channels.roles.includes(channel.role) ? channel.role : null
    if (!role) continue
    const format = WORKSHOP.channels.formats.includes(channel.format) ? channel.format : null
    if (!format) continue
    const targetAbsolute = resolve(resolvedDir, file)
    if (!isWithin(resolvedDir, targetAbsolute)) continue
    const info = await stat(targetAbsolute).then(
      (value) => (value.isFile() ? value : null),
      () => null,
    )
    if (!info) continue
    const relative = toRelative(ctx, targetAbsolute)
    channels.push({
      file,
      role,
      label: channelLabelOf(channel.label, role),
      format,
      width: channelEdgeOf(channel.width),
      height: channelEdgeOf(channel.height),
      bytes: info.size,
      absolute: targetAbsolute,
      url: fileUrl(ctx, relative),
    })
  }
  return channels
}

/**
 * 落盘前校验所有 3D 结果：读出字节、按 GLB 容器解析并计算网格统计。
 *
 * 为什么在 `mkdir` 之前做：`meta.json` 是本目录「已完成」的提交标记，而目录一旦存在，
 * 用户可能已经在作品库里看到一张打不开的卡片。截断的 `.glb`（隧道中断、Range 续传
 * 拼坏）必须在建目录前就判失败，让整个任务按 `mesh3d_invalid` 失败。
 *
 * @param {Array<object>} results 远端结果
 * @returns {Promise<Map<number, { buffer: Buffer, stats: object }>>} 结果序号 → 字节与统计
 */
async function preflightMeshResults(results) {
  const found = new Map()
  const list = Array.isArray(results) ? results : []
  for (const [index, result] of list.entries()) {
    if (result?.mediaType !== 'mesh3d') continue
    const ext = typeof result.ext === 'string' ? result.ext.toLowerCase() : 'glb'
    if (!['glb', 'obj', 'stl'].includes(ext)) {
      throw Object.assign(new Error(`3D 产物扩展名不受支持：${ext}`), { code: 'mesh3d_invalid' })
    }
    let buffer = null
    if (typeof result.tempPath === 'string' && result.tempPath) {
      buffer = await readFile(result.tempPath).catch(() => null)
    }
    if (!buffer) {
      const encoded = typeof result.glb_b64 === 'string' ? result.glb_b64 : ''
      if (encoded) buffer = Buffer.from(encoded, 'base64')
    }
    if (!buffer || buffer.length === 0) {
      throw Object.assign(new Error('3D 产物为空：远端没有返回 .glb 字节'), { code: 'mesh3d_invalid' })
    }
    if (ext !== 'glb') {
      // OBJ / STL 没有可校验的容器头：字节与统计由纯 CPU 后处理报告给出，
      // 这里只确认产物非空，不谎称解析过 GLB。
      const stats = result.meshStats && typeof result.meshStats === 'object' ? result.meshStats : null
      found.set(index, { buffer, stats: stats ? { ...stats, bytes: buffer.length } : null })
      continue
    }
    const inspected = inspectGlb(buffer, { maxBytes: MESH3D.maxOutputBytes })
    if (!inspected.ok) {
      throw Object.assign(new Error(`3D 产物校验失败：${inspected.message}`), { code: 'mesh3d_invalid' })
    }
    found.set(index, { buffer, stats: inspected.stats })
  }
  return found
}

async function preflightSpatial3dgsResults(results) {
  const found = new Map()
  const list = Array.isArray(results) ? results : []
  for (const [index, result] of list.entries()) {
    if (result?.mediaType !== 'spatial3dgs') continue
    const ext = typeof result.ext === 'string' && result.ext.toLowerCase() === 'ply'
      ? 'ply'
      : result.ply_b64
        ? 'ply'
        : 'spz'
    let buffer = null
    if (typeof result.tempPath === 'string' && result.tempPath) {
      buffer = await readFile(result.tempPath).catch(() => null)
    }
    if (!buffer) {
      const encoded = typeof result.spz_b64 === 'string'
        ? result.spz_b64
        : typeof result.ply_b64 === 'string'
          ? result.ply_b64
          : ''
      if (encoded) buffer = Buffer.from(encoded, 'base64')
    }
    if (!buffer || buffer.length === 0) {
      throw Object.assign(new Error('3DGS 产物为空：远端没有返回 .spz / .ply 字节'), {
        code: 'spatial3dgs_invalid',
      })
    }
    const inspected = inspectSpzOrPly(buffer, { ext, maxBytes: SPATIAL3DGS.maxOutputBytes })
    if (!inspected.ok) {
      throw Object.assign(new Error(`3DGS 产物校验失败：${inspected.message}`), {
        code: 'spatial3dgs_invalid',
      })
    }
    found.set(index, { buffer, stats: inspected.stats })
  }
  return found
}

function normalizeSpatial3dgsStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bytes = Number(raw.bytes)
  const splats = Number(raw.splats)
  if (!Number.isFinite(bytes) || bytes < 0 || !Number.isFinite(splats) || splats < 0) return null
  return {
    bytes: Math.round(bytes),
    uncompressedBytes: Number.isFinite(Number(raw.uncompressedBytes))
      ? Math.round(Number(raw.uncompressedBytes))
      : null,
    splats: Math.round(splats),
    format: raw.format === 'ply' ? 'ply' : 'spz',
    version: Number.isFinite(Number(raw.version)) ? Math.round(Number(raw.version)) : null,
    shDegree: Number.isFinite(Number(raw.shDegree)) ? Math.round(Number(raw.shDegree)) : 0,
    sha256: typeof raw.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(raw.sha256)
      ? raw.sha256.toLowerCase()
      : null,
  }
}

function normalizeSpatial3dgsInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return {
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
    format: raw.format === 'ply' ? 'ply' : 'spz',
  }
}

/**
 * 归一 3D 网格统计（`meta.images[].mesh`）：meta 可能被手改或来自更早版本，
 * 只透传形状合法的字段，任一必需计数缺失就整体返回 null（客户端按「未知」显示）。
 *
 * @param {unknown} raw
 * @returns {{ bytes: number, vertices: number, triangles: number, materials: number,
 *   hasTexture: boolean, sha256: string|null } | null}
 */
function normalizeMeshStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const count = (value) => {
    const number = Number(value)
    return Number.isFinite(number) && number >= 0 ? Math.round(number) : null
  }
  const bytes = count(raw.bytes)
  const vertices = count(raw.vertices)
  const triangles = count(raw.triangles)
  const materials = count(raw.materials)
  if (bytes === null || vertices === null || triangles === null || materials === null) return null
  const allowedPbr = new Set(['albedo', 'metallicRoughness', 'normal', 'occlusion', 'emissive'])
  const pbrChannels = Array.isArray(raw.pbrChannels)
    ? [...new Set(raw.pbrChannels.filter((item) => typeof item === 'string' && allowedPbr.has(item)))]
    : []
  return {
    bytes,
    vertices,
    triangles,
    materials,
    hasTexture: raw.hasTexture === true,
    pbrChannels,
    sha256: typeof raw.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(raw.sha256)
      ? raw.sha256.toLowerCase()
      : null,
  }
}

/**
 * 归一 3D 模型信息（`meta.mesh3d`）：模型 id / 目标面数 / 是否贴图，字段恒存在语义。
 *
 * @param {unknown} raw
 * @returns {{ model: string|null, targetFaces: number|null, texture: boolean } | null}
 */
function normalizeMeshInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const faces = Number(raw.targetFaces)
  const resolution = Number(raw.resolution)
  const seed = Number(raw.seed)
  return {
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
    targetFaces: Number.isFinite(faces) && faces > 0 ? Math.round(faces) : null,
    texture: raw.texture === true,
    // 分辨率档位与随机种子：旧产物没有这两个字段时为 null（界面按「未知」显示）。
    resolution: Number.isFinite(resolution) && resolution > 0 ? Math.round(resolution) : null,
    seed: Number.isInteger(seed) && seed >= 0 ? seed : null,
  }
}

/**
 * 归一 3D 游戏级后处理报告（`meta.mesh3dOptimize`，Phase 1.3）。
 *
 * meta 可能被手改或来自更早版本：只透传形状合法的字段，缺失的计数按 null，
 * 让界面显示「未知」而不是伪造一个 0 面。
 *
 * @param {unknown} raw
 * @returns {{ preset: string, targetFaces: number|null, originalFaces: number|null,
 *   finalFaces: number|null, decimated: boolean, normalizedPivot: boolean,
 *   normalizedScale: boolean, upAxis: string, backend: string } | null}
 */
function normalizeMeshOptimizeInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const count = (value) => {
    const number = Number(value)
    return Number.isFinite(number) && number >= 0 ? Math.round(number) : null
  }
  const format = raw.outputFormat === 'obj' || raw.outputFormat === 'stl' ? raw.outputFormat : 'glb'
  return {
    preset: typeof raw.preset === 'string' && raw.preset.trim() ? raw.preset.trim() : 'standard',
    targetFaces: count(raw.targetFaces),
    originalFaces: count(raw.originalFaces),
    finalFaces: count(raw.finalFaces),
    decimated: raw.decimated === true,
    normalizedPivot: raw.normalizedPivot === true,
    normalizedScale: raw.normalizedScale === true,
    upAxis: raw.upAxis === 'z' ? 'z' : 'y',
    backend: typeof raw.backend === 'string' && raw.backend.trim() ? raw.backend.trim() : 'none',
    outputFormat: format,
    textureInput: raw.textureInput === true,
    texturePreserved: raw.texturePreserved === true,
    textureFiles: Array.isArray(raw.textureFiles)
      ? raw.textureFiles.filter((item) => typeof item === 'string').slice(0, 8)
      : [],
    decimationSkipped: typeof raw.decimationSkipped === 'string' ? raw.decimationSkipped : '',
  }
}

/**
 * 把远端返回的产物写盘，并生成 meta.json。
 *
 * 顺序固定：先写全部产物、最后写 meta.json，meta 是「本目录已完成」的提交标记；
 * 中途失败时目录里最多只有若干完整产物，没有 meta，历史扫描会忽略该目录而不是展示半截产物。
 *
 * `job.saveTo` 存在时在归档之后额外做一次「工作区交付」：目标路径先经
 * `resolveWorkspaceWritePath` 校验（越界 / 软链接逃逸 / 插件保留目录直接失败），
 * 每张图都以同目录临时文件 + rename 写入，交付成功的相对路径记在 `deliveredPaths`。
 *
 * 媒体类型（M4.1 视频 / M4.4a 3D）：`result.mediaType` 决定扩展名与 meta 记录——
 * 视频写 `.mp4` / `.webm`，3D 写 `01.glb` 并在 `images[].mesh` 里带网格统计（顶点 / 三角面 /
 * 材质 / 是否带贴图 / sha256）。
 *
 * 多通道结果（GPU 后处理算子）：`result.channel` 命中契约通道角色时写 `<role>.png` 并登记
 * meta.channels[]，第一个通道结果同时作为主图进 images[]；无 channel 的结果保持 01.png /
 * 02.png 的旧命名与旧行为，旧链路零影响。
 *
 * @returns {Promise<{ dir: string, metaFile: string, images: Array<object>, deliveredPaths: string[] }>}
 */
export async function saveJobOutput(ctx, job, results) {
  // 交付路径先解析：非法时在创建归档目录之前失败，不留半截产物。
  const delivery = job.saveTo ? await resolveWorkspaceWritePath(ctx, job.saveTo) : null
  if (delivery && !delivery.ok) {
    throw Object.assign(new Error(delivery.message), { code: delivery.code })
  }
  // 3D 产物预校验（M4.4a）：GLB 截断 / 结构非法必须在创建目录之前失败。
  // 目录一旦建出来并写进 meta，历史扫描就会把它当成「已完成」的作品；宁可不留目录。
  const meshPayloads = await preflightMeshResults(results)
  const spatialPayloads = await preflightSpatial3dgsResults(results)
  const deliveryTotal = Math.max(1, Math.round(Number(job.params?.count) || 1))

  const dirName = `${stamp()}-${job.id}`
  const root = outputRoot(ctx)
  const absoluteDir = join(root, dirName)
  await mkdir(absoluteDir, { recursive: true })

  const images = []
  const records = []
  const deliveredPaths = []
  // GPU 后处理算子（抹除背景 / PBR）的多通道结果：写入 meta.channels[]，
  // 且第一个通道同时作为 images[0]（画廊 / 胶片条仍只占一张卡）。
  const channels = []
  const usedChannelFiles = new Set()
  // 无通道的图片仍按 01.png / 02.png 序号命名；通道文件不占序号，
  // 因此需要用独立计数器（有通道时 images.length 不再等于已写序号）。
  let numbered = 0

  // 深度图是中间几何通道，不该顶掉用户正在加工的画面：先把源图原样复制成主图，
  // depth / normal 只进 channels[]，这样从版本树重新打开时仍是同一张作品。
  if (job?.tool === 'depth' && (job.reference?.path || job.reference?.imageB64)) {
    const source = job.reference.path
      ? await resolveOutputPath(ctx, job.reference.path).catch(() => null)
      : null
    let sourceBytes = source ? await readFile(source.absolute).catch(() => null) : null
    if (!sourceBytes && typeof job.reference.imageB64 === 'string' && job.reference.imageB64) {
      sourceBytes = Buffer.from(job.reference.imageB64, 'base64')
    }
    const header = sourceBytes ? parseImageHeader(sourceBytes) : null
    if (sourceBytes && header) {
      const ext = header.format === 'jpeg' ? 'jpg' : 'png'
      const file = `01.${ext}`
      await writeFileAtomic(join(absoluteDir, file), sourceBytes)
      const relative = toRelative(ctx, join(absoluteDir, file))
      images.push({
        file,
        path: relative,
        mediaType: 'image',
        url: fileUrl(ctx, relative),
        width: header.width,
        height: header.height,
        seed: job.params?.seed ?? null,
        seconds: null,
        duration: null,
      })
      records.push({
        file,
        mediaType: 'image',
        width: header.width,
        height: header.height,
        seed: job.params?.seed ?? null,
        seconds: null,
        prompt: job.params?.prompt ?? '',
        negativePrompt: job.params?.negativePrompt ?? '',
      })
      numbered = 1
    }
  }

  for (const [resultIndex, result] of results.entries()) {
    // 媒体类型（M4.1 视频 / M4.4a 3D）：视频写 .mp4 / .webm，3D 只写 .glb，
    // 其余仍写 .png 并写生成参数 tEXt。旧结果没有该字段时按 image 处理。
    const mediaType = result?.mediaType === 'video'
      ? 'video'
      : result?.mediaType === 'mesh3d'
        ? 'mesh3d'
        : result?.mediaType === 'spatial3dgs'
          ? 'spatial3dgs'
          : 'image'
    const extension = mediaType === 'video'
      ? (result?.ext === 'webm' ? 'webm' : 'mp4')
      : mediaType === 'mesh3d'
        ? (['glb', 'obj', 'stl'].includes(String(result?.ext || '').toLowerCase())
            ? String(result.ext).toLowerCase()
            : 'glb')
        : mediaType === 'spatial3dgs'
          ? (String(result?.ext || '').toLowerCase() === 'ply' ? 'ply' : 'spz')
          : 'png'
    // 协议 v2：binary 模式的产物已由 JobQueue 下载到临时文件（tempPath），
    // 这里优先读文件；读失败/旧远端仍走 image_b64 兼容分支。
    // 3D 的字节与统计已在 preflightMeshResults 里读过一次，直接复用，不重复读盘。
    const meshEntry = mediaType === 'mesh3d' ? meshPayloads.get(resultIndex) : null
    const spatialEntry = mediaType === 'spatial3dgs' ? spatialPayloads.get(resultIndex) : null
    let buffer = meshEntry ? meshEntry.buffer : spatialEntry ? spatialEntry.buffer : null
    if (!buffer && typeof result?.tempPath === 'string' && result.tempPath) {
      try {
        buffer = await readFile(result.tempPath)
      } catch {
        buffer = null
      }
    }
    if (!buffer) {
      const b64 = typeof result?.image_b64 === 'string'
        ? result.image_b64
        : typeof result?.video_b64 === 'string'
          ? result.video_b64
          : typeof result?.glb_b64 === 'string'
            ? result.glb_b64
            : typeof result?.spz_b64 === 'string'
              ? result.spz_b64
              : typeof result?.ply_b64 === 'string'
                ? result.ply_b64
                : typeof result?.mesh_b64 === 'string'
                  ? result.mesh_b64
                  : ''
      if (!b64) continue
      buffer = Buffer.from(b64, 'base64')
    }
    if (buffer.length === 0) continue

    const width = mediaType === 'image' ? (result.width ?? job.params.width) : (result.width ?? null)
    const height = mediaType === 'image' ? (result.height ?? job.params.height) : (result.height ?? null)
    const seed = result.seed ?? job.params.seed

    // 阶段十五 Phase A3：落盘前把生成参数写进 PNG tEXt，图片单独离开工作区（拖入导入、
    // 交付到仓库）时也能回填原参数。写入是增强能力，任何异常都退回原始 buffer，绝不让
    // 出图失败。视频没有 tEXt 容器，跳过这一步。
    let storable = buffer
    if (mediaType === 'image') {
      try {
        storable = writeGenerationMeta(buffer, {
          prompt: job.params.prompt,
          negativePrompt: job.params.negativePrompt ?? '',
          presetId: job.presetId,
          width,
          height,
          steps: job.params.steps,
          cfg: job.params.cfg,
          seed,
          jobId: job.id,
          createdAt: job.createdAt ?? null,
          lora: job.params.lora ?? null,
        })
      } catch {}
    }

    // 通道结果（GPU 后处理算子）：结果带合法 channel 时写 `<role>.png`，不占 01/02 序号。
    // 非法 channel 值按普通图片处理（旧链路行为不变，不让一条脏结果毁掉整批产物）。
    const channelRole =
      mediaType === 'image' && WORKSHOP.channels.roles.includes(result?.channel) ? result.channel : null

    // 远端返回的 name 只用于展示，不参与路径拼接：避免 `../` 之类写出输出目录。
    let file
    if (channelRole) {
      file = channelFileName(channelRole, 'png', usedChannelFiles)
    } else {
      numbered += 1
      file = `${String(numbered).padStart(2, '0')}.${extension}`
    }
    const absoluteImagePath = join(absoluteDir, file)
    await writeFileAtomic(absoluteImagePath, storable)
    // OBJ 交付必须带上 MTL 与贴图拆包文件，否则引擎里只有一坨无材质几何。
    // extraFiles 的路径由后处理报告给出，只接受同目录文件名（不含分隔符）。
    const extraFiles = []
    if (mediaType === 'mesh3d' && Array.isArray(result?.extraFiles) && result.extraFiles.length > 0) {
      for (const entry of result.extraFiles.slice(0, 12)) {
        const name = typeof entry?.name === 'string' ? entry.name : ''
        const sourcePath = typeof entry?.tempPath === 'string' ? entry.tempPath : ''
        if (!name || name !== basename(name) || !sourcePath) continue
        const bytes = await readFile(sourcePath).catch(() => null)
        if (!bytes || bytes.length === 0) continue
        await writeFileAtomic(join(absoluteDir, name), bytes)
        extraFiles.push(name)
      }
    }
    if (
      mediaType === 'image' &&
      !channelRole &&
      typeof result?.attribution_gz_b64 === 'string' &&
      result.attribution_gz_b64.length > 0
    ) {
      try {
        const attrBytes = Buffer.from(result.attribution_gz_b64, 'base64')
        if (attrBytes.length > 0) {
          await writeFileAtomic(sidecarPathFor(absoluteImagePath), attrBytes)
        }
      } catch {}
    }
    if (
      mediaType === 'image' &&
      !channelRole &&
      Array.isArray(result?.latentsPaths) &&
      result.latentsPaths.length > 0
    ) {
      const latentsDir = join(absoluteDir, 'attribution-latents')
      const stem = basename(file, extname(file))
      let ensured = false
      for (const srcPath of result.latentsPaths.slice(0, 4)) {
        if (typeof srcPath !== 'string' || !srcPath.toLowerCase().endsWith('.latents.bin')) continue
        try {
          const bytes = await readFile(srcPath)
          if (bytes.length === 0) continue
          if (!ensured) {
            await mkdir(latentsDir, { recursive: true })
            ensured = true
          }
          const stepMatch = /\.step(\d+)\.latents\.bin$/i.exec(basename(srcPath))
          const suffix = stepMatch ? `.step${stepMatch[1].padStart(3, '0')}.latents.bin` : '.step000.latents.bin'
          await writeFileAtomic(join(latentsDir, `${stem}${suffix}`), bytes)
          await rm(srcPath, { force: true }).catch(() => {})
        } catch {}
      }
    }

    const relative = toRelative(ctx, absoluteImagePath)
    if (channelRole) {
      channels.push({
        file,
        role: channelRole,
        label: channelLabelOf(result?.channelLabel, channelRole),
        format: 'png',
        width,
        height,
        bytes: storable.length,
      })
      // 第一个通道结果同时进 images[]：画廊 / 胶片条仍只占一张卡，其余通道只进 channels[]。
      if (channels.length === 1 && images.length === 0) {
        images.push({
          file,
          path: relative,
          mediaType: 'image',
          url: fileUrl(ctx, relative),
          width,
          height,
          seed,
          seconds: result.seconds ?? null,
          duration: null,
        })
        records.push({
          file,
          mediaType: 'image',
          seed,
          seconds: result.seconds ?? null,
          width,
          height,
          prompt: job.params.prompt,
          negativePrompt: job.params.negativePrompt ?? '',
        })
      }
      // 通道文件不参与 saveTo 工作区交付：后处理产物整目录留在 outputs/ 内，由导出 ZIP 交付。
      continue
    }

    images.push({
      file,
      path: relative,
      mediaType,
      url: fileUrl(ctx, relative),
      width,
      height,
      seed,
      seconds: result.seconds ?? null,
      duration: mediaType === 'video' ? (result.duration ?? null) : null,
      // 3D 产物的网格统计（M4.4a）：读取端不解析 GLB 即可显示顶点 / 三角面 / 材质数。
      ...(meshEntry ? { mesh: meshEntry.stats } : {}),
      ...(spatialEntry ? { spatial3dgs: spatialEntry.stats } : {}),
      ...(extraFiles.length ? { files: extraFiles } : {}),
      ...(result?.hiresFix && typeof result.hiresFix === 'object'
        ? { hiresFix: structuredClone(result.hiresFix) }
        : {}),
    })
    records.push({
      file,
      mediaType,
      seed,
      seconds: result.seconds ?? null,
      width,
      height,
      ...(mediaType === 'video' ? { duration: result.duration ?? null } : {}),
      ...(meshEntry ? { mesh: meshEntry.stats } : {}),
      ...(spatialEntry ? { spatial3dgs: spatialEntry.stats } : {}),
      ...(extraFiles.length ? { files: extraFiles } : {}),
      ...(result?.hiresFix && typeof result.hiresFix === 'object'
        ? { hiresFix: structuredClone(result.hiresFix) }
        : {}),
      prompt: job.params.prompt,
      negativePrompt: job.params.negativePrompt ?? '',
      ...(Number.isInteger(result?.effectiveSteps) ? { effectiveSteps: result.effectiveSteps } : {}),
      ...(result?.control ? { controlEnd: result.controlEnd, controlEndRequested: result.controlEndRequested } : {}),
    })

    // 工作区交付：与归档图片同样的原子写（同目录临时文件 + rename），
    // 多张时按 -01/-02 追加序号，并再次通过 resolveWorkspaceWritePath 校验落点安全。
    if (delivery?.ok) {
      const deliveredRelative = deliveredName(delivery.relative, images.length - 1, deliveryTotal)
      const deliveredCheck = await resolveWorkspaceWritePath(ctx, deliveredRelative)
      if (!deliveredCheck.ok) {
        throw Object.assign(new Error(deliveredCheck.message), { code: deliveredCheck.code })
      }
      await mkdir(dirname(deliveredCheck.absolute), { recursive: true })
      await writeFileAtomic(deliveredCheck.absolute, storable)
      deliveredPaths.push(deliveredCheck.relative)
    }
  }

  // 媒体类型：一个任务只产出一类媒体——视频任务整批 1 段视频、3D 任务 1 个 `.glb`，
  // 图片任务保持 image（旧数据零迁移）。
  const primaryMediaType = results.some((result) => result?.mediaType === 'mesh3d')
    ? 'mesh3d'
    : results.some((result) => result?.mediaType === 'spatial3dgs')
      ? 'spatial3dgs'
      : results.some((result) => result?.mediaType === 'video')
        ? 'video'
        : 'image'
  const meta = {
    version: 1,
    mediaType: primaryMediaType,
    jobId: job.id,
    presetId: job.presetId,
    modelId: job.modelId ?? null,
    // 出处：真正执行本次任务的算力来源与设备。旧产物没有这两个字段，读取端按 null 处理。
    provider: PROVIDER_IDS.includes(job.provider) ? job.provider : null,
    device: typeof job.device === 'string' && job.device.trim() ? job.device.trim() : null,
    deviceCount: Number.isFinite(job.deviceCount) ? job.deviceCount : null,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt ?? new Date().toISOString(),
    params: job.params,
    images: records,
  }
  if (job.params?.photoRetouch && typeof job.params.photoRetouch === 'object') {
    const source = job.params.photoRetouch
    const id = typeof source.id === 'string' ? source.id.trim().slice(0, 160) : ''
    if (id) {
      meta.photoRetouch = {
        source: source.source === 'ys-atlas' ? 'ys-atlas' : 'photo-retouch',
        id,
        title: typeof source.title === 'string' ? source.title.trim().slice(0, 160) : '',
        category: typeof source.category === 'string' ? source.category.trim().slice(0, 40) : '',
      }
    }
  }
  // 精度档（Q-04）：只有显式选择过的任务才写入；旧产物没有这些字段，读取端按 null 处理。
  // 不把完整的 variant pipeline 写进 meta，只保留用户可复现/可追溯的公开标识。
  if (job.variantId) {
    meta.variantId = String(job.variantId)
    meta.precision = typeof job.precision === 'string' ? job.precision : null
    meta.downloadGb = Number.isFinite(Number(job.downloadGb)) ? Number(job.downloadGb) : null
    meta.quantizationScheme = typeof job.quantizationScheme === 'string' ? job.quantizationScheme : null
  }
  if (job.runtimePlan) {
    meta.generationTier = job.runtimePlan.generationTier
    meta.runtimePlan = runtimePlanIdentity(job.runtimePlan)
    meta.execution = {
      runtime: structuredClone(job.runtimePlan.runtime),
      components: structuredClone(job.runtimePlan.components),
      files: job.runtimePlan.files.map(({ assetId, key, path, bytes }) => ({ assetId, ...(key ? { key } : {}), ...(path ? { path } : {}), bytes })),
      sampling: structuredClone(job.runtimePlan.sampling),
      environment: job.executionEnvironment ?? null,
      compatibilityOnly: job.runtimePlan.compatibilityOnly,
      uncertainties: structuredClone(job.runtimePlan.uncertainties),
    }
  }
  if (job.params?.hiresFix && typeof job.params.hiresFix === 'object') {
    const primary = results.find((result) => result?.hiresFix && typeof result.hiresFix === 'object')
    meta.hiresFix = primary?.hiresFix
      ? structuredClone(primary.hiresFix)
      : structuredClone(job.params.hiresFix)
  }
  const effectiveControl = results.find((result) => result?.control === true && Number.isFinite(result.controlEnd))
  if (effectiveControl && job.params.control) {
    job.params.control = { ...job.params.control, requestedEnd: effectiveControl.controlEndRequested, end: effectiveControl.controlEnd }
  }
  // 实际执行报告（ADR-2）：记录真正落地的引擎 / 精度 / offload / 是否降级。
  // 只写 Worker 回报的归一化对象，缺省不伪造；旧产物读取端按 null 处理。
  const executionReport = results.find((item) => item?.executionReport && typeof item.executionReport === 'object')
    ?.executionReport
  if (executionReport) meta.executionReport = structuredClone(executionReport)
  // 交付路径写进 meta：历史条目与「复现同一组图」时可以知道文件也落在工作区哪里。
  if (deliveredPaths.length) meta.deliveredPaths = [...deliveredPaths]
  // 通道清单（GPU 后处理算子）：有通道时才写；没有该字段的旧产物读取端按空数组处理。
  if (channels.length) meta.channels = channels
  // 图生 3D（M4.4a）：模型 / 目标面数 / 是否贴图写进 meta（网格统计在 images[].mesh），
  // 作品库与舞台不必再解析 `.glb` 就能显示「Hunyuan3D 2mini · 40k 面 · 白模」。
  if (primaryMediaType === 'mesh3d') {
    meta.mesh3d = {
      model: typeof job.mesh3dModel === 'string' && job.mesh3dModel
        ? job.mesh3dModel
        : (typeof job.presetId === 'string' ? job.presetId : null),
      targetFaces: Number.isFinite(job.mesh3dTargetFaces) ? job.mesh3dTargetFaces : null,
      texture: job.mesh3dTexture === true,
      // 分辨率档位与随机种子参与远端采样器初始化，必须与产物一起留存才谈得上复现。
      resolution: Number.isFinite(job.mesh3dResolution) ? job.mesh3dResolution : null,
      seed: Number.isInteger(job.mesh3dSeed) ? job.mesh3dSeed : null,
    }
    // 游戏级交付后处理（Phase 1.3）：记下前后面数与减面后端，读取端能直接显示
    // 「原 X 面 → 新 Y 面」，不必比对两个作品的网格统计。
    if (job.mesh3dOptimize && typeof job.mesh3dOptimize === 'object') {
      meta.mesh3dOptimize = structuredClone(job.mesh3dOptimize)
    }
  }
  if (primaryMediaType === 'spatial3dgs') {
    meta.spatial3dgs = {
      model: typeof job.spatial3dgsModel === 'string' && job.spatial3dgsModel
        ? job.spatial3dgsModel
        : (typeof job.presetId === 'string' ? job.presetId : null),
      format: job.spatial3dgsFormat === 'ply' ? 'ply' : 'spz',
    }
  }
  // 图生图（M3）：产物记录参考图出处与重绘强度，便于画廊回看「这张是从哪张图重绘的」。
  // 纯 image（前端上传）来源没有工作区路径，sourceImage 记 null；扩图（Phase B）的
  // image 来源会带客户端给的 sourcePath，因此同样能溯源。
  // 局部重绘再记 inpaint=true：meta 是「本目录已完成」的提交标记，复现时不必再解析 params。
  // 版本树（阶段十三）：rootImage 记录根作品路径，O(1) 归组整棵树；父作品 meta 有就继承，
  // 旧父作品（无 rootImage）按 sourceImage 链回溯 ≤8 层，读不到 meta 时退回来源图本身。
  // 上传来源没有可归组的根，sourceImage / rootImage 都显式写 null，客户端不必猜字段是否存在。
  if (job.params?.reference) {
    const sourceImage =
      typeof job.params.reference.sourcePath === 'string' ? job.params.reference.sourcePath : null
    meta.sourceImage = sourceImage
    meta.rootImage = sourceImage ? await resolveRootImage(ctx, sourceImage) : null
    meta.strength = job.params.reference.strength
    if (job.params.reference.mask) meta.inpaint = true
  }
  // SDXL ControlNet Union（Phase 1）：控制图落盘为同目录 `control.png/jpg`，meta 只记路径与可复现参数，base64 永不进 meta。
  // `sourcePath` 仅用于作品血缘展示；上传画布来源时为 null。
  if (job.params?.control) {
    const control = job.params.control
    let controlImagePath = outputImagePathOf(job.control?.imagePath ?? control.imagePath)
    let controlBytes = null
    if (typeof job.control?.imageB64 === 'string' && job.control.imageB64) {
      controlBytes = Buffer.from(job.control.imageB64, 'base64')
    } else if (controlImagePath) {
      const found = await resolveOutputPath(ctx, controlImagePath).catch(() => null)
      if (found) controlBytes = await readFile(found.absolute).catch(() => null)
    }
    if (controlBytes && controlBytes.length > 0) {
      const isJpeg = controlBytes.length >= 3
        && controlBytes[0] === 0xff && controlBytes[1] === 0xd8 && controlBytes[2] === 0xff
      const controlFile = isJpeg ? 'control.jpg' : 'control.png'
      await writeFileAtomic(join(absoluteDir, controlFile), controlBytes)
      controlImagePath = toRelative(ctx, join(absoluteDir, controlFile))
    }
    meta.control = {
      mode: typeof control.mode === 'string' ? control.mode : '',
      strength: Number.isFinite(Number(control.strength)) ? Number(control.strength) : null,
      end: Number.isFinite(Number(control.end)) ? Number(control.end) : null,
      ...(Number.isFinite(control.requestedEnd) ? { requestedEnd: control.requestedEnd } : {}),
      invert: control.invert === true,
      ...(controlImagePath ? { imagePath: controlImagePath } : {}),
      ...(typeof control.poseId === 'string' && control.poseId.trim() ? { poseId: control.poseId.trim() } : {}),
      ...(typeof control.poseName === 'string' && control.poseName.trim() ? { poseName: control.poseName.trim() } : {}),
      ...(typeof control.poseAngle === 'string' && control.poseAngle.trim() ? { poseAngle: control.poseAngle.trim() } : {}),
      ...(typeof control.poseGroupKey === 'string' && control.poseGroupKey.trim() ? { poseGroupKey: control.poseGroupKey.trim() } : {}),
      ...(['loose', 'balanced', 'strict'].includes(control.adherence) ? { adherence: control.adherence } : {}),
    }
    if (typeof job.control?.sourcePath === 'string' && job.control.sourcePath) {
      meta.control.sourcePath = job.control.sourcePath
    }
  }
  // 阶段十五 Phase B：高清放大 / 扩图的派生类型标记。
  //  - upscale：记录倍数与源图尺寸，versionPanel 可显示「高清放大 ×2」而不用再解码图片；
  //  - outpaint：扩图在远端是普通局部重绘（meta.inpaint 仍按蒙版逻辑为 true），另记标记
  //    供版本树区分「扩图」与「涂抹重绘」；outpaintContent 记录原图在画布里的内容框
  //    （归一化 0~1），「对比原图」拉帘按它把原图放回真实位置。
  //    旧产物没有这些字段，读取端按 false / null 处理。
  const tool = job.tool ?? 'generate'
  if (tool === 'upscale') {
    const primary = results.find((result) => typeof result?.image_b64 === 'string' || typeof result?.tempPath === 'string') ?? results[0] ?? {}
    const numberOr = (value, fallback) =>
      typeof value === 'number' && Number.isFinite(value) ? value : fallback
    meta.upscale = true
    meta.upscaleScale = numberOr(primary.scale, UPSCALE.factor)
    meta.upscaleSource = {
      width: numberOr(primary.sourceWidth, null),
      height: numberOr(primary.sourceHeight, null),
    }
  }
  if (tool === 'outpaint') {
    meta.outpaint = true
    // 落盘前再归一一次：meta 是历史接口的源头，不能让脏对象绕过校验进产物；
    // 旧客户端 / 没带内容框的请求显式写 null，客户端不必判断字段是否存在。
    const content = normalizeOutpaintContent(job.params?.reference?.outpaintContent)
    meta.outpaintContent = content.ok ? content.value : null
  }
  // 资产工坊 GPU 后处理算子（M4.2）：工具 id 用契约 WORKSHOP.tools 的写法
  // （remove-bg 产物的工具 id 是 cutout，pbr 保持 pbr），并补 workshop 标记；
  // 读取端与 /api/workshop/save 的本机算子产物共用同一套解析。
  const workshopTool = tool === 'remove-bg'
    ? 'cutout'
    : tool === 'pbr'
      ? 'pbr'
      : tool === 'depth'
        ? 'depth-fx'
        : tool === 'relight'
          ? 'relight'
          : null
  if (workshopTool) {
    meta.workshop = true
    meta.workshopTool = workshopTool
    if (workshopTool === 'relight' && job.params?.workshop?.params
      && typeof job.params.workshop.params === 'object') {
      meta.workshopParams = { ...job.params.workshop.params }
    }
  }
  // 阶段十五 Phase C1：模型原生参考生图的产物记录参考图来源数组（工作区相对路径），
  // 用于溯源；这类产物不折叠进参考图版本树（sourceImage / rootImage 保持 null，每张候选图
  // 各自为根），因此这里只写 referenceSources 与显式 source=ai，不碰版本链字段。
  // 旧产物 / 纯文生图没有该字段，读取端按 null 处理。
  const referenceSources = Array.isArray(job.references)
    ? job.references.filter((value) => typeof value === 'string' && value.trim() !== '')
    : []
  if (referenceSources.length) {
    meta.source = 'ai'
    meta.referenceSources = [...referenceSources]
  }
  const metaAbsolute = join(absoluteDir, 'meta.json')
  await writeFileAtomic(metaAbsolute, JSON.stringify(meta, null, 2), { encoding: 'utf8' })

  return {
    dir: `${outputDirName(ctx)}/${dirName}`,
    metaFile: toRelative(ctx, metaAbsolute),
    images,
    deliveredPaths,
  }
}

/**
 * 读取单个产物目录，归一成 HistoryItem；目录没有可展示的有效记录时返回 null。
 *
 * 有效记录 = 有 meta.json，且至少一张 meta 中登记的图片文件实际存在
 * （图片可能已被用户在画廊里删除）。历史分页的 offset 只统计有效记录。
 *
 * 导出给 `lib/routes/import.js` 复用：导入路由落盘后要返回与 /history 完全同形的条目，
 * 不能维护第二套字段拼装（否则 source / url / absolute 之类容易漂移）。
 */
export async function readHistoryItem(ctx, root, name, memo = null, options = {}) {
  const absoluteDir = join(root, name)
  let meta
  try {
    meta = JSON.parse(await readFile(join(absoluteDir, 'meta.json'), 'utf8'))
  } catch {
    return null
  }
  // 尾帧续写的参考帧只是推理素材，不是作品：默认从历史 / 版本树扫描里整条跳过。
  // 导入路由读取回执时显式传 includeHidden，才能拿到与 /history 同形的条目。
  if (meta?.hidden === true && options.includeHidden !== true) return null
  const resolvedDir = resolve(absoluteDir)
  const rawImages = Array.isArray(meta?.images) ? meta.images : []
  const isMultiImage = rawImages.length > 1
  const directoryPerception = normalizeWorkshopPerceptionTag(meta?.workshopPerception)
  const perceptionByFile =
    meta?.workshopPerceptions && typeof meta.workshopPerceptions === 'object' && !Array.isArray(meta.workshopPerceptions)
      ? meta.workshopPerceptions
      : null
  const images = (
    await Promise.all(
      rawImages
        .filter((image) => image && image.file)
        .map(async (image) => {
          const targetAbsolute = resolve(resolvedDir, String(image.file ?? ''))
          if (!isWithin(resolvedDir, targetAbsolute)) return null
          const relative = toRelative(ctx, targetAbsolute)
          // 图片可能已被用户在画廊里删除；meta 里还留着记录，这里按实际文件过滤。
          const exists = await stat(targetAbsolute).then(
            (info) => info.isFile(),
            () => false,
          )
          if (!exists) return null
          const fileTag = perceptionByFile ? normalizeWorkshopPerceptionTag(perceptionByFile[image.file]) : null
          const imageMediaType = image.mediaType === 'video'
            ? 'video'
            : image.mediaType === 'mesh3d'
              ? 'mesh3d'
              : image.mediaType === 'spatial3dgs'
                ? 'spatial3dgs'
                : 'image'
          return {
            file: image.file,
            path: relative,
            mediaType: imageMediaType,
            // 绝对路径给「复制文件路径」用：客户端拿不到工作区根目录。
            absolute: targetAbsolute,
            url: fileUrl(ctx, relative),
            width: image.width ?? null,
            height: image.height ?? null,
            seed: image.seed ?? null,
            seconds: image.seconds ?? null,
            duration: image.mediaType === 'video' && Number.isFinite(image.duration) ? image.duration : null,
            // 3D 产物的网格统计（M4.4a）：来源是落盘时写入的 meta，脏数据按 null。
            mesh: imageMediaType === 'mesh3d' ? normalizeMeshStats(image.mesh) : null,
            spatial3dgs: imageMediaType === 'spatial3dgs' ? normalizeSpatial3dgsStats(image.spatial3dgs) : null,
            previewUrl: (imageMediaType === 'mesh3d' || imageMediaType === 'spatial3dgs')
              && await stat(join(resolvedDir, 'preview.png')).then((info) => info.isFile(), () => false)
              ? fileUrl(ctx, toRelative(ctx, join(resolvedDir, 'preview.png'))) : null,
            workshopPerception: fileTag || (!isMultiImage ? directoryPerception : null),
          }
        }),
    )
  ).filter(Boolean)
  if (images.length === 0) return null

  // 版本树字段（阶段十三）：sourceImage / rootImage / inpaint / strength 恒存在，缺省分别是 null / null / false / null。
  // 阶段十五 Phase B 追加 upscale / upscaleScale / outpaint：旧 meta 没有这些字段时自动是
  // false / null / false，客户端不必判断字段是否存在，也不需要迁移旧数据。
  // 新 meta 直接透传 rootImage；0.12 及以前的旧 meta 没有该字段，尽力按 sourceImage 链回溯到根
  // （≤8 层），回溯不到时退回 sourceImage 本身，前端不必自己再拼跨分页的链。
  const sourceImage = outputImagePathOf(meta.sourceImage)
  const rootImage =
    outputImagePathOf(meta.rootImage) ?? (sourceImage ? await resolveRootImage(ctx, sourceImage, { memo }) : null)
  // 工坊场景化引导（M4.2c）：根作品的原生提示词与预设 id 作为场景先验。
  // 两个字段恒存在（旧产物 / 导入图为 null），客户端不必判断字段是否存在；
  // 只读、不参与重现逻辑，`params.prompt` 的既有语义完全不变。
  const rootContext = await resolveRootContext(ctx, rootImage, memo)
  // 扩图内容框：meta 可能被手改 / 来自更早版本，读取时再归一一次；非法或缺失一律 null。
  const outpaintContent = normalizeOutpaintContent(meta?.outpaintContent)

  // 原生参考生图的参考图来源数组（阶段十五 Phase C1）：字段恒存在——有来源时是
  // `outputs/` 内路径数组，旧产物与纯文生图为 null。meta 可能被手改，读取时逐项
  // 过 `outputImagePathOf` 归一，非法项直接丢弃（全部非法时按 null 处理）。
  const referenceSources = Array.isArray(meta.referenceSources)
    ? meta.referenceSources.map(outputImagePathOf).filter(Boolean)
    : []
  const photoRetouch = meta.photoRetouch && typeof meta.photoRetouch === 'object' && !Array.isArray(meta.photoRetouch)
    && typeof meta.photoRetouch.id === 'string' && meta.photoRetouch.id.trim()
    ? {
        source: meta.photoRetouch.source === 'ys-atlas' ? 'ys-atlas' : 'photo-retouch',
        id: meta.photoRetouch.id.trim().slice(0, 160),
        title: typeof meta.photoRetouch.title === 'string' ? meta.photoRetouch.title.trim().slice(0, 160) : '',
        category: typeof meta.photoRetouch.category === 'string' ? meta.photoRetouch.category.trim().slice(0, 40) : '',
      }
    : null
  // 资产工坊（M4.2）：本机确定性算子产物与 GPU 后处理算子产物共用同一套字段。
  //  - workshop：是否工坊产物（旧产物 false）；
  //  - workshopTool：工具 id，必须命中契约白名单才透传（手改 meta 的脏值按 null）；
  //  - workshopParams：本机算子参数快照，只保留普通对象；
  //  - channels：复合资产包的附属通道，恒为数组，非法项逐项丢弃。
  const workshopTool = WORKSHOP.tools.includes(meta.workshopTool) ? meta.workshopTool : null
  const workshopParams =
    meta.workshopParams && typeof meta.workshopParams === 'object' && !Array.isArray(meta.workshopParams)
      ? meta.workshopParams
      : null
  const legacyRelightParams = meta.params?.workshop?.tool === 'relight'
    && meta.params.workshop.params && typeof meta.params.workshop.params === 'object'
    && !Array.isArray(meta.params.workshop.params)
    ? meta.params.workshop.params
    : null
  if (!workshopParams && legacyRelightParams) {
    // Old/cloud task outputs keep their param snapshot nested under params.workshop;
    // expose the light pose through the same workshopParams field used by saved assets.
    meta.workshopParams = legacyRelightParams
  }
  const resolvedWorkshopParams = workshopParams || legacyRelightParams || null
  const channels = await readChannels(ctx, resolvedDir, meta)
  // 感知打标（Phase 2.5）：单图作品沿用 item.workshopPerception，多图批次按 image.workshopPerception
  // 各自独立（item 级置 null 避免同批图片串用）。版本不匹配 / 字段非法一律返回 null。
  const workshopPerception = !isMultiImage
    ? (images[0]?.workshopPerception ?? directoryPerception)
    : null
  return {
    jobId: meta.jobId ?? name,
    dir: `${memo?.dirPrefix || outputDirName(ctx)}/${name}`,
    createdAt: meta.createdAt ?? null,
    finishedAt: meta.finishedAt ?? null,
    presetId: meta.presetId ?? null,
    ...(meta.runtimePlan ? { generationTier: meta.generationTier ?? null, runtimePlan: runtimePlanIdentity(meta.runtimePlan) } : {}),
    executionReport: meta.executionReport && typeof meta.executionReport === 'object'
      ? structuredClone(meta.executionReport)
      : null,
    // 精度档：旧产物没有该字段时为 null；客户端据此显示「轻量 Q4」等角标。
    variantId: typeof meta.variantId === 'string' && meta.variantId ? meta.variantId : null,
    precision: typeof meta.precision === 'string' && meta.precision ? meta.precision : null,
    downloadGb: Number.isFinite(Number(meta.downloadGb)) ? Number(meta.downloadGb) : null,
    quantizationScheme:
      typeof meta.quantizationScheme === 'string' && meta.quantizationScheme
        ? meta.quantizationScheme
        : null,
    // 出处：旧产物没有 provider / device，显示端按未知处理；不猜测、不伪造。
    provider: PROVIDER_IDS.includes(meta.provider) ? meta.provider : null,
    device: typeof meta.device === 'string' && meta.device.trim() ? meta.device.trim() : null,
    deviceCount: Number.isFinite(meta.deviceCount) ? meta.deviceCount : null,
    // 来源（阶段十五 Phase A3）：导入作品标记 import，生成作品一律 ai。
    // 旧 meta 没有 source 字段时按 ai，客户端据此显示「导入」角标。
    source: meta.source === 'import' ? 'import' : 'ai',
    // 资产类型（Plan §五.1）：旧 meta / 图片产物缺省回落 image；视频与 3D 按 meta.mediaType。
    mediaType:
      meta.mediaType === 'video' || meta.mediaType === 'mesh3d' || meta.mediaType === 'spatial3dgs'
        ? meta.mediaType
        : 'image',
    // 3D 模型信息（M4.4a）：字段恒存在语义——非 3D 产物与旧数据都是 null，客户端不必猜。
    mesh3d: meta.mediaType === 'mesh3d' ? normalizeMeshInfo(meta.mesh3d) : null,
    spatial3dgs: meta.mediaType === 'spatial3dgs' ? normalizeSpatial3dgsInfo(meta.spatial3dgs) : null,
    // 游戏级交付后处理报告（Phase 1.3）：只有做过后处理的 3D 作品才非 null。
    mesh3dOptimize: meta.mediaType === 'mesh3d' ? normalizeMeshOptimizeInfo(meta.mesh3dOptimize) : null,
    // 客户端「带回参数」与舞台提示词需要完整参数；只回显 prompt 会让历史图无法复现。
    params: meta.params ?? null,
    prompt: meta.params?.prompt ?? '',
    photoRetouch,
    images,
    sourceImage,
    rootImage,
    // 根作品先验（M4.2c）：只读溯源字段，供工坊感知层判断场景；不影响参数重现。
    rootPrompt: rootContext.prompt,
    rootPresetId: rootContext.presetId,
    inpaint: meta.inpaint === true,
    // 高清放大：倍数只在 meta 里是有限数字时透传，否则 null（旧数据即 null）。
    upscale: meta.upscale === true,
    upscaleScale:
      typeof meta.upscaleScale === 'number' && Number.isFinite(meta.upscaleScale) ? meta.upscaleScale : null,
    outpaint: meta.outpaint === true,
    // 扩图内容框（原图在画布里的归一化矩形）：恒存在，合法对象或 null（旧产物 / 脏数据）。
    outpaintContent: outpaintContent.ok ? outpaintContent.value : null,
    strength: typeof meta.strength === 'number' && Number.isFinite(meta.strength) ? meta.strength : null,
    // ControlNet 参数（Phase 1）：字段恒存在，合法对象或 null（旧产物 / 纯文生图）。
    control: (() => {
      if (!meta.control || typeof meta.control !== 'object' || Array.isArray(meta.control)) return null
      if (!LIMITS.control.modes.includes(meta.control.mode)) return null
      const imagePath = outputImagePathOf(meta.control.imagePath)
      return {
        mode: meta.control.mode,
        strength: Number.isFinite(Number(meta.control.strength)) ? Number(meta.control.strength) : null,
        end: Number.isFinite(Number(meta.control.end)) ? Number(meta.control.end) : null,
        invert: meta.control.invert === true,
        sourcePath: outputImagePathOf(meta.control.sourcePath),
        imagePath,
        imageUrl: imagePath ? fileUrl(ctx, imagePath) : null,
        poseId: typeof meta.control.poseId === 'string' && meta.control.poseId.trim() ? meta.control.poseId.trim() : null,
        poseName: typeof meta.control.poseName === 'string' && meta.control.poseName.trim() ? meta.control.poseName.trim() : null,
        poseAngle: typeof meta.control.poseAngle === 'string' && meta.control.poseAngle.trim() ? meta.control.poseAngle.trim() : null,
        poseGroupKey: typeof meta.control.poseGroupKey === 'string' && meta.control.poseGroupKey.trim() ? meta.control.poseGroupKey.trim() : null,
        adherence: ['loose', 'balanced', 'strict'].includes(meta.control.adherence) ? meta.control.adherence : null,
      }
    })(),
    // 原生参考生图的参考图来源数组（Phase C1）：恒存在，路径数组或 null（旧产物 / 纯文生图）。
    referenceSources: referenceSources.length > 0 ? referenceSources : null,
    // 资产工坊（M4.2）：字段恒存在；旧产物分别是 false / null / null / []。
    workshop: meta.workshop === true,
    workshopTool,
    workshopParams: resolvedWorkshopParams,
    channels,
    workshopPerception,
    // 隐藏参考帧（尾帧续写自动抽取的素材）：恒为布尔；/history 扫描已整条排除，
    // 只有导入回执会带出 true，客户端据此把条目当作参考素材而不是作品。
    hidden: meta.hidden === true,
  }
}

/** 分页参数的默认值与边界（与 Host 路由共用契约，避免两套钳制口径）。 */
function normalizeHistoryPage(limitOrOptions, maybeOffset) {
  const options = limitOrOptions && typeof limitOrOptions === 'object' ? limitOrOptions : null
  const rawLimit = options ? options.limit : limitOrOptions
  const rawOffset = options ? options.offset : maybeOffset
  const limitNumber = Number(rawLimit)
  const offsetNumber = Number(rawOffset)
  return {
    limit: Number.isFinite(limitNumber)
      ? Math.max(0, Math.min(LIMITS.history.maxLimit, Math.round(limitNumber)))
      : LIMITS.history.defaultLimit,
    offset: Number.isFinite(offsetNumber) ? Math.max(0, Math.round(offsetNumber)) : 0,
  }
}

/**
 * 扫描历史产物（按目录名倒序 = 时间倒序，支持分页）。
 *
 * 兼容两种调用签名：
 *  - `scanHistory(ctx, limit)`：旧签名，等价于 `{ limit }`；
 *  - `scanHistory(ctx, { limit, offset })`：分页，`offset` 跳过最近的 offset 条有效记录。
 *
 * 只读取有效记录（有 meta.json 且至少 1 张现存图片）；`hasMore` 用一个额外有效记录判断，
 * 不改变 `items` 的元素结构。limit=0 时只判断 hasMore、不返回记录。
 *
 * @param {object} ctx 宿主上下文
 * @param {number|{ limit?: number, offset?: number }} [limitOrOptions]
 * @param {number} [maybeOffset] 旧签名可选的 offset
 * @returns {Promise<{ items: object[], hasMore: boolean }>}
 */
const HISTORY_SCAN_BATCH = 16

export async function scanHistory(ctx, limitOrOptions = LIMITS.history.defaultLimit, maybeOffset = 0) {
  const { limit, offset } = normalizeHistoryPage(limitOrOptions, maybeOffset)

  const root = outputRoot(ctx)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return { items: [], hasMore: false }
  }

  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse()

  const items = []
  const memo = { metas: new Map(), roots: new Map(), contexts: new Map(), dirPrefix: outputDirName(ctx) }
  let validSeen = 0
  let hasMore = false
  for (let start = 0; start < dirs.length && !hasMore; start += HISTORY_SCAN_BATCH) {
    const batch = dirs.slice(start, start + HISTORY_SCAN_BATCH)
    const resolved = await Promise.all(batch.map((name) => readHistoryItem(ctx, root, name, memo)))
    for (const item of resolved) {
      if (!item) continue
      validSeen += 1
      // offset 按「有效记录」计数，跳过被删空或缺失 meta 的目录不会挤掉真实记录。
      if (validSeen <= offset) continue
      if (items.length >= limit) {
        hasMore = true
        break
      }
      items.push(item)
    }
  }
  return { items, hasMore }
}

/** 版本树分页参数：默认取契约 `LIMITS.history.pageSize`（100），钳制到 1..maxLimit。 */
function normalizeTreeLimit(limit) {
  const number = Number(limit)
  if (!Number.isFinite(number)) return LIMITS.history.pageSize
  return Math.max(1, Math.min(LIMITS.history.maxLimit, Math.round(number)))
}

/**
 * 扫描全部有效历史记录（不早停），供 `/history/tree` 按根过滤。
 *
 * 与 scanHistory 共用 readHistoryItem 和同一份 meta / root 缓存，顺序也与 /history 完全一致
 * （目录名倒序 = 时间倒序）。版本树必须看到全部分页才能判断 hasMore，因此这里不做早停。
 */
async function listHistoryItems(ctx) {
  const root = outputRoot(ctx)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }

  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse()

  const memo = { metas: new Map(), roots: new Map(), contexts: new Map(), dirPrefix: outputDirName(ctx) }
  const items = []
  for (let start = 0; start < dirs.length; start += HISTORY_SCAN_BATCH) {
    const batch = dirs.slice(start, start + HISTORY_SCAN_BATCH)
    const resolved = await Promise.all(batch.map((name) => readHistoryItem(ctx, root, name, memo)))
    for (const item of resolved) {
      if (item) items.push(item)
    }
  }
  return items
}

/**
 * 按根作品路径扫描整棵版本树（跨 /history 分页）。
 *
 * 命中规则（.tmp/plan/INTERFACES.md §3.3）：条目的任一图片路径等于 root，或条目记录的
 * `rootImage` 等于 root；根节点自身通过「图片路径等于 root」命中。结果与 /history 同形，
 * 按目录名倒序；`hasMore` 表示该树还有更早的条目（limit 上限见 LIMITS.history）。
 *
 * root 为空/越界的 400 由 HTTP 路由转成 `invalid_request`；这里只做归一与防御性校验。
 *
 * @param {object} ctx 宿主上下文
 * @param {{ root?: string, limit?: number }} [options]
 * @returns {Promise<{ ok: true, root: string, items: object[], hasMore: boolean }
 *   | { ok: false, code: 'invalid_request', message: string }>}
 */
export async function scanHistoryTree(ctx, { root: requestedRoot, limit } = {}) {
  const root = outputImagePathOf(requestedRoot)
  if (!root) {
    return { ok: false, code: 'invalid_request', message: 'root 必须是 outputs/ 内的作品路径' }
  }
  const pageLimit = normalizeTreeLimit(limit)
  const treeItems = (await listHistoryItems(ctx)).filter(
    (item) => item.rootImage === root || item.images.some((image) => image.path === root),
  )
  return { ok: true, root, items: treeItems.slice(0, pageLimit), hasMore: treeItems.length > pageLimit }
}

