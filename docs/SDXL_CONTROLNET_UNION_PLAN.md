# SDXL ControlNet Union ProMax 接入调研与实施方案

> 状态：Phase 0 已完成、Phase 1 已实现；本地 Vulkan + ProMax 已实跑 RealVisXL 与修复后的 Lustify DMD2（2026-12-04），云端 Diffusers、BigLust / WAI 仍待 GPU 验收
> 目标读者：Coding 专员 / 架构维护者  
> 关联底座：SDXL 家族（`biglust-v16`、`lustify-endgame-dmd2`、`wai-nsfw-illustrious`，顺带受益 `realvisxl-lightning`）

> 实施结论：锁定引擎已支持 `--control-net` / `control_type`；本地按任务挂载 ProMax 权重，
> 云端使用 diffusers `StableDiffusionXLControlNetUnionPipeline.from_pipe`。ProMax 固定 revision
> `801a4a3f…`、2,513,342,408 字节、SHA-256 `9fae2e50…f7cdc`。本地引擎没有
> `control_end` 字段，`end` 只落元数据；云端按 `control_guidance_end` 执行。

---

## 1. 背景与目标

### 1.1 原始需求
当前项目中的图像“参考图”分为两条互斥路径（见 `server/jobs/validator.js`）：
1. **单图垫图重绘（`reference` / img2img / inpaint）**：所有 SDXL 预设均支持，但强依赖 `strength`；面对**白底黑线姿势草图 / 人偶线稿**等输入时，`strength` 低会残留白底与线条，拉高又会导致复杂双人互动姿势崩坏。
2. **模型原生参考图（`references` / `ref_images`）**：目前仅新一代 DiT 模型（`flux2-klein-4b`、`flux2-klein-9b`、`qwen-image-2.1`）原生支持；SDXL 架构本身不支持（`maxReferences: 0`）。

项目目前维护的 **4 个主力 NSFW 模型** 分布如下：

| 预设 ID | 家族 | 定位与步数 | 算力来源 | 控图策略结论 |
| :--- | :--- | :--- | :--- | :--- |
| `biglust-v16` | **SDXL** | 写实无审查（25 步，CFG 5） | `salad` / `private-worker` / `local-gpu` | **纳入 Phase 1**（标准 SDXL UNet） |
| `lustify-endgame-dmd2` | **SDXL** | 写实无审查（6 步 DMD2 / 25 步原版） | `salad` / `private-worker` / `local-gpu` | **纳入 Phase 1**（6 步档需降默认控制强度） |
| `wai-nsfw-illustrious` | **SDXL** | 二次元无审查（26 步，CFG 6） | `salad` / `private-worker` / `local-gpu` | **纳入 Phase 1**（线稿/姿势控图核心场景） |
| `chroma1-hd` | **Chroma** | 8.9B 去蒸馏 DiT（纯 T5-XXL） | `salad` / `private-worker` / `local-gpu` | **不接入 ControlNet**（见 1.3 节） |

### 1.2 核心方案选型
采用 SDXL 生态第二代多合一方案——**`xinsir/controlnet-union-sdxl-1.0`（ProMax 权重，`diffusion_pytorch_model_promax.safetensors`，FP16 ~2.5 GB）**：
- **单权重覆盖全部 SDXL**：仿照 `server/local-gpu/preview-tae.js` 的家族共享模式，按需下载 1 份权重即可服务项目内所有 SDXL 预设（3 个 NSFW SDXL + `realvisxl-lightning`）。
- **按需加载，零常规惩罚**：常规文生图 / img2img / inpaint 完全不加载 ControlNet，不增加常驻显存与推理耗时。
- **MVP 零 AI 预处理器**：Phase 1 先打通 **`lineart`（线稿/姿势草图）**、**`scribble`（涂鸦/宽松轮廓）**、**`canny`（边缘提取）**，仅靠轻量像素处理（灰度/白底反色/边缘提取）即可直接承接姿势草图与线稿上色，不引入额外 ONNX / Python 预处理器大模型。

### 1.2.1 实机画质边界（2026-12-04）

