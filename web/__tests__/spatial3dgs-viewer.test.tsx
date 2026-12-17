import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockSetInteractionMode = vi.fn()
const mockReset = vi.fn()
const mockMountSpatial3dgs = vi.fn()
const mockSaveMesh3dPreview = vi.fn()
const mockResourceFetch = vi.fn()

vi.mock('../api.js', () => ({
  resourceFetch: (...args: unknown[]) => mockResourceFetch(...args),
}))

vi.mock('../query/useMesh3dJobs.ts', () => ({
  saveMesh3dPreview: (...args: unknown[]) => mockSaveMesh3dPreview(...args),
}))

vi.mock('../studio/stage/spatial3dgs-renderer.js', () => ({
  mountSpatial3dgs: (...args: unknown[]) => mockMountSpatial3dgs(...args),
}))

import { fallbackTranslate } from '../i18n.js'
import { buildLineage } from '../logic/lineage.js'
import { parseSpatial3dgsPayload } from '../studio/stage/spatial3dgsParser.js'
import { buildPlayCanvasGsplatData } from '../studio/stage/spatial3dgsWebGPU.js'
import { ImageDock } from '../studio/stage/ImageDock.jsx'
import { Spatial3DGSViewer } from '../studio/stage/Spatial3DGSViewer.jsx'

const t = fallbackTranslate('zh')

