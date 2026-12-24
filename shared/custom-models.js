/**
 * 多源自定义底模（Image + Video）原型目录、URL 解析与 Preset 投影。
 *
 * 统一覆盖：
 *  1. 生图架构：`sdxl`（含 Illustrious / Pony / NoobAI）、`flux2`、`z-image`、`chroma`、`qwen`；
 *  2. 视频主干：`wan22`（Wan 2.2 图生视频）；
 *  3. 存储语义：本机磁盘文件默认 `storageMode: 'reference'`（原地零拷贝引用），
 *     远程链接（Civitai / HuggingFace / hf-mirror / ModelScope）下载至托管目录（`storageMode: 'managed'`）。
 *
 * 本模块只放纯数据与纯函数，供 shared / server / web 共用。
 */

export const CUSTOM_MODEL_PREFIX = 'custom:'

export const ALLOWED_CUSTOM_MODEL_HOSTS = Object.freeze([
  'civitai.com',
  'civitai.red',
  'huggingface.co',
  'hf-mirror.com',
  'modelscope.cn',
])

export const SAFE_MODEL_EXTENSIONS = Object.freeze(['.safetensors', '.gguf'])
export const UNSAFE_MODEL_EXTENSIONS = Object.freeze(['.ckpt', '.pt', '.pth', '.bin', '.pkl'])

/**
 * 架构原型目录：声明每种底座的推理管线、采样边界、LoRA 家族与本机共享组件引用。
 * 共享组件 ref 严格对齐 `models/_shared/sd-cpp.json` 的键名。
 */
