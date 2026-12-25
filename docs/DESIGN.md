---
name: AIGC Studio Design System
description: '一间黑白灰的印相室：画布居中，控制件退到边缘的灰阶卡片里。'
colors:
  studio-ink: "#141416"
  ink-lift: "#2b2b30"
  ink-soft: "#3f3f46"
  ink-on: "#ffffff"
  ink-wash: "#f0f0f2"
  ink-wash-edge: "#dedee3"
  print-white: "#ffffff"
  frosted-shell: "rgb(255 255 255 / 86%)"
  ground-base: "#f5f5f6"
  ground-mist: "#f1f1f2"
  ground-shade: "#e7e8ea"
  ground-groove: "#e3e4e6"
  sunken-well: "#f4f4f6"
  sunken-edge: "rgb(18 18 22 / 8%)"
  hairline: "rgb(18 18 22 / 7%)"
  shell-edge: "rgb(18 18 22 / 8%)"
  panel-edge: "rgb(18 18 22 / 9%)"
  ink-secondary: "#52525a"
  ink-tertiary: "#6b6b73"
  ink-quaternary: "#a8a8b0"
  signal-ok: "#2f8a5c"
  signal-ok-wash: "#eaf5ef"
  signal-warn: "#e6613e"
  signal-warn-ink: "#ac3c22"
  signal-warn-wash: "#fdf0eb"
  signal-error: "#c04444"
  signal-error-wash: "#f9ecec"
  signal-idle: "#a0a0a8"
  signal-idle-wash: "#f1f1f3"
typography:
  display:
    fontSize: "16px"
    fontWeight: 650
    lineHeight: 1.55
    letterSpacing: "0.01em"
  headline:
    fontSize: "15px"
    fontWeight: 650
    lineHeight: 1.3
    letterSpacing: "-0.01em"
  title:
    fontSize: "13.5px"
    fontWeight: 650
    lineHeight: 1.55
    letterSpacing: "0.02em"
  body:
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: "normal"
  label:
    fontSize: "12.5px"
    fontWeight: 550
    lineHeight: 1.4
    letterSpacing: "0.01em"
  caption:
    fontSize: "11px"
    fontWeight: 500
    lineHeight: 1.3
    letterSpacing: "0.02em"
rounded:
  xl: "24px"
  lg: "18px"
  md: "14px"
  sm: "10px"
  input: "9px"
  action: "8px"
  micro: "6px"
  paper: "3px"
  pill: "999px"
spacing:
  pad: "18px"
  gap: "14px"
components:
  button-primary:
    backgroundColor: "{colors.studio-ink}"
    textColor: "{colors.ink-on}"
    rounded: "{rounded.md}"
    height: "42px"
    padding: "0 20px"
  button-secondary:
    backgroundColor: "{colors.print-white}"
    textColor: "{colors.studio-ink}"
    rounded: "{rounded.sm}"
    height: "38px"
    padding: "0 14px"
  generation-pipeline:
    backgroundColor: "{colors.print-white}"
    textColor: "{colors.studio-ink}"
    rounded: "{rounded.md}"
    height: "40px"
    padding: "0 12px"
  chip:
    backgroundColor: "{colors.print-white}"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.pill}"
    height: "28px"
    padding: "0 10px"
  input-field:
    backgroundColor: "{colors.sunken-well}"
    textColor: "{colors.studio-ink}"
    rounded: "{rounded.sm}"
    height: "34px"
    padding: "0 12px"
---

# UI 设计规范与系统设计令牌 (DESIGN)