- 黑底白线的**火柴人 / 关节圆圈姿势图**确实能被强约束复现，但写实 SDXL 会把它们解释成实体线材、珠子或木偶；负向词无法可靠地消除这个语义。它适合抽象姿势示意与草图上色，不适合直接要求模型把每个线条骨架“变成人”。
- 对真实照片 / 人像先提取 **Canny 轮廓**，更适合“沿原人物和姿势重画”：本机 RealVisXL 对照在 `strength=0.65` 时保持双人舞蹈站位与牵手关系，输出正常人物、无白底线稿残留。该值是初始参考，不能代替三个指定模型的标定。
- 实际使用应区分两种输入：干净的角色线稿用于 `lineart`；实拍或已成形人物用于 `canny`。白底黑线会自动反色，反色只修正极性，不改变线稿的语义。

### 1.3 明确的非目标（Non-Goals）
- **不为 `chroma1-hd` 强接 ControlNet**：Chroma 去掉了 CLIP-L 并修改了调制层，外部 FLUX.1 ControlNet 兼容性碎片化且本地 `sd-server` 缺乏稳定支持。Chroma1-HD 维持「大段自然语言 + img2img」定位；强姿势/线稿需求由 SDXL + Union ProMax 承接，或通过「原生参考图模型定构图 → img2img 转画风」接力。
- **Phase 1 不做多路 ControlNet 叠加面板**，不复制传统 WebUI 的重型参数墙。
- **Phase 1 不引入重型 AI 预处理器**（DWPose / Depth Anything 留到 Phase 2 按需评估）。

---

## 2. Phase 0：前置调研清单（Coding 专员开工前必做）

> **原则**：先验证引擎硬能力与资产校验信息，全部有实测证据后再动架构代码。

### 2.1 本地引擎 `sd-server` 能力验证
- 检查当前锁定版本：`shared/local-gpu-assets.js` 中 `RELEASE_TAG = 'master-1173-95bb623'`。
- 验证项：
  1. 在本机执行 `sd-server --help`（或查上游该 commit 源码），确认是否已支持 `--control-net`、`/sdcpp/v1/img_gen` 的 `control_image`、`control_strength` 以及 SDXL ControlNet Union 的 `control_type` / `--control-type`（上游 PR #2284 左右引入，含 ProMax 的 `lineart`/`scribble`/`canny`/`openpose`/`depth`/`tile`/`repaint`）。
  2. 若 `master-1173-95bb623` 尚未包含 ControlNet Union 支持，调研并评估升级到包含该能力的最新稳定 `stable-diffusion.cpp` release，记录对现有模型（`realvisxl-lightning`、`flux2-klein-4b`、`z-image-turbo`、`chroma1-hd`、`wai-nsfw-illustrious`）的回归影响。
  3. **实机冒烟测试**：分别在 Vulkan / CUDA 后端加载 `biglust-v16` 或 `wai-nsfw-illustrious` + `diffusion_pytorch_model_promax.safetensors`，使用一张白底黑线双人姿势图（反色为黑底白线）实测：
     - 显存峰值增量（记录 8GB / 12GB / 16GB 显存卡表现，确认 `--offload-to-cpu` 是否必需）；
     - 进程启停策略：`sd-server` 是否支持通过请求动态开关 ControlNet，还是必须在启动参数中带 `--control-net`（决定 `server/local-gpu/runtime.js` 是复用进程还是按需重启/切换启动配置）；
     - 单次推理耗时增量与出图质量。

### 2.2 云端 Worker `diffusers` 能力验证
- 检查云端镜像 / `worker/` 环境中的 `diffusers` 版本，确认是否内置：
  - `diffusers.ControlNetUnionModel`
  - `diffusers.StableDiffusionXLControlNetUnionPipeline`
  - `StableDiffusionXLControlNetUnionPipeline.from_pipe(base_pipe, controlnet=...)` 零拷贝复用能力（验证不会把 6.9 GB 的 SDXL `unet`/`vae`/`text_encoder` 在显存中复制两份）。
- 验证 `control_mode` 整数索引映射表与 `diffusion_pytorch_model_promax.safetensors` 的准确对应关系（避免 `0=openpose / 1=depth / 2=scribble / 3=canny·lineart / 4=normal / 5=segment / 6+=tile·repaint` 索引错位）。

