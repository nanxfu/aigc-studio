/**
 * AIGC Studio Core 显式宿主装配层（Wave 2.1）。
 *
 * 彻底取代历史 DSH 插件时期的 `server/host-context.js`：
 * 组合 `DisposableRegistry`、`SubprocessService`、`WebServerRegistry` 与工作区/LLM 引用，
 * 为 Loopback HTTP、Electron 桌面端、Docker 与 MCP 提供统一轻量化核心运行时。
 */

import { createLogger } from '../log.js'
import { DisposableRegistry, type Disposer } from '../runtime/disposable.ts'
import { createSubprocessService } from '../runtime/subprocess.ts'

const defaultLog = createLogger({ scope: 'core' })

export interface RouteRegistration {
  kind?: 'exact'
  path: string
  handler: (...args: any[]) => any
}

export function createWebServerRegistry() {
  const routes = new Map<string, { path: string; handler: (...args: any[]) => any }>()
  let origin = ''

  return {
    register(route: RouteRegistration) {
      const kind = route?.kind ?? 'exact'
      if (kind !== 'exact') throw new Error(`不支持的路由类型：${kind}`)
      const path = typeof route?.path === 'string' ? route.path.trim() : ''
      if (!path.startsWith('/')) throw new Error(`路由 path 必须以 / 开头：${String(route?.path)}`)
      if (typeof route?.handler !== 'function') throw new Error(`路由 ${path} 缺少 handler`)
      if (routes.has(path)) throw new Error(`duplicate exact route: ${path}`)
      const entry = { path, handler: route.handler }
      routes.set(path, entry)
      return () => {
        if (routes.get(path) === entry) routes.delete(path)
      }
    },
    getOrigin() {
      return origin
    },
    setOrigin(value: string) {
      origin = typeof value === 'string' ? value : ''
    },
    entries() {
      return routes
    },
  }
}

function createFallbackToolRegistry() {
  const tools = new Map<string, any>()
  return {
    register(tool: any) {
      if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) throw new Error('工具必须有 name')
      tools.set(tool.name, tool)
      return () => {
        if (tools.get(tool.name) === tool) tools.delete(tool.name)
      }
    },
    list() {
      return [...tools.values()]
    },
    get(name: string) {
      return tools.get(name) ?? null
    },
  }
}

function selectionOf(llm: any) {
  if (!llm) return null
  try {
    if (typeof llm.getSelection === 'function') return llm.getSelection()
    if (typeof llm.currentSelection === 'function') return llm.currentSelection()
  } catch (error) {
    defaultLog.warn('读取当前模型选择失败', String((error as Error)?.message ?? error).slice(0, 200))
  }
  return null
}

export interface StudioCoreRuntimeOptions {
  workspaceManager?: { current?: () => string | null } | null
  llm?: any
  tools?: any
  subprocess?: any
  webServer?: ReturnType<typeof createWebServerRegistry>
  registry?: DisposableRegistry
  log?: any
}

export function createStudioCoreRuntime(options: StudioCoreRuntimeOptions = {}) {
  const log = options.log ?? defaultLog
  const registry = options.registry ?? new DisposableRegistry({ log })
  const subprocess = options.subprocess ?? createSubprocessService({ log })
  const webServer = options.webServer ?? createWebServerRegistry()
  const tools = options.tools ?? createFallbackToolRegistry()
  const workspaceManager = options.workspaceManager ?? null
  const llm = options.llm ?? null

  const ctx = {
    get(name: string) {
      if (name === 'workingDirectory') {
        const current = workspaceManager?.current?.() ?? null
        return current ? { defaultDirectory: current } : undefined
      }
      if (name === 'llm') return llm ?? null
      if (name === 'agentDefaultModel') {
        if (!llm) return undefined
        return { currentSelection: () => selectionOf(llm) }
      }
      return undefined
    },
    effect(fn: () => Disposer | void, label?: string) {
      if (typeof fn !== 'function') throw new TypeError('effect 需要函数')
      const disposer = fn()
      if (typeof disposer === 'function') registry.add(disposer, String(label ?? ''))
      return disposer
    },
    webServer,
    subprocess,
    tools,
  }

  return {
    ctx,
    registry,
    webServer,
    subprocess,
    tools,
    async dispose() {
      await registry.dispose()
    },
  }
}
