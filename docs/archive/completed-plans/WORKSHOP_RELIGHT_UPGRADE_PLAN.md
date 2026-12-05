# 工坊实时动态打光（`relight`）升级规划与技术选型方案

> **状态**：甜点 1 / 3 已合入，端侧模型对照结论见 §6（2026-11-27）；2025–2026 新候选核查与 ShadeNet CPU/浏览器实测接续见 [`WORKSHOP_SPATIAL_SOTA_RESEARCH.md`](../research/WORKSHOP_SPATIAL_SOTA_RESEARCH.md)。<br>
> **最新打光专项（2026-11-29）**：[`WORKSHOP_RELIGHT_SOTA_RESEARCH.md`](../research/WORKSHOP_RELIGHT_SOTA_RESEARCH.md)：官方发布/授权纠偏、PIXLRelight 新候选、四图左右灯位56张对照、隔离新版ORT数值复核与极速/材质增强/AI重塑分档提案。<br>
> **预算与诊断修正**：最新专项§8完成“换法线后变脏”的168张对照、Lotus-D CPU实际推理与约1秒任务调度实验；画质优先，不以10–16ms为硬门槛。ShadeNet直接换法线不作为默认升级。<br>
> **2026-11-30 续测**：最新专项§9完成32张同强度方向响应、16张旧光拟合输出和实际浏览器1秒后台负载；Lotus几何收益在同幅度下仍成立，强光截断/旧硬阴影仍待更好本征模型解决。<br>
> **实际预览核心**：专项§10已跑通JavaScript CPU Worker旧光补偿、高亮/边缘保护、64张消融与实际调参队列；改灯p95约274–645ms（缓存几何），首次模型推理另计。发际亮边/旧硬阴影仍是默认接入阻碍。<br>
> **边缘/本征续测**：专项§11–12完成混合像素解析与真实软分层，Marigold-IID-Lighting固定权重真实CPU推理及256/768处理尺寸消融。推荐768明显改善解析纹理和阴影分离，真实直接底色替换仍损失细节；768人像/微缩准备约84–98s，调灯与首次准备分开计。<br>
> **架构重选**：[`WORKSHOP_RELIGHT_ARCHITECTURE_RETHINK.md`](../research/WORKSHOP_RELIGHT_ARCHITECTURE_RETHINK.md)提出源RGB+模型专用光照条件的神经变换主线；现有手工shader保留粗预览/轻端fallback。新增室外Klein4B光球LoRA、室内FreeLit、OLAT/NeAR比较与预览成片同源门槛，均区分已发布与未实跑。<br>
> **本地计算阶段结论（2026-11-30）**：当前端侧物理打光足以作为可用的灯位/方向/氛围预览，用户接受约1秒级更新；已完成的CPU Worker原型在几何缓存后改灯往返p95约274–645ms，连续操作由队列合并为最新结果。它仍不能可靠去除原图硬阴影或修复发丝亮边，原型也尚未替换正式预览链路。近期暂停继续堆本地shader规则，把高质量模型实测排到其他工作之后。<br>
> **上位文档**：[`ROADMAP.md`](../../ROADMAP.md)、[`WORKSHOP_DEPTH_AND_LIGHTING_PLAN.md`](WORKSHOP_DEPTH_AND_LIGHTING_PLAN.md)（M4.2e）、[`WORKSHOP_HYBRID_COMPUTE_PLAN.md`](WORKSHOP_HYBRID_COMPUTE_PLAN.md)（M4.2f）  
> **相关代码**：[`web/logic/relightWebGL.js`](../../../web/logic/relightWebGL.js)、[`web/logic/relight.js`](../../../web/logic/relight.js)、[`web/logic/depthFx.js`](../../../web/logic/depthFx.js)、[`web/logic/localDepth.js`](../../../web/logic/localDepth.js)、[`web/logic/localInference.js`](../../../web/logic/localInference.js)、[`worker/inference/game_ops.py`](../../../worker/inference/game_ops.py)

---

## 0. 本地计算预览的阶段性结论（2026-11-30）

**当前本地方案已达到可用的交互预览定位，可以先收口并转做其他工作。**正式端侧物理渲染支持用户调整灯位和光色，适合快速判断方向与整体氛围；本轮独立CPU Worker实验进一步证明，在几何/本征条件已缓存后，每次改灯可以落在用户接受的约1秒预算内，连续输入也可通过防抖、限频和过期结果丢弃保持最终状态正确。详细实测及复现入口见 [`WORKSHOP_RELIGHT_SOTA_RESEARCH.md`](../research/WORKSHOP_RELIGHT_SOTA_RESEARCH.md) §10 与 [`tools/relight/README.md`](../../../tools/relight/README.md)。