export const CUSTOM_MODEL_ARCHETYPES = Object.freeze({
  sdxl: Object.freeze({
    id: 'sdxl',
    label: 'SDXL / Illustrious / Pony',
    family: 'SDXL',
    loraFamily: 'sdxl',
    mediaType: 'image',
    loader: 'sdxl',
    defaultBase: 'votepurchase/waiNSFWIllustrious_v140',
    size: 1024,
    sizeStep: 8,
    sizeRange: Object.freeze({ min: 256, max: 1536, maxPixels: 2097152, step: 8 }),
    recommendedMaxPixels: 1048576,
    hiresFixMaxPixels: 4194304,
    sizeOptions: Object.freeze([768, 1024, 1152]),
    steps: 26,
    stepRange: Object.freeze({ min: 6, max: 50, step: 1, fast: 20, balanced: 26, fine: 34 }),
    cfg: 6,
    cfgRange: Object.freeze({ min: 1, max: 12 }),
    sampler: 'euler_a',
    scheduler: 'discrete',
    negativeHint: 'bad quality, worst quality, low quality, lowres, bad anatomy, bad hands, extra digits, watermark, signature',
    supportsChinese: false,
    supportsImg2Img: true,
    supportsReference: false,
    supportsInpaint: true,
    supportsControlNet: true,
    supportsNegative: true,
    providers: Object.freeze(['local-gpu', 'salad', 'vast', 'private-worker']),
    sharedDepsSafetensors: Object.freeze([
      { key: 'vaePath', ref: 'sdxl-vae-fp16-fix-235745af' },
    ]),
    sharedDepsGguf: Object.freeze([
      { key: 'clipLPath', ref: 'wainsfwillustrious_v140_clip_l-f7e1ab01' },
      { key: 'clipGPath', ref: 'wainsfwillustrious_v140_clip_g-590704fc' },
      { key: 'vaePath', ref: 'sdxl-vae-fp16-fix-235745af' },
    ]),
  }),
  flux2: Object.freeze({
    id: 'flux2',
    label: 'FLUX.2 / FLUX',
    family: 'FLUX',
    loraFamily: 'flux2',
    mediaType: 'image',
    loader: 'flux2',
    defaultBase: 'black-forest-labs/FLUX.2-klein-4B',
    size: 1024,
    sizeStep: 16,
    sizeRange: Object.freeze({ min: 256, max: 1536, maxPixels: 2097152, step: 16 }),
    recommendedMaxPixels: 1048576,
    hiresFixMaxPixels: 4194304,
    sizeOptions: Object.freeze([768, 1024, 1280]),
    steps: 8,
    stepRange: Object.freeze({ min: 4, max: 50, step: 1, fast: 4, balanced: 8, fine: 20 }),
    cfg: 1,
    cfgRange: Object.freeze({ min: 1, max: 6 }),
    sampler: 'euler',
    scheduler: 'flux2',
    negativeHint: '',
    supportsChinese: false,
    supportsImg2Img: true,
    supportsReference: true,
    supportsInpaint: false,
    supportsControlNet: false,
    supportsNegative: false,
    providers: Object.freeze(['local-gpu', 'salad', 'vast', 'private-worker']),
    sharedDepsSafetensors: Object.freeze([
      { key: 'vaePath', ref: 'flux2-vae-ca70d220' },
      { key: 'llmPath', ref: 'qwen3-4b-q4_k_m-f6f85177' },
    ]),
    sharedDepsGguf: Object.freeze([
      { key: 'vaePath', ref: 'flux2-vae-ca70d220' },
      { key: 'llmPath', ref: 'qwen3-4b-q4_k_m-f6f85177' },
    ]),
  }),
  'z-image': Object.freeze({
    id: 'z-image',
    label: 'Z-Image',
    family: 'Z-Image',
    loraFamily: 'zimage',
    mediaType: 'image',
    loader: 'z-image',
    defaultBase: 'Tongyi-MAI/Z-Image-Turbo',
    size: 1024,
    sizeStep: 16,
    sizeRange: Object.freeze({ min: 256, max: 1536, maxPixels: 2097152, step: 16 }),
    recommendedMaxPixels: 1048576,
    hiresFixMaxPixels: 4194304,
    sizeOptions: Object.freeze([768, 1024, 1280]),
    steps: 9,
    stepRange: Object.freeze({ min: 4, max: 40, step: 1, fast: 6, balanced: 9, fine: 20 }),
    cfg: 1,
    cfgRange: Object.freeze({ min: 1, max: 6 }),
    sampler: 'euler',
    scheduler: 'discrete',
    negativeHint: '',
    supportsChinese: true,
    supportsImg2Img: true,
    supportsReference: false,
    supportsInpaint: false,
    supportsControlNet: false,
    supportsNegative: false,
    providers: Object.freeze(['local-gpu', 'salad', 'vast', 'private-worker']),
    sharedDepsSafetensors: Object.freeze([
      { key: 'vaePath', ref: 'z-image-ae-f5b59a26' },
      { key: 'llmPath', ref: 'qwen3-4b-instruct-2507-q4_k_m-3605803b' },
    ]),
    sharedDepsGguf: Object.freeze([
      { key: 'vaePath', ref: 'z-image-ae-f5b59a26' },
      { key: 'llmPath', ref: 'qwen3-4b-instruct-2507-q4_k_m-3605803b' },
    ]),
  }),
  chroma: Object.freeze({
    id: 'chroma',
    label: 'Chroma',
    family: 'Chroma',
    loraFamily: 'chroma',
    mediaType: 'image',
    loader: 'chroma',
    defaultBase: 'lodestones/Chroma1-HD-Flash',
    size: 1024,
    sizeStep: 16,
    sizeRange: Object.freeze({ min: 256, max: 1536, maxPixels: 2097152, step: 16 }),
    recommendedMaxPixels: 1048576,
    hiresFixMaxPixels: 4194304,
    sizeOptions: Object.freeze([768, 1024]),
    steps: 16,
    stepRange: Object.freeze({ min: 6, max: 40, step: 1, fast: 12, balanced: 16, fine: 28 }),
    cfg: 3.5,
    cfgRange: Object.freeze({ min: 1, max: 8 }),
    sampler: 'heun',
    scheduler: 'smoothstep',
    negativeHint: '',
    supportsChinese: false,
    supportsImg2Img: true,
    supportsReference: false,
    supportsInpaint: false,
    supportsControlNet: false,
    supportsNegative: true,
    providers: Object.freeze(['local-gpu', 'salad', 'vast', 'private-worker']),
    sharedDepsSafetensors: Object.freeze([
      { key: 'vaePath', ref: 'z-image-ae-f5b59a26' },
      { key: 't5xxlPath', ref: 't5-v1_1-xxl-encoder-q4_k_m-6be2b0b7' },
    ]),
    sharedDepsGguf: Object.freeze([
      { key: 'vaePath', ref: 'z-image-ae-f5b59a26' },
      { key: 't5xxlPath', ref: 't5-v1_1-xxl-encoder-q4_k_m-6be2b0b7' },
    ]),
  }),
  qwen: Object.freeze({
    id: 'qwen',
    label: 'Qwen-Image',
    family: 'Qwen',
    loraFamily: 'qwen',
    mediaType: 'image',
    loader: 'qwen-image-2.1',
    defaultBase: 'Qwen/Qwen-Image',
    size: 1024,
    sizeStep: 16,
    sizeRange: Object.freeze({ min: 256, max: 1536, maxPixels: 2097152, step: 16 }),
    recommendedMaxPixels: 1048576,
    hiresFixMaxPixels: 4194304,
    sizeOptions: Object.freeze([768, 1024]),
    steps: 8,
    stepRange: Object.freeze({ min: 4, max: 40, step: 1, fast: 6, balanced: 8, fine: 20 }),
    cfg: 1,
    cfgRange: Object.freeze({ min: 1, max: 6 }),
    sampler: 'euler',
    scheduler: 'discrete',
    negativeHint: '',
    supportsChinese: true,
    supportsImg2Img: true,
    supportsReference: true,
    supportsInpaint: false,
    supportsControlNet: false,
    supportsNegative: false,
    providers: Object.freeze(['local-gpu', 'salad', 'vast', 'private-worker']),
    sharedDepsSafetensors: Object.freeze([
      { key: 'vaePath', ref: 'qwen_image_2.1_vae_bf16-bb21f747' },
      { key: 'llmPath', ref: 'qwen3vl-8b-instruct-q4_k_m-67d1659b' },
      { key: 'llmVisionPath', ref: 'mmproj-qwen3vl-8b-instruct-f16-ca524100' },
    ]),
    sharedDepsGguf: Object.freeze([
      { key: 'vaePath', ref: 'qwen_image_2.1_vae_bf16-bb21f747' },
      { key: 'llmPath', ref: 'qwen3vl-8b-instruct-q4_k_m-67d1659b' },
      { key: 'llmVisionPath', ref: 'mmproj-qwen3vl-8b-instruct-f16-ca524100' },
    ]),
  }),
  wan22: Object.freeze({
    id: 'wan22',
    label: 'Wan 2.2 (Video)',
    family: 'Wan',
    loraFamily: 'wan',
    mediaType: 'video',
    loader: 'video',
    videoBackend: 'wan22',
    defaultBase: 'Wan-AI/Wan2.2-I2V-A14B-Diffusers',
    size: 832,
    sizeStep: 16,
    sizeRange: Object.freeze({ min: 480, max: 1280, maxPixels: 921600, step: 16 }),
    recommendedMaxPixels: 399360,
    sizeOptions: Object.freeze([480, 720, 832]),
    steps: 12,
    stepRange: Object.freeze({ min: 4, max: 30, step: 1, fast: 8, balanced: 12, fine: 20 }),
    cfg: 3.5,
    cfgRange: Object.freeze({ min: 1, max: 8 }),
    sampler: 'euler',
    scheduler: 'discrete',
    negativeHint: 'blurry, static, jitter, distorted limbs, low quality, watermark',
    supportsChinese: true,
    supportsImg2Img: false,
    supportsReference: true,
    supportsInpaint: false,
    supportsControlNet: false,
    supportsNegative: true,
    providers: Object.freeze(['vast', 'private-worker', 'salad']),
    sharedDepsSafetensors: Object.freeze([]),
    sharedDepsGguf: Object.freeze([]),
  }),
})

