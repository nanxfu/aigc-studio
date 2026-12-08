/**
 * Vast.ai REST 客户端（Provider 专用，只读预览见 vast-host-selector.js）。
 *
 * 只在 Host 进程内使用 API Key；所有请求走 `httpText`（fetch 失败自动降级 curl）。
 * 单拍、无定时器：重拉节奏由会话状态机控制。
 *
 * 关键端点（console.vast.ai/api/v0）：
 *  - POST   /bundles/                 查在租库存（选机内核使用）
 *  - PUT    /asks/{askId}/            以 ask 创建实例（注入 ssh 公钥与 onstart）
 *  - GET    /instances/{id}/          实例详情（status / ssh_host / ssh_port / ports）
 *  - DELETE /instances/{id}/          销毁实例并停止计费
 *
 * @module server/providers/vast-api
 */

import { VAST } from '../../shared/contract.js'
import { httpText } from '../net.js'
import { ProviderError } from './provider.js'

/**
 * 容器启动命令：Vast SSH 模式会替换镜像入口点，所以显式拉起 Worker，
 * 监听容器回环（外部只能经 Host 的 ssh -L 访问）。
 *
 * Token 由环境变量 `AIGC_WORKER_TOKEN` 注入（Worker 原生读取），不写进命令行、
 * 不进日志。`nohup … &` 让 onstart 立即返回，Vast 才会把实例标记为 running；
 * 日志写到工作盘便于排障。
 */
export function buildVastOnStart({
  port = VAST.workerPort,
  workDir = '/workspace',
  logFile = '/workspace/aigc-worker.log',
} = {}) {
  const quoted = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`
  return [
    'set -eu',
    `mkdir -p ${quoted(workDir)}`,
    `nohup python3 /app/worker/worker_server.py --host 127.0.0.1 --port ${Number(port)} --no-install --work-dir ${quoted(workDir)} >> ${quoted(logFile)} 2>&1 < /dev/null &`,
  ].join('\n')
}

/**
 * 组装 PUT /asks/{askId}/ 请求体。
 *
 * @param {object} input
 * @param {object} input.offer 选机内核返回的 offer（含 id / gpu_name / disk_space）
 * @param {string} input.publicKey 本次实例的 SSH 公钥（单实例一把，销毁即弃）
 * @param {string} input.onStart 容器启动脚本
 * @param {{diskGb:number}} [input.workload]
 * @param {string} [input.image]
 * @param {string} [input.label]
 */
export function buildVastCreateBody({
  offer,
  publicKey,
  onStart,
  workload = null,
  image = VAST.workerImage,
  label = 'aigc-studio',
  env = {},
} = {}) {
  const diskGb = Math.max(
    10,
    Math.ceil(
      Number(workload?.diskGb) > 0 ? Number(workload.diskGb) : Number(offer?.disk_space) || 50,
    ),
  )
  return {
    client_id: 'me',
    image,
    disk: diskGb,
    // Vast 的 onstart 在 SSH 模式替换入口点后执行；Worker 监听容器回环，
    // 外部只能经 Host 的 ssh -L 访问，不把 8765 暴露到公网。
    onstart: onStart,
    runtype: 'ssh',
    ssh_key: String(publicKey ?? '').trim(),
    label: String(label ?? 'aigc-studio').slice(0, 64),
    env: Object.fromEntries(
      Object.entries(env ?? {}).filter(
        ([, value]) => typeof value === 'string' && value.length > 0,
      ),
    ),
  }
}

/** Vast 错误体 → ProviderError；不把 API Key / 完整响应写进日志。 */
function vastErrorOf(status, text, method, pathname) {
  let detail = ''
  try {
    const parsed = JSON.parse(text)
    detail = String(parsed?.msg ?? parsed?.error ?? parsed?.message ?? parsed?.detail ?? '').trim()
  } catch {
    detail = String(text ?? '')
      .trim()
      .slice(0, 300)
  }
  const suffix = detail ? `：${detail.slice(0, 400)}` : ''
  let code = 'push_failed'
  if (!status) code = 'worker_unreachable'
  else if (status === 401 || status === 403) code = 'auth_required'
  else if (status === 404) code = 'remote_error'
  else if (status === 429) code = 'gpu_unavailable'
  else if (status >= 500) code = 'remote_error'

  let message = `Vast API ${method} ${pathname} 失败（HTTP ${status}）${suffix}`
  if (code === 'auth_required') {
    message = 'Vast API Key 无效或无权限：请在 设置 → 云端算力 → Vast.ai 重新填写后测试'
  } else if (code === 'worker_unreachable') {
    message = `Vast API 不可达${suffix || '：请检查网络或系统代理后重试'}`
  } else if (code === 'gpu_unavailable') {
    message = `Vast 当前限制了创建请求（HTTP ${status}），请稍后重试${suffix}`
  }
  const error = new ProviderError(code, message)
  error.status = status
  try {
    error.body = JSON.parse(text)
  } catch {}
  return error
}

function parseJsonStrict(text, method, pathname) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    throw new ProviderError('remote_error', `Vast API ${method} ${pathname} 返回了非 JSON 响应`)
  }
}

/**
 * 创建 Vast REST 客户端。
 *
 * @param {{ ctx?: object, fetchText?: Function, baseUrl?: string, timeoutMs?: number, log?: object }} [input]
 */
export function createVastApi({
  ctx = null,
  fetchText = httpText,
  baseUrl = VAST.apiBaseUrl,
  timeoutMs = VAST.requestTimeoutMs,
  log = null,
} = {}) {
  const root = String(baseUrl).replace(/\/+$/, '')
  const v1Root = root.endsWith('/api/v0') ? `${root.slice(0, -1)}1` : root

  async function request({
    method = 'GET',
    pathname,
    apiKey,
    body = null,
    signal = null,
    allow404 = false,
    useV1 = false,
  }) {
    const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : ''
    if (!cleanKey) {
      throw new ProviderError('auth_required', '尚未填写 Vast API Key：请在设置里填写后重试')
    }
    const targetUrl = `${useV1 ? v1Root : root}${pathname}`
    let result
    try {
      result = await fetchText(ctx, targetUrl, {
        method,
        headers: {
          Authorization: `Bearer ${cleanKey}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : null,
        timeoutMs,
        maxBytes: 4 * 1024 * 1024,
        signal: signal ?? undefined,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new ProviderError(
        'worker_unreachable',
        `无法连接 Vast API：${error?.message ?? error}`,
        {
          cause: error,
        },
      )
    }
    if (allow404 && result.status === 404) return null
    if (!result.ok) throw vastErrorOf(result.status, result.text, method, pathname)
    return parseJsonStrict(result.text, method, pathname)
  }

  return {
    /** 实例详情；404 返回 null（已被销毁 / 不存在）。 */
    getInstance({ id, apiKey, signal }) {
      return request({
        pathname: `/instances/${encodeURIComponent(String(id))}/`,
        apiKey,
        signal,
        allow404: true,
      })
    },

    /** 以 offer 创建实例。 */
    createInstance({ askId, body, apiKey, signal }) {
      return request({
        method: 'PUT',
        pathname: `/asks/${encodeURIComponent(String(askId))}/`,
        apiKey,
        body,
        signal,
      })
    },

    /** 显式向实例注入 SSH 公钥（PUT /asks/ 里的 ssh_key 在部分主机上不生效，需补 POST）。 */
    attachSshKey({ id, publicKey, apiKey, signal }) {
      return request({
        method: 'POST',
        pathname: `/instances/${encodeURIComponent(String(id))}/ssh/`,
        apiKey,
        body: { ssh_key: String(publicKey ?? '').trim() },
        signal,
      })
    },

    /** 查询当前账户余额与扣费状态（建机前预检用）。 */
    getCurrentUser({ apiKey, signal }) {
      return request({ pathname: '/users/current/', apiKey, signal })
    },

    /** 销毁实例并停止计费；404 视为已释放。 */
    destroyInstance({ id, apiKey, signal }) {
      return request({
        method: 'DELETE',
        pathname: `/instances/${encodeURIComponent(String(id))}/`,
        apiKey,
        signal,
        allow404: true,
      })
    },

    /** 查询当前在租库存 offers（POST /bundles/）。 */
    searchBundles({ body, apiKey, signal }) {
      return request({
        method: 'POST',
        pathname: '/bundles/',
        apiKey,
        body,
        signal,
      })
    },

    /** 当前账户活跃实例（排障 / 只读探测；Vast 已将列表接口迁移至 /api/v1/instances/）。 */
    listInstances({ apiKey, signal }) {
      return request({ pathname: '/instances/', apiKey, signal, useV1: true })
    },
  }
}

