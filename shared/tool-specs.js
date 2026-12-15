/**
 * Agent / MCP 工具规格的唯一来源：名称、描述与 JSON Schema 参数。
 *
 * 为什么独立成 shared 模块（M3.3）：
 *  - 本地 Agent（`server/tools.js`）与外部 MCP Server（`mcp/server.mjs`）必须看到同一套
 *    工具名与参数边界；两边各抄一份迟早漂移，模型会调用一个「服务端不认识」的参数；
 *  - 本文件只允许纯数据与纯函数（不 import `node:*`、不持有队列/会话），MCP 进程可以
 *    在没有 Electron / 本地服务的情况下直接读它；
 *  - `server/tools.js` 只负责给这些规格附加 `execute`，不重复写描述。
 *
 * 参数边界仍来自 `shared/contract.js` 的 LIMITS（唯一来源）；模型目录来自
 * `shared/models-guide.js`，配方来自 `shared/recipes.js`。
 */

import { LIMITS, MESH3D, PROVIDER_IDS, UPSCALE, VIDEO, WORKSHOP, WORKSHOP_PIPELINE } from './contract.js'
import { DEFAULT_PRESET, PRESETS, presetById } from './models.js'
import { LORA_SCALE_BOUNDS, styleLoraCatalogText } from './game-styles.js'
import { LORA_FAMILIES } from './lora-card.js'
import { CLOUD_PRESET_ID_PATTERN, allCloudPresetsFor } from './image-providers.js'
import { modelCatalogText, modelUsageLine } from './models-guide.js'
import { RECIPES, RECIPE_CATEGORIES, SUBJECT_PLACEHOLDER, searchRecipes } from './recipes.js'
import { PHOTO_RETOUCH_CATEGORIES, PHOTO_RETOUCH_RECIPES } from './photo-recipes.js'

/** 产物目录名（与 `server/paths.js` 的 OUTPUT_DIR 一致；test/tool-specs.mjs 会断言）。 */
const OUTPUT_DIR = 'outputs'

const defaultPreset = presetById(DEFAULT_PRESET)
const sizeLabel = `${defaultPreset.size}²`
// 文生图工具的 presetId 取值域：本地预设剔除 inpaintOnly 专用权重（只能带蒙版提交），
// 并并入商业生图 API 的云端预设（`cloud:<vendor>:<model>`）——云端模型由
// `shared/image-providers.js` 生成，不在 models/*.json 里，但同样可以文生图。
const textToImagePresetIds = [
  ...PRESETS.filter((preset) => preset.inpaintOnly !== true).map((preset) => preset.id),
  ...allCloudPresetsFor(null, { includeAllBuiltins: true })
    .filter((preset) => preset && preset.mediaType !== 'video' && preset.inpaintOnly !== true)
    .map((preset) => preset.id),
]
// 云端模型摘要（进 imagen_generate 描述）：说明云端 id 写法与 provider 提交形状。
const cloudCatalog = allCloudPresetsFor(null, { includeAllBuiltins: true })
  .filter((preset) => preset && preset.mediaType !== 'video' && preset.inpaintOnly !== true)
  .map((preset) => modelUsageLine(preset))
  .filter(Boolean)
  .join('\n')
const modelCatalog = modelCatalogText({ textToImageOnly: true })
const videoPresets = [
  ...PRESETS.filter((preset) => preset && preset.mediaType === 'video'),
  ...allCloudPresetsFor(null, { includeAllBuiltins: true }).filter((preset) => preset && preset.mediaType === 'video'),
]
const videoPresetIds = videoPresets.map((preset) => preset.id)
const videoCatalog = videoPresets
  .map((preset) => {
    const label = preset.label && preset.label !== preset.id ? `${preset.label}（${preset.id}）` : preset.id
    const desc = preset.description?.zh || preset.description?.en || ''
    return `- ${label}${desc ? `：${desc}` : ''}`
  })
  .join('\n')
const recipesDefaultLimit = searchRecipes().limit

/**
 * 文生图 presetId 的 JSON Schema。
 *
 * 内置预设 / 内置云端模型用 `enum`（列表里已剔除 inpaintOnly 与视频模型）；
 * 自定义端点模型（`cloud:custom:<model>`）的 id 由用户在设置里填写、无法静态枚举，
 * 只能用 pattern 放行——否则严格校验枚举的模型 API 会直接拒传自定义模型 id。
 * 动态值不会因此失控：执行侧 `presetIdOf` / JobQueue 仍按真实预设目录校验。
 */
function textToImagePresetSchema(description) {
  return {
    type: 'string',
    anyOf: [
      { enum: textToImagePresetIds },
      { type: 'string', pattern: CLOUD_PRESET_ID_PATTERN },
    ],
    description,
  }
}

/**
 * 云端模型的执行来源：`presetId` 是 `cloud:*` 时宿主会自动按 `cloud-api` 入队，
 * 显式传 `cloud-api` 等价；本地 / Worker 模型省略。
 */
const CLOUD_PROVIDER_PARAMETER = Object.freeze({
  type: 'string',
  enum: ['cloud-api'],
  description:
    '可选：presetId 是商业生图 API 模型（cloud:<vendor>:<model>）时会自动按 cloud-api 执行，' +
    '显式传 cloud-api 等价（按张计费、无需 GPU 会话）；本地 / Worker 模型省略该字段。',
})

