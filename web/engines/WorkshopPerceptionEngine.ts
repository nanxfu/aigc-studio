import {
  mergeWorkshopPerception,
  nextToolSuggestions,
  perceiveWorkshopWork,
} from '../logic/workshopPerception.js'

export interface PerceptionInput {
  work?: Record<string, unknown> | null
  sample?: { width: number; height: number; pixels: Uint8ClampedArray } | null
  history?: unknown[]
}

export class WorkshopPerceptionEngine {
  private cache = new Map<string, Record<string, unknown>>()
  private _disposed = false

  get disposed(): boolean {
    return this._disposed
  }

  analyze(cacheKey: string, input: PerceptionInput): Record<string, unknown> | null {
    if (this._disposed) return null
    const hit = this.cache.get(cacheKey)
    if (hit) return hit
    const result = perceiveWorkshopWork(input as any) as Record<string, unknown> | null
    if (result) {
      if (this.cache.size >= 64) {
        const oldest = this.cache.keys().next().value
        if (oldest !== undefined) this.cache.delete(oldest)
      }
      this.cache.set(cacheKey, result)
    }
    return result
  }

  mergeVision(
    base: Record<string, unknown>,
    vision: Record<string, unknown>,
  ): Record<string, unknown> {
    return mergeWorkshopPerception(base as any, vision as any) as Record<string, unknown>
  }

  suggestNextTools(input: { tool?: string; perception?: Record<string, unknown> | null } = {}) {
    return nextToolSuggestions(input as any)
  }

  clearCache(): void {
    this.cache.clear()
  }

  dispose(): void {
    this._disposed = true
    this.cache.clear()
  }
}