<!-- impeccable:design-map -->
Name: AIGC Studio Design System
Colors: studio-ink #141416, ink-lift #2b2b30, ink-soft #3f3f46, ink-on #ffffff, ink-wash #f0f0f2, ink-wash-edge #dedee3, print-white #ffffff, frosted-shell rgb(255 255 255 / 86%), ground-base #f5f5f6, ground-mist #f1f1f2 (+18 more in the frontmatter)
Spacing: pad 18px, gap 14px
Radius: xl 24px, lg 18px, md 14px, sm 10px, input 9px, action 8px, micro 6px, paper 3px, pill 999px
North Star: "The Monochrome Print Room"
Elevation:
- Card (静止卡片)：0 1px 2px rgb(16 16 20 / 5%), 0 10px 24px -16px rgb(16 16 20 / 22%)
- Lift (悬浮抬升/Toast/弹出层)：0 2px 6px rgb(16 16 20 / 6%), 0 18px 40px -20px rgb(16 16 20 / 26%)
- Window (整页外壳)：0 1px 3px rgb(16 16 20 / 5%), 0 36px 80px -48px rgb(16 16 20 / 32%)
- Print (相纸)：0 20px 40px -24px rgb(16 16 20 / 42%), 0 4px 10px -6px rgb(16 16 20 / 18%)；悬停加深为 0 26px 50px -24px rgb(16 16 20 / 46%), 0 6px 14px -6px rgb(16 16 20 / 20%)，同时上移 2px。
- 纸边不用边框画：.ofs-print 用两层 0 模糊的环形阴影（0 0 0 11px paper + 0 0 0 12px edge）在图片外侧描出纸边，不占布局，任何画幅都不会把纸边挤歪。
- Focus Ring (键盘焦点)：0 0 0 2px var(--ofs-card-solid), 0 0 0 4px rgb(20 20 22 / 45%)
Don't:
- Don't 使用大面积彩色渐变、炫光或饱和彩色阴影。
- Don't 引入外部位图文件、字体包或 Emoji 符号作为系统图标；唯一例外是模型选择卡的 8 张 56×56 海报（112/96px WebP 构建期内联，base64 总量 ≤20KB）。
- Don't 在单屏视口内放置两个或以上的实心深色按钮。
- Don't 把光桌/相纸这套实物感扩散到其他界面：控制件一律扁平卡片，否则整页会变成一堆拟物盒子。
- Don't 破坏同心圆角规则导致内层切角外露或边距不协调（相纸等实物表面按 `paper (3px)` 处理）。
- Don't 把可折叠小节的标题做成纯标签：标题行就是开关，折叠态的读数是里面装了什么的唯一说明；也不要「卡片里再放一个带标题的折叠行」，那会出现两层箭头和一句重复的标签。
Do:
- Do 坚持以画面为主角，让所有控件与参数面板退守至边缘灰阶卡片中。
- (+6 more)
Full: .impeccable/design-full.md (read a section when you need its detail)

## 状态用色（2026-11-27）

用户保留原来的黑白灰与少量绿色，预警标记指定为 `#e6613e`。正常生成、预热、下载及普通排队使用灰阶；等待异常、额度不足、许可与未提交草稿提醒使用橙色；失败保持红色。主按钮、选中态和参数滑块保持黑白灰。

`--ofs-warn` 为两个主题共有的 `#e6613e`；小字使用独立 `--ofs-warn-ink`：浅色 `#ac3c22` 配 `#fdf0eb`，深色 `#f28b6e` 配 `#35231f`。颜色与图标、状态文字共同表达含义。深度/PBR 就绪只亮一个绿色标记；明确成功的生成、加工、保存、复制反馈使用绿色对勾，保存失败使用红色提示。

## 作品连续体验（2026-11-27）

用户确认作品放大、工坊光影与成图落位三个方向一起实施。图片放大从原位置展开 240ms，关闭从当前缩放位置归位 210ms；保持原生 dialog 的模态、缩放拖动、Esc 与焦点归还。缩略图/作品库到舞台、舞台到工坊使用同一份短时位置交接；后台完成不抢走正在查看的作品。新作品条目以 300ms 落位、相邻条目让位，同树新版本确认 260ms；显影等待图片加载，回看同一作品不重复显影。

工坊光源与焦点标记立即跟手，每帧合并指针移动。预览最多一帧渲染在途，并保留最新请求；切作品或模式后丢弃旧结果。GPU/CPU 预览直接传画布，导出时才编码；画布尺寸不变时不重复分配。隐藏页面停止新预览，减弱动态时跳过位置动画并暂停自动视差。动画失败或能力缺失时仍可直接操作静态界面。

## 创作探索的反馈（2026-11-28）

灵感示例在悬停或键盘聚焦时显示完整提示词，点击后原样带入，纸面以绿色对勾和文字确认。画面与视频的种子栏共用掷骰子入口：立即抽取并固定契约范围内的种子，图标单次旋转 320ms，不延迟数值更新；减少动态效果时完全移除旋转。恢复随机仍清空种子，由生成流程逐次抽取。

舞台与工坊矢量拉帘对比共用「按住看原图」：按钮按压或聚焦画面后按住空格临时显示原图，松开、指针取消、焦点离开、窗口失焦或页面隐藏均恢复，保留拉帘位置。手机宽度下，带灵感说明的空画布与工坊对比画布分别保留至少 400px 外部高度，辅助文字依次排布；触屏按钮至少 44px。

## 工坊逐帧与材质查看（2026-11-28）

序列帧预览的播放、上/下一帧和播放头放在同一条时间线中；完整图集与逐帧预览共用既有滑动胶囊。切到图集停止播放，返回逐帧保留暂停位置；换作品或网格重新定位首帧。方向键逐帧查看，空格播放/暂停，Home / End 跳首末帧。播放中的当前帧只在缩略图条内滚动定位，不滚动整页；隐藏页面停止调度，恢复后从当前帧继续。

