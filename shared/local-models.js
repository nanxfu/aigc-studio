/**
 * 本机端侧模型与内置算子统一注册表（单源真相：Host / Web Client 共用）。
 *
 * 设计约束：
 *  - 本文件只允许纯数据与纯函数（不得 import `node:*`），以便浏览器端与 Node Host 共用；
 *  - 所有随包不携带、按需下载到本机的 ONNX 模型均在这里登记唯一 id / 下载地址 / 字节数 /
 *    SHA-256 / 首选执行后端（preferredEps）/ 协议标签与预处理规格；
 *  - `BUILTIN_LOCAL_ENGINES` 记录随包内置（无需下载）或规划中的本机能力，供设置页统一展示；
 *  - `server/local-models.js` 依此做统一下载、校验、开关、缓存目录管理与进度回报；
 *  - 客户端（`web/logic/localInference.js`）依此走统一的 Inference Web Worker 执行推理。
 */

/** @typedef {'vision' | 'cutout' | 'depth' | 'upscale' | 'prompt-eval'} LocalModelTask */

export const LOCAL_MODELS = Object.freeze([
  // ---- 提示词生效度复盘：端侧无审查 VLM（llama.cpp）----
  // 体积/哈希取自各仓 HF API 的 lfs.oid（即文件 SHA-256）与 size，2026-12-08 核对。
  Object.freeze({
    id: 'vlm-engine-llama-vulkan',
    task: 'prompt-eval',
    label: 'llama.cpp 运行时（Vulkan · 本机）',
    grade: '提示词复盘推理引擎',
    // 该条目是压缩包而非单文件权重：vlm-runtime.js 下载后解压到 <models>/vlm-engine/。
    runtime: 'llama.cpp',
    preferredEps: Object.freeze(['vulkan', 'cpu']),
    repo: 'ggml-org/llama.cpp',
    revision: 'b7042',
    asset: 'llama-b7042-bin-win-vulkan-x64.zip',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b7042/llama-b7042-bin-win-vulkan-x64.zip',
    sha256: 'c43a1a40b54d4e352f24c3e2be19e58a163635e486270949e7e6154408b104d1',
    bytes: 28_977_502,
    file: 'vlm-engine/llama-b7042-bin-win-vulkan-x64.zip',
    archive: true,
    engineBinary: 'llama-server.exe',
    platforms: Object.freeze(['win32-x64']),
    optional: true,
    license: Object.freeze({
      name: 'MIT',
      kind: 'open',
      commercial: true,
    }),
  }),
  Object.freeze({
    id: 'vlm-eval-2b-abliterated',
    task: 'prompt-eval',
    label: 'Qwen3-VL 2B 无审查（Q4_K_M · 轻量档）',
    grade: '提示词生效度复盘 · 轻量',
    runtime: 'llama.cpp',
    preferredEps: Object.freeze(['vulkan', 'cpu']),
    repo: 'prithivMLmods/Qwen3-VL-2B-Instruct-abliterated-v1-GGUF',
    revision: 'ad18e154cd7a680e038025476faa430dbc0a0da6',
    asset: 'Qwen3-VL-2B-Instruct-abliterated-v1.Q4_K_M.gguf',
    url: 'https://huggingface.co/prithivMLmods/Qwen3-VL-2B-Instruct-abliterated-v1-GGUF/resolve/ad18e154cd7a680e038025476faa430dbc0a0da6/Qwen3-VL-2B-Instruct-abliterated-v1.Q4_K_M.gguf',
    sha256: '1b274f8f0c358f46ffe8674ce30a3f71db3633cd123ac152e340c0b2c2e6af56',
    bytes: 1_107_410_912,
    file: 'vlm-eval/qwen3vl-2b-abliterated/Q4_K_M.gguf',
    vlmTier: 'standard',
    vlmRole: 'weights',
    optional: true,
    license: Object.freeze({
      name: 'Apache-2.0',
      kind: 'open',
      commercial: true,
    }),
  }),
  Object.freeze({
    id: 'vlm-eval-2b-mmproj',
    task: 'prompt-eval',
    label: 'Qwen3-VL 2B 视觉投影（Q8_0 · 轻量档）',
    grade: '提示词生效度复盘 · 轻量',
    runtime: 'llama.cpp',
    preferredEps: Object.freeze(['vulkan', 'cpu']),
    repo: 'prithivMLmods/Qwen3-VL-2B-Instruct-abliterated-v1-GGUF',
    revision: 'ad18e154cd7a680e038025476faa430dbc0a0da6',
    asset: 'Qwen3-VL-2B-Instruct-abliterated-v1.mmproj-Q8_0.gguf',
    url: 'https://huggingface.co/prithivMLmods/Qwen3-VL-2B-Instruct-abliterated-v1-GGUF/resolve/ad18e154cd7a680e038025476faa430dbc0a0da6/Qwen3-VL-2B-Instruct-abliterated-v1.mmproj-Q8_0.gguf',
    sha256: '4ce7b5fbf392e00b34d19243506a3d1a65e0cabb4dd475810eacc6845dee6fc4',
    bytes: 445_053_632,
    file: 'vlm-eval/qwen3vl-2b-abliterated/mmproj-Q8_0.gguf',
    vlmTier: 'standard',
    vlmRole: 'mmproj',
    optional: true,
    license: Object.freeze({
      name: 'Apache-2.0',
      kind: 'open',
      commercial: true,
    }),
  }),
  Object.freeze({
    id: 'vlm-eval-4b-abliterated',
    task: 'prompt-eval',
    label: 'Qwen3-VL 4B 无审查（Q3_K_S · 高精档）',
    grade: '提示词生效度复盘 · 高精',
    runtime: 'llama.cpp',
    preferredEps: Object.freeze(['vulkan', 'cpu']),
    repo: 'mradermacher/Qwen3-VL-4B-Instruct-abliterated-GGUF',
    revision: '7fee02c320e4659f50ca147996fade097a0e4f74',
    asset: 'Qwen3-VL-4B-Instruct-abliterated.Q3_K_S.gguf',
    url: 'https://huggingface.co/mradermacher/Qwen3-VL-4B-Instruct-abliterated-GGUF/resolve/7fee02c320e4659f50ca147996fade097a0e4f74/Qwen3-VL-4B-Instruct-abliterated.Q3_K_S.gguf',
    sha256: '4cacc983baacb99d45e88a4ab233321662d4711fb9f83f308e4681afe157fb7e',
    bytes: 1_886_999_040,
    file: 'vlm-eval/qwen3vl-4b-abliterated/Q3_K_S.gguf',
    vlmTier: 'precision',
    vlmRole: 'weights',
    optional: true,
    license: Object.freeze({
      name: 'Apache-2.0',
      kind: 'open',
      commercial: true,
    }),
  }),
  Object.freeze({
    id: 'vlm-eval-4b-mmproj',
    task: 'prompt-eval',
    label: 'Qwen3-VL 4B 视觉投影（Q8_0 · 高精档）',
    grade: '提示词生效度复盘 · 高精',
    runtime: 'llama.cpp',
    preferredEps: Object.freeze(['vulkan', 'cpu']),
    repo: 'mradermacher/Qwen3-VL-4B-Instruct-abliterated-GGUF',
    revision: '7fee02c320e4659f50ca147996fade097a0e4f74',
    asset: 'Qwen3-VL-4B-Instruct-abliterated.mmproj-Q8_0.gguf',
    url: 'https://huggingface.co/mradermacher/Qwen3-VL-4B-Instruct-abliterated-GGUF/resolve/7fee02c320e4659f50ca147996fade097a0e4f74/Qwen3-VL-4B-Instruct-abliterated.mmproj-Q8_0.gguf',
    sha256: 'c6966d7484a889335a1648760b31b5dbd8c829dac61b1ac6ff33562381dd8aa0',
    bytes: 453_974_688,
    file: 'vlm-eval/qwen3vl-4b-abliterated/mmproj-Q8_0.gguf',
    vlmTier: 'precision',
    vlmRole: 'mmproj',
    optional: true,
    license: Object.freeze({
      name: 'Apache-2.0',
      kind: 'open',
      commercial: true,
    }),
  }),
  Object.freeze({
    id: 'mobileclip-s0-fp16',
    task: 'vision',
    label: 'MobileCLIP-S0',
    grade: '视觉感知 (L2)',
    runtime: 'wasm',
    preferredEps: Object.freeze(['wasm']),
    repo: 'Xenova/mobileclip_s0',
    revision: '757d59c9c6870a76a4b0306f05f5061bca15c39f',
    asset: 'onnx/vision_model_fp16.onnx',
    url: 'https://huggingface.co/Xenova/mobileclip_s0/resolve/757d59c9c6870a76a4b0306f05f5061bca15c39f/onnx/vision_model_fp16.onnx',
    sha256: '22b1d36ecc6837e8205aee05003440a25e1c1ee0c7e2945dbb9dd597211c59dc',
    bytes: 22_876_479,
    file: 'mobileclip-s0/vision_model_fp16.onnx',
    legacyWorkspaceSubpath: 'mobileclip-s0/vision_model_fp16.onnx',
    envPathKey: 'AIGC_STUDIO_WORKSHOP_VISION_MODEL',
    envDisableKey: 'AIGC_STUDIO_WORKSHOP_VISION',
    optional: true,
    license: Object.freeze({
      name: 'Apple ML-MobileCLIP License',
      kind: 'other',
      commercial: 'unverified',
    }),
    input: Object.freeze({
      width: 256,
      height: 256,
      inputName: 'pixel_values',
      outputName: 'image_embeds',
    }),
  }),
  Object.freeze({
    id: 'rmbg-1.4-fp16',
    task: 'cutout',
    label: 'RMBG-1.4 (FP16 · 本机 GPU)',
    grade: '本机 WebGPU',
    runtime: 'webgpu',
    preferredEps: Object.freeze(['webgpu', 'wasm']),
    repo: 'briaai/RMBG-1.4',
    revision: 'da1d078376e6691105a5530a374a010627fc60b5',
    asset: 'onnx/model_fp16.onnx',
    url: 'https://huggingface.co/briaai/RMBG-1.4/resolve/da1d078376e6691105a5530a374a010627fc60b5/onnx/model_fp16.onnx',
    sha256: '9fdfdb41866d872e0acf4a010c35c1a8547bf0eebe0d1544406bbf1c824cb59d',
    bytes: 88_217_533,
    file: 'rmbg-1.4/model_fp16.onnx',
    envPathKey: 'AIGC_STUDIO_LOCAL_CUTOUT_FP16_MODEL',
    optional: true,
    license: Object.freeze({
      name: 'BRIA RMBG-1.4',
      kind: 'non-commercial',
      commercial: false,
    }),
    input: Object.freeze({
      width: 1024,
      height: 1024,
      mean: Object.freeze([0.5, 0.5, 0.5]),
      std: Object.freeze([1, 1, 1]),
      inputName: 'input',
      outputName: 'output',
    }),
  }),
  Object.freeze({
    id: 'da3-small-int8',
    task: 'depth',
    label: 'DA3-Small (INT8 · 本机 CPU)',
    grade: '深度与空间几何',
    runtime: 'wasm',
    preferredEps: Object.freeze(['wasm']),
    repo: 'ohaiibuzzle/DA3-ONNX',
    revision: '9a652222e52fb5fff14cffe1347271a766dee88f',
    asset: 'da3_s_504x378_int8.onnx',
    url: 'https://huggingface.co/ohaiibuzzle/DA3-ONNX/resolve/9a652222e52fb5fff14cffe1347271a766dee88f/da3_s_504x378_int8.onnx',
    sha256: '9194a0d5602d71e6407aabeb50ebe5bde9fb25d0c35514b7ef868219034e14d7',
    bytes: 37_027_601,
    file: 'da3-small/da3_s_504x378_int8.onnx',
    envPathKey: 'AIGC_STUDIO_LOCAL_DEPTH_MODEL',
    envDisableKey: 'AIGC_STUDIO_LOCAL_DEPTH',
    optional: true,
    license: Object.freeze({
      name: 'Apache-2.0',
      kind: 'open',
      commercial: true,
    }),
    input: Object.freeze({
      width: 504,
      height: 378,
      mean: Object.freeze([0.485, 0.456, 0.406]),
      std: Object.freeze([0.229, 0.224, 0.225]),
      inputName: 'image',
      outputName: 'depth',
      // DA3 的相对深度是「远 = 大」；读取端统一转成「近 = 0 / 远 = 1」。
      outputDepthDirection: 'far-large',
    }),
  }),
  Object.freeze({
    id: 'zipdepth-base-fp32',
    task: 'depth',
    label: 'ZipDepth Base (FP32 · 实验性)',
    grade: '轻量 WebGPU · 实验性',
    runtime: 'webgpu',
    preferredEps: Object.freeze(['webgpu', 'wasm']),
    repo: 'Jens-Duttke/ZipDepth-ONNX',
    revision: 'd241f65c06318d4b85d839fa871d489a88f5929d',
    asset: 'zipdepth_fp32_opset17.onnx',
    url: 'https://huggingface.co/Jens-Duttke/ZipDepth-ONNX/resolve/d241f65c06318d4b85d839fa871d489a88f5929d/zipdepth_fp32_opset17.onnx',
    sha256: '0e95c8bf325efc5adbdf1b34b5cce1958670ca02d9a2042d511fcb253ef95d8f',
    bytes: 24_626_515,
    file: 'zipdepth-base/zipdepth_fp32_opset17.onnx',
    optional: true,
    license: Object.freeze({
      name: 'MIT',
      kind: 'open',
      commercial: true,
    }),
    input: Object.freeze({
      width: 384,
      height: 384,
      mean: Object.freeze([0, 0, 0]),
      std: Object.freeze([1, 1, 1]),
      inputName: 'pixel_values',
      outputName: 'predicted_depth',
      outputDepthDirection: 'near-large',
      inputValueRange: 'zero-one',
    }),
  }),
  Object.freeze({
    id: 'rmbg-1.4-q8',
    task: 'cutout',
    label: 'RMBG-1.4 (INT8 · 本机 CPU)',
    grade: '本机 CPU 兼容',
    runtime: 'wasm',
    preferredEps: Object.freeze(['wasm']),
    repo: 'briaai/RMBG-1.4',
    revision: 'da1d078376e6691105a5530a374a010627fc60b5',
    asset: 'onnx/model_quantized.onnx',
    url: 'https://huggingface.co/briaai/RMBG-1.4/resolve/da1d078376e6691105a5530a374a010627fc60b5/onnx/model_quantized.onnx',
    sha256: 'a6648479275dfd0ede0f3a8abc20aa5c437b394681b05e5af6d268250aaf40f3',
    bytes: 44_403_226,
    file: 'rmbg-1.4/model_quantized.onnx',
    envPathKey: 'AIGC_STUDIO_LOCAL_CUTOUT_Q8_MODEL',
    optional: true,
    license: Object.freeze({
      name: 'BRIA RMBG-1.4',
      kind: 'non-commercial',
      commercial: false,
    }),
    input: Object.freeze({
      width: 1024,
      height: 1024,
      mean: Object.freeze([0.5, 0.5, 0.5]),
      std: Object.freeze([1, 1, 1]),
      inputName: 'input',
      outputName: 'output',
    }),
  }),
  Object.freeze({
    id: 'realesrgan-x2plus-fp16',
    task: 'upscale',
    label: 'Real-ESRGAN x2plus (FP16 · 本机 GPU)',
    grade: '本机 WebGPU',
    runtime: 'webgpu',
    preferredEps: Object.freeze(['webgpu']),
    repo: 'skillsafe-ai/realesrgan-x2plus',
    revision: '8166b63ed4baafea3c2867a01050c6af919527d7',
    asset: 'model_fp16.onnx',
    url: 'https://huggingface.co/skillsafe-ai/realesrgan-x2plus/resolve/8166b63ed4baafea3c2867a01050c6af919527d7/model_fp16.onnx',
    sha256: '382dc047b478d71200ff76e9fdb920953106a8ac63380ca7370aba357c44cc5f',
    bytes: 33_771_615,
    file: 'realesrgan-x2plus/model_fp16.onnx',
    envPathKey: 'AIGC_STUDIO_LOCAL_UPSCALE_FP16_MODEL',
    envDisableKey: 'AIGC_STUDIO_LOCAL_UPSCALE',
    optional: true,
    license: Object.freeze({
      name: 'Real-ESRGAN x2plus · BSD-3-Clause',
      kind: 'open',
      commercial: true,
    }),
    input: Object.freeze({
      width: 192,
      height: 192,
      scale: 2,
      tileSize: 192,
      tileStride: 160,
      inputName: 'input',
      outputName: 'output',
    }),
  }),
  Object.freeze({
    id: 'realesrgan-x2plus-fp32',
    task: 'upscale',
    label: 'Real-ESRGAN x2plus (FP32 · 本机兼容)',
    grade: '本机 WASM 兼容',
    runtime: 'wasm',
    preferredEps: Object.freeze(['webgpu', 'wasm']),
    repo: 'skillsafe-ai/realesrgan-x2plus',
    revision: '8166b63ed4baafea3c2867a01050c6af919527d7',
    asset: 'model.onnx',
    url: 'https://huggingface.co/skillsafe-ai/realesrgan-x2plus/resolve/8166b63ed4baafea3c2867a01050c6af919527d7/model.onnx',
    sha256: '7eb5e9eb507df603c0c04b49b23c86a362e0a01575bfbbac891d970f9c331888',
    bytes: 67_076_136,
    file: 'realesrgan-x2plus/model.onnx',
    envPathKey: 'AIGC_STUDIO_LOCAL_UPSCALE_FP32_MODEL',
    envDisableKey: 'AIGC_STUDIO_LOCAL_UPSCALE',
    optional: true,
    license: Object.freeze({
      name: 'Real-ESRGAN x2plus · BSD-3-Clause',
      kind: 'open',
      commercial: true,
    }),
    input: Object.freeze({
      width: 192,
      height: 192,
      scale: 2,
      tileSize: 192,
      tileStride: 160,
      inputName: 'input',
      outputName: 'output',
    }),
  }),
])