export const CUSTOM_MODEL_ARCHETYPE_IDS = Object.freeze(Object.keys(CUSTOM_MODEL_ARCHETYPES))

export function archetypeById(id) {
  const key = String(id || '').trim().toLowerCase()
  return CUSTOM_MODEL_ARCHETYPES[key] ?? null
}

export function isCustomModelPresetId(id) {
  return typeof id === 'string' && id.startsWith(CUSTOM_MODEL_PREFIX) && id.length > CUSTOM_MODEL_PREFIX.length
}

export function customModelPresetIdOf(cardId) {
  const clean = String(cardId || '').trim()
  if (!clean) return ''
  return clean.startsWith(CUSTOM_MODEL_PREFIX) ? clean : `${CUSTOM_MODEL_PREFIX}${clean}`
}

export function customModelIdFromPresetId(presetId) {
  if (!isCustomModelPresetId(presetId)) return ''
  return presetId.slice(CUSTOM_MODEL_PREFIX.length)
}

const SAFE_CUSTOM_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** 校验自定义底模 id 安全性，拦截路径穿越、分隔符与 Windows 保留设备名。 */
export function isSafeCustomModelId(rawId) {
  const id = String(rawId || '')
  if (!SAFE_CUSTOM_MODEL_ID_RE.test(id)) return false
  if (id.includes('..')) return false
  if (WINDOWS_RESERVED_NAME_RE.test(id)) return false
  return true
}

