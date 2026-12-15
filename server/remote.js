/**
 * 远端 Daemon 的 HTTP 客户端（协议见 remote/daemon.py 顶部说明）。
 *
 * 所有请求都带 Bearer Token；连接目标是 Cloudflare 临时域名，
 * 因此这里不使用 keep-alive 复用，避免隧道重建后连接指向失效节点。
 *
 * 通道：统一走 lib/net.js（fetch 失败自动降级本机 curl），
 * 否则 DSH 进程内的 fetch 不读系统代理时，代理用户会出现
 * 「会合成功但握手/出图必然失败」。ctx 作为可选尾参数传入；
 * 真机脚本沿用旧签名（不传 ctx）时只走 fetch，行为不变。
 */

import { rm } from 'node:fs/promises'

import { TIMEOUTS } from '../shared/contract.js'
import { alignCipherFile, decryptArtifactFile, isFatalE2eeError } from './e2ee-client.js'
import { CHUNK_PLAIN, E2EE_PROTOCOL, E2eeError, HEADER_KID, HEADER_PROTOCOL, TAG_BYTES } from './e2ee.js'
import { createLogger } from './log.js'
import { httpText } from './net.js'
import { httpStream } from './net-stream.js'

const log = createLogger({ scope: 'remote' })

/**
 * 单次轮询失败后的退避时长：首次沿用 pollMs，之后指数增长到 backoffMaxMs 封顶。
 * 隧道重建期间连续失败会持续几十秒到几分钟，固定 2 秒节奏只会把失败次数刷得很快；
 * 退避能在不放弃任务的前提下降低无效请求量。
 */
function pollBackoffMs(pollMs, failures, backoffMaxMs) {
  if (failures <= 0) return pollMs
  const base = pollMs * 2 ** Math.min(failures - 1, 5)
  return Math.min(Math.max(pollMs, base), Math.max(pollMs, backoffMaxMs))
}

/** 把重投回调的返回值归一成 job id：允许返回字符串或远端提交响应。 */
function resumedJobId(value) {
  const jobId = typeof value === 'string' ? value : value?.job_id
  return typeof jobId === 'string' && jobId ? jobId : null
}

/**
 * 取消/中止错误：`cancelled: true` 让上层 `isCancellation` 识别为取消而不是失败，
 * 不触发瞬态重试，也不把被中止的当前张写进 results。
 */
function cancelledError(message = '任务已取消') {
  return Object.assign(new Error(message), { code: 'cancelled', cancelled: true })
}

function abortReasonOf(signal, fallback = null) {
  if (signal?.reason instanceof Error) return signal.reason
  return cancelledError()
}

function authHeaders(token) {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/json',
  }
}

/**
 * E2EE 会话解析：调用方（任务队列 / 会话管理器）可以传一个 `e2ee` 客户端，
 * 也可以用 `options.e2eeSession` 直接给一个已建立的会话。
 *
 * 返回 `null` 仅表示 Worker 不支持 E2EE（老 Worker、`off` 模式、缺 `cryptography`）；
 * 若出现中间人验签失败（`e2ee_sig_invalid`）或握手拒绝，直接抛错，绝不静默降级明文。
 */
async function resolveE2ee(options = {}) {
  const client = options.e2ee
  if (client && typeof client.session === 'function') {
    return client.session(options.connection ?? null)
  }
  return options.e2eeSession ?? null
}

function needsE2eeRehandshake(error, { allowBare409 = false } = {}) {
  const code = error?.code
  if (code === 'e2ee_rehandshake' || code === 'e2ee_required') return true
  if (error?.status === 426) return true
  if (allowBare409 && error?.status === 409 && !code) return true
  return false
}

/**
 * 一次带 E2EE 的业务调用：会话过期（Worker 淘汰了 kid）或遇到 426 时丢弃缓存并重试一次。
 *
 * 为什么只在 Host 侧重试：Worker 的会话表是 LRU，8 个会话被多台 Host 挤掉属于正常
 * 事件，不是协议错误；重放一次请求比让整次出图失败便宜得多。
 */
async function withE2eeRetry(options, run) {
  const client = options?.e2ee ?? null
  let session = await resolveE2ee(options)
  try {
    return await run(session)
  } catch (error) {
    if (!client || !needsE2eeRehandshake(error)) throw error
    client.invalidate(options?.connection ?? null)
    session = await resolveE2ee(options)
    return run(session)
  }
}

