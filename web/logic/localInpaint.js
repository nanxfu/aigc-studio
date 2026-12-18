/**
 * 端侧背景补全与 LDI 辅助算法（ONNX LaMa + 遮罩扩边 + 背景深度仿射对齐）。
 *
 * 与后端 `worker/inference/game_ops.py` 保持完全一致的数学语义，使无 CUDA 独显的设备
 * 也能运行完整的 LDI 视差背景补全与软边缘分层。
 */

import { localModelById } from '../../shared/local-models.js'
import {
  alignBackgroundDepthCore,
  assessParallaxQuality,
  computeForegroundInpaintMask,
  computeLayerCoverage,
  crispDepthEdgeAware,
  distanceTransform,
  fuseForegroundMatte,
  refineDepthEdgeAware,
} from './depthLayers.js'
import { resizeDepth } from './depthFx.js'
import { probeLocalRuntime, runLocalModelCandidates } from './localInference.js'
import { runLocalDepth } from './localDepth.js'

const LAMA_MODEL_ID = 'lama-inpaint-fp32'

/**
 * 联合前景软遮罩与深度断崖生成二值扩边掩码（Uint8Array 0/255）。
 *
 * 断崖核心不依赖显著性抠图：任何前景侧深度断崖（3x3 邻域深度跨度 > 0.08）都会进入核心，
 * 因此非主体近景物体（柱子 / 栏杆 / 建筑边）与主体同等覆盖；膨胀采用欧氏距离圆形核，
 * 默认半径为最大视差位移（短边 4.5%）+ 2px 抗锯齿余量。
 *
 * @param {Float32Array|null} fgAlpha 前景覆盖率（0..1，可为 null 仅按深度断崖计算）
 * @param {Float32Array} depthField 归一化深度（0=近，1=远）
 * @param {number} width
 * @param {number} height
 * @param {number} [dilatePx]
 */
export function buildLdiOcclusionMask(fgAlpha, depthField, width, height, dilatePx) {
  const total = width * height
  if (!depthField || depthField.length < total) {
    throw new Error('depthField 长度必须匹配宽高')
  }
  if (fgAlpha && fgAlpha.length < total) {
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
      const d = depthField[idx]
      const x0 = x > 0 ? x - 1 : 0
      const x1 = x < wM1 ? x + 1 : wM1
      let localMax = d
      let localMin = d
      for (let ny = y0; ny <= y1; ny += 1) {
        const nRow = ny * width
        for (let nx = x0; nx <= x1; nx += 1) {
          const nd = depthField[nRow + nx]
          if (nd > localMax) localMax = nd
          if (nd < localMin) localMin = nd
        }
      }
      const cliff = localMax - localMin > 0.08
      const salient = Boolean(fgAlpha) && fgAlpha[idx] > 0.22
      if (cliff || salient) core[idx] = 1
    }
  }

  const radius = Number.isFinite(dilatePx)
    ? Math.max(1, Math.round(dilatePx))
    : Math.max(8, Math.min(64, Math.ceil(0.045 * Math.min(width, height)) + 2))

  // 圆形（欧氏距离）膨胀，避免方形核在角落外扩成矩形台阶。
  const dist = distanceTransform(core, width, height)
  const out = new Uint8Array(total)
  for (let i = 0; i < total; i += 1) {
    if (dist[i] <= radius) out[i] = 255
  }
  return out
}

/**
 * 将补全背景的估深鲁棒仿射对齐到原图深度坐标系（0=近，1=远），
 * 并做边界约束调和校正与 `bgDepth >= fgDepth` 可见性钳制（与 Python 同规格）。
 *
 * @param {Float32Array} fgDepth
 * @param {Float32Array} rawBgDepth
 * @param {Uint8Array} mask 0=保留原背景，>0=补全孔洞
 * @param {number} width
 * @param {number} height
 */
