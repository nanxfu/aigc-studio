import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { inspectGlb } from '../../server/mesh3d.js'
import { __test as pngTools } from '../../server/local-gpu/mask.js'
import { pickSaladGpu } from '../../server/providers/salad.js'

function requireArtifact(buffer, artifact, mime) {
  assert.equal(artifact?.media_type, mime, 'Worker 产物 MIME 不符')
  assert.equal(artifact.bytes, buffer.length, 'Worker 声明字节数与下载结果不一致')
  assert.match(artifact.sha256 ?? '', /^[a-f0-9]{64}$/i, 'Worker 必须提供 SHA-256')
  assert.equal(createHash('sha256').update(buffer).digest('hex'), artifact.sha256.toLowerCase(), '产物 SHA-256 不一致')
}

/** Decode pixels as well as checking the descriptor; a PNG signature alone proves nothing. */
export function requirePngArtifact(buffer, artifact, { width = 1024, height = 1024 } = {}) {
  requireArtifact(buffer, artifact, 'image/png')
  assert.equal(buffer.subarray(-12).toString('hex'), '0000000049454e44ae426082', 'PNG 缺少完整 IEND')
  const decoded = pngTools.decodePng(buffer, '2D 产物')
  assert.equal(decoded.ok, true, decoded.message)
  assert.equal(decoded.width, width, '2D 产物宽度不符')
  assert.equal(decoded.height, height, '2D 产物高度不符')
  return { width: decoded.width, height: decoded.height, channels: decoded.channels }
}

/** Only include known CUDA 12.4 architectures and GPUs within the live run's price cap. */
export function selectLiveSaladGpus(items, { tier = 'medium', maxPrice = 0.25, override = '', multiGpu = false } = {}) {
  assert.ok(Number.isFinite(maxPrice) && maxPrice > 0, 'max-price 必须为正数')
  const eligible = (Array.isArray(items) ? items : []).filter((item) => {
    const price = Number(item.prices?.find((entry) => entry.priority === tier)?.price)
    return /^(?:RTX (?:3090|4090|A5000|A6000)) \((?:24|48) GB\)$/i.test(item.name)
      && Number.isFinite(price) && price > 0 && price <= maxPrice
  })
  if (override) {
    const requested = pickSaladGpu(items, { tier, requiredVramGb: 24, override })
    assert.ok(requested.name.toLowerCase().includes(override.trim().toLowerCase()), '指定 GPU 不存在')
    assert.ok(eligible.some((item) => item.id === requested.id), '指定 GPU 不满足 24GB / CUDA 架构 / 价格上限')
  }
  const picked = pickSaladGpu(eligible, { tier, requiredVramGb: 24, override })
  const pool = multiGpu ? eligible.map((item) => pickSaladGpu([item], { tier, requiredVramGb: 24 })) : [picked]
  return { picked, pool, hourlyPrice: Math.max(...pool.map((item) => item.prices[tier])) }
}

/** Require real telemetry and prove that PBR released its models before resuming 2D. */
export function requireSwitchMemory(before, pbr, after, { vramMb, maxPbrResidualMb = 128 } = {}) {
  assert.ok(Number.isFinite(vramMb) && vramMb > 0, '缺少真实 GPU 显存容量')
  for (const [label, memory] of Object.entries({ before, pbr, after })) {
    assert.ok(memory, `${label}: 缺少 GPU 显存快照`)
    for (const field of ['allocated_mb', 'reserved_mb', 'max_allocated_mb']) {
      assert.ok(Number.isFinite(memory[field]) && memory[field] >= 0, `${label}: 无效 ${field}`)
      assert.ok(memory[field] <= vramMb, `${label}: ${field} 超过实际显存容量`)
    }
    assert.ok(memory.max_allocated_mb > 0, `${label}: 未记录推理显存峰值`)
  }
  assert.ok(pbr.allocated_mb <= maxPbrResidualMb, 'PBR 结束后仍持有模型显存')
  assert.ok(pbr.reserved_mb <= maxPbrResidualMb, 'PBR 结束后未清理 CUDA 缓存')
  return { ok: true, vramMb, maxPbrResidualMb, before, pbr, after }
}

/** Validate the downloaded bytes against the Worker descriptor and the PBR contract. */
export function requirePbrGlb(buffer, artifact) {
  requireArtifact(buffer, artifact, 'model/gltf-binary')
  const inspection = inspectGlb(buffer)
  assert.equal(inspection.ok, true, inspection.message)
  assert.equal(inspection.stats.hasTexture, true, 'GLB 必须含贴图')
  for (const channel of ['albedo', 'metallicRoughness']) {
    assert.ok(inspection.stats.pbrChannels.includes(channel), `GLB 缺少 ${channel} 通道`)
  }
  return inspection
}

/** A failed read is unknown, never evidence that a billable container was removed. */
export async function cleanupSaladGroup(api, options, { attempts = 3, delay = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let deleted = false
  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await api.deleteContainer(options)
      deleted = true
    } catch (error) {
      lastError = String(error?.message ?? error)
    }
    try {
      const existing = await api.getContainer({ ...options, allow404: true })
      if (existing === null) return { deleted, confirmedAbsent: true, ownLeftover: false, error: null }
      lastError = existing ? '删除后容器组仍存在' : '容器查询未返回明确状态'
    } catch (error) {
      lastError = String(error?.message ?? error)
    }
    if (attempt + 1 < attempts) await delay(2000 * (attempt + 1))
  }
  return { deleted, confirmedAbsent: false, ownLeftover: null, error: lastError }
}
