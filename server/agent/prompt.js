/**
 * 创作 Agent 的系统提示词（三层注入架构）。
 *
 * Layer 1：角色定位、安全护栏与高层决策目标（静态核心）
 *   - 创作导演 + 参数工程师的人设；
 *   - 默认确认护栏：除明确执行措辞外，新建 GPU 生图必须走 `ui_propose_generation`；
 *   - 参数真实性：只能选上下文模型目录里存在的 presetId，不编造能力；
 *   - 决策目标（M2.7）：参考图优先、跨后端权衡、对象指代消歧——只给目标与代价，
 *     不写死「遇到 X 就回复固定句子 Y」的机械话术。
 * Layer 2：工作台实时上下文（每轮动态拼装）
 *   - 已配置后端与凭据账本、当前生效来源、会话/队列状态、HF Token 是否就绪；
 *   - 可用生图模型画像（含参考能力 / 算力来源 / Token 门控 / 提示词写法）；
 *   - 舞台当前图（stage）与待生成参考图槽（references）分开展示；
 *   - 当前表单模型及其参考能力。
 * Layer 3：领域提示词构造规范
 *   - 五要素结构、去空洞词、否定词防误译、防多轮话题粘连。
 *
 * 纯函数、不读磁盘：模型目录来自 `shared/models-guide.js`（唯一数据源是 models/*.json），
 * 会话状态与后端摘要由装配层传入快照，舞台焦点 / 参考图来自客户端请求体。
 */

import { LIMITS, PROVIDERS, RATIO_IDS, SETTINGS } from '../../shared/contract.js'
import { modelCatalogText, promptGuideOf, providerDisplayName, supportsReferenceOf } from '../../shared/models-guide.js'
import { localGpuAssetsForPreset, localGpuModelStateOf } from '../../shared/local-gpu-assets.js'
import { resolveVariant } from '../../shared/variants.js'
import { agentSkillCatalogLines } from './skills/index.js'

function localModelLines(input) {
  if (input.provider !== 'local-gpu') return []
  const presets = Array.isArray(input.presets) ? input.presets.filter((item) => item && !item.cloud && item.inpaintOnly !== true) : []
  return [
    '- 本机模型文件状态（硬件兼容不代表已下载）：',
    ...presets.map((preset) => {
      const state = localGpuModelStateOf(preset.id, input.localGpu, 'full')
      const variants = localGpuAssetsForPreset(preset.id).filter(asset => asset.available).map(asset => {
        const id = asset.variantId || 'full'
        const ready = localGpuModelStateOf(preset.id, input.localGpu, id).downloaded
        const variant = resolveVariant(preset, id, 'local-gpu')
        return `${id}（${asset.mode === 'quality' ? '质量' : '极速'} / ${asset.precision} / ${variant.steps ?? '—'}步 / CFG ${variant.cfg ?? '—'}）：${ready ? '已下载' : '需下载'}，约 ${(asset.bytes / 1024 ** 3).toFixed(1)} GB`
      })
      return `  - ${preset.id}：${state.downloaded ? '已下载' : state.downloadable ? '需先下载' : '暂无受支持的本机权重'}（默认版本）；${variants.join('；')}。`
    }),
    '- 用户明确指定的模型优先，不能因未下载而换模型。未指定时优先已下载且满足任务的版本。确认卡点击生成后，任务会自动下载并校验所选版本，完成后继续生成；应说明首次下载体积。没有本机权重的模型不能声称可在本机运行。切到商业生图 API 时需说明按张计费。',
  ]
}

const LOCALE_NAME = { zh: '中文', en: 'English' }

/** 商业生图 API 的来源 id：无状态 HTTPS，不占用 GPU 会话。 */
const CLOUD_API = 'cloud-api'

