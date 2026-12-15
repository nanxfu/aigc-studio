/**
 * 桌面端 MCP 接入中心（环境自检、客户端配置探测与安全合并写入、实时联动活动追踪）。
 *
 * 设计原则：
 *  - 单一入口路径解析：动态定位当前运行的 `mcp/server.mjs` 与 `AIGC_STUDIO_DATA_DIR`，
 *    自动兼容源码开发态、打包安装态与热更新 bundle 目录；
 *  - 非破坏性合并写入：读取目标客户端配置文件时只校验与更新 `mcpServers['aigc-studio']`，
 *    绝不覆盖其它 MCP Server 或顶层配置；原文件 JSON 损坏时明确报错并拒绝覆盖；
 *  - 实时活动脱敏追踪：仅记录最近调用的时间、工具名、接口路径与关联任务摘要，不落盘、不存请求正文或 Token。
 */

import { execFile as execFileCallback } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { defaultDataDir } from './app-config.js'
import { writeFileAtomic } from './fs-atomic.js'
import { runtimeFilePath } from './runtime-file.js'

const execFileAsync = promisify(execFileCallback)
const DEFAULT_APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SERVER_NAME = 'aigc-studio'
const MAX_ACTIVITY_ITEMS = 12
const CONNECTED_RECENTLY_MS = 5 * 60 * 1000
const NODE_CHECK_TTL_MS = 30_000
const SSE_THROTTLE_MS = 350

export const MCP_CLIENT_IDS = Object.freeze([
  'cursor',
  'claude-code',
  'claude-desktop',
  'windsurf',
  'antigravity',
])

function normalizePathCompare(target) {
  if (typeof target !== 'string' || !target.trim()) return ''
  const resolved = resolve(target.trim())
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function sameArgList(actualArgs, expectedScript) {
  if (!Array.isArray(actualArgs) || actualArgs.length === 0) return false
  return normalizePathCompare(actualArgs[0]) === normalizePathCompare(expectedScript)
}

function claudeDesktopConfigPath({ platform, home, env }) {
  if (platform === 'win32') {
    const appData = (typeof env?.APPDATA === 'string' && env.APPDATA.trim()) || join(home, 'AppData', 'Roaming')
    return join(appData, 'Claude', 'claude_desktop_config.json')
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  }
  const xdg = (typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) || join(home, '.config')
  return join(xdg, 'Claude', 'claude_desktop_config.json')
}

/**
 * 构造支持的外部 MCP 客户端目录（路径随当前系统与用户主目录实时计算）。
 *
 * @param {{ platform?: string, homeDir?: string, env?: object }} [options]
 */
export function resolveMcpClientSpecs({ platform = process.platform, homeDir = homedir(), env = process.env } = {}) {
  const home = resolve(homeDir)
  const claudeDesktopPath = claudeDesktopConfigPath({ platform, home, env })
  return [
    {
      id: 'cursor',
      label: 'Cursor',
      configPath: join(home, '.cursor', 'mcp.json'),
      detectPaths: [join(home, '.cursor')],
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      configPath: join(home, '.claude.json'),
      detectPaths: [join(home, '.claude.json'), join(home, '.claude')],
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      configPath: claudeDesktopPath,
      detectPaths: [dirname(claudeDesktopPath)],
    },
    {
      id: 'windsurf',
      label: 'Windsurf',
      configPath: join(home, '.codeium', 'windsurf', 'mcp_config.json'),
      detectPaths: [join(home, '.codeium', 'windsurf')],
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      configPath: join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      detectPaths: [join(home, '.gemini', 'antigravity')],
    },
  ]
}

/** 解析并校验配置文件 JSON（允许不存在或空文件；非法 JSON 返回 error，绝不覆盖）。 */
async function readJsonConfigFile(filePath) {
  let raw
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, ok: true, data: {} }
    return { exists: true, ok: false, message: `无法读取配置文件：${error?.message || String(error)}` }
  }
  const clean = raw.replace(/^\uFEFF/, '').trim()
  if (!clean) return { exists: true, ok: true, data: {} }
  let parsed
  try {
    parsed = JSON.parse(clean)
  } catch {
    return { exists: true, ok: false, message: '配置文件不是合法 JSON，为避免破坏原有配置已停止修改' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, ok: false, message: '配置文件根节点必须是 JSON 对象' }
  }
  return { exists: true, ok: true, data: parsed }
}

function parseNodeVersion(raw) {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(String(raw ?? '').trim())
  if (!match) return { available: false, version: '', major: 0, ok: false }
  const major = Number(match[1])
  return {
    available: true,
    version: `${match[1]}.${match[2]}.${match[3]}`,
    major,
    ok: Number.isFinite(major) && major >= 20,
  }
}

