import { describe, expect, it } from 'vitest'

import { applyDepthFx } from '../logic/depthFx.js'

function makePixels(width: number, height: number, fill: (x: number, y: number) => [number, number, number, number]) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = fill(x, y)
      const i = (y * width + x) * 4
      data[i] = r
      data[i + 1] = g
      data[i + 2] = b
      data[i + 3] = a
    }
  }
  return { width, height, data }
}

describe('depthFx CPU LDI parallax', () => {
  it('使用外部 bgInpaint + bgDepth 覆盖 JFA 涂抹并采样真实补全背景纹理', () => {
    const w = 48
    const h = 48
    // 源图：前景块（x in [18..29]）为纯红，周围背景为纯蓝
    const source = makePixels(w, h, (x, y) => (x >= 18 && x < 30 && y >= 18 && y < 30 ? [220, 20, 20, 255] : [20, 40, 220, 255]))
    const depth = {
      width: w,
      height: h,
      data: new Float32Array(w * h).map((_, idx) => {
        const x = idx % w
        const y = Math.floor(idx / w)
        return x >= 18 && x < 30 && y >= 18 && y < 30 ? 0.1 : 0.9
      }),
    }
    // 外部补全背景：前景正下方藏了一块绿色纹理（仅 AI 补全知道，JFA 永远涂不出来）
    const bgInpaint = makePixels(w, h, (x, y) => (x >= 16 && x < 32 && y >= 16 && y < 32 ? [20, 210, 40, 255] : [20, 40, 220, 255]))
    const bgDepth = { width: w, height: h, data: new Float32Array(w * h).fill(0.9) }

    const out = applyDepthFx(source, depth, {
      mode: 'parallax',
      amplitude: 16,
      shiftX: 1,
      shiftY: 0,
      bgInpaint,
      bgDepth,
    })

    // 存在至少一个暴露出的像素命中了真实绿底背景
    let foundGreen = false
    for (let i = 0; i < out.data.length; i += 4) {
      if (out.data[i + 1] > 150 && out.data[i] < 80) {
        foundGreen = true
        break
      }
    }
    expect(foundGreen).toBe(true)
  })

  it('存在 fgAlpha 时在前景半透明边缘平滑混合背景层与前景层', () => {
    const w = 32
    const h = 32
    const source = makePixels(w, h, () => [200, 0, 0, 255])
    const depth = { width: w, height: h, data: new Float32Array(w * h).fill(0.1) }
    const bgInpaint = makePixels(w, h, () => [0, 0, 200, 255])
    const bgDepth = { width: w, height: h, data: new Float32Array(w * h).fill(0.9) }
    const fgAlpha = { width: w, height: h, data: new Float32Array(w * h).fill(0.5) }

    const out = applyDepthFx(source, depth, {
      mode: 'parallax',
      amplitude: 12,
      shiftX: 0.5,
      shiftY: 0,
      bgInpaint,
      bgDepth,
      fgAlpha,
    })
    const mid = (16 * w + 16) * 4
    expect(out.data[mid]).toBeGreaterThan(70)
    expect(out.data[mid]).toBeLessThan(130)
    expect(out.data[mid + 2]).toBeGreaterThan(70)
    expect(out.data[mid + 2]).toBeLessThan(130)
  })
})
