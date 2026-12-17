/**
 * 出图任务队列（协议见 docs/SPEC.md 第 2.2 节）。
 *
 * 单个 GPU 通道串行；远端 GPU、本机 GPU、工坊与商业 API 分槽并行。
 * 调度策略、队列操作与快照存储分别位于 scheduler / controls / store。
 *
 * 从 `lib/jobs.js` 拆出：本文件只放 `JobQueue` 状态机（入队、串行执行、取消、
 * 产物持久化、`waitFor` 长轮询通知）；参数校验在 `./validator.js`，
 * 错误归因在 `./errors.js`，参考图读取在 `./reference-loader.js`。
 */

import { AsyncLocalStorage } from 'node:async_hooks'

import { TIMEOUTS } from '../../shared/contract.js'
import { clampIdleAutoStopMs, createIdleAutoStopWatchdog, planOfflineBatch } from '../../shared/offline-batch.js'
import { createLogger } from '../log.js'
import { isCloudApiProvider } from '../providers/index.js'
import { cancelRemoteJob } from '../remote.js'
import { runtimePlanIdentity } from '../runtime-plans.js'
import { QueueControls } from './controls.js'
import { runNext, executeJob, runJob, runLocalWorkshop, waitSessionReady, taskPayload, resolveReferencePayload, resolveReferenceImagesPayload, imageApiConfig, resolveCloudVendorCall, generateCloud, generateCloudVideo, generate } from './dispatcher.js'
import { JobCancelled, isoNow } from './errors.js'
import { stageCodeOf, progressOf, captureProvenance, remoteCapabilities, remoteBinaryEnabled, remoteEventsEnabled, remoteSupportsCancel, remoteSupportsQuantization, remoteSupportsMesh3dTexture, artifactDirOf, artifactExtensionOf, fetchArtifacts, generateTimeoutError, generationBudgetMs, runRemoteImage, persistResult, retainedResults, finalizeCancelled, traceMetricsOf, emitRunTrace } from './progress.js'
import { createE2eeClient } from '../e2ee-client.js'
import { sessionStateOf } from './protocol.js'
import { trim, dropFromPending, releaseAutoStartedSession, cleanupArtifacts } from './retention.js'
import { LANE_CONCURRENCY, TERMINAL_STATUS, laneOf } from './scheduler.js'
import { submitPrepared, submit, submitValidated } from './submit.js'

export { normalizeMesh3dResults, normalizeVideoResults, normalizeWorkshopResults, providerGateOf, workshopChannelOrderOf } from './protocol.js'

const log = createLogger({ scope: 'jobs' })

export class JobQueue extends QueueControls {
  constructor({ ctx, session, defaultPreset, options = {} }) {
    super()
    this.ctx = ctx
    this.log = log
    this.primarySession = session
    // 应用层 E2EE：会话按 (endpoint, token) 懒建并缓存；老 Worker / 降级场景返回 null，
    // 所有调用方拿到 null 就走明文，行为与阶段 2 完全一致。
    this.e2ee = createE2eeClient({
      ctx,
      getConnection: () => this.session?.connection?.() ?? null,
    })
    this.executionContext = new AsyncLocalStorage()
    this.defaultPreset = defaultPreset
    this.options = {
      sessionWaitMs: TIMEOUTS.sessionWaitMs,
      generateTimeoutMs: TIMEOUTS.remoteJobMs,
      // 取消感知等待的轮询间隔：生产 1s；测试可调小以加速离线回归。
      sessionPollMs: 1000,
      onStoreError: error => log.warn('队列快照读写失败', error?.message ?? error),
      ...options,
    }
    // 商业生图 API 的连接配置 getter（app-config 注入）；缺省表示未配置。
    if (typeof this.options.getImageApiConfig !== 'function') this.options.getImageApiConfig = () => null
    this.jobs = []
    this.pending = []
    this.runningByLane = new Map(Object.keys(LANE_CONCURRENCY).map(lane => [lane, new Set()]))
    this.previousByLane = new Map()
    this.paused = false
    this.manualPaused = false
    this.suppressDispatch = false
    this.affinityBatching = true
    this.autoStopOnIdle = options.autoStopOnIdle === true
    this.idleAutoStopMs = clampIdleAutoStopMs(options.idleAutoStopMs)
    this.idleWatchdog = null
    this.recoverableCount = 0
    this.retryTimers = new Set()
    this.disposed = false
    this.abortController = new AbortController()
    // 取消最后一个等待启动的任务后，后台回收自动拉起的会话；后续任务必须等它
    // 收尾后再启动，避免新旧两轮实例的 teardown / start 交叉。
    this.releasingAutoSession = null
    // 跟踪在途的远端 session.start()，避免取消 waiting-session 立即释放槽位后与下一任务并发启动冲突。
    this.startingSession = null
    // waitFor 的等待者：jobId → Set<唤醒函数>。注册在任务进入终态前完成，
    // 唤醒由 runNext 的收尾路径与 dispose() 统一触发（不再按固定间隔轮询）。
    this.waiters = new Map()
    this.loadWorkspace()
  }