这里的“可用”限定为**本地预览**：研究Worker核心尚未接入正式UI；首次几何/本征模型准备不包含在每次改灯的耗时中，部分CPU准备需要数秒至约百秒，需按设备与模型另行选择或缓存。现行预览保留原图细节，也会保留一部分烘焙在原图里的硬阴影/轮廓亮边；单图几何和材质估计还会产生局部错误。因此它不承诺物理准确，也不作为最终高质量成片验收。

近期先冻结本地打光shader与规则增强，不继续为少数样例叠加补丁。恢复本功能后，按 [`WORKSHOP_RELIGHT_ARCHITECTURE_RETHINK.md`](../research/WORKSHOP_RELIGHT_ARCHITECTURE_RETHINK.md) 做源图条件神经变换的同图实验，优先验证室外 Klein 4B Sun-Direction 与室内 PIXLRelight；候选结果、预览/成片一致性和实际资源均通过评估后，再决定是否接入正式分档。此项列为后续工作，不阻挡当前转做其他路线任务。

---

## 1. 现状诊断：为什么当前 M4.2e-3 的实时打光还不够理想？

> 本节记录升级前的问题。§6 已落地 GGX、阴影/AO、可调光源深度与间接反弹光；Canvas 直绘与最新预览调度已由 `3590b0b` 完成。深度持久化精度及新模型兼容性，以 [`后续调研 §2 / §5`](../research/WORKSHOP_SPATIAL_SOTA_RESEARCH.md) 的源码核对和本机数据为准。当前 GI 是屏幕空间反弹近似，未实现完整 Radiance Cascades。FusionRelight 的毫秒级性能有 NVIDIA 第一方资料支持，但本轮未核实可下载官方权重，不推定其发布授权。

当前工坊「动态打光（`relight`）」虽然已跑通**物理实时光**与 **AI 环境光重绘（`IC-Light`）**双轨闭环，但在实际体验上仍有明显局限。从第一性原理拆解，问题来自**「单图信息上限」**与**「当前实现偏保守/简化」**两个层面：

### 1.1 单图物理信息瓶颈（无额外拆解时很难绕开）
1. **缺少去光底色（Albedo），原图旧光影被“烤死”**：
   - 未预先运行 `PBR` 四通道拆解时，[`Workshop.jsx`](../../../web/studio/workshop/Workshop.jsx) 与 [`relight.js`](../../../web/logic/relight.js) 会退化为「原图 RGB = Albedo、深度梯度 = Normal、粗糙度/金属度取固定常数」。
   - 原图已存在的暗部死阴影无法靠乘法提亮，已存在的高光叠光后易过曝，感官上接近“盖了一层局部亮度滤镜”。
2. **仅有 2.5D 表面，缺少完整 3D 背面几何与环境反射**：
   - 单图无法还原被遮挡区域、环境 HDRI 镜面反射、皮肤次表面散射等全局光效。

### 1.2 当前实时算法与交互约束（工程与图形学可大幅改进）
1. **缺少投射阴影（Cast Shadow）与环境光遮蔽（SSAO）**：
   - 当前 [`relightWebGL.js`](../../../web/logic/relightWebGL.js) 与 [`relight.js`](../../../web/logic/relight.js) 虽已持有完整 `depth` 通道，但仅将其用于距离衰减与悬崖阻尼，**未做屏幕空间深度光线步进（Raymarching）阴影与 SSAO**。画面缺少“物体挡光投下影子”的纵深与空间关系。
2. **边缘防伪影策略压低了立体感与高光冲击力**：
   - [`depthFx.js`](../../../web/logic/depthFx.js) 的 `normalPixelsFromDepth()` 对梯度做了 `maxSlope = 0.65` 软钳位与悬崖阻尼（`cliffDamp`）；
   - 无 PBR 法线时，着色器又将高光增益 `specGain` 与轮廓光 `rimScale` 压至 **35%**（`0.35`）。叠加上端侧 `DA3-Small`（固定 `504×378` WASM 推理）本身较平滑的深度场，成片质感容易偏“肉”。
