/**
 * 场景无关的深度分层与去遮挡数学工具（JS / Python 同源规格）。
 *
 * 所有算法均为通用几何 / 信号处理规则：
 *  1. `refineDepthEdgeAware`：RGB 引导联合双边上采样（JBU），把低分辨率深度边缘吸附到颜色边缘；
 *  2. `crispDepthEdgeAware`：保边冲击滤波，把断崖斜坡收敛到近/远高原；
 *  3. `estimateBackgroundDepth`：大尺度形态学闭运算估计平滑背景深度面；
 *  4. `computeDisocclusionMask`：基于深度断崖的精确欧氏距离膨胀，得到几何去遮挡补洞带；
 *  5. `alignBackgroundDepthCore`：鲁棒仿射对齐 + 边界约束调和校正 + `bgDepth >= fgDepth` 可见性钳制；
 *  6. `guidedFilterAlpha`：颜色引导软抠图，用于从深度分离度得到通用覆盖率。
 *
 * 不包含任何针对发丝 / 栏杆 / 柱子等特定物体的分支或阈值。
 */

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

/** 可分离盒式均值（边缘钳制），O(W*H)。 */
export function boxBlurField(src, width, height, radius) {
  const r = Math.max(0, Math.round(radius))
  const total = width * height
  const out = new Float32Array(total)
  if (r === 0) {
    out.set(src)
    return out
  }
  const wM1 = width - 1
  const hM1 = height - 1
  const tmp = new Float32Array(total)
  const invSpan = 1 / (r * 2 + 1)
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    let sum = 0
    for (let k = -r; k <= r; k += 1) sum += src[row + clamp(k, 0, wM1)]
    for (let x = 0; x < width; x += 1) {
      tmp[row + x] = sum * invSpan
      sum += src[row + clamp(x + r + 1, 0, wM1)] - src[row + clamp(x - r, 0, wM1)]
    }
  }
  for (let x = 0; x < width; x += 1) {
    let sum = 0
    for (let k = -r; k <= r; k += 1) sum += tmp[clamp(k, 0, hM1) * width + x]
    for (let y = 0; y < height; y += 1) {
      out[y * width + x] = sum * invSpan
      sum += tmp[clamp(y + r + 1, 0, hM1) * width + x] - tmp[clamp(y - r, 0, hM1) * width + x]
    }
  }
  return out
}

/** 可分离滑动最大值（O(W*H)，单调队列）。用于形态学闭运算的膨胀步。 */
function maxFilterField(src, width, height, radius) {
  const r = Math.max(0, Math.round(radius))
  const total = width * height
  const out = new Float32Array(total)
  if (r === 0) {
    out.set(src)
    return out
  }
  const tmp = new Float32Array(total)
  const wM1 = width - 1
  const hM1 = height - 1
  const dqIdx = new Int32Array(Math.max(width, height))
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    let head = 0
    let tail = 0
    for (let x = 0; x < width + r; x += 1) {
      if (x < width) {
        const v = src[row + x]
        while (tail > head && src[row + dqIdx[tail - 1]] <= v) tail -= 1
        dqIdx[tail] = x
        tail += 1
      }
      const outX = x - r
      if (outX >= 0) {
        while (head < tail && dqIdx[head] < outX - r) head += 1
        tmp[row + outX] = src[row + dqIdx[head]]
        if (outX === width - 1) break
      }
    }
  }
  for (let x = 0; x < width; x += 1) {
    let head = 0
    let tail = 0
    for (let y = 0; y < height + r; y += 1) {
      if (y < height) {
        const v = tmp[y * width + x]
        while (tail > head && tmp[dqIdx[tail - 1] * width + x] <= v) tail -= 1
        dqIdx[tail] = y
        tail += 1
      }
      const outY = y - r
      if (outY >= 0) {
        while (head < tail && dqIdx[head] < outY - r) head += 1
        out[outY * width + x] = tmp[dqIdx[head] * width + x]
        if (outY === height - 1) break
      }
    }
  }
  void wM1
  void hM1
  return out
}

/** 可分离滑动最小值（O(W*H)，对 -src 做滑动最大再取反）。 */
function minFilterField(src, width, height, radius) {
  const total = width * height
  const neg = new Float32Array(total)
  for (let i = 0; i < total; i += 1) neg[i] = -src[i]
  const res = maxFilterField(neg, width, height, radius)
  for (let i = 0; i < total; i += 1) res[i] = -res[i]
  return res
}

