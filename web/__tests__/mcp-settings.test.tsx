import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { McpStatusPayload } from '../api/mcp.ts'
import { SettingsMcpView } from '../studio/settings/SettingsMcpSection.tsx'

const DICT: Record<string, string> = {
  'settings.mcp.loading': '正在检查 MCP 环境与客户端配置…',
  'settings.mcp.loadFailed': '读取 MCP 接入状态失败',
  'settings.mcp.refresh': '重新检测',
  'settings.mcp.refreshing': '检测中…',
  'settings.mcp.refreshFailed': '重新检测 MCP 状态失败',
  'settings.mcp.working': '写入中…',
  'settings.mcp.intro': '暴露工作室能力给外部客户端',
  'settings.mcp.status.ready': 'MCP 环境就绪，等待外部客户端连接',
  'settings.mcp.status.connected': '外部客户端已联动 · 最近调用 {tool}（{time}）',
  'settings.mcp.status.nodeMissing': '未检测到 Node.js ≥ 20',
  'settings.mcp.status.incomplete': '部分运行环境条件未就绪',
  'settings.mcp.clients.title': '主流客户端一键接入',
  'settings.mcp.clients.hint': '仅合并 aigc-studio 条目',
  'settings.mcp.client.status.configured': '已配置',
  'settings.mcp.client.status.outdated': '路径待更新',
  'settings.mcp.client.status.notConfigured': '未配置',
  'settings.mcp.client.status.invalidJson': 'JSON 异常',
  'settings.mcp.client.detected': '已检测到目录',
  'settings.mcp.client.install': '一键写入',
  'settings.mcp.client.update': '更新配置',
  'settings.mcp.client.reinstall': '重新写入',
  'settings.mcp.client.remove': '移除',
  'settings.mcp.client.copyPath': '复制路径',
  'settings.mcp.client.pathCopied': '已复制配置路径',
  'settings.mcp.env.title': '运行环境自检',
  'settings.mcp.manual.title': '手动配置 JSON',
  'settings.mcp.snippet.copy': '复制 JSON',
  'settings.mcp.snippet.copied': '已复制 MCP 配置',
  'settings.mcp.env.node': 'Node.js 运行时',
  'settings.mcp.env.nodeTooOld': '需 ≥ 20',
  'settings.mcp.env.nodeMissing': '未检测到',
  'settings.mcp.env.script': 'MCP 入口脚本',
  'settings.mcp.env.scriptMissing': '未找到脚本文件',
  'settings.mcp.env.runtime': '本地发现文件',
  'settings.mcp.env.runtimeReady': 'runtime.json 已就绪',
  'settings.mcp.env.runtimeMissing': 'runtime.json 未生成',
  'settings.mcp.activity.title': '最近外部联动动态',
  'settings.mcp.activity.count': '本次运行累计 {count} 次 MCP 请求',
  'settings.mcp.activity.empty': '暂无外部调用记录',
  'settings.mcp.job.done': '已完成',
  'settings.mcp.job.failed': '失败',
  'settings.mcp.job.cancelled': '已取消',
  'settings.mcp.job.running': '运行中',
  'settings.mcp.job.outputs': '{count} 个输出',
  'studio.settings.retry': '重试',
}

function t(key: string) {
  return DICT[key] || key
}

