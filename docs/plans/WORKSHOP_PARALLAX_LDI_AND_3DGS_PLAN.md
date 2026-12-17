# 工坊空间视差架构渐进升级（LDI）与实验性 3DGS 规划

> **状态**：Milestone 1–4 已完成本地实现与离线门禁校验（2026-12-17）· 待 Milestone 5 真机 GPU 实测验收  
> **关联规划**：[`M4_4_CLOUD_3D_PLAN.md`](M4_4_CLOUD_3D_PLAN.md)、[`WORKSHOP_GUIDED_UX_AND_PERCEPTION_PLAN.md`](../archive/completed-plans/WORKSHOP_GUIDED_UX_AND_PERCEPTION_PLAN.md)  
> **目标**：在不破坏现有 `depth-fx` 轻量实时体验与老作品兼容性的前提下，分两条轨道同时交付高质量空间视差升级：  
> 1. **主线渐进升级（Track 1）**：将 `depth-fx` 视差从“单层高度场 + Jump Flooding 几何涂抹”升级为 **AI 遮挡背景补全 + 软 Alpha 前景分层（LDI，Layered Depth Image）**；  
> 2. **实验性新特性（Track 2）**：接入 **单图前馈 3D 高斯泼溅（Feed-forward 3DGS）**，通过「设置 → 实验特性」开关隔离发布，提供面向“发丝/半透明/真立体层次”的新一代 2.5D/3D 空间浏览能力。

---

## 0. 问题起点与设计总原则

### 0.1 为什么不采用经典 NeRF？
经典 NeRF 依赖**多视角带位姿照片**并逐场景优化隐式神经网络（MLP），每帧渲染需沿光线执行大量神经网络前向推理：
- **输入不匹配**：工坊只有单张输入图，强套优化型 NeRF 会严重过拟合；
- **交互不匹配**：无法做到即传即看，也无法在浏览器前端做到 24–60 fps 实时拖动预览。

### 0.2 现有 `depth-fx` 视差的真实瓶颈
目前前端 [depthFxWebGPU.js](../../web/logic/depthFxWebGPU.js)、[depthFxWebGL.js](../../web/logic/depthFxWebGL.js) 与 [depthFx.js](../../web/logic/depthFx.js) 已经把纯前端规则式 2.5D 视差推进到接近算法上限（联合双边深度上采样 `refineDepth`、色彩引导去糊 `crispDepth`、1D Jump Flooding 背景扩散 `bgMask`/`bgFlood`/`bgFallback`、亚像素光线步进与 4× RGSS 抗锯齿）。剩余的两个物理瓶颈无法通过继续调前端着色器阈值根治：
1. **被遮挡区域没有真实纹理**：Jump Flooding 本质上是把邻近像素颜色往洞里涂抹；当背景有斜向结构、砖墙、树叶或室内家具，且视差幅度（`amplitude`）拉大时，一定会出现条纹、拉伸或糊团。
2. **单值深度图被迫二值硬切**：前景与背景交界处（发丝、绒毛、枝叶、半透明玻璃），每个像素只能归入前景或背景其中之一，无法表达半透明覆盖率。

### 0.3 双轨演进总览

| 轨道 | 技术路线 | 核心解决的问题 | 产品形态与入口 | 算力要求 |
| :--- | :--- | :--- | :--- | :--- |
| **Track 1（全量渐进升级）** | **AI 背景补全 + 背景独立深度 + 软 Alpha 前景（LDI）** | 消除视差幅度拉大时的边缘涂抹/拉丝，并消除发丝/镂空锯齿；100% 保留原有 WebGPU/WebGL/CPU 渲染体系与 `depthfx.png` 导出 | 复用工坊 `depth-fx` 工具面板；老作品自动走既有 JFA 兜底，有 LDI 通道的作品自动激活双层渲染 | 端侧 ONNX（无独显可用）/ 本机 CUDA / 云端 GPU |
| **Track 2（实验性新特性）** | **单图前馈 3DGS（`apple/Sharp` → `.spz` + 原生 WebGPU 计算管线为主、WebGL2 降级）** | 原生 3D 高斯椭球半透明混合与多层空间纵深感；默认优先本机 GPU（BF16/FP16 低显存量化 >= 6 GB），浏览器主推零 CPU 排序的原生 WebGPU Compute + GPU 基数排序 | 受「设置 → 实验特性」`experimental.spatial3dgs` 门控；独立工具/媒体类型 `spatial3dgs`，产物落盘为 `01.spz` + `preview.png` | 本机 CUDA（>= 6 GB VRAM，BF16/FP16 半精度）优先 + 云端 GPU 兜底 |