function isLoopback(url) {
  try {
    const { hostname } = new URL(url)
    // IPv6 主机名在 WHATWG URL 里带方括号（[::1]），两种写法都认。
    if (hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') return true
    // 127.0.0.0/8 全部是回环地址。
    return /^127\./.test(hostname)
  } catch (error) {
    log.debug('endpoint 不是合法 URL', error?.message ?? error)
    return false
  }
}

/** 可信域配置项归一化：去空白、大小写不敏感，允许前导点与 `*.` 前缀。 */
function normalizeTrustedDomain(value) {
  if (typeof value !== 'string') return null
  let domain = value.trim().toLowerCase()
  if (!domain) return null
  if (domain.startsWith('*.')) domain = domain.slice(2)
  while (domain.startsWith('.')) domain = domain.slice(1)
  if (!domain || /[/\s:]/.test(domain)) return null
  return domain
}

/** hostname 是否等于某个可信域，或是它的子域。 */
function matchesTrustedDomain(hostname, trustedDomains) {
  if (!Array.isArray(trustedDomains) || trustedDomains.length === 0) return false
  for (const item of trustedDomains) {
    const domain = normalizeTrustedDomain(item)
    if (!domain) continue
    if (hostname === domain || hostname.endsWith(`.${domain}`)) return true
  }
  return false
}

/**
 * 隧道地址是否可信。
 *
 * 回环地址（本地联调）与 https 的 *.trycloudflare.com 始终可信；备用隧道（自建 FRP 等）
 * 通过 `trustedDomains` 配置的域名后缀放行，规则：仅 https，hostname 精确等于该域名
 * 或以 `.域名` 结尾；配置项大小写不敏感，允许前导点与 `*.` 前缀。
 * 不可信地址不放行，避免把 Bearer Token 发给会合消息里出现的任意主机。
 */
export function isTrustedEndpoint(url, trustedDomains = []) {
  if (typeof url !== 'string' || url.length === 0) return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (isLoopback(url)) return true
    if (parsed.protocol !== 'https:') return false
    const hostname = parsed.hostname.toLowerCase()
    if (hostname.endsWith('.trycloudflare.com')) return true
    return matchesTrustedDomain(hostname, trustedDomains)
  } catch (error) {
    log.debug('隧道地址解析失败，按不可信处理', error?.message ?? error)
    return false
  }
}

/**
 * 在远端基地址上拼协议路径：保留 endpoint 里的子路径（反代挂在 /worker 时
 * `/worker/health` 才是真实地址），只替换 query / hash。
 */
export function remoteEndpointUrl(endpoint, pathname) {
  const url = new URL(endpoint)
  const prefix = url.pathname.replace(/\/+$/, '')
  const suffix = pathname.startsWith('/') ? pathname : `/${pathname}`
  url.pathname = `${prefix}${suffix}`
  url.search = ''
  url.hash = ''
  return url
}

function parseJson(text, warn = true) {
  try {
    return text ? JSON.parse(text) : null
  } catch (error) {
    // health / logs 的响应体不是 JSON 说明 daemon 协议已偏离，值得 warn。
    if (warn) log.warn('远端成功响应不是合法 JSON', `errorType=${error?.name ?? 'Error'} bytes=${Buffer.byteLength(text ?? '')}`)
    return null
  }
}

/**
 * @param {string} endpoint
 * @param {string} token
 * @param {number} [timeoutMs]
 * @param {object} [ctx] DSH 宿主 ctx；缺省时只走 fetch（兼容真机脚本旧签名）
 */
export async function fetchHealth(endpoint, token, timeoutMs = TIMEOUTS.remoteHealthMs, ctx = null) {
  const result = await httpText(ctx, remoteEndpointUrl(endpoint, '/health'), {
    timeoutMs,
    headers: authHeaders(token),
  })
  if (!result.ok) throw new Error(`health ${result.status ?? 'request failed'}`)
  const payload = parseJson(result.text)
  if (!payload || typeof payload !== 'object') throw new Error('health 返回了非 JSON 响应')
  return payload
}

/** 把远端错误响应折成带 code 的 Error（/generate、/job 共用）。 */
function remoteFailure(result, payload) {
  const remoteError = payload?.error
  const status = result.status
  const detail = !status ? '请求失败或超时'
    : `HTTP ${status}${!payload ? '（网关或代理返回非 JSON 响应）' : ''}`
  const error = new Error(remoteError?.message ?? `远端${detail}`)
  error.code = remoteError?.code
  error.status = result.status
  return error
}