/** 随包内置（零下载）及规划中的本机推理引擎，供设置页统一查阅。 */
export const BUILTIN_LOCAL_ENGINES = Object.freeze([
  Object.freeze({
    id: 'vtracer-wasm',
    task: 'vectorize',
    status: 'builtin',
    packageName: '@visioncortex/vtracer',
    runtime: 'node-wasm',
  }),
  Object.freeze({
    id: 'canvas-deterministic',
    task: 'image-ops',
    status: 'builtin',
    packageName: 'Web Canvas / Oklab',
    runtime: 'browser',
  }),
  Object.freeze({
    id: 'sd-cpp-vulkan',
    task: 'generate',
    status: 'configurable',
    provider: 'local-gpu',
    packageName: 'stable-diffusion.cpp (GGUF)',
    runtime: 'vulkan',
  }),
])

const BY_ID = new Map(LOCAL_MODELS.map((item) => [item.id, item]))

/** 按 id 查找本机模型元信息；未登记返回 null。 */
export function localModelById(id) {
  if (typeof id !== 'string' || !id.trim()) return null
  return BY_ID.get(id.trim()) ?? null
}

/** 列出指定任务类型下的全部本机模型（例如 `'vision'` / `'cutout'`）。 */
export function localModelsForTask(task) {
  return LOCAL_MODELS.filter((item) => item.task === task)
}

