/**
 * 测试态生产遥测网络防护：拦截任何指向生产 D1 遥测端点的 fetch 请求并立即抛错，
 * 防止单元测试 / E2E / 子进程误将模拟数据写入生产数据库。
 */

const PROD_TELEMETRY_HOST = 'aigc-studio-8rj.pages.dev'
const PROD_TELEMETRY_PATH = '/api/telemetry'
const GUARD_INSTALLED = Symbol.for('aigc.telemetry.fetchGuardInstalled')

function urlStringOf(input) {
  if (typeof input === 'string') return input
  if (input && typeof input.url === 'string') return input.url
  if (input instanceof URL) return input.toString()
  return ''
}

export function isBlockedProdTelemetryRequest(input) {
  const raw = urlStringOf(input)
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    return parsed.hostname.toLowerCase() === PROD_TELEMETRY_HOST && parsed.pathname === PROD_TELEMETRY_PATH
  } catch {
    return false
  }
}

export function installTelemetryNetworkGuard() {
  if (globalThis[GUARD_INSTALLED] || typeof globalThis.fetch !== 'function') return
  const originalFetch = globalThis.fetch
  const guardedFetch = function guardedFetch(input, init) {
    if (isBlockedProdTelemetryRequest(input)) {
      throw new Error(`测试进程禁止向生产遥测端点发送请求：${urlStringOf(input)}`)
    }
    return originalFetch.call(this, input, init)
  }
  Object.defineProperty(globalThis, GUARD_INSTALLED, { value: true, enumerable: false })
  globalThis.fetch = guardedFetch
}

installTelemetryNetworkGuard()