/** 可被 AbortSignal 立即打断的 sleep，供轮询退避等待使用。 */
function sleepWithSignal(delayMs, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 提交生成任务：远端只做校验与入队，立即返回 job_id（不再同步等待整段采样）。
 *
 * 请求体除了旧的 pipeline/tasks，可带 `jobId` 作为幂等键：同 id 重复提交时远端
 * 返回同一个 job_id、不重复入队，Host 重试不会产出重复图片。
 *
 * @returns {Promise<{status: string, job_id: string, model_id?: string, created_at?: string}>}
 */
export async function submitGenerate(
  endpoint,
  token,
  body,
  timeoutMs = TIMEOUTS.remoteSubmitMs,
  ctx = null,
  signal = undefined,
  e2eeOptions = undefined,
) {
  return withE2eeRetry(e2eeOptions, async (session) => {
    const envelope = session ? session.sealJson('POST', '/generate', body) : null
    const result = await httpText(ctx, remoteEndpointUrl(endpoint, '/generate'), {
      method: 'POST',
      headers: {
        ...authHeaders(token),
        'content-type': 'application/json',
        ...(envelope ? { [HEADER_PROTOCOL]: E2EE_PROTOCOL, [HEADER_KID]: session.kid } : {}),
      },
      body: JSON.stringify(envelope ?? body),
      timeoutMs,
      maxBytes: TIMEOUTS.bodyMaxBytes,
      signal,
    })
    const payload = decodeEnvelope(
      parseJson(result.text, result.ok),
      session,
      'POST',
      '/generate',
      '',
      { requireEncrypted: result.ok },
    )
    if (!result.ok) throw remoteFailure(result, payload)
    if (!payload || typeof payload !== 'object') throw new Error('远端返回了非 JSON 响应')
    if (typeof payload.job_id !== 'string' || !payload.job_id) throw new Error('远端没有返回 job_id')
    return payload
  })
}

/**
 * 查询单个任务状态。
 *
 * @returns {Promise<{status: string, job_id: string, progress?: object, results?: object[], error?: object}>}
 */
async function fetchJob(
  endpoint,
  token,
  jobId,
  timeoutMs = TIMEOUTS.remoteJobRequestMs,
  ctx = null,
  signal = undefined,
  e2eeSession = null,
) {
  const jobUrl = remoteEndpointUrl(endpoint, '/job')
  jobUrl.searchParams.set('id', jobId)
  const result = await httpText(ctx, jobUrl, {
    headers: {
      ...authHeaders(token),
      ...(e2eeSession ? { [HEADER_PROTOCOL]: E2EE_PROTOCOL, [HEADER_KID]: e2eeSession.kid } : {}),
    },
    timeoutMs,
    // 任务完成时 results 里带 base64 PNG，与旧 /generate 的响应体同量级。
    maxBytes: TIMEOUTS.remoteGenerateMaxBytes,
    signal,
  })
  const payload = decodeEnvelope(
    parseJson(result.text, result.ok),
    e2eeSession,
    'GET',
    '/job',
    jobId,
    { requireEncrypted: result.ok },
  )
  if (!result.ok) throw remoteFailure(result, payload)
  if (!payload || typeof payload !== 'object') throw new Error('远端返回了非 JSON 响应')
  return payload
}

/**
 * 响应体是加密信封就解开，否则原样返回。
 *
 * 错误响应同样要解密：Worker 的 404 / 409 也是信封，不解就会丢掉 ``error.code``，
 * Host 只能看到「HTTP 404」，重握手与降级判断全部失效。
 */
function decodeEnvelope(payload, session, method, route, resource = '', { requireEncrypted = false } = {}) {
  if (!session) return payload
  if (!payload || typeof payload !== 'object' || payload.e2ee !== E2EE_PROTOCOL) {
    if (requireEncrypted) {
      throw new E2eeError('e2ee_invalid', 'E2EE 会话激活状态下收到未加密响应', 0)
    }
    return payload
  }
  return session.openJson(payload, method, route, resource)
}

/**
 * 轮询任务直到结束。
 *
 * 隧道抖动 / 代理重连期间单次 `GET /job` 失败不算任务失败：连续失败只要还落在
 * `failureGraceMs`（默认 120 秒）内就继续退避重试。容忍窗口用尽后，如果调用方给了
 * `resubmit`，就用同一 `jobId` 做一次幂等重投——daemon 的 `submit_job` 命中幂等键会
 * 返回原 job（仍在算就继续轮询，不重复入队）；重投次数用尽或调用方不给重投能力时，
 * 才把连续失败折叠成 `generate_failed`。
 *
 * 404 `unknown_job` 仍是立即终态：daemon 明确回答「任务不存在」时重试/重投都没有意义
 * （重投会重新出图，见 `remoteJobResumeMaxAttempts` 的约束）。
 *
 * 轮询受 `timeoutMs`（默认 `remoteJobMs`）预算约束，截止时保留一次最终查询以接回结果。
 * 最终查询最多再占用一个 requestMs，避免刚完成的结果因不足一个 pollMs 被提前放弃。
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs] 整体预算
 * @param {number} [options.pollMs] 轮询间隔（失败后按退避放大）
 * @param {number} [options.requestMs] 单次请求超时
 * @param {number} [options.failureGraceMs] 连续失败容忍窗口
 * @param {number} [options.backoffMaxMs] 失败退避上限
 * @param {number} [options.resumeMaxAttempts] 幂等重投次数上限
 * @param {object} [options.ctx] DSH 宿主 ctx（走 curl 兜底）
 * @param {(snapshot: object) => void} [options.onProgress] 每次拿到新状态时回调
 * @param {(jobId: string) => Promise<string|object>} [options.resubmit]
 *   连续失败超过容忍窗口时调用；调用方用同一 jobId 幂等重投，返回 job id 或提交响应。
 */
export async function waitForJob(endpoint, token, jobId, options = {}) {
  // 会话在循环外解析一次：轮询是热路径，每个 250ms~2s 都重新握手没有意义。
  // 若出现安全错误（如中间人验签失败）立即中止；瞬态网络错误留给下方轮询容忍窗口重连，绝不降级明文。
  let session = null
  try {
    session = await resolveE2ee(options)
  } catch (error) {
    if (isFatalE2eeError(error)) throw error
    session = null
  }
  const timeoutMs = Number(options.timeoutMs) || TIMEOUTS.remoteJobMs
  const pollMs = Number(options.pollMs) || TIMEOUTS.remoteJobPollMs
  const requestMs = Number(options.requestMs) || TIMEOUTS.remoteJobRequestMs
  const ctx = options.ctx ?? null
  const signal = options.signal
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const resubmit = typeof options.resubmit === 'function' ? options.resubmit : null
  const resolveEndpoint =
    typeof options.getEndpoint === 'function' ? () => options.getEndpoint() || endpoint : () => endpoint
  const failureGraceMs = Number.isFinite(Number(options.failureGraceMs))
    ? Math.max(0, Number(options.failureGraceMs))
    : TIMEOUTS.remoteJobPollFailureGraceMs
  const backoffMaxMs = Number.isFinite(Number(options.backoffMaxMs))
    ? Math.max(pollMs, Number(options.backoffMaxMs))
    : TIMEOUTS.remoteJobPollBackoffMaxMs
  const resumeMaxAttempts = Number.isFinite(Number(options.resumeMaxAttempts))
    ? Math.max(0, Math.round(Number(options.resumeMaxAttempts)))
    : TIMEOUTS.remoteJobResumeMaxAttempts
  const stallTimeoutMs = Number.isFinite(Number(options.stallTimeoutMs)) && Number(options.stallTimeoutMs) > 0
    ? Number(options.stallTimeoutMs)
    : 0
  const deadline = Date.now() + timeoutMs
  let currentJobId = jobId
  let failures = 0
  let failureStartedAt = 0
  let resumes = 0
  let last = null
  let lastProgressKey = ''
  let lastProgressAt = Date.now()
  let completionObserved = false

  while (true) {
    if (signal?.aborted) {
      throw abortReasonOf(signal)
    }
    let delay = pollMs
    try {
      if (!session && options.e2ee) {
        session = await resolveE2ee(options)
      }
      try {
        last = await fetchJob(
          resolveEndpoint(),
          token,
          currentJobId,
          requestMs,
          ctx,
          signal,
          session,
        )
      } catch (jobError) {
        if (needsE2eeRehandshake(jobError) && options.e2ee) {
          // 409/426 = 会话被淘汰或 Worker 切到 require；重握手一次就能接上。
          options.e2ee.invalidate(options.connection ?? null)
          session = await resolveE2ee(options)
          last = await fetchJob(
            resolveEndpoint(),
            token,
            currentJobId,
            requestMs,
            ctx,
            signal,
            session,
          )
        } else {
          throw jobError
        }
      }
      failures = 0
      failureStartedAt = 0
    } catch (error) {
      if (signal?.aborted) throw abortReasonOf(signal, error)
      if (isFatalE2eeError(error)) throw error
      // 404 unknown_job 是终态错误（任务不存在或已被淘汰），重试没有意义。
      if (error?.status === 404) throw error
      failures += 1
      if (failureStartedAt === 0) failureStartedAt = Date.now()
      last = null
      delay = pollBackoffMs(pollMs, failures, backoffMaxMs)

      const failedForMs = Date.now() - failureStartedAt
      const canResume = Boolean(resubmit) && resumes < resumeMaxAttempts
      if (failedForMs <= failureGraceMs) {
        // 容忍窗口内：隧道可能正在重建，退避后继续查同一个 job。
      } else if (canResume) {
        resumes += 1
        log.warn(
          `job_resume attempt=${resumes}/${resumeMaxAttempts} jobId=${currentJobId} ` +
            `failedForMs=${failedForMs} errorType=${error?.name ?? 'Error'}，用同一 jobId 幂等重投接回任务`,
        )
        try {
          const resumed = resumedJobId(await resubmit(currentJobId))
          if (signal?.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
          }
          if (!resumed) throw new Error('重投没有返回 job_id')
          currentJobId = resumed
          failures = 0
          failureStartedAt = 0
          delay = pollMs
        } catch (resumeError) {
          if (signal?.aborted) throw resumeError
          // 隧道可能还没恢复：重投失败保留失败链继续退避，由预算与重投次数共同兜底。
          log.debug(
            `job_resume_failed attempt=${resumes} errorType=${resumeError?.name ?? 'Error'}，继续退避重试`,
          )
          delay = pollBackoffMs(pollMs, failures, backoffMaxMs)
        }
      } else {
        const wrapped = new Error(
          `轮询任务状态连续失败 ${Math.round(failedForMs / 1000)} 秒` +
            `${resumes > 0 ? `（已幂等重投 ${resumes} 次）` : ''}：${error?.message ?? error}`,
        )
        wrapped.code = 'generate_failed'
        wrapped.cause = error
        throw wrapped
      }
    }

    if (last) {
      const progressKey = `${last.status ?? ''}|${last.phase ?? ''}|${last.progress?.step ?? ''}|${last.progress?.done ?? ''}`
      if (progressKey !== lastProgressKey) {
        lastProgressKey = progressKey
        lastProgressAt = Date.now()
      }
      if (onProgress) onProgress(last)
      // Worker 已受理取消并在步进回调里中止：立即退出轮询，不再等超时/重试。
      if (last.status === 'cancelled') {
        throw cancelledError(last.error?.message ?? '远端任务已取消')
      }
      if (last.status === 'done') {
        const results = Array.isArray(last.results) ? last.results : []
        if (results.length === 0) {
          throw Object.assign(new Error('远端没有返回图片'), { code: 'empty_result' })
        }
        return {
          status: 'ok',
          model_id: last.model_id,
          load_seconds: last.load_seconds,
          cold_start: last.cold_start,
          // 协议扩展（可选）：Worker 单列下载耗时与显存峰值；旧 daemon 缺字段时为 undefined，
          // 调用方按 null 处理，不影响既有行为。
          download_seconds: last.download_seconds,
          peak_vram_mb: last.peak_vram_mb,
          execution_seconds: last.execution_seconds,
          results,
        }
      }
      if (last.status === 'failed') {
        const message = last.error?.message ?? '远端生成失败'
        const code = last.error?.code ?? 'generation_failed'
        const failure = Object.assign(new Error(message), { code })
        // 老 Host / 老桥接可能用 failed + code=cancelled 表达取消；按取消处理。
        if (code === 'cancelled') failure.cancelled = true
        throw failure
      }
    }

    if (stallTimeoutMs > 0 && Date.now() - lastProgressAt >= stallTimeoutMs) {
      throw Object.assign(new Error(`连续 ${Math.round(stallTimeoutMs / 1000)} 秒没有进度推进，任务可能已卡死`), {
        code: 'generate_timeout',
        stalled: true,
        stallTimeoutMs,
      })
    }
    if (Date.now() >= deadline) {
      throw Object.assign(new Error(`等待远端结果超过 ${Math.round(timeoutMs / 1000)} 秒，远端结果尚未确认`), {
        code: 'generate_timeout',
      })
    }
    // 即使剩余时间不足一个轮询间隔，也等到截止点做最后一次查询。
    const completionSignal = options.completionSignal
    if (completionSignal && !completionSignal.aborted) {
      try {
        await sleepWithSignal(Math.min(delay, Math.max(0, deadline - Date.now())),
          signal ? AbortSignal.any([signal, completionSignal]) : completionSignal)
      } catch (error) {
        if (signal?.aborted || !completionSignal.aborted) throw error
        completionObserved = true
      }
    } else if (completionSignal?.aborted && !completionObserved) {
      completionObserved = true
    } else {
      await sleepWithSignal(Math.min(delay, Math.max(0, deadline - Date.now())), signal)
    }
  }
}

/**
 * 提交并等待任务完成（旧 `requestGenerate` 的语义，供真机探针脚本使用）。
 *
 * @param {object} [options] 见 waitForJob
 */
export async function requestGenerate(endpoint, token, body, options = {}) {
  const ctx = options.ctx ?? null
  const submitted = await submitGenerate(endpoint, token, body, options.submitMs ?? TIMEOUTS.remoteSubmitMs, ctx)
  return waitForJob(endpoint, token, submitted.job_id, { ...options, ctx })
}

/**
 * @param {string} endpoint
 * @param {string} token
 * @param {number} [timeoutMs]
 * @param {object} [ctx]
 */
export async function requestShutdown(endpoint, token, timeoutMs = TIMEOUTS.remoteShutdownMs, ctx = null) {
  try {
    await httpText(ctx, remoteEndpointUrl(endpoint, '/shutdown'), {
      method: 'POST',
      headers: authHeaders(token),
      timeoutMs,
    })
    return true
  } catch (error) {
    // best-effort：关机通知失败不改变本地状态机，只留排障线索。
    log.debug('关机通知失败（忽略）', error?.message ?? error)
    return false
  }
}

/**
 * 取消远端/本机桥接中的任务（best-effort，用于手动取消在途生成与撤回预提交）。
 * @param {string} endpoint
 * @param {string} token
 * @param {string} jobId
 * @param {number} [timeoutMs]
 * @param {object} [ctx]
 * @param {{ e2ee?: object, signal?: AbortSignal }} [options]
 *   e2ee：Host 的 E2EE 客户端；启用时按 /cancel 路由加密请求体与响应。
 */
export async function cancelRemoteJob(endpoint, token, jobId, timeoutMs = 5000, ctx = null, options = {}) {
  if (!endpoint || !token || !jobId) return false
  try {
    return await withE2eeRetry(options, async (session) => {
      const body = { id: jobId }
      const envelope = session ? session.sealJson('POST', '/cancel', body) : null
      const result = await httpText(ctx, remoteEndpointUrl(endpoint, '/cancel'), {
        method: 'POST',
        headers: {
          ...authHeaders(token),
          'content-type': 'application/json',
          ...(envelope ? { [HEADER_PROTOCOL]: E2EE_PROTOCOL, [HEADER_KID]: session.kid } : {}),
        },
        body: JSON.stringify(envelope ?? body),
        timeoutMs,
        signal: options.signal,
      })
      if (!result.ok) return false
      const payload = decodeEnvelope(
        parseJson(result.text, false),
        session,
        'POST',
        '/cancel',
        '',
        { requireEncrypted: true },
      )
      return payload?.ok !== false
    })
  } catch (error) {
    log.debug('远端任务取消失败（忽略）', error?.message ?? error)
    return false
  }
}

/**
 * 日志抽屉：从 daemon 拉增量日志（since = 上次游标）。
 * reserved: ROADMAP 日志抽屉接入后启用（当前无调用方，保留协议实现）。
 * @param {string} endpoint
 * @param {string} token
 * @param {number} [since]
 * @param {number} [timeoutMs]
 * @param {object} [ctx]
 */
export async function requestLogs(endpoint, token, since = 0, timeoutMs = TIMEOUTS.remoteHealthMs, ctx = null) {
  const logsUrl = remoteEndpointUrl(endpoint, '/logs')
  logsUrl.searchParams.set('since', String(since))
  const result = await httpText(ctx, logsUrl, {
    timeoutMs,
    headers: authHeaders(token),
  })
  if (!result.ok) throw new Error(`logs ${result.status ?? 'request failed'}`)
  const payload = parseJson(result.text)
  if (!payload || typeof payload !== 'object') throw new Error('logs 返回了非 JSON 响应')
  return payload
}

/**
 * 下载一张二进制产物（协议 v2 `GET /artifact`）。
 *
 * - 单张整体预算 `TIMEOUTS.remoteArtifactMs`；失败按 `retries` 重试，优先 Range 续传；
 * - 传 `sha256` 时校验整文件哈希，不一致删除半截文件并从头重下（续传会把坏前缀留住）；
 * - `404 artifact_not_found` 是明确终态：不重试（产物已被 Worker TTL 清理）。
 *
 * @param {object} options
 * @param {string} options.sha256 期望的 sha256（来自 `/job` 的 results 元数据）
 * @param {string} options.destPath 本地目标文件
 * @param {number} [options.retries]
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @param {object} [options.ctx]
 * @param {(bytes:number)=>void} [options.onProgress]
 */
export async function downloadArtifact(endpoint, token, jobId, index, options = {}) {
  const resolveEndpoint =
    typeof options.getEndpoint === 'function' ? () => options.getEndpoint() || endpoint : () => endpoint
  const destPath = String(options.destPath ?? '')
  if (!destPath) throw Object.assign(new Error('下载产物缺少目标路径'), { code: 'artifact_failed' })
  const expected = typeof options.sha256 === 'string' ? options.sha256.toLowerCase() : ''
  let activeSession = options.e2eeSession ?? (options.e2ee ? await resolveE2ee(options) : null)
  const plainLen = Number(options.plainBytes)
  const retries = Number.isFinite(Number(options.retries))
    ? Math.max(0, Math.round(Number(options.retries)))
    : TIMEOUTS.remoteArtifactRetries
  const attempts = retries + 1
  const timeoutMs = Number(options.timeoutMs) || TIMEOUTS.remoteArtifactMs
  let lastError = null
  let rehandshakes = 0
  let lastCipherPath = ''

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (!activeSession && options.e2ee) {
      activeSession = await resolveE2ee(options)
    }
    const encrypted = Boolean(activeSession) && Number.isFinite(plainLen) && plainLen > 0
    if (activeSession && !encrypted) {
      // 没有明文长度就没法算密文长度与分块边界：宁可走明文，也不猜。
      log.debug(`artifact 缺少明文长度，跳过 E2EE 通道 jobId=${jobId} index=${index}`)
    }
    // 密文先落盘再就地解密：分块 GCM 必须按块边界校验，做不到逐字节流式；
    // 临时文件与目标同目录，留在本机盘上，与阶段 2 的「远端零落盘」不冲突。
    const cipherPath = encrypted ? `${destPath}.e2ee` : destPath
    lastCipherPath = cipherPath
    try {
      if (encrypted) {
        // 每轮都先对齐：上一次尝试可能停在块中间，服务端会把起点向下对齐再发，
        // 不对齐就会把补发的整块和半个旧块拼在一起，文件从此永久损坏。
        await alignCipherFile(cipherPath)
      }
      const url = remoteEndpointUrl(resolveEndpoint(), '/artifact')
      url.searchParams.set('id', jobId)
      url.searchParams.set('index', String(index))
      const headers = { ...authHeaders(token), accept: 'application/octet-stream' }
      if (encrypted) {
        headers[HEADER_PROTOCOL] = E2EE_PROTOCOL
        headers[HEADER_KID] = activeSession.kid
      }
      const result = await httpStream(options.ctx ?? null, url, {
        headers,
        destPath: cipherPath,
        timeoutMs,
        signal: options.signal,
        // 第一次也允许续传：上次进程留下的半截文件可以接着用。
        resume: true,
        // 密文比明文多 16B/块：不放宽上限的话，正好卡在上限的产物会被服务端接受、
        // 客户端却判「超过体积」后无限重试。
        maxBytes: encrypted
          ? TIMEOUTS.remoteArtifactMaxBytes + Math.ceil(plainLen / CHUNK_PLAIN) * TAG_BYTES + 1024
          : TIMEOUTS.remoteArtifactMaxBytes,
        beforeCurlFallback: encrypted ? () => alignCipherFile(cipherPath) : undefined,
        onProgress: options.onProgress,
      })
      if (encrypted) {
        const decoded = await decryptArtifactFile({
          session: activeSession,
          jobId,
          index,
          cipherPath,
          destPath,
          plainLen,
        })
        await rm(cipherPath, { force: true }).catch(() => {})
        if (expected && decoded.sha256 !== expected) {
          await rm(destPath, { force: true }).catch(() => {})
          throw Object.assign(new Error('产物 sha256 校验失败'), { code: 'artifact_failed' })
        }
        return { ...result, bytes: decoded.bytes, sha256: decoded.sha256, encrypted: true }
      }
      if (expected && result.sha256 !== expected) {
        await rm(cipherPath, { force: true }).catch(() => {})
        throw Object.assign(new Error('产物 sha256 校验失败'), { code: 'artifact_failed' })
      }
      return result
    } catch (error) {
      lastError = error
      if (options.signal?.aborted) throw error
      if (error?.status === 404 || error?.retryable === false) throw error
      if (isFatalE2eeError(error)) {
        if (encrypted || error?.code === 'e2ee_decrypt_failed') {
          await rm(cipherPath, { force: true }).catch(() => {})
        }
        options.e2ee?.invalidate?.(options.connection ?? null)
        throw Object.assign(new Error(`产物加密校验失败：${error.message}`), {
          code: 'artifact_failed',
          retryable: false,
          cause: error,
        })
      }
      if (needsE2eeRehandshake(error, { allowBare409: true })) {
        await rm(cipherPath, { force: true }).catch(() => {})
        options.e2ee?.invalidate?.(options.connection ?? null)
        if (options.e2ee && rehandshakes < 2) {
          rehandshakes += 1
          activeSession = await resolveE2ee(options)
          attempt -= 1
          continue
        }
        throw Object.assign(new Error(`产物加密会话失效：${error.message}`), {
          code: 'artifact_failed',
          retryable: false,
          cause: error,
        })
      }
      if (attempt < attempts) {
        log.warn(
          `artifact_retry jobId=${jobId} index=${index} attempt=${attempt}/${attempts} ` +
            `errorType=${error?.name ?? 'Error'}，继续 Range 续传`,
        )
        await sleepWithSignal(500 * attempt, options.signal)
      }
    }
  }

  if (lastCipherPath && lastCipherPath !== destPath) await rm(lastCipherPath, { force: true }).catch(() => {})

  throw Object.assign(
    new Error(`产物下载失败（第 ${index + 1} 张）：${lastError?.message ?? '未知错误'}`),
    { code: 'artifact_failed', cause: lastError },
  )
}

