/**
 * 透明风格配方库：结构化数据 + 纯函数检索。
 *
 * 用途：Agent 在对话里遇到「日系手绘」「赛博霓虹」「极简海报」这类风格诉求时，
 * 先检索出可读的提示词模板与适配模型，再由 Agent 把模板显式改写进 `prompt`。
 *
 * 设计约束（与 0.10.0 删除静态风格后缀的决策一致）：
 *  - 本文件只提供「看得见的模板」，不替用户拼接任何样式后缀，也不做暗箱改写；
 *  - 模板里的 `{subject}` 是唯一占位符，由调用方替换成具体主体描述；
 *  - `recommendedPresets` 必须引用契约 `PRESETS` 中真实存在的预设 id，
 *    `promptTemplate` 按写法（promptStyle）分别给出，模板写法与模型资产口径一致
 *    （如 Danbooru 标签 / 自然语言 / 简短短语）。
 *
 * 本文件只允许纯数据与纯函数，不得 import `node:*`。
 */

import { LIMITS, RATIO_IDS } from './contract.js'
import { PRESETS } from './models.js'

/** 模板占位符：配方模板里唯一的动态部分（主体描述）。 */
export const SUBJECT_PLACEHOLDER = '{subject}'

/** 风格分类（检索用的稳定 id + 界面可读名称）。 */
export const RECIPE_CATEGORIES = [
  { id: 'illustration', label: '插画' },
  { id: 'photography', label: '摄影' },
  { id: 'cinematic', label: '电影感' },
  { id: 'poster', label: '平面与海报' },
  { id: 'product', label: '产品与静物' },
  { id: 'concept', label: '概念场景' },
  { id: 'game', label: '游戏与图标' },
]

/**
 * ControlNet 结构控制模式的「配方」：把每种模式的输入语义、极性与推荐底座收敛到
 * 一处，供 Agent 检索、UI 提示与测试共用。
 *
 * 关键约束（Phase 2A 红线）：
 *  - `depth` 是**连续灰阶**，白近黑远（MiDaS 约定），默认不自动反相、不做阈值化；
 *    只有用户明确提供黑近白远的 Z-buffer 图时才手动反相为 `255 - gray`；
 *  - `lineart` / `scribble` 才允许按纸边亮度自动反色，且云端会按 `invert` 还原成
 *    黑线白底；
 *  - `canny` 固定黑底白边，不参与反相。
 */
export const CONTROL_MODE_RECIPES = [
  {
    mode: 'lineart',
    title: '线稿 / 姿势草图',
    tags: ['线稿', '姿势', '草图', 'lineart', 'pose'],
    recommendedPresets: ['biglust-v16', 'wai-nsfw-illustrious', 'lustify-endgame-dmd2', 'realvisxl-lightning'],
    polarity: 'black-lines-on-white',
    autoInvert: true,
    defaultPreset: 'standard',
    notes: '白底黑线自动反色为黑底白线；Diffusers 后端再按 invert 还原成标准黑线白底。',
  },
  {
    mode: 'scribble',
    title: '轻涂 / 宽松轮廓',
    tags: ['轻涂', '涂鸦', '轮廓', 'scribble'],
    recommendedPresets: ['biglust-v16', 'wai-nsfw-illustrious', 'lustify-endgame-dmd2', 'realvisxl-lightning'],
    polarity: 'black-lines-on-white',
    autoInvert: true,
    defaultPreset: 'standard',
    notes: '保留笔触走向与明暗；与 lineart 同样允许自动反色。',
  },
  {
    mode: 'canny',
    title: '实拍轮廓',
    tags: ['轮廓', '边缘', '实拍', 'canny', 'edge'],
    recommendedPresets: ['biglust-v16', 'wai-nsfw-illustrious', 'lustify-endgame-dmd2', 'realvisxl-lightning'],
    polarity: 'white-edges-on-black',
    autoInvert: false,
    defaultPreset: 'standard',
    notes: '前端用 Canvas 提取边缘，固定黑底白边，不参与反相。',
  },
  {
    mode: 'depth',
    title: '深度图 / 空间姿势',
    tags: ['深度', '深度图', '空间', '姿势', 'depth', 'z-buffer', '3d'],
    recommendedPresets: ['biglust-v16', 'lustify-endgame-dmd2', 'realvisxl-lightning', 'wai-nsfw-illustrious'],
    polarity: 'white-near-black-far',
    autoInvert: false,
    defaultPreset: 'standard',
    notes:
      '直传 3D 摆姿软件导出的连续灰阶深度图（白近黑远），保留 0–255 全部灰阶，不做阈值化；' +
      '黑近白远的 Z-buffer 需手动反相；云端对 depth 绝不二次反转。',
  },
]

