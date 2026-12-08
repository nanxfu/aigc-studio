import { randomBytes } from 'node:crypto'
import { LIMITS } from '../../shared/contract.js'
import { workspaceRoot } from '../paths.js'
import { runtimePlanIdentity } from '../runtime-plans.js'
import { QueueStore } from './store.js'
import { hasDependencyCycle, laneOf, TERMINAL_STATUS } from './scheduler.js'

const invalid = message => ({ ok: false, code: 'invalid_request', message })

export class QueueControls {
  changed({ immediate = false } = {}) {
    if (this.disposed || this.staging) return
    const snapshot = {
      jobs: this.jobs,
      pending: this.pending.map(job => job.id),
      paused: this.paused,
      manualPaused: this.manualPaused,
      affinityBatching: this.affinityBatching,
    }
    if (immediate) this.store?.flush(snapshot)
    else this.store?.schedule(snapshot)
    this.syncIdleAutoStop?.()
  }

  loadWorkspace() {
    this.storeRoot = workspaceRoot(this.ctx)
    this.store = this.options.persistence !== true ? null : new QueueStore(this.storeRoot, error => {
      this.options.onStoreError?.(error)
    })
    const saved = this.store?.load()
    if (!saved) return
    this.affinityBatching = saved.affinityBatching !== false
    this.jobs = saved.jobs.filter(job => /^j_[a-f0-9]+$/.test(job?.id) && job.params && job.requestSnapshot)
    this.pending = []
    for (const job of this.jobs) {
      job.lane = laneOf(job)
      if (TERMINAL_STATUS.has(job.status)) continue
      Object.assign(job, { status: 'queued', stage: '等待确认恢复', startedAt: null, finishedAt: null, cancelRequested: false, recovered: true })
      this.pending.push(job)
    }
    this.recoverableCount = this.pending.length
    if (Array.isArray(saved.pending)) this.pending.sort((a, b) => saved.pending.indexOf(a.id) - saved.pending.indexOf(b.id))
    this.manualPaused = typeof saved.manualPaused === 'boolean'
      ? saved.manualPaused
      : (this.recoverableCount === 0 && saved.paused === true)
    this.paused = this.recoverableCount > 0 || this.manualPaused
  }

  switchWorkspace() {
    if (workspaceRoot(this.ctx) === this.storeRoot) return
    if (this.running || this.pending.length) throw new Error('Queue workspace is busy')
    this.changed({ immediate: true })
    this.jobs = []
    this.paused = false
    this.manualPaused = false
    this.recoverableCount = 0
    this.previousByLane.clear()
    this.loadWorkspace()
  }

  acceptJob(job, request) {
    Object.assign(job, {
      lane: laneOf(job), priority: request.priority ?? 0, retryOf: request.retryOf ?? null,
      attempt: 1, maxAttempts: request.maxAttempts ?? this.options.maxAttempts ?? 2,
      groupId: request.groupId ?? null, groupLabel: request.groupLabel ?? null,
      dependsOn: [...(request.dependsOn ?? [])], inputBinding: request.inputBinding ? structuredClone(request.inputBinding) : null,
      upstreamError: null, requestSnapshot: structuredClone(request),
    })
    // Keep normalized sampling values, including the actual random seed, for exact retries.
    Object.assign(job.requestSnapshot, { provider: job.provider, presetId: job.presetId, count: job.params.count, seed: job.params.seed })
    if (job.tool === 'generate' && !job.inputBinding) {
      for (const key of ['width', 'height', 'steps', 'cfg']) job.requestSnapshot[key] = job.params[key]
      if (job.params.hiresFix) job.requestSnapshot.hiresFix = structuredClone(job.params.hiresFix)
    }
    if (job.variantId) job.requestSnapshot.variantId = job.variantId
    if (job.runtimePlan && !job.runtimePlan.compatibilityOnly) job.requestSnapshot.runtimePlan = runtimePlanIdentity(job.runtimePlan)
    this.jobs.push(job)
    this.pending.push(job)
    if (!this.staging) this.cascadeDependencies()
    this.changed({ immediate: true })
  }