/**
 * RGB 引导联合双边上采样（与 WebGPU `COMPUTE_REFINE_DEPTH_WGSL` / WebGL `FRAG_GL_REFINE` 同规格）。
 *
 * @param {{width:number,height:number,data:ArrayLike<number>}} rawDepth 低分辨率深度（0=近，1=远）
 * @param {{width:number,height:number,data:ArrayLike<number>}} image 目标分辨率 RGBA 像素
 * @param {number} width
 * @param {number} height
 * @returns {Float32Array}
 */
export function refineDepthEdgeAware(rawDepth, image, width, height) {
  const total = width * height
  const out = new Float32Array(total)
  const rawW = Math.max(1, Number(rawDepth.width) || width)
  const rawH = Math.max(1, Number(rawDepth.height) || height)
  const raw = rawDepth.data
  const src = image.data
  const rawWM1 = rawW - 1
  const rawHM1 = rawH - 1
  const wM1 = width - 1
  const hM1 = height - 1
  const upRatio = Math.max(width / rawW, height / rawH)
  const stepMul = clamp(Math.max(upRatio * 0.72, 1.6), 1.6, 3.0)
  const invColorVar = 1 / (2 * 0.035 * 0.035)
  const invSpatialVar = 1 / (2 * 1.65 * 1.65)

  const sampleRaw = (u, v) => {
    const fx = clamp(u * rawW - 0.5, 0, rawWM1)
    const fy = clamp(v * rawH - 0.5, 0, rawHM1)
    const x0 = fx | 0
    const y0 = fy | 0
    const x1 = x0 < rawWM1 ? x0 + 1 : rawWM1
    const y1 = y0 < rawHM1 ? y0 + 1 : rawHM1
    const wx = fx - x0
    const wy = fy - y0
    const a = raw[y0 * rawW + x0] * (1 - wx) + raw[y0 * rawW + x1] * wx
    const b = raw[y1 * rawW + x0] * (1 - wx) + raw[y1 * rawW + x1] * wx
    return clamp01(a * (1 - wy) + b * wy)
  }

  for (let y = 0; y < height; y += 1) {
    const v = (y + 0.5) / height
    const row = y * width
    for (let x = 0; x < width; x += 1) {
      const u = (x + 0.5) / width
      const ci = (row + x) * 4
      const cr = src[ci] / 255
      const cg = src[ci + 1] / 255
      const cb = src[ci + 2] / 255
      let sumD = sampleRaw(u, v) * 0.42
      let sumW = 0.42
      for (let oy = -2; oy <= 2; oy += 1) {
        const sy = clamp(Math.round(y + oy * stepMul), 0, hM1)
        const sv = (sy + 0.5) / height
        for (let ox = -2; ox <= 2; ox += 1) {
          if (ox === 0 && oy === 0) continue
          const sx = clamp(Math.round(x + ox * stepMul), 0, wM1)
          const si = (sy * width + sx) * 4
          const dr = src[si] / 255 - cr
          const dg = src[si + 1] / 255 - cg
          const db = src[si + 2] / 255 - cb
          const colorDistSq = dr * dr + dg * dg + db * db
          const spatialDistSq = ox * ox + oy * oy
          const w = Math.exp(-spatialDistSq * invSpatialVar - colorDistSq * invColorVar)
          sumD += sampleRaw((sx + 0.5) / width, sv) * w
          sumW += w
        }
      }
      out[row + x] = clamp01(sumD / Math.max(sumW, 1e-5))
    }
  }
  return out
}

/**
 * 保边冲击滤波（与 WebGPU `COMPUTE_CRISP_DEPTH_WGSL` 同规格）：
 * 仅在局部存在深度断崖时，把过渡斜坡按颜色引导吸附到近 / 远高原，平滑连续深度保持原样。
 *
 * @returns {{data:Float32Array, snap:Float32Array}}
 */