/** 判定给定架构与格式是否已在云端 Worker 实际接通 singleFile / custom_backbone 加载。 */
export function isCloudSingleFileSupported(archetypeId, format = 'safetensors') {
  const arch = archetypeById(archetypeId)
  if (!arch) return false
  if (arch.id === 'sdxl') return format === 'safetensors'
  if (arch.id === 'wan22') return true
  return false
}

/** 根据 Civitai / HF `baseModel` 字段推断架构原型与子类型（兼容旧调用返回形状）。 */
export function inferArchetypeFromBaseModel(baseModel = '') {
  const raw = String(baseModel || '').trim()
  const lower = raw.toLowerCase()
  if (!lower) return { archetype: 'sdxl', subtype: '' }
  if (/sd\s*3(?:\.5)?|sd3\.5|sd35|stable[-_ ]diffusion[-_ ]3|mmdit/.test(lower)) {
    return { archetype: 'sd35', subtype: raw }
  }
  if (/sd\s*1(?:\.5)?|sd1\.5|sd15|sd_v1|stable[-_ ]diffusion[-_ ]v?1|sd\s*2(?:\.1)?|sd2\.1|sd21/.test(lower)) {
    return { archetype: 'sd15', subtype: raw }
  }
  if (/wan\s*2\.?2|wan\s*video\s*2\.?2|wan22/.test(lower)) {
    return { archetype: 'wan22', subtype: raw }
  }
  if (/z-?image/.test(lower)) {
    return { archetype: 'z-image', subtype: raw }
  }
  if (/chroma/.test(lower)) {
    return { archetype: 'chroma', subtype: raw }
  }
  if (/qwen/.test(lower)) {
    return { archetype: 'qwen', subtype: raw }
  }
  if (/flux/.test(lower)) {
    return { archetype: 'flux2', subtype: raw }
  }
  if (/illustrious/.test(lower)) return { archetype: 'sdxl', subtype: 'Illustrious' }
  if (/pony/.test(lower)) return { archetype: 'sdxl', subtype: 'Pony' }
  if (/noobai|noob/.test(lower)) return { archetype: 'sdxl', subtype: 'NoobAI' }
  if (/sdxl|sd\s*xl/.test(lower)) return { archetype: 'sdxl', subtype: 'SDXL' }
  return { archetype: 'sdxl', subtype: raw }
}

/**
 * 严格分类 Civitai / 远程元数据中的 `baseModel`：
 *  - 明确区分 FLUX.2 与 FLUX.1（不将 FLUX.1 误判为 FLUX.2）；
 *  - 拦截 SD 1.5 / SD 2.1 / SD 3.5 / AuraFlow / Kolors 等未接入架构，绝不静默兜底为 SDXL。
 */