/**
 * VLM 复盘档位。
 *
 * 默认档是 `precision`（4B Q3_K_S，约 2.34 GB），不是规划初稿设想的 2B —— 实测把真命题与
 * 假命题混在同一张图上时，2B 会以 0.95 置信度虚构画面里不存在的「木船」「雪顶山峰」，
 * 单条隔离提问同样虚构；4B 在同样样张上把三条虚构全部判对。复盘的价值全在判别力，
 * 体积省下的 0.8 GB 换不来任何东西，因此默认走高精档，2B 降为弱机轻量档。
 *
 * 两档共用同一份 llama.cpp 运行时；权重与 mmproj 必须成对就绪才能拉起服务。
 */
export const VLM_TIERS = Object.freeze(['precision', 'standard'])
export const VLM_DEFAULT_TIER = 'precision'

/** 取某档位的三个必需条目（引擎、权重、视觉投影）；未知档位返回 null。 */
export function vlmTierEntries(tier) {
  const wanted = VLM_TIERS.includes(tier) ? tier : VLM_DEFAULT_TIER
  const engine = LOCAL_MODELS.find((item) => item.task === 'prompt-eval' && item.engineBinary)
  const parts = LOCAL_MODELS.filter((item) => item.vlmTier === wanted)
  const weights = parts.find((item) => item.vlmRole === 'weights')
  const mmproj = parts.find((item) => item.vlmRole === 'mmproj')
  if (!engine || !weights || !mmproj) return null
  return { tier: wanted, engine, weights, mmproj, ids: [engine.id, weights.id, mmproj.id] }
}

/** 某档位全部条目的合计下载体积（字节），供设置页一次性展示。 */
export function vlmTierBytes(tier) {
  const entries = vlmTierEntries(tier)
  if (!entries) return 0
  return entries.ids.reduce((sum, id) => sum + (Number(localModelById(id)?.bytes) || 0), 0)
}
