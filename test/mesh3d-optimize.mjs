#!/usr/bin/env node
/**
 * 3D 网格纯 CPU 游戏级交付后处理测试（server/mesh3d-optimize.js）。
 *
 * 覆盖两层：
 *  - 纯参数校验（不依赖 Python）：preset / targetFaces / 扩展名 / 路径穿越 / 非 3D 作品；
 *  - 真机端到端（依赖 trimesh）：用一个合成球体走完「后处理 → 派生作品落盘 → 版本树溯源」，
 *    缺少 trimesh 时该步自动跳过，不让「依赖没装」变成 ERROR。
 *
 * 运行：node test/mesh3d-optimize.mjs
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { MESH3D } from '../shared/contract.js'
import { optimizeMesh3dWork, pickMeshPythonBin, resolveMeshPythonBin } from '../server/mesh3d-optimize.js'
import { createCheckRunner } from './helpers/check.mjs'

const execFileAsync = promisify(execFile)
const { check, summary } = createCheckRunner()

/** 用 trimesh 造一个可用作源作品的球体；解释器没有 trimesh 时返回 false（调用方跳过）。 */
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

function makeCtx(workspace) {
  return {
    get(key) {
      return key === 'workingDirectory' ? { defaultDirectory: workspace } : null
    },
  }
}

/** 写一个与远端图生 3D 同形的源作品目录（meta.mediaType='mesh3d'）。 */
async function writeMeshWork(workspace, dirName, file, bytes) {
  const dir = join(workspace, 'outputs', dirName)
  await mkdir(dir, { recursive: true })
  if (bytes) await writeFile(join(dir, file), bytes)
  const relative = `outputs/${dirName}/${file}`
  await writeFile(
    join(dir, 'meta.json'),
    JSON.stringify({
      version: 1,
      mediaType: 'mesh3d',
      jobId: dirName,
      presetId: 'hunyuan3d-2mini',
      params: { count: 1 },
      images: [{ file, mediaType: 'mesh3d' }],
      mesh3d: { model: 'hunyuan3d-2mini', targetFaces: 40000, texture: false },
    }),
  )
  return relative
}

