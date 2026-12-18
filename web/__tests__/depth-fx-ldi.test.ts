import { describe, expect, it } from 'vitest'

import {
  computeDisocclusionMask,
  assessParallaxQuality,
  computeForegroundInpaintMask,
  computeLayerCoverage,
  crispDepthEdgeAware,
  fuseForegroundMatte,
  refineDepthEdgeAware,
} from '../logic/depthLayers.js'
import { applyDepthFx, computeParallaxMotion } from '../logic/depthFx.js'
import { alignBackgroundDepth, buildLdiOcclusionMask } from '../logic/localInpaint.js'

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

describe('computeParallaxMotion & overscan safety', () => {
  it('按短边百分比计算安全位移与等比 overscanZoom，确保最大位移永不触碰 [0, 1] 边界', () => {
    const zero = computeParallaxMotion(1344, 768, { amplitude: 0, shiftX: 1, shiftY: 0 })
    expect(zero.ampPx).toBe(0)
    expect(zero.overscanZoom).toBe(1)

    const landscape = computeParallaxMotion(1344, 768, { amplitude: 1.8, shiftX: -1, shiftY: 0 })
    expect(landscape.ampPx).toBeCloseTo(768 * 0.018, 4)
    expect(landscape.ampPx).toBeLessThan(20)
    expect(landscape.overscanZoom).toBeGreaterThan(1.03)
    expect(landscape.overscanZoom).toBeLessThan(1.08)
    // 验证最上沿 y=0 与最左沿 x=0 在最大反向偏移下仍严格落在 [0, 1] 内部。
    const baseMinY = 0.5 + (0 - 0.5) / landscape.overscanZoom
    const baseMinX = 0.5 + (0 - 0.5) / landscape.overscanZoom
    expect(baseMinY - landscape.ampPx / 768).toBeGreaterThan(0)
    expect(baseMinX - landscape.ampPx / 1344).toBeGreaterThan(0)

    const portrait = computeParallaxMotion(768, 1344, { amplitude: 4.5, shiftX: 0, shiftY: 1 })
    expect(portrait.ampPx).toBeCloseTo(768 * 0.045, 4)
    expect(portrait.ampPx).toBeLessThanOrEqual(40)
    const pBaseMaxX = 0.5 + (1 - 0.5) / portrait.overscanZoom
    const pBaseMaxY = 0.5 + (1 - 0.5) / portrait.overscanZoom
    expect(pBaseMaxX + portrait.ampPx / 768).toBeLessThan(1)
    expect(pBaseMaxY + portrait.ampPx / 1344).toBeLessThan(1)
  })
})

