/**
 * 本机 GPU 推理引擎与绘画权重的单源资产表。
 *
 * 这里只放纯数据，Host、Web Client 与离线测试共用：
 *  - 引擎包与模型权重都按 SHA-256 固定版本，下载后必须逐字节校验；
 *  - 每个 presetId 独立声明文件、体积、最低显存与采样参数；
 *  - 没有可靠 GGUF 转换文件的模型显式标记 `available: false`，不伪造下载地址。
 */

export const LOCAL_GPU_PRESET = 'realvisxl-lightning'
export const LOCAL_GPU_ENGINE_MARKER = 'engine.sha256'

const RELEASE_TAG = 'master-1173-95bb623'
const RELEASE_BASE = `https://github.com/leejet/stable-diffusion.cpp/releases/download/${RELEASE_TAG}`

/**
 * 引擎包。Vulkan 随安装包内置；CUDA 仅在检测到 NVIDIA 独显、用户启用本机引擎时按需准备。
 * `archives` 按顺序解压；CUDA 的 cudart 包提供运行期 DLL。
 */
export const LOCAL_GPU_ENGINE = Object.freeze({
  id: 'vulkan',
  label: 'Vulkan',
  file: 'sd-master-95bb623-bin-win-vulkan-x64.zip',
  url: `${RELEASE_BASE}/sd-master-95bb623-bin-win-vulkan-x64.zip`,
  bytes: 31_164_286,
  sha256: '0cd1da6fd75e941f0b7475a626b6dbd194a43f8509fee5faed23fc6faba4c21d',
  archives: Object.freeze([
    Object.freeze({
      file: 'sd-master-95bb623-bin-win-vulkan-x64.zip',
      url: `${RELEASE_BASE}/sd-master-95bb623-bin-win-vulkan-x64.zip`,
      bytes: 31_164_286,
      sha256: '0cd1da6fd75e941f0b7475a626b6dbd194a43f8509fee5faed23fc6faba4c21d',
    }),
  ]),
})

export const LOCAL_GPU_CUDA_ENGINE = Object.freeze({
  id: 'cuda',
  label: 'CUDA',
  file: 'sd-master-95bb623-bin-win-cuda12-x64.zip',
  url: `${RELEASE_BASE}/sd-master-95bb623-bin-win-cuda12-x64.zip`,
  bytes: 991_734_702,
  sha256: '560ec2d8420345715785f6197e395b95effeee33274925a91c779c9bddb0b985',
  archives: Object.freeze([
    Object.freeze({
      file: 'sd-master-95bb623-bin-win-cuda12-x64.zip',
      url: `${RELEASE_BASE}/sd-master-95bb623-bin-win-cuda12-x64.zip`,
      bytes: 428_282_656,
      sha256: '560ec2d8420345715785f6197e395b95effeee33274925a91c779c9bddb0b985',
    }),
    Object.freeze({
      file: 'cudart-sd-bin-win-cu12-x64.zip',
      url: `${RELEASE_BASE}/cudart-sd-bin-win-cu12-x64.zip`,
      bytes: 563_452_046,
      sha256: 'fe20366827d357c00797eebb58244dddab7fd9a348d70090c3871004c320f38d',
    }),
  ]),
})

export const LOCAL_GPU_ENGINES = Object.freeze({
  vulkan: LOCAL_GPU_ENGINE,
  cuda: LOCAL_GPU_CUDA_ENGINE,
})

function asset(id, label, files, extra = {}) {
  return Object.freeze({
    id,
    label,
    available: true,
    files: Object.freeze(files.map((file) => Object.freeze(file))),
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    ...extra,
  })
}

const REALVIS_REVISION = '91480522810fb0f920f7de5eab984b4eb8569dcf'
const REALVIS_BASE_REVISION = '7e4c2545f4a96f4de154b9bca522bd9da8795b66'
const FLUX_REVISION = '3b1f5a9dc3abb32238b053aeb3d823c30afdacbd'
const FLUX2_BASE_REVISION = 'e7b7dc27f91deacad38e78976d1f2b499d76a294'
const FLUX2_9B_BASE_GGUF_REVISION = '62ede6c5d20015b63112603ae59b556ca75f5bc9'
const QWEN3_4B_REVISION = '22c9fc8a8c7700b76a1789366280a6a5a1ad1120'
const Z_IMAGE_REVISION = 'c61c0e422dc8b541b7548cf33a4ef8302b0f8085'
const Z_IMAGE_BASE_REVISION = 'f332072aa78be7aecdf3ee76d5c247082da564a6'
const QWEN3_4B_INSTRUCT_REVISION = 'a06e946bb6b655725eafa393f4a9745d460374c9'
const CHROMA_GGUF_REVISION = 'd3b77bf4eb5b84c0b50e9a1e83f6e8074ed85f82'
const CHROMA_FLASH_GGUF_REVISION = 'b0a50e822dbd7ade978a76808a395cfb60c8f66f'
const T5XXL_GGUF_REVISION = '005a6ea51a7d0b84d677b3e633bb52a8c85a83d9'
const BIGLUST_V16_REVISION = 'aaf5ea94c0275f2f9f691fd0fd6ab95b5816a8eb'
const LUSTIFY_DMD2_REVISION = '97f25b89261527a471c24220dfc49dbb79eb035d'
const LUSTIFY_ENDGAME_GGUF_REVISION = '3696b14313d923f29c4eb4281e401902a7e7cb3f'
const LUSTIFY_ENDGAME_FP16_REVISION = '48c860f06d94174fb8e1469477630b53a8f16660'
const WAI_ILLUSTRIOUS_V14_REVISION = '597b3a43f33194abf0df44db060c7371c5da00a7'
const WAI_ILLUSTRIOUS_V14_GGUF_REVISION = 'ba8ff42c35042ee5ab719d7390ad442b60e03e9b'
const TAESDXL_REVISION = 'b20258aaef75ef61e659c1e0f14f251cf0ad153e'
const TAEF1_REVISION = 'b1b2d00e9e440cfbf3dedb34266864da86016ceb'
const TAEF2_REVISION = 'bd244ebfe4398c84fbf312a2f1c868c676b500e3'
const FLUX3_KLEIN_GGUF_REVISION = '57dfa91df2284f4985a4107c399d05d12e0f9b63'
const MOSS_IMAGE_GGUF_REVISION = '2df0cb525ccf55467c6f8a9ee52fa8310db23b34'
const MOSS_IMAGE_SFT_REVISION = 'f972bd4b4b9e3852133cc5da954d87bc32cd8fb9'
const KREA2_TURBO_GGUF_REVISION = 'ac1417a9e773b4244b683744b5264f5944d0ff0f'
const QWEN3_VL_4B_GGUF_REVISION = '1cd86afb9a95c410a6038ab3b40d8b578c892266'
const QWEN35_9B_GGUF_REVISION = '3885219b6810b007914f3a7950a8d1b469d598a5'
const WAN21_VAE_REVISION = 'd6258323e18f14c60d37899da97ca555f3118259'