export function alignBackgroundDepth(fgDepth, rawBgDepth, mask, width, height) {
  return alignBackgroundDepthCore(fgDepth, rawBgDepth, mask, width, height)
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

/**
 * 计算端侧 LaMa 补全用的等比 ROI 裁剪窗口：
 * 按掩码外接框加足够上下文边距并尽量扩展为近似正方形，避免将 16:9 / 9:16 整图硬压进 512×512。
 *
 * @param {Uint8Array} mask 0/255 掩码
 * @param {number} width
 * @param {number} height
 * @param {object} [options]
 * @returns {{ x0: number, y0: number, width: number, height: number } | null}
 */
export function computeInpaintRoi(mask, width, height, options = {}) {
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    for (let x = 0; x < width; x += 1) {
      if (mask[row + x] > 0) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < minX || maxY < minY) return null

  const boxW = maxX - minX + 1
  const boxH = maxY - minY + 1
  const margin = Number.isFinite(options.marginPx)
    ? Math.max(0, Math.round(options.marginPx))
    : Math.max(48, Math.round(Math.max(boxW, boxH) * 0.35))

  let x0 = Math.max(0, minX - margin)
  let y0 = Math.max(0, minY - margin)
  let x1 = Math.min(width - 1, maxX + margin)
  let y1 = Math.min(height - 1, maxY + margin)

  // 向短边对称扩展成近似正方形（撞边时尽量把余量转移到另一侧）。
  let roiW = x1 - x0 + 1
  let roiH = y1 - y0 + 1
  if (roiW < roiH) {
    const need = roiH - roiW
    const leftAdd = Math.min(x0, Math.floor(need / 2))
    const rightAdd = Math.min(width - 1 - x1, need - leftAdd)
    const extraLeft = Math.min(x0 - leftAdd, need - leftAdd - rightAdd)
    x0 -= leftAdd + extraLeft
    x1 += rightAdd
  } else if (roiH < roiW) {
    const need = roiW - roiH
    const topAdd = Math.min(y0, Math.floor(need / 2))
    const botAdd = Math.min(height - 1 - y1, need - topAdd)
    const extraTop = Math.min(y0 - topAdd, need - topAdd - botAdd)
    y0 -= topAdd + extraTop
    y1 += botAdd
  }

  return {
    x0,
    y0,
    width: x1 - x0 + 1,
    height: y1 - y0 + 1,
  }
}

function reflectIndex(index, size) {
  if (size <= 1) return 0
  let v = index
  if (v < 0) v = -v - 1
  const period = size * 2
  v %= period
  return v >= size ? period - 1 - v : v
}

/**
 * 将 ROI 区域按等比缩放到正方形输入张量，短边采用对称反射填充（reflect padding），
 * 消除非正方形图硬拉伸变形与黑边伪影。
 */
export function buildRoiSquareInput(rgba, mask, srcW, srcH, roi, targetW = 512, targetH = 512) {
  const aspectScale = Math.min(targetW / roi.width, targetH / roi.height)
  const scaledW = Math.max(1, Math.min(targetW, Math.round(roi.width * aspectScale)))
  const scaledH = Math.max(1, Math.min(targetH, Math.round(roi.height * aspectScale)))
  const padX = Math.floor((targetW - scaledW) / 2)
  const padY = Math.floor((targetH - scaledH) / 2)
  const plane = targetW * targetH
  const imageTensor = new Float32Array(plane * 3)
  const maskTensor = new Float32Array(plane)

  for (let ty = 0; ty < targetH; ty += 1) {
    const innerY = reflectIndex(ty - padY, scaledH)
    const sy = Math.min(
      srcH - 1,
      Math.max(0, roi.y0 + ((innerY + 0.5) / scaledH) * roi.height - 0.5),
    )
    const y0 = Math.floor(sy)
    const y1 = Math.min(srcH - 1, y0 + 1)
    const wy = sy - y0
    const my = Math.min(srcH - 1, Math.max(0, Math.floor(roi.y0 + ((innerY + 0.5) / scaledH) * roi.height)))
    const isPadY = ty < padY || ty >= padY + scaledH

    for (let tx = 0; tx < targetW; tx += 1) {
      const innerX = reflectIndex(tx - padX, scaledW)
      const sx = Math.min(
        srcW - 1,
        Math.max(0, roi.x0 + ((innerX + 0.5) / scaledW) * roi.width - 0.5),
      )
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
      const dst = ty * targetW + tx
      imageTensor[dst] = (rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11) / 255
      imageTensor[plane + dst] = (rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11) / 255
      imageTensor[plane * 2 + dst] = (rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11) / 255

      const isPad = isPadY || tx < padX || tx >= padX + scaledW
      if (isPad) {
        maskTensor[dst] = 0
      } else {
        const mx = Math.min(srcW - 1, Math.max(0, Math.floor(roi.x0 + ((innerX + 0.5) / scaledW) * roi.width)))
        maskTensor[dst] = mask[my * srcW + mx] > 127 ? 1 : 0
      }
    }
  }

  return {
    imageTensor,
    maskTensor,
    contentBox: { x0: padX, y0: padY, width: scaledW, height: scaledH },
  }
}

/**
 * 可分离盒式模糊羽化掩码边界（对齐后端 `ImageFilter.BoxBlur(1)`），返回 0..1 浮点权重。
 *
 * @param {Uint8Array} mask 0/255 掩码
 * @param {number} width
 * @param {number} height
 * @param {number} [radius=1]
 */
export function featherMaskBox(mask, width, height, radius = 1) {
  const total = width * height
  const r = Math.max(0, Math.round(radius))
  const out = new Float32Array(total)
  if (r === 0) {
    for (let i = 0; i < total; i += 1) out[i] = mask[i] > 127 ? 1 : 0
    return out
  }
  const tmp = new Float32Array(total)
  const wM1 = width - 1
  const hM1 = height - 1
  const invSpan = 1 / (r * 2 + 1)

  for (let y = 0; y < height; y += 1) {
    const row = y * width
    for (let x = 0; x < width; x += 1) {
      let sum = 0
      for (let k = -r; k <= r; k += 1) {
        const sx = x + k < 0 ? 0 : x + k > wM1 ? wM1 : x + k
        sum += mask[row + sx] > 127 ? 1 : 0
      }
      tmp[row + x] = sum * invSpan
    }
  }
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) {
      let sum = 0
      for (let k = -r; k <= r; k += 1) {
        const sy = y + k < 0 ? 0 : y + k > hM1 ? hM1 : y + k
        sum += tmp[sy * width + x]
      }
      out[y * width + x] = sum * invSpan
    }
  }
  return out
}