  get session() { return this.executionContext.getStore()?.session ?? this.primarySession }

  // Legacy consumers still receive one GPU job, while the scheduler owns all slots.
  get running() {
    for (const lane of Object.keys(LANE_CONCURRENCY)) {
      const job = this.runningByLane.get(lane)?.values().next().value
      if (job) return job
    }
    return null
  }

  // ---- 读取 ---------------------------------------------------------------

  list(limit = 20) {
    const recent = new Set(this.jobs.slice(-limit))
    const groups = new Set(this.jobs.filter(job => recent.has(job) || !TERMINAL_STATUS.has(job.status)).map(job => job.groupId).filter(Boolean))
    return this.jobs.filter(job => recent.has(job) || !TERMINAL_STATUS.has(job.status) || groups.has(job.groupId))
      .reverse().map((job) => this.publicView(job))
  }

  get(id) {
    const job = this.jobs.find((item) => item.id === id)
    return job ? this.publicView(job) : null
  }

  get lastFinished() {
    let latest = null
    let latestTime = -1
    for (let index = 0; index < this.jobs.length; index += 1) {
      const job = this.jobs[index]
      if (!TERMINAL_STATUS.has(job.status)) continue
      const ts = job.finishedAt ? Date.parse(job.finishedAt) : NaN
      const score = Number.isFinite(ts) ? ts : 0
      if (!latest || score >= latestTime) {
        latest = job
        latestTime = score
      }
    }
    return latest ? this.publicView(latest) : null
  }

  setAutoStopOnIdle(enabled, idleTimeoutSec) {
    this.autoStopOnIdle = Boolean(enabled)
    if (Number.isFinite(Number(idleTimeoutSec)) && Number(idleTimeoutSec) > 0) {
      this.idleAutoStopMs = clampIdleAutoStopMs(Number(idleTimeoutSec) * 1000)
    }
    this.idleWatchdog?.cancel()
    this.idleWatchdog = null
    this.syncIdleAutoStop()
  }

  syncIdleAutoStop() {
    if (!this.autoStopOnIdle || this.disposed) {
      this.idleWatchdog?.cancel()
      this.idleWatchdog = null
      return
    }
    if (!this.idleWatchdog) {
      this.idleWatchdog = createIdleAutoStopWatchdog({
        idleTimeoutMs: this.idleAutoStopMs,
        now: this.options.now,
        setTimer: this.options.setTimer,
        clearTimer: this.options.clearTimer,
        onIdleStop: ({ idleMs }) => {
          log.info(`idle_auto_stop triggered idleMs=${idleMs}`)
          if (typeof this.options.onIdleAutoStop === 'function') {
            void Promise.resolve(this.options.onIdleAutoStop({ idleMs })).catch(() => {})
          } else if (typeof this.primarySession?.stop === 'function') {
            void Promise.resolve(this.primarySession.stop()).catch(() => {})
          }
        },
      })
    }
    const hasRemoteActive =
      this.runningByLane.get('remote-gpu').size > 0 ||
      this.pending.some((job) => laneOf(job) === 'remote-gpu')
    if (hasRemoteActive || this.paused) {
      this.idleWatchdog.markBusy()
    } else {
      this.idleWatchdog.markIdle()
    }
  }