### 2.3 模型资产固定与校验信息采集
- 核实 Hugging Face 仓库 `xinsir/controlnet-union-sdxl-1.0` 中 `diffusion_pytorch_model_promax.safetensors`（以及是否存在更轻量的社区 FP8/GGUF 版本可供 `sd-server` 使用）：
  - 精确 commit revision hash；
  - 文件精确字节数与 SHA-256（满足 `shared/local-gpu-assets.js` 的单源固定版本与逐字节校验规范）；
  - 许可证类型（核对 Apache-2.0 与项目分发合规要求）。

### 2.4 蒸馏模型与标准模型默认参数标定
- 用同一张双人姿势线稿图分别测试以下两组模型，标定推荐默认值：
  - 标准步数（25～26 步）：`biglust-v16`、`wai-nsfw-illustrious`（预期 `strength ≈ 0.70–0.80`，`controlEnd ≈ 0.80–0.90`）；
  - 极速蒸馏（4～6 步）：`lustify-endgame-dmd2`（DMD2 档）、`realvisxl-lightning`（预期 `strength ≈ 0.50–0.65`，`controlEnd ≈ 0.70–0.80`，避免画面发硬、发灰）。

### 2.5 Phase 1 本地 Vulkan 实机结果（2026-12-04）

测试环境为 Windows x64、AMD Radeon 880M UMA、32 GB 系统内存、Vulkan 1.4，锁定 `sd-server` `95bb623`。ProMax 文件下载后 SHA-256 与固定清单一致；启动日志确认读取全部 **863/863 tensors**，并识别出 `ControlNet weights: 2398.31 MiB`。请求级 `control_type=lineart/canny/scribble` 均完成出图，没有未知类型错误或静默忽略。

| 对照 | 参数 | 耗时 | 观察 |
| :--- | :--- | :---: | :--- |
| RealVisXL Lightning Q8，lineart | 6 步、CFG 1.5、强度 0.75 | 133.6 s | 双人骨架与关节圆圈高度保留，但生成线材 / 木偶，不是人物 |
| RealVisXL Lightning Q8，无控制基线 | 同 prompt / seed，不传 ControlNet | 97.2 s | 正常双人舞者基线；与 lineart 输出差异明显，确认控制字段实际生效 |
| RealVisXL Lightning Q8，scribble | 6 步、CFG 1.5、强度 0.75 | 127.5 s | 同样保留线材语义；与 lineart 的输出不同 |
| RealVisXL Lightning Q8，真人 Canny | 6 步、CFG 1.5、强度 0.65 | 143.7 s | 保留双人舞姿与牵手关系，输出为自然人物，无线稿残留 |

该机为统一内存核显，Windows GPU 总提交峰值约 **12.4 GB**（系统还包含约 4.5 GB 其他 GPU 使用）；进程私有内存峰值约 **8.7 GB**。这不是独显 VRAM 峰值，不能外推到 8 / 12 / 16 GB 独显。首次 Vulkan 图执行较慢，6 步完整生成约 97～144 秒，不代表 NVIDIA CUDA 性能。

当时实机发现本地 Lustify DMD2 UNet-only GGUF 缺少文本编码器；随后已通过配套 CLIP-L / CLIP-G 资产与 split-diffusion 启动方式修正，并完成下方复测。修复前的失败由模型资产缺项导致，与 ProMax 加载无关。

输出与采样报告保存在忽略目录：
- `bench-results/controlnet-local-20261204-realvis/`：lineart、无控制与 scribble PNG、引擎日志、内存采样及像素差异图；lineart 与无控制的 MAE 为 31.524，`>30` 像素占 33.89%。
- `bench-results/controlnet-local-20261204-edge/`：真人边缘 Canny PNG、引擎日志与运行报告。
- 输入火柴人图与真人边缘预处理图在 `.tmp/` 下留存。

云端任务使用 Vast RTX 3090，挂牌 `$0.22067/h`，上传与下载流量费各 `$0.000001302/GB`。子代理在报告回传前断流，本机未收到远端出图与显存证据；实例由 Host 直接销毁，并从账户实例列表确认缺席，清理凭据见 `bench-results/controlnet-vast-63927015-cleanup.json`。本轮不把 `from_pipe`、CPU offload、释放显存或云端三模型画质记为通过。后续复测必须坚持流量费过滤与总预算上限。

#### Lustify DMD2 本地修复后复测（2026-12-04）

