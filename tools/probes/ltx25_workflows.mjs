/** API-format graphs copied from the official LTX-2.5 distilled schedules. */
export const PROMPTS = {
  nature: 'A red fox walks slowly across a quiet snowy forest clearing in soft morning light. The camera tracks gently to the right at eye level. Its paws leave footprints in fresh snow, its fur moves in a light breeze. Pine trees remain stable in the background. Natural colors, realistic motion, one continuous shot. Audio: soft footsteps crunching in snow and a faint wind through the trees. No music, no speech.',
  product: 'A small blue ceramic cup stands on a wooden table near a bright window. The camera slowly orbits the cup, with the handle staying attached and the shape remaining unchanged. Soft daylight reflects on the glaze. Steam rises gently from the hot tea. One continuous realistic product shot. Audio: quiet room ambience and a soft breeze outside. No music or speech.',
}

export function encodeGraph(prompt, name) {
  return {
    '1': { class_type: 'CLIPLoader', inputs: { clip_name: 'gemma4-12b-ltx25-comfy-w4a8.safetensors', type: 'ltxv', device: 'default' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 0], text: prompt } },
    '3': { class_type: 'SaveConditioning', inputs: { conditioning: ['2', 0], filename_prefix: 'conditioning/' + name } },
  }
}

export function videoGraph({ embedding, width = 768, height = 512, frames = 121, seed = 42, twoStage = false, image = '', prefix = 'ltx25' }) {
  if (width % 32 || height % 32 || frames % 8 !== 1) throw Error('Invalid LTX dimensions/frames')
  if (twoStage && (width % 64 || height % 64)) throw Error('Two-stage final dimensions must be divisible by 64')
  const graph = {}
  const add = (id, type, inputs) => { graph[id] = { class_type: type, inputs }; return [String(id), 0] }
  const model = add(1, 'UnetLoaderGGUF', { unet_name: 'ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf' })
  const videoVae = add(2, 'VAELoader', { vae_name: 'ltx-2.5-video-vae-conv-bf16.safetensors' })
  const audioVae = add(3, 'VAELoader', { vae_name: 'ltx-2.5-audio-vae-bf16.safetensors' })
  const positive = add(4, 'ConditioningLoader', { conditioning_name: embedding })
  const negative = add(5, 'ConditioningZeroOut', { conditioning: positive })
  add(6, 'LTXVConditioning', { positive, negative, frame_rate: 24 })
  const guider = add(7, 'CFGGuider', { model, positive: ['6', 0], negative: ['6', 1], cfg: 1 })
  let video = add(8, 'EmptyLTXVLatentVideo', { width: twoStage ? width / 2 : width, height: twoStage ? height / 2 : height, length: frames, batch_size: 1 })
  if (image) {
    add(30, 'LoadImage', { image })
    add(31, 'LTXVPreprocess', { image: ['30', 0], img_compression: 18 })
    video = add(32, 'LTXVImgToVideoInplace', { vae: videoVae, image: ['31', 0], latent: video, strength: 0.8, bypass: false })
  }
  const audio = add(9, 'LTXVEmptyLatentAudio', { frames_number: frames, frame_rate: 24, batch_size: 1, audio_vae: audioVae })
  const latent = add(10, 'LTXVConcatAVLatent', { video_latent: video, audio_latent: audio })
  const noise = add(11, 'RandomNoise', { noise_seed: seed })
  const sampler = add(12, 'KSamplerSelect', { sampler_name: 'euler_ancestral' })
  const sigmas = add(13, 'ManualSigmas', { sigmas: '1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0' })
  const result = add(14, 'SamplerCustomAdvanced', { noise, guider, sampler, sigmas, latent_image: latent })
  add(15, 'LTXVSeparateAVLatent', { av_latent: result })
  let videoSamples = ['15', 0], audioSamples = ['15', 1]
  if (twoStage) {
    const upscale = add(20, 'LatentUpscaleModelLoader', { model_name: 'ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors' })
    let refinedVideo = add(21, 'LTXVLatentUpsampler', { samples: videoSamples, upscale_model: upscale, vae: videoVae })
    if (image) refinedVideo = add(33, 'LTXVImgToVideoInplace', { vae: videoVae, image: ['31', 0], latent: refinedVideo, strength: 0.8, bypass: false })
    const refinedAv = add(22, 'LTXVConcatAVLatent', { video_latent: refinedVideo, audio_latent: audioSamples })
    const refineSigmas = add(23, 'ManualSigmas', { sigmas: '0.909375, 0.725, 0.421875, 0.0' })
    const refined = add(24, 'SamplerCustomAdvanced', { noise, guider, sampler, sigmas: refineSigmas, latent_image: refinedAv })
    add(25, 'LTXVSeparateAVLatent', { av_latent: refined })
    videoSamples = ['25', 0]; audioSamples = ['25', 1]
  }
  const pixels = add(16, 'VAEDecodeTiled', { samples: videoSamples, vae: videoVae, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 })
  const sound = add(17, 'LTXVAudioVAEDecode', { samples: audioSamples, audio_vae: audioVae })
  const clip = add(18, 'CreateVideo', { images: pixels, fps: 24, audio: sound })
  add(19, 'SaveVideo', { video: clip, filename_prefix: prefix, format: 'mp4', 'format.codec': 'h264' })
  return graph
}