export function crispDepthEdgeAware(depth, image, width, height) {
  const total = width * height
  const out = new Float32Array(total)
  const snapOut = new Float32Array(total)
  const src = image.data
  const wM1 = width - 1
  const hM1 = height - 1
  const at = (x, y) => depth[clamp(Math.round(y), 0, hM1) * width + clamp(Math.round(x), 0, wM1)]
  const rgbAt = (x, y) => {
    const i = (clamp(Math.round(y), 0, hM1) * width + clamp(Math.round(x), 0, wM1)) * 4
    return [src[i] / 255, src[i + 1] / 255, src[i + 2] / 255]
  }

  for (let y = 0; y < height; y += 1) {
    const row = y * width
    for (let x = 0; x < width; x += 1) {
      const idx = row + x
      const centerD = depth[idx]
      // 快速路径：3x3 @1.6px 无局部断崖则原样保留
      let lMin = centerD
      let lMax = centerD
      for (let oy = -1; oy <= 1; oy += 1) {
        for (let ox = -1; ox <= 1; ox += 1) {
          if (ox === 0 && oy === 0) continue
          const ld = at(x + ox * 1.6, y + oy * 1.6)
          if (ld < lMin) lMin = ld
          if (ld > lMax) lMax = ld
        }
      }
      const localSpan = lMax - lMin
      if (localSpan <= 0.03) {
        out[idx] = centerD
        continue
      }
      const centerRgb = rgbAt(x, y)
      let dMin = centerD
      let dMax = centerD
      let rgbMin = centerRgb
      let rgbMax = centerRgb
      for (let oy = -3; oy <= 3; oy += 1) {
        for (let ox = -3; ox <= 3; ox += 1) {
          if (ox === 0 && oy === 0) continue
          const px = x + ox * 2.2
          const py = y + oy * 2.2
          const pd = at(px, py)
          if (pd < dMin) {
            dMin = pd
            rgbMin = rgbAt(px, py)
          }
          if (pd > dMax) {
            dMax = pd
            rgbMax = rgbAt(px, py)
          }
        }
      }
      const span = dMax - dMin
      const tRaw = (centerD - dMin) / Math.max(span, 1e-4)
      let snapMix = smoothstep01(0.12, 0.20, span) * smoothstep01(0.03, 0.08, localSpan)
      const tailBgMix = smoothstep01(0.25, 0.45, span) * smoothstep01(0.84, 0.94, tRaw) * smoothstep01(0.004, 0.015, localSpan)
      if (snapMix <= 0.001 && tailBgMix <= 0.001) {
        out[idx] = centerD
        continue
      }
      let eMin = (centerRgb[0] - rgbMin[0]) ** 2 + (centerRgb[1] - rgbMin[1]) ** 2 + (centerRgb[2] - rgbMin[2]) ** 2
      let eMax = (centerRgb[0] - rgbMax[0]) ** 2 + (centerRgb[1] - rgbMax[1]) ** 2 + (centerRgb[2] - rgbMax[2]) ** 2
      for (let sy = -2; sy <= 2; sy += 1) {
        for (let sx = -2; sx <= 2; sx += 1) {
          if (sx === 0 && sy === 0) continue
          const px = x + sx * 2.5
          const py = y + sy * 2.5
          const sd = at(px, py)
          const sRgb = rgbAt(px, py)
          const sErr = (centerRgb[0] - sRgb[0]) ** 2 + (centerRgb[1] - sRgb[1]) ** 2 + (centerRgb[2] - sRgb[2]) ** 2
          if (sd <= dMin + 0.08 && sErr < eMin) eMin = sErr
          if (sd >= dMax - 0.08 && sErr < eMax) eMax = sErr
        }
      }
      const wColor = clamp((eMax - eMin) / Math.max(eMin + eMax, 0.006), -1, 1)
      const wDepth = clamp((0.5 - tRaw) * 2, -1, 1)
      const contaminatedFg = tRaw < 0.58 && eMax > 0.05 && eMin < 0.22 && eMax > eMin * 1.25
      const pickFg = contaminatedFg || wColor * 0.7 + wDepth * 0.3 >= -0.05
      const snapD = pickFg ? dMin : dMax
      const effMix = pickFg ? snapMix : Math.max(snapMix, eMax <= eMin * 0.4 ? tailBgMix : 0)
      snapMix = effMix
      out[idx] = centerD + (snapD - centerD) * effMix
      snapOut[idx] = effMix
    }
  }
  return { data: out, snap: snapOut }
}

function smoothstep01(a, b, x) {
  const t = clamp((x - a) / Math.max(b - a, 1e-6), 0, 1)
  return t * t * (3 - 2 * t)
}

