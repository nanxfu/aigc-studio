/**
 * 浏览器回归用的预览服务启动器：spawn `tools/preview.mjs`（真实 Vite + React 19），
 * 等到端口可连接后返回 baseUrl 与关闭函数。
 *
 * 为什么不在测试里直接 import 预览插件：`tools/preview.mjs` 在模块顶层就会执行 main()，
 * 直接 import 会启动交互式服务 / 截图流程。spawn 独立进程与人工使用完全同一条路径。
 */

import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

function portOpen(port, timeoutMs = 500) {
  return new Promise((resolveOpen) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const done = (value) => {
      socket.destroy()
      resolveOpen(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/**
 * @param {{ port?: number }} [options]
 * @returns {Promise<{ baseUrl: string, close: () => Promise<void> }>}
 */
export async function startPreviewServer({ port = 5199 } = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'tools/preview.mjs')], {
    cwd: resolve(ROOT),
    env: { ...process.env, AIGC_PREVIEW_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  })
  let output = ''
  child.stdout?.on('data', (chunk) => { output += chunk.toString() })
  child.stderr?.on('data', (chunk) => { output += chunk.toString() })

  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    if (await portOpen(port)) break
    if (child.exitCode !== null) {
      throw new Error(`预览服务提前退出（code=${child.exitCode}）：${output.slice(-800)}`)
    }
    await new Promise((done) => setTimeout(done, 200))
  }
  if (!(await portOpen(port))) {
    child.kill()
    throw new Error(`预览服务在 30 秒内未就绪：${output.slice(-800)}`)
  }

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((done) => {
      if (child.exitCode !== null) return done()
      child.once('exit', () => done())
      child.kill()
      setTimeout(() => { try { child.kill('SIGKILL') } catch {} ; done() }, 3000)
    }),
  }
}