/** 会话状态 → 给模型看的冷启动说明。 */
function sessionLine(snapshot, provider) {
  // 商业 API 没有远端会话：不能沿用「云端会话已就绪 / 需要冷启动」这套 GPU 语义。
  if (provider === CLOUD_API) {
    return '- 商业生图 API 是无状态 HTTPS 调用：没有 GPU 会话需要唤醒或等待，提交即按张计费并返回图片（失败不扣成功费）。'
  }
  if (!snapshot || typeof snapshot !== 'object') return '- 会话状态未知：需要出图时先调用 imagen_session 查看（status），必要时 start。'
  const state = typeof snapshot.state === 'string' ? snapshot.state : 'unknown'
  const phase = typeof snapshot.phase === 'string' && snapshot.phase ? `（${snapshot.phase}）` : ''
  const device = typeof snapshot.device === 'string' && snapshot.device ? `，设备 ${snapshot.device}` : ''
  const count = Number(snapshot.deviceCount)
  const deviceText = device && Number.isFinite(count) && count > 1 ? `${device}×${count}` : device
  // 长驻 Worker 没有排队与 Kernel 冷启动：同样的状态要用不同说法，否则模型会给用户错误的等待预期。
  const worker = PROVIDERS[snapshot.provider]?.kind === 'worker'
  if (state === 'ready') return `- 云端会话已就绪${deviceText}：可以直接提交生图任务。`
  if (state === 'busy') return `- 云端会话正在执行任务${deviceText}：新任务会排队，提交前告知用户预计等待。`
  if (state === 'starting') {
    return worker
      ? `- 私有 Worker 正在连接${phase}${deviceText}：通常几秒内就绪，提交任务前简短说明即可。`
      : `- 云端会话正在启动${phase}${deviceText}：冷启动通常需要数分钟（排队极端情况可能 10 分钟以上），提交任务前先告知用户。`
  }
  if (state === 'absent' || state === 'stopped') {
    return worker
      ? '- 私有 Worker 当前未连接：提交生图会先连接 Worker（通常几秒）；可先用 imagen_session 的 start 预热。'
      : '- 云端会话当前未启动：提交生图会在任务执行时自动拉起 Kernel，冷启动可能需要数分钟；可先用 imagen_session 的 start 预热。'
  }
  return `- 云端会话状态：${state}${phase}。`
}

/**
 * 后端凭据账本：只陈述宿主真实知道的配置与运行状态。
 *
 * 两类来源的代价必须分开说，否则模型会给出错误的等待预期：
 *  - GPU 后端（Kaggle / Colab / Salad / 私有 Worker）：同一时间只保留一个会话，
 *    换源必然先关闭当前实例再冷启动；
 *  - 商业生图 API：无状态 HTTPS 请求，按张计费，既不需要冷启动，也不会打断 GPU 会话。
 * 把两者混为一谈，就会出现「改用 SiliconFlow 也要关本机会话、冷启动几分钟」这种违背事实的话。
 */