/**
 * 大尺度形态学闭运算估计背景深度面（0=近，1=远）：
 * 用足够大的结构元把近景凹陷（低深度）填平到周围背景高原，再平滑，作为深度分层 / 断崖检测的基准面。
 *
 * @param {Float32Array} depth
 * @param {number} width
 * @param {number} height
 * @param {number} [radius] 结构元半径（像素）
 */
export function estimateBackgroundDepth(depth, width, height, radius) {
  const shortEdge = Math.min(width, height)
  const r = Number.isFinite(radius) ? Math.max(1, Math.round(radius)) : clamp(Math.round(shortEdge / 8), 6, 72)
  const dilated = maxFilterField(depth, width, height, r)
  const closed = minFilterField(dilated, width, height, r)
  return boxBlurField(closed, width, height, Math.max(1, Math.round(r / 2)))
}

/**
 * 精确欧氏距离变换（Felzenszwalb-Huttenlocher 1D 平方距离传递，O(W*H)）。
 * 输入 `mask` 中 > 0.5 的像素为种子（距离 0）。
 *
 * @param {Float32Array|Uint8Array} mask
 * @returns {Float32Array} 每个像素到最近种子的欧氏距离（像素）
 */
export function distanceTransform(mask, width, height) {
  const total = width * height
  const INF = 1e12
  const f = new Float32Array(total)
  for (let i = 0; i < total; i += 1) f[i] = mask[i] > 0.5 ? 0 : INF
  const n = Math.max(width, height)
  const v = new Int32Array(n)
  const z = new Float32Array(n + 1)
  const out = new Float32Array(total)
  const d = new Float32Array(n)

  const dt1d = (src, srcOff, stride, count) => {
    let k = 0
    v[0] = 0
    z[0] = -INF
    z[1] = INF
    for (let q = 1; q < count; q += 1) {
      const fq = src[srcOff + q * stride]
      let p = v[k]
      let s = (fq + q * q - (src[srcOff + p * stride] + p * p)) / (2 * (q - p))
      while (s <= z[k]) {
        k -= 1
        p = v[k]
        s = (fq + q * q - (src[srcOff + p * stride] + p * p)) / (2 * (q - p))
      }
      k += 1
      v[k] = q
      z[k] = s
      z[k + 1] = INF
    }
    k = 0
    for (let q = 0; q < count; q += 1) {
      while (z[k + 1] < q) k += 1
      const p = v[k]
      d[q] = (q - p) * (q - p) + src[srcOff + p * stride]
    }
  }

  for (let y = 0; y < height; y += 1) {
    dt1d(f, y * width, 1, width)
    for (let x = 0; x < width; x += 1) out[y * width + x] = d[x]
  }
  for (let x = 0; x < width; x += 1) {
    dt1d(out, x, width, height)
    for (let y = 0; y < height; y += 1) f[y * width + x] = d[y]
  }
  for (let i = 0; i < total; i += 1) out[i] = Math.sqrt(Math.max(0, f[i]))
  return out
}

/**
 * 几何去遮挡补洞掩码：所有深度断崖像素按 `radius` 做圆形（欧氏距离）膨胀。
 * 半径由最大视差位移 + 抗锯齿余量决定，非主体物体与主体同等进入掩码。
 *
 * @param {Float32Array} depth 精修后深度（0=近，1=远）
 * @param {number} width
 * @param {number} height
 * @param {number} radius 像素半径
 * @param {number} [cliffThreshold=0.08]
 * @returns {Uint8Array} 0/255
 */
export function computeDisocclusionMask(depth, width, height, radius, cliffThreshold = 0.08) {
  const total = width * height
  const cliff = new Uint8Array(total)
  const wM1 = width - 1
  const hM1 = height - 1
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    const y0 = y > 0 ? y - 1 : 0
    const y1 = y < hM1 ? y + 1 : hM1
    for (let x = 0; x < width; x += 1) {
      const d = depth[row + x]
      const x0 = x > 0 ? x - 1 : 0
      const x1 = x < wM1 ? x + 1 : wM1
      let lo = d
      let hi = d
      for (let ny = y0; ny <= y1; ny += 1) {
        const nRow = ny * width
        for (let nx = x0; nx <= x1; nx += 1) {
          const nd = depth[nRow + nx]
          if (nd < lo) lo = nd
          if (nd > hi) hi = nd
        }
      }
      if (hi - lo > cliffThreshold) cliff[row + x] = 1
    }
  }
  const dist = distanceTransform(cliff, width, height)
  const out = new Uint8Array(total)
  const r = Math.max(0, radius)
  for (let i = 0; i < total; i += 1) {
    if (dist[i] <= r) out[i] = 255
  }
  return out
}