export function classifyBaseModelFamily(baseModel = '') {
  const raw = String(baseModel || '').trim()
  const lower = raw.toLowerCase()
  if (!lower) {
    return {
      archetype: 'sdxl',
      subtype: '',
      supported: false,
      reason: '未能识别底模架构（baseModel 为空），请确认该模型受支持。',
    }
  }
  if (/wan\s*2\.?2|wan\s*video\s*2\.?2|wan22/.test(lower)) {
    return { archetype: 'wan22', subtype: raw, supported: true, reason: '' }
  }
  if (/sd\s*3(?:\.5)?|sd3\.5|sd35|stable[-_ ]diffusion[-_ ]3|mmdit/.test(lower)) {
    return {
      archetype: 'sd35',
      subtype: raw,
      supported: false,
      reason: `检测到「${raw}」（SD 3 / 3.5 MMDiT 体系，依赖 T5-XXL + CLIP-L/G + 16 通道 VAE），与当前 SDXL / FLUX.2 管线不兼容，暂不支持导入。`,
    }
  }
  if (/sd\s*1(?:\.5)?|sd1\.5|sd15|sd_v1|stable[-_ ]diffusion[-_ ]v?1|sd\s*2(?:\.1)?|sd2\.1|sd21/.test(lower)) {
    return {
      archetype: 'sd15',
      subtype: raw,
      supported: false,
      reason: `检测到「${raw}」（SD 1.5 / 2.x 体系，单 CLIP-L 文本端 + 512 基线 UNet），与当前 SDXL / FLUX.2 管线不兼容，暂不支持导入。`,
    }
  }
  if (/z-?image/.test(lower)) {
    return { archetype: 'z-image', subtype: raw, supported: true, reason: '' }
  }
  if (/chroma/.test(lower)) {
    return { archetype: 'chroma', subtype: raw, supported: true, reason: '' }
  }
  if (/qwen/.test(lower)) {
    return { archetype: 'qwen', subtype: raw, supported: true, reason: '' }
  }
  if (/\bflux[\s._-]*2\b/.test(lower)) {
    return { archetype: 'flux2', subtype: raw, supported: true, reason: '' }
  }
  if (/\bflux\b/.test(lower)) {
    return {
      archetype: 'flux1',
      subtype: raw,
      supported: false,
      reason: `检测到「${raw}」（FLUX.1 体系，依赖 CLIP-L + T5-XXL + FLUX.1 AE），与当前 FLUX.2（Qwen3-4B + FLUX.2 VAE）不兼容，暂不支持导入。`,
    }
  }
  if (/illustrious/.test(lower)) {
    return { archetype: 'sdxl', subtype: 'Illustrious', supported: true, reason: '' }
  }
  if (/pony/.test(lower)) {
    return { archetype: 'sdxl', subtype: 'Pony', supported: true, reason: '' }
  }
  if (/noobai|noob/.test(lower)) {
    return { archetype: 'sdxl', subtype: 'NoobAI', supported: true, reason: '' }
  }
  if (/sdxl|sd\s*xl/.test(lower)) {
    return { archetype: 'sdxl', subtype: 'SDXL', supported: true, reason: '' }
  }
  return {
    archetype: 'unsupported',
    subtype: raw,
    supported: false,
    reason: `当前底模架构「${raw}」尚未接入运行时，无法套用 SDXL 管线（仅支持 SDXL / Illustrious / Pony / NoobAI / FLUX.2 / Z-Image / Chroma / Qwen-Image / Wan 2.2）。`,  }
}

/** 校验文件名或路径是否为安全的权重扩展名（拒绝 `.ckpt`/`.pt`/`.bin`/`.pkl`）。 */
export function detectSafeModelFormat(nameOrPath = '') {
  const clean = String(nameOrPath || '').split('?')[0].split('#')[0].trim().toLowerCase()
  if (clean.endsWith('.safetensors')) return 'safetensors'
  if (clean.endsWith('.gguf')) return 'gguf'
  return ''
}

export function isUnsafeModelExtension(nameOrPath = '') {
  const clean = String(nameOrPath || '').split('?')[0].split('#')[0].trim().toLowerCase()
  return UNSAFE_MODEL_EXTENSIONS.some((ext) => clean.endsWith(ext))
}