const loraParameters = {
  type: 'object',
  additionalProperties: false,
  description:
    '可选：风格 LoRA（FLUX.2 / SDXL / Z-Image，非 cloud-api）。' +
    '传 { id, scale? } 选内置 LoRA，或传 { repo, weight, scale?, trigger? } 挂载自定义 HF LoRA',
  properties: {
    id: { type: 'string', description: '内置风格 LoRA id（见工具说明中的 LoRA 列表，或 none）' },
    repo: { type: 'string', description: '自定义 Hugging Face 仓库，格式 owner/repo' },
    weight: { type: 'string', description: '自定义权重文件名，必须以 .safetensors 结尾' },
    family: { type: 'string', enum: [...LORA_FAMILIES], description: '自定义 LoRA 的底座家族；旧格式缺省 flux2' },
    basePresetId: { type: 'string', description: '自定义 LoRA 对应的具体模型预设 id' },
    source: { type: 'string', enum: ['local'], description: '引用已导入的本地资产，仅 local-gpu' },
    assetId: { type: 'string', description: '界面导入返回的 SHA-256 资产 ID；不能传磁盘路径' },
    scale: {
      type: 'number',
      description: `LoRA 强度 ${LORA_SCALE_BOUNDS.min}-${LORA_SCALE_BOUNDS.max}，默认 ${LORA_SCALE_BOUNDS.default}`,
    },
    trigger: { type: 'string', description: '可选触发词，提交时自动前置到提示词开头' },
  },
}

const controlnetParameters = {
  type: 'object',
  additionalProperties: false,
  description:
    '可选：SDXL ControlNet 结构控制（可传 imagen_poses 返回的 poseId 自动拉取深度图，或传 outputs/ 内控制图路径 imagePath）。' +
    '仅支持 supportsControlNet 模型（如 BigLust / RealVisXL / WAI）；不可与 references 多图参考或蒙版同时使用',
  properties: {
    poseId: { type: 'string', description: '来自 imagen_poses 的姿势 ID（自动取深度图，默认 mode="depth"）' },
    imagePath: { type: 'string', description: `可选：工作区 ${OUTPUT_DIR}/ 内控制图相对路径（与 poseId 二选一）` },
    mode: {
      type: 'string',
      enum: [...LIMITS.control.modes],
      description: `控制模式：${LIMITS.control.modes.join(' / ')}（传入 poseId 时默认 depth）`,
    },
    strength: {
      type: 'number',
      description: `控制权重 ${LIMITS.control.strength.min}-${LIMITS.control.strength.max}（默认 ${LIMITS.control.strength.default}）`,
    },
    end: {
      type: 'number',
      description: `控制结束比例 ${LIMITS.control.end.min}-${LIMITS.control.end.max}（默认 ${LIMITS.control.end.default}）`,
    },
    invert: { type: 'boolean', description: '可选：是否反相控制图（白底黑线转黑底白线时传 true，depth 保持 false）' },
  },
}

const referenceParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['path'],
  description:
    `可选：单张 ${OUTPUT_DIR}/ 内作品作为 SDXL 整图垫图（img2img；可调 strength 重绘强度，可与 controlnet 组合）。` +
    '与 references（多图原生参考）互斥，不可同时传入',
  properties: {
    path: { type: 'string', description: `源图相对路径，必须是 ${OUTPUT_DIR}/ 内的作品` },
    strength: {
      type: 'number',
      description: `重绘强度 ${LIMITS.strength.min}-${LIMITS.strength.max}（默认 ${LIMITS.strength.default}）；越小越贴近原图，越大越放飞`,
    },
  },
}

const generateParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: {
    groupId: { type: 'string', description: '可选：任务组 ID，同组任务在队列内折叠展示' },
    groupLabel: { type: 'string', description: '可选：任务组展示名称' },
    dependsOn: { type: 'array', items: { type: 'string' }, description: '可选：等待全部前置任务完成后执行；失败或取消会级联取消下游' },
    inputBinding: { type: 'object', additionalProperties: false, required: ['referenceFromJob'], properties: {
      referenceFromJob: { type: 'string' }, imageIndex: { type: 'integer', minimum: 0 },
    }, description: '可选：以前置任务的指定产物作为参考图' },
    prompt: { type: 'string', description: `画面描述，默认不超过 ${LIMITS.prompt.maxChars} 字符；模型声明更长上限时按模型目录，可直接保留布局 JSON` },
    negativePrompt: {
      type: 'string',
      description:
        '排除项（反向提示词）。只在所选模型真的消费负向词且 CFG > 0 时生效：' +
        'CFG=0 的极速模型或不支持负向词的模型会忽略它（各模型能力见工具说明的模型库），' +
        '需要排除内容时改用正面描述',
    },
    presetId: textToImagePresetSchema(
      `模型预设 id（本地预设或商业 API 的 cloud:<vendor>:<model>，自定义端点写成 cloud:custom:<model>）；` +
      `默认 ${DEFAULT_PRESET}（${sizeLabel}，${defaultPreset.steps} 步，约 ${Math.round(defaultPreset.steadySeconds)} 秒）。` +
      '具体写法与专长见工具说明的模型库；不确定时保持默认',
    ),
    provider: CLOUD_PROVIDER_PARAMETER,
    width: { type: 'integer', description: `宽度 ${LIMITS.width.min}-${LIMITS.width.max}，默认取预设；最终还受所选模型 sizeRange / maxPixels 约束` },
    height: { type: 'integer', description: `高度 ${LIMITS.height.min}-${LIMITS.height.max}，默认取预设；最终还受所选模型 sizeRange / maxPixels 约束` },
    steps: { type: 'integer', description: `采样步数 ${LIMITS.steps.min}-${LIMITS.steps.max}，默认取预设` },
    cfg: { type: 'number', description: `CFG ${LIMITS.cfg.min}-${LIMITS.cfg.max}，默认取预设` },
    seed: { type: 'integer', description: '随机种子，省略则随机' },
    count: { type: 'integer', description: `张数 ${LIMITS.count.min}-${LIMITS.count.max}，默认 ${LIMITS.count.min}` },
    waitSeconds: {
      type: 'integer',
      description: `最多等待多少秒（${LIMITS.waitSeconds.min}-${LIMITS.waitSeconds.max}，默认 ${LIMITS.waitSeconds.default}）。首次生成需要排队与加载模型时可能超时，超时后任务仍在后台继续`,
    },
    saveTo: {
      type: 'string',
      description:
        '可选：把图片同时交付到工作区内的相对路径，例如 docs/assets/hero。' +
        '未写扩展名时自动补 .png；count 大于 1 时按 -01、-02 追加序号；' +
        '只接受相对路径（不允许绝对路径、..、outputs/ 或 .aigc-studio/）。原始归档照常生成在 outputs/',
    },
    variantId: {
      type: 'string',
      description: '可选：云端 auto/full 使用全精度，FLUX.2 Klein 4B 可选 quality 质量底座；本机 full 为默认Q4、local-q8 为Q8，Klein 4B 另有 local-q4 / quality-q4 / quality-q8。质量档默认32步CFG4。',
    },
    generationTier: {
      type: 'string', enum: ['default', 'fast', 'quality'],
      description: '可选：固定当前来源下的出图档位。仅适用于已维护模型；自动推荐尚未验收时会拒绝。与显式 variantId 同传须一致。',
    },
    runtimePlan: {
      type: 'object', additionalProperties: false,
      required: ['modelId', 'generationTier', 'editionId', 'planId', 'planRevision', 'planDigest', 'providerId'],
      description: '可选：原样使用历史返回的完整方案身份复现；不可用时明确失败，不自动替换。',
      properties: {
        modelId: { type: 'string' }, generationTier: { type: 'string' }, editionId: { type: 'string' },
        planId: { type: 'string' }, planRevision: { type: 'integer', minimum: 1 },
        planDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' }, providerId: { type: 'string' },
      },
    },
    lora: loraParameters,
    loras: {
      type: 'array',
      minItems: 1,
      maxItems: 6,
      items: loraParameters,
      description: '可选：LoRA 列表（优先使用 loraRecipeId 复用已保存配方；当前单图生成仅支持挂载 1 个 LoRA，视频双专家模型支持多槽）',
    },
    loraRecipeId: {
      type: 'string',
      description: '可选：已保存的自定义 LoRA 配方 id（来自 imagen_loras 的 source="recipes"），提交时自动展开底座、LoRA、默认步数/CFG 与前缀词',
    },
    controlnet: controlnetParameters,
    reference: referenceParameters,
    references: {
      type: 'array',
      items: { type: 'string' },
      description:
        `可选：1-${LIMITS.referenceImages.maxCount} 张 ${OUTPUT_DIR}/ 内已有作品作为模型原生参考图` +
        '（仅 supportsReference 模型支持，如 flux2-klein-4b；与 reference 单图垫图互斥）。' +
        `每张不超过 ${Math.round((LIMITS.referenceImages.maxBytes / 1024 / 1024) * 10) / 10} MB、只接受 PNG / JPEG；` +
        '参考图只作为图像条件，出图尺寸仍由 width / height 决定',
    },
  },
}

const upscaleParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['path'],
  properties: {
    path: {
      type: 'string',
      description:
        `工作区相对的源图路径，必须是 ${OUTPUT_DIR}/ 内的作品，例如 ${OUTPUT_DIR}/20260101-120000-j_1a2b3c4d/01.png。` +
        `源图长边不能超过 ${UPSCALE.maxInputEdge}px（输出长宽固定 ×${UPSCALE.factor}）`,
    },
    waitSeconds: {
      type: 'integer',
      description: `最多等待多少秒（${LIMITS.waitSeconds.min}-${LIMITS.waitSeconds.max}，默认 ${LIMITS.waitSeconds.default}）。超时后任务仍在后台继续`,
    },
    saveTo: {
      type: 'string',
      description:
        '可选：把放大结果同时交付到工作区内的相对路径，例如 docs/assets/hero-upscaled。' +
        '未写扩展名时自动补 .png；只接受相对路径（不允许绝对路径、..、outputs/ 或 .aigc-studio/）。原始归档照常生成在 outputs/',
    },
  },
}

const sessionParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: ['start', 'stop', 'status'] },
    presetId: { type: 'string', enum: PRESETS.map((preset) => preset.id) },
    generationTier: generateParameters.properties.generationTier,
    variantId: generateParameters.properties.variantId,
    runtimePlan: generateParameters.properties.runtimePlan,
  },
}

const historyParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: {
      type: 'integer',
      description: `返回条数 ${LIMITS.historyTool.defaultLimit}-${LIMITS.historyTool.maxLimit}，默认 ${LIMITS.historyTool.defaultLimit}`,
    },
  },
}

const cancelParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['jobId'],
  properties: {
    jobId: { type: 'string', description: '要取消的任务 ID（来自 imagen_generate 返回结果）' },
  },
}

const batchItemParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: {
    prompt: { type: 'string', description: `画面描述，默认不超过 ${LIMITS.prompt.maxChars} 字符；模型声明更长上限时按模型目录，可直接保留布局 JSON` },
    negativePrompt: {
      type: 'string',
      description:
        '本条任务的排除项（反向提示词）。只在所选模型消费负向词且 CFG > 0 时生效，' +
        '不支持负向词的模型会忽略它；需要排除内容时改用正面描述',
    },
    seed: { type: 'integer', description: '本条任务的随机种子，省略则随机' },
    saveTo: {
      type: 'string',
      description:
        '可选：把本条产物同时交付到工作区内的相对路径，例如 docs/assets/hero。' +
        '未写扩展名时自动补 .png；只接受相对路径（不允许绝对路径、..、outputs/ 或 .aigc-studio/）；多条任务不要使用同一个 saveTo',
    },
  },
}

const batchParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    groupLabel: { type: 'string', description: '可选：批次展示名称' },
    items: {
      type: 'array',
      minItems: 1,
      maxItems: LIMITS.batch.maxItems,
      items: batchItemParameters,
      description: `任务列表，1-${LIMITS.batch.maxItems} 条；每条独立入队、独立成败，单条失败不影响其余任务`,
    },
    presetId: textToImagePresetSchema(
      `公共模型预设（本地预设或商业 API 的 cloud:<vendor>:<model>，自定义端点写成 cloud:custom:<model>），` +
      `对全部条目生效；默认 ${DEFAULT_PRESET}（${sizeLabel}，${defaultPreset.steps} 步）。` +
      '具体写法与专长见 imagen_generate 的模型库',
    ),
    provider: CLOUD_PROVIDER_PARAMETER,
    generationTier: generateParameters.properties.generationTier,
    runtimePlan: generateParameters.properties.runtimePlan,
    variantId: {
      type: 'string',
      description: '可选：全部条目共用的模式或精度档位 id（云端 auto / full / quality；本机 full / local-q8，Klein 4B 另有 local-q4 / quality-q4 / quality-q8）',
    },
    lora: generateParameters.properties.lora,
    width: { type: 'integer', description: `公共宽度 ${LIMITS.width.min}-${LIMITS.width.max}，默认取预设；最终还受所选模型 sizeRange / maxPixels 约束` },
    height: { type: 'integer', description: `公共高度 ${LIMITS.height.min}-${LIMITS.height.max}，默认取预设；最终还受所选模型 sizeRange / maxPixels 约束` },
    steps: { type: 'integer', description: `公共采样步数 ${LIMITS.steps.min}-${LIMITS.steps.max}，默认取预设` },
    cfg: { type: 'number', description: `公共 CFG ${LIMITS.cfg.min}-${LIMITS.cfg.max}，默认取预设` },
    waitSeconds: {
      type: 'integer',
      description:
        `本次调用的总等待预算（${LIMITS.waitSeconds.min}-${LIMITS.waitSeconds.max} 秒，默认 ${LIMITS.waitSeconds.default}），不是每条任务的单独预算：` +
        '预算用尽后返回已完成与未完成情况，未完成任务仍在后台继续，可用返回的 jobId 配合 imagen_job_status 查询',
    },
    loras: generateParameters.properties.loras,
    loraRecipeId: generateParameters.properties.loraRecipeId,
    controlnet: controlnetParameters,
    references: {
      type: 'array',
      items: { type: 'string' },
      description:
        `可选：全部条目共用的 ${LIMITS.referenceImages.maxCount} 张以内模型原生参考图（${OUTPUT_DIR}/ 内作品路径，仅 supportsReference 模型），` +
        '适合同主角批量分镜；与 reference 单图垫图互斥',
    },
  },
}

const recipesParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    domain: {
      type: 'string',
      enum: ['generation', 'photo-retouch'],
      description:
        '检索领域：generation（默认，文生图风格配方）或 photo-retouch（照片后期提示词图鉴，按色调、光影、人像和胶片风格查找）。',
    },
    keyword: {
      type: 'string',
      description: '风格关键词，例如 日系、赛博霓虹、极简海报；多个词用空格或逗号分隔，需全部命中',
    },
    category: {
      type: 'string',
      enum: RECIPE_CATEGORIES.map((item) => item.id),
      description: `文生图分类：${RECIPE_CATEGORIES.map((item) => `${item.id}（${item.label}）`).join('、')}。photo-retouch 领域请使用 photoCategory。`,
    },
    photoCategory: {
      type: 'string',
      enum: PHOTO_RETOUCH_CATEGORIES.map((item) => item.id),
      description: `照片后期分类（domain=photo-retouch）：${PHOTO_RETOUCH_CATEGORIES.map((item) => `${item.id}（${item.label}）`).join('、')}`,
    },
    presetId: {
      type: 'string',
      enum: PRESETS.map((preset) => preset.id),
      description: '按适配的模型预设过滤，例如 anima-turbo-v1.1',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: '按标签过滤，需全部命中；标签示例见返回结果',
    },
    limit: {
      type: 'integer',
      description:
        `文生图领域返回条数 1-${RECIPES.length}，默认 ${recipesDefaultLimit}；` +
        `photo-retouch 领域返回条数 1-${PHOTO_RETOUCH_RECIPES.length}。`,
    },
  },
}

const WORKSHOP_OPS = Object.freeze([
  WORKSHOP.cutout.op,
  WORKSHOP.pbr.op,
  WORKSHOP.depth.op,
  WORKSHOP.relight.op,
  'vectorize',
])

const WORKSHOP_MAX_BATCH = LIMITS.batch.maxItems

const workshopParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['op'],
  properties: {
    op: {
      type: 'string',
      enum: [...WORKSHOP_OPS],
      description:
        '工坊算子：cutout（GPU 抹除背景输出透明 PNG）、pbr（GPU 拆解 Albedo/Normal/Roughness/Metallic 四通道）、' +
        'depth（GPU 深度估计）、relight（GPU 重打光）、vectorize（本机零显存 WASM VTracer 转为可编辑 SVG）',
    },
    path: {
      type: 'string',
      description: `单张源图路径，必须是 ${OUTPUT_DIR}/ 内的作品（与 paths 二选一）`,
    },
    paths: {
      type: 'array',
      minItems: 1,
      maxItems: WORKSHOP_MAX_BATCH,
      items: { type: 'string' },
      description: `批量源图路径列表（1-${WORKSHOP_MAX_BATCH} 张，均为 ${OUTPUT_DIR}/ 内作品；与 path 二选一）。单张失败不阻断同批其余图片`,
    },
    model: {
      type: 'string',
      description: '可选：指定 GPU 工坊算子模型（如 cutout 可选 birefnet / rmbg2；pbr 可选 chord / marigold），省略使用默认模型',
    },
    execution: {
      type: 'string',
      enum: ['local', 'cloud'],
      description: '可选：GPU 算子执行位置（仅支持本机 CUDA 混合调度的模型可传 local），省略由宿主自动选择',
    },
    saveTo: {
      type: 'string',
      description:
        '可选：仅用于单张 vectorize，将生成的 SVG 同时交付到工作区相对路径（未写扩展名自动补 .svg，不允许绝对路径、..、outputs/ 或 .aigc-studio/）',
    },
    waitSeconds: {
      type: 'integer',
      description:
        `可选：GPU 算子总等待秒数（${LIMITS.waitSeconds.min}-${LIMITS.waitSeconds.max}，默认 ${LIMITS.waitSeconds.default}）；` +
        'vectorize 本机直算会立即返回。超时不影响后台任务继续执行，可用返回的 jobId 配合 imagen_job_status 查询',
    },
  },
}

const lorasParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    keyword: {
      type: 'string',
      description: '可选：按名称、标签、触发词或说明模糊检索，多词用空格或逗号分隔',
    },
    family: {
      type: 'string',
      enum: [...LORA_FAMILIES],
      description: `可选：按底座家族过滤（${LORA_FAMILIES.join(' / ')}）`,
    },
    source: {
      type: 'string',
      enum: ['all', 'builtin', 'local', 'recipes'],
      description: '可选：检索范围——all（默认，全部）、builtin（内置风格 LoRA）、local（已导入本地 LoRA 卡片）、recipes（已保存自定义 LoRA 配方）',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 20,
      description: '可选：每类返回条数上限（1-20，默认 10）',
    },
  },
}

const posesParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    keyword: {
      type: 'string',
      description: '可选：中文动作或场景关键词（如 挥剑、跳跃、坐姿、叉腰），多词用空格分隔',
    },
    category: {
      type: 'string',
      description: '可选：按姿势分类过滤（如 站姿、动作、可爱系等）',
    },
    angle: {
      type: 'string',
      enum: ['正面', '斜侧', '侧面', '俯视', '仰视'],
      description: '可选：筛选包含指定机位视角的姿势（正面 / 斜侧 / 侧面 / 俯视 / 仰视）',
    },
    sfw: {
      type: 'boolean',
      description: '可选：是否仅检索默认 SFW 安全集（默认 true）',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 20,
      description: '可选：返回姿势组数量上限（1-20，默认 8）',
    },
  },
}

const MESH3D_PRESET_IDS = MESH3D.models.map((model) => model.id)

const mesh3dParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['path'],
  properties: {
    action: {
      type: 'string',
      enum: ['generate', 'paint'],
      description:
        '操作模式：generate 从参考图生成 3D 模型（默认）；paint 对已有白模 GLB 重烘焙 PBR 贴图（需同时提供 meshPath 与 path 源图）',
    },
    path: {
      type: 'string',
      description:
        `源图路径，必须是 ${OUTPUT_DIR}/ 内的作品，且是带透明背景的单物体 RGBA PNG / WebP。` +
        `长边需在 ${MESH3D.minInputEdge}-${MESH3D.maxInputEdge}px 之间；没有透明通道会被拒绝，` +
        '请先用 imagen_workshop 的 cutout 算子去背',
    },
    meshPath: {
      type: 'string',
      description:
        `仅 action="paint" 时必填：工作区 ${OUTPUT_DIR}/ 内已有的 .glb 几何白模路径（体积 <= ${Math.round(MESH3D.paint.maxMeshBytes / 1024 / 1024)} MB），` +
        '将结合 path 源图为其重烘焙 PBR 贴图',
    },
    presetId: {
      type: 'string',
      enum: MESH3D_PRESET_IDS,
      description:
        `3D 模型 id，默认 ${MESH3D.defaultModel}（纯几何白模，6GB 显存即可）。` +
        '带 PBR 贴图的 hunyuan3d-2.1 / trellis2-4b 需要 24GB+ 显存与 3d-devel 容器；' +
        'action="paint" 时默认使用 hunyuan3d-2.1（只接受支持贴图的模型）；trellis2-4b 为实验版，拓扑需后处理',
    },
    targetFaces: {
      type: 'integer',
      description:
        `生成期目标三角面数 ${MESH3D.targetFaces.min}-${MESH3D.targetFaces.max}，默认 ${MESH3D.targetFaces.default}。` +
        '游戏引擎交付请在此基础上用 optimizePreset 再做一次后处理减面',
    },
    texture: {
      type: 'boolean',
      description: '可选：是否输出 PBR 贴图；仅 hunyuan3d-2.1 / trellis2-4b 支持，白模模型传 true 会被拒绝',
    },
    seed: {
      type: 'integer',
      description: `可选：随机种子（0-${MESH3D.seed.max}）；缺省由宿主随机指定`,
    },
    optimizePreset: {
      type: 'string',
      enum: [...MESH3D.optimize.presets],
      description:
        '可选：生成后立即做纯 CPU 游戏级后处理（清理 → 减面 → Y-up 底面归零），' +
        `mobile ${MESH3D.optimize.presetFaces.mobile} 面 / standard ${MESH3D.optimize.presetFaces.standard} 面 / ` +
        `high ${MESH3D.optimize.presetFaces.high} 面。省略则只产出原始模型`,
    },
    optimizeTargetFaces: {
      type: 'integer',
      description:
        `可选：覆盖 optimizePreset 的面数（${MESH3D.optimize.targetFaces.min}-${MESH3D.optimize.targetFaces.max}）；` +
        '只与 optimizePreset 同传时有意义',
    },
    normalizeScale: {
      type: 'boolean',
      description: '可选：后处理时把最大边长归一化到 1.0 米（默认保留原尺度）',
    },
    saveTo: {
      type: 'string',
      description:
        '可选：把 .glb 同时交付到工作区内的相对路径，例如 docs/assets/hero。' +
        '未写扩展名时自动补 .glb；只接受相对路径（不允许绝对路径、..、outputs/ 或 .aigc-studio/）',
    },
    waitSeconds: {
      type: 'integer',
      description:
        `最多等待多少秒（${LIMITS.waitSeconds.min}-${LIMITS.waitSeconds.max}，默认 ${LIMITS.waitSeconds.default}）。` +
        '首次生成需下载权重，容易超时；超时后任务仍在后台继续，可用返回的 jobId 配合 imagen_job_status 查询',
    },
  },
}