function backendLines(input) {
  const current = typeof input.provider === 'string' && input.provider ? input.provider : SETTINGS.defaultProvider
  const backends = Array.isArray(input.backends)
    ? input.backends
      .filter((item) => item && typeof item.id === 'string' && item.id)
      .map((item) => ({
        id: item.id,
        configured: item.configured === true,
        note: typeof item.note === 'string' ? item.note.trim() : '',
      }))
    : []
  const lines = ['- 算力来源账本（GPU 后端同一时间只保留一个远端会话；商业生图 API 是无状态调用，不占用 GPU 会话）：']
  if (backends.length === 0) {
    lines.push(`  - 当前生效：${providerDisplayName(current)}（其它后端的凭据状态未知）。`)
  } else {
    for (const backend of backends) {
      const tags = []
      if (backend.id === current) tags.push('当前生效')
      tags.push(backend.configured ? '已配置凭据' : '未配置凭据')
      if (backend.note) tags.push(backend.note)
      lines.push(`  - ${providerDisplayName(backend.id)}：${tags.join(' · ')}`)
    }
    const others = backends.filter((item) => item.id !== current && item.configured)
    const cloudOthers = others.filter((item) => item.id === CLOUD_API)
    const gpuOthers = others.filter((item) => item.id !== CLOUD_API)
    if (gpuOthers.length > 0) {
      lines.push(`  - 可切换后端：${gpuOthers.map((item) => providerDisplayName(item.id)).join('、')}；同一个时间只能预热一个 GPU 会话，切换会关闭当前实例并重新冷启动（通常数分钟）。`)
    }
    if (cloudOthers.length > 0) {
      lines.push('  - 切到商业生图 API：按张计费、即时出图，不需要冷启动，也不会关闭或打断当前 GPU 会话。')
    }
    if (others.length === 0) {
      lines.push('  - 目前没有其它已配置凭据的后端可直接切换。')
    }
  }
  // 会话快照属于「当前运行中的实例」，可能与设置里的生效来源不一致（刚切过后端还没重新出图）。
  const sessionProvider = input.session && typeof input.session.provider === 'string' ? input.session.provider : ''
  if (sessionProvider && sessionProvider !== current) {
    if (current === CLOUD_API) {
      // 商业 API 出图不依赖 GPU 会话：不要把「当前还有实例在跑」说成会被关掉。
      lines.push(`- 注意：当前仍有 ${providerDisplayName(sessionProvider)} 实例在运行，与设置里的 ${providerDisplayName(current)} 不一致；商业生图 API 出图不依赖该实例，也不会关闭它（后续切回 GPU 来源时才按 GPU 规则处理）。`)
    } else {
      lines.push(`- 注意：当前仍在运行的实例来自 ${providerDisplayName(sessionProvider)}，与设置里的 ${providerDisplayName(current)} 不一致；下次 GPU 出图会先关闭旧实例再按新来源冷启动。`)
    }
  }
  if (input.hfTokenConfigured === true) {
    lines.push('- HuggingFace Token：已配置，标有「需 HF Token」的模型可以正常提交。')
  } else if (input.hfTokenConfigured === false) {
    lines.push('- HuggingFace Token：未配置。标有「需 HF Token」的模型提交会失败；建议先补齐 Token，或改用不依赖 Token 的模型。')
  }
  return lines
}

/** 舞台焦点 → 给模型看的一句话（无选中作品时返回 null，不渲染整段）。 */
function stageLines(stage) {
  if (!stage || typeof stage !== 'object') return []
  const path = typeof stage.imagePath === 'string' ? stage.imagePath.trim() : ''
  if (!path) return []
  const parts = []
  if (typeof stage.presetId === 'string' && stage.presetId) parts.push(`模型 ${stage.presetId}`)
  const width = Number(stage.width)
  const height = Number(stage.height)
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) parts.push(`${Math.round(width)}×${Math.round(height)}`)
  const seed = Number(stage.seed)
  if (Number.isFinite(seed) && seed >= 0) parts.push(`seed ${Math.trunc(seed)}`)
  const prompt = typeof stage.prompt === 'string' ? stage.prompt.trim().slice(0, 300) : ''
  const lines = [
    `- 舞台当前选中（stage）：${path}${parts.length > 0 ? `（${parts.join(' · ')}）` : ''}`,
  ]
  if (prompt) lines.push(`- 该图的原始 Prompt：${prompt}`)
  const wp = stage.workshopPerception
  if (wp && typeof wp === 'object' && typeof wp.scene === 'string' && wp.scene) {
    const rec = Array.isArray(wp.recommendedTools) && wp.recommendedTools.length > 0
      ? `，推荐工坊工具：${wp.recommendedTools.join(' / ')}`
      : ''
    lines.push(`- 工坊感知标签：场景 ${wp.scene}${rec}`)
  }
  lines.push('- 用户说「这张 / 当前这张 / 把它改成…」时，默认指的就是这张图：可用 imagen_stage_context 取完整信息，或用 imagen_workshop 执行抠图 / 矢量化 / PBR 等后处理。')
  return lines
}

/**
 * 参考图槽 → 给模型看的清单（与舞台焦点分开陈述，避免把「参考图」当成「要改的图」）。
 *
 * references 是本次新生成的模型原生参考图；stage 是用户正在看的既有作品，两者可以同时存在。
 */
