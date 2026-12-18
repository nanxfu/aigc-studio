import { beforeEach, describe, expect, it, vi } from 'vitest'

const probe = vi.fn()
const runCandidates = vi.fn()

vi.mock('../logic/localInference.js', () => ({
  probeLocalRuntime: (...args: unknown[]) => probe(...args),
  runLocalModelCandidates: (...args: unknown[]) => runCandidates(...args),
}))

import { runLocalCutoutAlpha } from '../logic/localInpaint.js'

function makeSource(w = 8, h = 8) {
  const data = new Uint8ClampedArray(w * h * 4).fill(128)
  return { width: w, height: h, data }
}

describe('runLocalCutoutAlpha WebGPU 自动探测', () => {
  beforeEach(() => {
    probe.mockReset()
    runCandidates.mockReset()
    runCandidates.mockImplementation(async (candidates: { modelId: string; ep: string }[]) => ({
      data: new Float32Array(1024 * 1024).fill(0.5),
      modelId: candidates[0].modelId,
      ep: candidates[0].ep,
      elapsedMs: 1,
    }))
  })

  it('缺省参数时探测到 WebGPU 后优先选择 rmbg-1.4-fp16 webgpu', async () => {
    probe.mockResolvedValue({ webGpu: true })
    await runLocalCutoutAlpha(makeSource())
    expect(probe).toHaveBeenCalledTimes(1)
    const candidates = runCandidates.mock.calls[0][0]
    expect(candidates[0]).toEqual({ modelId: 'rmbg-1.4-fp16', ep: 'webgpu' })
    expect(candidates[1]).toEqual({ modelId: 'rmbg-1.4-q8', ep: 'wasm' })
  })

  it('探测不支持 WebGPU 时回退 rmbg-1.4-q8 wasm', async () => {
    probe.mockResolvedValue({ webGpu: false })
    await runLocalCutoutAlpha(makeSource())
    const candidates = runCandidates.mock.calls[0][0]
    expect(candidates).toEqual([{ modelId: 'rmbg-1.4-q8', ep: 'wasm' }])
  })

  it('探测抛错时安全回退 WASM，不阻断 LDI 链路', async () => {
    probe.mockRejectedValue(new Error('probe failed'))
    await runLocalCutoutAlpha(makeSource())
    expect(runCandidates.mock.calls[0][0]).toEqual([{ modelId: 'rmbg-1.4-q8', ep: 'wasm' }])
  })

  it('显式传入 webGpuSupported 时不触发探测', async () => {
    await runLocalCutoutAlpha(makeSource(), { webGpuSupported: false })
    expect(probe).not.toHaveBeenCalled()
    expect(runCandidates.mock.calls[0][0]).toEqual([{ modelId: 'rmbg-1.4-q8', ep: 'wasm' }])
  })
})