/**
 * 解析自定义底模 URL（支持 Civitai / Civitai.red / HuggingFace / hf-mirror / ModelScope）。
 *
 * @param {string} rawUrl
 * @returns {{
 *   provider: 'civitai'|'huggingface'|'modelscope',
 *   origin: string,
 *   url: string,
 *   modelId?: string,
 *   versionId?: string,
 *   repo?: string,
 *   revision?: string,
 *   file?: string,
 * } | null}
 */
export function parseBaseModelUrl(rawUrl) {
  const text = String(rawUrl || '').trim()
  if (!text) return null
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  const host = parsed.hostname.toLowerCase()

  if (host === 'civitai.com' || host === 'www.civitai.com' || host === 'civitai.red' || host === 'www.civitai.red') {
    const canonicalHost = host.endsWith('civitai.red') ? 'civitai.red' : 'civitai.com'
    const origin = `https://${canonicalHost}`
    const path = parsed.pathname
    const dlMatch = path.match(/^\/api\/download\/models\/(\d+)(?:\/|$)/i)
    if (dlMatch) {
      return {
        provider: 'civitai',
        origin,
        url: text,
        versionId: dlMatch[1],
      }
    }
    const versionMatch = path.match(/^\/models\/versions\/(\d+)(?:\/|$)/i)
    if (versionMatch) {
      return {
        provider: 'civitai',
        origin,
        url: text,
        versionId: versionMatch[1],
      }
    }
    const modelMatch = path.match(/^\/models\/(\d+)(?:\/|$)/i)
    if (modelMatch) {
      const versionId = parsed.searchParams.get('modelVersionId') || ''
      return {
        provider: 'civitai',
        origin,
        url: text,
        modelId: modelMatch[1],
        ...(versionId && /^\d+$/.test(versionId) ? { versionId } : {}),
      }
    }
    return null
  }

  if (host === 'huggingface.co' || host === 'hf-mirror.com') {
    const origin = `https://${host}`
    const parts = parsed.pathname.split('/').filter(Boolean)
    if (parts.length < 2) return null
    const repo = `${parts[0]}/${parts[1]}`
    if ((parts[2] === 'blob' || parts[2] === 'resolve') && parts.length >= 5) {
      const revision = parts[3]
      const file = decodeURIComponent(parts.slice(4).join('/'))
      return {
        provider: 'huggingface',
        origin,
        url: `${origin}/${repo}/resolve/${revision}/${file}`,
        repo,
        revision,
        file,
      }
    }
    return {
      provider: 'huggingface',
      origin,
      url: `${origin}/${repo}`,
      repo,
      revision: 'main',
    }
  }

  if (host === 'modelscope.cn' || host === 'www.modelscope.cn') {
    const origin = 'https://modelscope.cn'
    const parts = parsed.pathname.split('/').filter(Boolean)
    if (parts[0] === 'models' && parts.length >= 3) {
      const repo = `${parts[1]}/${parts[2]}`
      const resolveIdx = parts.indexOf('resolve')
      if (resolveIdx === 3 && parts.length >= 6) {
        const revision = parts[4]
        const file = decodeURIComponent(parts.slice(5).join('/'))
        return {
          provider: 'modelscope',
          origin,
          url: `${origin}/models/${repo}/resolve/${revision}/${file}`,
          repo,
          revision,
          file,
        }
      }
      const fileParam = (parsed.searchParams.get('file') || '').trim()
      if (fileParam) {
        const cleanParts = fileParam.replace(/\\/g, '/').split('/').filter(Boolean)
        if (cleanParts.length === 0 || cleanParts.some((seg) => seg === '.' || seg === '..')) {
          return null
        }
        const safeFile = cleanParts.join('/')
        const encodedFile = cleanParts.map(encodeURIComponent).join('/')
        return {
          provider: 'modelscope',
          origin,
          url: `${origin}/models/${repo}/resolve/master/${encodedFile}`,
          repo,
          revision: 'master',
          file: safeFile,
        }
      }
      return {
        provider: 'modelscope',
        origin,
        url: text,
        repo,
        revision: 'master',
      }
    }
    return null
  }

  return null
}

