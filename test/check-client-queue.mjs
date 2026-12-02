import assert from 'node:assert/strict'
import { createTestClient, nodesByClass, findNodes, collectText } from './helpers/render.mjs'
import { createCheckRunner } from './helpers/check.mjs'
import { pendingJobsOf } from '../web/logic/jobs.js'

const { check, summary } = createCheckRunner()
await check('queue controls, recovery and row retry dispatch backend actions without changing focus', async () => {
  const client = await createTestClient({ testBuild: true })
  const calls = []
  const job = { id: 'j_failed', status: 'failed', params: { count: 4, prompt: 'partial' }, output: { images: [{}, {}] }, error: { code: 'oom' } }
  const queued = { id: 'j_queued', status: 'queued', params: { prompt: 'next' }, lane: 'cloud-api' }
  const compute = { queue: { paused: true, recoverableCount: 2, affinityBatching: true },
    queueJobs: [job, queued], pendingJobs: [queued], jobs: [job, queued], focusedJob: queued,
    cancelJob() {},
    queueAction: async (kind, body) => { calls.push([kind, body]); return true } }
  try {
    let tree = await client.mountRaw(client.components.QueuePopover, { t: client.internals.i18n.fallbackTranslate('zh'), open: true, compute })
    const buttons = tree => findNodes(tree, node => node.type === 'button')
    const text = node => collectText(node).join('')
    const retry = nodesByClass(tree, 'ofs-queue-retry').find(node => node.props.title?.includes('剩余'))
    assert.ok(retry); assert.equal(retry.props.title, '补跑剩余 2 张')
    await retry.props.onClick(); await client.rerenderRaw()
    assert.deepEqual(calls.shift(), ['retry', { id: 'j_failed' }])
    await buttons(tree).find(node => text(node) === '置顶').props.onClick(); await client.rerenderRaw()
    assert.deepEqual(calls.shift(), ['reorder', { id: 'j_queued', action: 'top' }])
    await nodesByClass(tree, 'ofs-queue-recovery')[0].children.find(node => node.type === 'button').props.onClick(); await client.rerenderRaw()
    assert.deepEqual(calls.shift(), ['recovery', { action: 'resume' }])
    buttons(tree).find(node => node.props['aria-label'] === '更多队列操作').props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'ofs-queue-options').length, 1)
    await buttons(tree).find(node => text(node) === '重试全部失败').props.onClick(); await client.rerenderRaw()
    assert.deepEqual(calls.shift(), ['control', { action: 'retry-failed' }])
  } finally { client.unmount() }
})

await check('batch includes finished siblings, folds by default and exposes dependent children on expand', async () => {
  const client = await createTestClient({ testBuild: true })
  const done = { id: 'a', status: 'done', groupId: 'g_a', groupLabel: 'A batch', params: { prompt: 'A' } }
  const queued = { id: 'b', status: 'queued', groupId: 'g_a', groupLabel: 'A batch', params: { prompt: 'B' }, dependsOn: ['a'] }
  const waiting = { id: 'c', status: 'queued', params: { prompt: 'C' }, dependsOn: ['b'] }
  try {
    let tree = await client.mountRaw(client.components.QueuePopover, {
      t: client.internals.i18n.fallbackTranslate('en'), open: true,
      compute: { jobs: [done, queued, waiting], queueJobs: [queued, waiting], pendingJobs: [queued, waiting] },
    })
    assert.equal(nodesByClass(tree, 'ofs-queue-batch').length, 1)
    assert.equal(nodesByClass(tree, 'ofs-queue-item').length, 1)
    assert.ok(collectText(tree).join(' ').includes('Waiting for upstream task'))
    nodesByClass(tree, 'ofs-queue-batch-toggle')[0].props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'ofs-queue-item').length, 3)
    assert.equal(nodesByClass(tree, 'ofs-queue-batch-toggle')[0].props['aria-expanded'], true)
  } finally { client.unmount() }
})

await check('queued display follows explicit priority then backend order with multiple active lanes', () => {
  const jobs = [
    { id: 'queued-last', status: 'queued', priority: 0, queuePosition: 0 },
    { id: 'top', status: 'queued', priority: 2, queuePosition: 2 },
    { id: 'running-cloud', status: 'running' }, { id: 'running-local', status: 'running' },
    { id: 'moved', status: 'queued', priority: 2, queuePosition: 1 },
  ]
  const result = pendingJobsOf({ jobs })
  assert.ok(result.slice(0, 2).every(job => job.status === 'running'))
  assert.deepEqual(result.slice(2).map(job => job.id), ['moved', 'top', 'queued-last'])
})
summary()