describe('depthFx CPU LDI parallax', () => {
  it('使用外部 bgInpaint + bgDepth 覆盖几何涂抹并采样真实补全背景纹理', () => {
    const w = 96
    const h = 96
    // 源图：前景块（x in [36..59]）为纯红，周围背景为纯蓝
    const source = makePixels(w, h, (x, y) => (x >= 36 && x < 60 && y >= 36 && y < 60 ? [220, 20, 20, 255] : [20, 40, 220, 255]))
    const depth = {
      width: w,
      height: h,
      data: new Float32Array(w * h).map((_, idx) => {
        const x = idx % w
        const y = Math.floor(idx / w)
        return x >= 36 && x < 60 && y >= 36 && y < 60 ? 0.1 : 0.9
      }),
    }
    // 外部补全背景：前景正下方藏了一块绿色纹理
    const bgInpaint = makePixels(w, h, (x, y) => (x >= 32 && x < 64 && y >= 32 && y < 64 ? [20, 210, 40, 255] : [20, 40, 220, 255]))
    const bgDepth = { width: w, height: h, data: new Float32Array(w * h).fill(0.9) }

    const out = applyDepthFx(source, depth, {
      mode: 'parallax',
      amplitude: 4.5,
      shiftX: 1,
      shiftY: 0,
      bgInpaint,
      bgDepth,
    })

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
    const w = 64
    const h = 64
    // 模拟真实半透明前景混色：0.5 * red + 0.5 * blue（线性空间预乘后近似混合）
    const source = makePixels(w, h, () => [145, 0, 145, 255])
    const depth = { width: w, height: h, data: new Float32Array(w * h).fill(0.1) }
    const bgInpaint = makePixels(w, h, () => [0, 0, 200, 255])
    const bgDepth = { width: w, height: h, data: new Float32Array(w * h).fill(0.9) }
    const fgAlpha = { width: w, height: h, data: new Float32Array(w * h).fill(0.5) }

    const out = applyDepthFx(source, depth, {
      mode: 'parallax',
      amplitude: 3.0,
      shiftX: 0.5,
      shiftY: 0,
      bgInpaint,
      bgDepth,
      fgAlpha,
    })
    const mid = (32 * w + 32) * 4
    // 反溢色后应比原始混色更纯净地保留前景红色，同时蓝通道混合了背景层
    expect(out.data[mid]).toBeGreaterThan(130)
    expect(out.data[mid + 2]).toBeGreaterThan(110)
    expect(out.data[mid + 2]).toBeLessThan(180)
  })

  it('fgAlpha 与 depth 一致性保护：阻止近景主体内部因抠图漏检被挖空，但不误锁中景光环和墙体', () => {
    const w = 64
    const h = 64
    const source = makePixels(w, h, () => [220, 40, 40, 255])
    const bgInpaint = makePixels(w, h, () => [20, 220, 40, 255])

    // 1) 近景主体内部（depth=0.1, bgDepth=0.9, fgAlpha=0.0）→ 必须保护为前景红色
    const nearHoleOut = applyDepthFx(
      source,
      { width: w, height: h, data: new Float32Array(w * h).fill(0.1) },
      {
        mode: 'parallax',
        amplitude: 2.0,
        shiftX: 0.5,
        shiftY: 0,
        bgInpaint,
        bgDepth: { width: w, height: h, data: new Float32Array(w * h).fill(0.9) },
        fgAlpha: { width: w, height: h, data: new Float32Array(w * h).fill(0) },
      },
    )
    const center = (32 * w + 32) * 4
    expect(nearHoleOut.data[center]).toBeGreaterThan(190)
    expect(nearHoleOut.data[center + 1]).toBeLessThan(70)

    // 2) 中景膨胀光环（depth=0.69, bgDepth=0.9, fgAlpha=0.03）→ 不可误锁，应露出绿色背景
    const haloOut = applyDepthFx(
      source,
      { width: w, height: h, data: new Float32Array(w * h).fill(0.69) },
      {
        mode: 'parallax',
        amplitude: 2.0,
        shiftX: 0.5,
        shiftY: 0,
        bgInpaint,
        bgDepth: { width: w, height: h, data: new Float32Array(w * h).fill(0.9) },
        fgAlpha: { width: w, height: h, data: new Float32Array(w * h).fill(0.03) },
      },
    )
    expect(haloOut.data[center + 1]).toBeGreaterThan(180)

    // 3) 近处同深度墙体（depth=0.32, bgDepth=0.32, fgAlpha=0.05）→ sep=0，不可误锁
    const wallOut = applyDepthFx(
      source,
      { width: w, height: h, data: new Float32Array(w * h).fill(0.32) },
      {
        mode: 'parallax',
        amplitude: 2.0,
        shiftX: 0.5,
        shiftY: 0,
        bgInpaint,
        bgDepth: { width: w, height: h, data: new Float32Array(w * h).fill(0.32) },
        fgAlpha: { width: w, height: h, data: new Float32Array(w * h).fill(0.05) },
      },
    )
    expect(wallOut.data[center + 1]).toBeGreaterThan(180)
  })

  it('顶部贴边主体在最大纵向视差下借助 overscan 避免首行像素竖条拉伸', () => {
    const w = 80
    const h = 80
    // 构造顶部每行有明显纵向色彩梯度的背景（避免首行复制难以察觉）
    const source = makePixels(w, h, (_x, y) => [Math.min(255, y * 4), 100, 200, 255])
    const depth = { width: w, height: h, data: new Float32Array(w * h).fill(0.9) }

    const out = applyDepthFx(source, depth, {
      mode: 'parallax',
      amplitude: 4.5,
      shiftX: 0,
      shiftY: -1,
    })

    // 顶部第 0 行与第 2 行亮度必须不同（若是 clamp 首行拖条，则多行完全相等）
    const r0 = out.data[40 * 4]
    const r3 = out.data[(3 * w + 40) * 4]
    expect(r3).toBeGreaterThan(r0 + 4)
  })

  it('反溢色采样 hitUv 原位旧背景而非位移后的新背景，避免高对比纹理边出现亮/彩描边', () => {
    const w = 96
    const h = 96
    // 原背景左侧为明黄（x < 48），右侧为深蓝（x >= 48）。
    const bgInpaint = makePixels(w, h, (x) => (x < 48 ? [240, 220, 0, 255] : [0, 0, 180, 255]))
    const bgDepth = { width: w, height: h, data: new Float32Array(w * h).fill(0.9) }
    // 前景为纯红与原位置明黄背景的线性 0.5 混色（仅在 x=44..47 的半透明发丝带测试）。
    const linMix = (fg: number, bg: number, a: number) =>
      Math.round(Math.pow(Math.pow(fg / 255, 2.2) * a + Math.pow(bg / 255, 2.2) * (1 - a), 1 / 2.2) * 255)
    const source = makePixels(w, h, (x) => {
      if (x >= 40 && x < 48) {
        return [linMix(220, 240, 0.5), linMix(0, 220, 0.5), linMix(0, 0, 0.5), 255]
      }
      return x < 48 ? [240, 220, 0, 255] : [0, 0, 180, 255]
    })
    const depth = { width: w, height: h, data: new Float32Array(w * h).fill(0.1) }
    const fgAlpha = {
      width: w,
      height: h,
      data: new Float32Array(w * h).map((_, i) => {
        const x = i % w
        return x >= 40 && x < 48 ? 0.5 : 0
      }),
    }

    // shiftX=+1 让半透明带右移、背后深蓝背景左移，使同一输出像素上前景原位旧背景为明黄、位移后新背景为深蓝；
    // 旧 BUG 会误减深蓝背景导致绿通道爆亮成黄绿色（>140）。
    const out = applyDepthFx(source, depth, {
      mode: 'parallax',
      amplitude: 4.5,
      shiftX: 1,
      shiftY: 0,
      bgInpaint,
      bgDepth,
      fgAlpha,
    })

    // 在 x=44..52 寻找叠在深蓝新背景上的红色半透明发丝带像素
    let maxGreenInBand = -1
    let checked = 0
    for (let x = 40; x < 54; x += 1) {
      const i = (48 * w + x) * 4
      // 命中了叠在深蓝背景上的红色发丝带（红、蓝均较高）
      if (out.data[i] > 100 && out.data[i + 2] > 80) {
        maxGreenInBand = Math.max(maxGreenInBand, out.data[i + 1])
        checked += 1
      }
    }
    expect(checked).toBeGreaterThan(0)
    // 若正确减去原位明黄背景，绿通道应接近 0（最多因 deconW=0.82 留少量 <90），绝不会爆到 >140。
    expect(maxGreenInBand).toBeLessThan(95)
  })

  it('深度在人体轮廓外发胖 6px 时，不把外圈背景误焊成前景塑料壳/拉丝', () => {
    const w = 96
    const h = 96
    // 主体 x in [36..60) 为纯红（fgAlpha=1），外圈 6px（x in [30..36)）是洋红背景但深度仍误判为 0.15。
    const source = makePixels(w, h, (x, y) => {
      if (x >= 36 && x < 60 && y >= 24 && y < 72) return [220, 20, 20, 255]
      if (x >= 30 && x < 66 && y >= 18 && y < 78) return [230, 0, 230, 255]
      return [20, 40, 200, 255]
    })
    const depth = {
      width: w,
      height: h,
      data: new Float32Array(w * h).map((_, idx) => {
        const x = idx % w
        const y = Math.floor(idx / w)
        return x >= 30 && x < 66 && y >= 18 && y < 78 ? 0.15 : 0.9
      }),
    }
    const fgAlpha = {
      width: w,
      height: h,
      data: new Float32Array(w * h).map((_, idx) => {
        const x = idx % w
        const y = Math.floor(idx / w)
        return x >= 36 && x < 60 && y >= 24 && y < 72 ? 1 : 0
      }),
    }
    const bgInpaint = makePixels(w, h, () => [20, 200, 60, 255])
    const bgDepth = { width: w, height: h, data: new Float32Array(w * h).fill(0.9) }

    const out = applyDepthFx(source, depth, {
      mode: 'parallax',
      amplitude: 3.5,
      shiftX: 0.6,
      shiftY: 0,
      bgInpaint,
      bgDepth,
      fgAlpha,
    })

    // 检查中线 y=48：绝不应该出现被误锁的洋红背景壳（R>150 && B>150 && G<80）
    let magentaHaloPixels = 0
    for (let x = 0; x < w; x += 1) {
      const i = (48 * w + x) * 4
      if (out.data[i] > 150 && out.data[i + 2] > 150 && out.data[i + 1] < 80) {
        magentaHaloPixels += 1
      }
    }
    expect(magentaHaloPixels).toBe(0)
  })

  it('LDI 模式下将主体内部深度外推至半透明轮廓带，消除发丝滞后拉丝', () => {
    const w = 96
    const h = 96
    // 主体 x in [32..52) alpha=1, depth=0.15（纯红）；紧邻 3px x in [52..55) alpha=0.55，深度被背景污染成 0.60。
    const source = makePixels(w, h, (x, y) => {
      if (x >= 32 && x < 55 && y >= 20 && y < 76) return [220, 30, 30, 255]
      return [20, 40, 200, 255]
    })
    const depth = {
      width: w,
      height: h,
      data: new Float32Array(w * h).map((_, idx) => {
        const x = idx % w
        const y = Math.floor(idx / w)
        if (x >= 32 && x < 52 && y >= 20 && y < 76) return 0.15
        if (x >= 52 && x < 55 && y >= 20 && y < 76) return 0.6
        return 0.9
      }),
    }
    const fgAlpha = {
      width: w,
      height: h,
      data: new Float32Array(w * h).map((_, idx) => {
        const x = idx % w
        const y = Math.floor(idx / w)
        if (x >= 32 && x < 52 && y >= 20 && y < 76) return 1
        if (x >= 52 && x < 55 && y >= 20 && y < 76) return 0.55
        return 0
      }),
    }
    const bgInpaint = makePixels(w, h, () => [20, 40, 200, 255])
    const bgDepth = { width: w, height: h, data: new Float32Array(w * h).fill(0.9) }

    const out = applyDepthFx(source, depth, {
      mode: 'parallax',
      amplitude: 4.5,
      shiftX: 1,
      shiftY: 0,
      bgInpaint,
      bgDepth,
      fgAlpha,
    })

    // 若边缘深度被外推到 0.15，则主体右缘和半透明带紧贴一起移动，中间不会裂开成蓝色背景缝。
    let lastRedX = -1
    let sawGapAfterRed = false
    let sawRedAfterGap = false
    for (let x = 25; x < 70; x += 1) {
      const i = (48 * w + x) * 4
      const isReddish = out.data[i] > 100
      if (isReddish) {
        if (sawGapAfterRed) sawRedAfterGap = true
        lastRedX = x
      } else if (lastRedX >= 0) {
        sawGapAfterRed = true
      }
    }
    expect(lastRedX).toBeGreaterThan(30)
    expect(sawRedAfterGap).toBe(false)
  })

  it('宽深度斜坡（16px）经引导精修后收敛为清晰边缘，视差无拉伸重影', () => {
    const w = 96
    const h = 96
    const data = new Uint8ClampedArray(w * h * 4)
    const depth = new Float32Array(w * h)
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x
        const t = x < 32 ? 0 : x >= 48 ? 1 : (x - 32) / 16
        data[i * 4] = Math.round(220 * (1 - t) + 20 * t)
        data[i * 4 + 1] = Math.round(30 * (1 - t) + 40 * t)
        data[i * 4 + 2] = Math.round(30 * (1 - t) + 210 * t)
        data[i * 4 + 3] = 255
        depth[i] = 0.15 + 0.75 * t
      }
    }
    const image = { width: w, height: h, data }
    const refined = refineDepthEdgeAware({ width: w, height: h, data: depth }, image, w, h)
    const crisp = crispDepthEdgeAware(refined, image, w, h)
    let intermediateDepth = 0
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const d = crisp.data[y * w + x]
        if (d > 0.25 && d < 0.8) intermediateDepth += 1
      }
    }
    // 16px 宽的深度斜坡应被保边冲击滤波吸附到近/远高原，不再残留中间深度
    expect(intermediateDepth).toBe(0)

    const out = applyDepthFx(image, { width: w, height: h, data: depth }, {
      mode: 'parallax',
      amplitude: 4.5,
      shiftX: -1,
      shiftY: 0,
    })
    // 位移后不得出现跨越蓝区的红色重影/拉丝
    let redInBlueZone = 0
    for (let x = 48; x < w; x += 1) {
      const i = (48 * w + x) * 4
      if (out.data[i] > 150 && out.data[i + 2] < 100) redInBlueZone += 1
    }
    expect(redInBlueZone).toBe(0)
  })

  it('非主体深度断崖物体（fgAlpha=0）在视差下不出现边缘拉丝', () => {
    const w = 96
    const h = 96
    const source = makePixels(w, h, (x, y) => {
      const pillar = x >= 44 && x < 52 && y >= 40 && y < 56
      return pillar ? [20, 200, 60, 255] : [20, 40, 210, 255]
    })
    const depth = {
      width: w,
      height: h,
      data: new Float32Array(w * h).map((_, idx) => {
        const x = idx % w
        const y = Math.floor(idx / w)
        return x >= 44 && x < 52 && y >= 40 && y < 56 ? 0.2 : 0.9
      }),
    }
    const bgInpaint = makePixels(w, h, () => [20, 40, 210, 255])
    const bgDepth = { width: w, height: h, data: new Float32Array(w * h).fill(0.9) }
    // 不提供 fgAlpha：非主体柱子完全依赖深度断崖与几何去遮挡
    const out = applyDepthFx(source, depth, {
      mode: 'parallax',
      amplitude: 4.5,
      shiftX: 1,
      shiftY: 0,
      bgInpaint,
      bgDepth,
    })
    const greenXs: number[] = []
    for (let x = 0; x < w; x += 1) {
      const i = (48 * w + x) * 4
      if (out.data[i + 1] > 150 && out.data[i + 2] < 120) greenXs.push(x)
    }
    expect(greenXs.length).toBeGreaterThan(0)
    // 柱子宽度保持 ~8px（无横向拉伸）
    expect(greenXs.length).toBeLessThanOrEqual(10)
    // 柱子移开后露出的左侧区域必须是背景色，不得有绿色条纹
    let greenInGap = 0
    for (let x = 30; x < 44; x += 1) {
      const i = (48 * w + x) * 4
      if (out.data[i + 1] > 150 && out.data[i + 2] < 120) greenInGap += 1
    }
    expect(greenInGap).toBe(0)
  })
})