/** 颜色引导滤波（He et al. 快速引导滤波），把粗糙掩码吸附到 RGB 边缘。 */
export function guidedFilterAlpha(guideRgb, src, width, height, radius, eps) {
  const total = width * height
  const r = Math.max(1, Math.round(radius))
  const e = Math.max(1e-6, eps)
  const guide = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    const p = i * 4
    guide[i] = (guideRgb.data[p] * 0.2126 + guideRgb.data[p + 1] * 0.7152 + guideRgb.data[p + 2] * 0.0722) / 255
  }
  const meanI = boxBlurField(guide, width, height, r)
  const meanP = boxBlurField(src, width, height, r)
  const ii = new Float32Array(total)
  const ip = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    ii[i] = guide[i] * guide[i]
    ip[i] = guide[i] * src[i]
  }
  const meanII = boxBlurField(ii, width, height, r)
  const meanIP = boxBlurField(ip, width, height, r)
  const a = new Float32Array(total)
  const b = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    const covIP = meanIP[i] - meanI[i] * meanP[i]
    const varI = meanII[i] - meanI[i] * meanI[i]
    a[i] = covIP / (varI + e)
    b[i] = meanP[i] - a[i] * meanI[i]
  }
  const meanA = boxBlurField(a, width, height, r)
  const meanB = boxBlurField(b, width, height, r)
  const out = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    out[i] = clamp01(meanA[i] * guide[i] + meanB[i])
  }
  return out
}

/**
 * 边界约束调和填充：把 `values` 在 `mask > 0` 区域内用 Dirichlet 边界（掩码外相邻已知值）平滑插值。
 * 先做多尺度 push-pull 初始化，再迭代 Jacobi 抛光，保证边界连续无台阶。
 *
 * @param {Float32Array} values 初始值（掩码外为已知边界）
 * @param {Uint8Array|Float32Array} mask 0=已知，>0=待填充
 * @returns {Float32Array}
 */