3. **关键控光自由度被写死**：
   - 光源深度 `lightZ` 硬编码为 `0.72`（UI 未暴露），无法将光源拉至正侧面或背光侧做戏剧性逆光；
   - `pointFalloff` 衰减曲线与张角固定，不支持窄束聚光灯（Spot）或平行太阳光（Directional）；
   - 仅支持单盏主光，缺少冷暖双色补光/轮廓光组合。
4. **着色模型简陋且停留在 WebGL 1 + sRGB 直算**：
   - 光照方程为简化的 Wrap Diffuse + Blinn-Phong，且直接在 sRGB 编码值上做乘加（未做 `sRGB -> Linear` 解码与 ACES/Filmic 色调映射），暗部容易发灰、高光色彩偏闷；
   - 预览链路通过 `webglCanvas.toDataURL('image/png')` 回传，拖动时存在额外 PNG 编码开销；项目 [`localInference.js`](../../../web/logic/localInference.js) 已具备 WebGPU 探测与 `ort.webgpu.bundle.min.mjs`，但打光渲染尚未用上 WebGPU Compute Shader 等现代能力。

### 1.3 AI 重打光轨道（`IC-Light`）的现状局限
- [`worker/inference/game_ops.py`](../../../worker/inference/game_ops.py) 目前接入的是 SD1.5 前景条件版 `iclight_sd15_fc`（`output_edge = 768`），仅接收文字 `prompt`，**尚未将画布上拖拽的光球坐标 `(lightX, lightY)` / 色温转为光照引导图传入模型**，导致画布拖灯体验与 AI 轨割裂，且 SD1.5 重绘会轻微改写原图高频细节。

> 上述为初版诊断。2026-11-29 已接入 X/Y/Z/颜色渐变条件；新的方向一致性尚待CUDA视觉验收，intensity/ambient/rim/shadow/spot/GI尚未承接，不能把接线完成视为完整物理控光。详见最新专项 §3。

---

## 2. 核心设计原则：PBR 拆解与端侧快捷打光如何解耦与协同

**结论：复用 PBR 材质拆解并不会破坏「端侧快捷打光」，两者在运行时完全解耦。**

1. **「材质预处理（低频一次）」与「实时着色渲染（高频 60fps）」分离**：
   - PBR 拆解（`Marigold` ~5.2 GB / `Ubisoft CHORD`）仅在用户主动需要去光底色时按需跑一次，结果作为 `albedo / normal / roughness / metallic` 写入作品 `channels[]`；
   - 只要通道在版本树里就绪，后续所有调灯、改色温、加阴影、移动光球都在浏览器端 GPU（WebGPU / WebGL）内 **16ms 以内完成**，零模型等待。
2. **分级渐进增强（Progressive Enhancement）**：
   - **L0（端侧零下载 / 零重模型）**：WebGPU 深度投影 + 高频微法线 + 线性空间 PBR 着色，保证任何设备打开即拖即用；
   - **L1（端侧轻量几何 ONNX）**：用 WebGPU ONNX 跑支持原生法线的轻量几何模型（如 `MoGe-2 ViT-S`），端侧直接获得真表面法线；
   - **L2（云端 / 独显高精材质）**：当作品带有 `PBR` 四通道时自动无缝升级为「去光 Albedo + 微表面材质」；
   - **L3（生成式全局重绘）**：彻底改写白天/黑夜/环境反射时走 `IC-Light` 或新一代重打光模型。

---

## 3. 升级候选方案全景矩阵（2025–2026 技术路线）

### 3.1 轨道 A：端侧 WebGPU 实时渲染管线升级（纯图形学，零模型下载）

| 编号 | 候选技术 | 核心作用 | 工程复杂度 | 预期效果提升 | 兼容与回退 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A1** | **线性空间 GGX PBR + ACES 色调映射 + Detail Bump** | `sRGB -> Linear` 光照计算；结合原图亮度高频梯度合成微观凹凸法线（Detail Normal），挽回脸部/布料/砖石细节 | 低 | ⭐⭐⭐ 显著消除发灰感与“橡皮泥”平滑感 | WebGL1 / CPU 均可同步支持 |
| **A2** | **Screen-Space Shadows（深度光线步进阴影）+ SSAO** | 用 `depth` 沿光线方向步进（可配 Hi-Z 加速）生成**物体投射阴影**与**接触阴影**，叠加深度凹槽遮蔽 | 中 | ⭐⭐⭐⭐⭐ 解决“缺影子、像手电筒贴片”的最大痛点 | WebGPU Compute / 片段均可，无 WebGPU 时可降采样 |
| **A3** | **2.5D Radiance Cascades（辐射级联）与 SSGI** | 2024–2026 成熟的 2.5D 实时全局光照方案；用 WebGPU Compute Shader + Storage Texture 计算多反弹间接光与色溢（Color Bleeding） | 中高 | ⭐⭐⭐⭐⭐ 接近 3D 渲染器的空间光影融合感，且耗时恒定 | 强依赖 **WebGPU**，不支持时回退 A1+A2 |
| **A4** | **光源系统扩展 + 显存直出预览** | 暴露 `lightZ`（支持侧逆光/背光）、光源类型（点光 / 聚光灯张角 / 平行光）、双色灯（主光+冷暖补光）；WebGPU/WebGL Canvas 直绘阶段舞台，跳过拖动中每帧 `toDataURL` | 低~中 | ⭐⭐⭐⭐ 创作自由度与跟手性大幅提升 | 全端可用 |

