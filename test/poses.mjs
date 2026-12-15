/**
 * 姿势库服务（server/poses.js）与前端贴合度逻辑（web/logic/control.js）离线单元测试。
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { workspaceContext } from './helpers/fake-context.mjs'
import { resolveControlPayload } from '../server/jobs/reference-loader.js'
import { normalizeControl } from '../server/jobs/validator.js'
import { readHistoryItem, saveJobOutput } from '../server/output.js'
import { createPoseLibrary, groupPoses, isSfwPose, isValidPoseId, normalizePoseDepthBase64 } from '../server/poses.js'
import {
  controlBodyOf,
  controlStateFromMeta,
  controlStateOf,
  poseAdherenceParamsOf,
} from '../web/logic/control.js'
import { iteratePatch, rerollOverrides } from '../web/logic/generate.js'

const SAMPLE_ITEMS = [
  {
    id: 'full_single_P001_side',
    体系: '全身单人・标准系',
    姿势编号: 'P001',
    分类: '站姿',
    姿势名称: '自然站立',
    角度: '侧面',
  },
  {
    id: 'full_single_P001_front',
    体系: '全身单人・标准系',
    姿势编号: 'P001',
    分类: '站姿',
    姿势名称: '自然站立',
    角度: '正面',
  },
  {
    id: 'upper_P010_front',
    体系: '上半身单人',
    姿势编号: 'P010',
    分类: '可爱系',
    姿势名称: '托腮微笑',
    角度: '正面',
  },
  {
    id: 'upper_P011_front',
    体系: '上半身单人',
    姿势编号: 'P011',
    分类: '性感・大胆系',
    姿势名称: '性感姿态',
    角度: '正面',
  },
  {
    id: 'full_sexy_P001_front',
    体系: '全身单人・性感系',
    姿势编号: 'P001',
    分类: '站姿',
    姿势名称: 'S形站姿',
    角度: '正面',
  },
  {
    id: 'couple_P001_front',
    体系: '双人缠绵',
    姿势编号: 'P001',
    分类: '贴脸系',
    姿势名称: '双人贴脸',
    角度: '正面',
  },
]

// 1. ID 白名单校验
assert.equal(isValidPoseId('full_single_P001_front'), true)
assert.equal(isValidPoseId('../etc/passwd'), false)
assert.equal(isValidPoseId('foo/bar'), false)
assert.equal(isValidPoseId('ab'), false)

// 2. SFW 分级口径
assert.equal(isSfwPose(SAMPLE_ITEMS[0]), true)
assert.equal(isSfwPose(SAMPLE_ITEMS[2]), true)
assert.equal(isSfwPose(SAMPLE_ITEMS[3]), false)
assert.equal(isSfwPose(SAMPLE_ITEMS[4]), false)
assert.equal(isSfwPose(SAMPLE_ITEMS[5]), false)

// 3. 分组聚合与视角排序
const sfwCatalog = groupPoses(SAMPLE_ITEMS, { sfw: true })
assert.equal(sfwCatalog.totalItems, 3)
assert.equal(sfwCatalog.totalGroups, 2)
assert.equal(sfwCatalog.groups[0].defaultId, 'full_single_P001_front')
assert.deepEqual(
  sfwCatalog.groups[0].angles.map((a) => a.angle),
  ['正面', '侧面'],
)

const fullCatalog = groupPoses(SAMPLE_ITEMS, { sfw: false })
assert.equal(fullCatalog.totalItems, 6)
assert.equal(fullCatalog.totalGroups, 5)

// 4. 缓存、双源回退与非法参数拒绝
const dir = await mkdtemp(join(tmpdir(), 'aigc-poses-test-'))
try {
  const seenUrls = []
  let failPrimary = true
  const mockFetch = async (url) => {
    seenUrls.push(url)
    if (failPrimary && url.startsWith('https://primary.test')) {
      return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    if (url.endsWith('data/pose-zh.json')) {
      const buf = Buffer.from(JSON.stringify(SAMPLE_ITEMS), 'utf8')
      return { ok: true, status: 200, arrayBuffer: async () => buf }
    }
    if (url.endsWith('img/depth/full_single_P001_front.webp')) {
      const buf = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x01, 0x02])
      return { ok: true, status: 200, arrayBuffer: async () => buf }
    }
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
  }

  const lib = createPoseLibrary({
    cacheDir: dir,
    bases: ['https://primary.test', 'https://fallback.test'],
    fetchImpl: mockFetch,
  })

  const cat1 = await lib.getCatalog({ sfw: true })
  assert.equal(cat1.cached, false)
  assert.equal(cat1.totalGroups, 2)
  assert.equal(seenUrls.length, 2) // primary 503 -> fallback 200

  // 第二次走内存/磁盘缓存，不再发网络请求
  const cat2 = await lib.getCatalog({ sfw: false })
  assert.equal(cat2.cached, true)
  assert.equal(cat2.totalGroups, 5)
  assert.equal(seenUrls.length, 2)

  // 素材首次拉取并落盘缓存
  failPrimary = false
  const asset1 = await lib.getAsset({ id: 'full_single_P001_front', kind: 'depth' })
  assert.equal(asset1.cached, false)
  assert.equal(asset1.contentType, 'image/webp')
  const asset2 = await lib.getAsset({ id: 'full_single_P001_front', kind: 'depth' })
  assert.equal(asset2.cached, true)
  assert.deepEqual(asset2.buffer, asset1.buffer)

  await assert.rejects(
    () => lib.getAsset({ id: '../evil', kind: 'depth' }),
    (err) => err?.status === 400 && err?.code === 'invalid_request',
  )
  await assert.rejects(
    () => lib.getAsset({ id: 'full_single_P001_front', kind: 'unknown' }),
    (err) => err?.status === 400 && err?.code === 'invalid_request',
  )
} finally {
  await rm(dir, { recursive: true, force: true })
}

// 5. 三档贴合度映射与控制槽元数据隔离
const stdBalanced = poseAdherenceParamsOf('balanced', null)
assert.deepEqual(stdBalanced, { adherence: 'balanced', strength: 0.75, end: 0.85 })
const distilledPreset = { controlDefaults: { strength: 0.55, end: 0.75 } }
const distBalanced = poseAdherenceParamsOf('balanced', distilledPreset)
assert.deepEqual(distBalanced, { adherence: 'balanced', strength: 0.55, end: 0.75 })
const distStrict = poseAdherenceParamsOf('strict', distilledPreset)
assert.ok(distStrict.strength > distBalanced.strength && distStrict.strength <= 0.75)

const normalized = controlStateOf({
  mode: 'depth',
  image: 'data:image/png;base64,AAAA',
  strength: 0.75,
  end: 0.85,
  poseId: 'full_single_P001_front',
  poseName: '自然站立',
  poseAngle: '正面',
  poseGroupKey: '全身单人・标准系::P001',
  preview: '/api/poses/asset?id=full_single_P001_front&kind=thumb',
  adherence: 'balanced',
})
assert.equal(normalized.poseId, 'full_single_P001_front')
assert.equal(normalized.adherence, 'balanced')
const wireBody = controlBodyOf(normalized)
assert.deepEqual(
  Object.keys(wireBody).sort(),
  ['adherence', 'end', 'image', 'invert', 'mode', 'poseAngle', 'poseGroupKey', 'poseId', 'poseName', 'strength'],
)
assert.equal('preview' in wireBody, false)

// 6. 姿势控制持久化（control.png + meta.control）、历史回填与 imagePath 再提交闭环
function makePngBase64(width = 128, height = 128) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(25)
  ihdr.writeUInt32BE(13, 0)
  ihdr.write('IHDR', 4)
  ihdr.writeUInt32BE(width, 8)
  ihdr.writeUInt32BE(height, 12)
  ihdr[16] = 8
  ihdr[17] = 2
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
  return Buffer.concat([sig, ihdr, iend]).toString('base64')
}

const samplePngB64 = makePngBase64(128, 128)
const validated = normalizeControl({
  mode: 'depth',
  image: `data:image/png;base64,${samplePngB64}`,
  strength: 0.95,
  end: 0.95,
  invert: false,
  poseId: 'full_single_P001_front',
  poseName: '自然站立',
  poseAngle: '正面',
  poseGroupKey: '全身单人・标准系::P001',
  adherence: 'strict',
})
assert.equal(validated.ok, true)
assert.equal(validated.value.poseId, 'full_single_P001_front')
assert.equal(validated.value.adherence, 'strict')

const outWorkspace = await mkdtemp(join(tmpdir(), 'aigc-pose-output-'))
try {
  const ctx = workspaceContext(outWorkspace)
  const job = {
    id: 'j_pose01',
    tool: 'generate',
    presetId: 'sdxl-big-lust',
    provider: 'local-gpu',
    createdAt: '2026-12-08T00:00:00.000Z',
    params: {
      prompt: 'portrait studio photo',
      negativePrompt: '',
      width: 1024,
      height: 1024,
      steps: 24,
      cfg: 5,
      seed: 42,
      count: 1,
      control: {
        mode: validated.value.mode,
        strength: validated.value.strength,
        end: validated.value.end,
        invert: validated.value.invert,
        poseId: validated.value.poseId,
        poseName: validated.value.poseName,
        poseAngle: validated.value.poseAngle,
        poseGroupKey: validated.value.poseGroupKey,
        adherence: validated.value.adherence,
      },
    },
    control: validated.value,
  }
  const written = await saveJobOutput(ctx, job, [
    { image_b64: samplePngB64, seed: 42, width: 1024, height: 1024, seconds: 2.1 },
  ])
  const historyItem = await readHistoryItem(ctx, join(outWorkspace, 'outputs'), basename(written.dir))
  assert.ok(historyItem?.control)
  assert.equal(historyItem.control.poseId, 'full_single_P001_front')
  assert.equal(historyItem.control.poseName, '自然站立')
  assert.equal(historyItem.control.poseAngle, '正面')
  assert.equal(historyItem.control.poseGroupKey, '全身单人・标准系::P001')
  assert.equal(historyItem.control.adherence, 'strict')
  assert.ok(historyItem.control.imagePath?.endsWith('/control.png'))
  assert.ok(historyItem.control.imageUrl?.startsWith('/api/file?path='))

  // 前端回填 + 重新生成保留姿势控制，纯文生图则清空
  const sdxlPreset = { id: 'sdxl-big-lust', supportsControlNet: true, size: 1024, steps: 24, cfg: 5 }
  const entry = { image: historyItem.images[0], item: historyItem }
  const patch = iteratePatch(entry, {}, [sdxlPreset], [historyItem])
  assert.equal(patch.control?.poseId, 'full_single_P001_front')
  assert.equal(patch.control?.adherence, 'strict')
  assert.equal(patch.control?.imagePath, historyItem.control.imagePath)

  const reroll = rerollOverrides(entry, [sdxlPreset], [historyItem], sdxlPreset)
  assert.equal(reroll?.control?.poseId, 'full_single_P001_front')
  assert.equal(reroll?.control?.imagePath, historyItem.control.imagePath)

  // 用回填的 control 再次组装请求体走 imagePath，并能被服务端校验与读盘还原 base64
  const reSubmitBody = controlBodyOf(patch.control)
  assert.equal(reSubmitBody.imagePath, historyItem.control.imagePath)
  assert.equal('image' in reSubmitBody, false)
  const reValidated = normalizeControl(reSubmitBody)
  assert.equal(reValidated.ok, true)
  assert.equal(reValidated.value.imagePath, historyItem.control.imagePath)
  const resolvedPayload = await resolveControlPayload(ctx, reValidated.value, { jobId: 'j_pose02' })
  assert.equal(resolvedPayload?.image_b64, samplePngB64)

  // 无姿势控制的普通作品回填与重新生成必须显式清空 control
  const plainEntry = {
    image: { path: 'outputs/plain/01.png', width: 1024, height: 1024, seed: 7 },
    item: { presetId: 'sdxl-big-lust', prompt: 'plain scene', params: { steps: 24, cfg: 5 }, control: null },
  }
  assert.equal(iteratePatch(plainEntry, { control: patch.control }, [sdxlPreset], []).control, null)
  assert.equal(rerollOverrides(plainEntry, [sdxlPreset], [], sdxlPreset)?.control, null)
  // 旧产物没有 imagePath / imageUrl 时不制造空壳控制槽
  assert.equal(controlStateFromMeta({ mode: 'depth', strength: 0.75, end: 0.85 }), null)
} finally {
  await rm(outWorkspace, { recursive: true, force: true })
}

// 6. WebP 深度图优先使用 nativeImage 转 PNG（打包无 Python 环境可用）
{
  const fakePng = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fakePng, 0)
  fakePng.writeUInt32BE(13, 8)
  fakePng.write('IHDR', 12, 'latin1')
  fakePng.writeUInt32BE(256, 16)
  fakePng.writeUInt32BE(256, 20)
  const fakeWebp = Buffer.concat([Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1'), Buffer.from([1, 2, 3, 4])])
  let nativeCalled = false
  const converted = await normalizePoseDepthBase64(fakeWebp, {
    nativeImage: {
      createFromBuffer(buf) {
        assert.deepEqual(buf, fakeWebp)
        nativeCalled = true
        return { isEmpty: () => false, toPNG: () => fakePng }
      },
    },
  })
  assert.equal(nativeCalled, true)
  assert.equal(converted.ok, true)
  assert.equal(converted.base64, fakePng.toString('base64'))
}

console.log('✓ test/poses.mjs passed')
