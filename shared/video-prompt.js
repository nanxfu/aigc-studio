/**
 * 视频提示词 L1 词典与 I2V 静态词剥离纯逻辑（Phase 2 Shot Studio）。
 *
 * 职责：
 *  1. 提供 `camera / motion / pacing` 三大维度的视频专属词典，支持中文/英文前缀与子串检索，
 *     供 L1 联想下拉与视频模式快捷运镜胶囊共用；
 *  2. 提供 `stripStaticTermsForI2v`：在图生视频模式下识别并一键剥离抑制运动的静态画质/外貌词；
 *  3. 提供 `buildLocalI2vPrompt`：未配置外部 VLM/LLM 时的干净本地兜底翻译。
 *
 * 纯函数、零依赖，前后端同源。
 */

/** 视频提示词分类。 */
export const VIDEO_PROMPT_CATEGORIES = Object.freeze(['camera', 'motion', 'pacing'])

/**
 * 视频专属 L1 词典（camera / motion / pacing）。
 * 每项均含标准英文短语、中文名与常见搜索别名，确保中文输入「推镜」「风吹」「慢动作」等 1ms 内命中。
 */
export const VIDEO_LEXICON = Object.freeze([
  // ── camera（运镜）───────────────────────────────────────────
  Object.freeze({
    id: 'cam-slow-zoom-in',
    category: 'camera',
    tag: 'slow zoom in',
    zh: '缓慢推镜',
    aliases: ['推镜', '拉近', '推进', 'zoom in', 'push in', 'dolly in'],
  }),
  Object.freeze({
    id: 'cam-slow-dolly-out',
    category: 'camera',
    tag: 'slow dolly out',
    zh: '缓慢拉远',
    aliases: ['拉镜', '拉远', '后退', 'dolly out', 'pull back', 'zoom out'],
  }),
  Object.freeze({
    id: 'cam-orbit',
    category: 'camera',
    tag: 'smooth orbit around subject',
    zh: '环绕运镜',
    aliases: ['环绕', '旋转镜头', '转圈', 'orbit', 'arc shot'],
  }),
  Object.freeze({
    id: 'cam-tracking',
    category: 'camera',
    tag: 'cinematic tracking shot',
    zh: '跟拍移动',
    aliases: ['跟拍', '跟随', '移动镜头', 'tracking', 'follow shot'],
  }),
  Object.freeze({
    id: 'cam-pan-right',
    category: 'camera',
    tag: 'slow pan right',
    zh: '缓慢横摇',
    aliases: ['横摇', '右摇', '左摇', '平移', 'pan', 'camera pan'],
  }),
  Object.freeze({
    id: 'cam-tilt-up',
    category: 'camera',
    tag: 'gentle tilt up',
    zh: '缓缓仰摇',
    aliases: ['仰摇', '上摇', '俯摇', 'tilt', 'tilt up', 'tilt down'],
  }),
  Object.freeze({
    id: 'cam-handheld',
    category: 'camera',
    tag: 'subtle handheld camera shake',
    zh: '手持微晃',
    aliases: ['手持', '微晃', '纪实', 'handheld', 'camera shake'],
  }),
  Object.freeze({
    id: 'cam-fixed',
    category: 'camera',
    tag: 'locked-off static camera',
    zh: '固定机位',
    aliases: ['固定机位', '固定镜头', '静机位', 'fixed camera', 'static camera'],
  }),

  // ── motion（主体动作）────────────────────────────────────────
  Object.freeze({
    id: 'mot-turn-head',
    category: 'motion',
    tag: 'turns head toward camera',
    zh: '转头看镜头',
    aliases: ['转头', '回头', '看向镜头', 'turns head', 'looking toward camera'],
  }),
  Object.freeze({
    id: 'mot-hair-wind',
    category: 'motion',
    tag: 'hair swaying gently in the wind',
    zh: '长发随风轻拂',
    aliases: ['头发飘动', '风吹头发', '随风', '微风', 'hair swaying', 'wind blowing hair'],
  }),
  Object.freeze({
    id: 'mot-blink-smile',
    category: 'motion',
    tag: 'blinks naturally with a soft smile',
    zh: '自然眨眼微笑',
    aliases: ['眨眼', '微笑', '笑容', 'blink', 'smile'],
  }),
  Object.freeze({
    id: 'mot-walk-forward',
    category: 'motion',
    tag: 'walks forward gracefully',
    zh: '优雅向前走',
    aliases: ['走路', '向前走', '漫步', '行走', 'walks', 'walking'],
  }),
  Object.freeze({
    id: 'mot-raise-hand',
    category: 'motion',
    tag: 'raises hand slowly',
    zh: '缓缓抬手',
    aliases: ['抬手', '挥手', '伸手', 'raises hand', 'waves', 'reaches'],
  }),
  Object.freeze({
    id: 'mot-breathing',
    category: 'motion',
    tag: 'subtle breathing, gentle shoulder rise',
    zh: '轻柔呼吸起伏',
    aliases: ['呼吸', '微动', '气息', 'breathing', 'subtle movement'],
  }),
  Object.freeze({
    id: 'mot-fabric',
    category: 'motion',
    tag: 'fabric fluttering softly in the breeze',
    zh: '衣摆随风飘动',
    aliases: ['衣摆', '裙摆', '布料飘动', 'fabric', 'cloth', 'fluttering'],
  }),

  // ── pacing（节奏与环境反馈）──────────────────────────────────
  Object.freeze({
    id: 'pac-smooth-cinematic',
    category: 'pacing',
    tag: 'smooth cinematic motion',
    zh: '流畅电影节奏',
    aliases: ['流畅', '电影感', '丝滑', 'cinematic motion', 'smooth'],
  }),
  Object.freeze({
    id: 'pac-slow-motion',
    category: 'pacing',
    tag: 'gentle slow motion',
    zh: '柔和慢动作',
    aliases: ['慢动作', '升格', '慢放', 'slow motion', 'slow-mo'],
  }),
  Object.freeze({
    id: 'pac-dynamic',
    category: 'pacing',
    tag: 'dynamic energetic movement',
    zh: '动感流畅节奏',
    aliases: ['动感', '快节奏', '活力', 'dynamic', 'energetic'],
  }),
  Object.freeze({
    id: 'pac-light-shift',
    category: 'pacing',
    tag: 'warm sunlight shifting softly across the scene',
    zh: '光影柔和流动',
    aliases: ['光影流动', '阳光变化', '光线', 'light shifting', 'sunlight'],
  }),
  Object.freeze({
    id: 'pac-dust',
    category: 'pacing',
    tag: 'floating dust particles drifting in the air',
    zh: '浮尘微粒轻飘',
    aliases: ['浮尘', '光斑', '粒子', 'dust particles', 'floating'],
  }),
  Object.freeze({
    id: 'pac-rain',
    category: 'pacing',
    tag: 'raindrops falling softly, ripples in puddles',
    zh: '细雨轻落涟漪',
    aliases: ['下雨', '雨滴', '细雨', 'rain', 'raindrops'],
  }),
])

