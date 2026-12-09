/**
 * 3D 网格纯 CPU 游戏级交付后处理 Host 服务（Phase 1.3 / M4.4b）。
 *
 * 通过子进程调用 `worker/mesh_postprocess.py --json`，把工作区 `outputs/` 内一个已登记的
 * `.glb` 作品做清理、目标面数减面（手游 5K / 常规 15K / 高模 30K）与 Y-up 底面归零，
 * 产出**一个新的派生作品**（独立目录 + meta.json + 版本树溯源），而不是往源作品目录里塞文件。
 *
 * 为什么走 `saveJobOutput` 而不是直接写盘：
 *  - 作品库 / 历史 / 版本树只认「目录里有 meta.json」的归档；直接写进源目录的新文件不在
 *    `meta.images[]` 里，既不会出现在画廊，也会让 `meta` 与实际文件不一致；
 *  - 复用 `saveJobOutput` 后 `sourceImage` / `rootImage` 自动指向源作品，前后面数对比、
 *    「以源图重新生成」等既有交互零改动即可用；
 *  - GLB 容器校验（`inspectGlb`）由落盘前的 preflight 统一执行，截断产物不会变成作品。
 *
 * 交付到工作区（`saveTo`）同样走 `saveJobOutput` 的既有交付逻辑，语义与其他产物一致。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { MESH3D } from '../shared/contract.js'
import { normalizeSaveTo, outputRoot, resolveOutputPath } from './paths.js'
import { readHistoryItem, saveJobOutput } from './output.js'

const execFileAsync = promisify(execFile)
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT_PATH = join(ROOT, 'worker', 'mesh_postprocess.py')

/** 后处理档位（顺序即界面按钮顺序，契约唯一来源是 `MESH3D.optimize`）。 */
export const MESH3D_OPTIMIZE_PRESETS = MESH3D.optimize.presets
const SUPPORTED_EXTS = new Set(MESH3D.optimize.extensions)
const OUTPUT_FORMATS = new Set(MESH3D.optimize.formats.map((item) => item.id))
const DEFAULT_TIMEOUT_MS = MESH3D.optimize.timeoutMs
/** 失败时保留的 stderr 尾部长度：足够看清 Python traceback 的关键行，又不会撑爆日志。 */
const STDERR_TAIL_CHARS = 600
/** `saveJobOutput` 可能抛出的、已登记的错误码（其余按 mesh3d_optimize_failed 归类）。 */
const PASS_THROUGH_ERROR_CODES = new Set(['mesh3d_invalid', 'invalid_path'])

/**
 * Python 解释器的候选顺序：环境变量 > 仓库 `.venv` > 系统 PATH。
 *
 * 只给出偏好顺序，不代表都可用：`.venv` 存在但没装 trimesh 是常见状态，
 * 真正的可用性由 `pickMeshPythonBin` 探测决定。
 */
export function candidateMeshPythonBins(env = process.env) {
  const candidates = []
  if (typeof env?.AIGC_PYTHON_BIN === 'string' && env.AIGC_PYTHON_BIN.trim()) {
    candidates.push(env.AIGC_PYTHON_BIN.trim())
  }
  const venvWin = join(ROOT, '.venv', 'Scripts', 'python.exe')
  if (existsSync(venvWin)) candidates.push(venvWin)
  const venvUnix = join(ROOT, '.venv', 'bin', 'python')
  if (existsSync(venvUnix)) candidates.push(venvUnix)
  candidates.push('python')
  return candidates
}

/**
 * 首选解释器（不探测）：仅表示「默认会用哪个」。
 *
 * 调用方若要真正跑后处理，请用 `pickMeshPythonBin` —— 它会把「存在但缺依赖」
 * 的候选跳过，避免把一次可用操作变成一条 Python traceback。
 */
export function resolveMeshPythonBin(env = process.env) {
  return candidateMeshPythonBins(env)[0]
}