  validateScheduling(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return invalid('请求必须是对象')
    if (this.disposed) return invalid('工作区已关闭')
    if (request.priority !== undefined && (!Number.isSafeInteger(request.priority) || Math.abs(request.priority) > 1000000)) return invalid('priority 必须是范围内的整数')
    if (request.maxAttempts !== undefined && (!Number.isInteger(request.maxAttempts) || request.maxAttempts < 1 || request.maxAttempts > 5)) return invalid('maxAttempts 必须为 1–5')
    for (const key of ['groupId', 'groupLabel', 'retryOf']) {
      if (request[key] != null && (typeof request[key] !== 'string' || !request[key].trim() || request[key].length > 160)) return invalid(`${key} 必须是非空字符串（最多 160 字符）`)
    }
    if (request.dependsOn !== undefined && (!Array.isArray(request.dependsOn) || request.dependsOn.some(id => typeof id !== 'string' || !this.jobs.some(job => job.id === id)))) return invalid('dependsOn 必须引用已有任务')
    if (request.dependsOn !== undefined && new Set(request.dependsOn).size !== request.dependsOn.length) return invalid('dependsOn 不允许重复')
    const binding = request.inputBinding
    if (binding != null) {
      if (typeof binding !== 'object' || Array.isArray(binding) || typeof binding.referenceFromJob !== 'string'
        || !(request.dependsOn ?? []).includes(binding.referenceFromJob)
        || (binding.imageIndex !== undefined && (!Number.isInteger(binding.imageIndex) || binding.imageIndex < 0))) return invalid('inputBinding 必须引用 dependsOn 中的任务，imageIndex 为非负整数')
      if (request.reference || request.references) return invalid('动态参考图与静态参考图不能同时指定')
      if (request.tool === 'outpaint') return invalid('扩图需要预先合成画布，不支持动态参考图')
    }
    return null
  }

  control({ action, affinityBatching, enabled, idleTimeoutSec } = {}) {
    if (action === 'pause') {
      this.paused = true
      this.manualPaused = true
    } else if (action === 'resume') {
      if (this.recoverableCount) return invalid('请先确认恢复或丢弃上次任务')
      this.paused = false
      this.manualPaused = false
    } else if (action === 'set-policy') {
      if (typeof affinityBatching !== 'boolean') return invalid('affinityBatching 必须是布尔值')
      this.affinityBatching = affinityBatching
    } else if (action === 'auto-stop-idle') {
      if (typeof enabled !== 'boolean') return invalid('enabled 必须是布尔值')
      this.setAutoStopOnIdle?.(enabled, idleTimeoutSec)
    } else if (action === 'cancel-pending') {
      const prevSuppress = this.suppressDispatch
      this.suppressDispatch = true
      try {
        for (const job of [...this.pending]) this.cancel(job.id)
      } finally {
        this.suppressDispatch = prevSuppress
      }
    } else if (action === 'retry-failed') {
      const jobs = this.jobs.filter(job => job.status === 'failed' && !this.jobs.some(next => next.retryOf === job.id))
      const prevSuppress = this.suppressDispatch
      this.suppressDispatch = true
      let results
      try { results = jobs.map(job => this.retry(job.id)) }
      finally { this.suppressDispatch = prevSuppress }
      this.changed()
      void this.runNext()
      return { ok: true, jobs: results.filter(result => result.ok).map(result => result.job), rejected: results.filter(result => !result.ok), queue: this.queueStats() }
    } else return invalid('未知队列操作')
    this.changed({ immediate: true })
    void this.runNext()
    return { ok: true, queue: this.queueStats() }
  }

  reorder({ id, action, beforeId } = {}) {
    const job = this.jobs.find(item => item.id === id)
    if (!job) return { ok: false, code: 'not_found', message: '任务不存在' }
    if (job.status !== 'queued' || !this.pending.includes(job)) return invalid('只能调整待办任务顺序')
    if (!['top', 'move'].includes(action)) return invalid('未知排序操作')
    const before = this.pending.find(item => item.id === beforeId)
    if (action === 'move' && (!before || before === job)) return invalid('beforeId 必须引用另一个待办任务')
    this.dropFromPending(job)
    if (action === 'top') {
      job.priority = Math.min(1000000, Math.max(0, ...this.pending.map(item => item.priority ?? 0)) + 1)
      this.pending.unshift(job)
    } else {
      job.priority = before.priority
      this.pending.splice(this.pending.indexOf(before), 0, job)
    }
    this.changed()
    return { ok: true, job: this.publicView(job), queue: this.queueStats() }
  }