/**
 * 按模型家族（loader）索引的轻量预览解码器（TAE）。
 *
 * 只用于 `--taesd <path> --taesd-preview-only` 的步进预览，终图仍走完整 VAE；
 * 缺失或离线时优雅降级回 `preview: 'proj'`，不阻塞模型就绪状态与正常生图。
 */
export const LOCAL_GPU_PREVIEW_TAE_ASSETS = Object.freeze({
  sdxl: Object.freeze({
    id: 'taesdxl',
    loader: 'sdxl',
    file: 'taesdxl.safetensors',
    url: `https://huggingface.co/madebyollin/taesdxl/resolve/${TAESDXL_REVISION}/diffusion_pytorch_model.safetensors`,
    bytes: 9_793_292,
    sha256: 'ff4824aca94dd6111e0340fa749347fb74101060d9712cb5ef1ca8f1cf17502f',
  }),
  'z-image': Object.freeze({
    id: 'taef1',
    loader: 'z-image',
    file: 'taef1.safetensors',
    url: `https://huggingface.co/madebyollin/taef1/resolve/${TAEF1_REVISION}/diffusion_pytorch_model.safetensors`,
    bytes: 9_848_636,
    sha256: '47a6c2bff850da04b267cab70fe3553fef57255eb9a8e76852baa0a87850e54d',
  }),
  chroma: Object.freeze({
    id: 'taef1',
    loader: 'chroma',
    file: 'taef1.safetensors',
    url: `https://huggingface.co/madebyollin/taef1/resolve/${TAEF1_REVISION}/diffusion_pytorch_model.safetensors`,
    bytes: 9_848_636,
    sha256: '47a6c2bff850da04b267cab70fe3553fef57255eb9a8e76852baa0a87850e54d',
  }),
  flux2: Object.freeze({
    id: 'taef2',
    loader: 'flux2',
    file: 'taef2.safetensors',
    url: `https://huggingface.co/madebyollin/taef2/resolve/${TAEF2_REVISION}/taef2.safetensors`,
    bytes: 10_723_524,
    sha256: '701d31c0ecbef3b609fe236e2e3a65ffb17f3a94237acdd771e8ea3194df557a',
  }),
  flux3: Object.freeze({
    id: 'taef2',
    loader: 'flux3',
    file: 'taef2.safetensors',
    url: `https://huggingface.co/madebyollin/taef2/resolve/${TAEF2_REVISION}/taef2.safetensors`,
    bytes: 10_723_524,
    sha256: '701d31c0ecbef3b609fe236e2e3a65ffb17f3a94237acdd771e8ea3194df557a',
  }),
  moss_image: Object.freeze({
    id: 'taef2',
    loader: 'moss_image',
    file: 'taef2.safetensors',
    url: `https://huggingface.co/madebyollin/taef2/resolve/${TAEF2_REVISION}/taef2.safetensors`,
    bytes: 10_723_524,
    sha256: '701d31c0ecbef3b609fe236e2e3a65ffb17f3a94237acdd771e8ea3194df557a',
  }),
})

/**
 * 按 presetId 索引的本机绘画模型资产。
 *
 * `files[].key` 对应 local-gpu.json 的 modelPath / vaePath / llmPath；
 * 额外文本编码器与独立 VAE 走同一套文件表，setup 会按 key 保存映射。
 */