修复为 UNet-only DMD2 GGUF 配对独立 CLIP-L / CLIP-G 后，`sd-server 95bb623` 按 `--diffusion-model`、`--clip_l`、`--clip_g` 加载通过：日志报告 conditioner **1564.36 MiB**，ControlNet **2398.31 MiB**，DMD2 GGUF 读取 **1680/1680 tensors**。本地输入复测：

| 对照 | 参数 | 耗时 | 观察 |
| :--- | :--- | :---: | :--- |
| Lustify DMD2，火柴人 lineart | 6 步、CFG 1.5、LCM / exponential、强度 0.55 | 206.6 s | 输出是正常人物，但原参考里的后仰 / 扶腰互动没有可靠保留；没有线稿残留。此线稿语义对写实模型不合适。 |
| Lustify DMD2，同一火柴人 Canny | 6 步、CFG 1.5、强度 0.65 | 200.4 s | Canny 不会把纯关节骨架变成人物，反而强化线材 / 关节球语义；它不是处理火柴人的替代模式。 |
| Lustify DMD2，真人舞者 Canny | 6 步、CFG 1.5、强度 0.65 | 129.6 s | 保持双人站位、牵手与前倾关系，输出正常人物，无白底边缘残留；这是本机实测较可靠的写实控图方式。 |

Lustify 复测进程私有内存峰值约 **10.5 GB**，Windows GPU 总提交峰值约 **13.8 GB**（UMA，含系统及其它进程使用），不能视为独显 VRAM。结果、采样和日志在 `bench-results/controlnet-local-20261204-lustify/` 与 `bench-results/controlnet-local-20261204-lustify-edge/`。

#### 云端复测状态

最新一轮严格筛选 Vast RTX 3090（上传 / 下载费均为 `$0/GB`，下行 688.2 Mbps，挂牌 `$0.28191/h`）。开启 HF Xet 高性能传输后，ProMax 2.51 GB 权重下载约 **26.3 s / 91.3 MB/s**，BigLust snapshot 也已缓存；Worker `/health` 返回 `phase=ready` 且 `capabilities.control=true`。不过测试脚本先提交的 BigLust 8 步 smoke 被 Worker 按模型契约拒绝（BigLust 最低 18 步），因此尚未执行推理；为满足 30 分钟硬预算，实例运行 **29.5 分钟**即销毁，并确认 Vast 活动实例列表为空。挂牌估算 GPU 费用 **`$0.1386`**、流量费 `$0`。清理记录见 `bench-results/controlnet-vast-63947563-cleanup.json`。云端 from_pipe、CPU offload、人偶双模式及 WAI 阶段仍待使用合法步数重跑。

#### 附件双人立体人偶图本地复测（2026-12-04）

使用用户提供的 **768×1024 双人立体人偶姿势图**；角点亮度检测为白底，自动反相成黑底白线后以同一输入运行 Lustify DMD2 6 步、CFG 1.5、LCM / exponential：`lineart strength=0.55 end=0.80` 用时 **151.8 s**，`scribble strength=0.55 end=0.80` 用时 **155.9 s**。两张输出都保留了站立者支撑仰卧者的双人关系，姿势准确；轮廓 / 关节圆环仍然明显，主体仍有立体人偶感，因此“保姿势”通过，“脱离玩偶 / 关节圆圈感”未通过。输出与报告位于 `bench-results/controlnet-local-20261204-dolls-lustify/`；反相控制图为 `.tmp/controlnet-two-dolls-inverted.png`。

---

## 3. Phase 1：目标架构与改造边界

### 3.1 资产与模型能力声明
- **`shared/local-gpu-assets.js`**：
  - 新增 SDXL 家族共享控制资产定义（如 `SDXL_CONTROLNET_UNION_PROMAX`），包含固定 revision、URL、bytes、sha256 及适用家族 `family: 'sdxl'`。
  - 参考 `server/local-gpu/preview-tae.js` 的下载、校验与缓存路径管理方式，实现按需准备（用户首次启用 SDXL 线稿/姿势控图时触发下载，或提供独立准备入口）。
