/**
 * 离线视频配音（MMAudio V2A）预设。
 *
 * 预设只负责把「用户选了哪个配音风格」翻译成具体的 variant / checkpoint / 默认负面词。
 * 权重不随安装包分发：选中社区预设时才由 Worker 从 Hugging Face 按需拉取。
 */

export const V2A_NSFW_NEGATIVE_PROMPT = 'singing, music, talking'

export const V2A_NSFW_CHECKPOINT = {
  name: 'NSFW_MM · large_44k',
  repo: 'GiorgioV/NSFW_MM',
  file: 'mmaudio_large_44k_nsfw_gold_8.5k_final_fp16.safetensors',
  sha256: 'f30ab5d3aa0add25fa6c5894a00fa72bad28673125a1618e1c082b70ed7b573a',
  nsfw: true,
}

export const V2A_AUDIO_PRESETS = [
  {
    id: 'generic',
    label: { zh: '通用拟音（large_44k_v2）', en: 'General foley (large_44k_v2)' },
    variant: 'large_44k_v2',
    checkpoint: null,
    negativePrompt: '',
  },
  {
    id: 'nsfw_mm',
    label: { zh: '社区亲密人声（NSFW_MM · large_44k）', en: 'Intimate voice (NSFW_MM · large_44k)' },
    variant: 'large_44k',
    checkpoint: V2A_NSFW_CHECKPOINT,
    negativePrompt: V2A_NSFW_NEGATIVE_PROMPT,
  },
  {
    id: 'custom',
    label: { zh: '自定义权重', en: 'Custom checkpoint' },
    variant: 'large_44k_v2',
    checkpoint: null,
    negativePrompt: '',
  },
]

const PRESET_BY_ID = new Map(V2A_AUDIO_PRESETS.map((preset) => [preset.id, preset]))

export function v2aAudioPresetOf(id) {
  const key = typeof id === 'string' ? id.trim().toLowerCase() : ''
  return PRESET_BY_ID.get(key) ?? null
}

/**
 * 把表单 / 请求里的配音配置收敛成预设语义：
 *  - `nsfw_mm` 强制 `large_44k`，未手填负面词时补默认反音乐/说话词；
 *  - `custom` 沿用用户权重，允许显式 variant；
 *  - 未声明预设但给了 checkpoint 时按 custom 处理，保持旧请求兼容。
 */
export function resolveV2aAudioConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const requestedPreset = typeof input.preset === 'string' ? input.preset.trim().toLowerCase() : ''
  const preset = v2aAudioPresetOf(requestedPreset)
  const rawCheckpoint = input.checkpoint && typeof input.checkpoint === 'object' ? input.checkpoint : null
  const hasCheckpoint = Boolean(rawCheckpoint && (rawCheckpoint.path || rawCheckpoint.url || rawCheckpoint.repo))
  const id = preset?.id || (hasCheckpoint ? 'custom' : 'generic')
  const base = PRESET_BY_ID.get(id)
  const userNegative = String(input.negativePrompt ?? input.negative_prompt ?? '').trim()
  const variant = id === 'nsfw_mm'
    ? 'large_44k'
    : String(input.variant || base?.variant || 'large_44k_v2').trim() || 'large_44k_v2'
  const checkpoint = id === 'nsfw_mm'
    ? { ...V2A_NSFW_CHECKPOINT }
    : rawCheckpoint
  const negativePrompt = userNegative || (id === 'nsfw_mm' ? V2A_NSFW_NEGATIVE_PROMPT : base?.negativePrompt || '')
  return { preset: id, variant, checkpoint, negativePrompt }
}