  queueStats() {
    const activeJobs = [
      ...Object.keys(LANE_CONCURRENCY).flatMap(lane => [...this.runningByLane.get(lane)]),
      ...this.pending,
    ]
    const batchPlan = activeJobs.length > 0
      ? planOfflineBatch(activeJobs.map(job => ({
        id: job.id,
        presetId: job.presetId,
        prompt: job.params?.prompt,
        negativePrompt: job.params?.negativePrompt,
        loras: job.params?.loras,
        nsfw: job.params?.nsfw,
        privacyMode: job.params?.privacyMode,
      })))
      : null
    const watchdogStatus = this.idleWatchdog?.status() ?? { state: 'disarmed', remainingMs: null }
    return {
      running: this.running?.id ?? null, pending: this.pending.length,
      paused: this.paused, affinityBatching: this.affinityBatching, recoverableCount: this.recoverableCount,
      batchPlan,
      idleAutoStop: {
        enabled: this.autoStopOnIdle,
        timeoutMs: this.idleAutoStopMs,
        state: watchdogStatus.state,
        remainingMs: watchdogStatus.remainingMs,
      },
      lanes: Object.fromEntries(Object.entries(LANE_CONCURRENCY).map(([lane, concurrency]) => [lane, {
        running: [...this.runningByLane.get(lane)].map(job => job.id),
        pending: this.pending.filter(job => laneOf(job) === lane).length, concurrency,
      }])),
    }
  }

  /**
   * 结构化阶段标识（稳定英文，客户端按它选本地化文案，不再解析中文 `stage`）。
   *
   * 取值域：queued / remote-queued / waiting-session / loading / running / finalizing / 终态。
   * `loading` 也包含会话已就绪但远端 job 仍在加载模型，
   * 与「等 Kernel 排队」区分开，英文界面才能分别显示等待与加载。
   */
  stageCodeOf(job) { return stageCodeOf(this, ...arguments) }

  /**
   * 结构化分张进度：只在 running 时给 `{ done, total }`，其他状态为 null。
   *
   * `done` 是「已完成的张数」（0 起）。旧的 `stage` 文本用 `done + 1` 表示「正在出第
   * 几张」，语义不同且要向后兼容，所以 stage 保持原样，客户端用本字段做精确进度。
   */
  progressOf(job) { return progressOf(this, ...arguments) }

  /**
   * 记录本次任务真正使用的算力来源与设备（进入 meta.json，供画廊 / 舞台展示）。
   * provider 在入队时固定，这里只补设备信息，不允许改变任务执行来源。
   */
  captureProvenance(job, { cloud = false } = {}) { return captureProvenance(this, ...arguments) }

  publicView(job) {
    return {
      id: job.id,
      priority: job.priority ?? 0, retryOf: job.retryOf ?? null,
      attempt: job.attempt ?? 1, maxAttempts: job.maxAttempts ?? 2,
      lane: job.lane ?? laneOf(job), groupId: job.groupId ?? null, groupLabel: job.groupLabel ?? null,
      dependsOn: [...(job.dependsOn ?? [])], inputBinding: job.inputBinding ?? null,
      upstreamError: job.upstreamError ?? null,
      queuePosition: job.status === 'queued' ? this.pending.indexOf(job) : null,
      retryAt: job.retryAt ?? null,
      status: job.status,
      stage: job.stage,
      stageCode: this.stageCodeOf(job),
      remotePhase: job.status === 'running' ? (job.remotePhase ?? null) : null,
      // 请求类型（generate / upscale / outpaint）：客户端幽灵节点与版本树按它决定展示与归组；
      // 缺省 generate，旧任务与旧客户端读不到该字段时行为不变。
      tool: job.tool ?? 'generate',
      ...(job.creationProvider ? { creationProvider: job.creationProvider } : {}),
      // 产物媒体类型（M4.1 视频 / M4.4a 3D）：排队卡与舞台按它选视图；旧任务缺省 image。
      mediaType:
        job.mediaType === 'video'
          ? 'video'
          : job.mediaType === 'mesh3d'
            ? 'mesh3d'
            : job.mediaType === 'spatial3dgs'
              ? 'spatial3dgs'
              : 'image',
      progress: this.progressOf(job),
      modelPreparation: job.modelPreparation ? { ...job.modelPreparation } : null,
      preview: job.status === 'running' ? job.preview ?? null : null,
      presetId: job.presetId,
      // 本次任务实际运行的算力来源与设备：排队卡 / 舞台进度可据此显示「Colab · L4」。
      provider: job.provider ?? null,
      device: job.device ?? null,
      deviceCount: job.deviceCount ?? null,
      // 精度档：旧任务没有该字段时为 null；新任务在排队卡 / 产物角标显示实际精度。
      variantId: job.variantId ?? null,
      ...(job.runtimePlan ? { generationTier: job.runtimePlan.generationTier, runtimePlan: runtimePlanIdentity(job.runtimePlan) } : {}),
      precision: job.precision ?? null,
      downloadGb: job.downloadGb ?? null,
      quantizationScheme: job.quantizationScheme ?? null,
      params: { ...job.params },
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      seconds: job.seconds,
      sessionState: job.sessionState,
      modelId: job.modelId ?? null,
      output: job.output ?? null,
      error: job.error ? { ...job.error } : null,
      // 「是否还有未收敛的取消请求」：running 合作式停止期间为 true；
      // 终态（done / failed / cancelled）与未取消一律 false（字段始终存在，客户端不必猜）。
      // 内部 job.cancelRequested 保留到收尾完成，供等待循环/逐张循环尽早退出。
      cancelRequested: job.cancelRequested === true && !TERMINAL_STATUS.has(job.status),
    }
  }

