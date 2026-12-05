# 实时打光后续调研与分档实验（2026-11-29）

> **范围**：核查第一方论文、官方仓库、具体权重卡；完成本机 AMD 880M / Chrome WebGPU 小步试验。未执行新的 CUDA 模型推理，未将研究候选登记成产品可用模型。<br>
> **接续**：[`WORKSHOP_RELIGHT_UPGRADE_PLAN.md`](../completed-plans/WORKSHOP_RELIGHT_UPGRADE_PLAN.md)、[`WORKSHOP_SPATIAL_SOTA_RESEARCH.md`](WORKSHOP_SPATIAL_SOTA_RESEARCH.md)、[`WORKSHOP_HYBRID_COMPUTE_PLAN.md`](../completed-plans/WORKSHOP_HYBRID_COMPUTE_PLAN.md)。<br>
> **可复现入口**：[`tools/relight/README.md`](../../../tools/relight/README.md)。完整来源快照、输入哈希、数值结果、渲染结果位于 `.tmp/relight-research-2026-11-29/`，按仓库约定不入库。
> **后续诊断**：§8 完成斑驳来源拆分、168张同图对照、Lotus-D真实CPU推理与1秒任务调度验证。用户已将选型优先级改为画质，可接受约1秒更新一次；首轮帧率目标仅保留为历史测量。
> **2026-11-30 续测**：§9补充32张同强度方向响应、16张旧光照拟合输出与真实Chromium后台1秒CPU负载测试。研究调度器的浏览器计时器绑定问题已修正；正式UI尚未引入该原型。
> **可运行预览核心**：§10新增真实CPU Worker打光、高亮/轮廓保护、64张消融和96步灯轨迹；120次真实调参通过最新请求队列。实现位于研究工具，旧硬阴影与发际亮边尚未达到默认接入门槛。
> **边缘/本征续测**：§11区分混合边缘与烘焙旧光；§12完成Marigold-IID-Lighting实际CPU推理、256/768处理分辨率和步数消融。推荐分辨率显著改变解析结论，真实直接底色替换仍有细节损失。
> **架构重选（2026-11-30）**：[`WORKSHOP_RELIGHT_ARCHITECTURE_RETHINK.md`](WORKSHOP_RELIGHT_ARCHITECTURE_RETHINK.md)重新核查14仓库、7模型与3个demo；高质量主线提议转为源图条件的神经光照变换，几何/PBR作控制先验。优先Klein4B室外光球LoRA与室内PIXLRelight对照，尚未实跑新候选。

## 1. 选型结论

建议把现有双轨流程发展成 **极速预览 → 可选材质增强 → 按需 AI 重塑**。三者共用灯位，但生成式模型不能保证逐像素复现浏览器代理。默认预览已有可用性能基础；当前更明显的质量瓶颈是原图旧光照、几何和材质估计，继续叠加屏幕空间 GI 不能自动解决这些问题。

本轮优先级：

1. **极速档优先保证画面干净和方向响应**，以DA3-Small + 现行WebGPU为对照，复用一次准备的法线。用户允许约1秒更新一次；不以16.7ms为硬门槛。低频预览应保留最新灯位并丢弃过期结果。
2. **先做高质量法线与现有 CHORD/Marigold 通道的受控对照**。ShadeNet直接换法线也出现斑驳，不仅是底色失败；§8已撤回“可直接替换默认”的推断。Lotus-D几何更规整，成片仍需处理旧光影叠加。
3. **PIXLRelight 是新增的快速神经修整科研候选**：物理代理条件与逐像素仿射调制契合本工具，但模型限非商用、主要训练于室内，需要先做同图 CUDA 测试。
4. **Cosmos-Transfer1-DiffusionRenderer 作为高质量 HDRI 成图候选**，先单图 inverse/forward 两阶段对照。它不适合直接替换浏览器逐帧预览，16GB 是卸载条件下的运行下限，不是轻量或实时的证明。
5. **LiveLight 留给流式视频专项**；LBM 留给前景与背景融合专项。两者和本工具单张全场景可拖灯的输入、任务不同。

这里的 SOTA 分属不同数据集、任务和条件接口；没有一张可信的跨方法“全能最好”排名。用户引用的“2026 影视横向评测”未找到足以核验的具体来源，本轮不据此排名。

## 2. 对所列方案的第一方核查