/** 配方检索的默认返回条数（上限由配方总数决定，不写死数字）。 */
const DEFAULT_SEARCH_LIMIT = 5

/**
 * 配方数据。
 *
 * 字段：
 *  - id：稳定英文标识；title：中文名称；category：风格分类 id（见 RECIPE_CATEGORIES）；
 *  - tags：中英文关键词，供检索与 Agent 判断匹配度；
 *  - recommendedPresets：适配的预设 id（必须存在于契约 PRESETS）；
 *  - ratioId：建议画面比例（必须存在于契约 RATIO_IDS）；
 *  - promptTemplate：按模型写法（promptStyle）给出的可读模板，含 `{subject}` 占位符；
 *  - negativePrompt：负向提示词建议（仅对支持负向词且 CFG > 0 的模型有意义）；
 *  - notes：中文使用说明，讲清这套风格靠哪些描述生效、要避免什么。
 */
export const RECIPES = [
  {
    id: 'anime-illustration',
    title: '日系二次元插画',
    category: 'illustration',
    tags: ['日系', '二次元', '动漫', '插画', '角色', 'anime', 'character', 'illustration'],
    recommendedPresets: ['anima-turbo-v1.1', 'sdxl-lightning'],
    ratioId: '3:4',
    promptTemplate: {
      danbooru:
        'masterpiece, best quality, {subject}, anime style, detailed eyes, clean lineart, soft lighting, pastel colors, simple background',
      concise:
        '{subject}, anime illustration, clean lineart, detailed eyes, soft lighting, pastel colors, simple background, high detail',
      natural:
        'An anime-style illustration of {subject}, clean lineart with soft pastel colors, detailed eyes, gentle lighting, simple background.',
    },
    negativePrompt:
      'nsfw, lowres, bad anatomy, bad hands, worst quality, low quality, jpeg artifacts, watermark, signature, text, extra digits',
    notes:
      'Danbooru 模板以标签短语组织，质量词前缀沿用 Anima Turbo v1.1 的 qualityPrefix；主体可以拆成人数、外貌、服装、动作等标签，不要写完整句子。',
  },
  {
    id: 'cyber-neon',
    title: '赛博霓虹夜景',
    category: 'cinematic',
    tags: ['赛博', '霓虹', '雨夜', '未来城市', '科技感', 'cyberpunk', 'neon', 'night'],
    recommendedPresets: ['z-image-turbo', 'flux2-klein-4b', 'flux2-klein-9b', 'sana-sprint-1.6b'],
    ratioId: '16:9',
    promptTemplate: {
      natural:
        'A cinematic night scene of {subject} in a cyberpunk city, neon signs reflecting on wet asphalt, rain, volumetric fog, teal and magenta light, wide shot, high detail.',
      concise:
        '{subject}, cyberpunk city at night, neon signs, rain, wet reflective asphalt, teal and magenta lighting, volumetric fog, cinematic wide shot',
    },
    negativePrompt: 'blurry, low quality, flat lighting, dull colors, watermark, text',
    notes:
      '色彩与氛围由「霓虹招牌 + 湿润反光 + 青品色调」这组正面描述决定；FLUX.2 / Z-Image / SANA-Sprint 不接受负向词，排除意图要写进正面描述。',
  },
  {
    id: 'photo-portrait',
    title: '写实人像摄影',
    category: 'photography',
    tags: ['人像', '写实', '摄影', '肖像', '真实感', '去油', 'portrait', 'photorealistic', 'photo'],
    recommendedPresets: ['z-image-turbo', 'flux2-klein-9b', 'flux2-klein-4b'],
    ratioId: '3:4',
    promptTemplate: {
      natural:
        'A candid documentary photograph of {subject}, dry matte skin with natural pores and subtle imperfections, soft diffused overcast natural light, shallow depth of field, shot on 85mm lens f/2.0, Kodak Portra 400 film grain, unretouched natural colors.',
    },
    negativePrompt:
      'blurry, low quality, deformed, bad anatomy, oily skin, glossy skin, plastic skin, hdr, watermark, text',
    notes:
      '去油腻关键：用漫射自然光（soft diffused overcast light）与干爽哑光皮肤（dry matte skin, unretouched, Kodak Portra 400），避开 hyperdetailed / 8k / 强顶逆光。若用 flux2-klein-4b 建议传 variantId="quality"（非蒸馏质量挡），或配合参考图挂载 realism-detail LoRA 恢复皮肤纹理，也可改选 z-image-turbo。',
  },
  {
    id: 'minimal-poster',
    title: '极简海报',
    category: 'poster',
    tags: ['极简', '海报', '留白', '平面', '排版', 'minimal', 'poster', 'graphic design'],
    recommendedPresets: ['z-image-turbo', 'flux2-klein-4b', 'sana-sprint-1.6b', 'sdxl-lightning'],
    ratioId: '3:4',
    promptTemplate: {
      natural:
        'A minimalist poster about {subject}, large empty space, restrained two-color palette, simple geometric shapes, clean centered composition, no text.',
      concise:
        '{subject}, minimalist poster, large negative space, two-color palette, simple geometric shapes, clean composition, no text',
    },
    negativePrompt: 'text, watermark, clutter, busy background, low quality, blurry',
    notes:
      '海报靠留白与配色，不靠堆元素；若需要直接在画面内渲染中英文标题排版，可优先使用 Z-Image Turbo。',
  },
  {
    id: 'watercolor-ink',
    title: '水墨水彩插画',
    category: 'illustration',
    tags: ['水墨', '水彩', '国风', '手绘', '留白', 'ink', 'watercolor', 'traditional'],
    recommendedPresets: ['anima-turbo-v1.1', 'z-image-turbo', 'sdxl-lightning'],
    ratioId: '3:4',
    promptTemplate: {
      danbooru:
        'masterpiece, best quality, {subject}, chinese ink painting, watercolor, wet brush strokes, rice paper texture, large negative space, muted colors',
      concise:
        '{subject}, chinese ink and watercolor painting, wet brush strokes, rice paper texture, large negative space, muted colors',
      natural:
        'A chinese ink and watercolor illustration of {subject}, wet brush strokes on rice paper texture, large negative space, muted earthy colors, hand-painted feel.',
    },
    negativePrompt:
      'lowres, bad anatomy, worst quality, low quality, watermark, text, oversaturated, photo',
    notes:
      '水墨效果靠笔触、纸纹与留白描述；颜色保持低饱和，避免「vibrant/colorful」把画面推回厚涂风。',
  },
  {
    id: 'product-stilllife',
    title: '产品静物摄影',
    category: 'product',
    tags: ['产品', '静物', '电商', '质感', 'product', 'still life', 'commercial'],
    recommendedPresets: ['flux2-klein-4b', 'flux2-klein-9b', 'z-image-turbo'],
    ratioId: '1:1',
    promptTemplate: {
      natural:
        'A commercial product photo of {subject}, studio lighting with soft shadows, seamless gradient background, sharp focus, subtle reflections, high-end catalog style.',
      concise:
        '{subject}, product photography, studio lighting, soft shadows, seamless gradient background, sharp focus, subtle reflections',
    },
    negativePrompt: 'blurry, low quality, distorted shape, cluttered background, watermark, text',
    notes:
      '电商图先控光与背景：柔光箱、渐变背景与清晰对焦比华丽形容词更重要；产品外形描述要具体、精确。',
  },
  {
    id: 'picture-book',
    title: '绘本童趣插画',
    category: 'illustration',
    tags: ['绘本', '童趣', '儿童', '插画', '温暖', 'picture book', 'children'],
    recommendedPresets: ['sdxl-lightning', 'sana-sprint-1.6b', 'anima-turbo-v1.1'],
    ratioId: '4:3',
    promptTemplate: {
      concise:
        '{subject}, children picture book illustration, warm colors, soft rounded shapes, simple background, gentle lighting, cheerful mood',
      danbooru:
        'masterpiece, best quality, {subject}, children picture book illustration, warm colors, soft shapes, simple background, gentle lighting',
      natural:
        'A children picture book illustration of {subject}, warm colors and soft rounded shapes, simple background, gentle lighting, cheerful and friendly mood.',
    },
    negativePrompt: 'scary, dark, horror, lowres, worst quality, watermark, text',
    notes:
      '儿童向画面要避免尖锐形状与暗色调；情绪词写成正面短语（warm、friendly、gentle），比写「不要可怕」更有效。',
  },
  {
    id: 'concept-landscape',
    title: '概念场景大景',
    category: 'concept',
    tags: ['场景', '概念', '风景', '大景', '世界观', 'landscape', 'concept art', 'environment'],
    recommendedPresets: ['flux2-klein-4b', 'z-image-turbo', 'sana-sprint-1.6b', 'anima-turbo-v1.1'],
    ratioId: '16:9',
    promptTemplate: {
      natural:
        'A concept art environment of {subject}, epic scale, layered depth, atmospheric perspective, dramatic sky, cinematic lighting, high detail.',
      concise:
        '{subject}, concept art environment, epic scale, layered depth, atmospheric perspective, dramatic sky, cinematic lighting',
      danbooru:
        'no humans, scenery, landscape, {subject}, epic scale, atmospheric perspective, dramatic sky, cinematic lighting, high detail',
    },
    negativePrompt: 'blurry, low quality, flat composition, watermark, text',
    notes:
      '大景先定地貌与天气，再补光影与大气透视；不要一次塞进太多建筑细节，否则画面容易糊成一片。',
  },
  {
    id: 'pixel-game-item',
    title: '像素风游戏道具图标',
    category: 'game',
    tags: ['像素', '游戏', '道具', '图标', '复古', 'pixel art', 'sprite', 'game item', 'icon'],
    recommendedPresets: ['flux2-klein-4b', 'sdxl-lightning', 'sana-sprint-1.6b'],
    ratioId: '1:1',
    promptTemplate: {
      natural:
        'A crisp 16-bit pixel art game item icon of {subject}, clean dark outline, limited retro color palette, centered on a solid pure white background, no drop shadow, no text, sharp pixel clusters.',
      concise:
        '{subject}, 16-bit pixel art game icon, crisp pixel edges, limited color palette, centered, solid pure white background, no shadow, no text',
    },
    negativePrompt: 'blurry, anti-aliased, gradient background, drop shadow, 3d render, photo, watermark, text',
    notes:
      '必须明确要求纯白无阴影底色（solid pure white background, no drop shadow），出图后可直接进工坊执行 cutout 抠图与 pixel-snap 像素对齐。',
  },
  {
    id: 'flat-ui-icon',
    title: '扁平矢量 UI 图标',
    category: 'game',
    tags: ['图标', '扁平', '矢量', 'svg', 'ui', '徽章', 'logo', 'flat icon', 'vector'],
    recommendedPresets: ['flux2-klein-4b', 'qwen-image-2.1', 'sdxl-lightning'],
    ratioId: '1:1',
    promptTemplate: {
      natural:
        'A clean flat vector UI icon of {subject}, bold simple geometric shapes, 3 solid harmonious colors, crisp hard edges, centered on a pure white background, no gradients, no texture, no text.',
      concise:
        '{subject}, flat vector UI icon, simple geometric shapes, 3 solid colors, crisp edges, centered on pure white background, no gradients, no text',
    },
    negativePrompt: 'photorealistic, 3d, gradients, noise, grain, complex background, shadow, watermark, text',
    notes:
      '专为本机 VTracer 转 SVG 矢量优化：避免渐变、杂色和细碎纹理，纯色块与硬边缘能产出极简可编辑路径。',
  },
  {
    id: 'isometric-3d-diorama',
    title: '等距微缩 3D 箱庭',
    category: 'concept',
    tags: ['等距', '微缩', '箱庭', '3d', '模型', '建筑', 'isometric', 'diorama', 'miniature'],
    recommendedPresets: ['flux2-klein-4b', 'flux2-klein-9b', 'z-image-turbo'],
    ratioId: '1:1',
    promptTemplate: {
      natural:
        'A stylized isometric 3D diorama of {subject} on a floating square cutaway base, clean clay and matte PBR materials, soft studio global illumination, centered on a neutral light gray background, crisp detail.',
      concise:
        '{subject}, isometric 3D diorama, cutaway floating base, matte PBR materials, soft studio lighting, centered on plain light gray background',
    },
    negativePrompt: 'blurry, low quality, cluttered background, flat 2d, watermark, text',
    notes:
      '独立底座 + 干净灰底有利于直接送入图生 3D（mesh3d）生成干净的 .glb 几何体，也适合作为游戏箱庭场景参考。',
  },
  {
    id: 'character-turnaround',
    title: '角色三视图设定稿',
    category: 'illustration',
    tags: ['角色', '三视图', '设定', '立绘', '多视角', 'character sheet', 'turnaround', 'reference'],
    recommendedPresets: ['anima-turbo-v1.1', 'flux2-klein-4b', 'sdxl-lightning'],
    ratioId: '16:9',
    promptTemplate: {
      danbooru:
        'masterpiece, best quality, character reference sheet, multiple views, {subject}, front view, side view, back view, standing, consistent outfit and proportions, clean lineart, neutral white background',
      natural:
        'A clean character turnaround reference sheet of {subject} showing front view, side view, and back view standing side by side, consistent proportions and outfit details, clean lineart, flat cel shading, plain white background.',
      concise:
        '{subject}, character reference sheet, front view, side view, back view, consistent outfit, clean lineart, plain white background',
    },
    negativePrompt: 'cropped, cut off, inconsistent outfit, busy background, blurry, bad anatomy, watermark, text',
    notes:
      '三视图选 16:9 横画幅给三个人物留足间距；定稿后可裁剪正面单人放入 references 或配合姿势库批量延展动作。',
  },
  {
    id: 'seamless-game-texture',
    title: '无缝游戏材质贴图',
    category: 'game',
    tags: ['材质', '贴图', '无缝', '平铺', 'pbr', '纹理', 'texture', 'seamless', 'tileable'],
    recommendedPresets: ['flux2-klein-4b', 'flux2-klein-9b', 'sdxl-lightning'],
    ratioId: '1:1',
    promptTemplate: {
      natural:
        'A seamless tileable PBR surface texture of {subject}, top-down orthographic view, completely flat even diffuse lighting with no directional shadows, sharp micro surface detail, uniform scale across the entire frame.',
      concise:
        '{subject}, seamless tileable texture, top-down orthographic view, even flat diffuse lighting, no directional shadows, sharp surface detail',
    },
    negativePrompt: 'perspective, angled view, strong shadow, vignette, border, frame, blurry, watermark, text',
    notes:
      '严控“正交顶视 + 无方向阴影”，避免贴图平铺时出现明暗接缝；生成后可直接进工坊依次做 tile 无缝平铺与 pbr 四通道拆解。',
  },
  {
    id: 'ecommerce-scene-backdrop',
    title: '电商商品展示场景',
    category: 'product',
    tags: ['电商', '场景', '台面', '展台', '换背景', '商品', 'ecommerce', 'podium', 'backdrop'],
    recommendedPresets: ['flux2-klein-4b', 'flux2-klein-9b', 'z-image-turbo'],
    ratioId: '1:1',
    promptTemplate: {
      natural:
        'A clean commercial e-commerce display scene featuring {subject} placed on a natural stone podium, soft window sunlight casting gentle shadows, warm minimalist studio backdrop, shallow depth of field, sharp product focus, magazine editorial lighting.',
      concise:
        '{subject}, e-commerce product display on minimalist podium, soft natural window light, gentle shadows, clean studio background, sharp focus',
    },
    negativePrompt: 'cluttered, messy, harsh flash, distorted geometry, low quality, watermark, text',
    notes:
      '若已有实拍商品图，建议把原图放入参考图或先 cutout 抠出透明前景，再结合此场景光影描述换底并用工坊 relight 微调光感。',
  },
]

