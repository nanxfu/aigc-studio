/**
 * 3D 网格纯 CPU 游戏级交付后处理 Host 服务封装。
 *
 * 通过子进程调用 `worker/mesh_postprocess.py --json`，将作品目录下的 `.glb`/`.obj`
 * 做清理、目标面数减面（mobile 5K / standard 15K / high 30K）与 Y-up 底面归零导出，
 * 产物落盘在源模型同目录并返回结构化面数与包围盒指标。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, dirname, extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { resolveOutputPath } from './paths.js'

const execFileAsync = promisify(execFile)
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT_PATH = join(ROOT, 'worker', 'mesh_postprocess.py')

export const MESH3D_OPTIMIZE_PRESETS = Object.freeze(['mobile', 'standard', 'high'])
const SUPPORTED_EXTS = new Set(['.glb', '.obj', '.gltf'])
const DEFAULT_TIMEOUT_MS = 120_000

/** 选择可用的 Python 解释器：优先仓库 `.venv`，其次环境变量与系统 PATH。 */
export function resolveMeshPythonBin(env = process.env) {
  if (typeof env?.AIGC_PYTHON_BIN === 'string' && env.AIGC_PYTHON_BIN.trim()) {
    return env.AIGC_PYTHON_BIN.trim()
  }
  const venvWin = join(ROOT, '.venv', 'Scripts', 'python.exe')
  if (existsSync(venvWin)) return venvWin
  const venvUnix = join(ROOT, '.venv', 'bin', 'python')
  if (existsSync(venvUnix)) return venvUnix
  return 'python'
}

function fail(code, message) {
  return { ok: false, code, message }
}

/**
 * 优化工作区 outputs/ 内的 3D 模型文件。
 *
 * @param {object} ctx 宿主上下文（提供 workspace）
 * @param {{
 *   path?: string,
 *   preset?: 'mobile'|'standard'|'high',
 *   targetFaces?: number,
 *   normalizePivot?: boolean,
 *   normalizeScale?: boolean,
 *   upAxis?: 'y'|'z',
 *   keepSmallComponents?: boolean,
 * }} body
 * @param {{ pythonBin?: string, timeoutMs?: number }} [options]
 */
export async function optimizeMesh3dWork(ctx, body, options = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('invalid_body', '请求体必须是 JSON 对象')
  }
  const requested = typeof body.path === 'string' ? body.path.trim() : ''
  if (!requested) return fail('invalid_request', 'path 不能为空')

  const preset = typeof body.preset === 'string' && body.preset.trim() ? body.preset.trim() : 'standard'
  if (!MESH3D_OPTIMIZE_PRESETS.includes(preset)) {
    return fail('invalid_request', `preset 必须是 ${MESH3D_OPTIMIZE_PRESETS.join(' / ')} 之一`)
  }

  let targetFaces = null
  if (body.targetFaces !== undefined && body.targetFaces !== null && body.targetFaces !== '') {
    const num = Number(body.targetFaces)
    if (!Number.isInteger(num) || num < 100 || num > 500_000) {
      return fail('invalid_request', 'targetFaces 必须是 100–500000 之间的整数')
    }
    targetFaces = num
  }

  const upAxis = body.upAxis === 'z' ? 'z' : 'y'
  const requestedExt = extname(requested).toLowerCase()
  if (!SUPPORTED_EXTS.has(requestedExt)) {
    return fail('invalid_request', `仅支持 ${[...SUPPORTED_EXTS].join(' / ')} 格式的 3D 模型`)
  }

  const resolvedAbsolute = await resolveOutputPath(ctx, requested)
  if (!resolvedAbsolute) return fail('invalid_path', '源文件不存在或超出 outputs/ 允许范围')

  const ext = extname(resolvedAbsolute).toLowerCase()

  const stem = basename(resolvedAbsolute, ext)
  const suffix = targetFaces ? `${preset}-${targetFaces}` : preset
  const outAbsolute = join(dirname(resolvedAbsolute), `${stem}-${suffix}${ext}`)
  const outRelative = relative(ctx.workspace, outAbsolute).replace(/\\/g, '/')

  const args = [
    SCRIPT_PATH,
    '--input', resolvedAbsolute,
    '--output', outAbsolute,
    '--preset', preset,
    '--up-axis', upAxis,
    '--json',
  ]
  if (targetFaces !== null) args.push('--target-faces', String(targetFaces))
  if (body.normalizePivot === false) args.push('--no-normalize-pivot')
  if (body.normalizeScale === true) args.push('--normalize-scale')
  if (body.keepSmallComponents === true) args.push('--keep-small-components')

  const pythonBin = options.pythonBin || resolveMeshPythonBin()
  const timeout = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS

  try {
    const { stdout } = await execFileAsync(pythonBin, args, {
      cwd: ROOT,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    })
    const payload = JSON.parse(String(stdout || '').trim())
    if (!payload || payload.ok !== true) {
      return fail('mesh3d_optimize_failed', String(payload?.error || '3D 网格优化失败'))
    }
    return {
      ok: true,
      outputPath: outRelative,
      report: payload,
    }
  } catch (error) {
    const rawStdout = typeof error?.stdout === 'string' ? error.stdout.trim() : ''
    if (rawStdout) {
      try {
        const parsed = JSON.parse(rawStdout)
        if (parsed && parsed.ok === false && parsed.error) {
          return fail('mesh3d_optimize_failed', String(parsed.error))
        }
      } catch {}
    }
    return fail('mesh3d_optimize_failed', String(error?.message || error || '3D 网格优化失败'))
  }
}
