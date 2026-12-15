/**
 * 壳层 ABI 与热更新边界常量（纯常量模块，不依赖 Electron）。
 *
 * 规则（docs/plans/HOT_AND_COLD_UPDATE_PLAN.md §1.2）：
 *  - `SHELL_ABI` 是单调递增正整数；凡改动 `electron/**`、`build/**`、`electron-builder.yml`、
 *    `package.json` 依赖/Electron 版本或 `extraResources`（local-gpu），必须递增 `SHELL_ABI`
 *    并走 `v*` 冷更新通道发布；
 *  - 纯业务变更（`dist/web/**`、`server/**`、`shared/**`、`models/**`、`worker/**`、`mcp/**`）
 *    在同 `SHELL_ABI` 下走 `hot-v*` 独立热更新通道。
 */

/** 当前壳层 ABI 版本；每次不兼容壳层变更时单调递增。 */
export const SHELL_ABI = 1

/** 默认热更新清单托管地址（Cloudflare Pages，国内直连）。 */
export const DEFAULT_HOT_MANIFEST_URL = 'https://aigc-studio-8rj.pages.dev/updates/hot-manifest.json'

/** 默认热更新包下载地址前缀（GitHub 独立 Tag Release，不污染 releases/latest）。 */
export const GITHUB_HOT_RELEASE_BASE = 'https://github.com/nanxfu/aigc-studio/releases/download'

/** 热更新清单大小上限（与 LATEST_YML_MAX_BYTES 一致：64 KiB）。 */
export const HOT_MANIFEST_MAX_BYTES = 64 * 1024

/** 热更新压缩包大小上限（64 MiB，正常业务包约 3~10 MiB）。 */
export const HOT_BUNDLE_MAX_BYTES = 64 * 1024 * 1024

/** 热更新解压后体积与文件数安全上限（防压缩炸弹）。 */
export const HOT_BUNDLE_EXTRACT_MAX_BYTES = 256 * 1024 * 1024
export const HOT_BUNDLE_EXTRACT_MAX_FILES = 10_000

/** 热更新包内包含的目录与顶层文件白名单。 */
export const HOT_BUNDLE_ROOT_DIRS = Object.freeze([
  'dist/web',
  'server',
  'shared',
  'models',
  'worker',
  'mcp',
])
export const HOT_BUNDLE_ROOT_FILES = Object.freeze(['package.json'])

/** 热更新 Git Tag 正则约束：hot-v<major>.<minor>.<patch>[-prerelease]。 */
export const HOT_TAG_PATTERN = /^hot-v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/

/** 冷更新层精确路径与目录前缀（供 tools/check-shell-abi.mjs 门禁判断）。 */
export const COLD_LAYER_EXACT_PATHS = Object.freeze([
  'electron-builder.yml',
  'tools/prepare-local-gpu-engine.mjs',
])
export const COLD_LAYER_PREFIXES = Object.freeze(['electron/', 'build/', 'licenses/'])
export const COLD_PACKAGE_FIELDS = Object.freeze([
  'dependencies',
  'optionalDependencies',
  'main',
  'engines',
  'overrides',
])

/**
 * 判断热更包的 ABI 范围是否兼容当前壳层。
 *
 * @param {unknown} minShellAbi
 * @param {unknown} maxShellAbi
 * @param {number} [currentShellAbi=SHELL_ABI]
 * @returns {boolean}
 */
export function isShellAbiCompatible(minShellAbi, maxShellAbi, currentShellAbi = SHELL_ABI) {
  if (!Number.isInteger(minShellAbi) || !Number.isInteger(maxShellAbi)) return false
  if (!Number.isInteger(currentShellAbi) || currentShellAbi < 1) return false
  if (minShellAbi < 1 || maxShellAbi < minShellAbi) return false
  return currentShellAbi >= minShellAbi && currentShellAbi <= maxShellAbi
}
