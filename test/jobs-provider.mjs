/** 入队来源不可随设置漂移；真实 runJob / waitSessionReady 与单会话保护回归。 */
import assert from 'node:assert/strict'
import { JobQueue } from '../server/jobs/queue.js'
import { SessionManager } from '../server/session.js'
import { createProvider } from '../server/providers/index.js'
import { createLocalGpuProvider } from '../server/providers/local-gpu.js'
import { sessionPolicyOf } from '../server/providers/provider.js'
import { PROVIDER_IDS, PROVIDERS } from '../shared/contract.js'
import { providerDisplayName } from '../shared/models-guide.js'
import { WORKSHOP_CLOUD_PROVIDER_IDS } from '../shared/workshop-compute.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
function deferred() { let resolve; const promise = new Promise(yes => { resolve = yes }); return { promise, resolve } }
const flush = () => new Promise(resolve => setImmediate(resolve))
function sessionFixture(initial = 'kaggle') {
  let snapshot = { state: 'ready', provider: initial, device: 'test-gpu' }
  const starts = []
  return {
    get isReady() { return snapshot.state === 'ready' }, stoppedByUser: false,
    starts, snapshot: () => snapshot,
    update(patch) { snapshot = { ...snapshot, ...patch } },
    connection: () => ({ endpoint: 'http://127.0.0.1:1234', token: 'test' }),
    async start(presetId, options) { starts.push({ presetId, ...options }); snapshot = { state: 'ready', provider: options.provider, device: 'test-gpu' }; return snapshot },
  }
}
function queueFixture(session, getProvider) {
  const queue = new JobQueue({ ctx: {}, session, defaultPreset: 'sdxl-lightning', options: { getProvider, sessionPollMs: 5, sessionWaitMs: 100 } })
  queue.cleanupArtifacts = async () => {}
  queue.persistResult = async job => { job.status = 'done'; job.finishedAt = new Date().toISOString() }
  queue.generate = async () => ({ results: [], modelId: 'test' })
  return queue
}

await check('入队固化 provider，ready 旧任务不跟随实时设置换源', async () => {
  let provider = 'kaggle'
  const session = sessionFixture()
  const queue = queueFixture(session, () => provider)
  const originalRunNext = queue.runNext
  queue.runNext = async () => {}
  const submitted = queue.submit({ prompt: 'a lake', presetId: 'sdxl-lightning' })
  assert.equal(submitted.job.provider, 'kaggle')
  provider = 'local-gpu'
  const job = queue.jobs[0]
  await queue.runJob(job)
  assert.equal(session.starts.length, 0)
  assert.equal(job.provider, 'kaggle')
  assert.equal(job.status, 'done')
  queue.runNext = originalRunNext
})

await check('等待中的 Kaggle 任务不受本机来源保存影响', async () => {
  let provider = 'kaggle'
  const session = sessionFixture(); session.update({ state: 'warming' })
  const queue = queueFixture(session, () => provider)
  const job = { provider: 'kaggle', autoStart: true, id: 'waiting', presetId: 'sdxl-lightning' }
  const waiting = queue.waitSessionReady(job)
  provider = 'local-gpu'
  session.update({ state: 'ready' })
  assert.equal((await waiting).provider, 'kaggle')
  assert.equal(session.starts.length, 0)
})

await check('新来源任务排在当前任务之后，当前收尾后才切源执行', async () => {
  let provider = 'kaggle'
  const session = sessionFixture()
  const queue = queueFixture(session, () => provider)
  const first = deferred()
  const events = []
  queue.generate = async job => { events.push(`run:${job.provider}`); if (job.provider === 'kaggle') await first.promise; return { results: [], modelId: 'test' } }
  queue.persistResult = async job => { events.push(`done:${job.provider}`); job.status = 'done' }
  const a = queue.submit({ prompt: 'first', presetId: 'sdxl-lightning' })
  await flush()
  provider = 'colab'
  const b = queue.submit({ prompt: 'second', presetId: 'sdxl-lightning', provider })
  assert.equal(a.job.provider, 'kaggle'); assert.equal(b.job.provider, 'colab')
  assert.equal(session.starts.length, 0)
  first.resolve()
  await flush(); await flush()
  assert.deepEqual(events, ['run:kaggle', 'done:kaggle', 'run:colab', 'done:colab'])
  assert.equal(session.starts.length, 1); assert.equal(session.starts[0].provider, 'colab')
})