/**
 * 探测候选解释器能否 `import trimesh, numpy`，返回第一个可用的。
 *
 * 为什么要探测而不是信任路径：仓库 `.venv` 常常是空的或只装了 ruff（本仓库即是），
 * 而系统 Python 装了 trimesh；按路径硬优先级会让本机明明能跑的后处理直接失败。
 * 探测结果按候选列表缓存：每次请求都 spawn 三个解释器纯属浪费。
 *
 * @returns {Promise<{ bin: string|null, hasTrimesh: boolean }>}
 *   `bin` 为 null 表示所有候选都没有 trimesh；此时用首选路径原样返回给调用方构造报错文案。
 */
let meshPythonProbeCache = null

export async function pickMeshPythonBin(env = process.env, { probeTimeoutMs = 20_000 } = {}) {
  const candidates = candidateMeshPythonBins(env)
  const cacheKey = candidates.join('\0')
  if (meshPythonProbeCache?.key === cacheKey) return meshPythonProbeCache.value
  let value = { bin: null, hasTrimesh: false }
  for (const candidate of candidates) {
    try {
      await execFileAsync(candidate, ['-c', 'import numpy, trimesh'], {
        timeout: probeTimeoutMs,
        windowsHide: true,
      })
      value = { bin: candidate, hasTrimesh: true }
      break
    } catch {
      // 解释器不存在或缺少依赖：继续试下一个候选。
    }
  }
  meshPythonProbeCache = { key: cacheKey, value }
  return value
}

/** 清空探测缓存（测试与「用户刚装完依赖」场景用）。 */
export function resetMeshPythonProbeCache() {
  meshPythonProbeCache = null
}

function fail(code, message) {
  return { ok: false, code, message }
}

/** 校验并归一后处理的数值档位；非法值给出可执行的文案而不是静默回退。 */
function resolveRequest(body) {
  const preset = typeof body.preset === 'string' && body.preset.trim() ? body.preset.trim() : 'standard'
  if (!MESH3D_OPTIMIZE_PRESETS.includes(preset)) {
    return { ok: false, code: 'invalid_request', message: `preset 必须是 ${MESH3D_OPTIMIZE_PRESETS.join(' / ')} 之一` }
  }
  let targetFaces = null
  if (body.targetFaces !== undefined && body.targetFaces !== null && body.targetFaces !== '') {
    const num = Number(body.targetFaces)
    const { min, max } = MESH3D.optimize.targetFaces
    if (!Number.isInteger(num) || num < min || num > max) {
      return { ok: false, code: 'invalid_request', message: `targetFaces 必须是 ${min}–${max} 之间的整数` }
    }
    targetFaces = num
  }
  const upAxis = body.upAxis === 'z' ? 'z' : 'y'
  const format = typeof body.format === 'string' && body.format.trim() ? body.format.trim() : 'glb'
  if (!OUTPUT_FORMATS.has(format)) {
    return { ok: false, code: 'invalid_request', message: `format 必须是 ${[...OUTPUT_FORMATS].join(' / ')} 之一` }
  }
  const packSpec = MESH3D.optimize.formats.find((item) => item.id === format)
  // STL 只有几何：勾了贴图拆包也只会在产物里落一张空说明，直接拒绝更清楚。
  const texturePack = body.texturePack === true && packSpec?.texture === true
  return {
    ok: true,
    preset,
    targetFaces,
    upAxis,
    format,
    texturePack,
    normalizePivot: body.normalizePivot !== false,
    normalizeScale: body.normalizeScale === true,
    keepSmallComponents: body.keepSmallComponents === true,
  }
}