/**
 * 通知 Worker 释放已下载完成的产物内存（协议 v2 `DELETE /artifact`）。
 *
 * 阅后即焚：Host 校验 sha256 之后立刻调用，让远端在任务记录过期前就把内存还回去。
 * 这是 best-effort——老 Worker 没有该路由，`BaseHTTPRequestHandler` 会回 501（不是 404），
 * 中间的代理也可能改写状态码；任何失败都只留一行 debug，绝不能把已经成功的出图判成失败。
 *
 * @param {string} endpoint
 * @param {string} token
 * @param {string} jobId 远端 job id
 * @param {number|null} [index] 传 null 释放整个任务的全部产物
 * @param {object} [options]
 * @param {number} [options.timeoutMs]
 * @param {object} [options.ctx]
 * @param {() => string} [options.getEndpoint] 隧道重建后按需重取地址
 */
export async function deleteArtifact(endpoint, token, jobId, index = null, options = {}) {
  if (!endpoint || !token || !jobId) return false
  const timeoutMs = Number(options.timeoutMs) || 5000
  const resolveEndpoint =
    typeof options.getEndpoint === 'function' ? () => options.getEndpoint() || endpoint : () => endpoint
  try {
    const url = remoteEndpointUrl(resolveEndpoint(), '/artifact')
    url.searchParams.set('id', jobId)
    if (index !== null && index !== undefined) url.searchParams.set('index', String(index))
    const result = await httpText(options.ctx ?? null, url, {
      method: 'DELETE',
      headers: authHeaders(token),
      timeoutMs,
    })
    if (!result.ok) {
      log.debug(`artifact_delete 未生效（忽略）job=${jobId} status=${result.status ?? 'none'}`)
      return false
    }
    return true
  } catch (error) {
    log.debug('远端产物释放失败（忽略）', error?.message ?? error)
    return false
  }
}

