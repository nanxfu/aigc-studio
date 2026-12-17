/**
 * 端侧背景补全与 LDI 辅助算法（ONNX LaMa + 遮罩扩边 + 背景深度仿射对齐）。
 *
 * 与后端 `worker/inference/game_ops.py` 保持完全一致的数学语义，使无 CUDA 独显的设备
 * 也能运行完整的 LDI 视差背景补全与软边缘分层。
 */

import { localModelById } from '../../shared/local-models.js'
import { resizeDepth } from './depthFx.js'
import { runLocalDepth } from './localDepth.js'
import { runLocalModelCandidates } from './localInference.js'

const LAMA_MODEL_ID = 'lama-inpaint-fp32'

/**
 * 联合前景软遮罩与深度断崖生成二值扩边掩码（Uint8Array 0/255）。
 *
 * @param {Float32Array} fgAlpha 前景覆盖率（0..1，长度 width * height）
 * @param {Float32Array} depthField 归一化深度（0=近，1=远）
 * @param {number} width
 * @param {number} height
 * @param {number} [dilatePx]
 */
export function buildLdiOcclusionMask(fgAlpha, depthField, width, height, dilatePx) {
  const total = width * height
  if (!fgAlpha || !depthField || fgAlpha.length < total || depthField.length < total) {
    throw new Error('fgAlpha 与 depthField 长度必须匹配宽高')
  }
  const core = new Uint8Array(total)
  const wM1 = width - 1
  const hM1 = height - 1
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    const y0 = y > 0 ? y - 1 : 0
    const y1 = y < hM1 ? y + 1 : hM1
    for (let x = 0; x < width; x += 1) {
      const idx = row + x
      const a = fgAlpha[idx]
      const d = depthField[idx]
      const x0 = x > 0 ? x - 1 : 0
      const x1 = x < wM1 ? x + 1 : wM1
      let localMax = d
      for (let ny = y0; ny <= y1; ny += 1) {
        const nRow = ny * width
        for (let nx = x0; nx <= x1; nx += 1) {
          const nd = depthField[nRow + nx]
          if (nd > localMax) localMax = nd
        }
      }
      const cliffFg = localMax - d > 0.08
      if (a > 0.22 || (cliffFg && a > 0.05)) {
        core[idx] = 1
      }
    }
  }

  const radius = Number.isFinite(dilatePx)
    ? Math.max(1, Math.round(dilatePx))
    : Math.max(8, Math.min(20, Math.round(Math.max(width, height) / 64)))

  // 可分离水平 + 垂直矩形膨胀（O(W*H)，避免 O(R^2)）。
  const horiz = new Uint8Array(total)
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    let sum = 0
    const initEnd = Math.min(wM1, radius)
    for (let x = 0; x <= initEnd; x += 1) sum += core[row + x]
    for (let x = 0; x < width; x += 1) {
      if (sum > 0) horiz[row + x] = 1
      const addX = x + radius + 1
      const subX = x - radius
      if (addX <= wM1) sum += core[row + addX]
      if (subX >= 0) sum -= core[row + subX]
    }
  }
  const out = new Uint8Array(total)
  for (let x = 0; x < width; x += 1) {
    let sum = 0
    const initEnd = Math.min(hM1, radius)
    for (let y = 0; y <= initEnd; y += 1) sum += horiz[y * width + x]
    for (let y = 0; y < height; y += 1) {
      if (sum > 0) out[y * width + x] = 255
      const addY = y + radius + 1
      const subY = y - radius
      if (addY <= hM1) sum += horiz[addY * width + x]
      if (subY >= 0) sum -= horiz[subY * width + x]
    }
  }
  return out
}

/**
 * 将补全背景的估深仿射对齐到原图深度坐标系（0=近，1=远）。
 *
 * @param {Float32Array} fgDepth
 * @param {Float32Array} rawBgDepth
 * @param {Uint8Array} mask 0=保留原背景，>0=补全孔洞
 * @param {number} width
 * @param {number} height
 */