export function harmonicFillMasked(values, mask, width, height, iterations = 24) {
  const total = width * height
  const out = new Float32Array(values)
  const wM1 = width - 1
  const hM1 = height - 1
  // 多尺度 push-pull 初始化：逐级降采样已知区域均值，再逐级上采样填洞
  const levels = []
  let curW = width
  let curH = height
  let curVal = new Float32Array(out)
  let curKnown = new Float32Array(total)
  for (let i = 0; i < total; i += 1) curKnown[i] = mask[i] > 0 ? 0 : 1
  levels.push({ w: curW, h: curH, val: curVal, known: curKnown })
  while (curW > 4 && curH > 4 && levels.length < 8) {
    const nw = Math.max(1, curW >> 1)
    const nh = Math.max(1, curH >> 1)
    const nVal = new Float32Array(nw * nh)
    const nKnown = new Float32Array(nw * nh)
    for (let y = 0; y < nh; y += 1) {
      for (let x = 0; x < nw; x += 1) {
        let sv = 0
        let sk = 0
        for (let oy = 0; oy < 2; oy += 1) {
          const sy = Math.min(curH - 1, y * 2 + oy)
          for (let ox = 0; ox < 2; ox += 1) {
            const sx = Math.min(curW - 1, x * 2 + ox)
            const k = curKnown[sy * curW + sx]
            if (k > 0) {
              sv += curVal[sy * curW + sx] * k
              sk += k
            }
          }
        }
        if (sk > 0) {
          nVal[y * nw + x] = sv / sk
          nKnown[y * nw + x] = 1
        }
      }
    }
    levels.push({ w: nw, h: nh, val: nVal, known: nKnown })
    curW = nw
    curH = nh
    curVal = nVal
    curKnown = nKnown
  }
  // 顶层若无已知值用 0 兜底
  const top = levels[levels.length - 1]
  for (let i = 0; i < top.val.length; i += 1) {
    if (top.known[i] <= 0) top.val[i] = 0
  }
  // 逐级上采样：未知像素取父级双线性
  for (let l = levels.length - 2; l >= 0; l -= 1) {
    const lv = levels[l]
    const parent = levels[l + 1]
    for (let y = 0; y < lv.h; y += 1) {
      const py = clamp((y + 0.5) / 2 - 0.5, 0, parent.h - 1)
      const y0 = py | 0
      const y1 = Math.min(parent.h - 1, y0 + 1)
      const wy = py - y0
      for (let x = 0; x < lv.w; x += 1) {
        const idx = y * lv.w + x
        if (lv.known[idx] > 0) continue
        const px = clamp((x + 0.5) / 2 - 0.5, 0, parent.w - 1)
        const x0 = px | 0
        const x1 = Math.min(parent.w - 1, x0 + 1)
        const wx = px - x0
        const a = parent.val[y0 * parent.w + x0] * (1 - wx) + parent.val[y0 * parent.w + x1] * wx
        const b = parent.val[y1 * parent.w + x0] * (1 - wx) + parent.val[y1 * parent.w + x1] * wx
        lv.val[idx] = a * (1 - wy) + b * wy
      }
    }
  }
  for (let i = 0; i < total; i += 1) {
    if (mask[i] > 0) out[i] = levels[0].val[i]
  }
  // Jacobi 抛光：掩码内像素取四邻均值，边界外已知值固定
  const tmp = new Float32Array(total)
  for (let it = 0; it < iterations; it += 1) {
    for (let y = 0; y < height; y += 1) {
      const row = y * width
      for (let x = 0; x < width; x += 1) {
        const idx = row + x
        if (mask[idx] <= 0) {
          tmp[idx] = out[idx]
          continue
        }
        const xl = x > 0 ? x - 1 : x
        const xr = x < wM1 ? x + 1 : x
        const yu = y > 0 ? y - 1 : y
        const yd = y < hM1 ? y + 1 : y
        tmp[idx] = (out[row + xl] + out[row + xr] + out[yu * width + x] + out[yd * width + x]) * 0.25
      }
    }
    out.set(tmp)
  }
  return out
}

/**
 * 通用分层覆盖率：掩码外前景层不透明（1），掩码内按前景/背景深度分离度得到二值前/背景，
 * 再用 RGB 引导滤波做软抠图（颜色感知边缘 alpha），不依赖任何显著性 / 物体先验。
 */
export function computeLayerCoverage(image, fgDepth, bgDepth, mask, width, height) {
  const total = width * height
  const binary = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    if (mask[i] <= 0) {
      binary[i] = 1
      continue
    }
    binary[i] = bgDepth[i] - fgDepth[i] > 0.06 ? 1 : 0
  }
  const radius = Math.max(2, Math.min(8, Math.round(Math.min(width, height) / 160)))
  return guidedFilterAlpha(image, binary, width, height, radius, 0.01)
}

/** 鲁棒中位数（Float32Array 拷贝排序）。 */
function medianOf(arr, count) {
  if (count <= 0) return 0
  const copy = new Float32Array(count)
  for (let i = 0; i < count; i += 1) copy[i] = arr[i]
  copy.sort()
  const mid = count >> 1
  return count % 2 === 1 ? copy[mid] : (copy[mid - 1] + copy[mid]) * 0.5
}

/**
 * 将补全背景的估深鲁棒仿射对齐到原图深度坐标系，并做边界约束校正：
 * 1. 掩码外使用原前景深度场；
 * 2. 掩码内用鲁棒（中位数截距）仿射映射后的补全深度；
 * 3. 在掩码边界求残差 `fgDepth - aligned`，用调和插值把校正量铺进掩码内部，保证边界连续无台阶；
 * 4. 强制物理可见性不变量 `bgDepth >= fgDepth`（被遮挡背景不得比遮挡它的前景更近）。
 *
 * @param {Float32Array} fgDepth
 * @param {Float32Array} rawBgDepth
 * @param {Uint8Array} mask 0=保留原深度，>0=补全区域
 * @param {number} width
 * @param {number} height
 */
