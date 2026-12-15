import { request, routePath } from '../api.ts'

export interface McpNodeStatus {
  available: boolean
  version: string
  major: number
  ok: boolean
}

export interface McpEnvironmentStatus {
  serverScript: string
  serverScriptExists: boolean
  dataDir: string
  runtimeFile: string
  runtimeReady: boolean
  runtimeReason: string
  node: McpNodeStatus
}

export type McpClientConfigStatus = 'configured' | 'outdated' | 'not_configured' | 'invalid_json'

export interface McpClientEntry {
  id: string
  label: string
  configPath: string
  appDetected: boolean
  configExists: boolean
  status: McpClientConfigStatus
  error?: string
}

export interface McpActivityItem {
  id: string
  timestamp: string
  method: string
  path: string
  tool: string
}

export interface McpRecentJob {
  id: string
  status: string
  tool: string
  presetId: string
  createdAt: string
  seconds: number | null
  error: { code?: string; message?: string } | null
  outputCount: number
}

export interface McpActivityStatus {
  connectedRecently: boolean
  lastSeenAt: string | null
  lastTool: string | null
  requestCount: number
  activities: McpActivityItem[]
  recentJobs: McpRecentJob[]
}

export interface McpStatusPayload {
  ok: boolean
  environment: McpEnvironmentStatus
  snippet: Record<string, unknown>
  snippetText: string
  clients: McpClientEntry[]
  activity: McpActivityStatus
}

export function fetchMcpStatus(refresh = false) {
  const base = routePath('mcpStatus')
  const path = refresh ? `${base}?refresh=1` : base
  return request<McpStatusPayload>(path, { method: 'GET' })
}

export function configureMcpClient({
  clientId,
  action = 'install',
}: {
  clientId: string
  action?: 'install' | 'remove'
}) {
  return request<McpStatusPayload>(routePath('mcpInstall'), {
    method: 'POST',
    body: JSON.stringify({ clientId, action }),
  })
}