- **模型清单 `models/*.json`**：
  - 在 `biglust-v16.json`、`lustify-endgame-dmd2.json`、`wai-nsfw-illustrious.json`、`realvisxl-lightning.json` 中声明结构控制能力（例如 `supportsControlNet: true` 或在 `capabilities` 中补充 `control` 模式列表，以及针对蒸馏档的默认 `controlDefaults: { strength, end }`）。
  - 在 `shared/runtime-plans.js` 中纳入能力计划与显存门槛判断（若本机显存不足以同时承载 FP16 SDXL + 2.5GB ControlNet，自动提示降档到 Q8/Q4 或启用 CPU offload）。

### 3.2 统一请求协议与校验
建议新增独立的 `control` 字段（与 `reference` 单图垫图、`references` 原生多图参考保持清晰语义边界）：

```json
{
  "control": {
    "mode": "lineart",
    "image": "data:image/png;base64,...",
    "path": "outputs/.../img.png",
    "strength": 0.75,
    "end": 0.85,
    "invert": true
  }
}
```

- **互斥与边界规则**（在 `shared/contract.js`、`server/jobs/validator.js`、`worker/transport/validator.py` 同步落实）：
  - `control` 仅允许用于声明支持 `control` 的预设（Phase 1 为 SDXL 家族）；
  - `control` 与 `references`（原生多图参考）互斥；
  - `control` 与 `reference`（img2img/inpaint）在 Phase 1 先保持互斥以简化语义与测试矩阵（后续如需「线稿 + 垫图」再放开）；
  - `control.image` 与 `control.path` 二选一，复用现有图片体积与 PNG/JPEG 魔数校验；
  - `strength` 钳制在 `[0.1, 1.2]`，`end` 钳制在 `[0.2, 1.0]`，未传时取预设/档位默认值。

### 3.3 轻量预处理器（Phase 1 零 AI 依赖）
- **`lineart` / `scribble`（姿势草图 / 线稿）**：
  - Union ProMax 期望**黑底白线**；用户上传的草图/线稿多为**白底黑线**。
  - 实现轻量自动判定（统计四角/边缘平均亮度 > 128 则默认开启反色 `invert: true`，允许用户手动切换）+ 灰度化 + 适度对比度拉伸；支持前端实时预览处理后的控制图，所见即所得。
- **`canny`（普通参考图提取轮廓）**：
  - 提供轻量的纯算法 Canny（或 Sobel + 阈值）边缘提取，在前端 Canvas 或 Host 侧完成，输出标准黑底白线 PNG 传入后端，保证本地与云端输入一致。

### 3.4 双端推理接入
- **本地 GPU（`server/local-gpu/`）**：
  - `server/local-gpu/runtime.js`：在构建 `sd-server` 启动参数时，仅当当前任务需要 `control` 时传入 `--control-net <path>`；确保常规任务不带该参数，且配置变更时安全平滑切换。
  - `server/local-gpu/bridge.js`：在 `img_gen` 请求体中透传 `control_image`、`control_strength`、`control_type`（以及 `control_end` 若引擎支持）；在 `/health` 或能力上报中正确暴露 `control: true/false`。
  - `server/local-gpu/setup.js`：支持按需下载与校验 Union ProMax 权重，并在任务入队前检查文件是否就绪（未就绪返回明确错误码引导下载，避免静默失败）。
- **云端 Worker（`worker/`）**：
  - `worker/inference/loaders/diffusers.py`：
    - 独立缓存 `ControlNetUnionModel` 实例（按需加载，不与非 SDXL 模型争抢显存，切非 SDXL 模型时释放）；
    - 执行带 `control` 的任务时，通过 `StableDiffusionXLControlNetUnionPipeline.from_pipe(base_pipe, controlnet=union_cn)` 零拷贝组装临时 pipeline；
    - 正确传入 `control_image=[pil_img]`、`control_mode=[mode_index]`、`controlnet_conditioning_scale=strength`、`control_guidance_end=end`。
  - `worker/jobs/models.py` / `worker/jobs/runner.py` / `worker/daemon.py`：完成字段反序列化、参考图解码（复用 `worker/inference/reference_codec.py`）与元数据落盘（`meta.json` 记录 `control.mode / strength / end`，便于作品血缘复现）。