export function alignBackgroundDepth(fgDepth, rawBgDepth, mask, width, height) {
  const total = width * height
  const out = new Float32Array(total)
  let count = 0
  let sumX = 0
  let sumY = 0
  for (let i = 0; i < total; i += 1) {
    if (mask[i] > 0) continue
    const x = rawBgDepth[i]
    const y = fgDepth[i]
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    sumX += x
    sumY += y
    count += 1
  }

  let scale = 1
  let shift = 0
  if (count >= 16) {
    const meanX = sumX / count
    const meanY = sumY / count
    let varX = 0
    let covXY = 0
    for (let i = 0; i < total; i += 1) {
      if (mask[i] > 0) continue
      const x = rawBgDepth[i]
      const y = fgDepth[i]
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      const dx = x - meanX
      varX += dx * dx
      covXY += dx * (y - meanY)
    }
    if (varX > 1e-6) {
      scale = Math.max(0.25, Math.min(4, covXY / varX))
    }
    shift = meanY - scale * meanX
  }

  for (let i = 0; i < total; i += 1) {
    if (mask[i] === 0) {
      out[i] = fgDepth[i]
    } else {
      const aligned = rawBgDepth[i] * scale + shift
      out[i] = aligned < 0 ? 0 : aligned > 1 ? 1 : aligned
    }
  }
  return out
}

function resizeRgbBilinear(rgba, srcW, srcH, dstW, dstH) {
  const plane = dstW * dstH
  const tensor = new Float32Array(plane * 3)
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, Math.max(0, ((y + 0.5) / dstH) * srcH - 0.5))
    const y0 = Math.floor(sy)
    const y1 = Math.min(srcH - 1, y0 + 1)
    const wy = sy - y0
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, Math.max(0, ((x + 0.5) / dstW) * srcW - 0.5))
      const x0 = Math.floor(sx)
      const x1 = Math.min(srcW - 1, x0 + 1)
      const wx = sx - x0
      const i00 = (y0 * srcW + x0) * 4
      const i10 = (y0 * srcW + x1) * 4
      const i01 = (y1 * srcW + x0) * 4
      const i11 = (y1 * srcW + x1) * 4
      const w00 = (1 - wx) * (1 - wy)
      const w10 = wx * (1 - wy)
      const w01 = (1 - wx) * wy
      const w11 = wx * wy
      const dst = y * dstW + x
      tensor[dst] = (rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11) / 255
      tensor[plane + dst] = (rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11) / 255
      tensor[plane * 2 + dst] = (rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11) / 255
    }
  }
  return tensor
}

function resizeMaskNearest(mask, srcW, srcH, dstW, dstH) {
  const tensor = new Float32Array(dstW * dstH)
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) / dstH) * srcH))
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, Math.floor(((x + 0.5) / dstW) * srcW))
      tensor[y * dstW + x] = mask[sy * srcW + sx] > 127 ? 1 : 0
    }
  }
  return tensor
}

/**
 * 端侧 ONNX LaMa 背景补全（固定 512×512 输入并写回原图尺寸，掩码外保留原像素）。
 *
 * @param {{ width: number, height: number, data: Uint8ClampedArray }} pixels
 * @param {Uint8Array} mask 0/255 掩码
 * @param {object} [options]
 */