const SAMPLE_DATA: McpStatusPayload = {
  ok: true,
  environment: {
    serverScript: 'D:\\aigc-studio\\mcp\\server.mjs',
    serverScriptExists: true,
    dataDir: 'C:\\Users\\demo\\AppData\\Roaming\\aigc-studio',
    runtimeFile: 'C:\\Users\\demo\\AppData\\Roaming\\aigc-studio\\runtime.json',
    runtimeReady: true,
    runtimeReason: 'ready',
    node: { available: true, version: '24.0.0', major: 24, ok: true },
  },
  snippet: {
    mcpServers: { 'aigc-studio': { command: 'node', args: ['D:\\aigc-studio\\mcp\\server.mjs'] } },
  },
  snippetText: '{\n  "mcpServers": {}\n}',
  clients: [
    {
      id: 'cursor',
      label: 'Cursor',
      configPath: 'C:\\Users\\demo\\.cursor\\mcp.json',
      appDetected: true,
      configExists: true,
      status: 'configured',
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      configPath: 'C:\\Users\\demo\\.claude.json',
      appDetected: true,
      configExists: true,
      status: 'outdated',
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      configPath: 'C:\\Users\\demo\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
      appDetected: false,
      configExists: false,
      status: 'not_configured',
    },
    {
      id: 'windsurf',
      label: 'Windsurf',
      configPath: 'C:\\Users\\demo\\.codeium\\windsurf\\mcp_config.json',
      appDetected: true,
      configExists: true,
      status: 'invalid_json',
      error: '配置文件不是合法 JSON',
    },
  ],
  activity: {
    connectedRecently: true,
    lastSeenAt: '2026-12-15T12:30:00.000Z',
    lastTool: 'imagen_pipeline',
    requestCount: 4,
    activities: [
      {
        id: 'mcp_1',
        timestamp: '2026-12-15T12:30:00.000Z',
        method: 'POST',
        path: '/api/workshop/op',
        tool: 'imagen_pipeline',
      },
    ],
    recentJobs: [
      {
        id: 'j_mcp_9',
        status: 'done',
        tool: 'generate',
        presetId: 'flux2-klein-4b',
        createdAt: '2026-12-15T12:29:00.000Z',
        seconds: 3.4,
        error: null,
        outputCount: 1,
      },
    ],
  },
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('SettingsMcpView', () => {
  it('渲染环境诊断、客户端状态与外部联动动态，并支持一键写入/更新/移除/复制', async () => {
    const onConfigure = vi.fn()
    const onRefresh = vi.fn()
    const copyText = vi.fn(() => true)
    const showToast = vi.fn()

    render(
      <SettingsMcpView
        t={t}
        status="ready"
        data={SAMPLE_DATA}
        copyText={copyText}
        showToast={showToast}
        onRefresh={onRefresh}
        onConfigure={onConfigure}
      />,
    )

    expect(screen.getByRole('status').textContent).toContain('imagen_pipeline')
    expect(screen.getByText('v24.0.0')).toBeInTheDocument()
    expect(screen.getByText('Cursor')).toBeInTheDocument()
    expect(screen.getByText('配置文件不是合法 JSON')).toBeInTheDocument()

    // Cursor（configured）：可重新写入 / 移除
    fireEvent.click(screen.getByRole('button', { name: '移除' }))
    expect(onConfigure).toHaveBeenCalledWith('cursor', 'remove')

    // Claude Code（outdated）：更新配置
    fireEvent.click(screen.getByRole('button', { name: '更新配置' }))
    expect(onConfigure).toHaveBeenCalledWith('claude-code', 'install')

    // Claude Desktop（not_configured）与 Windsurf（invalid_json 禁用）
    const installButtons = screen.getAllByRole('button', { name: '一键写入' })
    expect(installButtons.length).toBe(2)
    expect(installButtons[0]).not.toBeDisabled()
    expect(installButtons[1]).toBeDisabled()
    fireEvent.click(installButtons[0])
    expect(onConfigure).toHaveBeenCalledWith('claude-desktop', 'install')

    // 复制 JSON & 重新检测
    fireEvent.click(screen.getByRole('button', { name: '复制 JSON' }))
    expect(copyText).toHaveBeenCalledWith(SAMPLE_DATA.snippetText)
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('已复制 MCP 配置'))

    fireEvent.click(screen.getByRole('button', { name: '重新检测' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)

    // 复制单个客户端配置路径
    fireEvent.click(screen.getByRole('button', { name: '复制路径 · Cursor' }))
    expect(copyText).toHaveBeenCalledWith('C:\\Users\\demo\\.cursor\\mcp.json')
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('已复制配置路径'))
  })

  it('渲染加载骨架屏、错误重试状态与失败任务详情', () => {
    const onRetry = vi.fn()
    const { rerender } = render(<SettingsMcpView t={t} status="loading" />)
    expect(screen.getByLabelText('正在检查 MCP 环境与客户端配置…')).toHaveAttribute(
      'aria-busy',
      'true',
    )

    rerender(<SettingsMcpView t={t} status="error" errorMessage="ECONNREFUSED" onRetry={onRetry} />)
    expect(screen.getByRole('alert').textContent).toContain('ECONNREFUSED')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    rerender(
      <SettingsMcpView
        t={t}
        status="ready"
        data={{
          ...SAMPLE_DATA,
          activity: {
            ...SAMPLE_DATA.activity,
            recentJobs: [
              {
                id: 'j_fail',
                status: 'failed',
                tool: 'generate',
                presetId: 'sdxl-lightning',
                createdAt: '2026-12-15T12:28:00.000Z',
                seconds: 1.5,
                error: { code: 'oom', message: 'CUDA out of memory' },
                outputCount: 0,
              },
            ],
          },
        }}
      />,
    )
    expect(screen.getByText('CUDA out of memory')).toBeInTheDocument()
  })

  it('环境正常时默认折叠环境自检并在异常时展开，且不叠放未配置与已检测到目录徽章', () => {
    const { container, rerender } = render(
      <SettingsMcpView
        t={t}
        status="ready"
        data={{
          ...SAMPLE_DATA,
          clients: [
            {
              id: 'cursor',
              label: 'Cursor',
              configPath: 'C:\\Users\\demo\\.cursor\\mcp.json',
              appDetected: true,
              configExists: false,
              status: 'not_configured',
            },
            {
              id: 'claude-desktop',
              label: 'Claude Desktop',
              configPath: 'C:\\Users\\demo\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
              appDetected: false,
              configExists: false,
              status: 'not_configured',
            },
          ],
        }}
      />,
    )

    const envDetails = container.querySelector('.ofs-mcp-env-details') as HTMLDetailsElement
    expect(envDetails).not.toBeNull()
    expect(envDetails.open).toBe(false)

    const rows = container.querySelectorAll('.ofs-mcp-client-row')
    expect(rows[0].querySelectorAll('.ofs-mcp-badge')).toHaveLength(1)
    expect(rows[0].textContent).toContain('已检测到目录')
    expect(rows[0].textContent).not.toContain('未配置')
    expect(rows[1].querySelectorAll('.ofs-mcp-badge')).toHaveLength(1)
    expect(rows[1].textContent).toContain('未配置')

    rerender(
      <SettingsMcpView
        t={t}
        status="ready"
        data={{
          ...SAMPLE_DATA,
          environment: {
            ...SAMPLE_DATA.environment,
            runtimeReady: false,
          },
        }}
      />,
    )

    const warnDetails = container.querySelector('.ofs-mcp-env-details') as HTMLDetailsElement
    expect(warnDetails.open).toBe(true)
  })
})