/**
 * 端侧 ONNX LaMa 背景补全：
 * 按掩码外接框裁剪近似正方形 ROI（等比缩放 + 对称反射 padding 至 512×512）推理，
 * 裁回原 ROI 尺寸后使用 1–2px 边界羽化写回原图，消除压扁变形与接缝硬切。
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
  const roi = computeInpaintRoi(mask, width, height, { marginPx: options.roiMarginPx })
  if (!roi) {
    return { width, height, data: new Uint8ClampedArray(data) }
  }

  const spec = localModelById(LAMA_MODEL_ID)
  const targetW = spec?.input?.width || 512
  const targetH = spec?.input?.height || 512
  const imageName = spec?.input?.imageInputName || 'image'
  const maskName = spec?.input?.maskInputName || 'mask'

  const { imageTensor, maskTensor, contentBox } = buildRoiSquareInput(
    data,
    mask,
    width,
    height,
    roi,
    targetW,
    targetH,
  )

  const inferred = await runLocalModelCandidates([{ modelId: LAMA_MODEL_ID, ep: 'wasm' }], {
    inputs: {
      [imageName]: { data: imageTensor, dims: [1, 3, targetH, targetW] },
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

  // 与后端 game_ops.py:inpaint_lama 对齐的 1–2px 边界羽化，避免写回硬缝。
  const featherRadius = Number.isFinite(options.featherRadius)
    ? Math.max(0, Math.round(options.featherRadius))
    : (Math.max(width, height) > 960 ? 2 : 1)
  const softMask = featherMaskBox(mask, width, height, featherRadius)

  // Carve/LaMa-ONNX 输出范围是 [0, 255] Float32 CHW。
  const plane = targetW * targetH
  const out = new Uint8ClampedArray(data)
  const { x0: cx0, y0: cy0, width: cW, height: cH } = contentBox
  const maxTx = cx0 + cW - 1
  const maxTy = cy0 + cH - 1

  for (let y = roi.y0; y < roi.y0 + roi.height; y += 1) {
    const sy = Math.min(maxTy, Math.max(cy0, cy0 + ((y - roi.y0 + 0.5) / roi.height) * cH - 0.5))
    const y0 = Math.floor(sy)
    const y1 = Math.min(maxTy, y0 + 1)
    const wy = sy - y0
    for (let x = roi.x0; x < roi.x0 + roi.width; x += 1) {
      const idx = y * width + x
      const alpha = softMask[idx]
      if (alpha <= 0.001) continue
      const sx = Math.min(maxTx, Math.max(cx0, cx0 + ((x - roi.x0 + 0.5) / roi.width) * cW - 0.5))
      const x0 = Math.floor(sx)
      const x1 = Math.min(maxTx, x0 + 1)
      const wx = sx - x0
      const w00 = (1 - wx) * (1 - wy)
      const w10 = wx * (1 - wy)
      const w01 = (1 - wx) * wy
      const w11 = wx * wy
      const i00 = y0 * targetW + x0
      const i10 = y0 * targetW + x1
      const i01 = y1 * targetW + x0
      const i11 = y1 * targetW + x1
      const p = idx * 4
      const invAlpha = 1 - alpha
      for (let c = 0; c < 3; c += 1) {
        const base = c * plane
        const pred = rawOut[base + i00] * w00 + rawOut[base + i10] * w10 + rawOut[base + i01] * w01 + rawOut[base + i11] * w11
        const clampedPred = pred < 0 ? 0 : pred > 255 ? 255 : pred
        out[p + c] = Math.max(0, Math.min(255, Math.round(data[p + c] * invAlpha + clampedPred * alpha)))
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
 * 端侧像素级软 Alpha 提取（复用 `rmbg-1.4-fp16` / `rmbg-1.4-q8`）。
 * `options.webGpuSupported` 未显式传入时自动探测 WebGPU，优先走 FP16 WebGPU，失败回退 INT8 WASM。
 */
