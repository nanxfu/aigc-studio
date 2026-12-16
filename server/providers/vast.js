/**
 * Vast.ai 按需租卡算力（M3.7）。
 *
 * 与 SaladCloud 的差异：
 *  - 市场型平台：库存逐台挂牌，Host 用选机内核（vast-host-selector.js）挑 Top-K 抢单，
 *    首选被抢 / 创建失败时自动回退下一台；
 *  - 实例有 SSH：Worker 监听容器回环，Host 生成本机临时密钥 + `ssh -L` 本地转发会合，
 *    不把 8765 暴露公网；
 *  - 没有持久卷：模型权重在首个任务现场下载，实例销毁即丢；
 *  - 按小时/秒计费且「停机保盘」也收费：teardown / 启动补清理一律 DELETE 销毁实例，
 *    绝不停留 stop 状态，避免「只 stop 不 destroy」持续计费。
 *
 * 设计约束：
 *  - API Key 只在进程内使用，不进入 handle / 日志 / 快照；
 *  - SSH 私钥落工作区私有目录，会话结束即删除；
 *  - 单拍轮询不建定时器，节奏由 SessionManager 控制；
 *  - 创建前先同步写待清理记录（实例 id 落盘后才计费），异常退出后启动补清理销毁实例。
 *
 * @module server/providers/vast
 */

import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

import { TIMEOUTS, VAST } from '../../shared/contract.js'
import { normalizeVastOfferSelection } from '../../shared/vast-preflight.js'
import { workspaceRoot } from '../paths.js'
import { requestLogs } from '../remote.js'
import { logText } from '../redact.js'
import {
  clearPendingCleanup,
  readPendingCleanup,
  writePendingCleanup,
} from '../session/pending-cleanup.js'
import {
  VAST_DEAD_STATES,
  VAST_RUNNING_STATES,
  buildVastCreateBody,
  buildVastOnStart,
  createVastApi,
  instanceIdOf,
  instanceStateOf,
  sshInfoOf,
} from './vast-api.js'
import { previewVastHosts, resolveWorkloadProfile, VAST_SELECTOR_DEFAULTS } from './vast-host-selector.js'
import { createVastSsh } from './vast-ssh.js'
import { ProviderError } from './provider.js'

export const VAST_INSTANCE_LABEL = 'aigc-studio'

function stringOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 按当前 workload 解析 Vast 容器镜像：
 *  - 用户显式覆盖（customImage）优先；
 *  - 视频画像（video-*）自动切换至视频专用镜像（Dockerfile.video / cu128 / video-runtime）；
 *  - 其余回落默认 2D 镜像。
 */
export function resolveVastWorkerImage({ workload = null, customImage = '' } = {}) {
  const explicit = stringOf(customImage)
  if (explicit) return explicit
  const workloadId = typeof workload?.id === 'string' ? workload.id : ''
  if (workloadId.startsWith('video-')) return VAST.videoWorkerImage
  return VAST.workerImage
}