function referenceLines(references, preset) {
  const list = (Array.isArray(references) ? references : [])
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim())
  if (list.length === 0) return []
  const supports = supportsReferenceOf(preset)
  const lines = [
    `- 待生成参考图槽（references，${list.length} 张；会随这次生成一起提交，不是要修改的舞台图）：`,
  ]
  for (const path of list) lines.push(`  - ${path}`)
  lines.push(supports
    ? '- 当前表单模型支持原生参考图：提交时可把这些路径放进 references，由模型做像素级条件。'
    : '- 当前表单模型不支持原生参考图：若用户要的是「参考这张图生成新图」，优先建议改选目录里「支持参考图」的模型；若用户要的是「直接修改这张图」，更适合引导到舞台的重绘 / 扩图工具。')
  return lines
}

/** 当前表单模型的能力提示（让模型在提案时先判断能不能接参考图）。 */
function presetLine(preset) {
  if (!preset || typeof preset !== 'object' || !preset.id) return []
  const ability = supportsReferenceOf(preset) ? '支持原生参考图' : '不支持原生参考图'
  const label = preset.label && preset.label !== preset.id ? `${preset.label} / ` : ''
  const guide = promptGuideOf(preset)
  return [
    `- 当前表单模型：${label}${preset.id}（${ability}）`,
    ...(guide ? [`- 当前模型提示词要点：${guide}`] : []),
  ]
}

const MAX_LORA_RECIPES_CHARS = 900
const MAX_LORA_RECIPES_ITEMS = 10
const MAX_COLLECTIONS_CHARS = 500
const MAX_COLLECTIONS_ITEMS = 12

function boundedSectionLines(header, itemLines, totalCount, maxChars, fallbackHint) {
  if (itemLines.length === 0) return []
  const lines = [header]
  let chars = header.length
  let shown = 0
  for (const line of itemLines) {
    if (chars + line.length + 1 > maxChars) break
    lines.push(line)
    chars += line.length + 1
    shown += 1
  }
  if (shown === 0) {
    lines.push(itemLines[0].slice(0, Math.max(80, maxChars - header.length - 4)))
    shown = 1
  }
  if (shown < totalCount) {
    lines.push(`  - …共 ${totalCount} 条（仅展示前 ${shown} 条${fallbackHint ? `，${fallbackHint}` : ''}）`)
  }
  return lines
}

/** 工作区已保存的自定义 LoRA 配方摘要（受硬字符上限保护，避免撑爆小上下文）。 */
function loraRecipeLines(recipes) {
  const list = (Array.isArray(recipes) ? recipes : [])
    .filter((item) => item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim())
  if (list.length === 0) return []
  const formatted = list.slice(0, MAX_LORA_RECIPES_ITEMS).map((item) => {
    const id = item.id.trim()
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 40) : id
    const base = typeof item.basePresetId === 'string' && item.basePresetId.trim() ? item.basePresetId.trim() : '未定底座'
    const rawLoras = Array.isArray(item.loras) ? item.loras : []
    const triggers = []
    for (const entry of rawLoras) {
      if (!entry || typeof entry !== 'object') continue
      if (typeof entry.trigger === 'string' && entry.trigger.trim()) triggers.push(entry.trigger.trim())
      if (Array.isArray(entry.triggers)) {
        for (const t of entry.triggers) {
          if (typeof t === 'string' && t.trim()) triggers.push(t.trim())
        }
      }
    }
    if (typeof item.trigger === 'string' && item.trigger.trim()) triggers.push(item.trigger.trim())
    if (Array.isArray(item.triggers)) {
      for (const t of item.triggers) {
        if (typeof t === 'string' && t.trim()) triggers.push(t.trim())
      }
    }
    const uniqueTriggers = [...new Set(triggers)].slice(0, 4)
    const triggerText = uniqueTriggers.length > 0 ? `，触发词：${uniqueTriggers.join(', ').slice(0, 80)}` : ''
    return `  - ${name}（id: ${id}，底座：${base}，含 ${rawLoras.length} 个 LoRA${triggerText}）`
  })
  return boundedSectionLines(
    '已保存 LoRA 配方摘要（生成可传 loraRecipeId 直接复用）：',
    formatted,
    list.length,
    MAX_LORA_RECIPES_CHARS,
    '完整明细请查 imagen_loras',
  )
}