### 3.2 轨道 B：端侧轻量 AI 几何 / 本征模型升级（WebGPU ONNX）

| 编号 | 模型 / 方案 | 能力与体量 | 协议 | 运行位置 | 定位与边界 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **B1** | **`MoGe-2 ViT-S / ViT-B`（ONNX）** | 微软开源单目几何，输出真实尺度深度 + 原生表面法线 | **MIT** · `open` | 浏览器 **WebGPU** | **❌ 实测不作默认**：WebGPU 耗时 `0.68–1.53s`，但单图重打光易在发丝/虚化边缘出“剪纸光晕”，综合观感不如 `DA3-Small` |
| **B2** | **DA3 端侧模型 Scaling 评估** | `DA3-Base`（376 MB, FP32, 518²）与 `DA3Mono-Large Q4F16`（336 MB） | **Apache-2.0** · `open` | 浏览器 **WebGPU / WASM** | **❌ 实测不替换 `DA3-Small`**：`DA3-Base` 虽跑出 `1.35–1.72s` 但打光画质几乎持平且缺天空头；`Q4F16` 在 `ORT 1.22` WebGPU 存在 `MatMulNBits` 静默饱和缺陷 |
| **B3** | **轻量端侧去阴影 / Albedo CNN（ONNX FP16）** | 小型 U-Net / MobileNet 编码器估算近似去光底色 | 视具体权重而定 | 浏览器 **WebGPU** | **谨慎评估**：通用插画/二次元泛化明显弱于云端扩散模型，仅作可选辅助实验 |

### 3.3 轨道 C：本地独显 / 云端 AI 模型升级（高质量几何与生成式重打光）

| 编号 | 模型 / 方案 | 能力特点 | 显存 / 运行环境 | 协议 | 适用定位 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **C1** | **现有 `IC-Light` 方向图桥接** | 画布光球 `(lightX, lightY, lightZ, color)` 的渐变条件已接线，方向一致性待真机验收 | 现有 T4 / ≥8 GB CUDA | 代码 Apache-2.0；SD1.5官方模型卡声明OpenRAIL，产品标签待实际底模/权重逐项核查，见最新专项 §2 | 优先验证当前桥接，不把其他物理控件视为已承接 |
| **C2** | **`Lotus`（ICLR 2025）** | **单步（1-step）扩散**深度/法线预测，不预测albedo/roughness | 本地 CUDA / 云端 GPU | 代码及官方 `lotus-normal-d-v1-1` 卡为Apache-2.0，其他具体产物分别核对 | 高质量法线对照；不能把单步约4.32GB权重理解为轻量端侧模型 |
| **C3** | **`LightLab`（SIGGRAPH 2025）** | 参数化光源强度/颜色、环境光和虚拟光源控制 | 论文/项目公开 | 本轮未核实完整可下载官方推理权重，不推定部署授权 | 控光语义参考，暂不列可运行模型 |
| **C4** | **`IC-Light-v2`（FLUX 版）** | 基于 FLUX 的前景/背景一致重打光，结构保持显著优于 SD1.5 版 | 16–24 GB+ GPU | 权重 **仅非商用** | 高画质云端重打光备选 |
| **C5** | **`FusionRelight`（NVIDIA，2026）** | 作者报告人像RTX 4090 `512×512` 约 `1.82 ms` / RTX 2060 约 `11.89 ms` | NVIDIA GPU；未做本项目部署 | 本轮未核实官方可下载权重，不推定其授权 | 人像科研观察项 |
| **C6** | **`Cosmos-Transfer1-DiffusionRenderer`（NVIDIA，2025）** | 五类G-buffers逆渲染 + HDRI正向扩散重打光 | 图像约16GB，推荐48GB+；示例视频峰值约27GB；权重约56GB、磁盘≥70GB | 代码Apache-2.0，模型NVIDIA Open Model License（商用许可附带条款） | 高质量云端单图首测候选，不等同实时预览 |
| **C6b** | **`UniRelight`（NVIDIA，NeurIPS 2025）** | 联合视频分解与合成 | CUDA；完整本项目性能待测 | NVIDIA OneWay Noncommercial | 与Cosmos分别授权、分别评测的科研视频候选 |
| **C7** | **`LumiNet`（CVPR 2025）** | 潜空间本征特征驱动的室内场景重打光 | 云端 GPU | **CC BY-NC-SA 4.0** · `non-commercial` | 室内建筑/空间重打光专项储备 |
| **C8** | **`PIXLRelight`（Oxford，2026）** | PBR本征条件 + transformer前馈修整，逐像素仿射调制保留源细节 | 作者RTX A6000前向0.09s，不含几何/PBR/分解前处理；权重约2.56GB | 代码MIT，模型CC-BY-NC-4.0 | 室内“物理代理 + 快速修整”科研首测候选 |

