/**
 * 物理动态打光（M4.2e-3 / M4.2g）的 CPU 基准与全分辨率兜底实现。
 *
 * 与 WebGPU 管线共用同一套光学语义：
 *  - 相机空间深度（表面 `-depth * 0.55`，光源在前方 `+lightZ * 0.55`）；
 *  - 线性空间 Cook-Torrance GGX 微表面高光 + 软包覆漫反射 + 原图高频微凹凸（Detail Bump）；
 *  - 轻量屏幕空间投射阴影 + 天空保护 + 自发光区域保护 + 柔和 Filmic 色调映射。
 *
 * 当浏览器支持 WebGPU 时，预览与全分辨率落盘优先走 `relightWebGPU.js`；
 * 无 WebGPU 或运行在 Node 单测环境时由本实现无缝接管。
 */

import { normalPixelsFromDepth, resizeDepth } from './depthFx.js'

const Z_SCALE = 0.55
const INV_255 = 1 / 255
const INV_127_5 = 1 / 127.5

// 编译期静态 sRGB ↔ Linear 查表，消灭热循环内百万次 Math.pow
const SRGB_TO_LIN_LUT = new Float32Array(256)
for (let i = 0; i < 256; i += 1) {
  SRGB_TO_LIN_LUT[i] = Math.pow(i / 255, 2.2)
}
const LIN_LUT_MAX = 4095
const LIN_TO_SRGB_LUT = new Uint8Array(4096)
for (let i = 0; i <= LIN_LUT_MAX; i += 1) {
  LIN_TO_SRGB_LUT[i] = Math.round(Math.pow(i / LIN_LUT_MAX, 1 / 2.2) * 255)
}

const clamp01 = (value) => {
  const n = Number(value)
  return n > 0 ? (n < 1 ? n : 1) : 0
}
const mix = (a, b, t) => {
  const ct = t > 0 ? (t < 1 ? t : 1) : 0
  return a + (b - a) * ct
}
const smoothstepFast = (edge0, invSpan, value) => {
  let t = (value - edge0) * invSpan
  if (t <= 0) return 0
  if (t >= 1) return 1
  return t * t * (3 - 2 * t)
}
const srgbToLin = (v) => Math.pow(v > 0 ? v : 0, 2.2)

function linToSrgbByte(lin) {
  if (lin <= 0) return 0
  const mapped = lin <= 0.82 ? lin : 0.82 + (lin - 0.82) / (1 + (lin - 0.82) * 1.45)
  if (mapped >= 1) return 255
  return LIN_TO_SRGB_LUT[(mapped * LIN_LUT_MAX + 0.5) | 0]
}