---

## 1. Track 1：`depth-fx` 架构渐进升级（LDI 双层 / 软 Alpha 视差）

### 1.1 通道契约扩展（100% 向后兼容）

在 [`shared/contract.js`](../../shared/contract.js) 的 `WORKSHOP.channels.roles`（当前上限 `maxCount: 8`、单通道上限 `8 MiB`，支持 `png / svg / json`）新增三个可选通道角色（与现有 `depth`、`normal`、`depthfx` 同目录落盘、同随 ZIP 导出）：

| 通道角色 | 文件名 | 格式 | 含义与编码约定 |
| :--- | :--- | :--- | :--- |
| `bg_inpaint` | `bg_inpaint.png` | PNG (RGB) | 擦除前景主体并用 AI 真实纹理填补遮挡区域后的完整背景图 |
| `bg_depth` | `bg_depth.png` | PNG (L / RGB) | 基于 `bg_inpaint` 重新估深后得到的背景连续深度图（遵循工坊统一约定：**近白远黑，归一后 `0 = 近, 1 = 远`**），保证被遮挡背景在斜坡/墙面/地面处深度连续 |
| `fg_alpha` | `fg_alpha.png` | PNG (L) | 前景软透明覆盖率（0–255 连续灰度，保留发丝/树叶/半透明过渡），用于双层光线步进后的柔边合成 |

**兼容性保证**：
- 现有仅含 `depth`（和 `normal`）的历史作品及新作品完全不受影响，继续走原有单层光线步进 + JFA 补洞路径；
- 只有当作品通道中包含 `bg_inpaint` 时，前端自动跳过 `bgMask / bgFlood / bgFallback`（省去 10 次 Compute Pass），直接采样真实补全背景层；
- 当同时存在 `fg_alpha` 时，启用双层软边缘合成。

### 1.2 算子与流水线设计（后端 / 端侧三档对齐）

遵循 [`shared/workshop-compute.js`](../../shared/workshop-compute.js) 的三层算力分级（`edge-onnx` / `hybrid-cuda`），为工坊提供增量式 LDI 生成能力：

#### 1.2.1 算子调用入口
- **方式一（组合进 `depth` 算子可选参数）**：`POST /api/workshop/op` (`op: 'depth'`) 支持 `options: { ldi?: boolean }`。`ldi !== true` 时保持只出 `depth + normal`（极速基础档）；`ldi === true` 时顺次产出 `depth, normal, bg_inpaint, bg_depth, fg_alpha`（5 通道 + 最终保存的 `depthfx` 共 6 通道，仍低于 `maxCount: 8`）。
- **方式二（前端按需增量补全）**：用户在 `depth-fx → parallax` 调参数时，如果当前只有普通 `depth` 而想消除边缘拉丝，可点击面板内「AI 补全遮挡背景」按钮，直接对当前作品发起 `op: 'depth'`（`options.ldi = true`，复用或更新已有 `depth`）并自动将回来的 `bg_inpaint` / `bg_depth` / `fg_alpha` 注入当前视差会话状态，无需重新导入图片。