| 方案 | 已核实能力与发布 | 控制、资源与限制 | 本项目取舍 |
| --- | --- | --- | --- |
| **DiffusionRenderer / Cosmos 升级版** | [学术项目][R1]与 [Cosmos 官方仓库][R2]明确区分学术 SVD 版和 Cosmos 升级版。inverse 估计 basecolor、normal、depth、roughness、metallic；forward 用 G-buffers 与 HDRI 合成 | README：图像约16GB，建议≥48GB；示例视频峰值约27GB；可卸载 transformer/tokenizer；约56GB权重、≥70GB磁盘；官方测试 Ubuntu、A100/A6000。代码 Apache-2.0，模型 NVIDIA Open Model License，**不能与 UniRelight 的非商用协议混为一谈** | 高质量云端单图候选；测冷启动、五个 inverse pass、forward、卸载耗时及总峰值。不能只报16GB或把视频峰值推广到所有分辨率 |
| **Physically Controllable Relighting** | [SFU SIGGRAPH 2025 项目][R3]：单目几何与本征成分构建彩色 mesh，path tracing 代理再经前馈 neural renderer | 显式点光、聚光、环境光。页面标 patent pending；本轮未核实官方可下载推理代码与权重 | 借鉴“代理 + 修整”结构，不登记为可运行模型，也不推定其专利/授权结论 |
| **TokenLight** | [CVPR 2026 论文][R4]与[项目入口][R5]：强度、颜色、环境、diffuse level、3D灯位属性 token | 单图参数控制。项目交互入口与论文已公开；本轮未核实完整可下载推理包、权重及授权 | 控光接口研究参考；不能按只有论文的条目排进可落地模型菜单 |
| **LumiTokens** | [ECCV 2026 官方代码][R6]、256/512 checkpoint 链接已发布。场景 token 与 light-ray token 联合编辑 | 官方 quickstart **4张带位姿 context view**、8张 target view，非任意单图端到端工具；环境、点光、面光与新视角。代码 CC-BY-NC-SA-4.0，权重/数据另核 | 多视图可重打光资产储备；不能将它当作 TokenLight 同类单图 DiT 的同义名称 |
| **SynthLight** | [CVPR 2025 项目][R7]：合成人脸物理渲染、多任务训练、输入图 CFG，HDR 环境图人像重打光 | 官方描述增强身份与细节保持；本轮未核实可下载官方推理权重。论文结果不保证“严格不变脸” | 人像质量对照与训练方法参考；不宣称已接入或本地可跑 |
| **LiveLight** | [TOG 2026 官方仓库][R8]：多平面 irradiance 条件、几何反馈蒸馏、滚动窗口；代码与 ModelScope 权重已发布 | 作者报告4步、15.78FPS、0.253s延迟。**吞吐与延迟不同**；需另配 SD image variations、VAE、encoder、depth 等底模。代码MIT不覆盖全部权重许可 | 视频专项首测候选。不能把它标成 ICLR 2026、60FPS或浏览器零延迟模型 |
| **Light-X** | [ICLR 2026 官方代码][R9]与 HF checkpoint：相机轨迹与 text/background/reference/HDR 光照联合控制 | 生成式视频/相机编辑，官方代码 S-Lab 非商用。其输入与时间开销不等同 LiveLight 的流式拖灯 | 运镜成片储备，不作为静态极速预览 |
| **LightCrafter** | [项目][R10]与[仓库][R11]：PBR 代理经视频扩散 refiner 补充复杂光传输 | 本轮固定 README 仍写 **Code coming soon** | 管线结构参考；“已有仓库”不等于已发布推理代码 |
| **Clipdrop / Beeble SwitchLight** | [Clipdrop][R12]支持拖动光源；[Beeble SwitchLight 3][R13]是 video-to-PBR，支持后续3D重打光 | 商业产品可作体验参考；本轮未找到支持通用“60FPS、1–2秒预处理”的完整同设备基准。也未核实 Clipdrop 使用 DSINE/StableNormal | 学习先准备、再连续布光的交互；开源组件组合应称替代原型，不声称复现闭源系统 |
| **StableNormal / DSINE** | [StableNormal][R14]：SIGGRAPH Asia 2024，one-step YOSO + refinement，代码Apache；[DSINE][R15]：CVPR 2024 Oral 原生法线 | 只改善法线，**不负责去光底色、roughness、metallic**。DSINE 原 LICENSE 限非商用内部/学术科研，并明确限制用于开发出售产品；不能泛称宽松开源 | StableNormal 可作高质量法线参考；DSINE 不按商用组件引入。浏览器 ONNX 与后端数值仍需实测 |
| **RGB↔X / Lotus** | [RGB↔X][R16]：SIGGRAPH 2024，室内 RGB→X、X→RGB，代码权重已发布；[Lotus][R17]：ICLR 2025，一步深度/法线，官方 v1-1 normals 有Apache模型卡 | RGB↔X推荐≥12GB NVIDIA，Adobe Research License仅非商用研究，按通道扩散推理；README还说明 demo metallic checkpoint 与论文不一致。**Lotus没有 albedo/roughness 解耦能力**；其 normals v1-1权重文件合计约4.32GB，单步不等于端侧轻量 | Lotus法线候选优先于误用其做SwitchLight整套替代；RGB↔X只作室内科研对照 |
| **LBM** | [ICCV 2025 Highlight 代码][R18]与[已发布 relighting 权重][R19]，一网络步图像翻译 | 已发布权重明确为**让前景融入给定背景光照**。论文中光照/投影控制变体不等于该checkpoint直接暴露XYZ光源接口。代码与权重CC-BY-NC-4.0；safetensors约5.02GB。未核实所引30–80ms整链路基准 | 可做现有去背/换背景后融合实验；不作为全场景任意灯位默认模型 |
| **PIXLRelight（新增）** | [Oxford论文/代码][R20]与[权重][R21]已发布，intrinsic conditioning + transformer + per-pixel affine modulation | 输入 source + target RGB或线性HDR Cycles passes。作者0.09s是RTX A6000前向口径，**不含恢复mesh、PBR、去光预处理等整链路**。代码MIT，checkpoint约2.56GB且CC-BY-NC-4.0；主要室内，强投影/镜面变化仍有失败例 | 最贴近快速代理修整的下一轮科研候选；先用官方Cycles条件，再试本项目代理，不将二者视作等价输入 |
| **UniRelight** | [NeurIPS 2025 官方代码][R22]及模型已发布，联合视频分解与合成 | **NVIDIA OneWay Noncommercial License**，不同于Cosmos DiffusionRenderer | 单独保留高质量科研视频对照，不继承Cosmos的商用许可 |
| **Marigold V2（补充）** | [官方代码][R27]及分别发布的depth/normals/albedo checkpoint，2026-09发布；本项目上一轮已核查 | Qwen-Image-Edit底座的单步dense prediction；官方1024²约17GB、2048²约29GB，Apache-2.0。单步仍是重模型，几何/本征输出不等于生成式重打光 | 高质量GPU材质/法线参考；不能塞进浏览器每帧路径，也不沿用旧Marigold的运行预算 |
| **StreamDiffusion + IC-Light** | [StreamDiffusion][R23]为流式生成管线；[IC-Light][R24]为专用光照模型 | 未核实二者组合在同硬件、分辨率、步数下的15–30FPS正式基准。SD1.5 FC的8通道输入、scheduler/LoRA/CFG/TensorRT适配需要实际验证；不能直接沿用普通img2img测速 | 优先用已蒸馏且明确光照条件的LiveLight作视频比较；组合保留研发备选 |

**授权纠偏**：Cosmos官方README及实际 [inverse权重卡][R28]、[forward权重卡][R29]指向 [NVIDIA Open Model License][R25]，明确商用许可及附带条款；本轮只读公开资料，未接受门禁或下载其权重。SD1.5 [IC-Light模型卡][R26]正文末尾声明 `creativeml-openrail-m`（HF API的cardData.license为空，须读取正文），不应沿用v2/FLUX的非商用描述；产品当前 `non-commercial` 标签暂未改动，需要把实际使用的 `stablediffusionapi/realistic-vision-v51` 底模、offset权重及依赖逐项核验后单独修正。许可标签不能因代码是Apache或MIT就自动放宽。

## 3. 当前源码的能力边界

- 已有 GGX、screen-space shadow/AO、GI、Canvas直出与最新帧调度。问题并非尚未启用这些技术。
- `lightZ` 当前钳制为0.08–1.2，表面为 `-depth × 0.55`，深度是分位归一化场。**这不是metric 3D坐标，也不能在真实几何背面任意布灯**。
- `spot` 目前用画面径向范围收束，没有独立3D灯朝向、真实光束锥与可见背面几何。
- 固定冷色辅助光不是可独立编辑的第二盏灯。亮度高频微凹凸可能把旧阴影或绘画笔触当作几何；换法线时必须同时对照 bump 强度。
- 物理预览已在 `Workshop.jsx` 准备并复用 `normalPixels`。实验中“每帧生成法线”的慢结果是反例，**不是产品当前路径的速度**。
- 现有 IC-Light 桥接已传 X/Y/Z与颜色；`run_ic_light` **未承接物理轨 intensity、ambient、rim、shadow、spot、GI**。方向条件是在源图上合成渐变后送入FC输入，不是完整照明模型；仅完成接线，新的灯位一致性仍待CUDA真机验证。