/** 从 PUT /asks 响应里取实例 id（不同版本返回字段形状略有差异）。 */
export function instanceIdOf(payload) {
  const candidate =
    payload?.new_contract ?? payload?.instance_id ?? payload?.id ?? payload?.instance?.id ?? null
  const number = Number(candidate)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : null
}

/** 从 GET /instances/{id}/ 响应中解包实例对象（兼容外层 `{ instances: {...} }` 包装）。 */
export function unwrapInstance(payload) {
  if (
    payload?.instances &&
    typeof payload.instances === 'object' &&
    !Array.isArray(payload.instances)
  ) {
    return payload.instances
  }
  if (payload?.instance && typeof payload.instance === 'object') {
    return payload.instance
  }
  return payload
}

/** 从 GET /instances/{id}/ 响应里取 SSH 连接信息。 */
export function sshInfoOf(payload) {
  const data = unwrapInstance(payload)
  const host = typeof data?.ssh_host === 'string' ? data.ssh_host.trim() : ''
  const rawPort = Number(data?.ssh_port ?? data?.ports?.['22/tcp']?.[0]?.HostPort)
  const port = Number.isFinite(rawPort) && rawPort > 0 ? Math.trunc(rawPort) : null
  if (!host || !port) return null
  return { host, port }
}

/** 实例状态归一：Vast 用 `actual_status` / `cur_state` 描述生命周期。 */
export function instanceStateOf(payload) {
  const data = unwrapInstance(payload)
  const actual = typeof data?.actual_status === 'string' ? data.actual_status : ''
  const current = typeof data?.cur_state === 'string' ? data.cur_state : ''
  const status = actual || current || 'unknown'
  return status.toLowerCase()
}

/** 已就绪（可建立 SSH）的状态集合。 */
export const VAST_RUNNING_STATES = Object.freeze(['running'])
/** 明确的终态（不再计费的失败状态）。 */
export const VAST_DEAD_STATES = Object.freeze(['exited', 'destroyed', 'error', 'failed'])

export default createVastApi