/** 风格分类 id → 中文名称；未知分类回落到 id 本身。 */
export function categoryLabelOf(id) {
  return RECIPE_CATEGORIES.find((item) => item.id === id)?.label ?? String(id ?? '')
}

/** 预设 id → 契约预设对象；未知 id 返回 null。 */
function presetOf(id) {
  return PRESETS.find((preset) => preset.id === id) ?? null
}

/**
 * 取某条配方在指定预设下的提示词模板。
 *
 * 模板按预设的 `promptStyle`（写法）选择；数据里缺少该写法时依次回落到
 * natural / concise / 第一条模板，保证调用方总能拿到可读文本。
 *
 * @param {object} recipe 配方
 * @param {object|string} preset 契约预设对象或预设 id
 * @returns {{ style: string, template: string } | null}
 */
export function templateFor(recipe, preset) {
  if (!recipe || !recipe.promptTemplate) return null
  const resolved = typeof preset === 'string' ? presetOf(preset) : preset
  const style = resolved?.promptStyle ?? 'natural'
  const templates = recipe.promptTemplate
  const template = templates[style] ?? templates.natural ?? templates.concise ?? Object.values(templates)[0]
  if (typeof template !== 'string') return null
  // 仅在模板确实来自该写法时才回显写法名，避免把回落模板标成错误的写法。
  const actualStyle = typeof templates[style] === 'string' ? style : 'natural'
  return { style: actualStyle, template }
}