export const LOCAL_GPU_MODEL_ASSETS = Object.freeze({
  'realvisxl-lightning': asset(
    'realvisxl-lightning',
    'RealVisXL V5 Lightning',
    [
      {
        key: 'modelPath',
        file: 'realvisxl-v5.0-lightning-Q4_K.gguf',
        url: `https://huggingface.co/off-grid-ai/realvisxl-v5.0-lightning-GGUF/resolve/${REALVIS_REVISION}/realvisxl-v5.0-lightning-Q4_K.gguf`,
        bytes: 2_797_755_008,
        sha256: '2c821ab5b61c572b7085d7951e5247a05688e5f77c64d84724073235cb90875e',
      },
      {
        key: 'vaePath',
        file: 'sdxl-vae-fp16-fix.safetensors',
        url: 'https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors',
        bytes: 334_641_162,
        sha256: '235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1',
      },
    ],
    {
      precision: 'Q4_K',
      precisionTier: 'q4',
      minVramMb: 3100,
      loader: 'sdxl',
      splitDiffusion: false,
      sampling: Object.freeze({ sampleMethod: 'euler', scheduler: 'sgm_uniform' }),
    },
  ),
  'flux2-klein-4b': asset(
    'flux2-klein-4b',
    'FLUX.2 Klein 4B',
    [
      {
        key: 'modelPath',
        file: 'flux-2-klein-4b-Q4_0.gguf',
        url: `https://huggingface.co/leejet/FLUX.2-klein-4B-GGUF/resolve/${FLUX_REVISION}/flux-2-klein-4b-Q4_0.gguf`,
        bytes: 2_460_378_560,
        sha256: 'd1023499ef3f2f82ff7c50e6778495195c1b6cc34835741778868428111f9ff4',
      },
      {
        key: 'vaePath',
        file: 'flux2-vae.safetensors',
        url: `https://huggingface.co/black-forest-labs/FLUX.2-klein-4B/resolve/${FLUX2_BASE_REVISION}/vae/diffusion_pytorch_model.safetensors`,
        bytes: 168_120_878,
        sha256: 'ca70d2202afe6415bdbcb8793ba8cd99fd159cfe6192381504d6c4d3036e0f04',
      },
      {
        key: 'llmPath',
        file: 'Qwen3-4B-Q4_K_M.gguf',
        url: `https://huggingface.co/unsloth/Qwen3-4B-GGUF/resolve/${QWEN3_4B_REVISION}/Qwen3-4B-Q4_K_M.gguf`,
        bytes: 2_497_281_312,
        sha256: 'f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a',
      },
    ],
    {
      precision: 'Q4_0',
      precisionTier: 'q4',
      supportsReference: true,
      minVramMb: 5400,
      loader: 'flux2',
      splitDiffusion: true,
      sampling: Object.freeze({ sampleMethod: 'euler', scheduler: 'flux2' }),
    },
  ),
  'z-image-turbo': asset(
    'z-image-turbo',
    'Z-Image Turbo',
    [
      {
        key: 'modelPath',
        file: 'z_image_turbo-Q4_K.gguf',
        url: `https://huggingface.co/leejet/Z-Image-Turbo-GGUF/resolve/${Z_IMAGE_REVISION}/z_image_turbo-Q4_K.gguf`,
        bytes: 3_864_250_304,
        sha256: '14b375ab4f226bc5378f68f37e899ef3c2242b8541e61e2bc1aff40976086fbd',
      },
      {
        key: 'vaePath',
        file: 'z-image-ae.safetensors',
        url: `https://huggingface.co/Tongyi-MAI/Z-Image-Turbo/resolve/${Z_IMAGE_BASE_REVISION}/vae/diffusion_pytorch_model.safetensors`,
        bytes: 167_666_902,
        sha256: 'f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3',
      },
      {
        key: 'llmPath',
        file: 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
        url: `https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/${QWEN3_4B_INSTRUCT_REVISION}/Qwen3-4B-Instruct-2507-Q4_K_M.gguf`,
        bytes: 2_497_281_120,
        sha256: '3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597',
      },
    ],
    {
      precision: 'Q4_K',
      precisionTier: 'q4',
      minVramMb: 7400,
      loader: 'z-image',
      splitDiffusion: true,
      sampling: Object.freeze({ sampleMethod: 'euler' }),
    },
  ),
  'flux2-klein-9b': asset(
    'flux2-klein-9b',
    'FLUX.2 Klein 9B',
    [
      {
        key: 'modelPath', file: 'flux-2-klein-9b-Q4_K_M.gguf',
        url: 'https://huggingface.co/unsloth/FLUX.2-klein-9B-GGUF/resolve/6db9b2d0479c98795589c94c9beef5cc818c6966/flux-2-klein-9b-Q4_K_M.gguf',
        bytes: 5_673_900_320, sha256: '23cadc53168a1b9c607a79d2b8cf942deeb0b48dcdb6024bf757360c7a746c19',
      },
      {
        key: 'vaePath', file: 'flux2-vae-9b.safetensors',
        url: 'https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors',
        bytes: 336_211_292, sha256: '868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3',
      },
      {
        key: 'llmPath', file: 'Qwen3-8B-Q4_K_M.gguf',
        url: 'https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/7c41481f57cb95916b40956ab2f0b139b296d974/Qwen3-8B-Q4_K_M.gguf',
        bytes: 5_027_783_488, sha256: 'd98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785',
      },
    ],
    { precision: 'Q4_K_M', precisionTier: 'q4', gated: false, minVramMb: 10500, loader: 'flux2', splitDiffusion: true, supportsReference: true,
      sampling: Object.freeze({ sampleMethod: 'euler', scheduler: 'flux2' }) },
  ),
  'qwen-image-2.1': asset(
    'qwen-image-2.1',
    'Qwen-Image 2.1',
    [
      {
        key: 'modelPath', file: 'qwen-image-2.1-turbo-Q4_K_M.gguf',
        url: 'https://huggingface.co/unsloth/Qwen-Image-2.1-Turbo-GGUF/resolve/bd53e520a64472adaff780da0b2f2d7eb1605e30/qwen-image-2.1-turbo-Q4_K_M.gguf',
        bytes: 4_199_565_120, sha256: '8940e8b522af886e0c0f5afddf720e82dd223cb9a43580b5f61c4d740452ac20',
      },
      {
        key: 'vaePath', file: 'qwen_image_2.1_vae_bf16.safetensors',
        url: 'https://huggingface.co/Comfy-Org/Qwen-Image-2.1/resolve/aacf31a6d48e707f352ecba714cee0680da3479b/vae/qwen_image_2.1_vae_bf16.safetensors',
        bytes: 675_509_688, sha256: 'bb21f7473051e1ac368515dd3f2e15cd44d7a11748ee8823e1ddca3e4876b7c9',
      },
      {
        key: 'llmPath', file: 'Qwen3VL-8B-Instruct-Q4_K_M.gguf',
        url: 'https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/f982a07559d4a2f6c8744d840bf6fccab30eea96/Qwen3VL-8B-Instruct-Q4_K_M.gguf',
        bytes: 5_027_784_800, sha256: '67d1659bfe71b89d50b45a4ad1a9e5b997e5bb16ce5da66a6a6167abd569e9e2',
      },
      {
        key: 'llmVisionPath', file: 'mmproj-Qwen3VL-8B-Instruct-F16.gguf',
        url: 'https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/f982a07559d4a2f6c8744d840bf6fccab30eea96/mmproj-Qwen3VL-8B-Instruct-F16.gguf',
        bytes: 1_159_029_824, sha256: 'ca524100ebf825c9a870db1c580d03879e0da0ab2541697e2458e64891cf9d38',
      },
    ],
    { precision: 'Q4_K_M', precisionTier: 'q4', minVramMb: 14500, loader: 'qwen-image-2.1', splitDiffusion: true,
      supportsReference: true, maxReferences: 1,
      sampling: Object.freeze({ sampleMethod: 'euler', scheduler: 'discrete', customSigmas: Object.freeze([1, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0]) }) },
  ),
  'chroma1-hd': asset(
    'chroma1-hd',
    'Chroma1-HD Flash',
    [
      {
        key: 'modelPath',
        file: 'Chroma1-HD-Flash-Q4_K_M.gguf',
        url: `https://huggingface.co/silveroxides/Chroma1-Flash-GGUF/resolve/${CHROMA_FLASH_GGUF_REVISION}/Chroma1-HD-Flash-Q4_K_M.gguf`,
        bytes: 5_566_533_792,
        sha256: '59b7ecbc09e8ebe6b260b01da93c9edf465289ef8650e510a637b58a144eaa49',
      },
      {
        key: 'vaePath',
        file: 'z-image-ae.safetensors',
        url: `https://huggingface.co/Tongyi-MAI/Z-Image-Turbo/resolve/${Z_IMAGE_BASE_REVISION}/vae/diffusion_pytorch_model.safetensors`,
        bytes: 167_666_902,
        sha256: 'f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3',
      },
      {
        key: 't5xxlPath',
        file: 't5-v1_1-xxl-encoder-Q4_K_M.gguf',
        url: `https://huggingface.co/city96/t5-v1_1-xxl-encoder-gguf/resolve/${T5XXL_GGUF_REVISION}/t5-v1_1-xxl-encoder-Q4_K_M.gguf`,
        bytes: 2_896_123_072,
        sha256: '6be2b0b7e2de7cf2919340c88cb802a103a997ce46c53131cec91958c1db1af4',
      },
    ],
    {
      mode: 'fast',
      precision: 'Q4_K_M',
      precisionTier: 'q4',
      minVramMb: 9600,
      loader: 'chroma',
      splitDiffusion: true,
      sampling: Object.freeze({ sampleMethod: 'euler', scheduler: 'discrete' }),
    },
  ),
  'biglust-v16': asset(
    'biglust-v16',
    'BigLust v1.6',
    [
      {
        key: 'modelPath',
        file: 'bigLust_v16.safetensors',
        url: `https://huggingface.co/Brandon0922/bigLust_v16.safetensors/resolve/${BIGLUST_V16_REVISION}/bigLust_v16.safetensors`,
        bytes: 6_938_058_338,
        sha256: '4c1e096b9493dbb5c0ab84fd80fd20aa64817544e565dda95a45c637fc839aaf',
      },
      {
        key: 'vaePath',
        file: 'sdxl-vae-fp16-fix.safetensors',
        url: 'https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors',
        bytes: 334_641_162,
        sha256: '235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1',
      },
    ],
    {
      mode: 'quality',
      precision: 'FP16',
      precisionTier: 'full',
      minVramMb: 7500,
      loader: 'sdxl',
      splitDiffusion: false,
      sampling: Object.freeze({ sampleMethod: 'euler', scheduler: 'discrete' }),
    },
  ),
  'lustify-endgame-dmd2': asset(
    'lustify-endgame-dmd2',
    'Lustify Endgame DMD2',
    [
      {
        key: 'modelPath',
        file: 'lustify-sdxl-endgamedmd2-sdxl.gguf',
        url: `https://huggingface.co/HappyAcc/lustify-sdxl-nsfwsfw-endgamedmd2-sdxl-q8_0.gguf/resolve/${LUSTIFY_DMD2_REVISION}/lustify-sdxl-endgamedmd2-sdxl.gguf`,
        bytes: 3_048_578_880,
        sha256: 'a0eded22536aeaef2f8258ce1e01db5e7d8ffce9430ad1c2e626e61199259e86',
      },
      {
        key: 'vaePath',
        file: 'sdxl-vae-fp16-fix.safetensors',
        url: 'https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors',
        bytes: 334_641_162,
        sha256: '235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1',
      },
    ],
    {
      mode: 'fast',
      precision: 'Q8_0',
      precisionTier: 'q8',
      minVramMb: 4200,
      steps: 6,
      cfg: 1.5,
      stepRange: Object.freeze({ min: 4, max: 12, step: 1, fast: 6, balanced: 6, fine: 8 }),
      cfgRange: Object.freeze({ min: 1, max: 2.5 }),
      loader: 'sdxl',
      splitDiffusion: false,
      sampling: Object.freeze({ sampleMethod: 'lcm', scheduler: 'exponential' }),
    },
  ),
  'wai-nsfw-illustrious': asset(
    'wai-nsfw-illustrious',
    'WAI-NSFW-Illustrious v14',
    [
      {
        key: 'modelPath',
        file: 'waiNSFWIllustrious_v140_Q4_K_M.gguf',
        url: `https://huggingface.co/Coercer/waiNSFWIllustrious_v140_GGUF/resolve/${WAI_ILLUSTRIOUS_V14_GGUF_REVISION}/diffusion_models/waiNSFWIllustrious_v140_Q4_K_M.gguf`,
        bytes: 1_633_076_448,
        sha256: '9cc4feb39bacea328eed024d221a77116dca2f613377b0ee349fbda071be8013',
      },
      {
        key: 'clipLPath',
        file: 'waiNSFWIllustrious_v140_clip_l.safetensors',
        url: `https://huggingface.co/Coercer/waiNSFWIllustrious_v140_GGUF/resolve/${WAI_ILLUSTRIOUS_V14_GGUF_REVISION}/clip/waiNSFWIllustrious_v140_clip_l.safetensors`,
        bytes: 123_676_324,
        sha256: 'f7e1ab01e62d61c16b5a4d405e2ac211e754090c172182cec66dd947d2851c76',
      },
      {
        key: 'clipGPath',
        file: 'waiNSFWIllustrious_v140_clip_g.safetensors',
        url: `https://huggingface.co/Coercer/waiNSFWIllustrious_v140_GGUF/resolve/${WAI_ILLUSTRIOUS_V14_GGUF_REVISION}/clip/waiNSFWIllustrious_v140_clip_g.safetensors`,
        bytes: 694_726_188,
        sha256: '590704fc0c33c05184339cc6515b663a4a6286ac204e74b71ae068253dc5e9eb',
      },
      {
        key: 'vaePath',
        file: 'sdxl-vae-fp16-fix.safetensors',
        url: 'https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors',
        bytes: 334_641_162,
        sha256: '235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1',
      },
    ],
    {
      mode: 'fast',
      precision: 'Q4_K_M',
      precisionTier: 'q4',
      minVramMb: 3600,
      loader: 'sdxl',
      splitDiffusion: true,
      sampling: Object.freeze({ sampleMethod: 'euler_a', scheduler: 'discrete' }),
    },
  ),
  'flux3-klein': asset(
    'flux3-klein',
    'FLUX.3 Image Klein',
    [
      {
        key: 'modelPath',
        file: 'flux3-image-klein-Q4_K.gguf',
        url: `https://huggingface.co/leejet/flux-3-image-klein-GGUF/resolve/${FLUX3_KLEIN_GGUF_REVISION}/flux3-image-klein-Q4_K.gguf`,
        bytes: 3_514_023_104,
        sha256: '19ddbfbed61da4bb16ebf169aaf48e9e5db43aba557be1ee537e9f00f586092e',
      },
      {
        key: 'vaePath',
        file: 'flux2-vae-9b.safetensors',
        url: 'https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors',
        bytes: 336_211_292,
        sha256: '868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3',
      },
      {
        key: 'llmPath',
        file: 'Qwen3VL-4B-Instruct-Q4_K_M.gguf',
        url: `https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/${QWEN3_VL_4B_GGUF_REVISION}/Qwen3VL-4B-Instruct-Q4_K_M.gguf`,
        bytes: 2_497_281_664,
        sha256: '66358cb18bb6b3b1b6675aa412c7a88ef01d228f481184d13668e5201c730a0a',
      },
    ],
    {
      mode: 'fast',
      precision: 'Q4_K',
      precisionTier: 'q4',
      gated: false,
      minVramMb: 7600,
      loader: 'flux3',
      splitDiffusion: true,
      sampling: Object.freeze({ sampleMethod: 'euler', scheduler: 'discrete' }),
    },
  ),
  'krea-2': asset(
    'krea-2',
    'Krea 2 Turbo',
    [
      {
        key: 'modelPath',
        file: 'Krea-2-Turbo-Q4_K_M.gguf',
        url: `https://huggingface.co/Abiray/Krea-2-Turbo-GGUF/resolve/${KREA2_TURBO_GGUF_REVISION}/Krea-2-Turbo-Q4_K_M.gguf`,
        bytes: 7_486_289_232,
        sha256: '1e23e478144ce4c1adc6854efe2ff52930a836cf4e0008b6a0e41d235d9bdd07',
      },
      {
        key: 'vaePath',
        file: 'wan_2.1_vae.safetensors',
        url: `https://huggingface.co/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/${WAN21_VAE_REVISION}/split_files/vae/wan_2.1_vae.safetensors`,
        bytes: 253_815_318,
        sha256: '2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b',
      },
      {
        key: 'llmPath',
        file: 'Qwen3VL-4B-Instruct-Q4_K_M.gguf',
        url: `https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/${QWEN3_VL_4B_GGUF_REVISION}/Qwen3VL-4B-Instruct-Q4_K_M.gguf`,
        bytes: 2_497_281_664,
        sha256: '66358cb18bb6b3b1b6675aa412c7a88ef01d228f481184d13668e5201c730a0a',
      },
    ],
    {
      mode: 'fast',
      precision: 'Q4_K_M',
      precisionTier: 'q4',
      gated: false,
      minVramMb: 11500,
      loader: 'krea2',
      splitDiffusion: true,
      sampling: Object.freeze({ sampleMethod: 'euler', scheduler: 'discrete' }),
    },
  ),
  'moss-image': asset(
    'moss-image',
    'MOSS-Image SFT',
    [
      {
        key: 'modelPath',
        file: 'MOSS-Image-SFT-Q4_K.gguf',
        url: `https://huggingface.co/leejet/MOSS-Image-SFT-GGUF/resolve/${MOSS_IMAGE_GGUF_REVISION}/MOSS-Image-SFT-Q4_K.gguf`,
        bytes: 3_327_400_800,
        sha256: '902dbb0364d8b313cd91792b3cfe7c87b987386f0c5414986f3f1027b82b2225',
      },
      {
        key: 'vaePath',
        file: 'flux2-vae-9b.safetensors',
        url: 'https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors',
        bytes: 336_211_292,
        sha256: '868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3',
      },
      {
        key: 'llmPath',
        file: 'Qwen3.5-9B-Q4_K_M.gguf',
        url: `https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/${QWEN35_9B_GGUF_REVISION}/Qwen3.5-9B-Q4_K_M.gguf`,
        bytes: 5_680_522_464,
        sha256: '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8',
      },
      {
        key: 'tokenizerPath',
        file: 'moss-qwen3.5-tokenizer.json',
        url: `https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT/resolve/${MOSS_IMAGE_SFT_REVISION}/tokenizer/tokenizer.json`,
        bytes: 19_989_325,
        sha256: '06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523',
      },
    ],
    {
      mode: 'fast',
      precision: 'Q4_K',
      precisionTier: 'q4',
      gated: false,
      minVramMb: 11500,
      loader: 'moss_image',
      splitDiffusion: true,
      sampling: Object.freeze({ sampleMethod: 'euler', scheduler: 'discrete' }),
    },
  ),
  'sana-sprint-1.6b': Object.freeze({
    id: 'sana-sprint-1.6b',
    label: 'SANA-Sprint 1.6B',
    available: false,
    files: Object.freeze([]),
    bytes: 0,
    minVramMb: 5200,
    reason: '当前官方转换仓库只提供 SANA-Sprint 0.6B 的 GGUF，1.6B 暂无可校验的本机权重。',
  }),
})