function hexColor(value) {
  const text = typeof value === 'string' ? value.trim().replace(/^#/, '') : ''
  const full = text.length === 3 ? text.split('').map((ch) => ch + ch).join('') : text
  if (!/^[0-9a-f]{6}$/i.test(full)) return { r: 1, g: 1, b: 1 }
  return {
    r: Number.parseInt(full.slice(0, 2), 16) / 255,
    g: Number.parseInt(full.slice(2, 4), 16) / 255,
    b: Number.parseInt(full.slice(4, 6), 16) / 255,
  }
}

/**
 * 计算单张图的物理重打光（CPU 路径，零分配标量热循环 + 静态 Gamma LUT）。
 *
 * @param {{width:number,height:number,data:ArrayLike<number>}} image
 * @param {{width:number,height:number,data:Float32Array}} depth
 * @param {object} [options]
 */
export function applyPhysicalRelight(image, depth, options = {}) {
  if (!image?.data || !image.width || !image.height || !depth?.data) return null
  const width = Number(image.width)
  const height = Number(image.height)
  const field = depth.width === width && depth.height === height
    ? depth
    : resizeDepth(depth, width, height)
  if (!field) return null
  const normalMap = options.normal?.data ? options.normal : normalPixelsFromDepth(field)
  const lightX = clamp01(options.lightX ?? 0.42)
  const lightY = clamp01(options.lightY ?? 0.3)
  const lightZ = Math.max(0.08, Math.min(1.2, Number(options.lightZ ?? 0.42)))
  const intensity = Math.max(0, Number(options.intensity ?? 1.35))
  const ambient = clamp01(options.ambient ?? 0.32)
  const rim = Math.max(0, Number(options.rim ?? 0.7))
  const shadowStrength = clamp01(options.shadow ?? 0.85)
  const spotFocus = clamp01(options.spot ?? 0)
  const spotRadius = spotFocus > 0.01 ? mix(1.25, 0.24, spotFocus) : 0
  const spotInner = spotRadius * 0.45
  const invSpotSpan = spotRadius > 0.01 ? 1 / Math.max(1e-6, spotRadius - spotInner) : 0
  const detailBump = clamp01(options.detailBump ?? 0.28)
  const color = hexColor(options.color || '#FFF4E0')
  const keyLinR = srgbToLin(color.r)
  const keyLinG = srgbToLin(color.g)
  const keyLinB = srgbToLin(color.b)
  const source = image.data
  const albedo = options.albedo?.data ? options.albedo : null
  const albedoData = albedo?.data || null
  const albedoW = albedo?.width || 0
  const albedoH = albedo?.height || 0
  const roughMap = options.roughness?.data ? options.roughness : null
  const roughData = roughMap?.data || null
  const roughW = roughMap?.width || 0
  const roughH = roughMap?.height || 0
  const metalMap = options.metallic?.data ? options.metallic : null
  const metalData = metalMap?.data || null
  const metalW = metalMap?.width || 0
  const metalH = metalMap?.height || 0
  const normData = normalMap?.data || null
  const normW = normalMap?.width || 0
  const normH = normalMap?.height || 0
  const fieldData = field.data

  const out = new Uint8ClampedArray(width * height * 4)
  const hasPbrNormal = options.hasPbrNormal === true
  const specScale = hasPbrNormal || metalData || roughData ? 1 : 0.5
  const rimScale = hasPbrNormal ? 0.9 : 0.45
  const bumpBase = detailBump * (hasPbrNormal ? 0.25 : 1)
  const spanPx = Math.max(1, Math.round(Math.min(width, height) / 256))
  const aspect = width / Math.max(1, height)
  const perceptualAmbient = Math.pow(ambient, 1.6)
  const invWm1 = 1 / Math.max(1, width - 1)
  const invHm1 = 1 / Math.max(1, height - 1)
  const wM1 = width - 1
  const hM1 = height - 1
  const targetZ = lightZ * Z_SCALE

  const lumBuf = albedoData || source
  const lumW = albedoData ? albedoW : width
  const lumH = albedoData ? albedoH : height
  const lumWm1 = lumW - 1
  const lumHm1 = lumH - 1
  const useShadow = shadowStrength > 0.001
  const useBump = bumpBase > 0.001

  for (let y = 0; y < height; y += 1) {
    const py = y * invHm1
    const rowOff = y * width
    const yUp = y - spanPx > 0 ? y - spanPx : 0
    const yDn = y + spanPx < hM1 ? y + spanPx : hM1
    const rowUp = yUp * width
    const rowDn = yDn * width
    const lyUp = (y > 0 ? y - 1 : 0) < lumHm1 ? (y > 0 ? y - 1 : 0) : lumHm1
    const lyDn = (y < hM1 ? y + 1 : hM1) < lumHm1 ? (y < hM1 ? y + 1 : hM1) : lumHm1
    const lyCur = y < lumHm1 ? y : lumHm1
    const nyRow = normData ? (y < normH ? y : normH - 1) * normW : 0
    const ayRow = albedoData ? (y < albedoH ? y : albedoH - 1) * albedoW : 0
    const ryRow = roughData ? (y < roughH ? y : roughH - 1) * roughW : 0
    const myRow = metalData ? (y < metalH ? y : metalH - 1) * metalW : 0

    for (let x = 0; x < width; x += 1) {
      const px = x * invWm1
      const index = (rowOff + x) * 4
      const srByte = source[index]
      const sgByte = source[index + 1]
      const sbByte = source[index + 2]
      const sr = srByte * INV_255
      const sg = sgByte * INV_255
      const sb = sbByte * INV_255

      let ar
      let ag
      let ab
      if (albedoData) {
        const ai = (ayRow + (x < albedoW ? x : albedoW - 1)) * 4
        ar = SRGB_TO_LIN_LUT[albedoData[ai]]
        ag = SRGB_TO_LIN_LUT[albedoData[ai + 1]]
        ab = SRGB_TO_LIN_LUT[albedoData[ai + 2]]
      } else {
        ar = SRGB_TO_LIN_LUT[srByte]
        ag = SRGB_TO_LIN_LUT[sgByte]
        ab = SRGB_TO_LIN_LUT[sbByte]
      }

      let depthValue = fieldData[rowOff + x]
      if (depthValue < 0) depthValue = 0
      else if (depthValue > 1) depthValue = 1

      const xL = x - spanPx > 0 ? x - spanPx : 0
      const xR = x + spanPx < wM1 ? x + spanPx : wM1
      let dL = fieldData[rowOff + xL]; if (dL < 0) dL = 0; else if (dL > 1) dL = 1
      let dR = fieldData[rowOff + xR]; if (dR < 0) dR = 0; else if (dR > 1) dR = 1
      let dU = fieldData[rowUp + x]; if (dU < 0) dU = 0; else if (dU > 1) dU = 1
      let dD = fieldData[rowDn + x]; if (dD < 0) dD = 0; else if (dD > 1) dD = 1
      const gX = dR > dL ? dR - dL : dL - dR
      const gY = dD > dU ? dD - dU : dU - dD
      const depthGrad = gX > gY ? gX : gY
      const cliff = smoothstepFast(0.08, 6.25, depthGrad)

      let nx = 0
      let ny = 0
      let nz = 1
      if (normData) {
        const ni = (nyRow + (x < normW ? x : normW - 1)) * 4
        const rx = normData[ni] * INV_127_5 - 1
        const ry = normData[ni + 1] * INV_127_5 - 1
        const rzRaw = normData[ni + 2] * INV_127_5 - 1
        const rz = rzRaw > 0.05 ? rzRaw : 0.05
        const nLen = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1
        nx = rx / nLen
        ny = ry / nLen
        nz = rz / nLen
      }
      if (!hasPbrNormal && cliff > 0) {
        const cMix = cliff * 0.55
        const invMix = 1 - cMix
        const rx = nx * invMix
        const ry = ny * invMix
        const rz = nz * invMix + cMix
        const nLen = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1
        nx = rx / nLen
        ny = ry / nLen
        nz = rz / nLen
      }
      const bumpAmp = useBump ? bumpBase * (1 - cliff * 0.9) : 0
      if (bumpAmp > 0.001) {
        const lxL = (x > 0 ? x - 1 : 0) < lumWm1 ? (x > 0 ? x - 1 : 0) : lumWm1
        const lxR = (x < wM1 ? x + 1 : wM1) < lumWm1 ? (x < wM1 ? x + 1 : wM1) : lumWm1
        const lxC = x < lumWm1 ? x : lumWm1
        const iL = (lyCur * lumW + lxL) * 4
        const iR = (lyCur * lumW + lxR) * 4
        const iU = (lyUp * lumW + lxC) * 4
        const iD = (lyDn * lumW + lxC) * 4
        const lumL = (lumBuf[iL] * 0.2126 + lumBuf[iL + 1] * 0.7152 + lumBuf[iL + 2] * 0.0722) * INV_255
        const lumR = (lumBuf[iR] * 0.2126 + lumBuf[iR + 1] * 0.7152 + lumBuf[iR + 2] * 0.0722) * INV_255
        const lumU = (lumBuf[iU] * 0.2126 + lumBuf[iU + 1] * 0.7152 + lumBuf[iU + 2] * 0.0722) * INV_255
        const lumD = (lumBuf[iD] * 0.2126 + lumBuf[iD + 1] * 0.7152 + lumBuf[iD + 2] * 0.0722) * INV_255
        const scale = bumpAmp * 1.8
        const rx = nx - (lumR - lumL) * scale
        const ry = ny + (lumD - lumU) * scale
        const rz = nz > 0.12 ? nz : 0.12
        const nLen = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1
        nx = rx / nLen
        ny = ry / nLen
        nz = rz / nLen
      }

      let roughness = 0.55
      if (roughData) {
        const ri = (ryRow + (x < roughW ? x : roughW - 1)) * 4
        const rv = (roughData[ri] * 0.2126 + roughData[ri + 1] * 0.7152 + roughData[ri + 2] * 0.0722) * INV_255
        roughness = rv < 0.08 ? 0.08 : rv > 0.96 ? 0.96 : rv
      }
      let metallic = 0
      if (metalData) {
        const mi = (myRow + (x < metalW ? x : metalW - 1)) * 4
        const mv = (metalData[mi] * 0.2126 + metalData[mi + 1] * 0.7152 + metalData[mi + 2] * 0.0722) * INV_255
        metallic = mv < 0 ? 0 : mv > 1 ? 1 : mv
      }

      const dx = (lightX - px) * aspect
      const dy = -(lightY - py)
      const dz = (lightZ + depthValue) * Z_SCALE
      let dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
      if (dist < 1e-4) dist = 1e-4
      const invDist = 1 / dist
      const lx = dx * invDist
      const ly = dy * invDist
      const lz = dz * invDist
      const hLen = Math.sqrt(lx * lx + ly * ly + (lz + 1) * (lz + 1)) || 1
      const hx = lx / hLen
      const hy = ly / hLen
      const hz = (lz + 1) / hLen

      const distAtten = 1 / (1 + dist * dist * 0.65)
      let spotFactor = 1
      if (spotRadius > 0.01) {
        const sdx = (px - lightX) * aspect
        const sdy = py - lightY
        const radial = Math.sqrt(sdx * sdx + sdy * sdy)
        spotFactor = 1 - smoothstepFast(spotInner, invSpotSpan, radial)
      }

      let shadow = 1
      if (useShadow) {
        const skyFade = 1 - smoothstepFast(0.58, 1 / 0.24, depthValue)
        const dxyX = lightX - px
        const dxyY = lightY - py
        const dist2D = Math.sqrt(dxyX * dxyX + dxyY * dxyY)
        if (skyFade > 0.01 && dist2D > 0.004) {
          const stepScale = (dist2D < 0.14 ? dist2D : 0.14) / dist2D
          const startZ = -depthValue * Z_SCALE
          const deltaZ = targetZ - startZ
          const slopeBias = 0.015 + (1 - (nz > 0 ? nz : 0)) * 0.018
          let vis = 1
          for (let i = 1; i <= 14; i += 1) {
            const frac = (i - 0.5) * (1 / 14)
            const t = frac * stepScale
            const su = px + dxyX * t
            const sv = py + dxyY * t
            if (su < 0 || su > 1 || sv < 0 || sv > 1) break
            const rayZ = startZ + deltaZ * t
            const sx = su * wM1
            const sy = sv * hM1
            const x0 = sx | 0
            const y0 = sy | 0
            const x1 = x0 < wM1 ? x0 + 1 : wM1
            const y1 = y0 < hM1 ? y0 + 1 : hM1
            const wx = sx - x0
            const wy = sy - y0
            const r0 = y0 * width
            const r1 = y1 * width
            const d0 = fieldData[r0 + x0] * (1 - wx) + fieldData[r0 + x1] * wx
            const d1 = fieldData[r1 + x0] * (1 - wx) + fieldData[r1 + x1] * wx
            let sampled = d0 * (1 - wy) + d1 * wy
            if (sampled < 0) sampled = 0
            else if (sampled > 1) sampled = 1
            const pen = -sampled * Z_SCALE - rayZ
            if (pen > slopeBias && pen < 0.095) {
              const edgeFade = 1 - smoothstepFast(0.0475, 1 / 0.0475, pen)
              const occ = smoothstepFast(slopeBias, 40, pen) * edgeFade
              const cand = 1 - occ * (0.82 - 0.52 * frac)
              if (cand < vis) vis = cand
            }
          }
          const clampedVis = vis < 0.22 ? 0.22 : vis > 1 ? 1 : vis
          shadow = 1 + (clampedVis - 1) * (shadowStrength * skyFade)
        }
      }

      const rawNdl = nx * lx + ny * ly + nz * lz
      let ndl = (rawNdl + 0.2) * (1 / 1.2)
      if (ndl < 0) ndl = 0
      else if (ndl > 1) ndl = 1
      const ndv = nz > 0.05 ? nz : 0.05
      const rawNdh = nx * hx + ny * hy + nz * hz
      const ndh = rawNdh > 0 ? rawNdh : 0
      const hdv = hz > 0 ? hz : 0
      const oneMinusHdv = hdv < 1 ? 1 - hdv : 0
      const omh2 = oneMinusHdv * oneMinusHdv
      const fresnelWeight = omh2 * omh2 * oneMinusHdv
      const f0r = 0.04 + (ar - 0.04) * metallic
      const f0g = 0.04 + (ag - 0.04) * metallic
      const f0b = 0.04 + (ab - 0.04) * metallic
      const fr = f0r + (1 - f0r) * fresnelWeight
      const fg = f0g + (1 - f0g) * fresnelWeight
      const fb = f0b + (1 - f0b) * fresnelWeight

      const a = roughness * roughness
      const a2 = a * a
      const ggxDenom = ndh * ndh * (a2 - 1) + 1
      const ggx = a2 / Math.max(Math.PI * ggxDenom * ggxDenom, 1e-5)
      const rPlus1 = roughness + 1
      const k = (rPlus1 * rPlus1) * 0.125
      const ndlGeo = rawNdl > 0.05 ? rawNdl : 0.05
      const smith = (ndv / (ndv * (1 - k) + k)) * (ndlGeo / (ndlGeo * (1 - k) + k))
      const ndlPos = rawNdl > 0 ? rawNdl : 0
      const denomSpec = 4 * ndv * (rawNdl > 0.08 ? rawNdl : 0.08)
      const specTerm = (ggx * smith) / (denomSpec > 0.08 ? denomSpec : 0.08) * ndlPos * specScale

      const keyGain = intensity * distAtten * spotFactor * shadow
      const invMetal = 1 - metallic
      const kDr = (1 - fr) * invMetal
      const kDg = (1 - fg) * invMetal
      const kDb = (1 - fb) * invMetal

      const lightLen2D = Math.sqrt(lx * lx + ly * ly) || 1
      const normLen2D = Math.sqrt(nx * nx + ny * ny)
      let rimAlign = 0.5
      if (normLen2D > 1e-4) {
        const ra = ((nx / normLen2D) * (lx / lightLen2D) + (ny / normLen2D) * (ly / lightLen2D)) * 0.5 + 0.5
        rimAlign = ra < 0 ? 0 : ra > 1 ? 1 : ra
      }
      const rimBase = 1 - (nz > 0 ? nz : 0)
      const fresnelRim = rimBase * rimBase * Math.sqrt(rimBase) * (1 - cliff * 0.9)
      const rimAmount = rim * rimScale * fresnelRim * (0.25 + 0.75 * rimAlign) * (0.45 + 0.55 * shadow)

      const ambientTerm = perceptualAmbient * (0.9 + depthValue * 0.15)
      const srcLum = sr * 0.2126 + sg * 0.7152 + sb * 0.0722
      const srcMax = sr > sg ? (sr > sb ? sr : sb) : (sg > sb ? sg : sb)
      const srcMin = sr < sg ? (sr < sb ? sr : sb) : (sg < sb ? sg : sb)
      const srcSat = (srcMax - srcMin) / (srcMax > 1e-4 ? srcMax : 1e-4)
      const emissiveMask = smoothstepFast(0.68, 1 / 0.28, srcLum) * smoothstepFast(0.22, 1 / 0.38, srcSat) * 0.75

      const linR = (kDr * ar * ndl + fr * specTerm) * keyLinR * keyGain
        + ar * (ambientTerm + rimAmount * keyLinR) + SRGB_TO_LIN_LUT[srByte] * emissiveMask
      const linG = (kDg * ag * ndl + fg * specTerm) * keyLinG * keyGain
        + ag * (ambientTerm + rimAmount * keyLinG) + SRGB_TO_LIN_LUT[sgByte] * emissiveMask
      const linB = (kDb * ab * ndl + fb * specTerm) * keyLinB * keyGain
        + ab * (ambientTerm + rimAmount * keyLinB) + SRGB_TO_LIN_LUT[sbByte] * emissiveMask

      out[index] = linToSrgbByte(linR)
      out[index + 1] = linToSrgbByte(linG)
      out[index + 2] = linToSrgbByte(linB)
      out[index + 3] = source[index + 3] ?? 255
    }
  }
  return { width, height, data: out }
}