这些边界决定了高质量升级需要本征信息或神经修整，也决定了“同一灯位”不能在界面上被包装成所有模型都严格支持的相同参数。

## 4. 本轮小步试验

### 4.1 固定方法与范围

使用上一轮已冻结的四张仓库样图：人像、动漫、微缩摊位、书店街景。源图、DA3深度、ShadeNet CPU输入/输出与四个现行渲染器均记录SHA-256。ShadeNet权重为35,061,482字节，固定revision `6f3c1b617ef052ba45453a6287771166f5e6ac59`；实际SHA-256 `f273b36084478f6294f9acb7ec6bae50aacf973b4881e97aabdc35ed32ce2b3d`。

本轮**不重新称量CPU模型性能**，材质对照明确使用前轮ORT 1.27 CPU已验证的缓存输出。新版ORT只从npm打包解压到研究目录，不修改项目依赖/lockfile。浏览器使用现有 `tools/promo` Playwright和安装的Chrome 158.0.8127.88；适配器AMD / RDNA3。

### 4.2 轻量去光模型数值：新版ORT仍不能直接采用

| 路径 | 样本 | 对CPU参考的全通道MAE | 结论 |
| --- | --- | ---: | --- |
| ORT-Web 1.22 WebGPU复测 | 人像 | 0.48364 | 失败，复现前轮问题 |
| 隔离ORT-Web 1.31.1 WebGPU | 人像 / 动漫 / 微缩 / 街景 | 0.43674 / 0.43773 / 0.51464 / 0.51124 | 四图均失败 |

门槛为每通道MAE/CPU标准差<1%，且长度、形状、有限值正确。虽然输出形状与有限值检查正常、暖机前向约0.62–0.75s，数值偏差远超门槛，**速度不能作为可用证据**。未定位具体算子，不推断与其他模型问题同源。

### 4.3 画质对照：法线和底色分开评价

固定DA3深度、左右两个等幅灯位，七种变体，共 **4 × 2 × 7 = 56张结果**：

1. 现行极速：原图底色、深度法线、保守高光增益。
2. gain-only：相同深度法线，只启用 `hasPbrNormal` 的高光/轮廓增益，作为控制。
3. albedo-only：只换去光底色。
4. normal-only：原图底色 + 模型法线及其增益。
5. albedo-normal：底色 + 模型法线。
6. albedo-normal-no-bump：关闭RGB高频微凹凸，其他同5。
7. albedo-normal-gi：其他同5，开启GI。

法线/底色通道先按模型等比补边裁回源画幅，再以同尺寸送入renderer；不能让尺寸不匹配触发静默回退。法线只做线性插值再由shader归一化，不作颜色校正。

人工检查结论：

- **仅换法线值得继续验证**：人像脸部、衣褶及微缩碗表面有更明显的朝向响应；动漫部分笔触会成为不自然起伏。相对gain-only检查仍有局部几何响应差别；“换法线”的总收益不全来自模型，不能忽略增益控制。
- **ShadeNet去光底色本轮不胜出**：人物细节、动漫边缘与书店文字被抹平，微缩场景背景混色；即使法线/GI改善亮度，不能恢复被底色预测丢掉的纹理。
- **GI增加暗部亮度/色溢，未解决细节丢失**；不能把更亮当作全局光照更准确。
- 这是同图受控观察，无目标光照真值，也没有真实照片数据集，**不产生PSNR/LPIPS排名、不宣称人脸身份严格保持或泛化胜出**。

可视结果：研究目录 `contact-sheet.png`（右灯对照）和 `normal-control-sheet.png`（左右灯、增益控制），原尺寸失败例位于 `renders/`。未将这些研究图加入产品资产。

### 4.4 极速/精细分辨率的实际帧成本

法线预先计算、同一源图连续移动灯位、每项24帧，丢弃4帧暖机。计时包含JS准备、上传、GPU完成；预览不回读像素、不编码PNG，**不含舞台显示、指针输入到显示的整链路**。768/1024是将512源图重采样以增加工作量，只测成本，不证明高分辨率质量。

| 预览尺寸 | 预计算法线，无GI median / p95 | 预计算法线，有GI median / p95 | 每帧生成法线，无GI median（反例） |
| --- | ---: | ---: | ---: |
| 512² | 7.70 / 9.70ms | 9.25 / 10.60ms | 33.50ms |
| 768² | 13.45 / 16.40ms | 24.10 / 26.20ms | 66.95ms |
| 1024² | 13.70 / 14.90ms | 69.60 / 74.00ms | 105.20ms |

1024无GI与768接近可能涉及GPU/JS固定开销和调度；样本短，不能据此宣称1024比768更优。此表不是显示FPS，不把 `1000 / 单帧ms` 写成稳定交互帧率。GI在1024成本明显增加，宜在静止后提高或单独启用。

**首轮分档建议（后被用户预算修正）**：默认512、GI关闭，按16.7/33ms调整预览。当前以§8.5为准：允许约1秒更新一次，优先检查画质、最新状态、取消和主线程响应；不为追求高FPS提前淘汰高质量路线。现有normal复用行为继续保留。

## 5. 推荐的渐进流程与数据语义

这是本轮基于明确需求的流程提案；尚未改动正式UI。

| 阶段 | 用户操作 | 后台工作与反馈 | 结果 |
| --- | --- | --- | --- |
| **极速预览（默认）** | 拖灯位、改颜色/亮度，快速比较 | 使用已有几何；没有时按现有DA3准备。拖动不等网络。展示“实时预览”及准备状态，不承诺首次零等待 | 可直接保存当前效果；不是强制先跑重模型 |
| **材质增强（可选）** | 当前画面旧光影明显时点“增强材质” | 先复用已对齐PBR通道；缺失才按需推理。进度可取消；模型/执行位置按资源显示 | 对同一源图、同一灯位继续实时渲染，允许和极速结果对比 |
| **AI重塑（可选）** | 灯位确定后选适合任务的已验证模型并生成 | 列出支持的条件和预计等待范围；模型选择与本机/云端位置分开。任务提交时冻结灯位快照 | 生成新版本，提供原图/极速/AI对比与采用入口；后台完成不覆盖正在编辑的画面 |

沿用已有黑白灰、画面主导与执行位置控件。质量入口表达“要怎样的结果”，计算位置表达“在哪里运行”，不要把极速/精细误写成本地/云端：有缓存PBR时浏览器也能精细渲染，强独显也能跑AI模型。