/** 只透传下游真正需要的报告字段：不把 input/output 绝对路径写进 meta。 */
function normalizeReport(payload) {
  const bounds = (value) => (Array.isArray(value) && value.length === 3
    ? value.map((item) => (Number.isFinite(Number(item)) ? Number(item) : 0))
    : null)
  return {
    preset: String(payload.preset ?? ''),
    targetFaces: Number(payload.target_faces) || null,
    originalFaces: Number(payload.original_faces) || 0,
    finalFaces: Number(payload.final_faces) || 0,
    originalVertices: Number(payload.original_vertices) || 0,
    finalVertices: Number(payload.final_vertices) || 0,
    removedComponents: Number(payload.removed_components) || 0,
    decimated: payload.decimated === true,
    normalizedPivot: payload.normalized_pivot === true,
    normalizedScale: payload.normalized_scale === true,
    upAxis: payload.up_axis === 'z' ? 'z' : 'y',
    backend: String(payload.backend ?? 'none'),
    // 包围盒给界面「底面是否真的归零」一个可验证的读数，不必再解析一遍 GLB。
    boundsMin: bounds(payload.bounds_min),
    boundsMax: bounds(payload.bounds_max),
    outputFormat: payload.output_format === 'obj' || payload.output_format === 'stl' ? payload.output_format : 'glb',
    // 贴图真值：以「产物里是否真有 UV / 贴图」为准，不继承源 meta。
    textureInput: payload.texture_input === true,
    texturePreserved: payload.texture_preserved === true,
    textureFiles: Array.isArray(payload.texture_files)
      ? payload.texture_files.filter((item) => typeof item === 'string').slice(0, 8)
      : [],
    decimationSkipped: typeof payload.decimation_skipped === 'string' ? payload.decimation_skipped : '',
  }
}

/**
 * 优化工作区 `outputs/` 内的一个 3D 作品，产出派生作品。
 *
 * @param {object} ctx 宿主上下文（提供 workingDirectory）
 * @param {{
 *   path?: string,
 *   preset?: 'mobile'|'standard'|'high',
 *   targetFaces?: number,
 *   normalizePivot?: boolean,
 *   normalizeScale?: boolean,
 *   upAxis?: 'y'|'z',
 *   keepSmallComponents?: boolean,
 *   saveTo?: string,
 * }} body
 * @param {{ pythonBin?: string, timeoutMs?: number, tempRoot?: string }} [options]
 * @returns {Promise<{ ok: true, entry: { image: object, item: object }, report: object }
 *   | { ok: false, code: string, message: string }>}
 */