const pipelineGenerateParameters = {
  type: 'object',
  additionalProperties: false,
  description:
    '可选：作为流水线起点先生成 1 至多张底图，再自动交给后续后处理步骤（传 prompt 或 items；与 paths 互斥）',
  properties: {
    prompt: { type: 'string', description: '单条英文提示词（可配合 count 生成多张变体，与 items 二选一）' },
    negativePrompt: generateParameters.properties.negativePrompt,
    items: batchParameters.properties.items,
    presetId: generateParameters.properties.presetId,
    provider: CLOUD_PROVIDER_PARAMETER,
    variantId: generateParameters.properties.variantId,
    generationTier: generateParameters.properties.generationTier,
    runtimePlan: generateParameters.properties.runtimePlan,
    width: generateParameters.properties.width,
    height: generateParameters.properties.height,
    steps: generateParameters.properties.steps,
    cfg: generateParameters.properties.cfg,
    seed: generateParameters.properties.seed,
    count: {
      type: 'integer',
      minimum: LIMITS.count.min,
      maximum: WORKSHOP_PIPELINE.maxImages,
      description: `单 prompt 生成张数（1-${WORKSHOP_PIPELINE.maxImages}，默认 1）`,
    },
    lora: generateParameters.properties.lora,
    loras: generateParameters.properties.loras,
    loraRecipeId: generateParameters.properties.loraRecipeId,
    controlnet: controlnetParameters,
    references: generateParameters.properties.references,
  },
}

const pipelineParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    presetId: {
      type: 'string',
      enum: WORKSHOP_PIPELINE.presets.map((preset) => preset.id),
      description:
        '流水线预设（与 steps 二选一）：' +
        WORKSHOP_PIPELINE.presets
          .map((preset) => `${preset.id}（${preset.label.zh}：${preset.steps.map((step) => step.op).join(' → ')}）`)
          .join('；'),
    },
    steps: {
      type: 'array',
      minItems: 1,
      maxItems: WORKSHOP_PIPELINE.maxSteps,
      items: { type: 'string', enum: [...WORKSHOP_PIPELINE.customSteps] },
      description:
        `自定义后处理步骤链（1-${WORKSHOP_PIPELINE.maxSteps} 步，与 presetId 二选一）：` +
        '支持 cutout / pbr / depth-fx / relight / upscale / vectorize（vectorize 只能在最后一步）',
    },
    paths: {
      type: 'array',
      minItems: 1,
      maxItems: WORKSHOP_PIPELINE.maxImages,
      items: { type: 'string' },
      description:
        `源图路径列表（1-${WORKSHOP_PIPELINE.maxImages} 张，均为 ${OUTPUT_DIR}/ 内作品；与 generate 互斥）。` +
        '逐图顺序执行整条算子链，单图任一步失败只淘汰该图，不阻断同批其余图片',
    },
    generate: pipelineGenerateParameters,
    execution: {
      type: 'string',
      enum: ['local', 'cloud'],
      description: '可选：GPU 阶段执行位置（仅支持本机 CUDA 混合调度的模型可传 local），省略由宿主自动选择',
    },
    saveTo: {
      type: 'string',
      description:
        '可选：把最终产物同时交付到工作区内的相对路径（如 docs/assets/potion；多图自动补 -01/-02，矢量化补 .svg，其余补 .png）',
    },
    waitSeconds: {
      type: 'integer',
      description:
        `可选：整条流水线总等待秒数（${LIMITS.waitSeconds.min}-${LIMITS.waitSeconds.max}，默认 ${LIMITS.waitSeconds.default}）。` +
        '预算用尽时返回已完成与未完成情况，未完成任务仍在后台继续',
    },
  },
}

const jobStatusParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['jobId'],
  properties: {
    jobId: { type: 'string', description: '要查询的任务 ID（形如 j_1a2b3c4d，来自生成/放大/工坊/3D/视频工具的返回结果）' },
  },
}

const videoParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['generate', 'concat'],
      description:
        '操作模式：generate 生成单段视频（文生视频 / 首帧或首尾帧图生视频，默认）；' +
        'concat 将工作区内 2-20 段已生成视频按顺序无损拼接为完整 MP4（Shot Studio 多镜头成片）',
    },
    prompt: {
      type: 'string',
      description:
        '仅 action="generate" 时必填：英文动态描述提示词。图生视频聚焦镜头运动（slow dolly in / pan left）与物理动态（hair blowing / reflections rippling）',
    },
    negativePrompt: {
      type: 'string',
      description: '可选：负向提示词（仅支持负向词的视频模型生效）',
    },
    presetId: {
      type: 'string',
      anyOf: [
        ...(videoPresetIds.length > 0 ? [{ enum: videoPresetIds }] : []),
        { type: 'string', pattern: CLOUD_PRESET_ID_PATTERN },
      ],
      description: '可选：视频模型预设 ID（如 cloud:siliconflow:MiniMaxAI/MiniMax-H3、ltx-2.5、minimax-h3-turbo、wan22-i2v-a14b）',
    },
    provider: {
      type: 'string',
      enum: PROVIDER_IDS,
      description: '可选：算力来源（cloud: 前缀的云端预设会自动按 cloud-api 入队，一般无需手传）',
    },
    references: {
      type: 'array',
      maxItems: 2,
      items: { type: 'string' },
      description:
        `可选：参考帧路径数组（0-2 张，均须为 ${OUTPUT_DIR}/ 内作品）：1 张作首帧 I2V，2 张分别作首帧与尾帧过渡（需模型支持尾帧）`,
    },
    ratio: {
      type: 'string',
      enum: [...VIDEO.ratios],
      description: `可选：视频画幅比（${VIDEO.ratios.join(' / ')}，默认随模型预设）`,
    },
    resolution: {
      type: 'string',
      enum: [...VIDEO.resolutions],
      description: `可选：分辨率档位（${VIDEO.resolutions.join(' / ')}）`,
    },
    duration: {
      type: 'integer',
      description: `可选：目标时长（${VIDEO.duration.min}-${VIDEO.duration.max} 秒；商业/开源视频模型按各自能力取档或换算帧数）`,
    },
    videoMode: {
      type: 'string',
      enum: [...VIDEO.native.modes],
      description: `可选：自托管开源视频推理档位（${VIDEO.native.modes.join(' / ')}，默认 ${VIDEO.native.defaultMode}）`,
    },
    videoFps: {
      type: 'integer',
      description: `可选：自托管视频帧率（${VIDEO.native.fps.min}-${VIDEO.native.fps.max}，默认 ${VIDEO.native.fps.default}）`,
    },
    videoNumFrames: {
      type: 'integer',
      description: `可选：自托管视频总帧数（${VIDEO.native.numFrames.min}-${VIDEO.native.numFrames.max}，需满足步长对齐，如 4k+1 或 8k+1）`,
    },
    seed: {
      type: 'integer',
      description: `可选：随机种子（0-${LIMITS.seed.max}）`,
    },
    saveTo: {
      type: 'string',
      description: '可选：把最终 .mp4 同时交付到工作区内的相对路径（未写扩展名自动补 .mp4）',
    },
    waitSeconds: {
      type: 'integer',
      description:
        `最多等待多少秒（${LIMITS.waitSeconds.min}-${LIMITS.waitSeconds.max}，默认 ${LIMITS.waitSeconds.default}）。` +
        '视频生成通常耗时较长，超时后任务仍在后台继续，可用 jobId 配合 imagen_job_status 查询',
    },
    paths: {
      type: 'array',
      minItems: 2,
      maxItems: 20,
      items: { type: 'string' },
      description: `仅 action="concat" 时必填：按播放顺序排列的 2-20 段工作区 ${OUTPUT_DIR}/ 内视频路径`,
    },
    title: {
      type: 'string',
      description: '可选（action="concat"）：拼接成片的展示标题',
    },
    totalDuration: {
      type: 'number',
      description: '可选（action="concat"）：预期成片总时长（秒）',
    },
  },
}