#### 1.2.2 遮罩构造与背景补全算法（零魔改、确定性可控）
单靠深度断崖容易漏掉与背景深度相近的前景细节，单靠抠图又可能漏掉中景之间的深度台阶。因此采用**“语义前景软遮罩 + 深度断崖边界联合扩边”**：
1. **软前景识别**：复用仓库已有的 **`ZhengPeng7/BiRefNet`（MIT）** 输出连续概率图 `fg_alpha`（端侧无 CUDA 时复用 `rmbg-1.4` 概率图）；
2. **补洞 Mask 生成**：
   - 仅保留前景主体核心区域与深度梯度突变带（`grad(depth) > 阈值` 且位于前景侧）的并集；
   - 对 Mask 执行 8–16 px 形态学膨胀（按长边分辨率等比缩放），确保前景边缘抗锯齿混色带不被残留在背景层里（避免“黑边/光晕圈”）。
3. **AI 纹理补全（Inpainting）**：
   - **GPU 端（`worker/inference/game_ops.py` & `worker/local_workshop.py`）**：接入 **LaMa（`Apache-2.0`，`big-lama` PyTorch JIT/权重，约 200 MB）**。理由：商用完全许可、无需 `nvcc` 编译、单次推理 <0.5 秒、傅里叶卷积对周期纹理（墙面、地板、栅栏、自然风光）补全极稳且无扩散幻觉。
   - **端侧无 CUDA 兜底（[`shared/local-models.js`](../../shared/local-models.js)）**：登记 **`Carve/LaMa-ONNX`（`lama_fp32.onnx`，Opset 17，Apache-2.0，约 208 MB，SHA-256 `1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6`）**；鉴于其含 FFT/RFFT 算子，端侧推理优先使用 `wasm` EP（固定 `512×512` 输入并在补洞局部外接框裁剪融合，以保持原图高分辨率背景区域像素无损）。
4. **背景深度估深与尺度对齐**：
   - 将 `bg_inpaint` 送入当前选定的深度模型重新推理得到原始背景深度 `raw_bg_depth`；
   - 取 **Mask 外部的已知安全背景像素集合**，用稳健线性回归（或中位数/分位数仿射对齐 `a * raw_bg_depth + b`）将 `bg_depth` 对齐到原图 `depth` 的同一深度坐标系；
   - 非 Mask 区域的 `bg_depth` 直接保留原图 `depth`（或平滑过渡），确保未遮挡区域的视差偏移与原先完全一致、零抖动。

### 1.3 前端渲染管线渐进改造（WebGPU / WebGL / CPU 同源）

1. **输入状态扩展（[`web/studio/workshop/useWorkshopDepthFx.js`](../../web/studio/workshop/useWorkshopDepthFx.js)）**：
   - `depthState` 增加可选字段：`bgInpaint`（RGBA 像素）、`bgDepth`（`Float32Array` 深度场）、`fgAlpha`（`Float32Array` / 灰度像素）；
   - 自动从 `channelList` 读取 `bg_inpaint`、`bg_depth`、`fg_alpha` 通道，在 `spatialPreviewInputs` 中透传给渲染后端。
