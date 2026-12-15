#!/usr/bin/env node
/**
 * 桌面端 MCP 接入中心测试（server/mcp-bridge.js + server/routes/mcp.js）。
 *
 * 覆盖：
 *  - 客户端路径探测与状态判断（not_configured / configured / outdated / invalid_json）；
 *  - 非破坏性合并写入（保留现有顶层字段与其它 mcpServers）及移除；
 *  - 配置文件 JSON 损坏时拒绝覆盖；
 *  - MCP 请求实时追踪（x-aigc-client: mcp + x-aigc-tool + SSE 节流 + MCP 任务列表）；
 *  - HTTP 路由 GET /api/mcp/status 与 POST /api/mcp/install。
 *
 * 运行：node test/mcp-bridge.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { createMcpBridge, createMcpTracker, resolveMcpClientSpecs } from '../server/mcp-bridge.js'
import { createMcpRoutes } from '../server/routes/mcp.js'
import { writeRuntimeFile } from '../server/runtime-file.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

function mockRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(code, headers) {
      res.statusCode = code
      res.headers = headers || {}
    },
    end(chunk) {
      res.body = chunk ? String(chunk) : ''
    },
  }
  return res
}

function mockReq(method, url, body = null) {
  const text = body === null ? '' : JSON.stringify(body)
  const req = Readable.from(text ? [Buffer.from(text, 'utf8')] : [])
  req.method = method
  req.url = url
  req.headers = text ? { 'content-type': 'application/json' } : {}
  return req
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'aigc-mcp-bridge-'))
  const dataDir = join(root, 'data')
  const homeDir = join(root, 'home')
  const appData = join(root, 'appdata')
  const appRoot = join(root, 'app')
  await mkdir(join(appRoot, 'mcp'), { recursive: true })
  await writeFile(join(appRoot, 'mcp', 'server.mjs'), '// mock entry\n', 'utf8')
  await mkdir(dataDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
  await mkdir(appData, { recursive: true })

  try {
    await check('tracker 记录 x-aigc-client=mcp 与 x-aigc-tool 并过滤非 MCP 请求', () => {
      const emitted = []
      const eventBus = { emit: (type, payload) => emitted.push({ type, payload }) }
      const queue = {
        list: () => [
          { id: 'j_1', source: 'studio', status: 'done', tool: 'generate', presetId: 'flux2-klein-4b', output: { images: [{}] } },
          { id: 'j_2', source: 'mcp', status: 'done', tool: 'generate', presetId: 'flux2-klein-4b', createdAt: '2026-12-15T10:00:00Z', seconds: 2.1, output: { images: [{}, {}] } },
        ],
      }
      const tracker = createMcpTracker({ eventBus, queue })
      tracker.recordRequest({ req: { method: 'POST', headers: { 'x-aigc-client': 'studio' } }, pathname: '/api/generate' })
      assert.equal(tracker.snapshot().requestCount, 0)

      tracker.recordRequest({
        req: { method: 'POST', headers: { 'x-aigc-client': 'mcp', 'x-aigc-tool': 'imagen_pipeline' } },
        pathname: '/api/workshop/op',
      })
      const snap = tracker.snapshot()
      assert.equal(snap.connectedRecently, true)
      assert.equal(snap.requestCount, 1)
      assert.equal(snap.lastTool, 'imagen_pipeline')
      assert.equal(snap.activities[0].tool, 'imagen_pipeline')
      assert.equal(snap.recentJobs.length, 1)
      assert.equal(snap.recentJobs[0].id, 'j_2')
      assert.equal(snap.recentJobs[0].outputCount, 2)
      assert.equal(emitted.length, 1)
      assert.equal(emitted[0].type, 'mcp.activity')
    })

    await check('bridge 检查环境、写入 Cursor 并以非破坏性合并更新 Claude Code', async () => {
      await writeRuntimeFile(dataDir, {
        port: 43210,
        origin: 'http://127.0.0.1:43210',
        token: 'tok',
        version: '0.24.1',
        protocol: '2.0.0',
        workspace: join(root, 'ws'),
      })

      const env = { ...process.env, APPDATA: appData, XDG_CONFIG_HOME: appData }
      const tracker = createMcpTracker()
      const bridge = createMcpBridge({
        dataDir,
        appRoot,
        homeDir,
        env,
        tracker,
        probeNode: async () => ({ available: true, version: '24.0.0', major: 24, ok: true }),
      })

      // 预先写入一个带其它配置项与过期 aigc-studio 路径的 ~/.claude.json
      const claudeCodePath = join(homeDir, '.claude.json')
      await writeFile(
        claudeCodePath,
        JSON.stringify({
          projects: { '/tmp/repo': { trusted: true } },
          mcpServers: {
            other: { command: 'npx', args: ['other-mcp'] },
            'aigc-studio': { command: 'node', args: ['/old/path/mcp/server.mjs'], env: { AIGC_STUDIO_DATA_DIR: '/old' } },
          },
        }),
        'utf8',
      )

      const initial = await bridge.getStatus({ refresh: true })
      assert.equal(initial.environment.node.ok, true)
      assert.equal(initial.environment.serverScriptExists, true)
      assert.equal(initial.environment.runtimeReady, true)
      const cursorInitial = initial.clients.find((c) => c.id === 'cursor')
      const claudeInitial = initial.clients.find((c) => c.id === 'claude-code')
      assert.equal(cursorInitial.status, 'not_configured')
      assert.equal(claudeInitial.status, 'outdated')

      // 安装 Cursor（从零创建目录与配置）
      const cursorInstall = await bridge.configureClient({ clientId: 'cursor', action: 'install' })
      assert.equal(cursorInstall.ok, true)
      const cursorAfter = cursorInstall.status.clients.find((c) => c.id === 'cursor')
      assert.equal(cursorAfter.status, 'configured')

      // 更新 Claude Code：保留原有 projects 与 mcpServers.other
      const claudeInstall = await bridge.configureClient({ clientId: 'claude-code', action: 'install' })
      assert.equal(claudeInstall.ok, true)
      const claudeJson = JSON.parse(await readFile(claudeCodePath, 'utf8'))
      assert.deepEqual(claudeJson.projects, { '/tmp/repo': { trusted: true } })
      assert.deepEqual(claudeJson.mcpServers.other, { command: 'npx', args: ['other-mcp'] })
      assert.equal(claudeJson.mcpServers['aigc-studio'].args[0], join(appRoot, 'mcp', 'server.mjs'))
      assert.equal(claudeJson.mcpServers['aigc-studio'].env.AIGC_STUDIO_DATA_DIR, dataDir)

      // 移除 Claude Code 里的 aigc-studio：保留 other
      const removed = await bridge.configureClient({ clientId: 'claude-code', action: 'remove' })
      assert.equal(removed.ok, true)
      const claudeAfterRemove = JSON.parse(await readFile(claudeCodePath, 'utf8'))
      assert.equal(claudeAfterRemove.mcpServers['aigc-studio'], undefined)
      assert.deepEqual(claudeAfterRemove.mcpServers.other, { command: 'npx', args: ['other-mcp'] })
    })

    await check('损坏 JSON 配置文件拒绝覆盖并提示错误', async () => {
      const env = { ...process.env, APPDATA: appData, XDG_CONFIG_HOME: appData }
      const specs = resolveMcpClientSpecs({ homeDir, env })
      const windsurf = specs.find((c) => c.id === 'windsurf')
      await mkdir(join(homeDir, '.codeium', 'windsurf'), { recursive: true })
      await writeFile(windsurf.configPath, '{ broken json', 'utf8')

      const bridge = createMcpBridge({
        dataDir,
        appRoot,
        homeDir,
        env,
        probeNode: async () => ({ available: true, version: '24.0.0', major: 24, ok: true }),
      })
      const status = await bridge.getStatus()
      const ws = status.clients.find((c) => c.id === 'windsurf')
      assert.equal(ws.status, 'invalid_json')

      const writeRes = await bridge.configureClient({ clientId: 'windsurf', action: 'install' })
      assert.equal(writeRes.ok, false)
      assert.equal(await readFile(windsurf.configPath, 'utf8'), '{ broken json')
    })

    await check('HTTP 路由 GET /api/mcp/status 与 POST /api/mcp/install', async () => {
      const env = { ...process.env, APPDATA: appData, XDG_CONFIG_HOME: appData }
      const bridge = createMcpBridge({
        dataDir,
        appRoot,
        homeDir,
        env,
        probeNode: async () => ({ available: true, version: '22.5.0', major: 22, ok: true }),
      })
      const routes = createMcpRoutes({ mcpBridge: bridge })
      const getRoute = routes.find((r) => r.name === 'mcp-status')
      const postRoute = routes.find((r) => r.name === 'mcp-install')

      const resGet = mockRes()
      await getRoute.handler(mockReq('GET', '/api/mcp/status?refresh=1'), resGet)
      assert.equal(resGet.statusCode, 200)
      const parsedGet = JSON.parse(resGet.body)
      assert.equal(parsedGet.ok, true)
      assert.equal(parsedGet.environment.node.major, 22)

      const resPost = mockRes()
      await postRoute.handler(mockReq('POST', '/api/mcp/install', { clientId: 'antigravity', action: 'install' }), resPost)
      assert.equal(resPost.statusCode, 200)
      const parsedPost = JSON.parse(resPost.body)
      assert.equal(parsedPost.clients.find((c) => c.id === 'antigravity').status, 'configured')

      const resBad = mockRes()
      await postRoute.handler(mockReq('POST', '/api/mcp/install', { clientId: 'unknown' }), resBad)
      assert.equal(resBad.statusCode, 400)
    })

    summary()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