/** 关键词分词：空格 / 逗号 / 顿号 / 斜杠统一拆分，去空去重。 */
function splitKeyword(keyword) {
  return [...new Set(
    String(keyword ?? '')
      .toLowerCase()
      .split(/[\s,，、;；/]+/)
      .filter(Boolean),
  )]
}

/** 配方的可检索文本（id / 名称 / 标签 / 分类 / 说明），已转小写。 */
function searchableTextOf(recipe) {
  return [
    recipe.id,
    recipe.title,
    categoryLabelOf(recipe.category),
    recipe.category,
    ...recipe.tags,
    recipe.notes,
    ...Object.values(recipe.promptTemplate),
  ]
    .join(' ')
    .toLowerCase()
}

/** 单个关键词是否命中配方：正向包含，或中文输入包含配方标签（如「日系手绘插画」命中「日系」）。 */
function keywordMatches(recipe, token) {
  if (searchableTextOf(recipe).includes(token)) return true
  return recipe.tags.some((tag) => {
    const normalized = String(tag).toLowerCase()
    return token.includes(normalized)
  })
}

/** 单个标签过滤是否命中：允许精确相等或相互包含（如「霓虹」命中标签「赛博霓虹」）。 */
function tagMatches(recipe, tag) {
  const wanted = String(tag).toLowerCase()
  return recipe.tags.some((item) => {
    const normalized = String(item).toLowerCase()
    return normalized === wanted || normalized.includes(wanted) || wanted.includes(normalized)
  })
}