2. **渲染分级分支**：
   - **WebGPU（[`web/logic/depthFxWebGPU.js`](../../web/logic/depthFxWebGPU.js)）**：
     - 检测到有效 `bgInpaint` + `bgDepth` 时：直接上传到 `uBgInpaint`（RGB = `bgInpaint`，A = `bgDepth`），**完全跳过 `crisp` 激进吞并及 `bgMask → bgFlood → bgFallback` 10 轮 Compute Pass**；
     - 在 `COMPUTE_PARALLAX_RAY_WGSL` 中新增 `uFgAlpha` 绑定与模式位 `hasLdi`：
       - **无 `fgAlpha`（仅背景补全）**：保留前景高精 Raymarch，穿透断崖后直接精确追踪 `uBgInpaint` 里的真实 `bg_depth` 与真实纹理；
       - **有 `fgAlpha`（完整双层 LDI）**：
         1. 对背景层 `(uBgInpaint.rgb, uBgInpaint.a)` 执行亚像素光线步进，得到真实背景色 `bgCol`；
         2. 对前景层 `(uSource, uRefinedDepth)` 在前景有效区内执行光线步进，采样前景色 `fgCol` 与追踪命中的前景软遮罩覆盖率 `alpha`；
         3. 按前置颜色反溢色（Color Decontamination，防止发丝边渗入旧背景底色）执行 `mix(bgCol, fgCol, alpha)` 输出。
   - **WebGL（[`web/logic/depthFxWebGL.js`](../../web/logic/depthFxWebGL.js)）**：对齐 WebGPU 分支，存在 `bgInpaint` 时跳过 `bgInit / bgFlood / bgResolve`，直接绑定外部补全纹理并在 `ray` Fragment Shader 中执行同源双层合成。
   - **CPU 兜底（[`web/logic/depthFx.js`](../../web/logic/depthFx.js)）**：`applyParallax` 检测到 `options.bgInpaint` 时跳过 `buildDisoccludedBackground`，直接用补全背景层 + 可选 `fgAlpha` 进行前景/背景双层采样与导出，确保浏览器无 WebGPU/WebGL 时全分辨率导出依然一致。
3. **UI 提示与参数复位（[`WorkshopParams.jsx`](../../web/studio/workshop/WorkshopParams.jsx)）**：
   - 在 `parallax` 模式下展示当前渲染管线徽标：`基础深度（JFA 几何补洞）` vs `LDI 增强（AI 背景 + 软边缘）`；
   - 提供一键触发「补全遮挡背景」按钮，并展示本机/云端算力说明。

---

## 2. Track 2：实验性新特性 —— 单图前馈 3DGS（`experimental.spatial3dgs`）

### 2.1 产品边界与实验隔离

1. **实验开关门禁**：
   - 在 `server/app-config/state.js`、`server/app-config/preferences.js`、`web/studio/settings/SettingsExperimentalSection.tsx` 及 `web/dict/{zh,en}.js` 新增 `experimental.spatial3dgs`（默认 `false`）。
   - 关闭时，工坊工具条、动作坞与文档模型选择器完全不露出任何 3DGS 入口（已生成的 `.spz` 历史作品在作品库中仍可正常点击预览，防止用户关闭开关后丢失历史资产访问）。
2. **为什么独立成 `spatial3dgs` 媒体/工具，而不塞进 `depth-fx`？**
   - `depth-fx` 的契约核心是“基于深度 PNG 的实时像素滤镜，最终保存为 `depthfx.png`”；
   - 单图 3DGS 的核心产物是**三维高斯资产文件（`.spz` / `.ply`）**，体量在数 MB 级别，渲染器是 Three.js + 3DGS 排序光栅化，交互上是**真 3D 相机视角（含 2.5D 呼吸视差模式与 6DoF 检视模式）**。
   - 因此，将其抽象为与 `mesh3d` 同构的二进制媒体类型 `mediaType: 'spatial3dgs'`（工具 ID：`spatial3dgs`），可以最大化复用已通过多端实机验收的 `/artifact` 二进制流传输、`GET /api/file` Range 响应、首次打开写回 `preview.png` 缩略图与版本树继承基础设施。

### 2.2 模型选型与零编译依赖工程化

#### 2.2.1 模型确定：`apple/Sharp`（`ml-sharp`）
- **仓库与权重**：`apple/Sharp`（`sharp_2572gikvuh.pt`，约 `2.81 GB`，SHA-256 `94211a75198c47f61fca7d739ba08a215418d8d398d48fddf023baccc24f073d`，支持 Hugging Face 与 Apple CDN 双源按固定哈希校验下载并纳入 Worker LRU 缓存目录）。
- **许可属性**：**Apple Machine Learning Research Model License（仅非商用研究）**。在界面模型卡与任务确认处诚实标注 `licenseKind: 'non-commercial'`（与工坊现有 `IC-Light`、`DA3-LARGE`、`RMBG-2.0` 一致）。
- **为什么不需要 `nvcc` / `gsplat` 编译（关键工程优势）？**
  - `ml-sharp` 只有可选的 `--render` MP4 视频渲染路径依赖 `gsplat`；其核心前向推理与高斯基元预测（`means, scales, rotations, opacities, colors`）完全基于**纯 PyTorch + NumPy**！
  - 这意味着我们无需修改重型的 `Dockerfile.3d` / `Dockerfile.trellis2`，它可以**直接运行在现有的轻量 `aigc-worker` runtime 镜像与本机 CUDA Python 环境**中！