export async function runLocalCutoutAlpha(sourcePixels, options = {}) {
  if (!sourcePixels?.data || !sourcePixels.width || !sourcePixels.height) {
    throw new Error('缺少源图像素')
  }
  let hasWebGpu = false
  if (typeof options.webGpuSupported === 'boolean') {
    hasWebGpu = options.webGpuSupported
  } else {
    try {
      const probe = await probeLocalRuntime()
      hasWebGpu = Boolean(probe?.webGpu)
    } catch {
      hasWebGpu = false
    }
  }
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
 * 端侧完整 LDI 补全（双线索：显著性 matte + 深度几何，场景无关）：
 * 1. 边缘感知深度精修（JBU + 保边冲击滤波）；
 * 2. 显著性 matte（WebGPU 自动探测）∪ 深度前景 → 整块前景补全掩码（仅小抗锯齿余量）；
 * 3. LaMa 补全背景纹理 → 重估深 → 边界约束对齐（bgDepth >= fgDepth）；
 * 4. 深度分离度覆盖率与 matte 融合（主体轮廓由 matte 权威表达，非主体物体由深度覆盖率接管）；
 * 5. 输出视差质量评估，供端上自动降幅 / 质量门控。
 */
export async function runLocalLdiEdge({
  sourcePixels,
  fgDepth,
  edgeDepthModel,
  onStage,
  signal,
  runtimeLoader,
  modelLoader,
}) {
  if (!sourcePixels?.data || !fgDepth?.data) {
    throw new Error('缺少端侧 LDI 所需的源图或深度场')
  }
  const { width, height } = sourcePixels
  const total = width * height
  const alignedFg = fgDepth.width === width && fgDepth.height === height
    ? fgDepth
    : resizeDepth(fgDepth, width, height)

  // 1) 边缘感知深度精修：JBU 上采样 + 保边冲击滤波
  const refined = refineDepthEdgeAware(alignedFg, sourcePixels, width, height)
  const crisp = crispDepthEdgeAware(refined, sourcePixels, width, height)
  const fgField = crisp.data

  // 2) 显著性 matte（自动探测 WebGPU，失败或无模型时退化为纯深度分层）
  let matte = new Float32Array(total)
  try {
    const matteResult = await runLocalCutoutAlpha(sourcePixels, {
      onStage,
      signal,
      runtimeLoader,
      modelLoader,
    })
    if (matteResult?.data && matteResult.data.length >= total) {
      matte = matteResult.data
    }
  } catch {
    matte = new Float32Array(total)
  }
  const quality = assessParallaxQuality(matte, fgField, width, height)

  // 3) 整块前景补全掩码（matte ∪ 深度前景 + 小抗锯齿余量）
  const mask = computeForegroundInpaintMask(matte, fgField, width, height)
  const hasMask = mask.some((v) => v > 0)
  if (!hasMask) {
    const emptyAlpha = new Float32Array(total).fill(1)
    return {
      bgInpaint: { width, height, data: new Uint8ClampedArray(sourcePixels.data) },
      bgDepth: { width, height, data: new Float32Array(fgField) },
      fgAlpha: { width, height, data: emptyAlpha },
      quality,
    }
  }

  // 4) LaMa 补全背景纹理 → 重估背景深度 → 边界约束对齐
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
  const alignedBgData = alignBackgroundDepth(fgField, rawBg.data, mask, width, height)

  // 5) 深度分离度覆盖率（颜色引导软边）与 matte 融合
  const depthCoverage = computeLayerCoverage(sourcePixels, fgField, alignedBgData, mask, width, height)
  const coverage = fuseForegroundMatte(matte, depthCoverage, width, height)

  return {
    bgInpaint,
    bgDepth: { width, height, data: alignedBgData },
    fgAlpha: { width, height, data: coverage },
    quality,
  }
}
