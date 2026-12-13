import { describe, expect, it } from 'vitest'
import { buildGenerateBody, generateCapabilityOf } from '../logic/generate.js'

const preset = {
  id: 'test-sdxl',
  supportsImg2Img: true,
  supportsInpaint: true,
  supportsControlNet: true,
  controlNetModes: ['depth', 'lineart'],
  supportsHiresFix: true,
  size: 1024,
  steps: 25,
  cfg: 5,
}
const presets = [preset]
const references = [{ path: 'outputs/base.png' }]
const control = { mode: 'depth', image: 'data:image/png;base64,AAAA', strength: 0.75, end: 0.85 }

describe('left-form base image with ControlNet', () => {
  it('submits the base image and control together after the current provider handshake', () => {
    const options = {
      preset,
      presets,
      references,
      control,
      provider: 'kaggle',
      session: { state: 'ready', provider: 'kaggle', capabilities: { control_img2img: true } },
    }
    expect(generateCapabilityOf(options).ok).toBe(true)
    expect(buildGenerateBody({
      prompt: 'portrait',
      presetId: preset.id,
      references,
      strength: 0.4,
      control,
      width: 1024,
      height: 1024,
      steps: 25,
      cfg: 5,
      count: 1,
    }, { preset })).toMatchObject({
      reference: { path: 'outputs/base.png', strength: 0.4 },
      control: { mode: 'depth', strength: 0.75, end: 0.85 },
    })
  })

  it('blocks an unnegotiated remote combination and a local backend that cannot run it', () => {
    expect(generateCapabilityOf({
      preset,
      presets,
      references,
      control,
      provider: 'kaggle',
      session: { state: 'ready', provider: 'kaggle', capabilities: {} },
    })).toMatchObject({ ok: false, reason: 'control', blockedKey: 'studio.control.combinationUnsupported' })

    expect(generateCapabilityOf({
      preset,
      presets,
      references,
      control,
      provider: 'local-gpu',
      localGpu: { configuredPresets: [preset.id], modelStates: { [preset.id]: { ready: true } } },
      controlReadiness: { controlImg2img: true, runnable: false, blockedKey: 'studio.imageTool.controlMemory' },
    })).toMatchObject({ ok: false, reason: 'control', blockedKey: 'studio.imageTool.controlMemory' })
  })

  it('rejects unsupported control modes and more than one base image without dropping either reference', () => {
    expect(generateCapabilityOf({
      preset,
      presets,
      references,
      control: { ...control, mode: 'scribble' },
      provider: 'kaggle',
      session: { state: 'ready', provider: 'kaggle', capabilities: { control_img2img: true } },
    })).toMatchObject({ ok: false, blockedKey: 'studio.control.combinationUnsupported' })
    expect(generateCapabilityOf({ preset, presets, provider: 'kaggle', references: [...references, { path: 'outputs/second.png' }] }))
      .toMatchObject({ ok: false, reason: 'reference', blockedKey: 'studio.reference.singleBaseOnly' })
  })
})