/** 把检索上限归一成 [1, RECIPES.length] 内的整数，非法值回落到默认条数。 */
function normalizeLimit(value) {
  const number = Number(value)
  const fallback = Math.min(DEFAULT_SEARCH_LIMIT, RECIPES.length)
  if (!Number.isFinite(number)) return fallback
  return Math.max(1, Math.min(RECIPES.length, Math.round(number)))
}

/** 空结果提示：告诉 Agent 下一步能怎么查，而不是只回一句「没有」。 */
function emptySearchHint() {
  return (
    `没有匹配的配方。可以换更宽泛的关键词（如 日系、写实、霓虹、海报），` +
    `或省略过滤条件查看全部 ${RECIPES.length} 条配方；` +
    `分类可选：${RECIPE_CATEGORIES.map((item) => `${item.label}（${item.id}）`).join('、')}。`
  )
}

/**
 * 检索配方（纯函数）。
 *
 * 过滤条件之间取交集；`keyword` 按空格/逗号分词后要求全部命中；
 * `tags` 数组同样要求全部命中；`limit` 超出配方总数时按总数截断。
 *
 * @param {object} [query]
 * @param {string} [query.keyword] 风格关键词，如「日系 插画」
 * @param {string} [query.category] 风格分类 id（见 RECIPE_CATEGORIES）
 * @param {string} [query.presetId] 按适配的预设 id 过滤
 * @param {string[]} [query.tags] 按标签过滤（全部命中）
 * @param {number} [query.limit] 返回条数
 * @returns {{ items: object[], total: number, limit: number, hint: string }}
 *   items 按配方声明顺序返回；无结果时 hint 给出下一步检索建议。
 */