PBR 组合预览使用同一材质版本且尺寸一致的四张通道图。进入组合效果时取消单通道高亮，点通道返回该通道，换作品/工具关闭组合预览。光源标记立即跟手，计算按帧合并；方向键移动，Shift 加大步幅，Home 与「复位光源」归位。「原色对照」显示反照率本色，返回光照保留光源位置。控件沿用灰阶，手机上的新增操作入口至少 44px；计算与对照均复用已读取的贴图，不提交生成任务。

## 挑选、交接与完成反馈（2026-11-28）

作品库批量选择后在工具条下呈现可横向滚动的已选缩略图，点击即可取消；筛选不会丢选择，删除作品后同步移除。复制路径等待系统剪贴板写入成功后才显示数量与绿色对勾；在途换选、失败、卸载不会误报成功。助手提示词复制使用同样的成功语义，失败就地给出重试文字。

助手带入参数面板后，提示词、画幅和张数原位标记，交接摘要取实际表单值；跨算力来源说明保留的当前模型。摘要可关闭，6.5 秒后收起，开始修改、切作品或切工作区立即清除，避免旧反馈挂到新状态。

本机模型就绪后说明用途并衔接到相应工具。抠图进入本机极速路径，深度进入端侧路径，超分进入创作页引导选择作品；不自动开始推理。跳转遵循设置原有的未保存草稿保护。

本次会话中完成且尚未查看的作品以真实缩略图和数量提示；保持当前视图及作品。点缩略图查看对应成图，点数量打开队列，关闭提醒保留队列记录。冷启动历史不提示；失败、取消与正在查看的批次不计入成功提醒；工作区独立。所有新增反馈保持灰阶与小面积绿色，不增加自动播放装饰或声音。

## 算力查看与模型准备（2026-11-29）

算力选择、已提交任务与活跃会话分别表达：切换来源只改变查看和后续提交，不迁移已有任务；弹层说明旧会话和任务继续运行。新来源任务进入同一串行队列，轮到它时再切源。手动跨源连接先给出等待当前任务完成并关闭旧会话的说明；运行中重排同样保留当前任务。

切到本机 GPU 保留模型、精度档和创作参数。引擎、模型权重和当前精度档各有独立状态；模型或精度档尚未下载用灰阶就地说明，并提供「下载模型」入口。切换和打开面板不启动引擎或下载；用户点击下载或生成才进入准备流程。手动启动与图片重绘仍检查运行条件并引导准备。

模型卡、算力弹层与提交入口读取同一份运行条件；算力面板以当前选择的模型和精度档为准。来源保存期间执行按钮呈现等待状态，连续点击只提交一次；保存失败保留错误，模型联动的成功提示只在来源保存成功后出现。本机模型缺失的错误卡提供对应模型及精度档下载，禁止沿用升级私有 Worker 的说明。生成入口对可下载权重先入队，由宿主准备后继续，详见下方 2026-12-03 更新。实现规则见 [`PROVIDER_INTERACTION_RULES.md`](PROVIDER_INTERACTION_RULES.md)。

## 本机精度与下载反馈（2026-12-02）

明确点击 Q4/Q8 即同步到表单和顶栏精度摘要；权重未下载时保留该选择并展开下载说明，关闭重开不回退。点击下载/重试或生成才准备文件。独立下载完成仅在原选用意图仍有效时选用一次，期间改选和取消后不抢回选择；生成任务的准备按已提交快照继续。

本机生图模型与引擎下载进入常驻顶栏队列，跨创作、作品库和工坊持续显示模型、档位、阶段、字节量与实际采样速度；关闭模型卡后由队列承接，避免留下独立悬浮下载条。普通下载使用灰阶，未知总量用不定进度，准备完成前最多显示 99%。校验与保存配置使用具体阶段文字，保存阶段禁用取消；进度连接失败保留读数并重连，取消失败独立显示错误且保留真实任务阶段。生成重试提交成功后才移除原失败记录。

## 桌面检视与位置交接（2026-12-03）

舞台查看、涂抹与扩图之间使用 260ms 位置交接；涂抹底图和蒙版作为同一编辑平面移动。整图重绘从舞台回填左栏「参考图 / 底图」槽，不展开舞台编辑器。切版本时保留短时旧画面，目标图片就绪后交接，旧画面最长保留 1.5 秒。快速操作、页面隐藏和卸载取消旧动画，不改变草稿、参数回填与任务焦点语义。版本面板与作品库的“在工作台打开 / 重绘编辑”提供明确图像来源；作品库正文与快捷预览入口的关闭归位不再依赖当前焦点恰好落在图片上。