  // ---- 提交 ---------------------------------------------------------------

  /** Only maintained requests need async read-only environment inspection.
   * Keep submit() synchronous for legacy callers and offline fixtures. */
  async submitPrepared(request = {}, meta = {}) { return submitPrepared(this, ...arguments) }

  /**
   * 校验并排队。
   *
   * 阶段十五 Phase B 起按 `tool` 分派三类请求（缺省 generate，旧客户端零影响）：
   *  - generate：文生图 / 图生图 / 局部重绘，与拆分前逐字一致；
   *  - upscale：高清放大，跳过扩散预设，固定 1 张，只收一张源图（无蒙版）；
   *  - outpaint：扩图，与 generate 同路径，额外记录客户端给的来源图 `sourcePath`。
   *
   * @param {object} request 见 docs/SPEC.md 第 2.2 节
   * @returns {{ ok: true, job: object } | { ok: false, code: string, message: string }}
   */
  submit(request = {}, meta = {}) { return submit(this, ...arguments) }

  submitValidated(request = {}, meta = {}) { return submitValidated(this, ...arguments) }

  /**
   * 兼容入口：与 :meth:`submit` 同义（工坊路由按 `queue.enqueue(...)` 命名调用）。
   *
   * 历史调用面（`/api/generate`、Agent 工具）一直用 `submit`；工坊路由的规格书写的是
   * `enqueue`。这里保留一个入口别名而不是让调用方感知两套命名，语义 / 返回形状完全一致。
   *
   * @param {object} request 与 submit 相同的请求体
   * @returns {{ ok: true, job: object } | { ok: false, code: string, message: string }}
   */
  enqueue(request = {}) {
    return this.submit(request)
  }

  trim() { return trim(this) }

  /** 从待执行队列移除任务（已在执行/已不在队列时为空操作）。 */
  dropFromPending(job) { return dropFromPending(this, ...arguments) }

  /**
   * 任务取消后的实例回收：仅当会话由生成队列自动拉起、仍停在启动阶段，
   * 且队列里已经没有后续任务时，放弃这一轮启动。
   *
   * 用户手动唤醒的会话（`startedByJob === false`）保持运行；已有后续任务时
   * 也不回收，让下一个任务继续复用同一次启动。
   */
  releaseAutoStartedSession() { return releaseAutoStartedSession(this) }

  // ---- 取消 ---------------------------------------------------------------