/** 兼容旧调用：默认模型（RealVisXL）的权重文件表。 */
export const LOCAL_GPU_WEIGHTS = LOCAL_GPU_MODEL_ASSETS[LOCAL_GPU_PRESET].files

const FLUX_SHARED_FILES = LOCAL_GPU_MODEL_ASSETS['flux2-klein-4b'].files.slice(1)
function fluxVariant(id, file, revision, repo, bytes, sha256, mode, precision) {
  return asset(id, `FLUX.2 Klein ${mode === 'quality' ? 'Base ' : ''}4B ${precision}`, [
    { key: 'modelPath', file, url: `https://huggingface.co/${repo}/resolve/${revision}/${file}`, bytes, sha256 },
    ...FLUX_SHARED_FILES,
  ], { loader: 'flux2', splitDiffusion: true, mode, precision, precisionTier: precision === 'Q8_0' ? 'q8' : 'q4', supportsReference: true,
    minVramMb: precision === 'Q8_0' ? 7400 : 5400, sampling: Object.freeze({ sampleMethod: 'euler', scheduler: 'flux2' }) })
}

/** 高精度本机主干复用同模型的编码器 / VAE；不将云端性能移植为本机实测。 */
function localQ8Variant(presetId, file, url, bytes, sha256, minVramMb) {
  const base = LOCAL_GPU_MODEL_ASSETS[presetId]
  return asset('local-q8', `${base.label} Q8_0`, [
    { key: 'modelPath', file, url, bytes, sha256 },
    ...base.files.filter((item) => item.key !== 'modelPath'),
  ], { ...Object.fromEntries(['loader', 'splitDiffusion', 'supportsReference', 'maxReferences', 'sampling', 'gated'].map((key) => [key, base[key]])),
    mode: 'fast', precision: 'Q8_0', precisionTier: 'q8', minVramMb })
}