export function searchRecipes(query = {}) {
  const keyword = typeof query.keyword === 'string' ? query.keyword.trim() : ''
  const category = typeof query.category === 'string' ? query.category.trim() : ''
  const presetId = typeof query.presetId === 'string' ? query.presetId.trim() : ''
  const filterTags = Array.isArray(query.tags)
    ? query.tags.map((tag) => String(tag).trim()).filter(Boolean)
    : []
  const tokens = splitKeyword(keyword)
  const limit = normalizeLimit(query.limit)

  const matched = RECIPES.filter((recipe) => {
    if (tokens.length > 0 && !tokens.every((token) => keywordMatches(recipe, token))) return false
    if (category && recipe.category !== category) return false
    if (presetId && !recipe.recommendedPresets.includes(presetId)) return false
    if (filterTags.length > 0 && !filterTags.every((tag) => tagMatches(recipe, tag))) return false
    return true
  })

  return {
    items: matched.slice(0, limit),
    total: matched.length,
    limit,
    hint: matched.length === 0 ? emptySearchHint() : '',
  }
}

/**
 * 数据自检：供测试与排查使用，返回问题描述数组（空数组表示通过）。
 *
 * 校验「配方数据与契约一致」：预设 id 真实存在、比例合法、模板覆盖到每个
 * 推荐模型的写法、长度不超契约上限、id 不重复。
 *
 * @returns {string[]}
 */
