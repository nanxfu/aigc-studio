import { describe, expect, it } from 'vitest'
import { formSectionChangesOf, formSnapshotOf, newCreationPatch } from '../logic/form.js'
import { loraDisplayNameOf, loraMetaTextOf } from '../logic/loraDisplay.js'
import { jobParamsToFormPatch, reconcileFormForContext } from '../logic/formReconcile.js'
import {
  buildGenerateBody,
  generateCapabilityOf,
  iteratePatch,
  rerollOverrides,
  retryOverrides,
} from '../logic/generate.js'
import { referenceFileErrorOf } from '../logic/reference.js'
import { LIMITS } from '../../shared/contract.js'

describe('web/logic/form & generate', () => {
  it('formats mounted LoRA metadata for generated work labels', () => {
    const t = (key: string) =>
      ({
        'studio.style.preset.pixel-art': '像素风',
      })[key] ?? key
    expect(loraDisplayNameOf(t, { id: 'pixel-art' })).toBe('像素风')
    expect(loraMetaTextOf(t, { id: 'pixel-art', scale: 0.85 })).toBe('像素风 ×0.85')
    expect(loraMetaTextOf(t, { id: 'custom', name: '角色 LoRA', scale: 1 })).toBe('角色 LoRA ×1')
    expect(loraMetaTextOf(t, { id: 'none', scale: 1 })).toBe('')
  })

  const fluxPreset = {
    id: 'flux2-klein-4b',
    family: 'flux2',
    pipeline: { loader: 'flux2' },
    size: 1024,
    steps: 4,
    cfg: 1,
    supportsControlNet: false,
    supportsHiresFix: false,
  }
  const sdxlPreset = {
    id: 'sdxl-lightning',
    family: 'sdxl',
    pipeline: { loader: 'sdxl' },
    size: 1024,
    steps: 4,
    cfg: 1.5,
    supportsControlNet: true,
    supportsHiresFix: true,
    supportsImg2Img: true,
    controlNetModes: ['depth', 'lineart'],
  }
  const wanPreset = {
    id: 'wan22-i2v-a14b',
    family: 'wan',
    mediaType: 'video',
    pipeline: { loader: 'video-wan22' },
    video: { kind: 'native', backend: 'wan22', supportsDualExpertLora: true, ratios: ['16:9', '9:16'] },
  }
  const presets = [fluxPreset, sdxlPreset, wanPreset]

  it('serializes an SDXL base image and strength while native references remain multi-image', () => {
    const baseForm = {
      prompt: 'portrait',
      presetId: 'sdxl-lightning',
      width: 1024,
      height: 1024,
      steps: 4,
      cfg: 1.5,
      count: 1,
      references: [{ path: 'outputs/base.png' }],
      strength: 0.35,
    }
    expect(buildGenerateBody(baseForm, { preset: sdxlPreset })).toMatchObject({
      reference: { path: 'outputs/base.png', strength: 0.35 },
    })
    expect(buildGenerateBody(baseForm, { preset: sdxlPreset })).not.toHaveProperty('references')
    expect(buildGenerateBody({ ...baseForm, references: [{ path: 'outputs/a.png' }, { path: 'outputs/b.png' }] }, { preset: sdxlPreset }))
      .toMatchObject({ reference: { path: 'outputs/a.png', strength: 0.35 } })
    expect(buildGenerateBody({ ...baseForm, presetId: fluxPreset.id, references: [{ path: 'outputs/a.png' }, { path: 'outputs/b.png' }] }, { preset: { ...fluxPreset, supportsReference: true } }))
      .toMatchObject({ references: ['outputs/a.png', 'outputs/b.png'] })
  })

  it('keeps Hires Fix mutually exclusive with native multi-image references', () => {
    const nativeHiresPreset = { ...fluxPreset, supportsReference: true, supportsHiresFix: true }
    const form = {
      prompt: 'portrait',
      presetId: nativeHiresPreset.id,
      width: 1024,
      height: 1024,
      steps: 4,
      cfg: 1,
      count: 1,
      references: [{ path: 'outputs/a.png' }, { path: 'outputs/b.png' }],
      hiresFix: { enabled: true, scale: 2, strength: 0.35, tiled: 'auto' },
    }
    expect(buildGenerateBody(form, { preset: nativeHiresPreset })).not.toHaveProperty('hiresFix')
    expect(generateCapabilityOf({
      preset: nativeHiresPreset,
      presets: [nativeHiresPreset],
      references: form.references,
      hiresFix: form.hiresFix,
      provider: 'kaggle',
    })).toMatchObject({ ok: false, blockedKey: 'studio.reference.hiresFixConflict' })
  })

  it('stores redraw strength in form snapshots and marks the reference section changed', () => {
    const baseline = formSnapshotOf({ prompt: 'portrait', presetId: 'sdxl-lightning', references: [{ path: 'outputs/base.png' }], strength: 0.6 })
    expect(formSectionChangesOf({ prompt: 'portrait', presetId: 'sdxl-lightning', references: [{ path: 'outputs/base.png' }], strength: 0.35 }, baseline).references).toBe(true)
    expect(newCreationPatch({ strength: 0.35 }, sdxlPreset).strength).toBe(0.6)
  })

  it('keeps input file limits aligned to the model mode', () => {
    const eightMiB = 8 * 1024 * 1024
    expect(referenceFileErrorOf({ type: 'image/png', size: eightMiB }, LIMITS.reference.maxBytes)).toBeNull()
    expect(referenceFileErrorOf({ type: 'image/png', size: eightMiB })).toMatchObject({ key: 'studio.reference.tooLarge' })
    expect(referenceFileErrorOf({ type: 'image/png', size: LIMITS.referenceImages.maxBytes + 1 }, LIMITS.reference.maxBytes)).toBeNull()
  })

  it('restores the single base image and strength from redraw results and jobs', () => {
    const redrawEntry = {
      image: { path: 'outputs/redraw.png', width: 1024, height: 1024, seed: 8 },
      item: {
        presetId: 'sdxl-lightning',
        prompt: 'portrait',
        sourceImage: 'outputs/original.png',
        params: {
          prompt: 'portrait',
          reference: { sourcePath: 'outputs/original.png', strength: 0.4 },
          width: 1024,
          height: 1024,
          steps: 4,
          cfg: 1.5,
        },
      },
    }
    const iterated = iteratePatch(redrawEntry, {}, presets) as Record<string, unknown>
    expect(iterated.references).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'outputs/original.png' })]))
    expect(iterated.strength).toBe(0.4)
    const rerolled = rerollOverrides(redrawEntry, presets) as Record<string, unknown>
    expect(rerolled.references).toEqual(['outputs/original.png'])
    expect(rerolled.strength).toBe(0.4)
    const retried = retryOverrides({
      presetId: 'sdxl-lightning',
      params: { prompt: 'portrait', reference: { sourcePath: 'outputs/original.png', strength: 0.55 } },
    }) as Record<string, unknown>
    expect(retried.references).toEqual(['outputs/original.png'])
    expect(retried.strength).toBe(0.55)
  })

  it('allows a base image with ControlNet only after a backend handshake and blocks Hires Fix', () => {
    const references = [{ path: 'outputs/base.png' }]
    const control = { mode: 'depth', image: 'data:image/png;base64,AAAA', strength: 0.7, end: 0.8 }
    expect(generateCapabilityOf({
      preset: sdxlPreset, presets, references, control, provider: 'kaggle',
      session: { state: 'ready', provider: 'kaggle', capabilities: { control_img2img: true } },
    }).ok).toBe(true)
    expect(generateCapabilityOf({
      preset: sdxlPreset, presets, references, control, provider: 'kaggle',
      session: { state: 'ready', provider: 'kaggle', capabilities: {} },
    })).toMatchObject({ ok: false, blockedKey: 'studio.control.combinationUnsupported' })
    expect(generateCapabilityOf({
      preset: sdxlPreset, presets, references, hiresFix: { enabled: true, scale: 2, strength: 0.35, tiled: 'auto' }, provider: 'kaggle',
    })).toMatchObject({ ok: false, blockedKey: 'studio.reference.hiresFixConflict' })
    expect(generateCapabilityOf({
      preset: sdxlPreset, presets, references, provider: 'cloud-api',
    })).toMatchObject({ ok: false, blockedKey: 'studio.reference.img2imgProviderUnsupported' })
  })

  const fluxPixelLora = {
    id: 'pixel-art',
    label: '像素风',
    repo: 'adirik/pixel-art-lora-flux.2-klein-4B',
    weight: 'pixelart_lora.safetensors',
    scale: 0.85,
  }
  const sdxlDmdLora = {
    id: 'sdxl-dmd2-4step',
    family: 'sdxl',
    repo: 'tianweiy/DMD2',
    weight: 'dmd2_sdxl_4step_lora_fp16.safetensors',
    scale: 1.0,
  }

  it('builds a clean generation body and preserves styleLora on iterate/reroll', () => {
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
      styleLora: fluxPixelLora,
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
    const fresh = newCreationPatch(form, fluxPreset) as Record<string, unknown>
    expect(fresh.prompt).toBe('')

    const entry = {
      image: { width: 1024, height: 1024, seed: 42 },
      item: {
        presetId: 'flux2-klein-4b',
        prompt: 'knight',
        params: { steps: 4, cfg: 1, lora: fluxPixelLora },
      },
    }
    const iterated = iteratePatch(entry, form, presets) as { styleLora?: { id?: string } }
    expect(iterated.styleLora?.id).toBe('pixel-art')
    const rerolled = rerollOverrides(entry, presets) as { lora?: { id?: string } } | null
    expect(rerolled?.lora?.id).toBe('pixel-art')
  })

  it('does not leak incompatible FLUX LoRA when switching to another generating SDXL job', () => {
    const runningSdxlJob = {
      id: 'job-sdxl-2',
      status: 'running',
      presetId: 'sdxl-lightning',
      params: {
        prompt: 'cyberpunk rainy alley',
        negativePrompt: 'blurry, lowres',
        width: 1024,
        height: 1024,
        steps: 6,
        cfg: 2,
        seed: -1,
        count: 2,
      },
    }

    const { patch, targetPreset } = jobParamsToFormPatch(runningSdxlJob, presets)
    expect(targetPreset?.id).toBe('sdxl-lightning')
    expect(patch?.prompt).toBe('cyberpunk rainy alley')
    expect(patch?.negative).toBe('blurry, lowres')
    expect(patch?.seed).toBe('')
    expect(patch?.count).toBe(2)
    expect(patch?.styleLora).toBeNull()
    expect(patch?.styleLocked).toBe(false)
    expect(patch?.hiresFix).toBeNull()
    expect(patch?.control).toBeNull()

    const currentFluxForm = {
      prompt: 'old flux job',
      presetId: 'flux2-klein-4b',
      styleLora: fluxPixelLora,
      styleLocked: true,
      hiresFix: { enabled: true, scale: 2, strength: 0.35, tiled: 'auto' },
      videoLoras: { highNoise: [{ name: 'wan-motion', family: 'wan', repo: 'a/b' }], lowNoise: [] },
      videoCheckpoints: { highNoise: 'https://example.com/hi.safetensors', lowNoise: '' },
    }
    const merged = { ...currentFluxForm, ...patch, presetId: targetPreset?.id }
    const reconciled = reconcileFormForContext(merged, targetPreset, { provider: 'local-gpu' })
    expect(reconciled.styleLora).toBeNull()
    expect(reconciled.styleLocked).toBe(false)
    expect(reconciled.videoLoras).toEqual({ highNoise: [], lowNoise: [] })
    expect(reconciled.videoCheckpoints).toEqual({ highNoise: '', lowNoise: '' })
    expect(reconciled.videoAudio).toEqual({
      enabled: false,
      preset: 'generic',
      prompt: '',
      negativePrompt: '',
      checkpoint: '',
      seed: '',
    })
  })

  it('recalls target job LoRA when switching to a job that has its own LoRA', () => {
    const jobWithSdxlLora = {
      id: 'job-sdxl-lora',
      status: 'queued',
      presetId: 'sdxl-lightning',
      params: {
        prompt: 'studio portrait',
        negativePrompt: 'ugly',
        width: 1024,
        height: 1024,
        steps: 4,
        cfg: 1.5,
        seed: 12345,
        lora: sdxlDmdLora,
      },
    }
    const { patch, targetPreset } = jobParamsToFormPatch(jobWithSdxlLora, presets)
    expect(patch?.seed).toBe('12345')
    expect((patch?.styleLora as { id?: string } | null)?.id).toBe('sdxl-dmd2-4step')
    const reconciled = reconcileFormForContext(
      { presetId: 'sdxl-lightning', ...patch },
      targetPreset,
      { provider: 'local-gpu' },
    )
    expect(reconciled.styleLora?.id).toBe('sdxl-dmd2-4step')
  })

  it('clears locked styleLora when iterating a work from an incompatible model family', () => {
    const fluxForm = {
      prompt: 'flux scene',
      presetId: 'flux2-klein-4b',
      styleLora: fluxPixelLora,
      styleLocked: true,
    }
    const sdxlEntry = {
      image: { width: 1024, height: 1024, seed: 99 },
      item: {
        presetId: 'sdxl-lightning',
        prompt: 'sdxl landscape',
        params: { steps: 4, cfg: 1.5 },
      },
    }
    const patch = iteratePatch(sdxlEntry, fluxForm, presets) as Record<string, unknown>
    expect(patch.presetId).toBe('sdxl-lightning')
    expect(patch.styleLora).toBeNull()
    expect(patch.styleLocked).toBe(false)
  })

  it('prevents left-rail styleLora, hiresFix, control, and references from bleeding into reroll/retry', () => {
    const busyRailForm = {
      prompt: 'current rail prompt',
      negative: '',
      presetId: 'flux2-klein-4b',
      width: 1024,
      height: 1024,
      steps: 4,
      cfg: 1,
      seed: '',
      count: 1,
      references: [{ path: 'outputs/ref.png' }],
      control: { mode: 'depth', image: 'data:image/png;base64,AAA', strength: 0.7, end: 0.8 },
      hiresFix: { enabled: true, scale: 2, strength: 0.35, tiled: 'auto' },
      styleLora: fluxPixelLora,
      styleLocked: true,
    }

    const plainSdxlWork = {
      image: { width: 1024, height: 1024, seed: 77 },
      item: {
        presetId: 'sdxl-lightning',
        prompt: 'plain portrait',
        params: { steps: 4, cfg: 1.5 },
      },
    }
    const reroll = rerollOverrides(plainSdxlWork, presets) as Record<string, unknown>
    expect(reroll.lora).toBeNull()
    expect(reroll.hiresFix).toBeNull()
    expect(reroll.control).toBeNull()
    expect(reroll.references).toEqual([])
    const rerollBody = buildGenerateBody(busyRailForm, {
      defaultPreset: 'flux2-klein-4b',
      overrides: reroll,
      loraActive: true,
    }) as Record<string, unknown>
    expect(rerollBody.lora).toBeUndefined()
    expect(rerollBody.hiresFix).toBeUndefined()
    expect(rerollBody.control).toBeUndefined()
    expect(rerollBody.references).toBeUndefined()

    const failedPlainJob = {
      id: 'job-failed-1',
      presetId: 'sdxl-lightning',
      params: { prompt: 'failed plain job', width: 1024, height: 1024, steps: 4, cfg: 1.5 },
    }
    const retry = retryOverrides(failedPlainJob) as Record<string, unknown>
    expect(retry.lora).toBeNull()
    expect(retry.hiresFix).toBeNull()
    expect(retry.control).toBeNull()
    expect(retry.references).toEqual([])
    const retryBody = buildGenerateBody(busyRailForm, {
      defaultPreset: 'flux2-klein-4b',
      overrides: retry,
      loraActive: true,
    }) as Record<string, unknown>
    expect(retryBody.lora).toBeUndefined()
    expect(retryBody.hiresFix).toBeUndefined()
    expect(retryBody.control).toBeUndefined()
    expect(retryBody.references).toBeUndefined()
  })

  it('reconciles control, hiresFix, styleLora, and video slots across model switches and newCreation', () => {
    const mixedForm = {
      prompt: 'video prompt',
      presetId: 'wan22-i2v-a14b',
      mediaType: 'video',
      ratio: '16:9',
      duration: 5,
      resolution: '720p',
      videoMode: 'i2v',
      styleLora: fluxPixelLora,
      styleLocked: true,
      control: { mode: 'depth', image: 'data:image/png;base64,AAA', strength: 0.7, end: 0.8 },
      hiresFix: { enabled: true, scale: 2, strength: 0.35, tiled: 'auto' },
      videoLoras: {
        highNoise: [{ name: 'wan-lora', family: 'wan', repo: 'a/b' }],
        lowNoise: [{ name: 'sdxl-leak', family: 'sdxl', repo: 'c/d' }],
      },
      videoCheckpoints: { highNoise: 'https://example.com/hi.safetensors', lowNoise: '' },
      videoAudio: {
        enabled: true,
        preset: 'nsfw_mm',
        prompt: 'soft breathing',
        negativePrompt: 'singing, music, talking',
        checkpoint: '',
        seed: '',
      },
    }

    const reconciledWan = reconcileFormForContext(mixedForm, wanPreset, { provider: 'local-gpu' })
    expect(reconciledWan.styleLora).toBeNull()
    expect(reconciledWan.control).toBeNull()
    expect(reconciledWan.hiresFix).toBeNull()
    expect(reconciledWan.videoLoras.highNoise).toHaveLength(1)
    expect(reconciledWan.videoLoras.lowNoise).toHaveLength(0)
    expect(reconciledWan.videoAudio.preset).toBe('nsfw_mm')

    const reconciledFlux = reconcileFormForContext(reconciledWan, fluxPreset, {
      provider: 'local-gpu',
    })
    expect(reconciledFlux.mediaType).toBe('image')
    expect(reconciledFlux.ratio).toBe('')
    expect(reconciledFlux.duration).toBeNull()
    expect(reconciledFlux.videoLoras).toEqual({ highNoise: [], lowNoise: [] })
    expect(reconciledFlux.videoCheckpoints).toEqual({ highNoise: '', lowNoise: '' })
    expect(reconciledFlux.videoAudio).toEqual({
      enabled: false,
      preset: 'generic',
      prompt: '',
      negativePrompt: '',
      checkpoint: '',
      seed: '',
    })

    const created = newCreationPatch(mixedForm, sdxlPreset) as Record<string, unknown>
    expect(created.videoLoras).toEqual({ highNoise: [], lowNoise: [] })
    expect(created.videoCheckpoints).toEqual({ highNoise: '', lowNoise: '' })
    expect(created.videoAudio).toEqual({
      enabled: false,
      preset: 'generic',
      prompt: '',
      negativePrompt: '',
      checkpoint: '',
      seed: '',
    })
    expect(created.styleLora).toBeNull()
    expect(created.styleLocked).toBe(false)
  })
})