/** 非蒸馏原版质量档本机主干，复用同模型的 VAE / 文本编码器，声明独立采样配置。 */
function localQualityVariant(presetId, id, label, file, url, bytes, sha256, precision, precisionTier, minVramMb, samplingOverride = null) {
  const base = LOCAL_GPU_MODEL_ASSETS[presetId]
  return asset(id, label, [
    { key: 'modelPath', file, url, bytes, sha256 },
    ...base.files.filter((item) => item.key !== 'modelPath'),
  ], {
    ...Object.fromEntries(['loader', 'splitDiffusion', 'supportsReference', 'maxReferences', 'sampling', 'gated'].map((key) => [key, base[key]])),
    ...(samplingOverride ? { sampling: Object.freeze(samplingOverride) } : {}),
    mode: 'quality',
    precision,
    precisionTier,
    minVramMb,
  })
}

export const LOCAL_GPU_VARIANT_ASSETS = Object.freeze({
  'realvisxl-lightning::local-q8': localQ8Variant('realvisxl-lightning', 'realvisxl-v5.0-lightning-Q8_0.gguf',
    `https://huggingface.co/off-grid-ai/realvisxl-v5.0-lightning-GGUF/resolve/${REALVIS_REVISION}/realvisxl-v5.0-lightning-Q8_0.gguf`,
    4_180_188_864, '394933bd1db6b2c7792d4a3db05583d571d296b61a6bd6987f1d7d9ae2971c98', 4600),
  'realvisxl-lightning::quality-q4': localQualityVariant('realvisxl-lightning', 'quality-q4', 'RealVisXL V5.0 原版 Q4_K',
    'realvisxl-v5.0-Q4_K.gguf',
    `https://huggingface.co/off-grid-ai/realvisxl-v5.0-GGUF/resolve/${REALVIS_BASE_REVISION}/realvisxl-v5.0-Q4_K.gguf`,
    2_797_755_008, '0b7fe34a9f8e2200e37622a8053f51491f47ce1f518040e26d14211a0b874fa5',
    'Q4_K', 'q4', 3100, { sampleMethod: 'dpm++2m', scheduler: 'karras' }),
  'realvisxl-lightning::quality-q8': localQualityVariant('realvisxl-lightning', 'quality-q8', 'RealVisXL V5.0 原版 Q8_0',
    'realvisxl-v5.0-Q8_0.gguf',
    `https://huggingface.co/off-grid-ai/realvisxl-v5.0-GGUF/resolve/${REALVIS_BASE_REVISION}/realvisxl-v5.0-Q8_0.gguf`,
    4_180_188_864, 'c11beac0aea6a92f6d63349accae77db893f9c67b3e8d310acf6f86d1e2d9a41',
    'Q8_0', 'q8', 4600, { sampleMethod: 'dpm++2m', scheduler: 'karras' }),
  'z-image-turbo::local-q8': localQ8Variant('z-image-turbo', 'z_image_turbo-Q8_0.gguf',
    `https://huggingface.co/leejet/Z-Image-Turbo-GGUF/resolve/${Z_IMAGE_REVISION}/z_image_turbo-Q8_0.gguf`,
    6_577_440_704, 'df1c5baa86d1398c979495a6072dbcee79444fdb884a2445582ba0769c44e9a1', 10200),
  'flux2-klein-9b::local-q8': localQ8Variant('flux2-klein-9b', 'flux-2-klein-9b-Q8_0.gguf',
    'https://huggingface.co/unsloth/FLUX.2-klein-9B-GGUF/resolve/6db9b2d0479c98795589c94c9beef5cc818c6966/flux-2-klein-9b-Q8_0.gguf',
    10_245_691_680, '68957129335ce59ddadcb771f9c375f0ceb587b9c03a104e427fe303d3aab4c6', 15100),
  'flux2-klein-9b::quality-q4': localQualityVariant('flux2-klein-9b', 'quality-q4', 'FLUX.2 Klein Base 9B Q4_K_M',
    'flux-2-klein-base-9b-Q4_K_M.gguf',
    `https://huggingface.co/unsloth/FLUX.2-klein-base-9B-GGUF/resolve/${FLUX2_9B_BASE_GGUF_REVISION}/flux-2-klein-base-9b-Q4_K_M.gguf`,
    5_908_912_416, 'e251d3b2dcd7a2b954754763252a388f0c8fcb992fc5b243d041aa97a3c81668',
    'Q4_K_M', 'q4', 10800),
  'flux2-klein-9b::quality-q8': localQualityVariant('flux2-klein-9b', 'quality-q8', 'FLUX.2 Klein Base 9B Q8_0',
    'flux-2-klein-base-9b-Q8_0.gguf',
    `https://huggingface.co/unsloth/FLUX.2-klein-base-9B-GGUF/resolve/${FLUX2_9B_BASE_GGUF_REVISION}/flux-2-klein-base-9b-Q8_0.gguf`,
    9_978_304_800, '0f625ee27883d25379e897ea7b4328ec13376455bf6c2159f3aef7a801c88f10',
    'Q8_0', 'q8', 14900),
  'qwen-image-2.1::local-q8': localQ8Variant('qwen-image-2.1', 'qwen-image-2.1-turbo-Q8_0.gguf',
    'https://huggingface.co/unsloth/Qwen-Image-2.1-Turbo-GGUF/resolve/bd53e520a64472adaff780da0b2f2d7eb1605e30/qwen-image-2.1-turbo-Q8_0.gguf',
    7_640_860_480, '399d2ddc3636f36456e2f5bfa57187da4e38721bc046430317f42a9eab5b1712', 18000),
  'flux3-klein::local-q8': localQ8Variant('flux3-klein', 'flux3-image-klein-Q8_0.gguf',
    `https://huggingface.co/leejet/flux-3-image-klein-GGUF/resolve/${FLUX3_KLEIN_GGUF_REVISION}/flux3-image-klein-Q8_0.gguf`,
    6_151_716_032, '8b71ffd749bcacbd50cc0acca4f2d31a044c94412743e1e780db99bf13f89752', 10800),
  'krea-2::local-q8': localQ8Variant('krea-2', 'Krea-2-Turbo-Q8_0.gguf',
    `https://huggingface.co/Abiray/Krea-2-Turbo-GGUF/resolve/${KREA2_TURBO_GGUF_REVISION}/Krea-2-Turbo-Q8_0.gguf`,
    13_705_958_734, '8be11f7fa2b63cab28be213246001195ebe04f271a703b351461e0b775e3f775', 18500),
  'moss-image::local-q8': localQ8Variant('moss-image', 'MOSS-Image-SFT-Q8_0.gguf',
    `https://huggingface.co/leejet/MOSS-Image-SFT-GGUF/resolve/${MOSS_IMAGE_GGUF_REVISION}/MOSS-Image-SFT-Q8_0.gguf`,
    5_705_571_168, '740040af6492ae5f951d5b7a8cb56927c1a02e64696f4bd4bd124bb798ce5635', 14500),
  'flux2-klein-4b::local-q8': fluxVariant('local-q8', 'flux-2-klein-4b-Q8_0.gguf', FLUX_REVISION, 'leejet/FLUX.2-klein-4B-GGUF', 4_300_629_440, '0bba6951258ec8f92d51114a8fa13e66828297bfff58a738f52729b3ef66fa28', 'fast', 'Q8_0'),
  'flux2-klein-4b::quality-q4': fluxVariant('quality-q4', 'flux-2-klein-base-4b-Q4_0.gguf', 'd12671125306ca6b5f6db1b33ed4c80c8511a53f', 'leejet/FLUX.2-klein-base-4B-GGUF', 2_460_378_560, 'c3a2854510677b7aa37dd7547d908c54889a76c6d6aa3ffe902fcaa092d1328b', 'quality', 'Q4_0'),
  'flux2-klein-4b::quality-q8': fluxVariant('quality-q8', 'flux-2-klein-base-4b-Q8_0.gguf', 'd12671125306ca6b5f6db1b33ed4c80c8511a53f', 'leejet/FLUX.2-klein-base-4B-GGUF', 4_300_629_440, '197fbc64147d4f0a0ddf4c9e667b05a3790a73ed12f92d391f0f4d286ee30fe8', 'quality', 'Q8_0'),
  'chroma1-hd::local-q8': localQ8Variant('chroma1-hd', 'Chroma1-HD-Flash-Q8_0.gguf',
    `https://huggingface.co/silveroxides/Chroma1-Flash-GGUF/resolve/${CHROMA_FLASH_GGUF_REVISION}/Chroma1-HD-Flash-Q8_0.gguf`,
    9_735_409_824, '8dd6330a785a342a92ffc827979e883dc9504ed262d2cf65c678c0ef1b7f7063', 13800),
  'chroma1-hd::quality-q4': localQualityVariant('chroma1-hd', 'quality-q4', 'Chroma1-HD 原版 Q4_K_M',
    'Chroma1-HD-Q4_K_M.gguf',
    `https://huggingface.co/silveroxides/Chroma1-HD-GGUF/resolve/${CHROMA_GGUF_REVISION}/Chroma1-HD-Q4_K_M.gguf`,
    5_566_533_792, '086f561e371d442b82b2c3689149da75046754c62a35293932cda397fc2bf9d2',
    'Q4_K_M', 'q4', 9600),
  'chroma1-hd::quality-q8': localQualityVariant('chroma1-hd', 'quality-q8', 'Chroma1-HD 原版 Q8_0',
    'Chroma1-HD-Q8_0.gguf',
    `https://huggingface.co/silveroxides/Chroma1-HD-GGUF/resolve/${CHROMA_GGUF_REVISION}/Chroma1-HD-Q8_0.gguf`,
    9_735_409_824, '8c8d66177bfc584573dd21584399ebc1f00bde60acbbc48ac3cc8f58f10c6094',
    'Q8_0', 'q8', 13800),
  'wai-nsfw-illustrious::local-q8': localQ8Variant('wai-nsfw-illustrious', 'waiNSFWIllustrious_v140_Q8_0.gguf',
    `https://huggingface.co/Coercer/waiNSFWIllustrious_v140_GGUF/resolve/${WAI_ILLUSTRIOUS_V14_GGUF_REVISION}/diffusion_models/waiNSFWIllustrious_v140_Q8_0.gguf`,
    2_736_430_048, '9b71b471de72193fec8e2ba937859031c58452fb9a1dc7e3a3d72254396aa9b7', 4800),
  'wai-nsfw-illustrious::quality-fp16': asset('quality-fp16', 'WAI-NSFW-Illustrious v14 FP16', [
    {
      key: 'modelPath',
      file: 'waiNSFWIllustrious_v140.safetensors',
      url: `https://huggingface.co/Ine007/waiNSFWIllustrious_v140/resolve/${WAI_ILLUSTRIOUS_V14_REVISION}/waiNSFWIllustrious_v140.safetensors`,
      bytes: 6_938_040_682,
      sha256: 'bdb59bac77d94ae7a55ff893170f9554c3f349e48a1b73c0c17c0b7c6f4d41a2',
    },
    {
      key: 'vaePath',
      file: 'sdxl-vae-fp16-fix.safetensors',
      url: 'https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors',
      bytes: 334_641_162,
      sha256: '235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1',
    },
  ], {
    loader: 'sdxl',
    splitDiffusion: false,
    mode: 'quality',
    precision: 'FP16',
    precisionTier: 'full',
    minVramMb: 7500,
    sampling: Object.freeze({ sampleMethod: 'euler_a', scheduler: 'discrete' }),
  }),
  'lustify-endgame-dmd2::local-fp16': asset('local-fp16', 'Lustify Endgame DMD2 FP16', [
    {
      key: 'modelPath',
      file: 'lustifySDXLNSFW_endgameDMD2.safetensors',
      url: `https://huggingface.co/xxxpo13/LUSTIFY_SDXL/resolve/${LUSTIFY_ENDGAME_FP16_REVISION}/lustifySDXLNSFW_endgameDMD2.safetensors`,
      bytes: 6_938_066_874,
      sha256: 'd6507210883702affe8ca166274ef9b1bb3a7c45e331a56825712d794d756e89',
    },
    {
      key: 'vaePath',
      file: 'sdxl-vae-fp16-fix.safetensors',
      url: 'https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors',
      bytes: 334_641_162,
      sha256: '235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1',
    },
  ], {
    loader: 'sdxl',
    splitDiffusion: false,
    mode: 'fast',
    precision: 'FP16',
    precisionTier: 'full',
    minVramMb: 7500,
    sampling: Object.freeze({ sampleMethod: 'lcm', scheduler: 'exponential' }),
  }),
  'lustify-endgame-dmd2::quality-fp16': localQualityVariant('lustify-endgame-dmd2', 'quality-fp16', 'Lustify Endgame 原版 FP16',
    'lustifySDXLNSFW_endgame.safetensors',
    `https://huggingface.co/xxxpo13/LUSTIFY_SDXL/resolve/${LUSTIFY_ENDGAME_FP16_REVISION}/lustifySDXLNSFW_endgame.safetensors`,
    6_938_043_264, '8c7b3ca29623c55c876fea72723ab5d464d8606c60056caae40cfbc173beb1f1',
    'FP16', 'full', 7500, { sampleMethod: 'dpm++2m', scheduler: 'karras' }),
  'lustify-endgame-dmd2::quality-q8': localQualityVariant('lustify-endgame-dmd2', 'quality-q8', 'Lustify Endgame 原版 Q8_0',
    'lustify-endgame-Q8_0.gguf',
    `https://huggingface.co/nanxfu/lustify-endgame-gguf/resolve/${LUSTIFY_ENDGAME_GGUF_REVISION}/lustify-endgame-Q8_0.gguf`,
    4_180_189_536, '7a80f52c8fa54aeaf883ceabf53479ccd11458397405ca5cbd147dccf96f81ab',
    'Q8_0', 'q8', 4600, { sampleMethod: 'dpm++2m', scheduler: 'karras' }),
  'lustify-endgame-dmd2::quality-q4': localQualityVariant('lustify-endgame-dmd2', 'quality-q4', 'Lustify Endgame 原版 Q4_K',
    'lustify-endgame-Q4_K.gguf',
    `https://huggingface.co/nanxfu/lustify-endgame-gguf/resolve/${LUSTIFY_ENDGAME_GGUF_REVISION}/lustify-endgame-Q4_K.gguf`,
    2_797_755_680, 'd28ede7cc215d57e3a751f31a825e56fa4e0ff4cab8efd8f7e636cb984cf6a21',
    'Q4_K', 'q4', 3200, { sampleMethod: 'dpm++2m', scheduler: 'karras' }),
})

