#!/usr/bin/env node
/**
 * 工坊批量流水线执行器测试（server/workshop-pipeline.js）。
 *
 * 用可注入的假 queue / submitOp / vectorizeOp 覆盖链式语义：
 * GPU→GPU 需要等上游产物路径、vectorize 必须是链尾、单图失败隔离、等待预算用尽时的收尾。
 *
 * 运行：node test/workshop-pipeline.mjs
 */

import assert from 'node:assert/strict'

import { WORKSHOP_PIPELINE } from '../shared/contract.js'
import { resolvePipelinePlan, runPipeline, validatePipelinePreset } from '../server/workshop-pipeline.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

const presetOf = (id) => WORKSHOP_PIPELINE.presets.find((item) => item.id === id)

/**
 * 假的本机算子 / 队列：记录每次提交的输入路径，并按 op 决定产物或失败。
 *
 * `failOps` 里的算子提交即失败；`pendingOps` 里的算子提交成功但永远等不到产物
 * （模拟「预算用尽、任务仍在后台跑」）。
 */
function makeFakes({ failOps = new Set(), pendingOps = new Set() } = {}) {
  const submitted = []
  const vectorized = []
  let sequence = 0
  return {
    submitted,
    vectorized,
    async submitOp(_ctx, body) {
      submitted.push({ op: body.op, path: body.path })
      if (failOps.has(body.op)) {
        return { ok: false, code: 'generation_failed', message: `${body.op} 失败` }
      }
      sequence += 1
      return { ok: true, jobId: `j_${body.op}_${sequence}` }
    },
    async vectorizeOp(_ctx, body) {
      vectorized.push({ path: body.path })
      return { ok: true, svg: '<svg/>', width: 64, height: 64, bytes: 12 }
    },
    queue: {
      async waitFor(jobId) {
        // jobId 形如 j_<op>_<n>；op 本身含连字符（remove-bg），按最后一个下划线切分。
        const op = jobId.slice(2, jobId.lastIndexOf('_'))
        if (pendingOps.has(op)) return null
        return { id: jobId, status: 'done', output: { images: [{ path: `outputs/derived-${op}/01.png` }] } }
      },
    },
  }
}