/** 14 个工具的规格（顺序与 server/tools.js 的注册顺序一致）。 */
export const TOOL_SPECS = Object.freeze([
  Object.freeze({
    name: 'imagen_generate',
    description:
      `在当前算力来源上运行开源文生图模型并出图，图片会保存到工作区 ${OUTPUT_DIR}/ 目录。` +
      '首次调用若远端会话未启动，会自动拉起会话（notebook 型来源可能需要排队 10 分钟以上；长驻 Worker 通常几秒内连上），此时建议 waitSeconds 保持较小并稍后用 imagen_job_status 查询结果。' +
      '等待超时不影响任务继续执行：返回里的 jobId（形如 j_1a2b3c4d）可配合 imagen_cancel 取消，或用 imagen_job_status 查询实时进度与产物；传入 saveTo 可把图片直接交付到工作区路径。' +
      `需要参考图生成新场景时，把 ${OUTPUT_DIR}/ 内已有作品的路径放进 references（仅支持原生参考的模型），或用 reference + strength 做 SDXL 整图垫图，也可通过 controlnet 挂载姿势库 poseId 或控制图；` +
      '需要风格参考时，先用 imagen_recipes 检索公开的提示词模板，再把模板显式改写进 prompt；工具不会自动追加任何风格后缀。' +
      `\n可用模型（presetId，按专长与提示词写法选择；默认 ${DEFAULT_PRESET}）：\n${modelCatalog}` +
      (cloudCatalog
        ? `\n商业生图 API 模型（presetId 形如 cloud:<vendor>:<model>，自定义端点写成 cloud:custom:<model>；按张计费、无需 GPU 会话，宿主会自动按 cloud-api 入队，不需要手动传 provider）：\n${cloudCatalog}`
        : '') +
      (styleLoraCatalogText() ? `\n内置风格 LoRA（lora.id，仅支持动态 LoRA 的 FLUX.2 模型）：\n${styleLoraCatalogText()}` : ''),
    parameters: generateParameters,
  }),
  Object.freeze({
    name: 'imagen_upscale',
    description:
      `把工作区 ${OUTPUT_DIR}/ 里已有的一张作品高清放大 ${UPSCALE.factor} 倍（Real-ESRGAN 轻量超分，不加载扩散模型）。` +
      `只支持 PNG / JPEG 且源图长边不超过 ${UPSCALE.maxInputEdge}px；输出作为该作品的派生版本归档到 ${OUTPUT_DIR}/，` +
      '可在 imagen_history 或版本树里看到。' +
      '首次调用若远端会话未启动会自动拉起会话，等待超时不影响任务继续执行：返回里的 jobId 可配合 imagen_job_status 查询进度与结果，或用 imagen_cancel 取消。',
    parameters: upscaleParameters,
  }),
  Object.freeze({
    name: 'imagen_batch',
    description:
      `按一组提示词批量出图（单次 1-${LIMITS.batch.maxItems} 条，适合文章配图、分镜与系列插画）：` +
      '全部条目共享 presetId/width/height/steps/cfg，逐条提交到同一串行队列；每条任务只出 1 张图。' +
      '单条校验不通过或生成失败只影响该条，其余任务照常执行；汇总里给出成功产物的路径与 URL、失败原因、未完成任务 jobId。' +
      'waitSeconds 是本次调用的总等待预算（不是每条任务的预算）：预算用尽后未完成任务仍在后台继续，可用 jobId 配合 imagen_job_status 查询进度与产物，或用 imagen_cancel 取消。' +
      '需要风格参考时，先用 imagen_recipes 检索提示词模板，再把模板显式改写进各条 prompt；工具不会自动追加任何风格后缀。',
    parameters: batchParameters,
  }),
  Object.freeze({
    name: 'imagen_recipes',
    description:
      '只读检索透明风格配方库：按关键词、风格分类、标签或 presetId 查找可读的提示词模板与适配模型。' +
      'photo-retouch 领域目前已暂停，调用只返回暂停说明，不提供修图配方；请勿主动推荐该路线。' +
      `配方只返回可见文本（模板里用 ${SUBJECT_PLACEHOLDER} 占位），不会替用户拼接任何样式后缀；` +
      '拿到文生图结果后把模板显式改写进 prompt；照片后期结果要结合当前图像的主体、光线和需要保护的结构，改写后再调用支持参考图或局部重绘的工作台操作。无匹配时返回可执行的检索建议。',
    parameters: recipesParameters,
  }),
  Object.freeze({
    name: 'imagen_session',
    description:
      '管理远端生图会话：start 连接当前算力来源（notebook 型会拉起 Kernel 并排队，私有 Worker 直接连接；幂等，已就绪则直接返回），stop 释放算力（共享私有 Worker 只断开连接、不关机），status 查看当前状态。',
    parameters: sessionParameters,
  }),
  Object.freeze({
    name: 'imagen_history',
    description: `列出最近生成过的图片（工作区 ${OUTPUT_DIR}/ 下的产物），返回路径与提示词，可用于回填或引用。`,
    parameters: historyParameters,
  }),
  Object.freeze({
    name: 'imagen_cancel',
    description:
      '取消一个已提交的生图任务：排队中的任务立即出队失效；正在生成的任务会尽快中止当前张（本机 GPU 与支持取消的 Worker 会中断采样，云 API 直接断开请求，旧 Worker 在当前张完成后停止），不再生成剩余张数，已出的图仍保留。jobId 来自 imagen_generate 的返回结果。',
    parameters: cancelParameters,
  }),
  Object.freeze({
    name: 'imagen_workshop',
    description:
      `对工作区 ${OUTPUT_DIR}/ 内的单张或批量作品执行资产工坊后处理：` +
      '支持 GPU 算子（cutout 抠图去背、pbr 四通道材质拆解、depth 深度图、relight 重打光）与本机零显存 WASM 算子（vectorize 扁平图转可编辑 SVG）。' +
      '传 paths 数组可一次批量处理多张作品（如先用 imagen_batch 出图再批量抠图/转 SVG），单张失败不影响同批其余图片。',
    parameters: workshopParameters,
  }),
  Object.freeze({
    name: 'imagen_loras',
    description:
      '只读检索当前可用的 LoRA 资产与配方：包含内置风格 LoRA、已导入的本地 LoRA 卡片（含触发词与推荐权重）以及已保存的自定义 LoRA 配方（底座 + 多 LoRA 组合 + 采样预设）。' +
      '用户要求固定画风、挂载已有 LoRA 或复用配方时应先调用本工具确认可用 id / assetId 与底座兼容性。',
    parameters: lorasParameters,
  }),
  Object.freeze({
    name: 'imagen_poses',
    description:
      '只读检索 5 视角姿势库（正面 / 斜侧 / 侧面 / 俯视 / 仰视）：按中文动作关键词、分类或视角查找匹配的姿势组与 poseId。' +
      '适合角色立绘、多动作批量出图与构图控姿场景。',
    parameters: posesParameters,
  }),
  Object.freeze({
    name: 'imagen_mesh3d',
    description:
      `把工作区 ${OUTPUT_DIR}/ 内一张带透明背景的单物体图生成为可导出的 3D 模型（.glb），或对已有白模重烘焙 PBR 贴图（action="paint"），` +
      '走自有云 GPU Worker（图生 3D 不支持本机与商业生图 API）。' +
      `源图必须是 RGBA 透明底、长边 ${MESH3D.minInputEdge}-${MESH3D.maxInputEdge}px：` +
      '没有透明通道会直接失败，请先用 imagen_workshop 的 cutout 算子去背。' +
      '使用 action="paint" 时需同时提供 meshPath（outputs/ 内已有 .glb 白模）与 path（源图），只跑 Paint 段重烘焙贴图。' +
      '可选 optimizePreset 在生成后立即做纯 CPU 游戏级后处理（清理非流形 → 目标面数减面 → ' +
      'Y-up 底面归零），直接得到 Unity / Godot / Blender 可导入的资产。' +
      '长任务建议配合 MCP Tasks（异步任务句柄）使用，避免客户端请求超时。',
    parameters: mesh3dParameters,
  }),
  Object.freeze({
    name: 'imagen_pipeline',
    description:
      `按顺序执行一条「生图（可选） → 工坊/放大处理 → 交付」复合流水线：` +
      `支持直接传入 generate（prompt / items 先批量出图）或传入 ${OUTPUT_DIR}/ 内已有 paths，` +
      '再串联预设（' +
      WORKSHOP_PIPELINE.presets.map((preset) => `${preset.id}：${preset.label.zh}`).join('、') +
      '）或自定义 steps（cutout / pbr / depth-fx / relight / upscale / vectorize）。' +
      '单图任一步失败只淘汰该图，不阻断同批其余图片；传 saveTo（或 MCP 侧 exportTo）可直接落盘交付，一次调用完成整套资产制作。',
    parameters: pipelineParameters,
  }),
  Object.freeze({
    name: 'imagen_job_status',
    description:
      '只读查询单个任务（生成 / 放大 / 工坊 / 3D / 视频）的实时状态（queued / running / done / failed / cancelled）、采样进度、产物路径与错误码。' +
      '任务提交或等待超时后，优先用本工具按 jobId 查询进度与结果（不要翻 imagen_history 猜测是否完成）。',
    parameters: jobStatusParameters,
  }),
  Object.freeze({
    name: 'imagen_video',
    description:
      `Shot Studio 视频生成与多镜头拼接工具，视频会保存到工作区 ${OUTPUT_DIR}/ 目录。` +
      '支持 action="generate"（默认：文生视频，或传 1-2 张 references 作首帧/首尾帧图生视频）与 action="concat"（将 2-20 段视频用本机 FFmpeg 无损拼接成完整 MP4）。' +
      '视频任务耗时较长：建议配合 MCP Tasks 异步执行，超时后可用返回的 jobId 配合 imagen_job_status 查询进度与产物。' +
      (videoCatalog ? `\n可用视频模型（presetId）：\n${videoCatalog}` : ''),
    parameters: videoParameters,
  }),
])

const BY_NAME = new Map(TOOL_SPECS.map((spec) => [spec.name, spec]))

/** 按名称取工具规格；未知名称返回 null（调用方决定抛错还是跳过）。 */
export function toolSpecOf(name) {
  return BY_NAME.get(String(name ?? '')) ?? null
}

/** 全部工具名（MCP `tools/list` 与一致性测试共用）。 */
export function toolNames() {
  return TOOL_SPECS.map((spec) => spec.name)
}

export { OUTPUT_DIR as TOOL_OUTPUT_DIR }