export function localGpuModelKeyOf(presetId, variantId = '') {
  const id = String(presetId || '').trim()
  if (id.includes('::')) return id
  return !variantId || ['auto', 'full', 'local-q4'].includes(variantId) ? id : `${id}::${variantId}`
}

export function localGpuAssetOf(presetId, variantId = '') {
  const id = typeof presetId === 'string' ? presetId.trim() : ''
  const key = localGpuModelKeyOf(id, variantId)
  return id ? LOCAL_GPU_VARIANT_ASSETS[key] ?? LOCAL_GPU_MODEL_ASSETS[key] ?? null : null
}

/** 本机模型就绪状态与硬件估算分开判断；手动配置的模型也可使用。 */
export function localGpuModelStateOf(presetId, localGpu = null, variantId) {
  const key = localGpuModelKeyOf(presetId, variantId)
  const asset = localGpuAssetOf(key)
  const downloaded = localGpu?.modelStates?.[key]?.ready === true
    || (variantId === undefined && Object.entries(localGpu?.modelStates || {}).some(([id, state]) => id.startsWith(`${presetId}::`) && state.ready === true))
    || (!localGpu?.modelStates && key === presetId && Array.isArray(localGpu?.configuredPresets) && localGpu.configuredPresets.includes(presetId))
  return {
    downloaded,
    downloadable: asset?.available === true,
    supported: downloaded || asset?.available === true,
  }
}

