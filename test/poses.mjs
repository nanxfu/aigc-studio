/**
 * 姿势库服务（server/poses.js）与前端贴合度逻辑（web/logic/control.js）离线单元测试。
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPoseLibrary, groupPoses, isSfwPose, isValidPoseId } from '../server/poses.js'
import { controlBodyOf, controlStateOf, poseAdherenceParamsOf } from '../web/logic/control.js'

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
assert.deepEqual(Object.keys(wireBody).sort(), ['end', 'image', 'invert', 'mode', 'strength'])

console.log('✓ test/poses.mjs passed')