describe('depthLayers 场景无关几何算法', () => {
  it('computeDisocclusionMask 不依赖 fgAlpha，按圆形半径覆盖所有深度断崖', () => {
    const w = 96
    const h = 96
    const depth = new Float32Array(w * h).fill(0.9)
    for (let y = 40; y < 56; y += 1) {
      for (let x = 44; x < 52; x += 1) depth[y * w + x] = 0.2
    }
    const mask = computeDisocclusionMask(depth, w, h, 7)
    // 非主体柱子中心与断崖带被覆盖
    expect(mask[48 * w + 48]).toBe(255)
    expect(mask[48 * w + 40]).toBe(255)
    // 距柱体 > 7px 的纯背景不受影响
    expect(mask[48 * w + 20]).toBe(0)
    expect(mask[10 * w + 10]).toBe(0)
    // 与显著性 alpha 无关：传入 fgAlpha=0 的 buildLdiOcclusionMask 同样覆盖断崖
    const mask2 = buildLdiOcclusionMask(new Float32Array(w * h), depth, w, h, 7)
    expect(mask2[48 * w + 48]).toBe(255)
    expect(mask2[10 * w + 10]).toBe(0)
  })

  it('alignBackgroundDepth 边界连续无台阶且满足 bgDepth >= fgDepth', () => {
    const w = 48
    const h = 48
    const fgDepth = new Float32Array(w * h)
    const rawBg = new Float32Array(w * h)
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x
        const near = x >= 18 && x < 30 && y >= 16 && y < 32
        fgDepth[i] = near ? 0.2 : 0.6 + (y / h) * 0.3
        rawBg[i] = (fgDepth[i] - 0.1) * 0.5 + (near ? 0 : 0.02)
      }
    }
    const mask = computeDisocclusionMask(fgDepth, w, h, 6)
    const aligned = alignBackgroundDepth(fgDepth, rawBg, mask, w, h)
    let minSep = 1
    let maxBoundaryJump = 0
    for (let y = 1; y < h - 1; y += 1) {
      for (let x = 1; x < w - 1; x += 1) {
        const i = y * w + x
        if (mask[i] > 0) {
          const sep = aligned[i] - fgDepth[i]
          if (sep < minSep) minSep = sep
          if (mask[i + 1] === 0) {
            const jump = Math.abs(aligned[i] - aligned[i + 1])
            if (jump > maxBoundaryJump) maxBoundaryJump = jump
          }
        } else {
          expect(aligned[i]).toBeCloseTo(fgDepth[i], 5)
        }
      }
    }
    expect(minSep).toBeGreaterThanOrEqual(0)
    // 掩码边界经调和校正后无深度台阶
    expect(maxBoundaryJump).toBeLessThan(0.02)
  })

  it('computeLayerCoverage 在颜色轮廓处给出平滑软过渡', () => {
    const w = 64
    const h = 64
    const image = makePixels(w, h, (x) => (x < 32 ? [220, 30, 30, 255] : [20, 40, 210, 255]))
    const fgDepth = new Float32Array(w * h).fill(0.9)
    const bgDepth = new Float32Array(w * h).fill(0.9)
    const mask = new Uint8Array(w * h).fill(255)
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        if (x < 32) fgDepth[y * w + x] = 0.2
      }
    }
    const alpha = computeLayerCoverage(image, fgDepth, bgDepth, mask, w, h)
    expect(alpha[32 * w + 10]).toBeGreaterThan(0.9)
    expect(alpha[32 * w + 54]).toBeLessThan(0.1)
    // 轮廓两侧 ±2px 内存在介于 0 与 1 之间的软过渡像素
    let soft = 0
    for (let x = 29; x <= 34; x += 1) {
      const v = alpha[32 * w + x]
      if (v > 0.02 && v < 0.98) soft += 1
    }
    expect(soft).toBeGreaterThan(0)
  })
})