export function localGpuAssetBytesOf(presetId, variantId = '') {
  return localGpuAssetOf(presetId, variantId)?.bytes ?? 0
}

/** 列出指定预设关联的所有本机资产（主条目 + 精度/模式变体）。 */
export function localGpuAssetsForPreset(presetId) {
  const id = typeof presetId === 'string' ? presetId.trim() : ''
  if (!id) return []
  const list = []
  const base = LOCAL_GPU_MODEL_ASSETS[id]
  if (base) {
    const defaultVariantId = id === 'flux2-klein-4b' ? 'local-q4' : ''
    list.push({
      ...base,
      key: id,
      presetId: id,
      variantId: defaultVariantId,
      mode: base.mode || 'fast',
      precision: base.precision || (id === 'flux2-klein-4b' ? 'Q4_0' : ''),
    })
  }
  const prefix = `${id}::`
  for (const [key, item] of Object.entries(LOCAL_GPU_VARIANT_ASSETS)) {
    if (!key.startsWith(prefix) || !item) continue
    list.push({
      ...item,
      key,
      presetId: id,
      variantId: item.id,
      mode: item.mode || 'fast',
      precision: item.precision || '',
    })
  }
  return list
}

/** 返回全部已登记的本机生图资产与变体列表，供设置页统一管理。 */
export function localGpuAllModelAssets() {
  const seen = new Set()
  const list = []
  for (const presetId of Object.keys(LOCAL_GPU_MODEL_ASSETS)) {
    for (const item of localGpuAssetsForPreset(presetId)) {
      if (seen.has(item.key)) continue
      seen.add(item.key)
      list.push(item)
    }
  }
  return list
}

