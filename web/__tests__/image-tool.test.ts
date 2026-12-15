import { describe, expect, it } from 'vitest'
import { LIMITS } from '../../shared/contract.js'
import { LORA_SCALE_BOUNDS } from '../../shared/game-styles.js'
import { buildImageToolBody, imageToolBlockedKeyOf, imageToolRangesOf } from '../logic/imageTool.js'
import { IMAGE_TOOLS, IMAGE_TOOL_FORMS } from '../logic/imageTool.js'

const preset = {
  id: 'test-sdxl',
  size: 1024,
  steps: 25,
  cfg: 5,
  stepsRange: { min: 18, max: 40 },
  cfgRange: { min: 3, max: 9 },
  supportsNegative: true,
  negativeHint: 'blurry, watermark',
}

function body(patch: Record<string, unknown> = {}) {
  return buildImageToolBody({
    tool: 'inpaint',
    targetPath: 'outputs/source.png',
    targetPrompt: 'studio portrait',
    preset,
    negativeActive: true,
    mask: { data: btoa('mask'), coverage: 0.2 },
    ...patch,
  })
}

describe('image tool request parameters', () => {
  it.each([
    null,
    { data: btoa('mask'), coverage: 0 },
    { data: btoa('mask'), coverage: 0.0001 },
    { data: 'invalid' },
  ])('blocks missing or empty masks without falling back to whole-image redraw: %s', (mask) => {
    expect(body({ mask })).toBeNull()
    expect(
      imageToolBlockedKeyOf({
        tool: 'inpaint',
        preset,
        targetPath: 'image.png',
        prompt: 'portrait',
        mask,
      }),
    ).toBe('studio.imageTool.maskEmpty')
  })
  it('keeps only canvas and instant tools in the stage action registry', () => {
    expect(IMAGE_TOOL_FORMS).toEqual(['instant', 'canvas'])
    expect(IMAGE_TOOLS.map((tool) => tool.id)).toEqual(['inpaint', 'upscale', 'outpaint'])
  })

  it('keeps default single-image random generation and model sampling', () => {
    expect(body()).toMatchObject({
      count: 1,
      seed: '',
      steps: 25,
      cfg: 5,
      negativePrompt: preset.negativeHint,
    })
    for (const missing of [null, undefined, '', ' ', 'invalid', NaN, true]) {
      expect(body({ steps: missing, cfg: missing, count: missing })).toMatchObject({
        count: 1,
        steps: 25,
        cfg: 5,
      })
    }
  })

  it.each([
    [0, 1],
    [1, 1],
    [2, 2],
    ['3', 3],
    [4, 4],
    [10, 4],
    [2.8, 3],
  ])('clamps count %s to %s', (count, expected) => {
    expect(body({ count })?.count).toBe(expected)
  })

  it.each([0, 42, LIMITS.seed.max, '0', ' 123 '])('passes valid integer seed %s', (seed) => {
    expect(body({ seed })?.seed).toBe(Number(seed))
  })

  it.each(['', ' ', null, undefined, -1, 1.5, Infinity, 'oops', LIMITS.seed.max + 1, true, []])(
    'keeps invalid or missing seed %s random',
    (seed) => {
      expect(body({ seed })?.seed).toBe('')
    },
  )

  it('supports custom, cleared and unedited negative prompts with capability gating', () => {
    expect(
      body({ negativePrompt: '  bad hands  ', negativePromptEdited: true })?.negativePrompt,
    ).toBe('bad hands')
    expect(body({ negativePrompt: '', negativePromptEdited: true })?.negativePrompt).toBe('')
    expect(body({ negativePrompt: 'old hint', negativePromptEdited: false })?.negativePrompt).toBe(
      preset.negativeHint,
    )
    expect(body({ negativePrompt: 'custom' })?.negativePrompt).toBe('custom')
    expect(body({ negativePrompt: 'custom', negativeActive: false })?.negativePrompt).toBe('')
    expect(
      body({ negativePrompt: 'custom', preset: { ...preset, supportsNegative: false } })
        ?.negativePrompt,
    ).toBe('')
    expect(
      body({ negativePrompt: 'x'.repeat(1500), negativePromptEdited: true })?.negativePrompt,
    ).toHaveLength(LIMITS.negativePrompt.maxChars)
  })

  it('clamps sampling to model ranges and rounds integer steps', () => {
    expect(body({ steps: -1, cfg: -1 })).toMatchObject({ steps: 18, cfg: 3 })
    expect(body({ steps: 100, cfg: 100 })).toMatchObject({ steps: 40, cfg: 9 })
    expect(body({ steps: 23.6, cfg: '4.5' })).toMatchObject({ steps: 24, cfg: 4.5 })
  })

  it('uses global limits for legacy presets and fixed defaults for explicit distilled presets', () => {
    const legacy = { id: 'legacy', steps: 25, cfg: 5 }
    expect(body({ preset: legacy, steps: 100, cfg: 100 })).toMatchObject({
      steps: LIMITS.steps.max,
      cfg: LIMITS.cfg.max,
    })
    expect(body({ preset: legacy, steps: -5, cfg: -5 })).toMatchObject({
      steps: LIMITS.steps.min,
      cfg: LIMITS.cfg.min,
    })
    const distilled = { ...legacy, stepRange: null, stepsRange: null, steps: 4, cfg: 0 }
    expect(body({ preset: distilled, steps: 40, cfg: 9 })).toMatchObject({ steps: 4, cfg: 0 })
  })

  it('uses the selected variant sampling and retains normalized LoRA', () => {
    const variantPreset = {
      ...preset,
      precisionOptions: [
        {
          id: 'quality',
          steps: 30,
          cfg: 6,
          stepRange: { min: 20, max: 35 },
          cfgRange: { min: 4, max: 7 },
        },
      ],
    }
    expect(body({ preset: variantPreset, variantId: 'quality', steps: 60, cfg: 20 })).toMatchObject(
      { variantId: 'quality', steps: 35, cfg: 7 },
    )
    expect(
      body({ styleLora: { repo: 'artist/style', weight: 'style.safetensors', scale: 10 } })?.lora,
    ).toMatchObject({
      repo: 'artist/style',
      weight: 'style.safetensors',
      scale: LORA_SCALE_BOUNDS.max,
    })
    expect(body({ styleLora: { repo: '../bad', weight: 'bad' } })?.lora).toBeUndefined()
  })

  it('shares full parameters with inpaint while preserving the mask and prompt fallback', () => {
    const mask = btoa('mask')
    expect(
      body({ tool: 'inpaint', count: 4, seed: 42, prompt: '', mask: { data: mask } }),
    ).toMatchObject({
      count: 4,
      seed: 42,
      prompt: 'studio portrait',
      reference: { path: 'outputs/source.png', mask },
    })
    expect(body({ prompt: '', targetPrompt: '' })).toBeNull()
  })

  it('prioritizes the current variant stepRange over a stale stepsRange alias', () => {
    expect(imageToolRangesOf({ ...preset, stepRange: null }).stepsRange).toBeNull()
    expect(imageToolRangesOf({ ...preset, stepRange: { min: 6, max: 12 } }).stepsRange).toEqual({
      min: 6,
      max: 12,
    })
  })
})