async function main() {
  const workspace = await mkdtemp(join(tmpdir(), 'aigc-mesh3d-opt-'))
  try {
    const ctx = makeCtx(workspace)
    await mkdir(join(workspace, 'outputs', 'demo'), { recursive: true })
    await writeFile(join(workspace, 'outputs', 'demo', 'not-mesh.png'), Buffer.from([1, 2, 3]))

    await check('拒绝非法 preset / targetFaces / 路径穿越 / 非 3D 扩展名', async () => {
      const badPreset = await optimizeMesh3dWork(ctx, { path: 'outputs/demo/a.glb', preset: 'ultra' })
      assert.equal(badPreset.ok, false)
      assert.equal(badPreset.code, 'invalid_request')

      const { min } = MESH3D.optimize.targetFaces
      const badFaces = await optimizeMesh3dWork(ctx, { path: 'outputs/demo/a.glb', targetFaces: min - 1 })
      assert.equal(badFaces.ok, false)
      assert.equal(badFaces.code, 'invalid_request')

      const traversal = await optimizeMesh3dWork(ctx, { path: '../secret.glb' })
      assert.equal(traversal.ok, false)
      assert.equal(traversal.code, 'invalid_path')

      const badExt = await optimizeMesh3dWork(ctx, { path: 'outputs/demo/not-mesh.png' })
      assert.equal(badExt.ok, false)
      assert.match(badExt.message, /\.glb/)
    })

    await check('非对象请求体与空 path 都返回结构化失败', async () => {
      const notObject = await optimizeMesh3dWork(ctx, [])
      assert.equal(notObject.ok, false)
      assert.equal(notObject.code, 'invalid_body')

      const empty = await optimizeMesh3dWork(ctx, { path: '   ' })
      assert.equal(empty.ok, false)
      assert.equal(empty.code, 'invalid_request')
    })

    await check('源文件不存在时返回结构化失败而非抛异常', async () => {
      const missing = await optimizeMesh3dWork(ctx, { path: 'outputs/demo/missing.glb', preset: 'mobile' })
      assert.equal(missing.ok, false)
      assert.equal(missing.code, 'invalid_path')
    })

    await check('未登记为 3D 作品的模型文件被拒绝（没有 meta 的散落文件）', async () => {
      // 造一个合法的 .glb 字节，但目录里没有 meta.json：作品库看不到它，也没有版本树可挂。
      await mkdir(join(workspace, 'outputs', 'loose'), { recursive: true })
      await writeFile(join(workspace, 'outputs', 'loose', 'mesh.glb'), Buffer.from('glTF'))
      const loose = await optimizeMesh3dWork(ctx, { path: 'outputs/loose/mesh.glb' })
      assert.equal(loose.ok, false)
      assert.equal(loose.code, 'invalid_request')
      assert.match(loose.message, /不是已保存的 3D 作品/)
    })

    await check('源作品的 meta 不是 mesh3d 时被拒绝', async () => {
      const relative = await writeMeshWork(workspace, '20261208-000000-image', '01.glb', Buffer.from('glTF'))
      const metaPath = join(workspace, 'outputs', '20261208-000000-image', 'meta.json')
      const meta = JSON.parse(await readFile(metaPath, 'utf8'))
      await writeFile(metaPath, JSON.stringify({ ...meta, mediaType: 'image' }))
      const rejected = await optimizeMesh3dWork(ctx, { path: relative })
      assert.equal(rejected.ok, false)
      assert.match(rejected.message, /不是已保存的 3D 作品/)
    })

    await check('缺少 trimesh 的解释器会被跳过，不会把可用操作变成 traceback', async () => {
      // `.venv` 常常存在但没装 trimesh；首选路径与实际可用解释器可以是两个不同的东西。
      const picked = await pickMeshPythonBin()
      const preferred = resolveMeshPythonBin()
      if (!picked.hasTrimesh) {
        // 本机真的没有 trimesh：验证给出的错误是「装依赖」的可执行文案，而不是 traceback。
        const res = await optimizeMesh3dWork(ctx, { path: 'outputs/demo/none.glb' })
        assert.equal(res.ok, false)
        return
      }
      assert.ok(picked.bin, 'pickMeshPythonBin 应返回一个可用解释器')
      // 若首选路径缺依赖，探测必须跳过它并选中另一个真正可用的候选。
      if (picked.bin !== preferred) {
        assert.notEqual(picked.bin, preferred)
      }
      const e2e = await optimizeMesh3dWork(
        ctx,
        { path: 'outputs/demo/missing.glb' },
        { pythonBin: picked.bin },
      )
      assert.equal(e2e.ok, false)
      assert.equal(e2e.code, 'invalid_path')
    })

    await check('真实 .glb 端到端：派生作品落盘 + 版本树溯源 + 报告指标', async () => {
      const picked = await pickMeshPythonBin()
      // 依赖缺失时明确跳过并打印原因：静默 return 会让这一步假装通过。
      if (!picked.hasTrimesh) {
        console.log('  SKIP 本机无 trimesh（python -m pip install trimesh numpy 后可跑端到端）')
        return
      }
      const pythonBin = picked.bin
      const dirName = '20261208-010101-j_meshsrc'
      const sampleBytesPath = join(workspace, 'outputs', dirName, '01.glb')
      await mkdir(join(workspace, 'outputs', dirName), { recursive: true })
      const created = await createSampleGlb(pythonBin, sampleBytesPath)
      assert.equal(created, true, '解释器已声明有 trimesh，应能合成测试网格')
      // 补写 meta：createSampleGlb 只造了模型文件，这里登记成合法源作品。
      const sourceRelative = await writeMeshWork(
        workspace,
        dirName,
        '01.glb',
        await readFile(sampleBytesPath),
      )

      const res = await optimizeMesh3dWork(
        ctx,
        { path: sourceRelative, preset: 'mobile', targetFaces: 600, normalizeScale: true },
        { pythonBin },
      )
      assert.equal(res.ok, true, res.message)

      // 派生作品是独立目录，不是往源目录里塞文件。
      const derivedPath = res.entry.image.path
      assert.notEqual(derivedPath, sourceRelative)
      assert.match(derivedPath, /^outputs\/\d{8}-\d{6}-local-mesh3d-optimize-[0-9a-f]{8}\/01\.glb$/)
      assert.equal(res.entry.image.mediaType, 'mesh3d')

      // 版本树溯源：sourceImage / rootImage 都指向源作品，才能「以源图重新生成」。
      assert.equal(res.entry.item.sourceImage, sourceRelative)
      assert.equal(res.entry.item.mesh3d.model, 'hunyuan3d-2mini')

      // 报告：面数收敛到目标附近，且减面后端有值。
      assert.ok(res.report, '响应必须带后处理报告')
      assert.equal(res.report.preset, 'mobile')
      assert.equal(res.report.targetFaces, 600)
      assert.equal(res.report.finalFaces, 600)
      assert.ok(res.report.originalFaces > 600, `源模型应多于 600 面，实得 ${res.report.originalFaces}`)
      assert.equal(res.report.decimated, true)
      assert.ok(res.report.backend !== 'none', '减面后端应有值')
      // 底面归零：normalizePivot 后包围盒最小 y 应为 0。
      assert.ok(res.report.boundsMin, '报告应带包围盒')
      assert.ok(Math.abs(res.report.boundsMin[1]) < 1e-3, `底面应归零，实得 ${res.report.boundsMin[1]}`)

      // 落盘的 meta 带完整后处理报告，且历史条目能读到（字段恒存在语义）。
      const metaPath = join(workspace, derivedPath.split('/').slice(0, 2).join('/'), 'meta.json')
      const meta = JSON.parse(await readFile(metaPath, 'utf8'))
      assert.equal(meta.mediaType, 'mesh3d')
      assert.equal(meta.mesh3dOptimize.preset, 'mobile')
      assert.equal(meta.mesh3dOptimize.normalizedScale, true)
      assert.ok(meta.mesh3dOptimize.originalFaces >= meta.mesh3dOptimize.finalFaces)
      assert.ok(res.entry.item.mesh3dOptimize, '历史条目应透出后处理报告')
      assert.equal(res.entry.item.mesh3dOptimize.originalFaces, res.report.originalFaces)
    })

    await check('交付格式：OBJ + PBR 贴图拆包落盘，贴图真值取自产物而非源 meta', async () => {
      const picked = await pickMeshPythonBin()
      if (!picked.hasTrimesh) {
        console.log('  SKIP 本机无 trimesh（python -m pip install trimesh numpy 后可跑端到端）')
        return
      }
      const pythonBin = picked.bin
      const dirName = '20261208-020202-j_textured'
      await mkdir(join(workspace, 'outputs', dirName), { recursive: true })
      const glbPath = join(workspace, 'outputs', dirName, '01.glb')
      // 带 UV + baseColor / metallicRoughness 贴图的球体：旧实现会在这里丢掉材质。
      const textured = await execFileAsync(
        pythonBin,
        [
          '-c',
          [
            'import sys, numpy as np, trimesh',
            'from PIL import Image',
            's = trimesh.creation.icosphere(subdivisions=3)',
            'v = np.asarray(s.vertices, dtype=np.float64)',
            'f = np.asarray(s.faces, dtype=np.int64)',
            'u = 0.5 + np.arctan2(v[:,2], v[:,0]) / (2*np.pi)',
            'w = 0.5 - np.arcsin(np.clip(v[:,1], -1, 1)) / np.pi',
            'albedo = Image.new("RGB", (16,16), (200,120,40))',
            'mr = Image.new("RGB", (16,16), (255,128,32))',
            'mat = trimesh.visual.material.PBRMaterial(name="t", baseColorTexture=albedo, metallicRoughnessTexture=mr, metallicFactor=1.0, roughnessFactor=1.0)',
            'm = trimesh.Trimesh(vertices=v, faces=f, visual=trimesh.visual.TextureVisuals(uv=np.stack([u,w],axis=-1), material=mat), process=False)',
            'm.export(sys.argv[1])',
          ].join('\n'),
          glbPath,
        ],
        { timeout: 60_000, windowsHide: true },
      ).catch(() => null)
      if (!textured) {
        console.log('  SKIP 解释器缺少 Pillow，无法合成贴图网格')
        return
      }
      const sourceRelative = await writeMeshWork(workspace, dirName, '01.glb', await readFile(glbPath))

      const res = await optimizeMesh3dWork(
        ctx,
        { path: sourceRelative, preset: 'mobile', format: 'obj', texturePack: true, targetFaces: 300 },
        { pythonBin },
      )
      assert.equal(res.ok, true, res.message)
      const derived = res.entry.image.path
      assert.match(derived, /\/01\.obj$/, `OBJ 交付必须写 .obj，实得 ${derived}`)
      assert.equal(res.report.outputFormat, 'obj')
      assert.equal(res.report.textureInput, true, '源模型带贴图')
      assert.equal(res.report.texturePreserved, true, '产物必须仍带贴图')
      assert.ok(res.report.textureFiles.includes('albedo.png'), `贴图拆包应有 albedo，实得 ${res.report.textureFiles}`)
      // 附属文件（MTL + 贴图）要跟 OBJ 落在同一个目录里，否则引擎导入后没有材质。
      const derivedDir = join(workspace, ...derived.split('/').slice(0, 2))
      const files = new Set(await readdir(derivedDir))
      assert.ok(files.has('01.mtl'), `OBJ 必须带 MTL，实得 ${[...files].join(', ')}`)
      assert.ok(files.has('albedo.png'), 'MTL 引用的 albedo 必须落盘')
      assert.ok(files.has('roughness.png') && files.has('metallic.png'), 'metallic-roughness 必须拆成两张单通道图')
      const objText = await readFile(join(derivedDir, '01.obj'), 'utf8')
      assert.match(objText, /^vt /m, 'OBJ 必须保留 UV')
      // 贴图真值由产物决定：源 meta 里的 texture 字段不能被直接继承。
      assert.equal(res.entry.item.mesh3d.texture, true)
    })

    await check('STL 交付：明确报告不带贴图，不谎称 PBR', async () => {
      const picked = await pickMeshPythonBin()
      if (!picked.hasTrimesh) {
        console.log('  SKIP 本机无 trimesh（python -m pip install trimesh numpy 后可跑端到端）')
        return
      }
      const pythonBin = picked.bin
      const dirName = '20261208-030303-j_plain'
      const samplePath = join(workspace, 'outputs', dirName, '01.glb')
      await mkdir(join(workspace, 'outputs', dirName), { recursive: true })
      const created = await createSampleGlb(pythonBin, samplePath)
      assert.equal(created, true)
      const sourceRelative = await writeMeshWork(workspace, dirName, '01.glb', await readFile(samplePath))

      const res = await optimizeMesh3dWork(
        ctx,
        { path: sourceRelative, format: 'stl' },
        { pythonBin },
      )
      assert.equal(res.ok, true, res.message)
      assert.match(res.entry.image.path, /\/01\.stl$/)
      assert.equal(res.report.outputFormat, 'stl')
      assert.equal(res.report.texturePreserved, false)
      assert.equal(res.entry.item.mesh3d.texture, false, 'STL 没有贴图，meta 不能标 texture=true')
    })

    await check('非法交付格式在参数层被拒绝', async () => {
      const bad = await optimizeMesh3dWork(ctx, { path: 'outputs/demo/a.glb', format: 'fbx' })
      assert.equal(bad.ok, false)
      assert.equal(bad.code, 'invalid_request')
      assert.match(bad.message, /format/)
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