作品库筛选与批选立即生效，保留项目按路径进行 260ms 位移，新增项目 180ms 局部进入；每次最多动画 60 个视口内项目。已选托盘按吸顶坐标处理，跨筛选保留选择。模型样片九宫格与单图按选中画面展开、归位 260ms；主图解码后才同步题材、模型名与实测耗时，旧加载结果不能覆盖新选择。样片条支持方向键和 Home / End。减弱动态时以上位移直接落定，保留所有操作。

## 确认卡与本机模型自动准备（2026-12-03）

创作助手明确指定的模型跨澄清保留；推荐其他模型需用户明确选择，不能因未下载而替换。确认卡绑定具体权重版本和采样参数。本机缺文件时显示「下载并生成」及首次下载量，点击立即创建生成任务；同一任务经过准备、下载、校验、引擎等待后继续生成，期间更改表单不改已提交快照。队列显示准备阶段与下载百分比，准备完成前最多 99%。取消生成任务只解除它对共享下载的等待，独立下载仍可在队列取消；准备失败保留原请求供重试，重启后沿用队列确认恢复。

列表和确认卡按具体版本标记就绪；顶栏双档模型同时显示「极速/质量 · 精度」，避免两种 Q8 混淆。UI 工具返回卡片即结算对应步骤；历史中已有卡片的工具恢复为完成，缺结果的工具显示中断。复用现有灰阶、字体、图标与空间，不新增全局样式或栅格资产。

## 品牌图标同源（2026-12-06）

安装包、窗口、系统托盘、界面顶栏与引导页共用同一枚「暗房 A」：墨黑渐变圆角磁贴 + 两页斜切相纸构成的 A + `#E6613E` 安全灯点。几何母版定义在 `tools/build-icons.py`，`web/public/favicon.svg` 与 `web/studio/StudioIcon.jsx` 是同一套坐标的矢量副本，不允许另起一套线稿图标。

小尺寸不是把 1024 直接缩小：托盘位图（16/20/24/32）由同一套形状的参数化小尺寸母版生成，收紧留白、放大 A 与灯点、加亮倒角框；macOS 菜单栏使用单色模板图，由系统按亮暗重新上色。界面里的品牌标记自带磁贴底色，容器不再叠加第二层背景或投影，悬停只做 1.04 倍缩放。

`npm run icons:check` 校验三层资产齐全与尺寸表完整；CI 与 Release 流程都会在打包前执行它，防止任一端单独漂移。

## 安装与卸载向导（2026-12-25）

Windows NSIS 安装包与卸载程序（`build/nsis-ui/` + `build/installer.nsh`）沿用同一套暗房极简语言：无边框圆角窗体、墨黑微渐变底色（`#16161A → #0E0E11`）、淡安全灯晕光、`#E6613E` 主按钮/复选框/细进度条，不放标题栏文字、背景网格或冗余宣传卡片，每页保留 2～3 个核心视觉焦点。

深色背景文字使用 GDI+ `AntiAliasGridFit` 避免 RGB 子像素彩边；UI 线程单独开启 `Per-Monitor V2` 缩放以规避 NSIS 宿主进程 DPI-Unaware 导致的双重放大。插件仅依赖 Windows 系统 DLL，构建产物输出至 `.tmp/nsis-ui/`（不入仓库）；静默安装（`/S`、`/D=...`）与自动更新（`--updated`）完全旁路自定义窗口。

## 响应性、撤销容错与键盘优先（2026-12-08）

同心圆角派生规则固化到 `web/styles/tokens.css`（`--ofs-r-inner-lg/md/sm`，按 `max(floor, outer - padding)` 计算），作品条、画廊骨架卡与命令面板统一引用；算力与队列弹层以 `transform-origin: top right` 锚定右上触发胶囊。舞台交接接入 800ms 高频交互降级（`motionDurationFor`）：连续第 3 次压缩至 45% 时长，第 4 次起 0ms 瞬切，快速翻图不拖沓。

画廊删除遵循「撤销优先于确认」：点击后立即乐观移出画廊与作品条，在右上角 Toast 提供 5.2 秒内联「撤销」按钮，窗口内连续删除自动合并进同一撤销批次并续期，切工作区取消挂起计时器，窗口期满才落盘删除。作品条与画廊卡片在悬停/聚焦时异步预取原图，首屏拉取期间以同比例骨架屏占位避免布局跳动与空态闪烁。

工作台全局提供 `Cmd/Ctrl + K` 命令面板（遵循黑白灰明度层级与 `useFocusTrap`），聚合视图/模式切换、模型与算力选择及近期作品提示词直跳；非输入且无 `aria-modal` 弹层时支持 `G`（画廊）、`N`（新建草稿）、`R`（重抽）。流水线活跃阶段按本机近 30 天真实运行账本（样本 `>= 2`）展示 `· 通常 ~Xs` 冷/热耗时参考，节点触发耗时预警时就地提供「查看日志」入口；状态文案前置核心动词，去掉冗余「正在……」前缀。
