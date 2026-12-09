import { describe, expect, it } from 'vitest'
import { MESH3D } from '../../shared/contract.js'
import {
  mesh3dAlphaStateOf,
  mesh3dModelOf,
  mesh3dResolutionOptionsOf,
  mesh3dSubmitGate,
  normalizeMesh3dResolution,
  normalizeMesh3dSeed,
} from '../logic/mesh3dForm.js'

const mini = mesh3dModelOf('hunyuan3d-2mini')
const trellis = mesh3dModelOf('trellis2-4b')

/** 256×256 的最小合法源图：长边必须 ≥ MESH3D.minInputEdge，否则先撞 tooSmall。 */
const EDGE = MESH3D.minInputEdge

function pixelsWith(
  alpha: number[],
  width = EDGE,
): { width: number; height: number; data: Uint8ClampedArray } {
  const height = Math.max(EDGE, Math.ceil(alpha.length / width))
  const total = width * height
  const data = new Uint8ClampedArray(total * 4)
  for (let index = 0; index < total; index += 1) {
    data[index * 4] = 40
    data[index * 4 + 1] = 60
    data[index * 4 + 2] = 80
    // 超出给定序列的像素沿用最后一项，夹具尺寸与长边边界解耦。
    data[index * 4 + 3] = alpha[Math.min(index, alpha.length - 1)]
  }
  return { width, height, data }
}

describe('mesh3dForm 分辨率与种子归一', () => {
  it('reads resolution tiers from the contract, cheapest first', () => {
    expect(mesh3dResolutionOptionsOf(mini)).toEqual([512])
    expect(mesh3dResolutionOptionsOf(trellis)).toEqual([512, 1024])
  })

  it('rejects tiers a model does not publish', () => {
    expect(normalizeMesh3dResolution(1024, mini)).toBe(512)
    expect(normalizeMesh3dResolution(1024, trellis)).toBe(1024)
    expect(normalizeMesh3dResolution('nope', trellis)).toBe(MESH3D.resolution)
  })

  it('keeps a fixed seed only when it is a non-negative integer', () => {
    expect(normalizeMesh3dSeed('')).toBe('')
    expect(normalizeMesh3dSeed('   ')).toBe('')
    expect(normalizeMesh3dSeed('12345')).toBe('12345')
    expect(normalizeMesh3dSeed(-4)).toBe('')
    expect(normalizeMesh3dSeed('3.5')).toBe('')
    expect(normalizeMesh3dSeed(String(MESH3D.seed.max + 500))).toBe(String(MESH3D.seed.max))
  })
})

describe('mesh3dForm 提交门禁', () => {
  const capabilities = { geometry: true, pbr: true, models: [] }

  it('blocks a source with no visible subject even when auto-cutout is on', () => {
    const gate = mesh3dSubmitGate({
      pixels: pixelsWith(new Array(64).fill(0)),
      hasSource: true,
      model: mini,
      capabilities,
      autoCutout: true,
    })
    expect(gate).toEqual({ ok: false, reason: 'alphaEmpty' })
  })

  it('lets a non-transparent image through to the preflight cutout step', () => {
    const gate = mesh3dSubmitGate({
      pixels: pixelsWith(new Array(64).fill(255)),
      hasSource: true,
      model: mini,
      capabilities,
      autoCutout: true,
    })
    expect(gate.ok).toBe(true)
    const strict = mesh3dSubmitGate({
      pixels: pixelsWith(new Array(64).fill(255)),
      hasSource: true,
      model: mini,
      capabilities,
      autoCutout: false,
    })
    expect(strict).toEqual({ ok: false, reason: 'alphaRequired' })
  })

  it('detects a cut-out preview as ready when it has both alpha and foreground', () => {
    const alpha = new Array(64).fill(255)
    alpha[0] = 0
    expect(mesh3dAlphaStateOf(pixelsWith(alpha))).toEqual({
      transparent: true,
      visible: true,
      ok: true,
    })
  })

  it('never bypasses model or size gates when a cutout preview is present', () => {
    const previewSummary = {
      width: EDGE,
      height: EDGE,
      transparent: true,
      visible: true,
      ok: true,
      coverage: 0.4,
    }
    const noPbr = { geometry: true, pbr: false, models: [{ id: 'hunyuan3d-2mini', texture: false }] }
    expect(
      mesh3dSubmitGate({
        pixels: pixelsWith(new Array(64).fill(255)),
        previewSummary,
        hasSource: true,
        model: trellis,
        capabilities: noPbr,
        autoCutout: true,
      }),
    ).toEqual({ ok: false, reason: 'modelUnsupported' })

    expect(
      mesh3dSubmitGate({
        pixels: pixelsWith(new Array(64).fill(255)),
        previewSummary: { ...previewSummary, visible: false, ok: false, coverage: 0 },
        hasSource: true,
        model: mini,
        capabilities,
        autoCutout: true,
      }),
    ).toEqual({ ok: false, reason: 'alphaEmpty' })
  })
})