#### 2.2.2 资产瘦身与 `.spz` 压缩序列化（从 75 MB 压到 4–10 MB）
`ml-sharp` 默认预测 `2 × 768 × 768`（约 118 万个高斯球），未经处理的 float32 `.ply` 体积可达 **66–80 MB**，对本地存储与前端首帧加载过重。Worker 导出管线（`worker/inference/spatial3dgs.py`）执行确定性后处理瘦身：
1. **无效基元裁剪**：过滤激活后不透明度极低（例如 `alpha < 1/255`）及尺度异常退化的幽灵高斯球；
2. **标准 `.spz` 编码输出**：按开放的 Niantic SPZ 二进制规范（`NGSP` 魔数头部 + 量化位置/尺度/四元数旋转/SH0 DC 颜色/Alpha + Gzip 压缩）在纯 Python（`numpy + gzip + struct`，零 C++ 编译依赖）下直接打包输出 **`01.spz`**（典型体积 **4–10 MB**，压缩率 ~85–90%，画质几乎无损），并同时支持按需导出标准 `.ply`。

### 2.3 协议、安全校验与 Host/Worker 闭环

1. **协议单源更新**：
   - [`protocol/schema.json`](../../protocol/schema.json) `requestTools` 新增 `"spatial3dgs"`；
   - 运行 `npm run contract:gen` 同步生成 `shared/protocol.generated.ts` 与 `worker/protocol_models.py`；
   - [`shared/contract.js`](../../shared/contract.js) 新增 `MEDIA_TYPES` 成员 `'spatial3dgs'` 与 `SPATIAL3DGS` 边界常量（输入最大边长 `1536`、最小 `256`、输出 `.spz` 上限 `32 MiB`、最低建议显存 `10 GiB` / 空闲 `8 GiB`）。
2. **Worker 能力探测（fail-closed）**：
   - [`worker/observability/capabilities.py`](../../worker/observability/capabilities.py) 在 `/health.capabilities` 新增 `spatial3dgs: { available: bool, formats: ["spz", "ply"], models: [...] }`，仅当运行环境满足 PyTorch/源码包可用时诚实上报；
   - [`worker/transport/validator.py`](../../worker/transport/validator.py) 与 `worker/spatial3dgs_runner.py` 校验输入图尺寸与参数，推理结束后严格 `del` + `gc.collect()` + `torch.cuda.empty_cache()`，确保不挤占后续 2D 生图显存。
3. **Host 落盘与二进制校验**：
   - 新增 [`server/spatial3dgs.js`](../../server/spatial3dgs.js)（对标 [`server/mesh3d.js`](../../server/mesh3d.js)）：提供 `inspectSpzOrPly(buffer)`，校验 `.spz` 的 Gzip + `NGSP` 魔数/版本号/高斯点数上限（或 `.ply` 二进制头部与字节长度一致性），杜绝截断或伪造文件入库；
   - [`server/output.js`](../../server/output.js) 支持 `mediaType === 'spatial3dgs'` 写入 `01.spz` 与 `meta.spatial3dgs`，`server/routes/files.js` 为 `.spz` 返回 `application/octet-stream`（支持 Range）；复用 `POST /api/mesh3d/preview`（或泛化为 `POST /api/spatial3dgs/preview`）保存首次渲染的 320×320 `preview.png` 封面。

