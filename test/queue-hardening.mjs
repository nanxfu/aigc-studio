#!/usr/bin/env node
/**
 * 队列调度、持久化与多通道收口回归测试。
 *
 * 运行：node test/queue-hardening.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { JobQueue } from '../server/jobs/queue.js'
import { QueueStore } from '../server/jobs/store.js'
import { createCheckRunner } from './helpers/check.mjs'
import { createFakeContext } from './helpers/fake-context.mjs'

const { check, summary } = createCheckRunner()
const tempDirs = []

async function makeTempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

try {
  await check('QueueStore：保留 data URL 前缀、不破坏文件路径字符串、持久化 retryKept', async () => {
    const dir = await makeTempDir('aigc-store-hardening-')
    const store = new QueueStore(dir)
    const snapshot = {
      pending: ['j_a1b2c3'],
      paused: false,
      affinityBatching: true,
      jobs: [
        {
          id: 'j_a1b2c3',
          status: 'queued',
          stage: '排队中',
          tool: 'generate',
          presetId: 'sdxl-lightning',
          provider: 'local-gpu',
          retryKept: 2,
          control: {
            mode: 'depth',
            image: PNG_DATA_URL,
            source: 'outputs/source.png',
          },
          params: {
            prompt: 'knight',
            image: 'outputs/preview.png',
            count: 4,
          },
          requestSnapshot: {
            prompt: 'knight',
            control: { mode: 'depth', image: PNG_DATA_URL },
          },
        },
      ],
    }

    store.flush(snapshot)
    const restored = store.load()
    assert.ok(restored)
    const job = restored.jobs[0]
    assert.equal(job.retryKept, 2)
    assert.equal(job.control.image, PNG_DATA_URL)
    assert.equal(job.requestSnapshot.control.image, PNG_DATA_URL)
    assert.equal(job.params.image, 'outputs/preview.png')
  })

  await check('JobQueue.lastFinished：按 finishedAt 取最新完成任务而非提交顺序', async () => {
    const dir = await makeTempDir('aigc-last-finished-')
    const ctx = createFakeContext({ dir })
    const fakeSession = { snapshot: () => ({ state: 'ready', provider: 'kaggle' }) }
    const queue = new JobQueue({ ctx, session: fakeSession, defaultPreset: 'sdxl-lightning' })
    queue.jobs.push(
      {
        id: 'j_111111',
        status: 'done',
        finishedAt: '2026-12-08T05:01:00.000Z',
        params: { prompt: 'slow remote', count: 1 },
      },
      {
        id: 'j_222222',
        status: 'done',
        finishedAt: '2026-12-08T05:00:05.000Z',
        params: { prompt: 'fast cloud', count: 1 },
      },
    )
    assert.equal(queue.lastFinished?.id, 'j_111111')
    queue.dispose()
  })

  await check('QueueControls：groupAction retry-failed 去重且不闪烁 paused 状态', async () => {
    const dir = await makeTempDir('aigc-group-retry-')
    const ctx = createFakeContext({ dir })
    const fakeSession = { snapshot: () => ({ state: 'ready', provider: 'kaggle' }) }
    const queue = new JobQueue({ ctx, session: fakeSession, defaultPreset: 'sdxl-lightning' })
    queue.paused = true
    const first = queue.submit({ prompt: 'a', presetId: 'sdxl-lightning', groupId: 'g_1' })
    assert.equal(first.ok, true)
    const internal = queue.jobs.find((j) => j.id === first.job.id)
    internal.status = 'failed'
    queue.dropFromPending(internal)
    queue.paused = false

    const r1 = queue.groupAction({ groupId: 'g_1', action: 'retry-failed' })
    assert.equal(r1.ok, true)
    assert.equal(r1.jobs.length, 1)
    assert.equal(queue.paused, false)

    const r2 = queue.groupAction({ groupId: 'g_1', action: 'retry-failed' })
    assert.equal(r2.ok, true)
    assert.equal(r2.jobs.length, 0, '已重试过的失败任务不应被重复重试')
    queue.dispose()
  })

  await check('syncIdleAutoStop：cloud-api 活动不阻止 remote-gpu 空闲停机倒计时', async () => {
    const dir = await makeTempDir('aigc-idle-lane-')
    const ctx = createFakeContext({ dir })
    const fakeSession = { snapshot: () => ({ state: 'ready', provider: 'vast' }), stop: async () => {} }
    const queue = new JobQueue({
      ctx,
      session: fakeSession,
      defaultPreset: 'sdxl-lightning',
      options: { autoStopOnIdle: true, idleAutoStopMs: 60_000 },
    })
    queue.runningByLane.get('cloud-api').add({ id: 'j_cloud1', provider: 'cloud-api', tool: 'generate' })
    queue.syncIdleAutoStop()
    assert.equal(queue.queueStats().idleAutoStop.state, 'idle_countdown')

    queue.runningByLane.get('remote-gpu').add({ id: 'j_remote1', provider: 'vast', tool: 'generate' })
    queue.syncIdleAutoStop()
    assert.equal(queue.queueStats().idleAutoStop.state, 'busy')
    queue.dispose()
  })

  summary()
} finally {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})))
}