内部建议维护一份版本化 `lightingState`：源图内容标识、几何/材质来源、灯类型/位置/颜色/强度、ambient、曝光、条件能力与代理版本。当前归一化X/Y/Z明确标其坐标系；将来有相机内参与metric depth再增加真实空间语义。

每个模型adapter声明支持项。例如：

- Cosmos：HDRI方向/旋转/曝光；单个光球可转为环境图亮斑，但不能承诺精确局部点光距离衰减。
- LiveLight：按其多平面irradiance及相机/深度约定生成条件，不将本项目归一化Z直接当metric Z。
- PIXLRelight：source + Cycles线性HDR passes或reference intrinsic；本项目GGX+SSGI输出不是官方Cycles passes，须单独做条件替代实验。
- 当前IC-Light：X/Y/Z/颜色渐变条件；其他物理控件不视为已承接。
- 已发布LBM：source composite + target background，不暴露未经验证的XYZ光源菜单。

保存源图、参数快照、模型与权重revision/seed、代理哈希和支持条件。AI输出几何不能无条件复用原图旧depth/normal；如果画面结构改变，需要重新对齐或推理。连续重塑优先回到同一源图，避免版本链反复重绘积累身份/细节漂移。

## 6. 下一轮小步实验与退出条件

| 实验 | 范围 | 资源策略与验收 |
| --- | --- | --- |
| **E1 法线/材质增强** | 四类图扩为16张，固定DA3与灯位；现有CHORD/Marigold通道、Lotus-D normals v1-1、StableNormal逐项对照 | 先4图、左右两灯位；新增模型只预处理一次。检查发丝、文字、暗部、金属、动漫；优于gain-only且没有新严重伪影才扩样本。记录冷启动/推理/磁盘/峰值 |
| **E2 IC-Light桥接** | 原始FC输入与当前方向渐变输入同seed/steps，对照左右灯位与三种颜色 | 用现有Worker、16GB卡单图；明确记录位置之外哪些参数未承接。保持构图/身份与方向变化均有收益才保留桥接默认 |
| **E3 PIXLRelight代理修整** | 先官方室内样图 + 官方Cycles passes；再同场景本项目代理条件 | 代码MIT/模型NC按科研实验隔离。权重约2.56GB不等于运行峰值。先一图，另测RGB分解与Cycles条件，记录端到端和纯forward；不适合动漫/人像则保留室内专用 |
| **E4 Cosmos高质量单图** | 一张强旧阴影人像、一张室内、一张金属；inverse5通道缓存 + 两个HDRI forward | 准备≥70GB磁盘，优先48GB卡；只有16/24GB则显式卸载并记录退化。五通道与forward总成本都报；两张失败即停止扩视频，保留失败例 |
| **E5 LBM前景融合** | 现有cutout前景 + 两种目标背景，和原始合成对照 | 按官方checkpoint任务使用；不拿输出全图PSNR评身份。阴影/色彩融合胜出且主体细节可接受才做工具接力 |
| **E6 LiveLight视频** | 先短片与固定灯，再流式60s并在线改变灯位 | 记录warm/cold、VRAM、吞吐、首帧/条件改变到显示延迟、闪烁、丢帧、取消。论文15.78FPS不作为本项目验收通过；云端另计上传/网络/解码延迟 |

不需要同时部署所有模型。下一轮先E1/E2，随后按实际卡资源只选择E3或E4。当前本机无NVIDIA CUDA，本轮未新开云卡、未下载这些多GB模型，CUDA实测与产品接入仍是明确待办。

## 7. 固定源码revision

源码与权重分开固定。下列为本轮读到的源码HEAD；完整40位SHA、文件来源及HF权重revision在研究目录 `sources/report.json`。

| 仓库 | 本轮源码revision前12位 |
| --- | --- |
| Cosmos DiffusionRenderer | `0f3e2dc43503` |
| LBM | `cafebc46a9ac` |
| LiveLight | `f17e981f3f7a` |
| LumiTokens | `f99c77e7024a` |
| Light-X | `2eb91be6d60d` |
| LightCrafter | `78b279916693` |
| Lotus | `b737e12238d2` |
| DSINE | `ef0c2afa32b4` |
| StableNormal | `594b934630ab` |
| RGB↔X | `977e0df27d36` |
| UniRelight | `27d86df8e45d` |
| PIXLRelight | `f8cb2dba4d08` |
| LightLab | `ef5997ce8bbd` |

## 8. “换法线后变脏”诊断与质量优先实验

### 8.1 结论修正

上一轮“法线改善立体感，值得继续验证”的观察不足以证明画质更好。局部朝向响应增强的同时，人物和光滑碗面出现斑驳，**ShadeNet原始法线不能直接作为默认升级**。

本轮证据支持的解释是：预测法线包含过强、不稳定的局部朝向变化，着色后表现成额外明暗斑块；原图又带有旧阴影和高光，把RGB直接当albedo再照一遍会叠加旧/新照明。没有发现这四张图的通道错位、上下翻转或简单解码错误导致斑驳；这不是对整套渲染代码“没有任何bug”的保证。

原图灰材质对照仍保留斑驳，因而不能把问题全归结为原图纹理。关闭RGB微凹凸后的全图RGB byte MAE变化仅约 **0.06–0.23**（相对原始法线结果，byte值域0–255）；人物和碗面关闭高光后的变化约1.23 byte。关闭AO/投影/补光/轮廓光、只保留漫反射+环境光后，局部伪起伏仍存在。GI在原问题图中本来就关闭，不是该组脏点的来源。

Gaussian平滑会减弱噪声，也会削掉几何细节；镜像平均没有消除模型错误的大块朝向。更低的高频能量不是更准确的法线，Lotus的清晰结构边界反而会增加全图高频能量，不能用该指标单独宣布画质胜出。

### 8.2 排除实验接线错误

复现与诊断在 `.tmp/relight-normal-diagnostics-2026-11-29/`，不覆盖首轮证据，也不修改正式着色器。

- **原问题复现**：四张ShadeNet `normal-only` 图片逐字节复现，MAE=0；新实验没有因预处理、缩放或模型更新悄悄改变输入。
- **解析shader检查**：三种已知平面法线 × 两个灯位，独立CPU数学公式校验GPU漫反射结果，最大误差≤1 byte；验证x/y方向、法线解码和正向光照，不使用renderer自身输出作真值。
- **真实样图拆分**：原始法线、无bump、保守增益、无specular、纯diffuse、Gaussian、镜像平均、深度/模型混合、统一灰材质、Lotus、低频底色校正、相对照明等，共 **4图 × 左右灯 × 21变体 = 168张结果**。真实目标光照未知，不计算伪PSNR/LPIPS排名。
- **已知球体坐标检查**：独立合成灰色球体及其真值法线，Lotus-D 256px预测比较四种符号组合。x反向的球体内部平均角误差约 **21.93°**，原坐标约38.34°；坐标转换更符合该解析样本，但21.93°残差仍说明模型不是准确的几何恢复器。