### 2.4 前端 3DGS 交互渲染器（PlayCanvas WebGPU 主推 + `@sparkjsdev/spark` WebGL2 兜底）

1. **WebGPU 主推与彻底热更新打包策略**：
   - **主推成熟 PlayCanvas v2 WebGPU GSplat 引擎**：新增 [`web/studio/stage/spatial3dgsParser.js`](../../web/studio/stage/spatial3dgsParser.js)（原生 `DecompressionStream('gzip')` 解包 `.spz` v2/v3 与 `.ply`）与 [`web/studio/stage/spatial3dgsWebGPU.js`](../../web/studio/stage/spatial3dgsWebGPU.js)（组装 `GSplatData` / `GSplatResource`），通过 PlayCanvas 的 `createGraphicsDevice` 优先启用 `DEVICETYPE_WEBGPU` + `GSPLAT_RENDERER_RASTER_GPU_SORT`（GPU 并行计算裁剪、基数排序、MipSplatting 抗锯齿与多视角投影优化），设备无 WebGPU 时先于 PlayCanvas 内部自动降级为 WebGL2；
   - **Spark WebGL2 仅作为不得已兜底**：当宿主环境缺少 WebGPU 或 PlayCanvas 设备/资源创建异常时，[`web/studio/stage/spatial3dgs-renderer.js`](../../web/studio/stage/spatial3dgs-renderer.js) 自动降级懒加载 `@sparkjsdev/spark` + `three` 渲染，视图 HUD 徽标明确标识当前处于 `WebGPU` 还是 `WebGL2 降级`；
   - **彻底热更新（`hot-v*` 就绪）**：将 `playcanvas`、`three` 与 `@sparkjsdev/spark` 作为纯 Vite 编译期前端包置于 `package.json#devDependencies`（随 `dist/web/**` 完整打包下发，不触发 `dependencies` 冷更门禁），本次全部升级可通过热更新直接推给已有 `v0.25.0` 客户端。
2. **本机低显存优先与 2.5D 视差优先设计**：
   - **本机 GPU 优先与半精度量化**：`worker/inference/spatial3dgs.py` 按显卡架构自动选用 **BF16（Ampere+）/ FP16（Turing）半精度权重加载 + `torch.amp.autocast`**（数值异常自动回退 FP32），将显存门槛降至 **总显存 `>= 6 GB`、空闲 `>= 4 GB`**；Host 入队在 `execution: 'auto'` 时若探测到本机 CUDA 就绪优先直跑本机（[server/local-cuda-runner.js](../../server/local-cuda-runner.js)），无需等 Colab/Kaggle 排队；
   - **LDI LaMa 低显存优化**：`inpaint_lama` 在 CUDA 侧自动启用半精度 `autocast` 并将推理长边上限控制为 1536 px 后无损合成回原分辨率；
   - **相机模式**：「2.5D 视差漫游（默认）」锁定近原点视角消除背面空洞，「自由 6DoF 轨道」解锁全方位探索并支持复位/导出 `.spz` 与 320×320 `preview.png` 写回。

---

## 3. 分阶段实施路线与验收门禁

### Milestone 1：契约、配置与实验门禁底座
- **改动范围**：
  - `protocol/schema.json` + `npm run contract:gen`；
  - `shared/contract.js`（新增 `WORKSHOP.channels.roles` 中的 `bg_inpaint`、`bg_depth`、`fg_alpha`，新增 `MEDIA_TYPES` `'spatial3dgs'` 与 `SPATIAL3DGS` 边界）；
  - `shared/local-models.js`（登记 `lama-inpaint-onnx` `Carve/LaMa-ONNX`）；
  - `server/app-config/{state,preferences}.js`、`web/studio/settings/SettingsExperimentalSection.tsx`、`web/dict/{zh,en}.js`（新增 `experimental.spatial3dgs` 开关与文案）。
- **门禁**：`npm run check:fast`、`npm run typecheck`、实验特性设置单元测试通过。

