/**
 * 一键导出诊断包（纯 Node 模块，不依赖 Electron API，便于离线单测）。
 *
 * 目标：即使本地服务崩溃、前端白屏或跨设备排障，也能把分散在 `<dataDir>` 与 `<workspace>`
 * 的壳层日志、Host 日志、近期性能账本、硬件与会话快照以及远端 Worker 日志打包成单个脱敏 ZIP。
 */

import { readFile } from 'node:fs/promises'
import os from 'node:os'
import { isAbsolute, join } from 'node:path'

import { createZip } from '../server/bundle.js'
import { redactLogText } from '../server/redact.js'

const MAX_RECENT_TRACE_LINES = 120
const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024

/** 无害的高频/底层渲染噪声（ResizeObserver 规范副产物、ORT WebGPU 常规 EP 分配提示，避免刷爆或误报为 ERROR）。 */
const RENDERER_NOISE_RE =
  /ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)|\[W:onnxruntime:[^\]]*VerifyEachNodeIsAssignedToAnEp\]/i

/** 掩掉日志或路径里的本机用户名目录，避免诊断包暴露系统账号名。 */
const WIN_USER_HOME_RE = /[A-Za-z]:\\Users\\[^\\\s"'<>:]+/g
const POSIX_USER_HOME_RE = /\/(?:Users|home)\/[^/\s"'<>:]+/g

function redactDiagnosticsText(text) {
  return redactLogText(text)
    .replace(WIN_USER_HOME_RE, '<HOME>')
    .replace(POSIX_USER_HOME_RE, '<HOME>')
}

/**
 * 判断渲染进程 console-message 是否需要写入 electron.log。
 *
 * - 始终过滤 ResizeObserver 高频无害噪声；
 * - 开发态 / 冒烟态保留全部非噪声消息；
 * - 生产打包态只保留 warning / error（Electron level >= 2 或字符串 'warning' / 'error'），
 *   确保打包后前端异常与 ErrorBoundary 输出必有落盘记录。
 *
 * @param {{ isDev?: boolean, isSmoke?: boolean, level?: number | string, message?: string }} input
 * @returns {boolean}
 */
export function shouldLogRendererConsole({ isDev = false, isSmoke = false, level = 0, message = '' } = {}) {
  const text = String(message ?? '').trim()
  if (!text) return false
  if (RENDERER_NOISE_RE.test(text)) return false
  if (isDev || isSmoke) return true
  if (typeof level === 'number') return level >= 2
  const normalized = String(level ?? '').toLowerCase()
  return normalized === 'warning' || normalized === 'warn' || normalized === 'error'
}

/** 格式化本地时间戳用于诊断包文件名：YYYYMMDD-HHMMSS。 */
function formatStamp(now = Date.now()) {
  const d = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  )
}

async function readTextCapped(filePath, maxBytes = MAX_LOG_FILE_BYTES) {
  if (!filePath || typeof filePath !== 'string') return null
  try {
    const raw = await readFile(filePath, 'utf8')
    if (raw.length <= maxBytes) return raw
    return `...(truncated to last ${maxBytes} chars)\n${raw.slice(-maxBytes)}`
  } catch {
    return null
  }
}

async function readJsonSafe(filePath) {
  const raw = await readTextCapped(filePath, 512 * 1024)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 从 JSON 文本中剔除任意敏感字段并脱敏。 */
function sanitizeJsonForExport(value) {
  if (value === null || value === undefined) return null
  try {
    const text = JSON.stringify(value, null, 2)
    return redactDiagnosticsText(text)
  } catch {
    return null
  }
}

/**
 * 从 `app-config.json` 提取纯非敏感结构字段（只留模式/提供商/工作区/更新设置，绝不含凭据）。
 */
function summarizeAppConfig(raw) {
  if (!raw || typeof raw !== 'object') return null
  return {
    schema: raw.schema ?? null,
    ui: raw.ui ?? null,
    onboarding: raw.onboarding ?? null,
    llm: raw.llm
      ? {
          provider: raw.llm.provider ?? '',
          model: raw.llm.model ?? '',
          hasCustomBaseUrl: Boolean(raw.llm.baseUrl),
        }
      : null,
    compute: raw.compute
      ? {
          imageApiVendor: raw.compute.imageApi?.vendor ?? '',
          imageApiModel: raw.compute.imageApi?.model ?? '',
          saladTier: raw.compute.salad?.tier ?? '',
          vastPreference: raw.compute.vast?.preference ?? '',
          vastSessionMode: raw.compute.vast?.sessionMode ?? '',
        }
      : null,
    update: raw.update
      ? {
          updateCheck: raw.update.updateCheck ?? null,
          autoHotUpdate: raw.update.autoHotUpdate ?? null,
          updateSource: raw.update.updateSource ?? '',
          hasMirrorUrl: Boolean(raw.update.updateMirrorUrl),
        }
      : null,
    telemetryEnabled: raw.telemetry?.enabled ?? null,
    hasCustomLocalModelsDir: Boolean(raw.localModelsDir),
    disabledLocalModelsCount: Array.isArray(raw.disabledLocalModels) ? raw.disabledLocalModels.length : 0,
  }
}

/** 从 `local-gpu.json` 提取非敏感配置摘要（后端、默认模型、已登记预设键名）。 */
function summarizeLocalGpuConfig(raw) {
  if (!raw || typeof raw !== 'object') return null
  return {
    engineBackend: raw.engineBackend ?? '',
    useBundledEngine: raw.useBundledEngine ?? null,
    defaultPreset: raw.defaultPreset ?? '',
    defaultVariantId: raw.defaultVariantId ?? '',
    splitDiffusion: raw.splitDiffusion ?? null,
    hasServerPath: Boolean(raw.serverPath),
    hasModelPath: Boolean(raw.modelPath),
    hasVaePath: Boolean(raw.vaePath),
    configuredModels: raw.models && typeof raw.models === 'object' ? Object.keys(raw.models) : [],
    runtimeTuning: raw.runtimeTuning ?? null,
  }
}

/** 解析工作区根目录：优先调用方传入 / state 快照，其次读 `<dataDir>/app-config.json` 兜底。 */
function resolveWorkspaceDir({ workspaceDir, latestState, appConfigRaw }) {
  const candidates = [
    workspaceDir,
    latestState?.workspace?.current,
    appConfigRaw?.workspace?.current,
  ]
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim() && isAbsolute(item.trim())) {
      return item.trim()
    }
  }
  return ''
}