/** 从 `/api/state.localGpu` 推导已在本地就绪的文件名集合（含共享 VAE / 文本编码器）。 */
export function localGpuReadyFilesOf(localGpu = null) {
  const set = new Set()
  if (Array.isArray(localGpu?.readyFiles)) {
    for (const name of localGpu.readyFiles) {
      if (typeof name === 'string' && name) set.add(name)
    }
  }
  const states = localGpu?.modelStates
  if (states && typeof states === 'object') {
    for (const [key, state] of Object.entries(states)) {
      if (!state || state.ready !== true) continue
      const asset = localGpuAssetOf(key)
      for (const file of asset?.files ?? []) {
        if (file?.file) set.add(file.file)
      }
    }
  }
  return set
}

/** 扣除本地已就绪的共享文件后，计算某资产还需增量下载的字节数。 */
export function localGpuNeededBytesOf(asset, localGpuOrReadyFiles = null) {
  if (!asset || asset.available === false) return 0
  const files = Array.isArray(asset.files) ? asset.files : []
  const readySet = localGpuOrReadyFiles instanceof Set
    ? localGpuOrReadyFiles
    : localGpuReadyFilesOf(localGpuOrReadyFiles)
  if (readySet.size === 0) return asset.bytes ?? 0
  return files.reduce((sum, file) => sum + (readySet.has(file.file) ? 0 : (Number(file.bytes) || 0)), 0)
}

/** 按文件名去重统计已就绪本机生图模型在磁盘上的实际总字节数。 */
export function localGpuDiskUsageBytesOf(localGpu = null) {
  const states = localGpu?.modelStates
  if (!states || typeof states !== 'object') return 0
  const seen = new Map()
  for (const [key, state] of Object.entries(states)) {
    if (!state || state.ready !== true) continue
    const asset = localGpuAssetOf(key)
    for (const file of asset?.files ?? []) {
      if (file?.file && !seen.has(file.file)) seen.set(file.file, Number(file.bytes) || 0)
    }
  }
  let total = 0
  for (const bytes of seen.values()) total += bytes
  return total
}

export function localGpuPreviewTaeOf(loaderOrPresetId, variantId = '') {
  const key = typeof loaderOrPresetId === 'string' ? loaderOrPresetId.trim() : ''
  if (!key) return null
  if (LOCAL_GPU_PREVIEW_TAE_ASSETS[key]) return LOCAL_GPU_PREVIEW_TAE_ASSETS[key]
  const loader = localGpuAssetOf(key, variantId)?.loader
  return loader ? LOCAL_GPU_PREVIEW_TAE_ASSETS[loader] ?? null : null
}

export function localGpuEngineOf(backend = 'vulkan') {
  return LOCAL_GPU_ENGINES[backend === 'cuda' ? 'cuda' : 'vulkan']
}