export async function optimizeMesh3dWork(ctx, body, options = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('invalid_body', '请求体必须是 JSON 对象')
  }
  const requested = typeof body.path === 'string' ? body.path.trim() : ''
  if (!requested) return fail('invalid_request', 'path 不能为空')

  const spec = resolveRequest(body)
  if (!spec.ok) return spec

  if (!SUPPORTED_EXTS.has(extname(requested).toLowerCase())) {
    return fail('invalid_request', `仅支持 ${[...SUPPORTED_EXTS].join(' / ')} 格式的 3D 模型`)
  }

  const source = await resolveOutputPath(ctx, requested).catch(() => null)
  if (!source) return fail('invalid_path', '源文件不存在或超出 outputs/ 允许范围')

  // 源作品必须是已登记的 3D 归档：这样才有 meta 可继承（模型 id / 是否带贴图），
  // 派生产物的版本树也才挂得对。普通图片与手放的模型文件在这里就拒绝。
  const sourceMeta = await readFile(join(dirname(source.absolute), 'meta.json'), 'utf8')
    .then((text) => JSON.parse(text))
    .catch(() => null)
  const sourceFile = basename(source.absolute)
  if (sourceMeta?.mediaType !== 'mesh3d'
    || !(Array.isArray(sourceMeta.images) && sourceMeta.images.some((image) => image?.file === sourceFile))) {
    return fail('invalid_request', '该文件不是已保存的 3D 作品')
  }

  let saveTo = null
  if (body.saveTo !== undefined && body.saveTo !== null && body.saveTo !== '') {
    const normalized = normalizeSaveTo(body.saveTo, { defaultExtension: 'glb' })
    if (!normalized.ok) return normalized
    saveTo = normalized.relative
  }

  const pythonBin = options.pythonBin || (await pickMeshPythonBin()).bin
  if (!pythonBin) {
    return fail(
      'mesh3d_optimize_failed',
      '本机没有可用的 Python 3D 依赖：请执行 `python -m pip install trimesh numpy`（可选 pymeshlab 提升减面质量）后重试',
    )
  }
  const timeout = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS
  const tempRoot = options.tempRoot || tmpdir()
  const tempDir = await mkdtemp(join(tempRoot, 'aigc-mesh-opt-'))
  // 交付格式决定产物扩展名：`.glb` 单文件内嵌贴图，`.obj` 可带 MTL + 贴图拆包，`.stl` 只有几何。
  const outputExt = MESH3D.optimize.formats.find((item) => item.id === spec.format).ext
  const tempOut = join(tempDir, `optimized${outputExt}`)

  let report
  try {
    const args = [
      SCRIPT_PATH,
      '--input', source.absolute,
      '--output', tempOut,
      '--preset', spec.preset,
      '--up-axis', spec.upAxis,
      '--format', spec.format,
      '--json',
    ]
    if (spec.targetFaces !== null) args.push('--target-faces', String(spec.targetFaces))
    if (spec.texturePack) args.push('--texture-pack')
    if (!spec.normalizePivot) args.push('--no-normalize-pivot')
    if (spec.normalizeScale) args.push('--normalize-scale')
    if (spec.keepSmallComponents) args.push('--keep-small-components')

    let stdout = ''
    try {
      const result = await execFileAsync(pythonBin, args, {
        cwd: ROOT,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      })
      stdout = String(result.stdout ?? '').trim()
    } catch (error) {
      // 子进程失败时 stdout 仍可能是脚本自己输出的 `{ok:false}` JSON；优先用它给出的原因。
      const raw = typeof error?.stdout === 'string' ? error.stdout.trim() : ''
      const parsed = raw ? safeParse(raw) : null
      if (parsed && parsed.ok === false && parsed.error) {
        return fail('mesh3d_optimize_failed', String(parsed.error))
      }
      if (error?.killed || error?.signal || error?.code === 'ETIMEDOUT') {
        return fail('mesh3d_optimize_failed', `3D 网格优化超时（${Math.round(timeout / 1000)} 秒）`)
      }
      if (error?.code === 'ENOENT') {
        return fail('mesh3d_optimize_failed', `找不到 Python 解释器：${pythonBin}`)
      }
      const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
      return fail(
        'mesh3d_optimize_failed',
        stderr ? stderr.slice(-STDERR_TAIL_CHARS) : String(error?.message || '3D 网格优化失败'),
      )
    }

    const payload = safeParse(stdout)
    if (!payload || payload.ok !== true) {
      return fail('mesh3d_optimize_failed', String(payload?.error || '3D 网格优化失败'))
    }
    report = normalizeReport(payload)

    // 交付产物可能带 MTL 与贴图拆包文件：全部走同一次落盘，避免出现「OBJ 落盘了但贴图没跟上」。
    // 脚本用 __STEM__ 占位 MTL 名（最终文件名由归档规则决定），这里按主文件 stem 绑定，
    // 并把 OBJ 里的 mtllib 引用同步改写成真实文件名。
    const archivedStem = '01'
    const extraFiles = []
    for (const rawName of [...(report.textureFiles || []), ...(payload.companions || [])]) {
      if (typeof rawName !== 'string') continue
      const sourceName = rawName
      const name = sourceName.replace('__STEM__', archivedStem)
      if (name !== basename(name)) continue
      const tempPath = join(tempDir, sourceName)
      if (existsSync(tempPath)) extraFiles.push({ name, tempPath })
    }
    if (spec.format === 'obj' && extraFiles.some((entry) => entry.name.endsWith('.mtl'))) {
      const objText = await readFile(tempOut, 'utf8')
      await writeFile(tempOut, objText.replaceAll('__STEM__', archivedStem), 'utf8')
    }
    const saved = await saveJobOutput(ctx, buildDerivedJob(source, spec, sourceMeta, report, saveTo), [
      {
        tempPath: tempOut,
        mediaType: 'mesh3d',
        ext: spec.format,
        // 统计口径：GLB 走容器解析（preflightMeshResults），OBJ / STL 直接用后处理报告的读数。
        meshStats: {
          vertices: report.finalVertices,
          triangles: report.finalFaces,
          materials: report.texturePreserved ? 1 : 0,
          hasTexture: report.texturePreserved,
          pbrChannels: report.textureFiles.map((name) => name.replace(/\.png$/i, '')),
        },
        extraFiles,
      },
    ])
    const dirName = String(saved.dir).split('/').pop()
    const item = await readHistoryItem(ctx, outputRoot(ctx), dirName)
    if (!item || !item.images?.length) {
      return fail('internal_error', '3D 优化已落盘但读取历史条目失败')
    }
    return { ok: true, entry: { image: item.images[0], item }, report }
  } catch (error) {
    const code = PASS_THROUGH_ERROR_CODES.has(error?.code) ? error.code : 'mesh3d_optimize_failed'
    return fail(code, String(error?.message || error || '3D 网格优化失败'))
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

function safeParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * 构造交给 `saveJobOutput` 的伪任务对象。
 *
 * 字段与远端图生 3D 任务同形（`tool: 'mesh3d'` + `params.reference.sourcePath`），
 * 这样 `meta.mediaType` / `meta.mesh3d` / `sourceImage` / `rootImage` 全部由既有分支
 * 自动写对，不需要为后处理另造一套 meta 格式。
 */
function buildDerivedJob(source, spec, sourceMeta, report, saveTo) {
  const now = new Date().toISOString()
  const model = typeof sourceMeta?.mesh3d?.model === 'string' && sourceMeta.mesh3d.model
    ? sourceMeta.mesh3d.model
    : 'mesh3d-optimize'
  const targetFaces = spec.targetFaces ?? MESH3D.optimize.presetFaces[spec.preset] ?? null
  // 贴图真值取产物：OBJ + 拆包、或 GLB 仍带 UV/贴图时为 true；STL 恒为 false。
  const texture = report.texturePreserved === true
  return {
    id: `local-mesh3d-optimize-${randomBytes(4).toString('hex')}`,
    tool: 'mesh3d',
    mediaType: 'mesh3d',
    presetId: model,
    modelId: model,
    provider: null,
    device: '纯 CPU 后处理',
    createdAt: now,
    finishedAt: now,
    params: {
      prompt: '',
      negativePrompt: '',
      // 3D 产物没有像素尺寸，与远端图生 3D 保持同一套 null 语义。
      width: null,
      height: null,
      steps: 0,
      cfg: 0,
      seed: 0,
      count: 1,
      targetFaces,
      texture,
      resolution: Number.isFinite(Number(sourceMeta?.mesh3d?.resolution))
        ? Number(sourceMeta.mesh3d.resolution)
        : null,
      reference: { sourcePath: source.relative },
    },
    mesh3dModel: model,
    mesh3dTargetFaces: targetFaces,
    mesh3dTexture: texture,
    // 种子沿用源作品：后处理不重新采样，换一个种子会让「从同一张图生成的模型」对不上。
    mesh3dSeed: Number.isInteger(sourceMeta?.mesh3d?.seed) ? sourceMeta.mesh3d.seed : null,
    mesh3dResolution: Number.isFinite(Number(sourceMeta?.mesh3d?.resolution))
      ? Number(sourceMeta.mesh3d.resolution)
      : null,
    // 后处理报告单独记一份：读取端能直接显示「原 X 面 → 新 Y 面 / 减面后端」，
    // 不必比对两个作品的网格统计。
    mesh3dOptimize: report,
    saveTo,
  }
}
