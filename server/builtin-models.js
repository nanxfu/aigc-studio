/**
 * 随包内置模型定位、智能默认存储目录与后台预热磁盘门禁（纯 Node 工具模块）。
 *
 * 设计约束：
 *  - 随包只读内置资产位于 `AIGC_STUDIO_BUNDLED_MODELS_DIR`（打包态为
 *    `<installDir>/resources/builtin-models/`），按子目录分类：
 *    `preview/`（TAE）、`onnx/`（端侧工具 ONNX）、`semantic/<profile>/`（语义检索 + 预建向量）；
 *  - 绝不允许写入或删除内置目录里的只读文件；
 *  - 默认可写模型目录优先避开 C 盘系统目录：便携版优先用便携程序旁 `models/`，
 *    非系统受保护目录的安装版（例如 `D:\AIGC Studio`）优先用 `<installDir>/data/models/`，
 *    否则回退到 `<appData>/models/`；
 *  - 策略 B 后台静默预热默认要求目标盘剩余可用空间 >= 10 GiB。
 */

import { accessSync, constants, existsSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { join, parse, resolve } from 'node:path'

/** 后台静默预热默认磁盘剩余空间门禁（10 GiB）。 */
export const WARMUP_MIN_FREE_BYTES = 10 * 1024 * 1024 * 1024

/** 构建期随包内置的端侧 ONNX 模型 id（单源引用 `shared/local-models.js`）。 */
export const BUILTIN_ONNX_MODEL_IDS = Object.freeze([
  'da3-small-int8',
  'realesrgan-x2plus-fp16',
  'mobileclip-s0-fp16',
  'rmbg-1.4-q8',
])

/** 构建期随包内置的步进预览解码器文件名（单源引用 `shared/models.local-gpu.generated.js`）。 */
export const BUILTIN_PREVIEW_TAE_FILES = Object.freeze([
  'taesdxl.safetensors',
  'taef1.safetensors',
  'taef2.safetensors',
])

/** 构建期随包内置的默认多语语义检索模型档位。 */
export const BUILTIN_SEMANTIC_PROFILE = 'multilingual-e5-small'

/** 解析只读随包内置模型根目录；未配置时返回空串。 */
export function resolveBundledModelsDir(env = process.env, explicitDir = '') {
  const explicit = typeof explicitDir === 'string' ? explicitDir.trim() : ''
  if (explicit) return resolve(explicit)
  const fromEnv = typeof env?.AIGC_STUDIO_BUNDLED_MODELS_DIR === 'string'
    ? env.AIGC_STUDIO_BUNDLED_MODELS_DIR.trim()
    : ''
  return fromEnv ? resolve(fromEnv) : ''
}

/** 定位随包内置文件；仅当文件真实存在时返回绝对路径，否则返回空串。 */
export function resolveBundledAssetPath(segments = [], { env = process.env, bundledDir = '' } = {}) {
  const root = resolveBundledModelsDir(env, bundledDir)
  if (!root || !Array.isArray(segments) || segments.length === 0) return ''
  const parts = segments.flatMap((seg) => String(seg || '').split(/[\\/]+/)).filter(Boolean)
  if (parts.length === 0 || parts.some((part) => part === '..')) return ''
  const candidate = resolve(root, ...parts)
  if (!candidate.toLowerCase().startsWith(root.toLowerCase())) return ''
  return existsSync(candidate) ? candidate : ''
}

/** 判断路径是否位于 Windows / macOS 受保护的系统安装目录。 */
export function isSystemProtectedPath(targetPath) {
  const normalized = String(targetPath || '').trim().replaceAll('/', '\\').toLowerCase()
  if (!normalized) return true
  if (/^[a-z]:\\(program files|program files \(x86\)|windows|programdata)(\\|$)/i.test(normalized)) {
    return true
  }
  if (/^\/(applications|usr|bin|sbin|system|library)(\/|$)/i.test(String(targetPath || '').trim())) {
    return true
  }
  return false
}

function defaultWritableProbe(dir) {
  let current = resolve(String(dir || ''))
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(current)) {
      try {
        accessSync(current, constants.W_OK)
        return true
      } catch {
        return false
      }
    }
    const parent = resolve(current, '..')
    if (parent === current) break
    current = parent
  }
  return false
}

/**
 * 为尚未手动配置 `localModelsDir` 的用户选择更合理的默认模型目录：
 *  1. 便携版（`PORTABLE_EXECUTABLE_DIR`）且目录可写 → `<portableDir>/models`；
 *  2. 打包安装版且安装目录不在系统受保护路径（如 `D:\AIGC Studio`）且可写 → `<installDir>/data/models`；
 *  3. 其余情况回退 `<appConfigRoot>/models`。
 */
export function defaultSmartModelsDir({
  appConfigRoot = '',
  env = process.env,
  bundledDir = '',
  isWritable = defaultWritableProbe,
} = {}) {
  const fallback = appConfigRoot ? join(resolve(appConfigRoot), 'models') : ''
  const portableRaw = typeof env?.PORTABLE_EXECUTABLE_DIR === 'string'
    ? env.PORTABLE_EXECUTABLE_DIR.trim()
    : ''
  if (portableRaw) {
    const portableRoot = resolve(portableRaw)
    if (!isSystemProtectedPath(portableRoot) && isWritable(portableRoot)) {
      return join(portableRoot, 'models')
    }
  }
  const bundled = resolveBundledModelsDir(env, bundledDir)
  if (bundled) {
    // `<installDir>/resources/builtin-models` → 上溯两级定位安装根目录
    const installRoot = resolve(bundled, '..', '..')
    const rootDrive = parse(installRoot).root
    if (
      installRoot
      && installRoot !== rootDrive
      && !isSystemProtectedPath(installRoot)
      && isWritable(installRoot)
    ) {
      return join(installRoot, 'data', 'models')
    }
  }
  return fallback
}

/** 探测目标路径所在磁盘的可用空间（向上回溯首个已存在父目录）。 */
export async function probeDiskFreeBytes(targetPath, statfsFn = statfs) {
  if (!targetPath || typeof statfsFn !== 'function') {
    return { ok: false, freeBytes: 0, totalBytes: 0 }
  }
  let current = resolve(String(targetPath))
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      const info = await statfsFn(current)
      const bsize = Number(info?.bsize) || 0
      const bavail = Number(info?.bavail)
      const blocks = Number(info?.blocks)
      if (!Number.isFinite(bavail) || bsize <= 0) {
        return { ok: false, freeBytes: 0, totalBytes: 0 }
      }
      return {
        ok: true,
        freeBytes: Math.max(0, Math.floor(bavail * bsize)),
        totalBytes: Number.isFinite(blocks) ? Math.max(0, Math.floor(blocks * bsize)) : 0,
      }
    } catch (error) {
      const parent = resolve(current, '..')
      if (error?.code !== 'ENOENT' || parent === current) {
        return { ok: false, freeBytes: 0, totalBytes: 0 }
      }
      current = parent
    }
  }
  return { ok: false, freeBytes: 0, totalBytes: 0 }
}

/** 判断目标目录所在盘剩余空间是否满足后台预热门禁（默认 >= 10 GiB）。 */
export async function hasSufficientWarmupDisk(
  targetPath,
  { minFreeBytes = WARMUP_MIN_FREE_BYTES, statfsFn = statfs } = {},
) {
  const info = await probeDiskFreeBytes(targetPath, statfsFn)
  if (!info.ok) return { allowed: false, ...info, minFreeBytes }
  return {
    allowed: info.freeBytes >= minFreeBytes,
    ...info,
    minFreeBytes,
  }
}