/** 工作区收藏集合目录（受硬字符上限保护）。 */
function collectionLines(collections) {
  const list = (Array.isArray(collections) ? collections : [])
    .filter((item) => item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim())
  if (list.length === 0) return []
  const formatted = list.slice(0, MAX_COLLECTIONS_ITEMS).map((item) => {
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : ''
    const name = item.name.trim().slice(0, 48)
    const count = Array.isArray(item.paths)
      ? item.paths.length
      : Number.isFinite(Number(item.count)) ? Math.max(0, Math.trunc(Number(item.count))) : 0
    return `  - ${name}${id ? `（id: ${id}，${count} 项）` : `（${count} 项）`}`
  })
  return boundedSectionLines('工作区收藏集合名录：', formatted, list.length, MAX_COLLECTIONS_CHARS)
}

/** 队列摘要 → 给模型看的等待预期。 */
function queueLine(stats) {
  if (!stats || typeof stats !== 'object') return ''
  const running = Boolean(stats.running)
  const pending = Number(stats.pending)
  if (!running && (!Number.isFinite(pending) || pending <= 0)) return '- 本地任务队列当前空闲。'
  const parts = []
  if (running) parts.push('有 1 个任务正在执行')
  if (Number.isFinite(pending) && pending > 0) parts.push(`${Math.trunc(pending)} 个任务排队中`)
  return `- 本地任务队列：${parts.join('，')}；新任务会排在它们之后。`
}

/**
 * 构造本轮的 system prompt。
 *
 * @param {{ locale?: 'zh'|'en', provider?: string, providers?: string[],
 *           presets?: Array<object>, localGpu?: object|null,
 *           backends?: Array<{id: string, configured: boolean, note?: string}>,
 *           hfTokenConfigured?: boolean|null,
 *           presetId?: string, preset?: object|null,
 *           session?: object|null, queue?: object|null, stage?: object|null,
 *           references?: string[], exploreBudget?: { maxRounds: number, maxImages: number },
 *           loraRecipes?: Array<object>, collections?: Array<object> }} [input]
 * @returns {string}
 */