### 8.3 新增Lotus-D实际模型推理

下载并实算校验官方 `jingheya/lotus-normal-d-v1-1`，revision `1d4d52149432060efabb0827e0a9fe4a0b63e817`；不是仅引用论文速度。三份权重共 **4,318,467,006字节**，字节数和实际SHA-256均与该固定revision的HF LFS元信息匹配，记录在 `lotus-lfs-check.json`。实际SHA-256：

| 文件 | SHA-256 |
| --- | --- |
| text_encoder/model.safetensors | `bc1827c465450322616f06dea41596eac7d493f4e95904dcb51f0fc745c4e13f` |
| unet/diffusion_pytorch_model.safetensors | `91bf02e9b19d5702e5825ce7ac461ff8b4af5830240b159cfbdae985159b053a` |
| vae/diffusion_pytorch_model.safetensors | `3e4c08995484ee61270175e9e7a072b66a6e4eeb5f0c266667fe1f45b90daf9a` |

使用固定官方源码 `b737e12238d2a41fc582ee8c6c6b1104d318d799` 的回归pipeline，原始forward不改，PyTorch 2.8 CPU、float32、8线程，timestep999、一UNet步、seed12345。peft/tensorboard兼容依赖隔离于实验目录，未修改全局Python或项目依赖。没有CUDA调用。

| 图像/处理长边 | CPU整段pipeline推理 |
| --- | ---: |
| 人像256 | 7.16s |
| 人像512 | 13.25s |
| 动漫512 | 14.48s |
| 微缩512 | 15.22s |
| 街景512（384×512） | 12.25s |

这些是单次样本，不能称为稳定性能分位数。法线**每张源图准备一次并缓存**，调灯时不重复跑网络。此CPU模型本身不满足“1秒内准备完整几何”，只能考虑可取消的一次高质量准备，或随后评估更快的执行后端。

Lotus在灰材质下的衣褶、碗面、建筑平面比ShadeNet规整，局部斑驳明显减少。它也有分段过平、透明/遮挡处朝向错误；街景约10.9%像素z<0，不能简单认定全图相机一致。原始坐标和x反向结果分开保留，深度法线相关性只作辅助，不能替代真值。

更干净的法线仍未解决旧光照：Lotus直接以原图RGB着色时，人像/碗面仍偏暗或发灰。**高质量法线和去光照是两项不同任务**。

### 8.4 保留纹理的两种修整对照

1. **低频底色校正**：用近似albedo/source亮度比的低频log场生成0.7–1.8倍校正，再乘回原始分辨率RGB；只平滑光照校正，保留源纹理和文字。四图准备约61–129ms。与直接使用模糊预测albedo相比细节更完整，但微缩背景有色溢/过亮、旧硬阴影和高光仍残留，不能作为通用去光照默认。
2. **受限相对照明**：目标灰材质照明与中性参考照明取比，用约0.773–1.293倍增益调制原图。成片更干净、纹理保留，但效果也更弱，且仍保留原灯光。它适合作为保守预览候选，不能声称已完成强烈方向转换或全局重塑。

这轮没有把“看起来接近原图”当作重打光成功。下一步要在同等目标光比下检查清晰度与方向响应，同时保留现在的失败图；强旧阴影需要更可靠的本征拆解或神经修整。

可直接查看研究目录中的 `effect-diagnostic-sheet.png`、`clay-lotus-sheet.png`、`texture-lighting-sheet.png` 和固定局部 `crop-sheet.png`。所有图均为研究证据，不加入产品静态资产。

### 8.5 约1秒更新的调度实验

用户明确允许降低预览更新频率，因而把首轮“尽量60FPS”的筛选口径改为 **画质优先 + 最新参数可控 + 计算期间UI可继续操作**。

[`latest-preview-queue.mjs`](../../../tools/relight/latest-preview-queue.mjs) 作为研究参考：250ms防抖、最短1000ms启动间隔、600ms最大防抖等待，最多一项运行任务和一份最新待处理参数。新灯位更新revision；旧结果失效，切图/取消/销毁不能发布过期图。指针松开可flush，但仍保持单任务约束。

[`check-preview-queue.mjs`](../../../tools/relight/check-preview-queue.mjs) 用确定性时钟**模拟**每任务计算1000ms：

- 980ms内连续50次输入，启动2次计算，仅发布最后一次灯位；最大并发1，没有50项旧任务排队。最后输入到最新结果约1.62模拟秒，**没有隐瞒防抖和在途任务带来的额外延迟**。
- 运行中切源图，只发布新源图结果。
- 失败可恢复，销毁后不再启动任务。

该测试没有测真实UI/GPU延迟，正式UI仍未改造。若引入CPU重模型，必须在Worker/后台进程执行，不能以防抖掩盖主线程长时间阻塞。约1秒只是可接受计算预算，不是每次操作恰好1秒可见结果的承诺。

**本轮收口**：排除造成原四图斑驳的常见接线错误，确认法线预测与旧光照叠加是主要待解决项；完成Lotus-D CPU参考、168张受控对照和低频调度参考。默认模型/正式UI暂未替换，后续优先本征拆解/代理修整质量，继续按实际资源选择CUDA实验。

## 9. 同强度与旧光照拟合续测（2026-11-30）

### 9.1 排除“效果更弱所以更干净”

从保存的左右灯位输出提取半log亮度比，去掉全局偏置，再分别归一到 **0.15 / 0.35 stops RMS**，最后乘回同一原图线性RGB。四张图 × 四个方法 × 两档强度，得到32张输出。该诊断只匹配方向响应幅度，不代表不同方法生成了物理相同的目标光照。

同等变化强度下，ShadeNet原法线在碗面仍有可见斑块；简单平滑只部分减轻。Lotus法线产生更连续的表面变化，说明其改善并非只来自整体打光减弱。

固定的光滑碗面ROI在0.35 stops对照中的高频光照残差RMS分别为：

| 方法 | ROI残差（stops RMS） | 全图高亮截断像素 |
| --- | ---: | ---: |
| ShadeNet原法线 | 0.0404 | 7.25% |
| ShadeNet平滑 | 0.0354 | 7.50% |
| Lotus | 0.0153 | 9.99% |
| 原受限相对光方案放大到同强度 | 0.00856 | 20.02% |

ROI残差不是通用画质评分；这里只在预先固定的平滑碗面作噪声诊断。人物细纹、建筑棱线和真正表面细节也会贡献高频，不能一概消除。相对光方案在同强度下仍平滑，但强行放大后高亮截断显著，**不能仅凭干净就宣布它适合强打光**。0.15 stops时上述截断约0.85%–1.07%，更适合保守预览范围。

