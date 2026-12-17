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

/** @typedef {'vision' | 'cutout' | 'depth' | 'inpaint' | 'upscale'} LocalModelTask */

export const LOCAL_MODELS = Object.freeze([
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
    id: 'lama-inpaint-fp32',
    task: 'inpaint',
    label: 'LaMa Inpainting (FP32 · 本机 CPU)',
    grade: 'LDI 背景补全',
    runtime: 'wasm',
    preferredEps: Object.freeze(['wasm']),
    repo: 'Carve/LaMa-ONNX',
    revision: 'c3c0c9e468934d62e79c329e35d82dd09ff8c444',
    asset: 'lama_fp32.onnx',
    url: 'https://huggingface.co/Carve/LaMa-ONNX/resolve/c3c0c9e468934d62e79c329e35d82dd09ff8c444/lama_fp32.onnx',
    sha256: '1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6',
    bytes: 208_044_816,
    file: 'lama-inpaint/lama_fp32.onnx',
    envPathKey: 'AIGC_STUDIO_LOCAL_INPAINT_MODEL',
    optional: true,
    license: Object.freeze({
      name: 'Apache-2.0',
      kind: 'open',
      commercial: true,
    }),
    input: Object.freeze({
      width: 512,
      height: 512,
      imageInputName: 'image',
      maskInputName: 'mask',
      outputName: 'output',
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