/** 视频运镜 / 动作关键词（供 Linter 判断是否存在运动描述）。 */
export const VIDEO_MOTION_HINTS = Object.freeze([
  'dolly',
  'tracking',
  'pan',
  'tilt',
  'orbit',
  'crane',
  'handheld',
  'steadicam',
  'zoom',
  'whip',
  'push in',
  'pull back',
  'slow motion',
  'slow-mo',
  'time lapse',
  'timelapse',
  'walks',
  'walking',
  'runs',
  'running',
  'turns',
  'turning',
  'looks at',
  'looks toward',
  'reaches',
  'raises',
  'waves',
  'nods',
  'blinks',
  'blinking',
  'breathes',
  'breathing',
  'swaying',
  'fluttering',
  'drifting',
  'flowing',
  'falling',
  'shifting',
  'gliding',
  'moving',
  'camera moves',
  'camera pans',
  'camera pushes',
  'motion',
  'movement',
  '推镜',
  '拉镜',
  '环绕',
  '跟拍',
  '横摇',
  '仰摇',
  '手持',
  '慢动作',
  '转头',
  '回头',
  '眨眼',
  '挥手',
  '抬手',
  '走路',
  '飘动',
  '随风',
  '呼吸',
  '流动',
])

/** I2V 中常见的静态画质 / 外貌标签正则（高占比会抑制运动）。 */
const STATIC_SEGMENT_PATTERNS = Object.freeze([
  /^(masterpiece|best quality|high quality|highres|absurdres|ultra[- ]?detailed|extremely detailed|intricate details|8k|4k|uhd|raw photo|photorealistic|hyperrealistic)$/i,
  /^(1girl|1boy|2girls|2boys|solo|multiple girls|multiple boys|portrait|upper body|full body|cowboy shot|close[- ]?up)$/i,
  /^(detailed face|beautiful face|beautiful eyes|detailed eyes|clean skin|shiny skin|hair ornament|long hair|short hair|twintails|ponytail|braid|blonde hair|silver hair|black hair|white hair|blue eyes|red eyes|green eyes|brown eyes)$/i,
  /^(looking at viewer|white dress|black dress|school uniform|serafuku|maid|bikini|kimono|hoodie|jacket|thighhighs|stockings|gloves|ribbon|hat)$/i,
  /^(simple background|white background|detailed background|bokeh|depth of field|studio lighting)$/i,
])

/** 剥离权重包裹 `(tag:1.2)` → `tag`，用于判断是否为静态标签。 */
function unwrapWeight(segment) {
  const trimmed = String(segment ?? '').trim()
  const weighted = trimmed.match(/^\((.+):\s*-?\d+(?:\.\d+)?\)$/)
  if (weighted) return weighted[1].trim()
  return trimmed.replace(/^[([{]+|[)\]}]+$/g, '').trim()
}

/** 判断单个逗号片段是否为静态画质 / 外貌词。 */
export function isStaticVideoTerm(segment) {
  const core = unwrapWeight(segment).replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
  if (!core) return false
  return STATIC_SEGMENT_PATTERNS.some((pattern) => pattern.test(core))
}