输出位于 `.tmp/relight-strength-matched-2026-11-29/`：`matched-0.15-sheet.png`、`matched-0.35-sheet.png`、`matched-bowl-crop.png`、`report.json`。目录名沿用冻结输入日期。

### 9.2 一次估计旧光照，再连续换灯

新增 [`fit-source-lighting.py`](../../../tools/relight/fit-source-lighting.py)：使用Lotus法线与近似albedo/source比值，鲁棒拟合九项低阶辐照度基函数。通过正则化限制局部起伏，不把底色网络的空间斑块原样传入旧光估计。新灯生成目标辐照度后，以 `target / fitted_source` 调制原图RGB，保留原始纹理。

**独立解析检查**：给定已知法线、反照率、属于该九项模型族的旧/新光照。直接乘新光的线性RGB MAE为0.0519，先抵消拟合旧光再乘新光为0.000600；旧光拟合MAE为0.00176。这只验证代数与拟合流程，真实单图的几何/反照率估计仍有歧义。

**四图实际CPU样本**：复用已缓存法线，一次拟合约18–24ms，更新并PNG编码约34–46ms。首次旧脚本计时把两个方法累加在一起，已修正为分别计时并重跑；结果不是p95，也不含12–15秒Lotus预处理。计算余量在用户允许的约1秒预算内，后续可用于更好的几何/光照模型。

人工观察：碗面和人物局部比直接重复着色更可控，源纹理没有被预测albedo直接替换；街景/动漫的发光物体与材质仍可能被拟合成照明，真实硬阴影和镜面项不能由九系数解释。固定目标的高亮截断仍约0.89%–5.24%。因此作为**旧光补偿预览候选**继续，暂不视为完整去光照或旗舰模型替代。

输出位于 `.tmp/relight-sourcefit-2026-11-30/`，`source-fit-sheet.png`同时展示原图、拟合旧光、只加目标光、补偿旧光后的左右灯位；共16张新成图，保留不理想样例。

### 9.3 浏览器实际1秒负载与计时器修复

[`preview-load-fixture.html`](../../../tools/relight/preview-load-fixture.html) 是最小原生控件测试夹具，使用后台Worker实际持续计算1000ms。使用已有Playwright与安装的Chrome158执行，不安装新浏览器。它验证低频预览架构，不代表实际模型已达到1秒。

首轮真实浏览器发现研究调度器把 `setTimeout` 存进clock对象后作方法调用，Chrome抛 `Illegal invocation`；确定性模拟没有覆盖该浏览器接收者限制。已在研究 [`latest-preview-queue.mjs`](../../../tools/relight/latest-preview-queue.mjs) 中使用 `globalThis` 包装计时器，重跑两组测试通过。这是新原型的调度bug，**不是先前图片斑驳的来源**，正式工坊也未使用该原型。

修复后实测：

- 50次连续输入，控件值立即跟随，后台只启动2项计算、最大并发1、只发布最后灯位；最后输入到DOM结果约 **1.58s**，其中每个Worker确实计算≥1000ms。
- 页面 `requestAnimationFrame` 间隔p95约 **17.5ms**，说明该夹具在后台计算期间主线程仍可更新；这不是完整工坊事件到显示延迟。
- 计算中切图只发布新图结果；取消后旧任务可以自然结束，但结果不会发布，不再积压旧参数。

实际报告 `browser-load-report.json`与同强度报告放在同一研究目录。[`check-followup.mjs`](../../../tools/relight/check-followup.mjs)核对32张强度匹配、16张旧光拟合、独立解析与三组真实浏览器负载证据。

**当前选择**：ShadeNet直接换法线继续淘汰；Lotus可作一次性高质量法线参考，旧光拟合/相对照明可作预览候选；强烈重塑仍需可靠本征分解或神经修整。允许较慢更新不等于可以降低画质门槛，也不意味着所有离线重模型适合每次拖灯重新运行。

## 10. 可运行预览核心：高亮保护、边缘与真实队列（2026-11-30）

### 10.1 从Python试验到浏览器CPU Worker

新增 [`source-light-preview.mjs`](../../../tools/relight/source-light-preview.mjs)，实现不依赖DOM的准备/渲染两阶段：

- **准备一次**：复制源RGBA，转换线性RGB；校验并单位化浮点法线；按深度和法线方向保边滤波；估计低可信区域与发光区；鲁棒拟合九系数旧光照并缓存。输入必须与源图尺寸对齐，不隐式接受失配通道。
- **连续改灯**：计算新旧辐照度比值，用`tanh`限制曝光改变量，避免硬限幅的跳变；默认保留源纹理和alpha，不移动、重绘或模糊原图RGB。
- **保护高亮**：亮度增加时用 `gain / (1 + peakRGB × (gain − 1))` 统一缩放线性RGB。该肩部曲线在gain=1处恒等，对亮度与曝光单调，保持通道比例；高亮接近显示上限时变化自然减弱。保护不是恢复已截断高光。
- **边缘增益滤波**：根据深度不连续、法线异常与透明边界构建风险带，在风险带用相近源颜色引导11×11增益滤波。只滤光照场，不滤源图。它增加CPU成本，因此继续用真实Worker而非主线程执行。

[`quality-preview.worker.mjs`](../../../tools/relight/quality-preview.worker.mjs)负责prepare/render/release，typed arrays经transferable回传。未增加依赖、产品模型注册、推理API或正式UI；此模块目前只由研究探针导入。

### 10.2 实际浏览器四图性能

安装的Chrome158，CPU Worker，复用固定Lotus法线、近似albedo与DA3深度。每图25步均匀灯位变化、丢弃前三步暖机，余22次计时，包含线程往返与像素回传、不含PNG编码和首次模型推理。

| 场景 | 缓存准备（含线程往返） | 改灯往返中位 / p95 | rAF间隔p95 |
| --- | ---: | ---: | ---: |
| 人像512² | 412.5ms | 270.4 / 370.7ms | 17.2ms |
| 动漫512² | 482.4ms | 314.3 / 412.2ms | 16.9ms |
| 微缩512² | 621.0ms | 215.7 / 273.5ms | 17.0ms |
| 街景384×512 | 581.1ms | 527.9 / 645.1ms | 16.9ms |

在这四张图上，完整边缘滤波后的每次更新仍在用户允许的约1秒计算预算内。后台计算期间主线程可继续更新；rAF仅为夹具响应指标，不等于完整工坊输入到显示延迟。首次Lotus仍需12–15s CPU预测，未计入本表，不能将缓存准备几百毫秒误写成整个模型首次准备时间。

### 10.3 高亮/边缘消融与连续变化

四图 × 左右灯 × 0/+1EV × 四种方法（无保护、仅高亮、完整保护、不抵消旧光），得到 **64张新图**。完整保护的16组结果中：