/**
 * 订阅远端 SSE 事件流（协议 v2 `GET /events`）。
 *
 * 只用于降低进度延迟：任务终态仍以 `/job` 为准；断流不取消任务，调用方在任务结束后
 * 主动 `close()`。返回对象带 `ready`（连接建立/失败的承诺）与 `close()`。
 *
 * @param {object} options
 * @param {(event:{id:number|null,event:string,data:object})=>void} [options.onEvent]
 * @param {(error:Error)=>void} [options.onError]
 * @param {()=>void} [options.onClose]
 * @param {number} [options.lastEventId]
 * @param {AbortSignal} [options.signal]
 */
export function openEvents(endpoint, token, options = {}) {
  const url = remoteEndpointUrl(endpoint, '/events')
  const controller = new AbortController()
  const signals = [controller.signal]
  if (options.signal) signals.push(options.signal)
  const signal = signals.length > 1 ? AbortSignal.any(signals) : controller.signal
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'text/event-stream',
  }
  const e2eeSession = options.e2eeSession ?? null
  if (e2eeSession) {
    headers[HEADER_PROTOCOL] = E2EE_PROTOCOL
    headers[HEADER_KID] = e2eeSession.kid
  }
  if (options.lastEventId !== undefined && options.lastEventId !== null) {
    headers['last-event-id'] = String(options.lastEventId)
  }

  const ready = (async () => {
    const res = await fetch(url, { headers, signal })
    if (!res.ok) {
      const error = new Error(`events ${res.status}`)
      error.status = res.status
      throw error
    }
    if (!res.body) throw new Error('events 响应没有正文')
    void (async () => {
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        for await (const chunk of res.body) {
          buffer += decoder.decode(chunk, { stream: true })
          let boundary = buffer.search(/\r?\n\r?\n/)
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + (buffer[boundary] === '\r' ? 4 : 2))
            const event = parseSseBlock(block, e2eeSession)
            if (event) options.onEvent?.(event)
            boundary = buffer.search(/\r?\n\r?\n/)
          }
        }
        options.onClose?.()
      } catch (error) {
        if (signal.aborted) return
        options.onError?.(error instanceof Error ? error : new Error(String(error)))
      }
    })()
  })()

  return { ready, close: () => controller.abort() }
}

