#!/usr/bin/env node
/**
 * 队列保留策略、依赖保护与自动会话释放测试（server/jobs/retention.js）。
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LIMITS } from '../shared/contract.js'
import { cleanupArtifacts, releaseAutoStartedSession, trim } from '../server/jobs/retention.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

function makeQueue({ jobs = [], runningIds = [], pending = [], session = null, disposed = false } = {}) {
  const runningRemote = new Set()
  const runningLocal = new Set()
  for (const job of jobs) {
    if (runningIds.includes(job.id)) {
      if (job.lane === 'local-gpu') runningLocal.add(job)
      else runningRemote.add(job)
    }
  }
  const infos = []
  const warns = []
  return {
    disposed,
    jobs,
    pending,
    session,
    ctx: {},
    log: {
      info: (m) => infos.push(m),
      warn: (m) => warns.push(m),
      debug: () => {},
    },
    infos,
    warns,
    runningByLane: new Map([
      ['remote-gpu', runningRemote],
      ['local-gpu', runningLocal],
    ]),
    artifactDirOf: (job) => job._artifactDir,
  }
}

async function main() {
  await check('trim() 在超出上限时保留运行中任务与被依赖的上游终态任务', () => {
    const maxKept = LIMITS.queue.maxKept
    const jobs = []
    // 最旧的 j_dep 已完成，但被尾部一个 failed 任务依赖，不能被裁掉
    jobs.push({ id: 'j_dep', status: 'done', lane: 'remote-gpu' })
    // 第二个 j_running 虽然是终态标记外的状态，且在 runningByLane 中，不能被裁掉
    jobs.push({ id: 'j_running', status: 'done', lane: 'remote-gpu' })
    // 其余填充超过 maxKept + 3 个可裁剪的普通终态任务
    for (let i = 0; i < maxKept + 2; i += 1) {
      jobs.push({ id: `j_old_${i}`, status: 'done', lane: 'remote-gpu' })
    }
    // 尾部失败任务依赖 j_dep（用于支持重试链）
    jobs.push({ id: 'j_fail_child', status: 'failed', lane: 'remote-gpu', dependsOn: ['j_dep'] })

    const queue = makeQueue({ jobs, runningIds: ['j_running'] })
    trim(queue)

    assert.equal(queue.jobs.length, maxKept)
    assert.ok(queue.jobs.some((j) => j.id === 'j_dep'), '被 failed 子任务依赖的终态任务必须保留')
    assert.ok(queue.jobs.some((j) => j.id === 'j_running'), '仍在 runningByLane 中的任务必须保留')
    assert.ok(!queue.jobs.some((j) => j.id === 'j_old_0'), '最旧的无依赖终态任务应优先被裁剪')
  })

  await check('releaseAutoStartedSession() 仅在无在途远端任务且由任务自动启动时释放会话', async () => {
    const abandoned = []
    const session = {
      startedByJob: true,
      snapshot: () => ({ state: 'provisioning' }),
      abandonActiveSession: async (reason) => {
        abandoned.push(reason)
      },
    }

    // 情况 1：仍有 pending remote-gpu 任务，不应释放
    const qBusy = makeQueue({
      pending: [{ id: 'j_p', provider: 'kaggle', tool: 'generate' }],
      session,
    })
    releaseAutoStartedSession(qBusy)
    assert.equal(abandoned.length, 0)

    // 情况 2：非任务自动启动的会话（startedByJob=false），不应释放
    const qManual = makeQueue({
      session: { ...session, startedByJob: false },
    })
    releaseAutoStartedSession(qManual)
    assert.equal(abandoned.length, 0)

    // 情况 3：最后一个远端任务取消，无 pending/running，且处于启动态 → 触发 abandon
    const qIdle = makeQueue({ session })
    releaseAutoStartedSession(qIdle)
    await qIdle.releasingAutoSession
    assert.deepEqual(abandoned, ['job_cancelled'])
    assert.equal(qIdle.releasingAutoSession, null)
  })

  await check('cleanupArtifacts() 删除本机产物目录', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aigc-ret-'))
    const artDir = join(dir, 'j_1')
    await mkdir(artDir, { recursive: true })
    await writeFile(join(artDir, '01.png'), 'stub')
    const queue = makeQueue()
    await cleanupArtifacts(queue, { id: 'j_1', _artifactDir: artDir })
    assert.equal(existsSync(artDir), false)
    await rm(dir, { recursive: true, force: true })
  })

  summary()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
