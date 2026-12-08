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

/** 视频提示词分类：运镜 / 动作 / 节奏与氛围 / 景别与视角 / 原生音频（LTX-2.5 & MiniMax H3）。 */
export const VIDEO_PROMPT_CATEGORIES = Object.freeze([
  'camera',
  'motion',
  'pacing',
  'framing',
  'audio',
])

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
  Object.freeze({
    id: 'cam-crane-up',
    category: 'camera',
    tag: 'smooth crane shot rising upward',
    zh: '摇臂缓缓上升',
    aliases: ['摇臂', '升镜', '俯瞰升起', 'crane up', 'jib up'],
  }),
  Object.freeze({
    id: 'cam-pull-reveal',
    category: 'camera',
    tag: 'slow pull-back camera revealing the full scene',
    zh: '后拉揭示全景',
    aliases: ['拉远全景', '揭示环境', 'pull back reveal', 'dolly back'],
  }),
  Object.freeze({
    id: 'cam-push-closeup',
    category: 'camera',
    tag: 'intimate push-in toward a tight close-up',
    zh: '推近至特写',
    aliases: ['推近特写', '特写推进', 'push in close-up', 'tight close-up'],
  }),
  Object.freeze({
    id: 'cam-low-tracking',
    category: 'camera',
    tag: 'low-angle tracking shot moving alongside the subject',
    zh: '低角度侧面跟拍',
    aliases: ['低角度跟拍', '仰拍跟随', 'low angle tracking', 'side tracking'],
  }),
  Object.freeze({
    id: 'cam-rack-focus',
    category: 'camera',
    tag: 'cinematic rack focus shifting from foreground to subject',
    zh: '前后景移焦切换',
    aliases: ['移焦', '焦点切换', '拉焦', 'rack focus', 'focus pull'],
  }),
  Object.freeze({
    id: 'cam-whip-pan',
    category: 'camera',
    tag: 'quick whip pan transitioning into the next beat',
    zh: '快速甩镜转场',
    aliases: ['甩镜', '快摇', 'whip pan', 'swish pan'],
  }),
  Object.freeze({
    id: 'cam-dolly-zoom',
    category: 'camera',
    tag: 'dramatic dolly zoom compressing the background',
    zh: '希区柯克变焦',
    aliases: ['希区柯克', '滑动变焦', 'vertigo shot', 'dolly zoom'],
  }),
  Object.freeze({
    id: 'cam-ots-drift',
    category: 'camera',
    tag: 'gentle over-the-shoulder camera drift',
    zh: '过肩轻微游移',
    aliases: ['过肩镜头', '过肩移动', 'over the shoulder', 'ots drift'],
  }),
  Object.freeze({
    id: 'mot-look-over-shoulder',
    category: 'motion',
    tag: 'glances back over shoulder with a poised expression',
    zh: '回眸越肩看镜头',
    aliases: ['回眸', '越肩回头', '看身后', 'glances back', 'over shoulder'],
  }),
  Object.freeze({
    id: 'mot-lean-in',
    category: 'motion',
    tag: 'leans forward slowly toward the camera',
    zh: '缓缓俯身靠近',
    aliases: ['俯身', '靠近镜头', '前倾', 'leans forward', 'leans in'],
  }),
  Object.freeze({
    id: 'mot-head-tilt',
    category: 'motion',
    tag: 'tilts head gently with subtle eye contact',
    zh: '轻歪头眼神交流',
    aliases: ['歪头', '微偏头', '眼神交流', 'tilts head', 'eye contact'],
  }),
  Object.freeze({
    id: 'mot-brush-hair',
    category: 'motion',
    tag: 'runs fingers lightly through hair',
    zh: '轻拨发丝',
    aliases: ['拨头发', '理头发', '抚发', 'runs fingers through hair', 'brushes hair'],
  }),
  Object.freeze({
    id: 'mot-step-in',
    category: 'motion',
    tag: 'steps smoothly into the light',
    zh: '缓步走入光影中',
    aliases: ['迈步', '走入画面', '步入光线', 'steps into frame', 'steps forward'],
  }),
  Object.freeze({
    id: 'mot-sit-graceful',
    category: 'motion',
    tag: 'sits down smoothly and shifts posture naturally',
    zh: '自然落座调整姿态',
    aliases: ['坐下', '落座', '调整坐姿', 'sits down', 'shifts posture'],
  }),
  Object.freeze({
    id: 'mot-stand-up',
    category: 'motion',
    tag: 'rises slowly to standing position',
    zh: '缓缓起身站立',
    aliases: ['起身', '站起来', 'rise up', 'stands up'],
  }),
  Object.freeze({
    id: 'mot-nod-softly',
    category: 'motion',
    tag: 'nods slowly while exhaling softly',
    zh: '轻缓点头轻叹',
    aliases: ['点头', '轻叹', '呼气', 'nods slowly', 'exhales softly'],
  }),
  Object.freeze({
    id: 'mot-dance-fluid',
    category: 'motion',
    tag: 'moves with fluid rhythmic swaying motion',
    zh: '随节奏流畅律动',
    aliases: ['跳舞', '律动', '摇摆', 'dances', 'rhythmic motion'],
  }),
  Object.freeze({
    id: 'pac-one-take',
    category: 'pacing',
    tag: 'continuous uninterrupted single-take motion',
    zh: '一镜到底连贯推进',
    aliases: ['一镜到底', '长镜头', '不间断', 'single take', 'continuous shot'],
  }),
  Object.freeze({
    id: 'pac-candlelight',
    category: 'pacing',
    tag: 'warm candlelight flickering softly across skin and fabric',
    zh: '烛火微光摇曳',
    aliases: ['烛光', '火光摇曳', '暖光闪烁', 'candlelight', 'flickering light'],
  }),
  Object.freeze({
    id: 'pac-steam',
    category: 'pacing',
    tag: 'delicate wisps of steam curling upward in the air',
    zh: '薄雾热气袅袅升起',
    aliases: ['蒸汽', '热气', '薄雾', 'steam rising', 'wisps of mist'],
  }),
  Object.freeze({
    id: 'pac-petals',
    category: 'pacing',
    tag: 'soft petals drifting slowly across the frame',
    zh: '花瓣缓缓飘落',
    aliases: ['花瓣飘落', '落樱', '飘雪', 'drifting petals', 'falling petals'],
  }),
  Object.freeze({
    id: 'pac-water-ripples',
    category: 'pacing',
    tag: 'gentle water ripples reflecting ambient light',
    zh: '水波微澜倒映光影',
    aliases: ['水波', '涟漪', '倒影波动', 'water ripples', 'shimmering water'],
  }),
  Object.freeze({
    id: 'pac-timelapse',
    category: 'pacing',
    tag: 'smooth time-lapse of clouds and shadows gliding past',
    zh: '云影流转延时摄影',
    aliases: ['延时', '流云', '光影飞逝', 'time-lapse', 'timelapse'],
  }),

  // ── framing（景别与视角切换）──────────────────────────────────
  Object.freeze({
    id: 'frm-pov',
    category: 'framing',
    tag: 'immersive first-person POV perspective',
    zh: '第一人称主观视角',
    aliases: ['第一人称', '主观视角', 'pov', 'first-person', 'point of view'],
  }),
  Object.freeze({
    id: 'frm-switch-pov',
    category: 'framing',
    tag: 'smoothly transitions into the subject point of view',
    zh: '平滑切入主观视角',
    aliases: ['切换视角', '视角切换', 'switch perspective', 'perspective shift'],
  }),
  Object.freeze({
    id: 'frm-extreme-closeup',
    category: 'framing',
    tag: 'tight extreme close-up capturing subtle micro-expressions',
    zh: '极近特写捕捉微表情',
    aliases: ['极近特写', '微表情', '大特写', 'extreme close-up', 'macro close-up'],
  }),
  Object.freeze({
    id: 'frm-medium-shot',
    category: 'framing',
    tag: 'balanced medium shot framing from the waist up',
    zh: '中景半身构图',
    aliases: ['中景', '半身镜头', 'medium shot', 'waist up'],
  }),
  Object.freeze({
    id: 'frm-wide-establishing',
    category: 'framing',
    tag: 'wide establishing shot showing full environment and depth',
    zh: '广角定场全景',
    aliases: ['全景', '定场镜头', '广角', 'wide shot', 'establishing shot'],
  }),
  Object.freeze({
    id: 'frm-low-angle',
    category: 'framing',
    tag: 'low-angle shot looking upward for dramatic presence',
    zh: '低机位仰拍视角',
    aliases: ['仰拍', '低机位', 'low angle', 'looking up'],
  }),
  Object.freeze({
    id: 'frm-high-angle',
    category: 'framing',
    tag: 'elevated high-angle view looking gently downward',
    zh: '高机位俯拍视角',
    aliases: ['俯拍', '高机位', '鸟瞰', 'high angle', 'top down'],
  }),
  Object.freeze({
    id: 'frm-dutch-angle',
    category: 'framing',
    tag: 'subtle Dutch angle adding cinematic tension',
    zh: '微倾斜荷兰角',
    aliases: ['倾斜镜头', '荷兰角', 'dutch angle', 'tilted frame'],
  }),

  // ── audio（原生音画：LTX-2.5 / MiniMax H3）─────────────────────
  Object.freeze({
    id: 'aud-room-tone',
    category: 'audio',
    tag: 'quiet natural room tone with soft footsteps and cloth rustle',
    zh: '安静室内环境音与轻步声',
    aliases: ['室内环境音', '脚步声', '衣料摩擦', 'room tone', 'footsteps', 'foley'],
  }),
  Object.freeze({
    id: 'aud-wind-leaves',
    category: 'audio',
    tag: 'gentle breeze rustling through leaves in the background',
    zh: '微风拂过树叶沙沙声',
    aliases: ['风声', '树叶声', '自然风', 'wind', 'rustling leaves'],
  }),
  Object.freeze({
    id: 'aud-rain-glass',
    category: 'audio',
    tag: 'soft rain pattering steadily against the window glass',
    zh: '细雨轻敲窗玻璃声',
    aliases: ['雨声', '窗外雨声', 'rain sound', 'pattering rain'],
  }),
  Object.freeze({
    id: 'aud-whisper-dialogue',
    category: 'audio',
    tag: 'speaks softly in a calm natural voice, "..."',
    zh: '轻声自然对白（引号内填台词）',
    aliases: ['对白', '轻声说话', '台词', 'dialogue', 'speaks softly', 'whisper'],
  }),
  Object.freeze({
    id: 'aud-breath-laugh',
    category: 'audio',
    tag: 'subtle natural breathing and a quiet genuine laugh',
    zh: '自然呼吸与轻笑声',
    aliases: ['呼吸声', '轻笑', '人声', 'breathing sound', 'soft laugh'],
  }),
  Object.freeze({
    id: 'aud-city-ambience',
    category: 'audio',
    tag: 'distant muffled city traffic and low evening ambience',
    zh: '远处城市车流与夜色环境音',
    aliases: ['城市环境音', '车流声', '夜景音效', 'city ambience', 'distant traffic'],
  }),
  Object.freeze({
    id: 'aud-fireplace',
    category: 'audio',
    tag: 'warm crackling fireplace embers in a cozy quiet room',
    zh: '壁炉木柴噼啪燃烧声',
    aliases: ['壁炉声', '柴火声', '火焰声', 'crackling fire', 'fireplace'],
  }),
  Object.freeze({
    id: 'aud-ocean-waves',
    category: 'audio',
    tag: 'rhythmic ocean waves rolling onto shore with distant gulls',
    zh: '海浪拍岸与远方海鸥声',
    aliases: ['海浪声', '海边音效', 'ocean waves', 'sea breeze'],
  }),
  Object.freeze({
    id: 'aud-ambient-score',
    category: 'audio',
    tag: 'restrained atmospheric ambient score swelling gently',
    zh: '克制电影氛围配乐',
    aliases: ['配乐', '氛围音乐', '电影音乐', 'ambient score', 'cinematic music'],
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
  'leans',
  'leaning',
  'steps',
  'stepping',
  'glances',
  'glancing',
  'tilts',
  'tilting',
  'sits',
  'sitting',
  'rises',
  'rising',
  'exhales',
  'exhaling',
  'dances',
  'dancing',
  'flickering',
  'curling',
  'ripples',
  'rack focus',
  'pull-back',
  'push-in',
  'camera moves',
  'camera pans',
  'camera pushes',
  'motion',
  'movement',
  '推镜',
  '拉镜',
  '推近',
  '拉远',
  '环绕',
  '跟拍',
  '横摇',
  '仰摇',
  '摇臂',
  '移焦',
  '甩镜',
  '手持',
  '慢动作',
  '延时',
  '转头',
  '回头',
  '回眸',
  '眨眼',
  '挥手',
  '抬手',
  '俯身',
  '歪头',
  '走路',
  '迈步',
  '飘动',
  '随风',
  '呼吸',
  '流动',
  '摇曳',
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
 * @param {{ category?: 'camera'|'motion'|'pacing'|'framing'|'audio'|'', limit?: number }} [options]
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
