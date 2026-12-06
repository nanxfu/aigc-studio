import { describe, expect, it } from 'vitest'
import { DepthFxEngine, RelightEngine, WorkshopPerceptionEngine } from '../engines/index.ts'

describe('web/engines (zero-React TS render & perception engines)', () => {
  it('DepthFxEngine enforces init / resize / render / dispose lifecycle', () => {
    const engine = new DepthFxEngine()
    const canvas = document.createElement('canvas')
    expect(engine.initialized).toBe(false)

    engine.init(canvas)
    expect(engine.initialized).toBe(true)

    const width = 4
    const height = 4
    const pixels = new Uint8ClampedArray(width * height * 4).fill(200)
    const depth = new Float32Array(width * height).fill(0.5)
    engine.setSource({ pixels, depth, width, height })
    expect(canvas.width).toBe(4)
    expect(canvas.height).toBe(4)

    expect(engine.render({ fog: { enabled: false } })).toBe(true)

    engine.dispose()
    expect(engine.disposed).toBe(true)
    expect(engine.render({})).toBe(false)
    expect(() => engine.init(canvas)).toThrow(/disposed/)
  })

  it('RelightEngine enforces init / resize / render / dispose lifecycle', () => {
    const engine = new RelightEngine()
    const canvas = document.createElement('canvas')
    engine.init(canvas)

    const width = 4
    const height = 4
    const pixels = new Uint8ClampedArray(width * height * 4).fill(180)
    const depth = new Float32Array(width * height).fill(0.5)
    engine.setSource({ pixels, depth, width, height })
    expect(canvas.width).toBe(4)

    expect(engine.render({ lightX: 0.4, lightY: 0.3, intensity: 1.2 })).toBe(true)
    engine.dispose()
    expect(engine.disposed).toBe(true)
    expect(engine.render({})).toBe(false)
  })

  it('WorkshopPerceptionEngine caches results and clears cleanly on dispose', () => {
    const engine = new WorkshopPerceptionEngine()
    const res1 = engine.analyze('work-1', {
      work: { prompt: 'pixel art sword icon' },
      sample: null,
      history: [],
    })
    const res2 = engine.analyze('work-1', {
      work: { prompt: 'pixel art sword icon' },
      sample: null,
      history: [],
    })
    expect(res1).toBeTruthy()
    expect(res2).toBe(res1)

    engine.dispose()
    expect(engine.disposed).toBe(true)
    expect(engine.analyze('work-2', { work: {} })).toBe(null)
  })
})