export function alignBackgroundDepthCore(fgDepth, rawBgDepth, mask, width, height) {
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
      scale = clamp(covXY / varX, 0.25, 4)
    }
    const residuals = new Float32Array(count)
    let rIdx = 0
    for (let i = 0; i < total; i += 1) {
      if (mask[i] > 0) continue
      const x = rawBgDepth[i]
      const y = fgDepth[i]
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      residuals[rIdx] = y - scale * x
      rIdx += 1
    }
    shift = medianOf(residuals, rIdx)
  }

  const aligned = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    const v = rawBgDepth[i] * scale + shift
    aligned[i] = Number.isFinite(v) ? clamp(v, 0, 1) : fgDepth[i]
  }

  // 边界残差：掩码外 1px 环上 fgDepth - aligned，作为 Dirichlet 边界；掩码内做调和插值
  const delta = new Float32Array(total)
  const boundary = new Uint8Array(total)
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    for (let x = 0; x < width; x += 1) {
      const idx = row + x
      if (mask[idx] > 0) continue
      let adjacentMask = false
      if (x > 0 && mask[idx - 1] > 0) adjacentMask = true
      else if (x < width - 1 && mask[idx + 1] > 0) adjacentMask = true
      else if (y > 0 && mask[idx - width] > 0) adjacentMask = true
      else if (y < height - 1 && mask[idx + width] > 0) adjacentMask = true
      if (adjacentMask) {
        delta[idx] = fgDepth[idx] - aligned[idx]
        boundary[idx] = 1
      }
    }
  }
  // 掩码内部初始残差 0（由 harmonicFillMasked 从边界扩散）
  const filledDelta = harmonicFillMasked(delta, mask, width, height, 24)
  for (let i = 0; i < total; i += 1) {
    if (mask[i] > 0) {
      out[i] = clamp(aligned[i] + filledDelta[i], 0, 1)
    } else {
      out[i] = clamp(fgDepth[i], 0, 1)
    }
  }
  // 可见性不变量：被遮挡背景不得比遮挡它的前景更近
  for (let i = 0; i < total; i += 1) {
    if (mask[i] > 0) {
      const f = clamp(fgDepth[i], 0, 1)
      if (out[i] < f) out[i] = f
    }
  }
  void boundary
  return out
}

/**
 * 由“前景深度 vs 补全背景深度”的分离度生成通用软覆盖率 alpha（0..1）。
 * 掩码外前景层为不透明（1）；掩码内按深度分离度平滑过渡，主体边缘 alpha→1、背景侧 alpha→0。
 */
export function coverageAlphaFromDepth(fgDepth, bgDepth, mask, width, height, softness = 0.12) {
  const total = width * height
  const out = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    if (mask[i] <= 0) {
      out[i] = 1
      continue
    }
    const sep = bgDepth[i] - fgDepth[i]
    out[i] = clamp01(sep / Math.max(softness, 1e-4))
  }
  return out
}

/**
 * 显著性 matte 与深度覆盖率的融合（场景无关的双线索规则）：
 *  - matte 是主体轮廓的权威表达（发丝 / 半透明 / 高光边缘）；
 *  - 在主体轮廓附近 `bloatGuardPx` 内抑制深度覆盖率，避免单目深度发胖把背景焊成前景塑料壳；
 *  - 远离主体的非主体近景物体（柱子 / 栏杆 / 建筑边）继续由深度覆盖率接管。
 *
 * @param {Float32Array} matte 软 matte（0..1）
 * @param {Float32Array} depthCoverage 深度分离度覆盖率（0..1）
 * @param {number} width
 * @param {number} height
 * @param {{bloatGuardPx?: number}} [options]
 */
export function fuseForegroundMatte(matte, depthCoverage, width, height, options = {}) {
  const total = width * height
  const guard = Number.isFinite(options.bloatGuardPx)
    ? Math.max(1, Math.round(options.bloatGuardPx))
    : Math.max(6, Math.round(Math.min(width, height) / 48))
  const subject = new Uint8Array(total)
  let hasSubject = false
  for (let i = 0; i < total; i += 1) {
    if (matte && matte[i] > 0.02) {
      subject[i] = 1
      hasSubject = true
    }
  }
  const dist = hasSubject ? distanceTransform(subject, width, height) : null
  const out = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    const m = matte ? clamp01(matte[i]) : 0
    if (m >= 0.02) {
      out[i] = m
    } else if (dist && dist[i] <= guard) {
      out[i] = 0
    } else {
      out[i] = clamp01(depthCoverage ? depthCoverage[i] : 0)
    }
  }
  return out
}