- 线性RGB越界计数为0；相对原图非饱和像素，新增255饱和像素计数也为0。
- alpha逐字节保留。无保护的+1EV对照均发生真实截断，证明测试确实包含压力情况，而不是没有亮度变化。
- 完整保护右灯EV0与原图的亮度变化RMS约0.37–0.92 stops，证明输出并非简单返回原图。该数值包含旧光补偿，不是精准目标光比。
- 四图共96个相邻灯位步进，每步红通道平均变化约0.49–1.09 byte，单像素最大约5–11 byte。输入是固定几何和均匀灯位，未见大跳变；不据此推断视频时序稳定。

**失败与取舍**：把轮廓处增益直接压回原图，曾产生更显眼的亮/暗边，该方案已从最终核心移除。改为滤增益后，碗沿、灯笼文字和原始纹理保留较好；但人物发际原有亮发丝在天空被压暗时仍突出。放大查看不能断言已消除发丝光晕，约4图的证据也不足以成为通用边缘质量证明。

发光区保护是启发式，可能把高亮有色衣料误判为自发光；负z/低可信法线区域保留更多原图，限制了大幅重塑。当前不支持彩色局部光、真实投射阴影、镜面重建或源图中消失的暗部细节。

### 10.4 真实渲染与队列联测

这次不再只用忙循环模拟模型，而是将以上实际渲染器接入`createLatestPreviewQueue`：每图连续30次输入，共120次。每图仅启动2项计算、最大并发1、仅显示最后一次参数，完成结果由Canvas实际绘制。最后输入至画布更新分别约 **1.20 / 1.23 / 1.25 / 1.52秒**；1000ms最短启动间隔和在途任务等待计入其中。此项说明节流策略可与真实核心协作，不承诺所有设备都低于这些时间。

核心独立检查覆盖零效果精确还原、软alpha、曝光单调、强光界限、无效法线保原图、同输入确定性、不修改源图与独立方向上的已知光照拟合（held-out MAE约0.00958）。[`check-quality-preview.mjs`](../../../tools/relight/check-quality-preview.mjs)验证输入/代码哈希、64张图、96灯位步进及120次真实调参证据。

成果位于 `.tmp/relight-quality-preview-2026-11-30/`：`quality-summary.png`、完整`quality-preview-sheet.png`、`quality-edge-crops.png`、`report.json`及对齐输入。复现步骤见 [`tools/relight/README.md`](../../../tools/relight/README.md)。

**本轮决定**：已取得可在浏览器真实运行并符合计算预算的研究核心；高亮保护可继续采用，轮廓与旧硬阴影仍有质量缺口。保留作为可比较原型，**暂不替换正式默认打光**。后续若接产品，需要选择可实际准备的几何/本征来源、避免全局illumination fit把材质当光，并以更广样本验收边缘后再接UI。

## 11. 混合边缘和已烘焙旧光必须分别处理

### 11.1 独立解析目标

新增 [`mixed-boundary-relight.mjs`](../../../tools/relight/mixed-boundary-relight.mjs)：从可信纯前景/背景像素读取光照增益，用Pull-Push延拓两层增益，边界处按软alpha分别调整源前景/背景再合成。保留颜色分解残差，单位增益时逐字节还原源图；限制残差系数避免少量通道出现负值，不按通道随意裁剪。纯前景/背景保持原预览结果，输入图alpha保持不变。

六类解析场景的目标由独立 `α × lit(F) + (1−α) × lit(B)` 计算。解析试验提供已知源alpha与源颜色分层，作为表示能力上限；增益延拓不读取目标光照真值。真实图像另用自动估计，不能将解析成绩冒充实际自动分层准确率。

| 场景 | 直接照混合像素的边界线性MAE | 两层分别调光再合成MAE |
| --- | ---: | ---: |
| 软边圆盘 | 0.04998 | 0.00127 |
| 发丝状细线 | 0.04768 | 0.00134 |
| 栅栏 | 0.06284 | 0.00119 |
| 低对比前景 | 0.02039 | 0.00162 |

另外两例刻意让源前景已经含有旧轮廓光或硬阴影。即使赋予真值分层和真值增益，前景内部仍有约 **0.0589 / 0.0311** 线性MAE；分层只处理颜色混合，不能推回真实反照率。该失败被单独保留，不把边界MAE改善描述成旧光照已消除。

### 11.2 实际主体分层准备与调光

[`prepare-boundary-assets.py`](../../../tools/relight/prepare-boundary-assets.py)复用本机现有RMBG-1.4 FP16 ONNX：88,217,533字节，SHA-256 `9fdfdb41866d872e0acf4a010c35c1a8547bf0eebe0d1544406bbf1c824cb59d`。CPU前向约1.05–1.07s；阈值腐蚀自动生成trimap，再用闭式matting和前景/背景颜色恢复。该权重受非商用条款限制，本轮只作隔离研究，没有新增产品默认模型。

| 场景 | 主体预测 | 软alpha | F/B颜色恢复 | 混合区域比例 |
| --- | ---: | ---: | ---: | ---: |
| 人像512² | 1051ms | 150ms | 85ms | 2.23% |
| 微缩512² | 1075ms | 130ms | 44ms | 2.54% |

源图分解后重建的全图线性MAE约0.000186 / 0.000122，混合区域约0.00742 / 0.00384，说明实际F/B不是无误差真值。每张源图准备一次；Node实际增益延拓和边缘合成约34–41ms（四次样本）。4张左右灯结果保留所有纯区域和源alpha，数值检查无负值或越界。

**视觉判断**：主体软边合成逻辑有效，但实际人像发际亮边仍未完全消失；它包含源图旧亮发丝、模型几何/alpha误差，不能靠颜色混合处理全部解决。当前RMBG是主体先验，不代表全场景深度分层；不把该单主体原型推广到多层建筑、透明玻璃等场景。

证据位于 `.tmp/relight-mixed-boundaries-2026-11-30/`：`synthetic-boundary-sheet.png`、`real-boundary-crops.png`、`prepared.json`、`report.json`。[`check-mixed-boundaries.mjs`](../../../tools/relight/check-mixed-boundaries.mjs)核对六解析场景、两张实际分层和四张真实调光、源输入哈希及纯区域/alpha保持。

## 12. Marigold-IID-Lighting实际推理与分辨率纠偏

### 12.1 固定官方模型，正确使用线性输出

为摆脱ShadeNet近似底色的限制，本轮实际运行官方 `prs-eth/marigold-iid-lighting-v1-1`，固定revision `08c3930bb641abf786ba44ce92547507ebefbc16`，**CreativeML Open RAIL++-M**；不同于Marigold V2或Lotus的Apache许可。发布的FP16权重在CPU以FP32执行，保持官方pipeline，输出 `albedo / shading / residual`，对应 `I ≈ A×S+R`，三者均是线性空间。