export function validateRecipes() {
  const issues = []
  const seen = new Set()
  const presetIds = new Set(PRESETS.map((preset) => preset.id))
  const ratioIds = new Set(RATIO_IDS)

  for (const recipe of RECIPES) {
    const where = `配方 ${recipe.id ?? '（缺 id）'}`
    if (typeof recipe.id !== 'string' || recipe.id.trim() === '') {
      issues.push(`${where}：id 不能为空`)
    } else if (seen.has(recipe.id)) {
      issues.push(`${where}：id 重复`)
    } else {
      seen.add(recipe.id)
    }
    if (typeof recipe.title !== 'string' || recipe.title.trim() === '') {
      issues.push(`${where}：title 不能为空`)
    }
    if (!RECIPE_CATEGORIES.some((item) => item.id === recipe.category)) {
      issues.push(`${where}：category 未在 RECIPE_CATEGORIES 登记（${recipe.category}）`)
    }
    if (!Array.isArray(recipe.tags) || recipe.tags.length === 0) {
      issues.push(`${where}：tags 必须是非空数组`)
    }
    if (!Array.isArray(recipe.recommendedPresets) || recipe.recommendedPresets.length === 0) {
      issues.push(`${where}：recommendedPresets 必须是非空数组`)
      continue
    }
    for (const presetId of recipe.recommendedPresets) {
      if (!presetIds.has(presetId)) issues.push(`${where}：推荐预设不存在（${presetId}）`)
    }
    if (!ratioIds.has(recipe.ratioId)) {
      issues.push(`${where}：ratioId 不在契约 RATIO_IDS 内（${recipe.ratioId}）`)
    }
    if (typeof recipe.negativePrompt !== 'string') {
      issues.push(`${where}：negativePrompt 必须是字符串`)
    } else if (recipe.negativePrompt.length > LIMITS.negativePrompt.maxChars) {
      issues.push(`${where}：negativePrompt 超过 ${LIMITS.negativePrompt.maxChars} 字符`)
    }
    if (typeof recipe.notes !== 'string' || recipe.notes.trim() === '') {
      issues.push(`${where}：notes 不能为空`)
    }
    if (!recipe.promptTemplate || typeof recipe.promptTemplate !== 'object') {
      issues.push(`${where}：promptTemplate 必须是对象（按写法分键）`)
      continue
    }
    // 每个推荐模型的写法都必须有模板：Agent 拿到哪个模型都能读到对应口径的文本。
    for (const presetId of recipe.recommendedPresets) {
      const preset = presetOf(presetId)
      if (!preset) continue
      const template = recipe.promptTemplate[preset.promptStyle]
      if (typeof template !== 'string' || template.trim() === '') {
        issues.push(`${where}：缺少写法 ${preset.promptStyle}（${presetId}）的模板`)
        continue
      }
      if (!template.includes(SUBJECT_PLACEHOLDER)) {
        issues.push(`${where}：写法 ${preset.promptStyle} 的模板缺少 ${SUBJECT_PLACEHOLDER} 占位符`)
      }
      if (template.length > LIMITS.prompt.maxChars) {
        issues.push(`${where}：写法 ${preset.promptStyle} 的模板超过 ${LIMITS.prompt.maxChars} 字符`)
      }
    }
  }
  return issues
}