export async function runLocalInpaint(pixels, mask, options = {}) {
  if (!pixels?.data || !pixels.width || !pixels.height || !mask) {
    throw new Error('缺少补洞输入像素或掩码')
  }
  const { width, height, data } = pixels
  let hasHole = false
  for (let i = 0; i < width * height; i += 1) {
    if (mask[i] > 0) {
      hasHole = true
      break
    }
  }
  if (!hasHole) {
    return { width, height, data: new Uint8ClampedArray(data) }
  }

  const spec = localModelById(LAMA_MODEL_ID)
  const targetW = spec?.input?.width || 512
  const targetH = spec?.input?.height || 512
  const imageName = spec?.input?.imageInputName || 'image'
  const maskName = spec?.input?.maskInputName || 'mask'
  const outputName = spec?.input?.outputName || 'output'

  const imgTensor = resizeRgbBilinear(data, width, height, targetW, targetH)
  const maskTensor = resizeMaskNearest(mask, width, height, targetW, targetH)

  const inferred = await runLocalModelCandidates([{ modelId: LAMA_MODEL_ID, ep: 'wasm' }], {
    inputs: {
      [imageName]: { data: imgTensor, dims: [1, 3, targetH, targetW] },
      [maskName]: { data: maskTensor, dims: [1, 1, targetH, targetW] },
    },
    signal: options.signal,
    onStage: options.onStage,
    runtimeLoader: options.runtimeLoader,
    modelLoader: options.modelLoader,
  })

  const rawOut = inferred?.data
  if (!rawOut || rawOut.length < targetW * targetH * 3) {
    throw new Error('LaMa 推理返回尺寸异常')
  }

  // Carve/LaMa-ONNX 输出范围是 [0, 255] Float32 CHW。
  const plane = targetW * targetH
  const out = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(targetH - 1, Math.max(0, ((y + 0.5) / height) * targetH - 0.5))
    const y0 = Math.floor(sy)
    const y1 = Math.min(targetH - 1, y0 + 1)
    const wy = sy - y0
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x
      const p = idx * 4
      if (mask[idx] === 0) {
        out[p] = data[p]
        out[p + 1] = data[p + 1]
        out[p + 2] = data[p + 2]
        out[p + 3] = 255
        continue
      }
      const sx = Math.min(targetW - 1, Math.max(0, ((x + 0.5) / width) * targetW - 0.5))
      const x0 = Math.floor(sx)
      const x1 = Math.min(targetW - 1, x0 + 1)
      const wx = sx - x0
      const w00 = (1 - wx) * (1 - wy)
      const w10 = wx * (1 - wy)
      const w01 = (1 - wx) * wy
      const w11 = wx * wy
      const i00 = y0 * targetW + x0
      const i10 = y0 * targetW + x1
      const i01 = y1 * targetW + x0
      const i11 = y1 * targetW + x1
      for (let c = 0; c < 3; c += 1) {
        const base = c * plane
        const val = rawOut[base + i00] * w00 + rawOut[base + i10] * w10 + rawOut[base + i01] * w01 + rawOut[base + i11] * w11
        out[p + c] = Math.max(0, Math.min(255, Math.round(val)))
      }
      out[p + 3] = 255
    }
  }

  return { width, height, data: out }
}

function resizeAlphaBilinear(alpha, srcW, srcH, dstW, dstH) {
  const out = new Float32Array(dstW * dstH)
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, Math.max(0, ((y + 0.5) / dstH) * srcH - 0.5))
    const y0 = Math.floor(sy)
    const y1 = Math.min(srcH - 1, y0 + 1)
    const wy = sy - y0
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, Math.max(0, ((x + 0.5) / dstW) * srcW - 0.5))
      const x0 = Math.floor(sx)
      const x1 = Math.min(srcW - 1, x0 + 1)
      const wx = sx - x0
      const r0 = y0 * srcW
      const r1 = y1 * srcW
      const v = (alpha[r0 + x0] * (1 - wx) + alpha[r0 + x1] * wx) * (1 - wy)
        + (alpha[r1 + x0] * (1 - wx) + alpha[r1 + x1] * wx) * wy
      out[y * dstW + x] = v < 0 ? 0 : v > 1 ? 1 : v
    }
  }
  return out
}

/**
 * 端侧像素级软 Alpha 提取（复用 `rmbg-1.4-fp16` / `rmbg-1.4-q8`），用于浏览器端无 CUDA 时的 LDI 管线。
 */