/** 归一自定义底模卡片数据结构。 */
export function normalizeCustomModelCard(raw = {}) {
  const arch = archetypeById(raw.archetype) ?? CUSTOM_MODEL_ARCHETYPES.sdxl
  const id = String(raw.id || '').trim().replace(/^custom:/, '')
  const format = raw.format === 'gguf' ? 'gguf' : 'safetensors'
  const sourceType = ['civitai', 'huggingface', 'modelscope', 'local'].includes(raw.sourceType)
    ? raw.sourceType
    : 'local'
  const storageMode = raw.storageMode === 'reference' || sourceType === 'local' ? 'reference' : 'managed'
  const triggers = Array.isArray(raw.triggers)
    ? raw.triggers.map((item) => String(item || '').trim()).filter(Boolean)
    : []
  const sizeBytes = Number.isFinite(Number(raw.sizeBytes)) && Number(raw.sizeBytes) > 0
    ? Math.round(Number(raw.sizeBytes))
    : 0
  const steps = Number.isFinite(Number(raw.steps)) && Number(raw.steps) > 0
    ? Math.round(Number(raw.steps))
    : arch.steps
  const cfg = Number.isFinite(Number(raw.cfg)) && Number(raw.cfg) >= 0
    ? Number(raw.cfg)
    : arch.cfg
  return {
    id,
    name: String(raw.name || id || 'Custom Model').trim().slice(0, 120),
    archetype: arch.id,
    subtype: String(raw.subtype || '').trim(),
    sourceType,
    storageMode,
    format,
    localPath: String(raw.localPath || '').trim(),
    fileName: String(raw.fileName || '').trim(),
    sourceUrl: String(raw.sourceUrl || '').trim(),
    downloadUrl: String(raw.downloadUrl || '').trim(),
    sha256: String(raw.sha256 || '').trim().toLowerCase(),
    sizeBytes,
    baseModel: String(raw.baseModel || '').trim(),
    triggers,
    previewUrl: String(raw.previewUrl || '').trim(),
    steps,
    cfg,
    sampler: String(raw.sampler || arch.sampler).trim(),
    scheduler: String(raw.scheduler || arch.scheduler).trim(),
    negativeHint: typeof raw.negativeHint === 'string' ? raw.negativeHint : arch.negativeHint,
    createdAt: raw.createdAt || new Date().toISOString(),
    updatedAt: raw.updatedAt || new Date().toISOString(),
  }
}

/** 获取自定义模型在本机 GPU（`sd-server`）运行时需要的共享组件引用。 */
export function customModelSharedRefs(card) {
  const arch = archetypeById(card?.archetype) ?? CUSTOM_MODEL_ARCHETYPES.sdxl
  if (card?.format === 'gguf') return arch.sharedDepsGguf ?? []
  return arch.sharedDepsSafetensors ?? []
}

/**
 * 将自定义底模卡片投影为与内置 `PRESETS` 完全同构的 Preset 对象，
 * 供 `ModelCardPicker`、参数表单、`JobQueue` 与云端调度直接使用。
 */