  buildRetryRequest(id, { remainingOnly = true } = {}) {
    const original = this.jobs.find(job => job.id === id)
    if (!original) return { ok: false, code: 'not_found', message: '任务不存在' }
    if (!['failed', 'cancelled'].includes(original.status)) return invalid('只能重试失败或取消的任务')
    if (typeof remainingOnly !== 'boolean') return invalid('remainingOnly 必须是布尔值')
    const request = structuredClone(original.requestSnapshot)
    if (!request) return invalid('原始请求快照不可用')
    const kept = original.output?.images?.length ?? 0
    const total = original.params.count
    if (remainingOnly && total > 1 && kept > 0) {
      if (kept >= total) return invalid('已保留全部产物，无需补跑')
      request.count = total - kept
      if (Number.isFinite(request.seed) && request.seed >= 0) request.seed = (request.seed + kept) % LIMITS.seed.max
    }
    request.retryOf = id
    return { ok: true, request }
  }

  retry(id, options = {}) {
    const prepared = this.buildRetryRequest(id, options)
    if (!prepared.ok) return prepared
    return this.submit(prepared.request)
  }

  async retryPrepared(id, options = {}, meta = {}) {
    const prepared = this.buildRetryRequest(id, options)
    if (!prepared.ok) return prepared
    return this.submitPrepared(prepared.request, meta)
  }

  recovery({ action } = {}) {
    if (!['resume', 'discard'].includes(action)) return invalid('未知恢复操作')
    if (action === 'discard') {
      for (const job of [...this.pending].filter(item => item.recovered)) this.cancel(job.id)
    }
    for (const job of this.jobs) delete job.recovered
    this.recoverableCount = 0
    this.paused = false
    this.manualPaused = false
    this.changed({ immediate: true })
    void this.runNext()
    return { ok: true, queue: this.queueStats() }
  }

  async submitBatch({ items, groupLabel = null } = {}, meta = {}) {
    if (!Array.isArray(items) || !items.length || items.length + this.pending.length > LIMITS.queue.maxPending) return invalid('批次不能为空或超过队列容量')
    if (groupLabel != null && (typeof groupLabel !== 'string' || !groupLabel.trim() || groupLabel.length > 160)) return invalid('groupLabel 无效')
    // Prepare against a detached queue: no dispatch, persistence or partial visible submissions.
    const staged = Object.create(this)
    const store = this.store
    Object.assign(staged, { jobs: [...this.jobs], pending: [...this.pending], waiters: new Map(), staging: true, paused: true, disposed: false })
    const groupId = `g_${randomBytes(6).toString('hex')}`
    const ids = items.map(() => `j_${randomBytes(6).toString('hex')}`)
    const graph = items.map((item, index) => ({ id: ids[index], dependsOn: (Array.isArray(item?.dependsOnIndex) ? item.dependsOnIndex : []).map(i => ids[i]) }))
    if (items.some(item => !item || typeof item !== 'object' || Array.isArray(item)
      || (item.dependsOn !== undefined && !Array.isArray(item.dependsOn))
      || (item.dependsOnIndex !== undefined && (!Array.isArray(item.dependsOnIndex) || item.dependsOnIndex.some(i => !Number.isInteger(i) || i < 0 || i >= items.length))))) return invalid('dependsOnIndex 必须是有效的批次索引，dependsOn 必须是数组')
    if (hasDependencyCycle(graph)) return invalid('批次存在循环依赖')
    const accepted = []
    // Topological validation supports both backward and forward index references.
    const remaining = new Set(items.map((_, index) => index))
    while (remaining.size) {
      for (const index of remaining) {
        const item = items[index]
        if ((item.dependsOnIndex ?? []).some(i => remaining.has(i))) continue
        const request = structuredClone({ ...item, groupId, groupLabel })
        request.dependsOn = [...new Set([...(item.dependsOn ?? []), ...graph[index].dependsOn])]
        if (request.inputBinding?.referenceFromIndex !== undefined) {
          const i = request.inputBinding.referenceFromIndex
          if (!Number.isInteger(i) || !item.dependsOnIndex?.includes(i)) return invalid('referenceFromIndex 必须引用前置索引')
          request.inputBinding = { referenceFromJob: ids[i], imageIndex: request.inputBinding.imageIndex ?? 0 }
        }
        const result = await staged.submitPrepared(request, meta)
        if (!result.ok) return result
        const job = staged.jobs.find(job => job.id === result.job.id)
        job.id = ids[index]
        accepted[index] = job
        remaining.delete(index)
      }
    }
    if (this.disposed || this.store !== store || workspaceRoot(this.ctx) !== this.storeRoot) return invalid('工作区已变化')
    if (this.pending.length + accepted.length > LIMITS.queue.maxPending) return invalid('队列已满')
    if (accepted.some(job => (job.dependsOn ?? []).some(id => !ids.includes(id) && !this.jobs.some(item => item.id === id)))) return invalid('前置任务已移除')
    this.jobs.push(...accepted)
    this.pending.push(...accepted)
    this.trim()
    this.cascadeDependencies()
    this.changed({ immediate: true })
    void this.runNext()
    return { ok: true, groupId, jobs: accepted.map(job => this.publicView(job)) }
  }