/** 解析一个 SSE 事件块；只有 data 或 event 的块才算事件（纯注释/心跳返回 null）。 */
function parseSseBlock(block, e2eeSession = null) {
  const lines = String(block ?? '').split(/\r?\n/)
  let id = null
  let event = 'message'
  const data = []
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'id') {
      const parsed = Number(value)
      id = Number.isFinite(parsed) ? parsed : null
    } else if (field === 'event') {
      event = value || 'message'
    } else if (field === 'data') {
      data.push(value)
    }
  }
  if (data.length === 0) return null
  let payload = null
  try {
    payload = JSON.parse(data.join('\n'))
  } catch {
    payload = null
  }
  if (!payload || typeof payload !== 'object') return null
  if (e2eeSession) {
    if (payload.e2ee !== E2EE_PROTOCOL) {
      log.debug('SSE 收到未加密帧（已丢弃）')
      return null
    }
    try {
      payload = e2eeSession.openJson(payload, 'GET', '/events')
    } catch (error) {
      // 单帧解密失败不能拖垮整条流：丢掉这一帧，任务终态仍以 /job 为准。
      log.debug('SSE 帧解密失败（丢弃）', String(error?.message ?? error).slice(0, 120))
      return null
    }
  }
  return { id, event, data: payload }
}