---

## 4. 推荐的「甜点方案」实验路线（按性价比排序）

为了避免一上来引入过重模型或大改工程，建议按以下 **4 个甜点组合** 依次做小步对比实验（A/B 实测后再决定正式合入哪些组合）：

### 甜点 1：纯端侧「零模型」画质跃迁（**最高性价比 · 优先试验**）
- **组合**：`A1`（线性空间 PBR + ACES + 高频微法线）+ `A2`（深度 Raymarching 投射阴影 + SSAO）+ `A4`（开放 `lightZ`、聚光张角、双色补光）。
- **为什么是甜点**：不增加任何下载体积（0 MB）、100% 商用安全、WebGPU / WebGL 均可本地 60fps 运行，直击当前最明显的“缺影子、缺逆光、立体感发肉”三大问题。

### 甜点 2：端侧深度模型 Scaling / 换型对照（**❌ 实测淘汰，保留 `DA3-Small`**）
- **实测组合**：`MoGe-2 ViT-S` WebGPU ONNX、`DA3-Base`（376 MB FP32 WebGPU）、`DA3Mono-Large Q4F16`（336 MB）。
- **结论**：经人像 / 二次元 / 微缩场景同图直比，`MoGe-2` 边缘易出现剪纸光晕，而 `DA3-Base` 相比 37 MB `DA3-Small` 对单图打光画质提升微弱；端侧默认继续保留 `DA3-Small`（37 MB），把渲染质量跃迁交给甜点 1 与甜点 3。

### 甜点 3：WebGPU 2.5D 全局光影实验（**✅ 已合入为高画质 GI 开关**）
- **组合**：`A3`（WebGPU Compute Shader 2.5D 间接漫反射反弹）+ 甜点 1。
- **结论**：在 AMD RDNA 3 WebGPU 上单帧 `8.2–10.8 ms`（90+ FPS），夜景与高饱和插画暗部层次提升显著，已作为可开关的「2.5D 环境反弹光 (GI)」合入正式工坊。

### 甜点 4：AI 轨「指哪打哪」低成本闭环
- **组合**：`C1`（现有 `IC-Light` 接入光球坐标/颜色生成的引导条件图，并在已存在 PBR 通道时提示复用）。
- **为什么是甜点**：无需更换 16–48 GB 重型模型，把物理轨的交互直觉延续到 AI 环境重绘轨上；后续如云端显存与授权条件匹配，再按需实验 `LightLab`（C3）或 `IC-Light-v2`（C4）。

---

## 5. 实验验证标准（如何挑选最终保留的甜点）

每次试验新方案时，建议用固定 **4 类典型样张** 做同图对照验收：
1. **强原图阴影人像**（检验背光提亮能力、面部法线连续性、皮肤不发灰）；
2. **二次元 / 扁平插画**（检验无黑边伪影、轮廓光自然度、高频微法线是否产生脏点）；
3. **纵深室内 / 建筑街景**（检验深度 Raymarching 投射阴影准确性、空间透视感）；
4. **游戏道具 / 金属材质资产**（检验有/无 PBR 四通道接入时的高光质感与金属度表现）。