  /**
   * 取消任务（取消语义见 shared/contract.js 的 JOB_CANCEL 与 docs/SPEC.md §2.2）。
   *
   * - `queued`：从 pending 移除并立即置为终态 cancelled；若当前没有 running，
   *   立刻推进后续任务（取消不能把队列卡住）。
   * - `waiting-session`：置 cancelRequested 并立即置终态，同时释放串行槽位——
   *   会话等待循环下一拍（约 1 秒）就会感知取消并退出，不必等满 sessionWaitMs
   *   （45 分钟）才轮到后面的任务（队头阻塞）。
   * - `running`：置 cancelRequested 并尽力尽早中断底层推理：
   *   - 云厂商：中止该任务独立的 AbortController，在途 HTTP 立刻断开；
   *   - 本机 GPU：通知 sd-server `/cancel`，并撤回未消费的 prefetched 预提交；
   *   - 私有 Worker：能力位 `cancel === true` 时调用 `/cancel`，让远端在下一个
   *     step 回调中断采样；旧 Worker 无该能力时静默回退到合作式停止。
   *   已完成的图片仍落盘，被中止的当前张不进入 results，任务最终收敛为 cancelled。
   * - `done` / `failed` / `cancelled`：终态不做任何改变，返回 already-finished。
   *
   * @param {string} id 任务 id
   * @returns {{ ok: true, job: object, disposition: 'dequeued'|'cooperative'|'already-finished' }
   *   | { ok: false, code: 'not_found' }}
   */
  cancel(id) {
    const job = this.jobs.find((item) => item.id === id)
    if (!job) return { ok: false, code: 'not_found' }

    if (TERMINAL_STATUS.has(job.status)) {
      return { ok: true, job: this.publicView(job), disposition: 'already-finished' }
    }

    if (job.status === 'queued' || job.status === 'waiting-session') {
      const wasWaitingSession = job.status === 'waiting-session'
      job.preparationController?.abort(new JobCancelled())
      this.dropFromPending(job)
      job.cancelRequested = true
      delete job.recovered
      job.status = 'cancelled'
      job.stage = '已取消'
      job.finishedAt = isoNow()
      job.error = null
      job.sessionState = sessionStateOf(this.session)
      emitRunTrace(this, job, traceMetricsOf(job, []), 'canceled')
      // 等待会话的任务此刻占用串行槽位：立刻让出，后续任务不必等等待循环超时。
      // runNext 的 finally 用 `this.running === job` 守卫，不会误清掉下一个任务的占位。
      this.runningByLane.get(laneOf(job)).delete(job)
      // 取消即终态：登记中的 waitFor 等待者立刻拿到 cancelled 快照。
      this.wakeWaiters(job.id)
      this.cascadeDependencies()
      this.changed({ immediate: true })
      // 只记结构化摘要（jobId/张数/disposition），prompt 正文不进日志。
      log.info(
        `job_cancelled jobId=${job.id} disposition=dequeued images=${job.output?.images?.length ?? 0} ` +
          `total=${job.params.count} pending=${this.pending.length}`,
      )
      // 队列已经空了：如果实例是任务自动拉起的，别让用户看着一份没有任务的启动进度。
      if (wasWaitingSession && laneOf(job) === 'remote-gpu') this.releaseAutoStartedSession()
      if (!this.disposed) void this.runNext()
      return { ok: true, job: this.publicView(job), disposition: 'dequeued' }
    }

    // running：不改 status（客户端继续显示生成中/正在停止），由当前张收尾后收敛。
    if (job.cancelRequested !== true) {
      job.cancelRequested = true
      // 只有真正可中断的来源才 abort 在途请求：旧 Worker 不支持 /cancel 时若提前
      // 中止轮询，只会丢掉任务而让远端继续空烧 GPU，兼容路径必须保持合作式。
      const interruptible =
        job.provider === 'local-gpu'
        || job.execution === 'local'
        || isCloudApiProvider(job.provider)
        || this.remoteSupportsCancel()
      // 云 API / 本机工坊没有可撤销的远端任务：直接 abort 在途请求。
      // 本机 sd-server 与支持 /cancel 的 Worker 则等待 /job 返回 cancelled，
      // 确认底层真的停下后再释放槽位（旧 Worker 无能力位时保持合作式）。
      if (isCloudApiProvider(job.provider) || job.execution === 'local') {
        job.abortController?.abort(new JobCancelled())
        job.localAbortController?.abort(new JobCancelled())
      }
      const triggerCancel = typeof job.cancelInFlight === 'function'
        ? job.cancelInFlight
        : job.provider === 'local-gpu' && job.remoteJobId
          ? () => {
              const laneSession = this.options.getSessionForLane?.(laneOf(job)) ?? this.primarySession
              const conn = laneSession?.connection?.()
              if (!conn?.endpoint || !conn?.token) return false
              return cancelRemoteJob(conn.endpoint, conn.token, job.remoteJobId, 5000, this.ctx, {
                e2ee: this.e2ee,
                connection: conn,
              })
            }
          : null
      if (triggerCancel) {
        // cancel() 是同步 API：取消受理后立即返回，底层中断在后台收敛。
        void Promise.resolve().then(triggerCancel).catch(() => {})
      }
      log.info(
        `job_cancel_requested jobId=${job.id} disposition=${interruptible ? 'interrupt' : 'cooperative'} ` +
          `provider=${job.provider ?? 'unknown'} total=${job.params.count}`,
      )
    }
    this.changed()
    return { ok: true, job: this.publicView(job), disposition: 'cooperative' }
  }

  // ---- 执行 ---------------------------------------------------------------

  /** 队列记账与串行占位：把任务交给 runJob，失败统一折叠成 job.error。 */
  async runNext(targetLane) { return runNext(this, ...arguments) }

