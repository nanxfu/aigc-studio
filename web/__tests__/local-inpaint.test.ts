import { describe, expect, it } from 'vitest'

import {
  alignBackgroundDepth,
  buildLdiOcclusionMask,
  runLocalInpaint,
} from '../logic/localInpaint.js'

describe('localInpaint LDI helpers', () => {
  it('buildLdiOcclusionMask 覆盖前景主体并向外膨胀指定像素', () => {
    const w = 32
    const h = 32
    const alpha = new Float32Array(w * h)
    const depth = new Float32Array(w * h).fill(0.85)
    for (let y = 12; y < 20; y += 1) {
      for (let x = 12; x < 20; x += 1) {
        alpha[y * w + x] = 1
        depth[y * w + x] = 0.2
      }
    }
    const mask = buildLdiOcclusionMask(alpha, depth, w, h, 3)
    expect(mask[15 * w + 15]).toBe(255)
    expect(mask[10 * w + 15]).toBe(255)
    expect(mask[0]).toBe(0)
  })

  it('alignBackgroundDepth 仿射对齐孔洞内深度且保持掩码外像素无漂移', () => {
    const w = 24
    const h = 24
    const fgDepth = new Float32Array(w * h)
    const rawBg = new Float32Array(w * h)
    const mask = new Uint8Array(w * h)
    for (let i = 0; i < w * h; i += 1) {
      fgDepth[i] = 0.2 + (i / (w * h)) * 0.6
      rawBg[i] = (fgDepth[i] - 0.1) * 0.5
    }
    for (let y = 8; y < 16; y += 1) {
      for (let x = 8; x < 16; x += 1) {
        mask[y * w + x] = 255
      }
    }
    const aligned = alignBackgroundDepth(fgDepth, rawBg, mask, w, h)
    expect(aligned[0]).toBeCloseTo(fgDepth[0], 5)
    expect(aligned[12 * w + 12]).toBeCloseTo(fgDepth[12 * w + 12], 3)
  })

  it('runLocalInpaint 双输入馈送 image + mask 并仅替换掩码内像素', async () => {
    const w = 8
    const h = 8
    const pixels = new Uint8ClampedArray(w * h * 4)
    for (let i = 0; i < w * h; i += 1) {
      pixels[i * 4] = 10
      pixels[i * 4 + 1] = 20
      pixels[i * 4 + 2] = 30
      pixels[i * 4 + 3] = 255
    }
    const mask = new Uint8Array(w * h)
    mask[3 * w + 3] = 255

    let capturedFeeds: Record<string, { dims: number[]; data: Float32Array }> = {}
    const runtimeLoader = async () => ({
      Tensor: class MockTensor {
        type: string
        data: Float32Array
        dims: number[]
        constructor(type: string, data: Float32Array, dims: number[]) {
          this.type = type
          this.data = data
          this.dims = dims
        }
        dispose() {}
      },
      InferenceSession: {
        create: async () => ({
          inputNames: ['image', 'mask'],
          outputNames: ['output'],
          run: async (feeds: Record<string, { dims: number[]; data: Float32Array }>) => {
            capturedFeeds = feeds
            const plane = 512 * 512
            const outData = new Float32Array(plane * 3).fill(200)
            return { output: { data: outData, dims: [1, 3, 512, 512], dispose() {} } }
          },
          release: async () => {},
        }),
      },
    })

    const res = await runLocalInpaint({ width: w, height: h, data: pixels }, mask, {
      runtimeLoader,
      modelLoader: async () => new Uint8Array([1, 2, 3]),
    })

    expect(Object.keys(capturedFeeds)).toEqual(['image', 'mask'])
    expect(capturedFeeds.image.dims).toEqual([1, 3, 512, 512])
    expect(capturedFeeds.mask.dims).toEqual([1, 1, 512, 512])
    // 掩码外保持原像素 (10,20,30)
    expect(res.data[0]).toBe(10)
    expect(res.data[1]).toBe(20)
    expect(res.data[2]).toBe(30)
    // 掩码内写回推理像素 200
    const hole = (3 * w + 3) * 4
    expect(res.data[hole]).toBe(200)
  })
})