await check('显式请求来源独立于随后修改的设置，非法来源不入队', async () => {
  const session = sessionFixture()
  const queue = queueFixture(session, () => 'kaggle')
  queue.runNext = async () => {}
  assert.equal(queue.submit({ prompt: 'new', provider: 'colab' }).job.provider, 'colab')
  assert.equal(queue.submit({ prompt: 'new', provider: 'unknown' }).ok, false)
  assert.equal(queue.jobs.length, 1)
})

for (const state of ['ready', 'warming']) {
  await check(`Salad ${state} 会话切大模型在提交前升级资源，当前任务只提交一次`, async () => {
    const session = sessionFixture('salad')
    session.update({ state })
    let resized = false
    session.needsReplacementFor = (presetId) => presetId === 'qwen-image-2.1' && !resized
    const originalStart = session.start
    session.start = async (presetId, options) => {
      if (options.replace) resized = true
      return originalStart(presetId, options)
    }
    const queue = queueFixture(session, () => 'salad')
    queue.runNext = async () => {}
    let generated = 0
    queue.generate = async () => { assert.equal(resized, true); generated += 1; return { results: [], modelId: 'qwen' } }
    const result = queue.submit({ prompt: 'a lake', presetId: 'qwen-image-2.1', provider: 'salad' })
    assert.equal(result.ok, true)
    await queue.runJob(queue.jobs[0])
    assert.equal(queue.jobs[0].status, 'done')
    assert.equal(session.starts.filter(item => item.replace === true).length, 1)
    assert.equal(generated, 1)
  })
}

await check('手动跨源启动返回 session_in_use，不拆会话、不推进代次', async () => {
  const manager = new SessionManager({ ctx: {}, defaultPreset: 'sdxl-lightning', options: { provider: 'kaggle' } })
  manager.session = { ...manager.session, state: 'ready', provider: 'kaggle' }
  const epoch = manager.epoch
  await assert.rejects(manager.start('sdxl-lightning', { provider: 'local-gpu' }), error => error.code === 'session_in_use')
  assert.equal(manager.epoch, epoch)
  assert.equal(manager.session.state, 'ready'); assert.equal(manager.session.provider, 'kaggle')
})

await check('任务运行中不能手动重排拆掉它正在使用的会话', async () => {
  const manager = new SessionManager({ ctx: {}, defaultPreset: 'sdxl-lightning', options: { provider: 'kaggle', getBusyJob: () => ({ status: 'running' }) } })
  manager.session = { ...manager.session, state: 'ready', provider: 'kaggle' }
  await assert.rejects(manager.start('sdxl-lightning', { replace: true, provider: 'kaggle' }), error => error.code === 'session_in_use')
  assert.equal(manager.session.state, 'ready')
})

await check('本机未下载模型使用独立 local_model_missing 错误码', async () => {
  const provider = createLocalGpuProvider({ options: { getLocalGpuConfig: () => ({ ok: true, config: { models: {} } }) } })
  await assert.rejects(provider.provision({ isCurrent: () => true }, { presetId: 'flux2-klein-4b', variantId: 'local-q8' }), error => error.code === 'local_model_missing')
})

await check('单源能力表驱动展示名、工坊云端集合与全量 Provider sessionPolicy', () => {
  for (const id of PROVIDER_IDS) {
    assert.equal(providerDisplayName(id), PROVIDERS[id].label)
    const provider = createProvider(id)
    const policy = sessionPolicyOf(provider)
    assert.equal(typeof policy.restorePolicy, 'string')
    assert.equal(typeof policy.recoveryMode, 'string')
  }
  assert.equal(WORKSHOP_CLOUD_PROVIDER_IDS.includes('vast'), true, '工坊云端列表由 PROVIDERS.workshopCloud 单源生成，包含 vast')
  assert.equal(sessionPolicyOf(createProvider('salad')).warmingLossRecoverable, true)
  assert.equal(sessionPolicyOf(createProvider('vast')).maxHealthMissesBeforeReconnect, 10)
  assert.equal(sessionPolicyOf(createProvider('colab')).startsBootImmediately, true)
  assert.equal(sessionPolicyOf(createProvider('kaggle')).ownsProvisionTimeout, true)
})

summary()