export function customModelToPreset(rawCard) {
  const card = normalizeCustomModelCard(rawCard)
  const arch = archetypeById(card.archetype) ?? CUSTOM_MODEL_ARCHETYPES.sdxl
  const presetId = customModelPresetIdOf(card.id)
  const isVideo = arch.mediaType === 'video'
  const hasRemoteUrl = Boolean(card.downloadUrl && /^https?:\/\//i.test(card.downloadUrl))
  // 诚实声明算力边界：仅当远程直链且云端 Worker 已真正接通对应架构与格式时才开放云端算力；
  // 本地原地引用、GGUF SDXL 及尚未在 Worker 接通 singleFileUrl 的架构仅限本机 GPU。
  const cloudReady = hasRemoteUrl && isCloudSingleFileSupported(arch.id, card.format)
  const providers = cloudReady
    ? [...arch.providers]
    : (arch.providers.includes('local-gpu') ? ['local-gpu'] : [])

  const splitDiffusion = card.format === 'gguf' || arch.id !== 'sdxl'
  const downloadGb = card.sizeBytes > 0 ? Math.round((card.sizeBytes / (1024 ** 3)) * 100) / 100 : null

  return {
    id: presetId,
    customCardId: card.id,
    isCustom: true,
    customMeta: {
      archetype: card.archetype,
      subtype: card.subtype,
      sourceType: card.sourceType,
      storageMode: card.storageMode,
      format: card.format,
      localPath: card.localPath,
      fileName: card.fileName,
      sourceUrl: card.sourceUrl,
      downloadUrl: card.downloadUrl,
      sha256: card.sha256,
      sizeBytes: card.sizeBytes,
      baseModel: card.baseModel,
      triggers: card.triggers,
      previewUrl: card.previewUrl,
    },
    order: 900,
    label: card.name,
    short: card.name,
    family: arch.family,
    loraFamily: arch.loraFamily,
    description: {
      zh: `${arch.label}${card.subtype ? ` · ${card.subtype}` : ''} · ${card.storageMode === 'reference' ? '本地原地引用' : '自定义模型'}`,
      en: `${arch.label}${card.subtype ? ` · ${card.subtype}` : ''} · ${card.storageMode === 'reference' ? 'Local Reference' : 'Custom Model'}`,
    },
    repo: arch.defaultBase,
    params: card.format === 'gguf' ? 'GGUF' : 'SafeTensor',
    license: 'Custom',
    licenseKind: 'open',
    gated: false,
    gpus: 1,
    tier: 'usable',
    mediaType: arch.mediaType,
    ...(isVideo ? { category: 'video' } : {}),
    size: arch.size,
    sizeStep: arch.sizeStep,
    sizeRange: { ...arch.sizeRange },
    recommendedMaxPixels: arch.recommendedMaxPixels,
    hiresFixMaxPixels: arch.hiresFixMaxPixels,
    steps: card.steps,
    stepRange: { ...arch.stepRange },
    cfg: card.cfg,
    cfgRange: { ...arch.cfgRange },
    negativeHint: card.negativeHint,
    promptStyle: card.subtype && /illustrious|pony|noob/i.test(card.subtype) ? 'danbooru' : 'natural',
    qualityPrefix: card.triggers.join(', '),
    sizeOptions: [...arch.sizeOptions],
    runtime: 'default',
    supportsChinese: arch.supportsChinese,
    supportsImg2Img: arch.supportsImg2Img,
    supportsReference: arch.supportsReference,
    supportsInpaint: arch.supportsInpaint,
    supportsControlNet: arch.supportsControlNet,
    supportsNegative: arch.supportsNegative,
    providers,
    measured: {
      peakVramMb: null,
      loadSeconds: null,
      steadySeconds: null,
      downloadGb,
    },
    pipeline: {
      loader: arch.loader,
      base: arch.defaultBase,
      dtype: 'bf16',
      lora: null,
      scheduler: { type: card.sampler === 'euler_a' ? 'euler-a' : card.sampler },
      ...(hasRemoteUrl ? { singleFileUrl: card.downloadUrl, singleFileFormat: card.format } : {}),
      ...(splitDiffusion ? { splitDiffusion: true } : {}),
    },
    ...(isVideo
      ? {
          video: {
            kind: 'native',
            backend: arch.videoBackend || 'wan22',
            supportsFirstFrame: true,
            supportsLastFrame: true,
            maxReferences: 2,
            supportsDualExpertLora: true,
            supportsDuration: true,
            modes: ['fast', 'balanced', 'quality'],
            defaultMode: 'balanced',
            fps: 16,
            duration: { min: 3, max: 8, step: 1, default: 5 },
            resolutions: ['480p', '720p'],
            defaultResolution: '480p',
            ratios: ['16:9', '9:16', '1:1'],
            defaultRatio: '16:9',
            ...(hasRemoteUrl ? { customBackboneUrl: card.downloadUrl } : {}),
          },
        }
      : {}),
  }
}
