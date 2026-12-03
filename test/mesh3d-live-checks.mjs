import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createCheckRunner } from './helpers/check.mjs'
import { cleanupSaladGroup, requirePbrGlb, requirePngArtifact, requireSwitchMemory, selectLiveSaladGpus } from './helpers/mesh3d-live-checks.mjs'
import { mesh3dFixture } from '../tools/preview/mesh3d-fixture.mjs'
import { createTestPng } from './helpers/image-fixture.mjs'

const { check, summary } = createCheckRunner()
const pbr = mesh3dFixture({ withPbrTextures: true })
const descriptor = (buffer) => ({ media_type: 'model/gltf-binary', bytes: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex') })
const pngDescriptor = (buffer) => ({ ...descriptor(buffer), media_type: 'image/png' })

await check('2D 产物必须解码出约定尺寸的完整 PNG 像素', () => {
  const png = createTestPng(64, 64)
  assert.deepEqual(requirePngArtifact(png, pngDescriptor(png), { width: 64, height: 64 }), { width: 64, height: 64, channels: 3 })
  assert.throws(() => requirePngArtifact(png, pngDescriptor(png)), /宽度/)
  const truncated = png.subarray(0, -12)
  assert.throws(() => requirePngArtifact(truncated, pngDescriptor(truncated)), /IEND/)
  const corrupt = Buffer.from(png)
  corrupt[41] ^= 0xff
  assert.throws(() => requirePngArtifact(corrupt, pngDescriptor(corrupt), { width: 64, height: 64 }), /损坏/)
})
await check('多 GPU 验收池排除超价、低显存与未编译架构并按最高单价估算', () => {
  const gpu = (name, price) => ({ id: name, name, prices: [{ priority: 'medium', price }] })
  const items = [gpu('RTX 3090 (24 GB)', 0.1), gpu('RTX 4090 (24 GB)', 0.2), gpu('RTX A6000 (48 GB)', 0.4), gpu('RTX 3060 (12 GB)', 0.05), gpu('RTX 5090 Laptop (24 GB)', 0.1)]
  const result = selectLiveSaladGpus(items, { multiGpu: true })
  assert.deepEqual(result.pool.map((item) => item.name), ['RTX 3090 (24 GB)', 'RTX 4090 (24 GB)'])
  assert.equal(result.hourlyPrice, 0.2)
  assert.throws(() => selectLiveSaladGpus(items, { override: 'RTX A6000' }), /价格上限/)
  assert.throws(() => selectLiveSaladGpus(items, { override: 'unknown-gpu' }), /不存在/)
  assert.throws(() => selectLiveSaladGpus(items, { maxPrice: 0.01 }), /没有满足/)
  assert.throws(() => selectLiveSaladGpus(items, { maxPrice: NaN }), /正数/)
})
const memory2d = { allocated_mb: 6200, reserved_mb: 6800, max_allocated_mb: 10000 }
const memoryPbr = { allocated_mb: 8, reserved_mb: 40, max_allocated_mb: 13696 }
await check('混合切换验收要求真实峰值且 PBR 释放模型及 CUDA 缓存', () => {
  assert.equal(requireSwitchMemory(memory2d, memoryPbr, memory2d, { vramMb: 24563 }).ok, true)
  assert.throws(() => requireSwitchMemory(null, memoryPbr, memory2d, { vramMb: 24563 }), /缺少 GPU/)
  assert.throws(() => requireSwitchMemory(memory2d, { ...memoryPbr, reserved_mb: 8000 }, memory2d, { vramMb: 24563 }), /缓存/)
  assert.throws(() => requireSwitchMemory(memory2d, { ...memoryPbr, allocated_mb: 2000 }, memory2d, { vramMb: 24563 }), /模型显存/)
  assert.throws(() => requireSwitchMemory(memory2d, { ...memoryPbr, max_allocated_mb: 0 }, memory2d, { vramMb: 24563 }), /峰值/)
})

await check('真实 GLB 容器从 stats 读取完整 PBR 通道', () => {
  const result = requirePbrGlb(pbr, descriptor(pbr))
  assert.ok(result.stats.pbrChannels.includes('metallicRoughness'))
})
await check('拒绝白模、截断与篡改的 PBR 产物', () => {
  const geometry = mesh3dFixture()
  assert.throws(() => requirePbrGlb(geometry, descriptor(geometry)), /贴图/)
  assert.throws(() => requirePbrGlb(pbr.subarray(0, -4), descriptor(pbr.subarray(0, -4))), /截断|声明/)
  assert.throws(() => requirePbrGlb(pbr, { ...descriptor(pbr), sha256: '0'.repeat(64) }), /SHA-256/)
  assert.throws(() => requirePbrGlb(pbr, { ...descriptor(pbr), bytes: 1 }), /字节数/)
})
await check('删除后的查询失败不能被记为清理完成', async () => {
  const api = { deleteContainer: async () => {}, getContainer: async () => { throw new Error('network failure') } }
  const result = await cleanupSaladGroup(api, {}, { delay: async () => {} })
  assert.equal(result.deleted, true)
  assert.equal(result.confirmedAbsent, false)
  assert.equal(result.ownLeftover, null)
})
await check('删除请求超时后仍通过 404 确认清理', async () => {
  const api = { deleteContainer: async () => { throw new Error('timeout') }, getContainer: async () => null }
  assert.equal((await cleanupSaladGroup(api, {})).confirmedAbsent, true)
})
await check('容器仍存在时重试删除并复查', async () => {
  let attempts = 0
  const api = { deleteContainer: async () => { attempts++ }, getContainer: async () => attempts < 2 ? { name: 'own-group' } : null }
  const result = await cleanupSaladGroup(api, {}, { delay: async () => {} })
  assert.equal(attempts, 2)
  assert.equal(result.confirmedAbsent, true)
})
summary()