/**
 * 组装脱敏诊断 ZIP 包。
 *
 * @param {object} options
 * @param {string} options.dataDir 应用全局数据目录（含 logs/electron.log、traces/runs.jsonl 等）
 * @param {string} [options.workspaceDir] 当前工作区目录（缺省时从 latestState 或 app-config.json 推断）
 * @param {string} [options.appVersion]
 * @param {object | null} [options.updatePolicy]
 * @param {object | null} [options.latestState] `/api/state` 快照（服务不可用时为 null）
 * @param {object | null} [options.latestProbe]
 * @param {object | null} [options.serverHealth]
 * @param {object | null} [options.logsPayload] `/api/logs?since=0` 响应（服务不可用时为 null）
 * @param {number} [options.now]
 * @returns {Promise<{ filename: string, buffer: Buffer, included: string[], missing: string[] }>}
 */
export async function buildDiagnosticArchive({
  dataDir = '',
  workspaceDir = '',
  appVersion = '',
  shellVersion = '',
  bundleVersion = '',
  shellAbi = null,
  hotUpdateActive = false,
  blacklistedBundles = [],
  updatePolicy = null,
  latestState = null,
  latestProbe = null,
  serverHealth = null,
  logsPayload = null,
  now = Date.now(),
} = {}) {
  const entries = []
  const included = []
  const missing = []

  const addText = (name, text) => {
    if (text === null || text === undefined || text === '') {
      missing.push(name)
      return
    }
    entries.push({ name, data: Buffer.from(String(text), 'utf8') })
    included.push(name)
  }

  const appConfigRaw = dataDir ? await readJsonSafe(join(dataDir, 'app-config.json')) : null
  const localGpuRaw = dataDir ? await readJsonSafe(join(dataDir, 'local-gpu.json')) : null
  const resolvedWorkspace = resolveWorkspaceDir({ workspaceDir, latestState, appConfigRaw })

  // 1) 壳层日志（electron.log + electron.log.1）
  if (dataDir) {
    for (const file of ['electron.log', 'electron.log.1']) {
      const content = await readTextCapped(join(dataDir, 'logs', file))
      addText(`logs/${file}`, content ? redactDiagnosticsText(content) : null)
    }
  } else {
    missing.push('logs/electron.log')
  }

  // 2) Host 业务日志（<workspace>/.aigc-studio/logs/host.log + host.log.1）
  if (resolvedWorkspace) {
    for (const file of ['host.log', 'host.log.1']) {
      const content = await readTextCapped(join(resolvedWorkspace, '.aigc-studio', 'logs', file))
      addText(`logs/${file}`, content ? redactDiagnosticsText(content) : null)
    }
  } else {
    missing.push('logs/host.log')
  }

  // 3) 近期本地性能账本（runs.jsonl 最后 120 条）
  if (dataDir) {
    const rawTraces = await readTextCapped(join(dataDir, 'traces', 'runs.jsonl'))
    if (rawTraces) {
      const lines = rawTraces
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .slice(-MAX_RECENT_TRACE_LINES)
      addText('traces/runs-recent.jsonl', redactDiagnosticsText(lines.join('\n')))
    } else {
      missing.push('traces/runs-recent.jsonl')
    }
  }

  // 4) 远端 Worker 日志（若当前会话在线并拉取到）
  const remoteLines = Array.isArray(logsPayload?.lines)
    ? logsPayload.lines.filter((line) => typeof line === 'string')
    : []
  if (remoteLines.length > 0) {
    addText('logs/remote-worker.log', redactDiagnosticsText(remoteLines.join('\n')))
  }

  // 5) 结构化诊断元数据（系统环境 + 服务健康 + 硬件/会话/队列快照 + 脱敏配置摘要）
  const resolvedAppVersion = appVersion || latestState?.version || ''
  const diagnostics = {
    exportedAt: new Date(now).toISOString(),
    appVersion: resolvedAppVersion,
    shellVersion: shellVersion || resolvedAppVersion,
    bundleVersion: bundleVersion || resolvedAppVersion,
    shellAbi: Number.isInteger(shellAbi) ? shellAbi : null,
    hotUpdateActive: Boolean(hotUpdateActive),
    blacklistedBundles: Array.isArray(blacklistedBundles) ? blacklistedBundles : [],
    system: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      nodeVersion: process.versions?.node ?? '',
      electronVersion: process.versions?.electron ?? '',
      cpuModel: os.cpus()?.[0]?.model ?? '',
      cpuCores: os.cpus()?.length ?? 0,
      totalRamMb: Math.round(os.totalmem() / (1024 * 1024)),
      freeRamMb: Math.round(os.freemem() / (1024 * 1024)),
    },
    updatePolicy: updatePolicy
      ? {
          form: updatePolicy.form ?? '',
          mode: updatePolicy.mode ?? '',
          canAutoUpdate: Boolean(updatePolicy.canAutoUpdate),
          canColdUpdate: Boolean(updatePolicy.canColdUpdate ?? updatePolicy.canAutoUpdate),
          canHotUpdate: Boolean(updatePolicy.canHotUpdate),
          reason: updatePolicy.reason ?? null,
        }
      : null,
    serverHealth: serverHealth ?? null,
    latestProbe: latestProbe ?? null,
    diagnosticEnv: logsPayload?.env ?? null,
    hardware: latestState?.hardware ?? null,
    session: latestState?.session ?? null,
    queue: latestState?.queue ?? null,
    lastJob: latestState?.lastJob ?? null,
    appConfig: summarizeAppConfig(appConfigRaw),
    localGpuConfig: summarizeLocalGpuConfig(localGpuRaw),
  }
  addText('diagnostics.json', sanitizeJsonForExport(diagnostics))

  // 6) 简明导读 README.txt
  const readme = [
    'AIGC Studio Diagnostics Bundle',
    `Exported At: ${diagnostics.exportedAt}`,
    `Version: ${diagnostics.appVersion || 'unknown'}`,
    `Platform: ${diagnostics.system.platform} (${diagnostics.system.arch}, OS ${diagnostics.system.osRelease})`,
    `RAM: ${diagnostics.system.freeRamMb} MB free / ${diagnostics.system.totalRamMb} MB total`,
    '',
    'All logs and snapshots in this archive are automatically redacted',
    '(API keys, tokens, prompt texts, and user home directory names removed).',
    '',
    'Included files:',
    ...included.map((name) => `  - ${name}`),
    ...(missing.length > 0 ? ['', 'Not present on this machine:', ...missing.map((name) => `  - ${name}`)] : []),
    '',
  ].join('\n')
  entries.push({ name: 'README.txt', data: Buffer.from(readme, 'utf8') })
  included.push('README.txt')

  const buffer = createZip(entries)
  return {
    filename: `aigc-studio-diagnostics-${formatStamp(now)}.zip`,
    buffer,
    included,
    missing,
  }
}