describe('matte 融合、前景补全掩码与质量门控', () => {
  it('fuseForegroundMatte：主体轮廓由 matte 权威表达，近邻抑制深度发胖，非主体物体由深度接管', () => {
    const w = 64
    const h = 64
    const matte = new Float32Array(w * h)
    const coverage = new Float32Array(w * h)
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x
        if (x >= 20 && x < 32) matte[i] = 1
        // 深度覆盖率：主体右侧发胖 4px + 远处独立柱子（x in [48,54)）
        if ((x >= 20 && x < 36) || (x >= 48 && x < 54)) coverage[i] = 1
      }
    }
    const fused = fuseForegroundMatte(matte, coverage, w, h)
    expect(fused[32 * w + 24]).toBe(1)
    // 发胖带（距 matte 3px，guard=6）必须被抑制
    expect(fused[32 * w + 34]).toBe(0)
    // 非主体柱子（距 matte > guard）仍由深度覆盖率接管
    expect(fused[32 * w + 51]).toBe(1)
  })

  it('computeForegroundInpaintMask：整块前景 + 小余量，不把远处背景卷进补洞', () => {
    const w = 64
    const h = 64
    const depth = new Float32Array(w * h).fill(0.9)
    for (let y = 20; y < 44; y += 1) {
      for (let x = 20; x < 32; x += 1) depth[y * w + x] = 0.2
      for (let x = 48; x < 54; x += 1) depth[y * w + x] = 0.2
    }
    const matte = new Float32Array(w * h)
    const mask = computeForegroundInpaintMask(matte, depth, w, h)
    expect(mask[32 * w + 24]).toBe(255)
    expect(mask[32 * w + 51]).toBe(255)
    // 余量很小：远离前景的背景不得被挖进 LaMa 掩码
    expect(mask[32 * w + 40]).toBe(0)
    expect(mask[32 * w + 60]).toBe(0)
    // matte 存在但深度平坦时，仍由 matte 覆盖主体并带小余量
    const flat = new Float32Array(w * h).fill(0.9)
    for (let y = 20; y < 44; y += 1) {
      for (let x = 20; x < 32; x += 1) matte[y * w + x] = 1
    }
    const matteMask = computeForegroundInpaintMask(matte, flat, w, h)
    expect(matteMask[32 * w + 24]).toBe(255)
    expect(matteMask[32 * w + 33]).toBe(255)
    expect(matteMask[32 * w + 38]).toBe(0)
  })

  it('assessParallaxQuality：平坦场景为 good，高断崖 / 主体铺满画面降级并给出建议幅度', () => {
    const w = 48
    const h = 48
    const flat = new Float32Array(w * h).fill(0.8)
    const smallMatte = new Float32Array(w * h)
    for (let y = 16; y < 30; y += 1) {
      for (let x = 16; x < 30; x += 1) smallMatte[y * w + x] = 1
    }
    const good = assessParallaxQuality(smallMatte, flat, w, h)
    expect(good.level).toBe('good')
    expect(good.recommendedAmplitudePct).toBe(1.8)

    // 棋盘深度：断崖占比极高
    const busy = new Float32Array(w * h)
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) busy[y * w + x] = (x + y) % 2 === 0 ? 0.2 : 0.9
    }
    const poor = assessParallaxQuality(smallMatte, busy, w, h)
    expect(poor.level).toBe('poor')
    expect(poor.recommendedAmplitudePct).toBeLessThanOrEqual(1.0)

    // 主体铺满画面（>72%）：缺少背景上下文
    const fullMatte = new Float32Array(w * h).fill(1)
    const poorCoverage = assessParallaxQuality(fullMatte, flat, w, h)
    expect(poorCoverage.level).toBe('poor')
  })
})
