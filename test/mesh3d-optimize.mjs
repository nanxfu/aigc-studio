#!/usr/bin/env node
/**
 * Host 3D 网格纯 CPU 优化封装测试（server/mesh3d-optimize.js）。
 *
 * 运行：node test/mesh3d-optimize.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { optimizeMesh3dWork } from '../server/mesh3d-optimize.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

async function main() {
  const workspace = await mkdtemp(join(tmpdir(), 'aigc-mesh3d-opt-'))
  try {
    const ctx = { workspace }
    await mkdir(join(workspace, 'outputs', 'demo'), { recursive: true })
    await writeFile(join(workspace, 'outputs', 'demo', 'not-mesh.png'), Buffer.from([1, 2, 3]))

    await check('拒绝非法 preset / targetFaces / 路径穿越 / 非 3D 扩展名', async () => {
      const badPreset = await optimizeMesh3dWork(ctx, { path: 'outputs/demo/a.glb', preset: 'ultra' })
      assert.equal(badPreset.ok, false)
      assert.equal(badPreset.code, 'invalid_request')

      const badFaces = await optimizeMesh3dWork(ctx, { path: 'outputs/demo/a.glb', targetFaces: 10 })
      assert.equal(badFaces.ok, false)
      assert.equal(badFaces.code, 'invalid_request')

      const traversal = await optimizeMesh3dWork(ctx, { path: '../secret.glb' })
      assert.equal(traversal.ok, false)

      const badExt = await optimizeMesh3dWork(ctx, { path: 'outputs/demo/not-mesh.png' })
      assert.equal(badExt.ok, false)
      assert.match(badExt.message, /\.glb/)
    })

    await check('源文件不存在时返回结构化失败而非抛异常', async () => {
      const missing = await optimizeMesh3dWork(ctx, { path: 'outputs/demo/missing.glb', preset: 'mobile' })
      assert.equal(missing.ok, false)
    })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
  summary()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