  async executeJob(job) { return executeJob(this, ...arguments) }

  /**
   * 会话等待 + 逐张远端调用；成功路径的落盘与收尾交给 persistResult，
   * 取消路径交给 finalizeCancelled（已完成的图片照常落盘，状态写成 cancelled）。
   */
  async runJob(job) { return runJob(this, ...arguments) }

  async runLocalWorkshop(job) { return runLocalWorkshop(this, ...arguments) }

  /**
   * 可取消的会话等待（替代不可中断的 `session.ensureReady()`）。
   *
   * 每 `sessionPollMs`（生产约 1 秒）读一次 `session.snapshot()`：
   *  - ready 返回快照；error 抛会话错误；absent / stopping 抛 session_absent；
   *  - 先检查 job.cancelRequested 与 queue.disposed：取消后下一拍即退出，
   *    waiting-session 的取消不会卡满 sessionWaitMs（45 分钟队头阻塞）；
   *  - 超时抛 session_timeout。
   * 保留原 onTick 行为：每拍把会话状态写进 job.sessionState / job.stage（SESSION_STAGE 文案）。
   */
  async waitSessionReady(job) { return waitSessionReady(this, ...arguments) }

  /**
   * 单张任务的远端载荷：`tasks` 只含 1 项，幂等键 `<宿主 job.id>-<两位序号>`。
   *
   * 逐张提交是合作式取消的前提：一张完成后才提交下一张，取消时不再提交剩余张数。
   * daemon 的 jobId 只接受字母/数字/点/下划线/短横线且 ≤64 字符，这里的键满足该约束。
   * 图生图时在 job 级带 `reference: { image_b64, strength }`（一张参考图跑整批）；
   * 局部重绘再带 `reference.mask_b64`（同样整批共用一张蒙版）。
   */
  taskPayload(job, preset, index, reference = null, referenceImages = null, resultMode = 'inline') { return taskPayload(this, ...arguments) }

  /**
   * 把任务里的参考图解析成远端载荷：`{ image_b64, strength, mask_b64? }`；没有参考图返回 null。
   *
   * 实现见 `./reference-loader.js`（路径越界校验 + 体积/魔数校验）；这里只负责把
   * 队列作用域的日志器传下去，保持 `reference_read_failed` 的 scope 与文案不变。
   */
  async resolveReferencePayload(job) { return resolveReferencePayload(this, ...arguments) }

  /**
   * 把任务里的原生参考图路径列表读盘并做成远端载荷：`[{ image_b64 }, ...]`；没有参考图返回 null。
   *
   * 与单图垫图一样只在进入生成时解析一次（整批 count 共用）；失败（文件被删、超体积、
   * 总体积超预算）在提交远端请求之前抛出，任务以 `invalid_path` / `invalid_request` 失败。
   */
  async resolveReferenceImagesPayload(job) { return resolveReferenceImagesPayload(this, ...arguments) }

  // ---- 协议 v2：能力协商 / 二进制产物 / SSE ----

  /** `/health.capabilities` 快照；旧 daemon / 测试替身没有时返回 null。 */
  remoteCapabilities() { return remoteCapabilities(this) }

  /** 是否走 `result_mode=binary`：provider 能力位 + 远端自报能力双重确认。 */
  remoteBinaryEnabled() { return remoteBinaryEnabled(this) }

  /** 是否订阅 `/events`：同上，缺任一侧就回退轮询。 */
  remoteEventsEnabled() { return remoteEventsEnabled(this) }

  /** 远端是否声明支持指定量化格式；旧 Worker 没有 capabilities 时交给执行期报错。 */
  remoteSupportsQuantization(name) { return remoteSupportsQuantization(this, ...arguments) }

  /** 远端 Worker 是否声明支持 `POST /cancel`；旧 Worker 缺省按不支持处理。 */
  remoteSupportsCancel() { return remoteSupportsCancel(this) }

  /** 远端是否声明支持带贴图的 3D PBR；旧 Worker 只能走几何白模兼容路径。 */
  remoteSupportsMesh3dTexture(modelId) { return remoteSupportsMesh3dTexture(this, ...arguments) }

  /** 本任务的临时产物目录（下载完成后由 saveJobOutput 读取，收尾时整目录删除）。 */
  artifactDirOf(job) { return artifactDirOf(this, ...arguments) }

  async cleanupArtifacts(job) { return cleanupArtifacts(this, ...arguments) }

