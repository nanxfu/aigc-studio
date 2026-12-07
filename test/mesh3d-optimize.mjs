#!/usr/bin/env node
/**
 * Host 3D 网格纯 CPU 优化封装测试（server/mesh3d-optimize.js）。
 *
 * 运行：node test/mesh3d-optimize.mjs
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { optimizeMesh3dWork, resolveMeshPythonBin } from '../server/mesh3d-optimize.js'
import { createCheckRunner } from './helpers/check.mjs'

const execFileAsync = promisify(execFile)
const { check, summary } = createCheckRunner()

async function createSampleGlb(pythonBin, targetPath) {
  try {
    await execFileAsync(
      pythonBin,
      [
        '-c',
        'import sys, trimesh; m = trimesh.creation.icosphere(subdivisions=3, radius=2.0); m.apply_translation([3.0, 2.0, -1.0]); m.export(sys.argv[1])',
        targetPath,
      ],
      { timeout: 20_000, windowsHide: true },
    )
    return true
  } catch {
    return false
  }
}

async function main() {
  const workspace = await mkdtemp(join(tmpdir(), 'aigc-mesh3d-opt-'))
  try {
    const ctx = {
      get(key) {
        return key === 'workingDirectory' ? { defaultDirectory: workspace } : null
      },
    }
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

    await check('真实 .glb 端到端优化落盘与相对路径返回（缺 trimesh 自动跳过）', async () => {
      const pythonBin = resolveMeshPythonBin()
      const samplePath = join(workspace, 'outputs', 'demo', 'sphere.glb')
      const created = await createSampleGlb(pythonBin, samplePath)
      if (!created) return
      const res = await optimizeMesh3dWork(ctx, {
        path: 'outputs/demo/sphere.glb',
        preset: 'mobile',
        targetFaces: 600,
        normalizeScale: true,
      }, { pythonBin })
      assert.equal(res.ok, true, res.message)
      assert.equal(res.outputPath, 'outputs/demo/sphere-mobile-600.glb')
      assert.equal(existsSync(join(workspace, res.outputPath)), true)
      assert.ok(Math.abs(res.report.bounds_min[1]) < 1e-3, `底面应归零，实得 ${res.report.bounds_min[1]}`)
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
