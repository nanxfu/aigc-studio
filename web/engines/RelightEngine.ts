import { applyPhysicalRelight } from '../logic/relight.js'
import type { CanvasRenderEngine } from './types.ts'

export interface RelightSource {
  pixels: Uint8ClampedArray
  depth: Float32Array
  normal?: { width: number; height: number; data: Uint8ClampedArray } | null
  width: number
  height: number
}

export interface RelightParams {
  lightX?: number
  lightY?: number
  lightZ?: number
  intensity?: number
  ambient?: number
  rim?: number
  shadow?: number
  spot?: number
  [key: string]: unknown
}

export class RelightEngine implements CanvasRenderEngine<RelightSource, RelightParams> {
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private source: RelightSource | null = null
  private _disposed = false

  get initialized(): boolean {
    return this.canvas !== null && !this._disposed
  }

  get disposed(): boolean {
    return this._disposed
  }

  init(canvas: HTMLCanvasElement): void {
    if (this._disposed) throw new Error('RelightEngine has been disposed')
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
  }

  setSource(source: RelightSource): void {
    if (this._disposed) return
    this.source = source
    if (this.canvas && source.width > 0 && source.height > 0) {
      this.resize(source.width, source.height)
    }
  }

  resize(width: number, height: number): void {
    if (!this.canvas || this._disposed) return
    const nextW = Math.max(1, Math.round(width))
    const nextH = Math.max(1, Math.round(height))
    if (this.canvas.width !== nextW) this.canvas.width = nextW
    if (this.canvas.height !== nextH) this.canvas.height = nextH
  }

  render(params: RelightParams): boolean {
    if (!this.initialized || !this.source) return false
    const { pixels, depth, normal, width, height } = this.source
    const output = applyPhysicalRelight(
      { width, height, data: pixels },
      { width, height, data: depth },
      { ...(normal ? { normal } : {}), ...params },
    ) as { width: number; height: number; data: Uint8ClampedArray } | null
    if (!output?.data) return false
    if (this.ctx && typeof ImageData !== 'undefined') {
      const imageData = new ImageData(
        new Uint8ClampedArray(output.data),
        output.width,
        output.height,
      )
      this.ctx.putImageData(imageData, 0, 0)
    }
    return true
  }

  dispose(): void {
    this._disposed = true
    this.source = null
    this.ctx = null
    this.canvas = null
  }
}