### Milestone 2：Track 1 后端 LDI 管线（`bg_inpaint` + `bg_depth` + `fg_alpha`）
- **改动范围**：
  - `worker/inference/game_ops.py`：实现软前景 Mask 提取（`BiRefNet` 概率 + 深度断崖联合扩边）、LaMa PyTorch 补全与背景深度尺度仿射对齐；
  - `worker/local_workshop.py` & `worker/workshop_runner.py`：支持 `depth` 算子 `options.ldi` 开关，输出 `bg_inpaint`、`bg_depth`、`fg_alpha`；
  - `web/logic/localInpaint.js`（端侧 ONNX LaMa WASM 兜底），使无独显设备也能完整跑通 LDI 补洞。
- **门禁**：`npm run lint:py`、`npm run typecheck:py`、`npm run test:worker`；离线单元测试覆盖 Mask 扩边、仿射深度对齐单调性与 LaMa 接口契约。

### Milestone 3：Track 1 前端双层软边缘视差渲染与 UI 接入
- **改动范围**：
  - `web/logic/depthFxWebGPU.js` / `depthFxWebGL.js` / `depthFx.js`：支持 `bgInpaint` + `bgDepth` 直通（跳过 JFA 10 Pass）及 `fgAlpha` 双层前景色反溢色合成；
  - `web/studio/workshop/useWorkshopDepthFx.js`、`WorkshopSpatialPreview.jsx`、`WorkshopParams.jsx`：读取/缓存三通道，增加一键「AI 补全遮挡背景」与 LDI 状态徽标。
- **门禁**：`npm run test:client`（含 WebGPU/WebGL/CPU 视差单元测试与像素差异回归）、真实浏览器 E2E 验证老作品无回归 & 新 LDI 作品零拉丝/发丝自然。

### Milestone 4：Track 2 实验性 3DGS 全链路（Worker `.spz` + Host 校验 + Spark Viewer）
- **改动范围**：
  - `worker/inference/spatial3dgs.py`、`worker/observability/capabilities.py`、`worker/transport/validator.py`、`worker/daemon.py`（`apple/Sharp` 固定哈希装配、纯 PyTorch 推理、纯 Python `.spz` 编码与裁剪）；
  - `server/spatial3dgs.js`、`server/output.js`、`server/jobs/{dispatcher,progress}.js`、`server/routes/`（二进制魔数校验、`01.spz` 落盘、`preview.png` 写回）；
  - `package.json`（`devDependencies` 引入 `playcanvas`、`@sparkjsdev/spark` 与 `three`）、`web/studio/stage/{Spatial3DGSViewer.jsx,spatial3dgs-renderer.js,spatial3dgsWebGPU.js,spatial3dgsParser.js}`、`web/studio/Stage.jsx`、`web/studio/workshop/Workshop.jsx`（受 `experimental.spatial3dgs` 门控的工具入口与 2.5D/6DoF 交互舞台）。
- **门禁**：`npm run check`、`npm run lint:py`、`npm run typecheck:py`、`npm run test:host`、`npm run test:client`、`node tools/check-shell-abi.mjs --cold-check`。

### Milestone 5：真机 GPU 端到端实测与质量验收
- **真机实测清单（基于真实图片样本：人像发丝、建筑栅栏、复杂纹理室内场景）**：
  1. **Track 1 LDI 对比基准**：同一张图在同一 `amplitude` 下对比「原 JFA 视差 vs LDI 双层视差」，验证纹理条纹消除、发丝边缘无锯齿/黑边、且 WebGPU 渲染帧耗时更低；
  2. **Track 2 `apple/Sharp` GPU 实测**：在单卡 GPU（`>= 12 GB VRAM`）跑通 `POST /generate` → `.spz` 产出 → `/artifact` 下载 → `Spatial3DGSViewer` 首帧渲染与 2.5D 呼吸视差，记录权重下载校验、推理耗时、峰值显存、任务结束后显存彻底释放（< 50 MiB）与 `.spz` 产物尺寸。