async function defaultProbeNode() {
  try {
    const { stdout } = await execFileAsync('node', ['-v'], { timeout: 2500, windowsHide: true })
    return parseNodeVersion(stdout)
  } catch {
    return { available: false, version: '', major: 0, ok: false }
  }
}

/**
 * 运行期 MCP 活动追踪器：监听携带 `x-aigc-client: mcp` 的鉴权请求并汇总关联任务。
 */
export function createMcpTracker({ eventBus = null, queue = null } = {}) {
  let requestCount = 0
  let lastSeenAt = ''
  let lastTool = ''
  let lastEmitAt = 0
  let lastEmittedTool = ''
  let seq = 0
  const activities = []

  function recordRequest({ req, pathname } = {}) {
    if (!req || req.headers?.['x-aigc-client'] !== 'mcp') return
    const nowMs = Date.now()
    const timestamp = new Date(nowMs).toISOString()
    const toolHeader = typeof req.headers?.['x-aigc-tool'] === 'string' ? req.headers['x-aigc-tool'].trim().slice(0, 80) : ''
    const method = typeof req.method === 'string' ? req.method.toUpperCase() : 'GET'
    const path = typeof pathname === 'string' ? pathname.slice(0, 120) : ''

    requestCount += 1
    lastSeenAt = timestamp
    if (toolHeader) lastTool = toolHeader
    seq += 1
    activities.unshift({
      id: `mcp_${seq}`,
      timestamp,
      method,
      path,
      tool: toolHeader || path,
    })
    if (activities.length > MAX_ACTIVITY_ITEMS) activities.length = MAX_ACTIVITY_ITEMS

    if (eventBus && (nowMs - lastEmitAt >= SSE_THROTTLE_MS || (toolHeader && toolHeader !== lastEmittedTool))) {
      lastEmitAt = nowMs
      lastEmittedTool = toolHeader
      eventBus.emit('mcp.activity', {
        ...(toolHeader ? { tool: toolHeader } : {}),
        path,
        method,
        timestamp,
      })
    }
  }

  function snapshot() {
    const lastMs = lastSeenAt ? Date.parse(lastSeenAt) : NaN
    const connectedRecently = Number.isFinite(lastMs) && Date.now() - lastMs <= CONNECTED_RECENTLY_MS
    const jobs = typeof queue?.list === 'function' ? queue.list(30) : []
    const recentJobs = (Array.isArray(jobs) ? jobs : [])
      .filter((job) => job && job.source === 'mcp')
      .slice(0, 8)
      .map((job) => ({
        id: job.id,
        status: job.status,
        tool: job.tool || 'generate',
        presetId: job.presetId || '',
        createdAt: job.createdAt || '',
        seconds: typeof job.seconds === 'number' ? job.seconds : null,
        error: job.error ? { code: job.error.code, message: job.error.message } : null,
        outputCount: Array.isArray(job.output?.images) ? job.output.images.length : 0,
      }))
    return {
      connectedRecently,
      lastSeenAt: lastSeenAt || null,
      lastTool: lastTool || null,
      requestCount,
      activities: activities.slice(),
      recentJobs,
    }
  }

  return { recordRequest, snapshot }
}

/**
 * 创建桌面端 MCP 接入中心服务（环境诊断 + 客户端配置合并写入 + 实时活动快照）。
 */