  /**
   * 把 `/job` 的二进制元数据下载成本地临时文件。
   *
   * 远端在 binary 模式下 `results[]` 只带 `{index,bytes,sha256,media_type}`；这里逐张
   * `GET /artifact` 到 `%TEMP%/aigc-studio/artifacts/<jobId>/`，校验 sha256 后把
   * `tempPath` 挂回结果项（`saveJobOutput` 优先读它）。
   * 单张写盘失败（`artifactError`）仍带 `image_b64`，这里原样保留走 inline 兼容分支。
   */
  /** 推导 binary 下载临时文件的扩展名（优先读远端 artifact_file / media_type，回退按 job.mediaType）。 */
  artifactExtensionOf(item, job) { return artifactExtensionOf(this, ...arguments) }

  async fetchArtifacts(job, remoteJobId, items, { endpoint, token, signal }) { return fetchArtifacts(this, ...arguments) }

  /**
   * 生成阶段超时错误：逐张提交与高清放大共用同一文案与错误码。
   */
  generateTimeoutError(job) { return generateTimeoutError(this, ...arguments) }

  generationBudgetMs(job) { return generationBudgetMs(this, ...arguments) }

  /**
   * 提交一张远端任务并轮询到完成（逐张出图与高清放大共用）。
   *
   * 轮询容错、失败退避、同幂等键重投、单张预算全部复用 `waitForJob`：
   * 重投时用同一份 payload（同一 jobId），daemon 命中幂等键返回原 job，不重复出图。
   *
   * @param {object} job 已排队的任务（用于进度与 remoteJobId 记账）
   * @param {object} payload 远端 /generate 请求体（含本张的幂等键）
   * @param {{ endpoint: string, token: string, total: number, done: number, remainingMs: number }} context
   *   done：本张开始前已完成的张数（分张进度与 stage 文本用；0 表示第一张）
   * @returns {Promise<object>} /job 的 done 快照（含 results / model_id）
   */
  async runRemoteImage(job, payload, { endpoint, token, total, done, remainingMs }) { return runRemoteImage(this, ...arguments) }

  /**
   * 商业生图 API 的连接配置（vendor / model / baseUrl / apiKey）。
   *
   * 由 app-config 注入 getter：设置抽屉保存后，下一个任务立即使用新配置。
   * 返回值只在本进程内流转，apiKey 不进入 job 快照 / 日志 / meta。
   */
  imageApiConfig() { return imageApiConfig(this) }

  /** 解析云端预设对应的服务商端点与 API Key（支持方式 B 多服务商同框切换）。 */
  resolveCloudVendorCall(config, preset) { return resolveCloudVendorCall(this, ...arguments) }

  /**
   * 商业生图 API 的逐张生成（M3.5 Phase A）。
   *
   * 与远端路径共用同一套进度、取消与落盘语义：一张完成才提交下一张，取消后不再提交
   * 剩余张数；成图以 `image_b64` 交给 `saveJobOutput`，继续复用本地归档 / 版本树 / 交付。
   * 请求超时与取消由 AbortSignal 控制（用户取消是合作式的，当前这张会自然完成）。
   */
  async generateCloud(job) { return generateCloud(this, ...arguments) }

  /**
   * 商业视频 API 的提交 / 轮询 / 下载（M4.1）。
   *
   * 与生图共用任务状态机与落盘：视频先下载到任务级临时目录（`tempPath`），
   * `saveJobOutput` 读文件写成 `01.mp4` 并写 `mediaType: 'video'` 的 meta。
   * 取消是合作式的：提交与轮询期间收到取消会中断轮询，已完成的结果照常收尾。
   */
  async generateCloudVideo(job, { preset, vendorCall }) { return generateCloudVideo(this, ...arguments) }

  /**
   * 逐张提交远端异步任务并轮询到完成（每张一个远端 job）；高清放大只有一张。
   *
   * 轮询容错、失败退避、同幂等键重投、整体预算全部复用 `waitForJob`：
   * 重投时用同一张的 payload（同一 jobId），daemon 命中幂等键返回原 job，不重复出图。
   * 每完成一张：results.push、job.progress 更新、job.stage 保持旧语义（done+1 表示正在出第几张）。
   * 每张开始前检查 cancelRequested：已取消就跳出，不再提交剩余张数。
   *
   * upscale（阶段十五 Phase B1）：远端有独立的超分分支，只发 1 个任务、不下发
   * pipeline / tasks / strength，`tool: 'upscale'` + 源图即全部载荷；轮询、取消与
   * 失败语义与普通出图完全一致（取消是合作式的：当前这张放大完成后收尾）。
   *
   * 错误对象与文案固定：session_absent（连接不可用）/ empty_result（无图片）；
   * 远端任务的失败码（oom / load_failed / generation_failed …）原样透传。
   *
   * @param {object} job 已排队的任务（含 tool / presetId / params / id / stage）
   * @returns {Promise<{ results: object[], modelId: string|null, cancelled: boolean }>}
   */
  async generate(job) { return generate(this, ...arguments) }