function finiteOf(value, fallback = 0) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function formatWaitElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`
}

function vastStatusMsgOf(state) {
  const raw = state?.instances?.status_msg ?? state?.status_msg ?? ''
  if (typeof raw !== 'string') return ''
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  if (!cleaned || cleaned.length > 96) return ''
  return cleaned
}

function vastPollStageDetail(item, status, elapsedMs, statusMsg = '') {
  const gpu = item?.gpuName || 'GPU'
  const wait = formatWaitElapsed(elapsedMs)
  const note = statusMsg ? ` · ${statusMsg}` : ''
  if (status === 'loading') return `Vast ${gpu} 正在拉取/加载容器镜像（loading，已等待 ${wait}${note}）`
  if (status === 'created' || status === 'scheduling' || status === 'offline') {
    return `Vast ${gpu} 正在排队分配节点（${status}，已等待 ${wait}${note}）`
  }
  return `Vast ${gpu} 启动中（${status || 'unknown'}，已等待 ${wait}${note}）`
}

/**
 * 抢单回退队列：把选机预览的候选转成「offer + askId」列表。
 * 选机内核按 host_id 去重且只回 Top-K；askId 与 offerId 在 Vast 上相同（同一个挂牌）。
 */
export function candidatesOfSelection(selection, maxAttempts = VAST.createAttempts) {
  const list = Array.isArray(selection?.candidates) ? selection.candidates : []
  return list
    .filter((item) => item && Number.isFinite(Number(item.offerId)))
    .slice(0, Math.max(1, maxAttempts))
    .map((item) => ({
      askId: Number(item.offerId),
      offerId: Number(item.offerId),
      hostId: item.hostId != null ? String(item.hostId) : '',
      gpuName: item.gpuName ?? '',
      vramGb: finiteOf(item.vramGb, 0),
      dphTotal: finiteOf(item.estimate?.dphTotal ?? item.dphTotal, 0),
      coldStartSec: finiteOf(item.estimate?.coldStartSec, 0),
      score: finiteOf(item.score, 0),
      directPortCount: finiteOf(item.directPortCount, 0),
      geolocation: typeof item.geolocation === 'string' ? item.geolocation : '',
    }))
}

/** 密钥目录：`<workspace>/.aigc-studio/vast-ssh/<random>`，随会话销毁清理。 */
function sshDirFor(ctx) {
  return join(workspaceRoot(ctx), '.aigc-studio', 'vast-ssh', randomBytes(4).toString('hex'))
}

/**
 * 创建 Vast Provider。
 *
 * @param {{ ctx?: object, log?: object, manager?: object, options?: object,
 *   api?: object, ssh?: object, selector?: Function }} [input]
 *   - `options.getVastConfig()`：装配层注入的 getter，返回 `{ apiKey, preference,
 *     maxHourlyBudget, sessionMode, ... }`；
 *   - `api` / `ssh` / `selector`：离线测试替身（不触网、不 spawn）。
 */
export function createVastProvider({
  ctx = null,
  log = null,
  manager = null,
  options = {},
  api: injectedApi = null,
  ssh: injectedSsh = null,
  selector = previewVastHosts,
} = {}) {
  const api = injectedApi ?? createVastApi({ ctx, log })
  const ssh = injectedSsh ?? createVastSsh()
  const running = new Map()
  const cooldown = new Map()
  let currentInstanceId = null

  /** 当前生效的 Vast 连接与选机配置；API Key 缺失时给出可执行错误。 */
  function vastConfig() {
    const live = typeof options.getVastConfig === 'function' ? options.getVastConfig() : null
    const apiKey = stringOf(live?.apiKey ?? options.vastApiKey)
    if (!apiKey) {
      throw new ProviderError(
        'auth_required',
        '尚未填写 Vast API Key：请到 设置 → 云端算力 → Vast.ai 填写后重试',
      )
    }
    if (apiKey.length > VAST.apiKeyMaxChars) {
      throw new ProviderError(
        'auth_required',
        `Vast API Key 超过 ${VAST.apiKeyMaxChars} 字符，请检查是否粘贴了多余内容`,
      )
    }
    const preference = VAST.preferenceIds.includes(live?.preference)
      ? live.preference
      : VAST_SELECTOR_DEFAULTS.preference
    const sessionMode = VAST.sessionModeIds.includes(live?.sessionMode)
      ? live.sessionMode
      : VAST_SELECTOR_DEFAULTS.sessionMode
    const budgetRaw = finiteOf(live?.maxHourlyBudget, VAST.defaultMaxHourlyBudget)
    const maxHourlyBudget = Math.min(VAST.maxHourlyBudget, Math.max(VAST.minHourlyBudget, budgetRaw))
    return {
      apiKey,
      preference,
      sessionMode,
      maxHourlyBudget,
      minReliability: finiteOf(live?.minReliability, VAST.defaultMinReliability),
      allow48GbUpgrade: live?.allow48GbUpgrade !== false,
      preferDirectPort: live?.preferDirectPort !== false,
      verifiedOnly: live?.verifiedOnly !== false,
      excludeCountries: Array.isArray(live?.excludeCountries)
        ? live.excludeCountries
        : [...VAST.defaultExcludeCountries],
      preferredCountries: Array.isArray(live?.preferredCountries) ? live.preferredCountries : [],
      image: stringOf(live?.image),
    }
  }

  function cooling(kind, id) {
    if (id === null || id === undefined || id === '') return false
    const until = cooldown.get(`${kind}:${id}`)
    return Number.isFinite(until) && until > Date.now()
  }

  function cooldownHost(hostId) {
    if (hostId) cooldown.set(`host:${hostId}`, Date.now() + VAST.cooldownMs)
  }

  /** 本地冷却 id 列表（注入选机内核，跳过近期失败的机器）。 */
  function blockedIds(kind) {
    const out = []
    const now = Date.now()
    for (const [key, until] of cooldown.entries()) {
      if (until <= now) {
        cooldown.delete(key)
        continue
      }
      const [entryKind, value] = key.split(':')
      if (entryKind === kind && value) out.push(value)
    }
    return out
  }

  function trackingFor(instanceId) {
    const id = Number(instanceId)
    if (!Number.isFinite(id)) return null
    let item = running.get(id)
    if (!item) {
      item = {
        instanceId: id,
        hostId: '',
        gpuName: '',
        vramGb: 0,
        createdAt: Date.now(),
        provisionedAt: 0,
        tunnel: null,
        keyPath: '',
        ssh: null,
        pollFailures: 0,
        lastState: '',
        endpointUrl: '',
      }
      running.set(id, item)
    }
    return item
  }

  async function clearOwnedPending(instanceId) {
    if (!ctx || !instanceId) return
    try {
      const record = await readPendingCleanup(ctx)
      if (record?.provider === 'vast' && Number(record.instanceId) === Number(instanceId)) {
        await clearPendingCleanup(ctx)
      }
    } catch {}
  }

  /** 关隧道 / 删私钥（销毁前后都要做，幂等；换机故障转移时传 keepKey=true 保留私钥复用）。 */
  async function releaseLocal(item, { keepKey = false } = {}) {
    if (!item) return
    try {
      item.tunnel?.close?.()
    } catch {}
    if (!keepKey && item.keyPath) await ssh.removeKey(item.keyPath).catch(() => {})
    item.tunnel = null
    item.endpointUrl = ''
  }

  /** 销毁实例并清理本地句柄 / 隧道 / 私钥；404 视为已释放。失败返回 false 但保留待清理记录。 */
  async function destroyInstance(config, instanceId, { reason = 'teardown', keepKey = false } = {}) {
    const id = Number(instanceId)
    if (!Number.isFinite(id) || id <= 0) return true
    const item = running.get(id)
    await releaseLocal(item, { keepKey })
    try {
      await api.destroyInstance({ id, apiKey: config?.apiKey })
    } catch (error) {
      log?.warn?.(
        `vast_destroy_failed id=${id} reason=${reason} code=${error?.code ?? 'none'} ` +
          `detail=${logText(error?.message, 240)}`,
      )
      return false
    }
    running.delete(id)
    if (currentInstanceId === id) currentInstanceId = null
    await clearOwnedPending(id)
    log?.info?.(`vast_destroyed id=${id} reason=${reason}`)
    return true
  }

  /** 单台尝试：注入 SSH 公钥 + onstart，PUT /asks/{id}/ 创建，返回实例 id。 */
  async function createOnCandidate({ config, candidate, publicKey, workload, token, signal, run }) {
    if (run && typeof run.isCurrent === 'function' && !run.isCurrent()) {
      throw new ProviderError('stale', '启动流程已作废')
    }
    const image = resolveVastWorkerImage({ workload, customImage: config.image })
    const body = buildVastCreateBody({
      offer: { id: candidate.offerId, disk_space: workload.diskGb },
      publicKey,
      onStart: buildVastOnStart({ port: VAST.workerPort }),
      workload,
      image,
      label: VAST_INSTANCE_LABEL,
      env: {
        // Worker 原生读取该环境变量作为 Bearer Token；不写进命令行、不进日志。
        AIGC_WORKER_TOKEN: token,
        AIGC_WORKER_PORT: String(VAST.workerPort),
        ...(options.getHfToken?.() ? { HF_TOKEN: String(options.getHfToken()).trim() } : {}),
        ...(options.getCivitaiApiKey?.()
          ? { CIVITAI_API_KEY: String(options.getCivitaiApiKey()).trim() }
          : {}),
        HF_HOME: '/workspace/hf',
        HF_HUB_CACHE: '/workspace/hf/hub',
        HF_XET_HIGH_PERFORMANCE: '1',
      },
    })
    const payload = await api.createInstance({
      askId: candidate.askId,
      body,
      apiKey: config.apiKey,
      signal,
    })
    const instanceId = instanceIdOf(payload)
    if (!instanceId) {
      throw new ProviderError(
        'push_failed',
        `Vast 创建实例未返回实例 id（ask=${candidate.askId}）：可能已被他人抢先租走`,
      )
    }
    if (typeof api.attachSshKey === 'function') {
      try {
        await api.attachSshKey({
          id: instanceId,
          publicKey,
          apiKey: config.apiKey,
          signal,
        })
      } catch (error) {
        // 实例已在计费但公钥绑定失败：先尝试销毁再抛错，避免孤儿实例继续计费。
        await api.destroyInstance({ id: instanceId, apiKey: config.apiKey }).catch(() => {})
        throw error
      }
    }
    return instanceId
  }

  /** 实例 running 后建立 SSH 隧道（含 DoH 防 DNS 污染），返回本机 endpoint。 */
  async function ensureTunnel(item) {
    if (item.tunnel?.alive?.() && item.endpointUrl) return item.endpointUrl
    if (!item.ssh) throw new ProviderError('tunnel_timeout', 'Vast 实例尚未分配 SSH 端口')
    let resolvedHost = item.resolvedHost || ''
    if (!resolvedHost && typeof ssh.resolveHost === 'function') {
      const doh = await ssh.resolveHost(item.ssh.host).catch(() => null)
      if (doh?.ip) {
        resolvedHost = doh.ip
        item.resolvedHost = resolvedHost
        if (doh.source && doh.source !== 'literal') {
          log?.info?.(`vast_ssh_doh id=${item.instanceId} source=${doh.source}`)
        }
      }
    }
    const localPort = await ssh.pickPort()
    const tunnel = ssh.openTunnel({
      keyPath: item.keyPath,
      host: item.ssh.host,
      ...(resolvedHost ? { resolvedHost } : {}),
      port: item.ssh.port,
      localPort,
      remotePort: VAST.workerPort,
    })
    item.tunnel = tunnel
    item.endpointUrl = `http://127.0.0.1:${localPort}`
    log?.info?.(`vast_tunnel_open id=${item.instanceId} localPort=${localPort}`)
    return item.endpointUrl
  }

  /** 实例启动失败/超时时销毁当前实例并尝试无缝切换到下一台未冷却的候选主机（最多 1 次）。 */
  async function tryFailoverCandidate({ config, failedId, item, handle, run, reason }) {
    if (item.hostId) cooldownHost(item.hostId)
    await destroyInstance(config, failedId, { reason, keepKey: true }).catch(() => {})
    const remaining = Array.isArray(item.fallbackCandidates) ? item.fallbackCandidates : []
    if ((item.failoversUsed ?? 0) >= 1 || remaining.length === 0 || !item.publicKey || !item.workload || !item.token) {
      await ssh.removeKey(item.keyPath).catch(() => {})
      return false
    }
    while (remaining.length > 0) {
      const nextCandidate = remaining.shift()
      if (!nextCandidate || cooling('host', nextCandidate.hostId)) continue
      try {
        const nextId = await createOnCandidate({
          config,
          candidate: nextCandidate,
          publicKey: item.publicKey,
          workload: item.workload,
          token: item.token,
          signal: run?.signal,
          run,
        })
        const nextRecord = {
          version: 2,
          provider: 'vast',
          savedAt: new Date().toISOString(),
          instanceId: nextId,
          hostId: nextCandidate.hostId || null,
          attempts: 0,
        }
        const markerOk = ctx
          ? await writePendingCleanup(ctx, nextRecord).then((v) => Boolean(v)).catch(() => false)
          : false
        if (!markerOk) {
          await destroyInstance(config, nextId, { reason: 'pending_marker_failed' }).catch(() => {})
          continue
        }
        currentInstanceId = nextId
        const nextItem = trackingFor(nextId)
        Object.assign(nextItem, {
          hostId: nextCandidate.hostId || '',
          keyPath: item.keyPath,
          publicKey: item.publicKey,
          workload: item.workload,
          token: item.token,
          gpuName: nextCandidate.gpuName,
          vramGb: nextCandidate.vramGb,
          createdAt: Date.now(),
          runningKeyAttached: false,
          authReattachCount: 0,
          failoversUsed: (item.failoversUsed ?? 0) + 1,
          fallbackCandidates: remaining,
        })
        if (handle && typeof handle === 'object') {
          handle.instanceId = nextId
          handle.workerId = `vast-${nextId}`
          handle.hostId = nextCandidate.hostId || null
          handle.gpuName = nextCandidate.gpuName
          handle.vramGb = nextCandidate.vramGb
          handle.detail = `原主机 ${reason}，已自动切换到 ${nextCandidate.gpuName || 'GPU'} 实例`
        }
        log?.warn?.(
          `vast_failover from=${failedId} to=${nextId} reason=${reason} host=${nextCandidate.hostId || 'none'}`,
        )
        return true
      } catch (error) {
        if (nextCandidate.hostId) cooldownHost(nextCandidate.hostId)
        log?.warn?.(
          `vast_failover_create_failed ask=${nextCandidate.askId} detail=${logText(error?.message, 200)}`,
        )
      }
    }
    await ssh.removeKey(item.keyPath).catch(() => {})
    return false
  }

  return {
    id: 'vast',
    kind: 'worker',
    label: 'Vast.ai',
    sessionPolicy: Object.freeze({
      maxHealthMissesBeforeReconnect: 10,
      recoveryMode: 'window',
      restorePolicy: 'destroy',
      workerLabel: 'Vast',
    }),
    sessionLabels: {
      provisioning: '正在按预算挑选 Vast 主机',
      handshake: 'Vast 实例已就绪，正在通过 SSH 隧道连接 Worker',
      waitingEndpoint: 'Vast 实例启动中，等待 SSH 就绪',
      stoppedProvisioning: '已停止 Vast 实例创建并请求销毁；销毁失败时下次启动会继续补清理',
      stoppedWorker: '已销毁 Vast 实例并停止计费',
    },

    /** 实例是计费资源：销毁未确认时中止切换，避免留下孤儿实例。 */
    releaseFailure(result, { phase = '' } = {}) {
      if (result?.ok !== false) return null
      if (phase === 'abandon') {
        return {
          label: 'Vast.ai',
          abandonDetail: '原 Vast 实例销毁未确认，请重试关机后切换来源',
          abandonError: 'Vast 实例尚未销毁，已停止切换算力来源',
        }
      }
      // 手动停止时销毁失败：状态机按 stopDetail/detail 写错误文案；实例仍在计费，
      // 必须让用户知道并去控制台确认，而不是显示「已关机」。
      return {
        label: 'Vast.ai',
        detail: 'Vast 实例销毁未确认：已保留待清理记录，下次启动会继续销毁；请确认 Vast 控制台没有残留实例，避免继续计费',
      }
    },

    async provision(
      run,
      { presetId = '', variantId = '', quantTier = '', vastSelection = null, onProgress = () => {} } = {},
    ) {
      const config = vastConfig()
      const workload = resolveWorkloadProfile({ presetId, variantId, quantTier })
      const userSelection = normalizeVastOfferSelection(vastSelection)

      let candidates = []
      if (userSelection && userSelection.candidates.length > 0) {
        const byId = new Map(userSelection.candidates.map((item) => [item.offerId, item]))
        const ordered = []
        const used = new Set()
        for (const id of userSelection.offerIds) {
          const hit = byId.get(id)
          if (hit && !used.has(id)) {
            used.add(id)
            ordered.push(hit)
          }
        }
        if (!userSelection.strict) {
          for (const item of userSelection.candidates) {
            if (!used.has(item.offerId)) {
              used.add(item.offerId)
              ordered.push(item)
            }
          }
        }
        candidates = ordered.slice(0, userSelection.strict ? 1 : VAST.createAttempts)
        onProgress({ phase: 'push', detail: '已按所选主机准备抢单' })
      } else {
        onProgress({ phase: 'push', detail: '正在查询 Vast 实时库存并挑选主机' })

        const selection = await selector({
          apiKey: config.apiKey,
          presetId,
          variantId,
          quantTier,
          options: {
            preference: config.preference,
            maxHourlyBudget: config.maxHourlyBudget,
            sessionMode: config.sessionMode,
            minReliability: config.minReliability,
            allow48GbUpgrade: config.allow48GbUpgrade,
            preferDirectPort: config.preferDirectPort,
            verifiedOnly: config.verifiedOnly,
            excludeCountries: config.excludeCountries,
            preferredCountries: config.preferredCountries,
            blockedHostIds: blockedIds('host'),
            blockedMachineIds: blockedIds('machine'),
            topK: VAST.createAttempts,
          },
          gpuNames: VAST.defaultGpuCandidates,
          limit: VAST.bundleLimit,
          ctx,
          signal: run?.signal,
        })
        if (run && typeof run.isCurrent === 'function' && !run.isCurrent()) {
          throw new ProviderError('stale', '启动流程已作废')
        }
        if (!selection?.ok) {
          const message = selection?.hint?.message
            ?? selection?.error?.message
            ?? 'Vast 当前没有满足预算与安全护栏的主机'
          throw new ProviderError(
            selection?.error?.code === 'auth_required' ? 'auth_required' : 'gpu_unavailable',
            message,
          )
        }
        const fetched = candidatesOfSelection(selection)
        if (userSelection && userSelection.offerIds.length > 0) {
          const byId = new Map(fetched.map((item) => [item.offerId, item]))
          const preferred = []
          const used = new Set()
          for (const id of userSelection.offerIds) {
            const hit = byId.get(id)
            if (hit && !used.has(id)) {
              used.add(id)
              preferred.push(hit)
            }
          }
          if (userSelection.strict) {
            candidates = preferred.slice(0, 1)
          } else {
            candidates = [...preferred, ...fetched.filter((item) => !used.has(item.offerId))]
          }
        } else {
          candidates = fetched
        }
      }
      if (candidates.length === 0) {
        throw new ProviderError('gpu_unavailable', 'Vast 库存里没有可抢的主机，请稍后重试或放宽预算')
      }

      const key = await ssh.generateKey({ dir: sshDirFor(ctx), label: VAST_INSTANCE_LABEL })
      const token = randomBytes(32).toString('hex')
      if (run && typeof run.isCurrent === 'function' && !run.isCurrent()) {
        await ssh.removeKey(key.keyPath).catch(() => {})
        throw new ProviderError('stale', '启动流程已作废')
      }

      let chosen = null
      let instanceId = null
      let lastError = null
      for (const candidate of candidates) {
        if (run && typeof run.isCurrent === 'function' && !run.isCurrent()) {
          throw new ProviderError('stale', '启动流程已作废')
        }
        if (cooling('host', candidate.hostId)) continue
        onProgress({
          phase: 'queue',
          detail: `正在抢单 ${candidate.gpuName || 'GPU'}（$${candidate.dphTotal.toFixed(2)}/h）`,
          persist: true,
        })
        try {
          instanceId = await createOnCandidate({
            config,
            candidate,
            publicKey: key.publicKey,
            workload,
            token,
            signal: run?.signal,
            run,
          })
          chosen = candidate
          break
        } catch (error) {
          if (error?.code === 'stale' || error?.name === 'AbortError') throw error
          lastError = error
          cooldownHost(candidate.hostId)
          log?.warn?.(
            `vast_create_failed ask=${candidate.askId} host=${candidate.hostId || 'none'} ` +
              `code=${error?.code ?? 'none'} detail=${logText(error?.message, 200)}，尝试下一台`,
          )
        }
      }
      if (!chosen || !instanceId) {
        await ssh.removeKey(key.keyPath).catch(() => {})
        throw new ProviderError(
          lastError?.code === 'auth_required' ? 'auth_required' : 'gpu_unavailable',
          `Vast 抢单失败（尝试 ${candidates.length} 台均不可用）：${lastError?.message ?? '库存已被抢空，请稍后重试'}`,
          { cause: lastError },
        )
      }
      if (run && typeof run.isCurrent === 'function' && !run.isCurrent()) {
        await destroyInstance(config, instanceId, { reason: 'abandoned_start' }).catch(() => {})
        await ssh.removeKey(key.keyPath).catch(() => {})
        throw new ProviderError('stale', '启动流程已作废')
      }

      const record = {
        version: 2,
        provider: 'vast',
        savedAt: new Date().toISOString(),
        instanceId,
        hostId: chosen.hostId || null,
        attempts: 0,
      }
      const markerOk = ctx
        ? await writePendingCleanup(ctx, record)
          .then((value) => Boolean(value))
          .catch(() => false)
        : false
      if (!markerOk) {
        // 实例已在计费：无法落盘补清理记录时立即销毁，绝不留孤儿实例。
        await destroyInstance(config, instanceId, { reason: 'pending_marker_failed' }).catch(() => {})
        await ssh.removeKey(key.keyPath).catch(() => {})
        throw new ProviderError(
          'push_failed',
          '无法写入 Vast 待清理记录，已销毁刚创建的实例（避免应用异常退出后持续计费）',
        )
      }

      currentInstanceId = instanceId
      const item = trackingFor(instanceId)
      const chosenIdx = candidates.indexOf(chosen)
      Object.assign(item, {
        hostId: chosen.hostId || '',
        keyPath: key.keyPath,
        publicKey: key.publicKey,
        workload,
        token,
        gpuName: chosen.gpuName,
        vramGb: chosen.vramGb,
        dphTotal: chosen.dphTotal,
        createdAt: Date.now(),
        runningKeyAttached: false,
        authReattachCount: 0,
        failoversUsed: 0,
        fallbackCandidates: chosenIdx >= 0 ? candidates.slice(chosenIdx + 1) : [],
      })
      log?.info?.(
        `vast_provision asked host=${chosen.hostId || 'none'} gpu=${chosen.gpuName} ` +
          `dph=${chosen.dphTotal.toFixed(3)} instance=${instanceId}`,
      )

      const image = resolveVastWorkerImage({ workload, customImage: config.image })
      const handle = {
        kind: 'worker',
        provider: 'vast',
        workerId: `vast-${instanceId}`,
        instanceId,
        hostId: chosen.hostId || null,
        endpointUrl: null,
        protocolVersion: null,
        owned: true,
        awaitEndpoint: true,
        image,
        gpuName: chosen.gpuName,
        vramGb: chosen.vramGb,
        dphTotal: chosen.dphTotal,
        geolocation: chosen.geolocation || null,
        detail: `Vast ${chosen.gpuName || 'GPU'} 实例已创建（$${chosen.dphTotal.toFixed(2)}/h），等待启动与 SSH 就绪`,
      }
      // Bearer Token 交给状态机单独保管（不进 handle / 记录）。
      return { handle, token }
    },

    /** 活跃 2D 实例切到视频模型时自动换机重拉视频专用镜像；已在视频镜像则直接复用。 */
    needsReplacement(run, handle, { presetId, variantId } = {}) {
      const workload = resolveWorkloadProfile({ presetId, variantId })
      if (!String(workload?.id ?? '').startsWith('video-')) return false
      const tools = run?.remoteCapabilities?.tools
      if (Array.isArray(tools)) return !tools.includes('video')
      const activeImage = stringOf(handle?.image)
      return Boolean(activeImage && activeImage === VAST.workerImage)
    },

    /** 单拍推进实例到 running 后建隧道，返回本机 endpoint；未就绪返回 null。 */
    async pollEndpoint(run, handle = {}) {
      const config = vastConfig()
      const id = Number(handle?.instanceId)
      if (!Number.isFinite(id) || id <= 0) throw new ProviderError('gpu_unavailable', 'Vast 句柄缺少实例 id')
      const item = trackingFor(id)
      if (item.tunnel?.alive?.() && item.endpointUrl) return { endpointUrl: item.endpointUrl }

      let state
      try {
        state = await api.getInstance({ id, apiKey: config.apiKey, signal: run?.signal })
        item.pollFailures = 0
      } catch (error) {
        const transient = error?.code === 'worker_unreachable' || error?.code === 'remote_error'
        if (!transient) throw error
        item.pollFailures = (item.pollFailures ?? 0) + 1
        log?.warn?.(
          `vast_poll_transient id=${id} failures=${item.pollFailures}/5 code=${error.code} ` +
            `detail=${logText(error?.message, 200)}`,
        )
        if (item.pollFailures < 5) return null
        throw error
      }
      if (!state) {
        throw new ProviderError('gpu_unavailable', 'Vast 实例已不存在（可能被平台回收），请重新连接')
      }

      const status = instanceStateOf(state)
      if (status !== item.lastState) {
        item.lastState = status
        log?.info?.(`vast_poll id=${id} status=${status}`)
      }
      if (VAST_DEAD_STATES.includes(status)) {
        const failedOver = await tryFailoverCandidate({
          config,
          failedId: id,
          item,
          handle,
          run,
          reason: `dead_${status}`,
        })
        if (failedOver) return null
        throw new ProviderError(
          'gpu_unavailable',
          `Vast 实例已${status === 'failed' ? '失败' : '退出'}（${status}），请重新连接`,
        )
      }

      const elapsed = Date.now() - item.createdAt
      if (!VAST_RUNNING_STATES.includes(status) && elapsed >= VAST.provisionDeadlineMs) {
        const minutes = Math.round(VAST.provisionDeadlineMs / 60000)
        const failedOver = await tryFailoverCandidate({
          config,
          failedId: id,
          item,
          handle,
          run,
          reason: 'provision_timeout',
        })
        if (failedOver) return null
        throw new ProviderError(
          'queue_timeout',
          `Vast 实例在 ${minutes} 分钟内未进入 running（最后状态 ${status}）；已销毁实例避免继续计费`,
        )
      }
      if (!VAST_RUNNING_STATES.includes(status)) {
        // 实例可能先短暂报 running 再退回 loading 拉取大镜像：退回非 running 时清零
        // provisionedAt / tunnelDrops，避免拉镜像耗时把后续 running 阶段 120s 误杀。
        item.provisionedAt = 0
        item.tunnelDrops = 0
        return { detail: vastPollStageDetail(item, status, elapsed, vastStatusMsgOf(state)) }
      }

      const sshInfo = sshInfoOf(state)
      if (!sshInfo) {
        // running 但 SSH 端口尚未分配：继续等下一拍。
        return { detail: `Vast ${item.gpuName || 'GPU'} 已开机，正在等待分配 SSH 端口` }
      }
      item.ssh = sshInfo
      item.provisionedAt ||= Date.now()
      // 隧道曾建立但已退出：记录 drop 次数与 stderr，避免坏宿主机无限换端口死循环空烧额度。
      if (item.tunnel && !item.tunnel.alive?.()) {
        item.tunnelDrops = (item.tunnelDrops ?? 0) + 1
        const sshErr = item.tunnel.detail?.() || 'none'
        log?.warn?.(`vast_tunnel_died id=${id} drops=${item.tunnelDrops} detail=${logText(sshErr, 200)}`)
        item.tunnel = null
        item.endpointUrl = null
        if (!run?.isReady && item.tunnelDrops >= 3) {
          const failedOver = await tryFailoverCandidate({
            config,
            failedId: id,
            item,
            handle,
            run,
            reason: 'tunnel_drop_loop',
          })
          if (failedOver) return { detail: 'Vast 主机 SSH 隧道连续断开，已自动切换候选主机' }
          throw new ProviderError(
            'tunnel_timeout',
            `Vast 主机 SSH 隧道连续 ${item.tunnelDrops} 次断开（已销毁实例停止计费）：${sshErr}`,
          )
        }
      }
      if (!run?.isReady && Date.now() - item.provisionedAt >= VAST.tunnelReadyMs) {
        const failedOver = await tryFailoverCandidate({
          config,
          failedId: id,
          item,
          handle,
          run,
          reason: 'tunnel_ready_timeout',
        })
        if (failedOver) return { detail: 'Vast 主机长期未就绪，已自动切换候选主机' }
        const seconds = Math.round(VAST.tunnelReadyMs / 1000)
        throw new ProviderError(
          'tunnel_timeout',
          `Vast 主机开机后 ${seconds} 秒内未通过健康握手，已销毁实例避免继续计费`,
        )
      }
      // 部分宿主机在 loading 阶段未落盘公钥，进入 running 后补绑一次消除 Permission denied (publickey) 竞态。
      if (!item.runningKeyAttached && item.publicKey && typeof api.attachSshKey === 'function') {
        item.runningKeyAttached = true
        await api
          .attachSshKey({ id, publicKey: item.publicKey, apiKey: config.apiKey, signal: run?.signal })
          .catch((error) => {
            log?.warn?.(`vast_ssh_reattach_warn id=${id} detail=${logText(error?.message, 200)}`)
          })
      }
      return { endpointUrl: await ensureTunnel(item) }
    },

    /** ready 后心跳丢失时查实例状态；SSH 隧道掉线则重建（遇公钥拒绝先补绑公钥）。 */
    async checkAlive(run, handle = {}) {
      let config
      try {
        config = vastConfig()
      } catch (error) {
        return { alive: false, status: error?.code ?? 'auth_required', missing: false }
      }
      const id = Number(handle?.instanceId ?? currentInstanceId)
      if (!Number.isFinite(id) || id <= 0) return { alive: false, status: 'gpu_unavailable', missing: true }
      try {
        const state = await api.getInstance({ id, apiKey: config.apiKey, signal: run?.signal })
        if (!state) return { alive: false, status: 'gpu_unavailable', missing: true }
        const status = instanceStateOf(state)
        if (VAST_DEAD_STATES.includes(status)) return { alive: false, status, missing: false }
        const item = trackingFor(id)
        if (VAST_RUNNING_STATES.includes(status) && item.ssh && !item.tunnel?.alive?.()) {
          const detail = item.tunnel?.detail?.() || ''
          if (
            /Permission denied \(publickey\)/i.test(detail) &&
            (item.authReattachCount ?? 0) < 2 &&
            item.publicKey &&
            typeof api.attachSshKey === 'function'
          ) {
            item.authReattachCount = (item.authReattachCount ?? 0) + 1
            await api
              .attachSshKey({ id, publicKey: item.publicKey, apiKey: config.apiKey, signal: run?.signal })
              .catch(() => {})
            log?.warn?.(`vast_ssh_auth_reattach id=${id} attempt=${item.authReattachCount}`)
          }
          // 隧道进程意外退出：重建一条（同一实例、同一私钥）。
          await ensureTunnel(item).catch((error) => {
            log?.warn?.(`vast_tunnel_reopen_failed id=${id} detail=${logText(error?.message, 200)}`)
          })
        }
        return { alive: true, status, ...(item.endpointUrl ? { endpointUrl: item.endpointUrl } : {}) }
      } catch (error) {
        // 控制面超时 / 5xx：只能说明状态未知，不能据此销毁仍可能计费的实例。
        return { alive: null, status: error?.code ?? 'worker_unreachable', missing: false }
      }
    },

    async keepAlive() {
      return { ok: true, detail: 'vast: instance managed by host' }
    },

    /** 销毁实例；任何失败都返回 ok:false，由状态机写待清理记录、下次启动补销毁。 */
    async teardown(run, handle = {}, { reason = 'teardown' } = {}) {
      const id = Number(handle?.instanceId ?? currentInstanceId)
      const validId = Number.isFinite(id) && id > 0
      const item = validId ? running.get(id) : null
      // 先关隧道 / 删密钥，避免销毁后还留一条 SSH 连接。
      await releaseLocal(item)
      if (!validId) return { ok: true, detail: 'vast: no instance' }
      let config
      try {
        config = vastConfig()
      } catch (error) {
        // Key 缺失（用户清除）时无法销毁：留下待清理记录，配置恢复后下次启动销毁。
        return { ok: false, detail: error?.message ?? 'vast config missing' }
      }
      const ok = await destroyInstance(config, id, { reason })
      return { ok, detail: ok ? 'vast instance destroyed' : 'vast destroy failed' }
    },

    /**
     * 启动补清理：销毁上次异常退出留下的实例。
     * 实例按小时/秒计费，不设「超时推定已结束」：只有 API 明确 404 才清记录。
     */
    async cleanupPending(record) {
      if (!record || record.provider !== 'vast') return null
      const instanceId = Number(record.instanceId)
      if (!Number.isFinite(instanceId) || instanceId <= 0) {
        manager?.log?.warn?.('pending_cleanup_discard reason=invalid_instance provider=vast')
        await clearPendingCleanup(ctx)
        return false
      }
      let config
      try {
        config = vastConfig()
      } catch (error) {
        manager?.log?.warn?.(`pending_cleanup_retry provider=vast reason=${error?.code ?? 'config'}`)
        return false
      }
      const attempts = Math.max(0, finiteOf(record.attempts, 0))
      try {
        await api.destroyInstance({ id: instanceId, apiKey: config.apiKey })
      } catch (error) {
        const nextAttempts = attempts + 1
        manager?.log?.warn?.(
          `pending_cleanup_retry provider=vast attempt=${nextAttempts} id=${instanceId} ` +
            `code=${error?.code ?? 'none'}`,
        )
        await writePendingCleanup(ctx, { ...record, attempts: nextAttempts }).catch(() => null)
        return false
      }
      manager?.log?.info?.(`pending_cleanup_done provider=vast id=${instanceId}`)
      if (currentInstanceId === instanceId) currentInstanceId = null
      running.delete(instanceId)
      await clearPendingCleanup(ctx)
      await manager?.clearPersistedSession?.()
      return true
    },

    /** 卸载时同步落盘的补清理记录（实例 id + 主机 id 是销毁与排障的最小信息）。 */
    buildPendingCleanupRecord() {
      const id = currentInstanceId ?? [...running.keys()].at(-1) ?? null
      if (!id) return null
      return {
        version: 2,
        provider: 'vast',
        savedAt: new Date().toISOString(),
        instanceId: id,
        hostId: running.get(id)?.hostId || null,
        attempts: 0,
      }
    },

    /**
     * 启动恢复时销毁上次运行留下的实例（M3.7）。
     *
     * Vast 实例是计费资源，且 Host 侧的 SSH 隧道 / 临时私钥不落盘，重启后无法接管；
     * 这里只从记录里的 `handle.workerId`（`vast-<instanceId>`）或显式 `instanceId`
     * 解析实例 id 并 `DELETE`，绝不停留在 stop 状态。失败时返回 false，交由下次启动补清理。
     */
    async releaseRecord(record) {
      const raw = String(record?.handle?.workerId ?? record?.workerId ?? '')
      const match = /^vast-(\d+)$/.exec(raw)
      const instanceId = Number(match?.[1] ?? record?.instanceId)
      if (!Number.isFinite(instanceId) || instanceId <= 0) return false
      let config
      try {
        config = vastConfig()
      } catch {
        return false
      }
      return destroyInstance(config, instanceId, { reason: 'restore' }).catch(() => false)
    },

    /** 日志尾：复用 Worker /logs 协议；隧道尚未建立时返回 null。 */
    async readLogs(run, handle = {}) {
      const id = Number(handle?.instanceId ?? currentInstanceId)
      const item = Number.isFinite(id) && id > 0 ? running.get(id) : null
      const endpointUrl = stringOf(handle?.endpointUrl) || item?.endpointUrl || ''
      const token = stringOf(run?.secret?.token)
      if (!endpointUrl || !token) return null
      try {
        const payload = await requestLogs(endpointUrl, token, 0, TIMEOUTS.remoteLogsMs, ctx)
        const lines = Array.isArray(payload?.lines) ? payload.lines.filter((line) => typeof line === 'string') : []
        return lines.length > 0 ? lines.join('\n') : null
      } catch (error) {
        log?.debug?.('读取 Vast Worker 日志失败（忽略）', logText(error?.message, 200))
        return null
      }
    },
  }
}

export default createVastProvider