量化与门禁参考指标：
- **端侧预处理耗时**：WebGPU ONNX 单图几何推理目标 `≤ 1.5s`（CPU 兜底需明确标注并可取消）；
- **拖动交互帧率**：`640px` 以上预览画布拖动光球保持流畅（目标 `≥ 30~60 fps`）；
- **向下兼容**：无 WebGPU 环境（旧浏览器 / 禁用 GPU）必须无报错平滑回退到现有 WebGL 1 / CPU 路径；
- **协议透明**：任何新增非商用/研究模型继续沿用 `shared/contract.js` / `shared/local-models.js` 的静默协议标签机制。

---

## 6. 隔离沙盒实测记录（2026-11-27 · AMD RDNA 3 WebGPU）

在不动主工作区任何业务源码的前提下，于独立沙盒对工作区 7 组真实样本（人像、CHORD PBR 盾牌、渔夫肖像、二次元霓虹夜景、微缩拉面摊）执行了 `640×640` 同图 A/B 实测：

1. **性能与高光过曝改善**：
   - **Baseline（现行 `relightWebGL.js`）**：单帧 `4.93–62.36 ms`，普遍出现高光过曝（`8.74%–27.07%` 像素截断）、无投影、暗部发灰或二次元色调偏移；
   - **甜点 1（WebGPU 线性 GGX PBR + 深度 Raymarching 阴影 + 7×7 双边去噪 + SSAO + Detail Bump + 双色光 + 自发光保护）**：单帧 **`2.53–3.44 ms`**（稳定 290+ FPS），高光过曝率降至 **`0.01%–3.02%`**；
   - **甜点 3（甜点 1 + WebGPU Compute 2.5D 间接反弹光 GI）**：单帧 **`8.18–10.78 ms`**（稳定 90+ FPS），在二次元霓虹夜景（`04-anime`）与暗部场景上明显增强色溢氛围与暗部层次。
2. **关键反直觉发现（决定选型）**：
   - **端侧 `MoGe-2 ViT-S` WebGPU ONNX 已实测跑通**（需传入 `0-D` 标量 `int64` `num_tokens`，实测耗时 **`675.9–1533.3 ms`**，快于 WASM 版 `DA3-Small` 的 `2192–3257 ms`）；
   - 端侧默认继续保留 `DA3-Small`（37 MB，边缘最干净），不引入 `MoGe-2 ViT-S` 或大体积 `DA3-Base` 作为默认端侧底座。
3. **本机 DA3 Scaling 实测补充（`DA3-Base` & `DA3Mono-Large Q4F16`）**：
   - **`DA3Mono-Large Q4F16`（336 MB）**：在 `onnxruntime-web@1.22.0` WebGPU 后端跑 `MatMulNBits` 会静默饱和在 `[0.98, 1.07]`；切回 WASM 才输出正常视差 `[0.00008, 2.71]`，但 `252×252` 耗时已达 `10.6s`，不适合端侧交互；
   - **`DA3-Base`（376 MB FP32, `518×518`）**：在 WebGPU 上以 `uint8` 原始像素输入顺利跑通，推理 **`1.35–1.72s`**（快于 WASM 版 `DA3-Small`）；但同图直比下，动漫与微缩模型打光效果几乎与 `DA3-Small` 持平，人像雾天天空还因裁剪了天空分支而出现轻微斑驳云块，投入产出比偏低。
4. **三条已验证的着色器避坑要点与正式合入（`324fec1`）**：
   - 深度纹理必须用 **`r32float` 浮点直传**，避免 8-bit 深度量化在 2.5D GI 中产生天空等高线波纹；
   - 阴影需配 **7×7 深度双边去噪（`stride ~ 2.2`）+ 远景天空衰减（`skyFade`）**，防止平滑墙面步进条纹与人物对天空投出幽灵阴影；
   - 对原图高亮度高饱和区域保留**自发光底座（Emissive Preservation）**，防止灯笼、霓虹灯牌等光源在重打光后“熄灭”；
   - 以上甜点 1（默认）+ 甜点 3（`2.5D 环境反弹光 GI` 开关）+ `lightZ` / 投射阴影 / 聚光收束控件已于 `324fec1` 正式合入 [`relightWebGPU.js`](../../../web/logic/relightWebGPU.js)、[`relightWebGL.js`](../../../web/logic/relightWebGL.js)、[`relight.js`](../../../web/logic/relight.js) 与工坊界面，并经 `test/check-client-depth-fx.mjs`（12/12）、`test/check-client-workshop.mjs`（48/48）、`test:client`（30/30）及真机 Chrome WebGPU 冒烟验证。