  /**
   * 落盘并收尾。
   * 顺序不能改：先写 finishedAt/seconds 再调 saveJobOutput，meta.json 才能带上完成时间；
   * modelId 在落盘之后才覆盖（meta 里保留提交时的 preset.repo，与拆分前一致）。
   */
  async persistResult(job, results, { startedAt, modelId }) { return persistResult(this, ...arguments) }

  async retainedResults(job) { return retainedResults(this, ...arguments) }

  /**
   * 取消收尾。
   *
   * 已完成的图片仍落盘（复用 saveJobOutput，与 persistResult 同一套写盘逻辑），但状态
   * 固定写 cancelled —— 绝不写成 done；一张都没完成时 output 保持 null，不生成空产物目录。
   * queued / waiting-session 的取消已由 cancel() 立即收尾（status 已是 cancelled），
   * 这里只补会话状态，不重复写 finishedAt、不覆盖已有 output。
   *
   * @param {object} job 被取消的任务
   * @param {{ startedAt?: number|null, results?: object[], modelId?: string|null }} [context]
   */
  async finalizeCancelled(job, { startedAt = null, results = [], modelId = null } = {}) { return finalizeCancelled(this, ...arguments) }

  // ---- 等待 ---------------------------------------------------------------

  /** 唤醒并清理某个任务的全部等待者；同一 jobId 的等待者只唤醒一次。 */
  wakeWaiters(id) {
    const waiters = this.waiters.get(id)
    if (!waiters) return
    this.waiters.delete(id)
    for (const wake of waiters) wake()
  }

  /** 卸载时唤醒全部等待者，避免调用方永远挂在 pending Promise 上。 */
  wakeAllWaiters() {
    for (const id of [...this.waiters.keys()]) this.wakeWaiters(id)
  }

  /** 超时路径解除单个等待者登记（其他等待者不受影响）。 */
  removeWaiter(id, waiter) {
    const waiters = this.waiters.get(id)
    if (!waiters) return
    waiters.delete(waiter)
    if (waiters.size === 0) this.waiters.delete(id)
  }

  /**
   * 等待某个 job 结束；超时不抛错，返回当前快照。
   *
   * 事件驱动：任务进入终态时由 runNext 的收尾路径唤醒全部等待者。
   * 注册前先看一次当前状态（get 同步执行），覆盖「任务在 waitFor 之前已结束」的情况；
   * waitSeconds <= 0 或已终态时立即返回，不挂定时器。
   */
  async waitFor(id, waitSeconds = 0) {
    const current = this.get(id)
    if (!current) return null
    const seconds = Math.max(0, Math.min(600, Number(waitSeconds) || 0))
    if (seconds <= 0 || TERMINAL_STATUS.has(current.status) || this.disposed) return current

    return new Promise((resolve) => {
      let timer = null
      const finish = () => {
        if (timer) clearTimeout(timer)
        resolve(this.get(id))
      }
      timer = setTimeout(() => {
        this.removeWaiter(id, finish)
        finish()
      }, seconds * 1000)
      const waiters = this.waiters.get(id)
      if (waiters) waiters.add(finish)
      else this.waiters.set(id, new Set([finish]))
    })
  }

  dispose() {
    log.info(`dispose pending=${this.pending.length} running=${this.running?.id ?? 'none'}`)
    this.changed({ immediate: true })
    this.disposed = true
    this.idleWatchdog?.cancel()
    this.idleWatchdog = null
    for (const timer of this.retryTimers) clearTimeout(timer)
    this.retryTimers.clear()
    this.pending = []
    this.abortController.abort(Object.assign(new Error('插件已卸载'), { code: 'disposed' }))
    // 先唤醒等待者再返回：卸载不应该让 waitFor 调用方挂到超时。
    this.wakeAllWaiters()
  }
}
