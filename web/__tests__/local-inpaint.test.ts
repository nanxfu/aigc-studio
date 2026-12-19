import { describe, expect, it } from 'vitest'

import {
  alignBackgroundDepth,
  buildLdiOcclusionMask,
  buildRoiSquareInput,
  computeInpaintRoi,
  featherMaskBox,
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

  it('computeInpaintRoi 与 buildRoiSquareInput 对 16:9 非正方形图保持等比缩放并对称反射 padding', () => {
    const w = 1344
    const h = 768
    const mask = new Uint8Array(w * h)
    // 1) 局部掩码应裁剪出近似正方形 ROI（不拉扁整图）
    for (let y = 200; y < 380; y += 1) {
      for (let x = 600; x < 700; x += 1) mask[y * w + x] = 255
    }
    const roi = computeInpaintRoi(mask, w, h)
    expect(roi).not.toBeNull()
    const ratio = (roi?.width || 1) / (roi?.height || 1)
    expect(ratio).toBeGreaterThan(0.9)
    expect(ratio).toBeLessThan(1.1)

    // 2) 全幅宽图掩码应等比缩放到 512×292 并对称上下 reflect pad（padding 区 mask=0）
    const fullMask = new Uint8Array(w * h)
    fullMask.fill(255)
    const rgba = new Uint8ClampedArray(w * h * 4).fill(128)
    const fullRoi = { x0: 0, y0: 0, width: w, height: h }
    const packed = buildRoiSquareInput(rgba, fullMask, w, h, fullRoi, 512, 512)
    expect(packed.contentBox.width).toBe(512)
    expect(packed.contentBox.height).toBeCloseTo(293, -1)
    expect(packed.contentBox.y0).toBeGreaterThan(100)
    // 顶部 padding 区 mask 必须为 0
    expect(packed.maskTensor[10]).toBe(0)
    // 中间内容区 mask 必须为 1
    expect(packed.maskTensor[256 * 512 + 256]).toBe(1)
  })

  it('featherMaskBox 在边界形成平滑过渡且内部保持 1、远端保持 0', () => {
    const w = 16
    const h = 16
    const mask = new Uint8Array(w * h)
    for (let y = 5; y <= 10; y += 1) {
      for (let x = 5; x <= 10; x += 1) mask[y * w + x] = 255
    }
    const soft = featherMaskBox(mask, w, h, 1)
    expect(soft[0]).toBe(0)
    expect(soft[7 * w + 7]).toBe(1)
    // 边界像素 (5,7) 和外侧 1px (4,7) 应介于 (0, 1) 之间
    expect(soft[5 * w + 7]).toBeGreaterThan(0.4)
    expect(soft[5 * w + 7]).toBeLessThan(1)
    expect(soft[4 * w + 7]).toBeGreaterThan(0)
    expect(soft[4 * w + 7]).toBeLessThan(0.6)
  })

  it('runLocalInpaint 双输入馈送 image + mask，内部替换为补全色、边界 1px 羽化、远端保持原色', async () => {
    const w = 24
    const h = 24
    const pixels = new Uint8ClampedArray(w * h * 4)
    for (let i = 0; i < w * h; i += 1) {
      pixels[i * 4] = 10
      pixels[i * 4 + 1] = 20
      pixels[i * 4 + 2] = 30
      pixels[i * 4 + 3] = 255
    }
    const mask = new Uint8Array(w * h)
    for (let y = 8; y <= 16; y += 1) {
      for (let x = 8; x <= 16; x += 1) mask[y * w + x] = 255
    }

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
      featherRadius: 1,
      runtimeLoader,
      modelLoader: async () => new Uint8Array([1, 2, 3]),
    })

    expect(Object.keys(capturedFeeds)).toEqual(['image', 'mask'])
    expect(capturedFeeds.image.dims).toEqual([1, 3, 512, 512])
    expect(capturedFeeds.mask.dims).toEqual([1, 1, 512, 512])
    // 掩码外远端保持原像素 (10,20,30)
    expect(res.data[0]).toBe(10)
    expect(res.data[1]).toBe(20)
    expect(res.data[2]).toBe(30)
    // 掩码核心内部完全写回推理像素 200
    const center = (12 * w + 12) * 4
    expect(res.data[center]).toBe(200)
    // 掩码边界 1px 处呈羽化混合，而非硬切
    const edge = (8 * w + 12) * 4
    expect(res.data[edge]).toBeGreaterThan(20)
    expect(res.data[edge]).toBeLessThan(190)
  })
})