export function createMcpBridge({
  dataDir = '',
  appRoot = DEFAULT_APP_ROOT,
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
  probeNode = defaultProbeNode,
  tracker = null,
} = {}) {
  const effectiveDataDir = resolve(
    (typeof dataDir === 'string' && dataDir.trim()) || defaultDataDir(env),
  )
  const effectiveAppRoot = resolve(
    (typeof appRoot === 'string' && appRoot.trim()) || DEFAULT_APP_ROOT,
  )
  const serverScript = join(effectiveAppRoot, 'mcp', 'server.mjs')
  const runtimeFile = runtimeFilePath(effectiveDataDir)
  let cachedNode = null
  let cachedNodeAt = 0

  function buildServerEntry() {
    return {
      command: 'node',
      args: [serverScript],
      env: { AIGC_STUDIO_DATA_DIR: effectiveDataDir },
    }
  }

  async function checkNode(force = false) {
    if (!force && cachedNode && Date.now() - cachedNodeAt < NODE_CHECK_TTL_MS) {
      return cachedNode
    }
    const result = await probeNode()
    cachedNode = result
    cachedNodeAt = Date.now()
    return result
  }

  async function inspectRuntime() {
    const read = await readJsonConfigFile(runtimeFile)
    if (!read.exists) return { ready: false, reason: 'missing' }
    if (!read.ok) return { ready: false, reason: 'invalid' }
    const pid = Number(read.data?.pid)
    let alive = false
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0)
        alive = true
      } catch (error) {
        alive = error?.code === 'EPERM'
      }
    }
    return {
      ready: alive && Boolean(read.data?.origin) && Boolean(read.data?.token),
      reason: alive ? 'ready' : 'stale',
      workspace: typeof read.data?.workspace === 'string' ? read.data.workspace : null,
    }
  }

  async function inspectClient(client, entry) {
    const read = await readJsonConfigFile(client.configPath)
    const appDetected = read.exists || client.detectPaths.some((p) => existsSync(p))
    if (!read.ok) {
      return {
        id: client.id,
        label: client.label,
        configPath: client.configPath,
        appDetected,
        configExists: read.exists,
        status: 'invalid_json',
        error: read.message,
      }
    }
    const servers = read.data?.mcpServers && typeof read.data.mcpServers === 'object' && !Array.isArray(read.data.mcpServers)
      ? read.data.mcpServers
      : null
    const current = servers && servers[SERVER_NAME] && typeof servers[SERVER_NAME] === 'object'
      ? servers[SERVER_NAME]
      : null
    let status = 'not_configured'
    if (current) {
      const commandMatch = current.command === entry.command
      const scriptMatch = sameArgList(current.args, entry.args[0])
      const dirMatch = normalizePathCompare(current.env?.AIGC_STUDIO_DATA_DIR) === normalizePathCompare(entry.env.AIGC_STUDIO_DATA_DIR)
      status = commandMatch && scriptMatch && dirMatch ? 'configured' : 'outdated'
    }
    return {
      id: client.id,
      label: client.label,
      configPath: client.configPath,
      appDetected,
      configExists: read.exists,
      status,
    }
  }

  async function getStatus({ refresh = false } = {}) {
    const entry = buildServerEntry()
    const [node, runtime, clients] = await Promise.all([
      checkNode(refresh),
      inspectRuntime(),
      Promise.all(resolveMcpClientSpecs({ platform, homeDir, env }).map((c) => inspectClient(c, entry))),
    ])
    const snippet = { mcpServers: { [SERVER_NAME]: entry } }
    return {
      environment: {
        serverScript,
        serverScriptExists: existsSync(serverScript),
        dataDir: effectiveDataDir,
        runtimeFile,
        runtimeReady: runtime.ready,
        runtimeReason: runtime.reason,
        node,
      },
      snippet,
      snippetText: JSON.stringify(snippet, null, 2),
      clients,
      activity: tracker ? tracker.snapshot() : {
        connectedRecently: false,
        lastSeenAt: null,
        lastTool: null,
        requestCount: 0,
        activities: [],
        recentJobs: [],
      },
    }
  }

  async function configureClient({ clientId, action = 'install' } = {}) {
    const id = typeof clientId === 'string' ? clientId.trim() : ''
    const specs = resolveMcpClientSpecs({ platform, homeDir, env })
    const client = specs.find((item) => item.id === id)
    if (!client) {
      return { ok: false, code: 'invalid_request', message: `不支持的客户端：${id || '空'}` }
    }
    if (action !== 'install' && action !== 'remove') {
      return { ok: false, code: 'invalid_request', message: `不支持的操作：${action}` }
    }
    const read = await readJsonConfigFile(client.configPath)
    if (!read.ok) {
      return { ok: false, code: 'invalid_request', message: `${client.label} ${read.message}` }
    }
    if (action === 'remove' && !read.exists) {
      return { ok: true, status: await getStatus() }
    }

    const root = { ...read.data }
    if (root.mcpServers !== undefined && (!root.mcpServers || typeof root.mcpServers !== 'object' || Array.isArray(root.mcpServers))) {
      return { ok: false, code: 'invalid_request', message: `${client.label} 配置文件中的 mcpServers 字段不是对象` }
    }
    const mcpServers = { ...(root.mcpServers ?? {}) }
    if (action === 'install') {
      mcpServers[SERVER_NAME] = buildServerEntry()
      root.mcpServers = mcpServers
    } else {
      delete mcpServers[SERVER_NAME]
      root.mcpServers = mcpServers
    }

    await mkdir(dirname(client.configPath), { recursive: true })
    await writeFileAtomic(client.configPath, `${JSON.stringify(root, null, 2)}\n`, {
      ensureDir: true,
      encoding: 'utf8',
      cleanStale: true,
      tempPrefix: 'mcp-config.tmp-',
    })
    return { ok: true, status: await getStatus() }
  }

  return {
    getStatus,
    configureClient,
  }
}