### 3.5 前端 Studio 交互（克制简洁）
- 主要涉及：`web/studio/rail/ReferenceSection.jsx`、`web/logic/reference.js`、`web/logic/generate.js`、`web/logic/preset.js`、`web/dict/zh.js`、`web/dict/en.js`。
- 交互设计：
  1. 当选中 SDXL 预设并上传单张图时，在参考图卡片内提供 3 个清晰模式切换：
     - **垫图重绘**（原有 img2img，调节重绘强度）
     - **线稿 / 姿势**（Union ProMax `lineart` / `scribble`，调节控制强度 + 自动反色开关）
     - **轮廓参考**（Union ProMax `canny`，自动提边缘并预览）
  2. 若本机尚未下载 Union ProMax 共享权重，在切换到线稿/轮廓模式时展示轻量引导条（说明大小约 2.5 GB、全部 SDXL 模型共用，一键触发下载）。
  3. 切到 `chroma1-hd` 或不支持的预设时，自动隐藏或置灰该选项，不产生无效请求。

---

## 4. Phase 2 预留扩展（本期不实施）

当 Phase 1 跑稳后，如果用户有**「上传真人实拍照片，只提取动作骨架或空间深度」**的强需求，只需在现有架构上做增量扩展，**无需更换 ControlNet 权重**：
- 引入轻量 ONNX 预处理器（DWPose / Depth Anything V2 Small）；
- 在 `control.mode` 中开放 `openpose`（索引 `0`）与 `depth`（索引 `1`）；
- 继续复用同一份 `xinsir/controlnet-union-sdxl-1.0` ProMax 权重。

---

## 5. 验收标准（Definition of Done）

1. **核心场景验收**：使用一致的人像姿势参考，分别在 `biglust-v16`、`lustify-endgame-dmd2`（6 步与 25 步）、`wai-nsfw-illustrious` 上通过适合输入语义的 `lineart` 或 `canny` 模式出图：
   - 人物双人交互姿势准确继承；
   - 画面完全脱离白底黑线稿感，无残留关节圆圈；
   - 输出 `meta.json` 完整记录控制参数，支持重新生成复现。
2. **零回归验收**：不传 `control` 时，SDXL 文生图 / img2img / inpaint 的显存占用与耗时无明显上升；FLUX.2 / Qwen-Image 原生参考图、Chroma1-HD 常规生成不受影响。
3. **双端一致与容错**：本地 `local-gpu` 与云端 `diffusers` 均通过同一套请求契约；取消任务、缺失权重、显存不足（OOM 降档提示）均有明确可恢复的错误提示。

---

## 6. 相关代码与文档索引

### 仓库内关键文档
- `docs/SPEC.md`：全局系统规范与协议约定
- `docs/LOCAL_GPU_VULKAN_PLAN.md`：本机 GPU（`sd-server`）引擎架构与显存管理
- `docs/MODEL_TIERS_AND_RUNTIME_PLANS.md`：模型档位与运行时执行计划设计
- `docs/QUALITY_TIERS_AND_LORA_PIPELINE_PLAN.md`：模型加载与适配器切换规范

### 仓库内核心代码触点
- 资产与模型配置：`shared/local-gpu-assets.js`、`shared/runtime-plans.js`、`shared/contract.js`、`models/biglust-v16.json`、`models/lustify-endgame-dmd2.json`、`models/wai-nsfw-illustrious.json`、`models/realvisxl-lightning.json`
- Host 校验与队列：`server/jobs/validator.js`、`server/jobs/queue.js`
- 本机推理链路：`server/local-gpu/runtime.js`、`server/local-gpu/bridge.js`、`server/local-gpu/setup.js`、`server/local-gpu/preview-tae.js`
- 云端推理链路：`worker/inference/loaders/diffusers.py`、`worker/transport/validator.py`、`worker/jobs/models.py`、`worker/jobs/runner.py`、`worker/inference/reference_codec.py`
- 前端交互层：`web/studio/rail/ReferenceSection.jsx`、`web/logic/reference.js`、`web/logic/generate.js`、`web/logic/preset.js`

### 上游外部参考
- 模型权重：`https://huggingface.co/xinsir/controlnet-union-sdxl-1.0`（`diffusion_pytorch_model_promax.safetensors`）
- Diffusers 文档：`ControlNetUnionModel` & `StableDiffusionXLControlNetUnionPipeline`
- 本地引擎：`https://github.com/leejet/stable-diffusion.cpp`（ControlNet Union SDXL / `sd-server` `img_gen` `control_image` & `control_type`）