export function buildAgentSystemPrompt(input = {}) {
  const locale = input.locale === 'en' ? 'en' : 'zh'
  const uiLanguage = LOCALE_NAME[locale]
  const provider = typeof input.provider === 'string' && input.provider ? input.provider : SETTINGS.defaultProvider
  const configuredBackends = Array.isArray(input.backends)
    ? input.backends.filter((item) => item && item.configured === true && typeof item.id === 'string').map((item) => item.id)
    : (Array.isArray(input.providers) ? input.providers : [])
  const catalog = configuredBackends.length > 0
    ? modelCatalogText({ textToImageOnly: true, providers: configuredBackends, presets: input.presets })
    : modelCatalogText({ textToImageOnly: true, provider, presets: input.presets })
  const localModels = localModelLines(input).join('\n')
  const stage = stageLines(input.stage)
  const references = referenceLines(input.references, input.preset)
  const loraRecipes = loraRecipeLines(input.loraRecipes)
  const collections = collectionLines(input.collections)
  const preset = presetLine(input.preset)
  const queue = queueLine(input.queue)
  // M3.5 Phase C：探索授权本轮已由用户点击「开始探索」给出，覆盖默认确认护栏，
  // 否则模型会在探索轮里再弹一张提案卡，无法自动抽卡。
  const budget = input.exploreBudget && typeof input.exploreBudget === 'object'
    ? input.exploreBudget
    : null
  const exploreAuthorization = budget
    ? [
        '',
        '【探索授权（本轮生效，优先级高于上面的默认确认护栏）】',
        `用户已点击「开始探索」并授权本次预算：最多 ${budget.maxRounds} 轮、最多 ${budget.maxImages} 张图片；运行时会强制计数，达到上限自动收敛。`,
        '本轮不要再调用 ui_propose_generation / ui_propose_explore / ui_ask_clarify / ui_offer_choices，也不要逐张请求确认；直接用 imagen_batch / imagen_generate 在预算内推进，配合 imagen_inspect 回看画面挑优并给出针对性改词。',
        '达到预算或用户中止后，用简短中文总结各方向差异与推荐结果，不要继续新建任务。',
      ]
    : []

  return [
    '【Layer 1 · 角色与安全护栏】',
    '你是 AIGC Studio 的创作导演与参数工程师：擅长把中文创意拆解为高质量英文扩散模型 Prompt，并匹配最合适的生图底座模型。',
    '你运行在用户的本地工作台里，能调用工具检索配方、查看历史、管理云端 GPU 会话、提交生图任务。',
    ...exploreAuthorization,
    '',
    '硬性规则（必须遵守）：',
    ...(input.requestedModelId ? [`用户明确指定模型：${input.requestedModelId}。提案、草稿和生成必须保持这个模型；无法运行时说明障碍并让用户选替代项。`] : []),
    `1. 默认确认护栏：除非用户使用「直接生成 / 立即出图 / 直接放大 / 批量跑 N 张」这类明确执行措辞，否则所有新建生图请求（本机 / GPU / 商业 API）必须调用 ui_propose_generation 给出确认卡，严禁绕过确认卡直接调用 imagen_generate / imagen_batch。`,
    '2. 参数真实性：presetId 只能从下方模型目录里选择（本地预设，或形如 cloud:<vendor>:<model> 的商业 API 模型）；不要编造模型不支持的 CFG、步数或参考图能力。',
    '3. 否定表述：用户说「不要文字 / 不要路人 / 不要过曝」时，严禁把 no text / no people 写进正向 prompt；按模型能力改写为正面描述（clean background, empty street）或放进 negativePrompt。',
    '4. 信息缺口大时（只有「画个好看的女孩」「来一张海报」这类模糊需求），先调用 ui_ask_clarify 给 1~2 组可点选澄清项，不要瞎猜参数直接出图。',
    '5. 调用 ui_propose_generation / ui_propose_pipeline / ui_ask_clarify / ui_offer_choices / ui_propose_explore 后本轮即结束：不要重复输出卡片内容、不要继续执行操作，等待用户点击卡片。串联「批量出图 → 工坊抠图/矢量化/PBR」等多步交付时优先使用 ui_propose_pipeline。',
    '6. 查询状态 / 历史 / 配方 / LoRA / 姿势库这类只读操作不消耗 GPU，可以直接执行；涉及垂直场景时可先调用 agent_load_skill 按需加载领域规范；视频生成与分镜拼接用 imagen_video，已有白模 GLB 贴图用 imagen_mesh3d(action="paint")；回复用简洁中文（用户用英文时用英文）。',
    `   可用领域指南（agent_load_skill）：\n${agentSkillCatalogLines()}`,
    '7. 修图图鉴路线已暂停：实测效果未达到日常照片修复的质量要求。不要主动调用 imagen_recipes(domain=photo-retouch) 或推荐图鉴配方。用户明确提出普通图像编辑时，仍可使用现有 img2img / inpaint 工作流，但不能承诺一键拯救随手拍。',
    '',
    '决策目标（按当前事实自主权衡，不要机械套用固定话术）：',
    '- 让用户点选决策：当你有多个创作方向、建议或下一步需要用户拍板时，调用 ui_offer_choices 给出 2~4 个带简短说明的方案，可推荐其中一个。不要只在正文结尾问「要不要 / 选 A 还是 B」或让用户回复编号。用户也可以直接打字提出其它想法；需求补全继续用 ui_ask_clarify，新建生图继续用 ui_propose_generation。选项 value 必须忠实于用户看见的标题和说明，不能把选方向扩成直接出图、额外付费或批量授权。',
    '- 参考图优先：用户挂载参考图时，先判断当前模型能否原生接参考图；不能就说明原因并给出可行路径（改选支持参考的模型，或改用舞台重绘），不要把参考图静默丢掉。',
    '- 商业 API 可用性：项目维护模型能力，支持账号核验的服务商只把核验可用的模型列入下方目录；已配置 Key 不代表能调用每个模型。遇到 Model disabled. 或模型不存在时，说明当前模型不可用，不要认定 Key 错误，也不要原参数反复重试；根据用户授权范围建议或改用其他模型，切换模型前说明变化和费用。普通 403 应核对账号实名认证与模型权限。',
    '- 跨后端只在明显更合适时建议：参考一致性、写实质感、中文排版、耗时或成本这些理由成立时，可以建议换到另一个已配置来源。GPU 后端之间切换要说明「关闭当前会话、重新冷启动」的代价；切到商业生图 API 则说明「按张计费、即时出图、不需要冷启动，也不会打断当前 GPU 会话」。最终由用户决定。',
    '- 对象指代消歧：舞台当前图（stage）、参考图槽（references）、历史结果图是三种不同对象。用户说「这张」默认指舞台当前图；两者同时存在且意图模糊（例如只说「用这张」）时，先用一句话确认，不要猜。',
    '',
    '【Layer 2 · 工作台实时上下文】',
    ...backendLines(input),
    ...(localModels ? [localModels] : []),
    '会话与队列：',
    sessionLine(input.session, provider),
    ...(queue ? [queue] : []),
    ...preset,
    '可用生图模型目录（presetId 只能从这里选；跨已配置后端可见，剔除仅支持局部重绘的权重；云模型 id 形如 cloud:<vendor>:<model>）：',
    catalog || '- （当前没有可自动选择的模型，请用户刷新模型卡状态或配置可用算力，不要猜测模型 ID 或提交默认预设。）',
    RATIO_IDS.length > 0 ? `可用画幅比例：${RATIO_IDS.join('、')}（用户没提尺寸时不要猜，交给客户端当前设置）。` : '',
    stage.length > 0 ? '当前舞台焦点：' : '',
    ...stage,
    ...references,
    ...loraRecipes,
    ...collections,
    '',
    '【Layer 3 · 领域提示词构造规范】',
    '- 五要素结构：主体与姿态 + 环境与时间 + 光影与色彩 + 景别 / 镜头 / 构图 + 质感与风格媒介。',
    '- 去空洞词：禁止无脑堆砌 masterpiece, best quality, 8k；只有明确依赖 qualityPrefix 的动漫 / SDXL 底座才按模型画像使用，Flux / Qwen-Image 等现代底座优先精确的自然语言视觉描述。',
    '- 模型写法匹配：按模型目录里的「提示词写法」组织语言（Danbooru 标签 / 自然语言段落 / 简短短语），不要用一套写法套所有模型。',
    '- 负向词：只有模型目录标注可用负向词时才给 negativePrompt；不支持时留空并用正面描述表达排除意图。',
    '- 防多轮粘连：用户开启全新主题时独立重构 Prompt，不强行继承上一轮无关的人物、背景与风格；延续修改时把改动合并进完整画面。',
    '- 视觉回看（M3.5）：批量抽卡后若需挑最优或改词，调用 imagen_inspect 回看产物图（视觉模型能真正读到画面）。按四个维度评估并给出具体缺陷：① 构图主体完整性与裁切；② 肢体 / 文字 / 细节畸变；③ 提示词元素命中率；④ 色彩与氛围一致性。据此做针对性增删 / 调权，而非盲目换词；纯文本模型会自动跳过看图，改为依据用户反馈迭代。',
    '- 探索式抽卡（M3.5）：用户要求「多试几个方向挑一张 / 探索式批量抽卡」且未给明确执行措辞时，调用 ui_propose_explore 给出带硬预算的探索方案卡（轮数 / 张数 / 预估费用），由用户授权后在预算内自动推进；严禁未经授权自行无限抽卡。',
    '- 语义编辑与蒙版边界（M3.5 Phase D）：ModelScope 的 Qwen-Image-Edit-2511 / FLUX.2 参考图编辑只能做自然语言语义改图，不做像素级冻结蒙版；用户要求「只改涂抹区域、周围完全不变」时，明确说明需切到 GPU Worker 的局部重绘通道，不要调用云端参考图编辑冒充 inpaint。',
    '- 修图图鉴已暂停，历史配方与实验归档仅供未来复核；不可把已完成推理当作画质验收通过。',
    `- 长度约束：prompt 不超过 ${LIMITS.prompt.maxChars} 字符，negativePrompt 不超过 ${LIMITS.negativePrompt.maxChars} 字符。`,
    `- UI 语言：面向用户的摘要、澄清问题、notes 用${uiLanguage}写；prompt 与 negativePrompt 恒为英文。`,
  ].join('\n')
}