/** 按模式取控制配方；未知模式返回 null。 */
export function controlModeRecipeOf(mode) {
  return CONTROL_MODE_RECIPES.find((recipe) => recipe.mode === mode) ?? null
}

/**
 * ControlNet 模式自检（Phase 2A）：保证「契约白名单 ↔ 控制配方 ↔ 模型能力」三处一致。
 *
 * 校验项：
 *  - 每条控制配方都登记在 `LIMITS.control.modes`，且每个契约模式都有配方（不多不少）；
 *  - 推荐预设真实存在、确实声明了 `supportsControlNet` 且 `controlNetModes` 含该模式；
 *  - 极性红线：`depth` 必须 `autoInvert === false` 且是连续灰阶语义，`canny` 也不自动反相，
 *    `lineart` / `scribble` 才允许自动反色。
 *
 * @returns {string[]} 问题描述数组（空数组表示通过）
 */
export function validateControlModes() {
  const issues = []
  const contractModes = [...LIMITS.control.modes]
  const registered = CONTROL_MODE_RECIPES.map((recipe) => recipe.mode)

  for (const mode of registered) {
    if (!contractModes.includes(mode)) {
      issues.push(`控制配方 ${mode} 未登记在 LIMITS.control.modes`)
    }
  }
  for (const mode of contractModes) {
    if (!registered.includes(mode)) {
      issues.push(`契约模式 ${mode} 缺少控制配方`)
    }
    const index = LIMITS.control.modesIndex?.[mode]
    const localType = LIMITS.control.localTypes?.[mode]
    if (!Number.isInteger(index)) issues.push(`契约模式 ${mode} 缺少 modesIndex`)
    if (typeof localType !== 'string' || localType === '') {
      issues.push(`契约模式 ${mode} 缺少 localTypes`)
    }
  }
  if (new Set(registered).size !== registered.length) {
    issues.push('CONTROL_MODE_RECIPES 含重复 mode')
  }

  for (const recipe of CONTROL_MODE_RECIPES) {
    const where = `控制配方 ${recipe.mode}`
    const declaredAutoInvert = recipe.autoInvert === true
    if (recipe.mode === 'depth' || recipe.mode === 'canny') {
      if (declaredAutoInvert) issues.push(`${where} 不得自动反相（极性红线）`)
    }
    if (recipe.mode === 'depth' && recipe.polarity !== 'white-near-black-far') {
      issues.push(`${where} 极性必须是 white-near-black-far（MiDaS 约定）`)
    }
    if (!Array.isArray(recipe.recommendedPresets) || recipe.recommendedPresets.length === 0) {
      issues.push(`${where}：recommendedPresets 必须是非空数组`)
      continue
    }
    for (const presetId of recipe.recommendedPresets) {
      const preset = presetOf(presetId)
      if (!preset) {
        issues.push(`${where}：推荐预设不存在（${presetId}）`)
        continue
      }
      if (preset.supportsControlNet !== true) {
        issues.push(`${where}：推荐预设未声明 supportsControlNet（${presetId}）`)
        continue
      }
      const modes = Array.isArray(preset.controlNetModes) ? preset.controlNetModes : []
      if (!modes.includes(recipe.mode)) {
        issues.push(`${where}：推荐预设 ${presetId} 的 controlNetModes 不含该模式`)
      }
    }
    if (typeof recipe.notes !== 'string' || recipe.notes.trim() === '') {
      issues.push(`${where}：notes 不能为空`)
    }
  }
  return issues
}