export async function runLocalCutoutAlpha(sourcePixels, options = {}) {
  if (!sourcePixels?.data || !sourcePixels.width || !sourcePixels.height) {
    throw new Error('缺少源图像素')
  }
  const hasWebGpu = typeof options.webGpuSupported === 'boolean' ? options.webGpuSupported : false
  const candidates = hasWebGpu
    ? [
        { modelId: 'rmbg-1.4-fp16', ep: 'webgpu' },
        { modelId: 'rmbg-1.4-q8', ep: 'wasm' },
      ]
    : [{ modelId: 'rmbg-1.4-q8', ep: 'wasm' }]
  const spec = localModelById(candidates[0].modelId)
  const targetW = spec?.input?.width || 1024
  const targetH = spec?.input?.height || 1024
  const mean = spec?.input?.mean || [0.5, 0.5, 0.5]
  const std = spec?.input?.std || [1, 1, 1]

  const resized = resizeRgbBilinear(sourcePixels.data, sourcePixels.width, sourcePixels.height, targetW, targetH)
  const plane = targetW * targetH
  const normalized = new Float32Array(plane * 3)
  for (let i = 0; i < plane; i += 1) {
    normalized[i] = (resized[i] - mean[0]) / std[0]
    normalized[plane + i] = (resized[plane + i] - mean[1]) / std[1]
    normalized[plane * 2 + i] = (resized[plane * 2 + i] - mean[2]) / std[2]
  }
  const inferred = await runLocalModelCandidates(candidates, {
    dims: [1, 3, targetH, targetW],
    tensorData: normalized,
    onStage: options.onStage,
    signal: options.signal,
    runtimeLoader: options.runtimeLoader,
    modelLoader: options.modelLoader,
  })
  const rawMask = inferred.data
  const clamped = new Float32Array(targetW * targetH)
  for (let i = 0; i < clamped.length; i += 1) {
    const v = Number(rawMask[i]) || 0
    clamped[i] = v < 0 ? 0 : v > 1 ? 1 : v
  }
  return {
    width: sourcePixels.width,
    height: sourcePixels.height,
    data: resizeAlphaBilinear(clamped, targetW, targetH, sourcePixels.width, sourcePixels.height),
  }
}

/**
 * 端侧完整 LDI 补全（软 Alpha 抠图 → 扩边掩码 → LaMa 背景补全 → 背景重估深并对齐尺度）。
 */
export async function runLocalLdiEdge({
  sourcePixels,
  fgDepth,
  edgeDepthModel,
  webGpuSupported,
  onStage,
  signal,
  runtimeLoader,
  modelLoader,
}) {
  if (!sourcePixels?.data || !fgDepth?.data) {
    throw new Error('缺少端侧 LDI 所需的源图或深度场')
  }
  const { width, height } = sourcePixels
  const alignedFg = fgDepth.width === width && fgDepth.height === height
    ? fgDepth
    : resizeDepth(fgDepth, width, height)
  const fgAlpha = await runLocalCutoutAlpha(sourcePixels, {
    webGpuSupported,
    onStage,
    signal,
    runtimeLoader,
    modelLoader,
  })
  const mask = buildLdiOcclusionMask(fgAlpha.data, alignedFg.data, width, height)
  const bgInpaint = await runLocalInpaint(sourcePixels, mask, {
    onStage,
    signal,
    runtimeLoader,
    modelLoader,
  })
  const bgEst = await runLocalDepth({
    sourcePixels: bgInpaint,
    modelId: edgeDepthModel,
    onStage,
    signal,
    runtimeLoader,
    modelLoader,
  })
  const rawBg = bgEst.depth.width === width && bgEst.depth.height === height
    ? bgEst.depth
    : resizeDepth(bgEst.depth, width, height)
  const alignedBgData = alignBackgroundDepth(alignedFg.data, rawBg.data, mask, width, height)
  return {
    bgInpaint,
    bgDepth: { width, height, data: alignedBgData },
    fgAlpha,
  }
}
