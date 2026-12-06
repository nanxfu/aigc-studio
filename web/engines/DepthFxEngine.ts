import { applyDepthFx } from '../logic/depthFx.js'
import type { CanvasRenderEngine } from './types.ts'

export interface DepthFxSource {
  pixels: Uint8ClampedArray
  depth: Float32Array
  width: number
  height: number
}

export interface DepthFxParams {
  fog?: Record<string, unknown>
  dof?: Record<string, unknown>
  parallax?: Record<string, unknown>
  atmosphere?: Record<string, unknown>
  [key: string]: unknown
}

export class DepthFxEngine implements CanvasRenderEngine<DepthFxSource, DepthFxParams> {
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private source: DepthFxSource | null = null
  private _disposed = false

  get initialized(): boolean {
    return this.canvas !== null && !this._disposed
  }

  get disposed(): boolean {
    return this._disposed
  }

  init(canvas: HTMLCanvasElement): void {
    if (this._disposed) throw new Error('DepthFxEngine has been disposed')
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
  }

  setSource(source: DepthFxSource): void {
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

  render(params: DepthFxParams): boolean {
    if (!this.initialized || !this.source) return false
    const { pixels, depth, width, height } = this.source
    const output = applyDepthFx(
      { width, height, data: pixels },
      { width, height, data: depth },
      params,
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
