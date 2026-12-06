import { describe, expect, it } from 'vitest'
import { formSnapshotOf, newCreationPatch } from '../logic/form.js'
import { buildGenerateBody, iteratePatch, rerollOverrides } from '../logic/generate.js'

describe('web/logic/form & generate', () => {
  const presets = [{ id: 'flux2-klein-4b', size: 1024, steps: 4, cfg: 1 }]

  it('builds a clean generation body and preserves styleLora on iterate/reroll', () => {
    const lockedStyle = {
      id: 'pixel-art',
      label: '像素风',
      repo: 'example/pixel',
      weight: 'pixel.safetensors',
      scale: 0.85,
    }
    const form = {
      prompt: 'isometric dungeon knight',
      negative: '',
      presetId: 'flux2-klein-4b',
      width: 1024,
      height: 1024,
      steps: 4,
      cfg: 1,
      seed: '',
      count: 1,
      references: [],
      styleLora: lockedStyle,
      styleLocked: true,
    }

    const body = buildGenerateBody(form, { defaultPreset: 'flux2-klein-4b' }) as Record<
      string,
      unknown
    >
    expect(body.prompt).toBe('isometric dungeon knight')
    expect(body.presetId).toBe('flux2-klein-4b')

    const snap = formSnapshotOf(form)
    expect(snap).toBeTruthy()
    const fresh = newCreationPatch(form) as Record<string, unknown>
    expect(fresh.prompt).toBe('')

    const entry = {
      image: { width: 1024, height: 1024, seed: 42 },
      item: {
        presetId: 'flux2-klein-4b',
        prompt: 'knight',
        params: { steps: 4, cfg: 1, lora: lockedStyle },
      },
    }
    const iterated = iteratePatch(entry, form, presets) as { styleLora?: { id?: string } }
    expect(iterated.styleLora?.id).toBe('pixel-art')
    const rerolled = rerollOverrides(entry, presets) as { lora?: { id?: string } } | null
    expect(rerolled?.lora?.id).toBe('pixel-art')
  })
})
