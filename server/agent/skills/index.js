/**
 * 创作助手领域工作流 Skill（按意图渐进加载，不常驻 System Prompt）。
 *
 * 设计原则：
 *  - 常驻 System Prompt 仅保留 4 行极简索引（id + 适用场景），避免撑爆小上下文窗口；
 *  - 当用户需求落入特定垂直人群场景时，助手调用 `agent_load_skill` 按需读取对应工作流规范；
 *  - 纯数据与纯函数，无文件系统或网络依赖，便于单测与离线评测。
 */

export const AGENT_SKILLS = Object.freeze([
  Object.freeze({
    id: 'game-assets',
    title: '独立游戏与像素 / UI / 3D 资产工作流',
    summary: '像素道具、序列帧、无缝材质 PBR、扁平 UI 图标转 SVG、游戏 3D 资产',
    guide: [
      '【游戏资产工作流规范】',
      '1. 生成前控背景：道具、装备、UI 图标、立绘必须要求纯色干净背景（solid white/plain background, centered, no drop shadow），便于后续 `cutout` 抠图或 `pixel-snap` 像素对齐。',
      '2. 像素画与图标选模：像素道具优先 `flux2-klein-4b` 或 `sdxl-lightning`（可配合 `imagen_loras` 查游戏风格 LoRA）；扁平 UI 图标优先高对比纯色块，生成后可直接调用 `imagen_workshop`（op="vectorize"）本机转可编辑 SVG。',
      '3. 材质贴图：做地面/墙面材质必须写 `seamless tileable texture, top-down orthographic view, even flat lighting`，避免透视变形和强方向阴影；出图后可接 `imagen_workshop`（op="pbr"）拆解四通道贴图。',
      '4. 批量交付：一套多件道具优先用 `imagen_batch` 共享同一模型/画幅/LoRA 批量出图，再对满意产物批量调用 `imagen_workshop`（paths 数组）做抠图或矢量化。',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'character-sheet',
    title: '角色设定、固定画风与姿势控图工作流',
    summary: '二次元角色立绘、三视图、多动作批量出图、LoRA 配方与 5 视角姿势库',
    guide: [
      '【角色设定与控图工作流规范】',
      '1. 先查资产再提案：若用户要求固定画风、复现角色或指定动作，先调用 `imagen_loras` 查看已保存的 LoRA 配方与本地 LoRA，再调用 `imagen_poses` 按中文动作与视角（正面/斜侧/侧面/俯视/仰视）检索合适姿势。',
      '2. 底座与写法对齐：`anima-turbo-v1.1` 使用 Danbooru 标签短语（勿写长散文句）；`flux2-klein-4b` / `z-image-turbo` 使用自然语言，且不消费负向词。',
      '3. 角色一致性：优先先出 1 张定稿立绘，再把定稿路径放进 `references`（配合 `flux2-klein-4b` / `qwen-image-2.1`）或挂载同一 LoRA 配方批量出多动作变体。',
      '4. 角色三视图：明确要求 `front view, side view, back view, same outfit and proportions, neutral plain background`，画幅优先 16:9 或 3:2。',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'ecommerce-graphic',
    title: '平面海报、中英文排版与电商商品工作流',
    summary: '中英文标题海报、社媒封面、电商静物与保主体换背景/重打光',
    guide: [
      '【平面与电商工作流规范】',
      '1. 文字排版选模：需要精准渲染中文标题或复杂版式优先 `qwen-image-2.1` 或 `z-image-turbo`；英文极简海报或商业静物优先 `flux2-klein-4b` / `flux2-klein-9b`。文案务必用引号包住准确字符，避免堆砌过多小字。',
      '2. 常用平台画幅：小红书/竖版海报用 `3:4`；电商主图用 `1:1`；短视频封面用 `9:16`；横版展示/B站封面用 `16:9`。',
      '3. 商品图后处理链：已有实拍或生成商品图时，可先调用 `imagen_workshop`（op="cutout"）提取透明前景，再基于参考图换场景或调用 `relight` 做光影融合；扁平 Logo/徽章直接用 `vectorize` 导出 SVG。',
      '4. 商用合规：涉及商业海报/电商投放时，优先推荐 Apache-2.0 / OpenRAIL++ 可商用模型（`flux2-klein-4b`、`z-image-turbo`、`sdxl-lightning`、`sana-sprint-1.6b`），使用非商用模型时必须明确提醒用户。',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'short-video',
    title: 'Shot Studio 短视频与分镜工作流',
    summary: '静图转视频、一句话拆多镜头分镜、动态提示词写法',
    guide: [
      '【短视频分镜工作流规范】',
      '1. 先图后影：相比纯文生视频，先用生图模型批量产出一组画风统一、构图稳定的首帧静态图（`imagen_batch`，锁定同一参考图或 LoRA），确认满意后再转动态视频，稳定性高得多。',
      '2. 动态提示词写法：图生视频提示词应聚焦**镜头运动**（slow dolly in / pan left / handheld tracking）与**物理变化**（hair blowing in wind / neon reflections rippling），不要重复堆砌首帧里已经画好的静态外貌词。',
      '3. 分镜拆解节奏：帮用户把故事拆成 3–5 个镜头时，按「建立环境远景 → 主体中景动作 → 情绪/道具特写 → 收尾定格」组织，确保相邻镜头色调与光线连续。',
    ].join('\n'),
  }),
])

const BY_ID = new Map(AGENT_SKILLS.map((skill) => [skill.id, skill]))

/** 按 id 读取领域 Skill；未知 id 返回 null。 */
export function agentSkillById(id) {
  return BY_ID.get(String(id ?? '').trim()) ?? null
}

/** 所有可用 Skill ID 列表。 */
export function agentSkillIds() {
  return AGENT_SKILLS.map((skill) => skill.id)
}

/** 供 System Prompt Layer 1 注入的极简目录（控制 token 开销）。 */
export function agentSkillCatalogLines() {
  return AGENT_SKILLS.map((skill) => `  - ${skill.id}：${skill.summary}`).join('\n')
}