/**
 * 统计并一键精简 I2V 提示词中的静态画质/外貌词。
 *
 * @param {string} prompt
 * @returns {{
 *   cleaned: string,
 *   removed: string[],
 *   staticCount: number,
 *   totalSegments: number,
 *   hasMotion: boolean,
 * }}
 */
export function stripStaticTermsForI2v(prompt) {
  const raw = String(prompt ?? '').trim()
  if (!raw) {
    return { cleaned: '', removed: [], staticCount: 0, totalSegments: 0, hasMotion: false }
  }
  const segments = raw
    .split(/[,，]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  const kept = []
  const removed = []
  for (const segment of segments) {
    if (isStaticVideoTerm(segment)) {
      removed.push(segment)
    } else {
      kept.push(segment)
    }
  }
  const joined = kept.join(', ')
  const lower = joined.toLowerCase()
  const hasMotion = VIDEO_MOTION_HINTS.some((hint) => lower.includes(hint))
  const cleaned = joined
    ? hasMotion
      ? joined
      : `${joined}, subtle natural movement, smooth cinematic camera`
    : 'subtle natural movement, gentle breathing, slow zoom in, smooth cinematic motion'
  return {
    cleaned,
    removed,
    staticCount: removed.length,
    totalSegments: segments.length,
    hasMotion,
  }
}

/**
 * 检索视频专属 L1 词典（用于前端视频模式联想下拉与快捷胶囊）。
 *
 * @param {string} query
 * @param {{ category?: 'camera'|'motion'|'pacing'|'', limit?: number }} [options]
 */
export function searchVideoLexicon(query, options = {}) {
  const q = String(query ?? '').trim().toLowerCase()
  const category = options.category || ''
  const limit = Number.isFinite(Number(options.limit)) ? Math.max(1, Number(options.limit)) : 8
  const pool = category
    ? VIDEO_LEXICON.filter((item) => item.category === category)
    : VIDEO_LEXICON
  if (!q) return pool.slice(0, limit)

  const scored = []
  for (const item of pool) {
    const tagLower = item.tag.toLowerCase()
    const zhLower = item.zh.toLowerCase()
    const aliasHit = item.aliases.some((alias) => alias.toLowerCase().includes(q))
    let score = 0
    if (tagLower === q || zhLower === q) score = 100
    else if (tagLower.startsWith(q) || zhLower.startsWith(q)) score = 80
    else if (item.aliases.some((alias) => alias.toLowerCase() === q)) score = 75
    else if (tagLower.includes(q) || zhLower.includes(q)) score = 60
    else if (aliasHit) score = 50
    if (score > 0) scored.push({ item, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map((entry) => entry.item)
}

/**
 * 本地「图转影」启发式兜底：无外部 LLM 或模型调用失败时，把用户的一句话动作意图
 * 转成干净的英文动作/运镜描述，绝不复制原图静态外观词。
 *
 * @param {string} intent 用户输入的中文或英文动作意图（可为空）
 * @param {{ hasLastFrame?: boolean }} [options]
 * @returns {string}
 */
export function buildLocalI2vPrompt(intent, options = {}) {
  const raw = String(intent ?? '').trim()
  const hasLastFrame = options.hasLastFrame === true
  if (!raw) {
    return hasLastFrame
      ? 'Smooth cinematic transition from the opening pose to the ending frame, natural fluid motion, gentle camera movement.'
      : 'Subtle natural movement, hair swaying gently in the breeze, soft breathing, slow zoom in, smooth cinematic pacing.'
  }

  // 从视频词典提取中文意图命中的标准运镜/动作短语。
  const lower = raw.toLowerCase()
  const matched = []
  for (const entry of VIDEO_LEXICON) {
    const hit =
      lower.includes(entry.zh.toLowerCase()) ||
      entry.aliases.some((alias) => alias.length >= 2 && lower.includes(alias.toLowerCase()))
    if (hit && !matched.includes(entry.tag)) matched.push(entry.tag)
  }

  // 如果原文主要是英文，先剥离静态外貌/画质词，保留动作描述。
  const hasCjk = /[\u4e00-\u9fff]/.test(raw)
  if (!hasCjk) {
    const stripped = stripStaticTermsForI2v(raw)
    const parts = [stripped.cleaned]
    for (const phrase of matched) {
      if (!stripped.cleaned.toLowerCase().includes(phrase.toLowerCase())) parts.push(phrase)
    }
    return parts.filter(Boolean).join(', ')
  }

  if (matched.length > 0) {
    if (hasLastFrame && !matched.some((p) => p.includes('smooth'))) {
      matched.push('smooth cinematic transition to the ending frame')
    } else if (!matched.some((p) => p.includes('motion') || p.includes('smooth'))) {
      matched.push('smooth cinematic motion')
    }
    return matched.join(', ')
  }

  // 纯中文且未命中预设词典时，至少保留通用自然运镜，避免返回空串或静态词。
  return hasLastFrame
    ? 'Smooth natural movement transitioning toward the ending frame, gentle cinematic camera motion.'
    : 'Natural fluid motion matching the scene, gentle camera movement, subtle ambient motion, smooth cinematic pacing.'
}