describe('Spatial3DGSViewer 与前端接线', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('挂载 .spz 渲染器、保存预览并支持在 2.5D 视差与自由 6DoF 模式间切换', async () => {
    const spzBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]).buffer
    mockResourceFetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => spzBytes,
    })
    mockSaveMesh3dPreview.mockResolvedValue({ ok: true })
    mockMountSpatial3dgs.mockImplementation(async (_host, _bytes, opts: any) => {
      opts?.onPreview?.('data:image/png;base64,iVBORw0KGgo=')
      return {
        backend: 'webgpu',
        setInteractionMode: mockSetInteractionMode,
        reset: mockReset,
        getStats: () => ({ splats: 42000, backend: 'webgpu' }),
        dispose: vi.fn(),
      }
    })
    const onPreviewSaved = vi.fn()

    render(
      <Spatial3DGSViewer
        t={t}
        image={{
          path: 'outputs/20261217-000000-gs01/01.spz',
          file: '01.spz',
          url: '/api/file?path=outputs/20261217-000000-gs01/01.spz',
          mediaType: 'spatial3dgs',
          spatial3dgs: { format: 'spz', splats: 42000, bytes: 102400 },
        }}
        onPreviewSaved={onPreviewSaved}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(/3D 高斯视差 · SPZ · WebGPU/)).toBeTruthy()
      expect(screen.getByText(/42,000/)).toBeTruthy()
    })

    expect(mockSaveMesh3dPreview).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'outputs/20261217-000000-gs01/01.spz' }),
    )
    expect(onPreviewSaved).toHaveBeenCalledTimes(1)

    const orbitBtn = screen.getByRole('button', { name: '自由 6DoF 轨道' })
    fireEvent.click(orbitBtn)
    expect(mockSetInteractionMode).toHaveBeenCalledWith('orbit')

    const resetBtn = screen.getByRole('button', { name: '复位' })
    fireEvent.click(resetBtn)
    expect(mockSetInteractionMode).toHaveBeenLastCalledWith('parallax')
    expect(mockReset).toHaveBeenCalledTimes(1)
  })

  it('ImageDock 仅在实验开关开启（传回 onSpatial3dgs）时展示 3DGS 入口按钮', () => {
    const baseProps = {
      t,
      tools: [],
      activeToolId: '',
      editing: false,
      onOpen: vi.fn(),
      onReroll: vi.fn(),
      onUseReference: vi.fn(),
      onOpenWorkshop: vi.fn(),
      onMesh3d: vi.fn(),
    }
    const first = render(<ImageDock {...baseProps} />)
    expect(screen.queryByRole('button', { name: '3D 高斯视差（实验）' })).toBeNull()
    first.unmount()

    const onSpatial3dgs = vi.fn()
    render(<ImageDock {...baseProps} onSpatial3dgs={onSpatial3dgs} />)
    const btn = screen.getByRole('button', { name: '3D 高斯视差（实验）' })
    fireEvent.click(btn)
    expect(onSpatial3dgs).toHaveBeenCalledTimes(1)
  })

  it('版本树 lineage 正确保留 spatial3dgs 媒体类型与父子血统', () => {
    const lineage = buildLineage({
      items: [
        {
          jobId: 'j_root',
          createdAt: '2026-12-17T01:00:00.000Z',
          prompt: 'forest cabin',
          images: [
            {
              file: '01.png',
              path: 'outputs/20261217-010000-j_root/01.png',
              url: '/api/file?path=outputs/20261217-010000-j_root/01.png',
              mediaType: 'image',
              width: 1024,
              height: 1024,
            },
          ],
        },
        {
          jobId: 'j_gs',
          createdAt: '2026-12-17T01:01:00.000Z',
          mediaType: 'spatial3dgs',
          sourceImage: 'outputs/20261217-010000-j_root/01.png',
          rootImage: 'outputs/20261217-010000-j_root/01.png',
          images: [
            {
              file: '01.spz',
              path: 'outputs/20261217-010100-j_gs/01.spz',
              url: '/api/file?path=outputs/20261217-010100-j_gs/01.spz',
              mediaType: 'spatial3dgs',
              spatial3dgs: { format: 'spz', splats: 12000, bytes: 20480 },
            },
          ],
        },
      ],
    })

    expect(lineage.roots).toHaveLength(1)
    const gsNode = lineage.byPath['outputs/20261217-010100-j_gs/01.spz']
    expect(gsNode).toBeTruthy()
    expect(gsNode.mediaType).toBe('spatial3dgs')
    expect(gsNode.kind).toBe('spatial3dgs')
  })

  it('parseSpatial3dgsPayload 正确解包 SPZ v2 与 WebGL2 降级标识展示', async () => {
    // 构造 1 个未经 gzip 的 NGSP v2 载荷（fractionalBits=12, z=-2.0 -> -8192 = 0xffe000）
    const raw = new Uint8Array(16 + 19)
    const dv = new DataView(raw.buffer)
    dv.setUint32(0, 0x5053474e, true)
    dv.setUint32(4, 2, true)
    dv.setUint32(8, 1, true)
    raw[12] = 0
    raw[13] = 12
    const zFixed = -8192
    raw[16 + 6] = zFixed & 0xff
    raw[16 + 7] = (zFixed >> 8) & 0xff
    raw[16 + 8] = (zFixed >> 16) & 0xff
    raw[16 + 9] = 255 // opacity = 1.0
    raw[16 + 16] = 128 // rot xyz ~ 0

    const parsed = await parseSpatial3dgsPayload(raw, 'scene.spz')
    expect(parsed.count).toBe(1)
    expect(parsed.posOpac[2]).toBeCloseTo(-2.0, 2)
    expect(parsed.posOpac[3]).toBeCloseTo(1.0, 3)

    mockResourceFetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => raw.buffer,
    })
    mockMountSpatial3dgs.mockResolvedValue({
      backend: 'webgl2',
      setInteractionMode: mockSetInteractionMode,
      reset: mockReset,
      getStats: () => ({ splats: 1, backend: 'webgl2' }),
      dispose: vi.fn(),
    })

    render(
      <Spatial3DGSViewer
        t={t}
        image={{
          path: 'outputs/20261217-000000-gs02/01.spz',
          file: '01.spz',
          url: '/api/file?path=outputs/20261217-000000-gs02/01.spz',
          previewUrl: '/api/file?path=outputs/20261217-000000-gs02/preview.png',
          mediaType: 'spatial3dgs',
          spatial3dgs: { format: 'spz', splats: 1, bytes: raw.length },
        }}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText(/3D 高斯视差 · SPZ · WebGL2 降级/)).toBeTruthy()
    })
  })

  it('buildPlayCanvasGsplatData 正确将解包数组组装为激活态 PlayCanvas GSplatData', () => {
    const gsplatData = buildPlayCanvasGsplatData({
      count: 1,
      posOpac: new Float32Array([0.5, -0.25, -2.5, 0.85]),
      quats: new Float32Array([0.1, 0.2, 0.3, 0.92736185]), // (x, y, z, w)
      scales: new Float32Array([0.02, 0.04, 0.08, 0]),
      colors: new Float32Array([0.8, 0.4, 0.2, 1.0]),
    })

    expect(gsplatData.numSplats).toBe(1)
    expect(gsplatData.activated).toBe(true)
    expect(gsplatData.shBands).toBe(0)
    expect(gsplatData.getProp('rot_0')?.[0]).toBeCloseTo(0.92736185, 5)
    expect(gsplatData.getProp('rot_1')?.[0]).toBeCloseTo(0.1, 5)
    expect(gsplatData.getProp('opacity')?.[0]).toBeCloseTo(0.85, 5)
    expect(gsplatData.getProp('scale_2')?.[0]).toBeCloseTo(0.08, 5)

    const p: any = { x: 0, y: 0, z: 0 }
    const r: any = {
      set(x: number, y: number, z: number, w: number) {
        this.x = x
        this.y = y
        this.z = z
        this.w = w
      },
    }
    const s: any = {
      set(x: number, y: number, z: number) {
        this.x = x
        this.y = y
        this.z = z
      },
    }
    const c: any = {
      set(x: number, y: number, z: number, w: number) {
        this.x = x
        this.y = y
        this.z = z
        this.w = w
      },
    }
    const iter = gsplatData.createIter(p, r, s, c)
    iter.read(0)
    expect(p.z).toBeCloseTo(-2.5, 5)
    expect(r.w).toBeCloseTo(0.92736185, 5)
    expect(s.z).toBeCloseTo(0.08, 5)
    expect(c.x).toBeCloseTo(0.8, 5)
    expect(c.y).toBeCloseTo(0.4, 5)
    expect(c.z).toBeCloseTo(0.2, 5)
    expect(c.w).toBeCloseTo(0.85, 5)

    expect(() => buildPlayCanvasGsplatData({ count: 0 })).toThrow('Empty 3DGS payload')
  })
})