底色直接用原始float输出；显示用的gamma图和shading按最大值归一的可视化都不用于光照计算。shading/residual存在尺度不确定性，对源图做非负尺度拟合后才重建/比较。模型重建真实源图的线性MAE仍约0.020–0.024，不是假定已得到完整物理分解。

三份权重共 **2,580,175,702字节**，实算SHA-256与该revision的LFS匹配：

| 文件 | SHA-256 |
| --- | --- |
| text_encoder/model.fp16.safetensors | `bc1827c465450322616f06dea41596eac7d493f4e95904dcb51f0fc745c4e13f` |
| unet/diffusion_pytorch_model.fp16.safetensors | `8c2e8da73793181f87c9c7a752a939d6f6834104e9854bf1c53c6b37de3594d9` |
| vae/diffusion_pytorch_model.fp16.safetensors | `3e4c08995484ee61270175e9e7a072b66a6e4eeb5f0c266667fe1f45b90daf9a` |

权重和原始通道只存研究目录，无CUDA调用，无外部API计费，无项目依赖改动。

### 12.2 配置低估导致的失败与复核

一开始真实图用512px、解析样本用256px以控制CPU成本；直接底色替换过度简化皮肤、五官和微缩纹理。不能仅凭这个结果否定模型，因此增加两项消融：同分辨率4→20步；以及按模型推荐的768px处理、4步。结果分别保存，不覆盖早期失败例。

解析场景为有已知材质棋盘格、硬阴影条带和球面几何的同一张256px图。模型在不同尺寸处理，最终均回到原图256px；目标重打光使用真实法线和固定新灯，隔离底色误差。统一底色尺度仅在未阴影区域标定。

| 配置 | CPU推理 | 阴影内底色线性MAE | 目标重打光线性MAE | 预测棋盘明暗差（真值0.0881） |
| --- | ---: | ---: | ---: | ---: |
| 256px / 4步 | 10.08s | 0.0892 | 0.0388 | 0.00225 |
| 256px / 20步 | 22.53s | 0.0882 | 0.0414 | 0.00475 |
| **768px / 4步** | **81.76s** | **0.0301** | **0.0178** | **0.0969** |

推荐分辨率在此场景下明显改善纹理保持和去阴影；增加低分辨率步数没有解决。**修正结论：低分辨率配置是此前失败的重要原因，不能把它直接当作模型能力上限。** 此例也不保证真实图所有阴影都可消除，仍有残余亮度/色彩误差。

补充解析路径：保留源图、仅乘模型shading比值的目标MAE在768px约0.0432；先减预测residual后调光约0.0361，均高于直接底色渲染的0.0178。保留原图细节也可能保留旧阴影，不能只按“更像原图”判赢。

### 12.3 真实人像与道具的推荐分辨率复核

本机CPU、8线程、四步，两图分别在512/768处理，再按源图尺寸对齐：

| 图像 | 512处理 | 768处理 |
| --- | ---: | ---: |
| 人像 | 35.93s | 83.55s |
| 微缩 | 36.29s | 97.52s |

原始float底色/shading/residual各保留两组。完成 **24张模型通道重打光**（两图×两分辨率×左右灯×三种路径）以及 **16张同核心底色来源对照**（只换ShadeNet/Marigold底色参与旧光拟合，源图、Lotus法线和灯光相同）。同核心改灯Node样本约119–144ms，首次模型准备另计，不把83–98秒隐入端侧缓存成本。

视觉观察：768px真实底色依然很平，直接替换成片会明显改写人像五官纹理与微缩细节，不适合默认出片。只让模型底色参与低频旧光拟合可保留源图，但人像发际旧轮廓光仍明显，源图硬阴影也不能保证去净。直接使用预测shading和残差有更强编辑潜力，也可能误减真实发光物、皮肤/道具高光。

**本轮决定**：混合像素分层可保留作边界处理候选；推荐分辨率的本征模型值得继续做离线质量准备，但不能用低分辨率缩成本后沿用同一质量结论。产品分档需把“约1秒调灯更新”与“首次几十秒到分钟级的高质量准备”分开，当前不默认启用Marigold直接底色替换。

证据位于 `.tmp/relight-intrinsic-lighting-2026-11-30/`：`resolution-comparison.png`、`intrinsic-lighting-sheet-res768.png`、`same-kernel-albedo-sheet-res768.png`、原始模型/比较报告与各通道SHA-256。[`check-intrinsic-lighting.mjs`](../../../tools/relight/check-intrinsic-lighting.mjs)核对发布权重、四次真实推理、三项解析配置、24张模型成图与16张同核心成图。复现见研究工具README。

[R1]: https://research.nvidia.com/labs/toronto-ai/DiffusionRenderer/
[R2]: https://github.com/nv-tlabs/cosmos-transfer1-diffusion-renderer
[R3]: https://yaksoy.github.io/PhysicalRelighting/
[R4]: https://openaccess.thecvf.com/content/CVPR2026/html/Chaturvedi_TokenLight_Precise_Lighting_Control_in_Images_using_Attribute_Tokens_CVPR_2026_paper.html
[R5]: https://vrroom.github.io/tokenlight/
[R6]: https://github.com/neu-3dvi/LumiTokens
[R7]: https://vrroom.github.io/synthlight/
[R8]: https://github.com/mayuelala/LiveLight
[R9]: https://github.com/TQTQliu/Light-X
[R10]: https://lightcrafterr.github.io/lightcrafter/
[R11]: https://github.com/charlieguo0610/lightcrafter
[R12]: https://clipdrop.co/relight
[R13]: https://beeble.ai/research/switchlight-3-0-is-here
[R14]: https://github.com/Stable-X/StableNormal
[R15]: https://github.com/baegwangbin/DSINE/blob/main/LICENSE
[R16]: https://github.com/zheng95z/rgbx
[R17]: https://github.com/EnVision-Research/Lotus
[R18]: https://github.com/gojasper/LBM
[R19]: https://huggingface.co/jasperai/LBM_relighting
[R20]: https://github.com/mlfarinha/pixlrelight
[R21]: https://huggingface.co/mlfarinha/pixlrelight
[R22]: https://github.com/nv-tlabs/UniRelight
[R23]: https://github.com/cumulo-autumn/StreamDiffusion
[R24]: https://github.com/lllyasviel/IC-Light
[R25]: https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/
[R26]: https://huggingface.co/lllyasviel/ic-light
[R27]: https://github.com/huawei-bayerlab/marigold-v2
[R28]: https://huggingface.co/nvidia/Diffusion_Renderer_Inverse_Cosmos_7B
[R29]: https://huggingface.co/nvidia/Diffusion_Renderer_Forward_Cosmos_7B