async function main() {
  await check('三条契约预设都通过形状校验', () => {
    for (const preset of WORKSHOP_PIPELINE.presets) {
      assert.deepEqual(validatePipelinePreset(preset), { ok: true }, `${preset.id} 应通过校验`)
    }
  })

  await check('非法预设被拒绝：空步骤 / 超长 / vectorize 不在末尾 / 未知算子', () => {
    assert.equal(validatePipelinePreset({ steps: [] }).ok, false)
    assert.equal(
      validatePipelinePreset({
        steps: Array.from({ length: WORKSHOP_PIPELINE.maxSteps + 1 }, () => ({ op: 'cutout' })),
      }).ok,
      false,
    )
    assert.equal(validatePipelinePreset({ steps: [{ op: 'vectorize' }, { op: 'cutout' }] }).ok, false)
    assert.equal(validatePipelinePreset({ steps: [{ op: 'nope' }] }).ok, false)
  })

  await check('单步矢量化：把源图交给 vectorize 并汇总 SVG 结果', async () => {
    const fakes = makeFakes()
    const result = await runPipeline(
      {},
      { preset: presetOf('icon-vector'), paths: ['outputs/a/01.png'], queue: fakes.queue, ...fakes },
    )
    assert.equal(result.ok, true)
    assert.deepEqual(fakes.vectorized, [{ path: 'outputs/a/01.png' }])
    assert.equal(result.data.results[0].ok, true)
    assert.match(result.text, /SVG（64×64，12 B）/)
  })

  await check('失败步骤的 stage 用工具 id（cutout），提交给队列的是 op 名（remove-bg）', async () => {
    const fakes = makeFakes({ failOps: new Set(['remove-bg']) })
    const result = await runPipeline(
      {},
      { preset: presetOf('sprite-ready'), paths: ['outputs/a/01.png'], waitSeconds: 30, queue: fakes.queue, ...fakes },
    )
    const record = result.data.results[0]
    assert.equal(record.ok, false)
    // 结果里的 stage 是给用户看的工具 id；提交给队列的必须是 op 名。
    assert.equal(record.stage, 'cutout')
    assert.deepEqual(fakes.submitted, [{ op: 'remove-bg', path: 'outputs/a/01.png' }])
  })

  await check('GPU→GPU 链（pixel-ready = cutout → pbr）：第二步拿到上一步产物路径', async () => {
    const fakes = makeFakes()
    const result = await runPipeline(
      {},
      { preset: presetOf('pixel-ready'), paths: ['outputs/source/01.png'], waitSeconds: 30, queue: fakes.queue, ...fakes },
    )
    assert.equal(result.ok, true)
    // 两次提交：第一步用原图，第二步用 cutout 的产物 —— 不是原图。
    // 提交给队列的 op 是 `remove-bg` / `pbr`，不是工具 id `cutout`。
    assert.deepEqual(
      fakes.submitted.map((item) => ({ op: item.op, path: item.path })),
      [
        { op: 'remove-bg', path: 'outputs/source/01.png' },
        { op: 'pbr', path: 'outputs/derived-remove-bg/01.png' },
      ],
    )
    assert.equal(result.data.results[0].ok, true)
    assert.equal(result.data.results[0].producedPath, 'outputs/derived-pbr/01.png')
  })

  await check('GPU→vectorize 链：矢量化的输入是 GPU 产物', async () => {
    const fakes = makeFakes()
    const result = await runPipeline(
      {},
      { preset: presetOf('sprite-ready'), paths: ['outputs/source/01.png'], waitSeconds: 30, queue: fakes.queue, ...fakes },
    )
    assert.equal(result.ok, true)
    assert.deepEqual(fakes.vectorized, [{ path: 'outputs/derived-remove-bg/01.png' }])
    assert.equal(result.data.results[0].ok, true)
  })

  await check('单图失败隔离：某步失败只淘汰该图，其余继续', async () => {
    const fakes = makeFakes({ failOps: new Set(['remove-bg']) })
    const result = await runPipeline(
      {},
      {
        preset: presetOf('sprite-ready'),
        paths: ['outputs/a/01.png', 'outputs/b/01.png'],
        waitSeconds: 30,
        queue: fakes.queue,
        ...fakes,
      },
    )
    assert.equal(result.ok, true)
    assert.equal(result.data.total, 2)
    // 两张图各自独立记录：都失败在 cutout，但互不影响（都走到了自己的提交）。
    assert.equal(result.data.results.length, 2)
    for (const record of result.data.results) {
      assert.equal(record.ok, false)
      assert.equal(record.stage, 'cutout')
      assert.match(record.message, /remove-bg 失败/)
    }
    assert.equal(fakes.submitted.length, 2, '两张图都应各自提交一次 cutout')
  })

  await check('提交成功但等不到产物时，不把不存在的路径交给下一步，且后续图片记为 skipped', async () => {
    const fakes = makeFakes({ pendingOps: new Set(['remove-bg']) })
    const result = await runPipeline(
      {},
      {
        preset: presetOf('sprite-ready'),
        paths: ['outputs/a/01.png', 'outputs/b/01.png'],
        waitSeconds: 1,
        queue: fakes.queue,
        ...fakes,
      },
    )
    assert.equal(result.ok, true)
    assert.equal(result.data.results.length, 2)
    const record = result.data.results[0]
    assert.equal(record.ok, false)
    assert.ok(record.jobId, '应保留 jobId 供调用方轮询')
    assert.equal(record.producedPath, undefined)
    // 关键：没有拿不存在的产物去矢量化。
    assert.deepEqual(fakes.vectorized, [])
    assert.equal(result.data.deadlineHit, true)
    assert.equal(result.data.results[1].ok, false)
    assert.equal(result.data.results[1].stage, 'skipped')
  })

  await check('未知预设 / 空 paths / 超量批次都被拒绝且带上可读原因', async () => {
    const fakes = makeFakes()
    const unknown = await runPipeline({}, { preset: { steps: [{ op: 'nope' }] }, paths: ['a'], queue: fakes.queue, ...fakes })
    assert.equal(unknown.ok, false)

    const empty = await runPipeline({}, { preset: presetOf('icon-vector'), paths: [], queue: fakes.queue, ...fakes })
    assert.equal(empty.ok, false)

    const tooMany = await runPipeline(
      {},
      {
        preset: presetOf('icon-vector'),
        paths: Array.from({ length: WORKSHOP_PIPELINE.maxImages + 1 }, (_, i) => `outputs/a/${i}.png`),
        queue: fakes.queue,
        ...fakes,
      },
    )
    assert.equal(tooMany.ok, false)
    assert.match(tooMany.text, /最多/)
  })

  await check('resolvePipelinePlan 支持自定义 steps（含 upscale）并拒绝与 presetId 混用', () => {
    const custom = resolvePipelinePlan({ steps: ['cutout', 'upscale', 'vectorize'] })
    assert.equal(custom.ok, true)
    assert.deepEqual(custom.preset.steps.map((s) => s.op), ['cutout', 'upscale', 'vectorize'])

    const both = resolvePipelinePlan({ presetId: 'sprite-ready', steps: ['cutout'] })
    assert.equal(both.ok, false)

    const neither = resolvePipelinePlan({})
    assert.equal(neither.ok, false)
  })

  await check('端到端 generate → cutout → upscale → vectorize + saveTo 交付', async () => {
    const fakes = makeFakes()
    const upscaled = []
    const delivered = []
    const result = await runPipeline(
      {},
      {
        preset: resolvePipelinePlan({ steps: ['cutout', 'upscale', 'vectorize'] }).preset,
        generate: { prompt: 'pixel potion icon', count: 2 },
        saveTo: 'docs/assets/potion',
        waitSeconds: 30,
        queue: {
          async waitFor(jobId) {
            if (jobId.startsWith('j_upscale_')) return { id: jobId, status: 'done', output: { images: [{ path: 'outputs/derived-upscale/01.png' }] } }
            return fakes.queue.waitFor(jobId)
          },
        },
        ...fakes,
        async upscaleOp(_ctx, body) {
          upscaled.push(body.path)
          return { ok: true, jobId: `j_upscale_${upscaled.length}` }
        },
        async generateSources() {
          return {
            ok: true,
            jobIds: ['j_gen_1'],
            paths: ['outputs/gen-1/01.png', 'outputs/gen-2/01.png'],
            failedRecords: [{ label: '#3', jobId: 'j_gen_3', message: '单条生成失败' }],
          }
        },
        async deliverToWorkspace(_ctx, input) {
          delivered.push(input)
          return { ok: true, relative: input.saveTo }
        },
      },
    )
    assert.equal(result.ok, true)
    assert.equal(result.data.total, 3)
    assert.equal(result.data.succeeded, 2)
    assert.equal(result.data.failed, 1)
    assert.deepEqual(upscaled, ['outputs/derived-remove-bg/01.png', 'outputs/derived-remove-bg/01.png'])
    assert.deepEqual(fakes.vectorized, [{ path: 'outputs/derived-upscale/01.png' }, { path: 'outputs/derived-upscale/01.png' }])
    assert.deepEqual(delivered.map((d) => d.saveTo), ['docs/assets/potion-01.svg', 'docs/assets/potion-02.svg'])
  })

  summary()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