  groupAction({ groupId, action } = {}) {
    const jobs = this.jobs.filter(job => job.groupId === groupId && groupId)
    if (!jobs.length) return { ok: false, code: 'not_found', message: '任务组不存在' }
    if (!['cancel', 'retry-failed'].includes(action)) return invalid('未知任务组操作')
    const prevSuppress = this.suppressDispatch
    this.suppressDispatch = true
    let results
    try {
      results = action === 'cancel'
        ? jobs.filter(job => !TERMINAL_STATUS.has(job.status)).map(job => this.cancel(job.id))
        : jobs
            .filter(job => job.status === 'failed' && !this.jobs.some(next => next.retryOf === job.id))
            .map(job => this.retry(job.id))
    } finally { this.suppressDispatch = prevSuppress }
    this.changed()
    void this.runNext()
    return { ok: true, jobs: results.filter(result => result.ok).map(result => result.job), rejected: results.filter(result => !result.ok), queue: this.queueStats() }
  }

  cascadeDependencies() {
    const hadRecoverable = this.recoverableCount > 0
    let changed = true
    while (changed) {
      changed = false
      for (const job of [...this.pending]) {
        const upstream = (job.dependsOn ?? []).map(id => this.jobs.find(item => item.id === id)).find(item => item && ['failed', 'cancelled'].includes(item.status))
        if (!upstream) continue
        delete job.recovered
        Object.assign(job, { status: 'cancelled', cancelRequested: true, stage: '前置任务未完成', finishedAt: new Date().toISOString(), upstreamError: upstream.upstreamError ?? (upstream.status === 'failed' ? 'upstream_failed' : 'upstream_cancelled') })
        this.dropFromPending(job)
        this.wakeWaiters(job.id)
        changed = true
      }
    }
    this.recoverableCount = this.pending.filter(job => job.recovered).length
    // 重启恢复锁引起的暂停在待恢复任务全部被取消/级联清理后应自动解除，避免队列静默卡死。
    if (hadRecoverable && this.recoverableCount === 0 && !this.manualPaused) {
      this.paused = false
    }
  }

  bindInput(job) {
    if (!job.inputBinding) return
    const upstream = this.jobs.find(item => item.id === job.inputBinding.referenceFromJob)
    const path = upstream?.output?.images?.[job.inputBinding.imageIndex ?? 0]?.path
    if (!path || upstream.status !== 'done') throw Object.assign(new Error('前置产物不存在'), { code: 'invalid_request' })
    job.reference = { path, sourcePath: path, strength: job.reference?.strength ?? 0.75 }
    job.params.reference = { ...job.params.reference, sourcePath: path }
    if (job.provider === 'cloud-api' && job.tool === 'generate') {
      job.reference = null
      job.references = [path]
      delete job.params.reference
      job.params.referenceSources = [path]
    }
  }
}