/**
 * 前景补全掩码（整块前景 + 小抗锯齿余量，场景无关）：
 *  - 前景 = 显著性 matte（>0.5）∪ 深度前景（明显近于大尺度背景深度面的像素，覆盖非主体物体）；
 *  - 圆形膨胀仅留 `marginPx`（默认 2–5px）抗锯齿余量，不再全向外扩最大位移，
 *    让 LaMa 在真实背景上下文里补全被前景遮挡的区域，避免大面积背景幻觉。
 *
 * @param {Float32Array|null} matte
 * @param {Float32Array} depth 精修后深度（0=近，1=远）
 * @param {number} width
 * @param {number} height
 * @param {{marginPx?: number, foregroundThreshold?: number, surfaceRadius?: number}} [options]
 * @returns {Uint8Array} 0/255
 */
export function computeForegroundInpaintMask(matte, depth, width, height, options = {}) {
  const total = width * height
  const tau = Number.isFinite(options.foregroundThreshold) ? options.foregroundThreshold : 0.1
  const surfaceRadius = Number.isFinite(options.surfaceRadius)
    ? Math.max(1, Math.round(options.surfaceRadius))
    : clamp(Math.round(Math.min(width, height) / 4), 8, 256)
  const bgSurface = estimateBackgroundDepth(depth, width, height, surfaceRadius)
  const core = new Uint8Array(total)
  let anyCore = false
  for (let i = 0; i < total; i += 1) {
    const salient = Boolean(matte) && matte[i] > 0.5
    const nearDepth = bgSurface[i] - depth[i] > tau
    if (salient || nearDepth) {
      core[i] = 1
      anyCore = true
    }
  }
  const margin = Number.isFinite(options.marginPx)
    ? Math.max(1, Math.round(options.marginPx))
    : Math.max(2, Math.min(5, Math.round(Math.min(width, height) / 240) + 2))
  if (!anyCore) return new Uint8Array(total)
  const dist = distanceTransform(core, width, height)
  const out = new Uint8Array(total)
  for (let i = 0; i < total; i += 1) {
    if (dist[i] <= margin) out[i] = 255
  }
  return out
}

/**
 * 场景视差质量评估（用于自动降幅 / 质量门控）：
 *  - `cliffRatio`：深度断崖像素占比（复杂度）；
 *  - `matteCoverage`：主体 matte 覆盖率（过低表示无主体先验，过高表示缺少背景上下文）；
 *  - 返回 `level` 与建议最大幅度 `recommendedAmplitudePct`。
 */
export function assessParallaxQuality(matte, depth, width, height) {
  const total = width * height
  const wM1 = width - 1
  const hM1 = height - 1
  let cliffs = 0
  for (let y = 0; y < height; y += 1) {
    const row = y * width
    const y0 = y > 0 ? y - 1 : 0
    const y1 = y < hM1 ? y + 1 : hM1
    for (let x = 0; x < width; x += 1) {
      const d = depth[row + x]
      const x0 = x > 0 ? x - 1 : 0
      const x1 = x < wM1 ? x + 1 : wM1
      let lo = d
      let hi = d
      for (let ny = y0; ny <= y1; ny += 1) {
        const nRow = ny * width
        for (let nx = x0; nx <= x1; nx += 1) {
          const nd = depth[nRow + nx]
          if (nd < lo) lo = nd
          if (nd > hi) hi = nd
        }
      }
      if (hi - lo > 0.08) cliffs += 1
    }
  }
  let matteCount = 0
  if (matte) {
    for (let i = 0; i < total; i += 1) {
      if (matte[i] > 0.5) matteCount += 1
    }
  }
  const cliffRatio = cliffs / Math.max(1, total)
  const matteCoverage = matteCount / Math.max(1, total)
  let level = 'good'
  if (cliffRatio > 0.22 || matteCoverage > 0.72 || (matteCoverage < 0.005 && cliffRatio > 0.12)) {
    level = 'poor'
  } else if (cliffRatio > 0.12 || matteCoverage < 0.01 || matteCoverage > 0.55) {
    level = 'fair'
  }
  const recommendedAmplitudePct = level === 'poor' ? 1.0 : level === 'fair' ? 1.4 : 1.8
  return { level, cliffRatio, matteCoverage, recommendedAmplitudePct }
}
