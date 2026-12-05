# SDXL ControlNet Union ProMax 接入调研与实施方案

> 状态：Phase 0 已完成；**Phase 1 工程收口（2026-12-05 确认，实机证据 2026-12-04）**；Phase 2 方案 B 已立项。本地 Vulkan + ProMax 与云端 Diffusers/RTX 3090 的 BigLust + WAI 实推理均已完成；lineart 极性补丁已落地（Worker 在 `lineart/scribble + invert=true` 时还原黑线白底），单测 5/5。BigLust 恢复真人面部/头发/服装，但白线光晕在 `end 0.55` 与 `0.75` 都存在，提前结束不能消除；WAI 26 步 / CFG 6 offload 两张干净无白边。画质遗留项转入 Phase 2，不阻塞 Phase 1 工程收口。
> 目标读者：Coding 专员 / 架构维护者  
> 关联底座：SDXL 家族（`biglust-v16`、`lustify-endgame-dmd2`、`wai-nsfw-illustrious`，顺带受益 `realvisxl-lightning`）

> **2026-12-05 发版冻结：`LIMITS.controlEnabled = false`。**
> 为不阻塞发版，结构控制入口已整体下线：左栏面板与工坊「作为深度控图」隐藏，客户端预检、
> 宿主 `normalizeControl`、Worker 请求校验与本机权重接口同时返回 `capability_missing`；
> 旧会话残留控制图在装载时丢弃。恢复只需把该布尔值改回 `true` 并重新生成
> `worker/contract.json` + 重建前端。已知待修项（留待恢复后集中处理）：
> 队列重启丢控制图（`server/jobs/store.js` 的 `JOB_FIELDS` 缺 `control`）、工坊深度图
> `source` 非图片 URL 导致切模式/反相失败、控制图 128px 下限两端校验、已入队失败任务
> 应改走宿主 `retry(id)` 而不是前端拼覆盖参数。

> 实施结论：锁定引擎已支持 `--control-net` / `control_type`；本地按任务挂载 ProMax 权重，
> 云端使用 diffusers `StableDiffusionXLControlNetUnionPipeline.from_pipe`。ProMax 固定 revision
> `801a4a3f…`、2,513,342,408 字节、SHA-256 `9fae2e50…f7cdc`。本地引擎没有
> `control_end` 字段，`end` 只落元数据；云端按 `control_guidance_end` 执行。
> 2026-12-04 云端实测发现 `lineart` 自动反色后的白线黑底与 Diffusers/ProMax 预期相反，
> 需按后端还原为标准黑线白底；详见 2.5 节“极性缺陷”。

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

#### 早期云端失败记录（已被下文最终复测覆盖）

在最终复测前，曾出现 Worker 包路径不匹配、BigLust 冷下载断流、watchdog 时基错误、以及 300 秒推理超时把正在加载的 Worker 杀掉等问题。这些早期实例均已从账户列表确认缺席；其运行分钟数与估价不可作为账单。最终复测使用单独实例 `64044769` 完成，结果见下文。

#### 附件双人立体人偶图本地复测（2026-12-04）

使用用户提供的 **768×1024 双人立体人偶姿势图**；角点亮度检测为白底，自动反相成黑底白线后以同一输入运行 Lustify DMD2 6 步、CFG 1.5、LCM / exponential：`lineart strength=0.55 end=0.80` 用时 **151.8 s**，`scribble strength=0.55 end=0.80` 用时 **155.9 s**。两张输出都保留了站立者支撑仰卧者的双人关系，姿势准确；轮廓 / 关节圆环仍然明显，主体仍有立体人偶感，因此“保姿势”通过，“脱离玩偶 / 关节圆圈感”未通过。输出与报告位于 `bench-results/controlnet-local-20261204-dolls-lustify/`；原图归档为 `assets/controlnet/two-dolls-source.png`，反色控制图为 `assets/controlnet/two-dolls-inverted.png`。

![双人立体人偶姿势图](../assets/controlnet/two-dolls-source.png)

> 归档文件：原图 `docs/assets/controlnet/two-dolls-source.png`（768×1024，523,724 B / 511.4 KB）；反色控制图 `docs/assets/controlnet/two-dolls-inverted.png`（768×1024，440,240 B / 429.9 KB）。两份文件 SHA-256 与 `.tmp` 原始副本一致。

#### 测试提示词修正后复测（2026-12-04）

正向提示词改为真人服装、头发、肤质和自然光影的照片描述，负向加入 `mannequin / doll / joint lines`，不再在正向提示词里提示生成人偶。附件按 768×1024 保持原始纵横比、白底自动反相，Lustify DMD2 6 步、CFG 1.5、LCM / exponential：lineart `strength=0.45` 用时 **119.5 s**；scribble `strength=0.45` 用时 **109.4 s**。两张图都生成了真人外观，原双人支撑构图仍可辨；但膝 / 肘圆环被模型转换成肤色或运动服标记，人物头部与肩部布局有偏差，严格姿势及消除关节语义验收未通过。文件见 `bench-results/controlnet-corrected-20261204/local/`。

#### 云端 BigLust 最终实机复测（2026-12-04，RTX 3090）

**环境与下载。** 唯一实例 `64044769`：RTX 3090 24 GB、日本/台湾节点候选最终选中台湾 747.5 Mbps 节点，挂牌 `$0.22067/h`，下载/上传流量约 `$1.30/TB`。容器内启用 `HF_HUB_ENABLE_HF_TRANSFER=1`、`HF_XET_HIGH_PERFORMANCE=1`，ProMax 2.51 GB 用 **160.5 s / 15.66 MB/s**，BigLust 6.94 GB 用 **324.3 s / 21.41 MB/s**（三路 curl 聚合）。权重缓存一直保留到实例销毁，没有再重建容器重下。

**请求预检。** BigLust 25 步 / CFG 5、WAI 26 步 / CFG 6，lineart / scribble × `0.65/0.55`、`0.70/0.75` 共 8 组请求全部通过 Worker 契约校验；正向 Prompt 已改为真人服装/头发/肤质/自然光影描述，负向包含 `mannequin / doll / joint lines`。

**常驻 GPU（resident）实测。**

| 输出 | 参数 | 墙钟耗时 | 峰值显存 | 观察 |
| :--- | :--- | :---: | :---: | :--- |
| BigLust lineart | 25 步、CFG 5、`0.65 / end 0.55`、反色 | 338.2 s（含首载 208.1 s + ProMax 56 s） | 20,340 MiB | 双人支撑姿势保留；膝/肘圆环基本消失；但人物变成扁平插画，头部被解释成帽子/头盔，无真人脸 |
| BigLust lineart | 同上，`0.70 / end 0.75`、反色 | 58.5 s | 20,340 MiB | 同风格；更强/更晚的控制没有把插画拉回写实 |
| BigLust scribble | `0.65 / end 0.55`、反色 | 56.5 s | 20,340 MiB | 姿势保留，边缘更松，仍是扁平插画 |
| BigLust scribble | `0.70 / end 0.75`、反色 | 56.6 s | 20,340 MiB | 与上一档接近 |
| BigLust lineart | `0.65 / end 0.55`、**原图黑线白底** | 52.7 s | 20,340 MiB | **真人男性面部/短发、女性头发/肤质/运动服和自然光影恢复**；双人姿势保留；但腿部/手臂外沿有白底线稿光晕，胯部有白色竖带 |
| BigLust 无控制基线 | 25 步、CFG 5 | 40.3 s | 20,340 MiB | 正常写实双人构图，但与参考姿势无关，确认控制字段真实生效 |

`from_pipe` 检查 `unet/vae/text_encoder/text_encoder_2` 全部为同一对象；Worker 日志记录 `control mode=3/2`、`strength`/`end` 与请求一致，无未知类型或静默忽略。

**CPU offload 实测。** 同容器切 `--cpu-offload on` 后重新加载底座：`enable_model_cpu_offload()` 成功，lineart `0.65/0.55` 墙钟 532.1 s（含加载；采样 190 s），峰值 **16,092 MiB**；scribble 159.3 s、峰值 16,092 MiB；无控制基线 99.2 s、峰值 10,806 MiB。**没有出现 `cpu vs cuda` 设备不匹配报错**；offload 与 resident 三组同参图 SHA-256 **完全一致**，说明设备路径没有改变数值结果。

**显存释放。** 常驻进程退出后 GPU 14 MiB；offload 进程退出后 GPU 14 MiB；显存回收采样为 `allocated 8.12 MiB / reserved 20 MiB`，`STATE.control_pipe/controlnet` 已清空。最终清理时实例列表为空，实例已确认缺席。

**关键质量结论（极性缺陷）。** 对 Diffusers/ProMax 而言，**自动反色后的“白线黑底”是错误分布**：它会让 BigLust 走扁平插画并把头部变成帽状；**原始“黑线白底”才恢复真人肤质、头发、服装和光影**，但会留下白底线稿光晕/竖带。当前 Worker 只把 `control.invert` 写入元数据，并未在解码后真正反转。本轮夹具为对齐当前 Worker 的 no-op 行为，发送 `invert:false` 但控制图已反色；UI 正常路径会发送 `invert:true`。因此产品侧需要二选一：
1. Worker 在 `decode_control_image` 后按 `control.invert === true` 反转回黑线白底，Host 继续发送 UI 已经反色的图；
2. 或 Host 对云端 Diffusers 后端发送原图，不再复用本地 sd.cpp 的自动反色结果。
本地 `sd-server` 仍需要黑底白线，所以不能简单地把全局自动反色删掉；应按后端区分极性，或在 Worker 统一还原为标准黑线白底。

**本轮测试夹具修复（均已在 `.tmp` 脚本中验证）。** 生成函数原先硬编码 `lineart`，scribble 实际从未跑过；推理超时 300 s 对首载（import 55 s + 底座 208 s + ProMax 56 s）不够，已调到 900 s；`nvidia-smi` 每 0.5 s 轮询会在 CUDA 初始化时挂起，已降为 5 s 并容错；探针原先 patch 顶层 `daemon` 而 Worker 使用 `worker.daemon`，已改为 patch 同一模块；受控任务解码后 `job.control` 会被清空，探针误在 `finally` 里释放整条管线，已改为在任务开始时锁定 `controlled`；`HF_HUB_OFFLINE=1` 会阻止 ProMax revision 解析，已移除。offload 进程退出等待已在最终脚本中改为 SIGKILL 后继续采样；最终两次退出均成功回收。WAI 单文件 curl 600 s 上限也已在同一容器内调至 1800 s，并成功续传。

**清理与费用。** 实例 `64044769` 运行 136.0 分钟，GPU 名义 `$0.500`；另有一次日本节点 `64043544` 在 `GPU error, unable to start instance` 后 7.9 分钟取消，名义 `$0.033`。账户余额从 `$0.6822` 降到 `$0.2076`，**两实例合计实际扣减约 `$0.4746`**（含极少量存储/流量）。Vast `/v0/charges/` 的合法 `format=tree` 查询仍返回 HTTP 500，无法给出逐项官方账单；cleanup JSON、运行日志和出图在 `bench-results/controlnet-corrected-20261204/cloud-64044769/`。

#### 极性补丁与最终云端复测（2026-12-04，实例 64076715）

**补丁。** `worker/inference/reference_codec.py::decode_control_image()` 现在在 `mode in ("lineart", "scribble")` 且 `invert is True` 时执行一次 `ImageOps.invert`，把客户端已反色的白线黑底还原为标准黑线白底；`canny` 不参与反转，本地 `sd-server` 仍走自己的 bridge，不受影响。新增 `test/worker/test_controlnet_polarity.py` 覆盖 lineart/scribble 反转、invert=false 保持、canny 不反转、`_imagen_source_size` 保留；单测 **5/5**，相邻 `test_reference` 84/84、`test_reference_images` 36/36、`test_inference` 48/48 全过。真实控制图回归：反转后与原图逐像素 `mean=0.0 / max=0`，canny 反转前后也完全一致。

**BigLust 最终实测（25 步 / CFG 5，`invert=true`）。**

| 输出 | 参数 | 墙钟耗时 | 采样 | 峰值显存 | 观察 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| BigLust lineart | `0.65 / end 0.55` | 354.1 s（首载） | 57.4 s | 20,341 MiB | 真人男性面部/短发、女性头发/肤质/运动服和光影恢复；双人姿势保留；**腿部/手臂外沿仍有白线光晕，胯部白色竖带仍在** |
| BigLust lineart | `0.70 / end 0.75` | 53.5 s | 46.4 s | 20,341 MiB | 与上一档接近；更晚/更强的控制没有消除光晕，姿势略更硬 |
| BigLust 无控制基线 | 25 步 / CFG 5 | 42.0 s | 31.2 s | 20,341 MiB | 正常写实构图，确认控制字段生效 |

**结论：`control_guidance_end` 提前到 0.55 不能消除白线光晕。** 0.55 与 0.75 两张都保留了明显的白色轮廓/竖带；极性补丁解决的是“扁平插画/帽状头”，不是白底残留。光晕更像来自控制图白色填充/白色背景被模型当作轮廓，而不是控制持续时间；后续若要彻底去除，需要在预处理阶段输出“纯边缘、无白色填充”的线稿，或改用 Canny / 两段式方案 B。

**WAI 最终实测（26 步 / CFG 6，offload）。** WAI 13.8 GB 首次单文件 curl 600 秒上限不够，调至 1800 秒后在同容器续传完成，未重下 BigLust。

| 输出 | 参数 | 墙钟耗时 | 峰值显存 | 观察 |
| :--- | :--- | :---: | :---: | :--- |
| WAI lineart | `0.65 / end 0.55` | 719.1 s（首载 271.6 s + ProMax + 采样 191.9 s） | 16,095 MiB | 二次元人物、双人支撑姿势保留；画面干净，无明显白线光晕 |
| WAI lineart | `0.70 / end 0.75` | 142.9 s | 16,093 MiB | 同风格；姿势略更硬，仍无白边 |

**保险丝误停与恢复（测试夹具事故）。** 本轮精简终验在 WAI 加载阶段被 65 分钟自动停机保险丝误停；BigLust 三张已落盘、WAI 13.8 GB 权重在磁盘保留。随后**重启同一实例**并原地续跑，未重建容器、未重下权重；WAI 两张与最终报告完整。该保险丝是为防跑飞设置的测试夹具，不是产品逻辑；后续不再用它中断验收。

**本轮清理与费用。** 实例 `64076715` 运行 102.5 分钟，GPU 名义 `$0.377`；实例已确认缺席，账户活动实例为空。账户余额因信用卡充值变化，不能作为本轮实际消耗的可靠差值；Vast charges API 仍无法给出逐项官方账单。

最终对照图：`bench-results/controlnet-corrected-20261204/contact-sheet-final.png`；BigLust 报告在 `cloud-64076715/results/report.json`，WAI 报告在 `cloud-64076715/report-wai.json`。

**阶段验收状态（2026-12-04，最终）：**

| 验收项 | 状态 | 证据 / 边界 |
| :--- | :---: | :--- |
| 本地 `sd-server 95bb623` 加载 ProMax，`control_type=lineart/scribble/canny` 生效 | **PASS** | 863/863 tensors、2398.31 MiB；请求级 mode 均完成出图，无未知类型或静默忽略 |
| 本地 Lustify DMD2 6 步真人 Prompt A/B | **PARTIAL** | lineart 119.5 s / scribble 109.4 s；真人材质改善，但膝/肘圆环与头肩布局仍有偏差 |
| 云端 Diffusers `from_pipe` 常驻推理 | **PASS** | 共享组件同一对象；BigLust 25 步首图 338.2 s，后续 52–58 s，峰值 20,340 MiB |
| 云端 `cpuOffload` 推理无设备不匹配 | **PASS** | lineart 532.1 s、峰值 16,092 MiB；无 `cpu vs cuda`；与 resident 同参图 SHA-256 完全一致 |
| 极性补丁与单测 | **PASS** | `decode_control_image` 按 mode/invert 还原；新测 5/5，相邻 84/36/48 全过；真实图 mean=0 / max=0 |
| 云端显存释放 | **PASS** | BigLust 退出后 GPU 14 MiB；WAI 退出后最终 11 MiB（退出瞬间 643 MiB）；`control_pipe/controlnet` 已清空 |
| BigLust 画质与参数标定 | **PARTIAL** | 真人面部/头发/服装恢复；白线光晕在 `end 0.55` 与 `0.75` 均存在；提前结束不能消除 |
| WAI 26 步 / CFG 6 实机 | **PASS** | 2 张 lineart，峰值 16,095 / 16,093 MiB；二次元画面干净，无明显白边；offload 无设备不匹配 |

#### Phase 1 收口结论（2026-12-05）

**结论：按“工程链路收口”关闭 Phase 1；不按“画质全部达标”关闭。** 双端契约、ProMax 加载、`from_pipe`、resident/offload、显存释放、极性补丁与 BigLust/WAI 实机均已闭环，足以支撑产品接入。以下画质项作为**已知限制**转 Phase 2，不作为 Phase 1 阻塞项：

- BigLust：真人面部/头发/服装恢复，但白线光晕在 `end 0.55` 与 `0.75` 均存在；`control_guidance_end` 提前不能消除，需边缘-only 预处理或方案 B。
- Lustify DMD2 6 步：真人材质改善，但膝/肘圆环仍会变成肤色或衣服痕迹。
- WAI：26 步 / CFG 6 整体干净、无白边，女性面部仍有二次元夸张/局部畸形。

如果“完全无白底线稿感”被定义为 Phase 1 硬性 DoD，则 BigLust 仍应保持 PARTIAL；本收口不把它写成 PASS。Phase 2 已确定采用方案 B（原生参考图 → SDXL img2img），后续单开任务推进。

#### 提示词及步数校验结果

租云前的 preflight 使用 Worker 当前 `worker/contract.json` 校验 BigLust 25 步 / CFG 5、WAI 26 步 / CFG 6 及四组 ControlNet 参数（lineart / scribble × `0.65/0.55`、`0.70/0.75`），全部通过；并断言正向 Prompt 不含 `mannequin / doll / joint`。该结果只说明请求符合当前契约；最终实机执行与画质见上一节。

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

### 4.1 双人交叠人偶图的 Phase 2 选型评估（2026-12-04）

> 结论先行：**本轮的“人偶线稿 → 真人”问题，优先级最高的不是 Depth/OpenPose，而是先用现有原生参考图模型把人偶图重绘成去圆环的真人/二次元底图，再接力 SDXL img2img。** Depth/OpenPose 更适合“真人照片 → 姿势/空间条件”，不适合直接消除人偶关节语义。

| 方案 | 对双人交叠人偶图的适配 | 代价 / 风险 | 工程结论 |
| :--- | :--- | :--- | :--- |
| **A1 Depth Anything V2 Small ONNX** | 深度图天然忽略关节圆圈/十字线，只保留前后体积；双人交叠时前后关系通常可保留。但两个人贴得很近时深度会融成一个体积，左右腿/手臂归属容易丢失。 | ONNX 约 50 MB 级，CPU/GPU 预处理约几十毫秒；需要新增 `depth` 模式、归一化与后端打包；对“精确双人姿势”提升有限。 | **可作为 Phase 2 的低风险补充**，优先用于“空间层次/前后关系”而非精确骨架。 |
| **A2 DWPose ONNX** | 能提取关键点并过滤线稿圆环，适合真人照片的骨架迁移；但双人交叠时容易 ID 互换、左右肢错配，需要多人解析和骨架渲染，错误会直接放大到 ControlNet。 | 模型与依赖更大（百 MB 级），预处理百毫秒级；双人遮挡鲁棒性和调参成本最高。 | **不建议作为人偶图首选**；只在“真人照片 → 骨架”需求明确时再做。 |
| **B 现有 FLUX.2 Klein / Qwen-Image 2.1 原生参考图 → SDXL img2img `0.55~0.65`** | 直接把“人偶图”当参考，让原生参考模型重绘为真人/二次元底图，天然去掉关节圆圈；再用 SDXL img2img 换画风。双人关系由参考模型理解，不依赖骨架解析。 | 两段式：第一段 20–60 s、第二段 40–60 s；需要两次模型加载/显存切换；但全部是已有能力，零新权重、零 ONNX 打包。 | **推荐优先做**；最小改造是加一个“两段式去人偶”工作流预设，而不是新增预处理器。 |

**推荐落地顺序：**
1. **先修云端极性**（Worker 按 `control.invert` 还原黑线白底，或 Host 对 Diffusers 后端发送原图），再用白底原图复测 `0.65/0.55` 与 `0.70/0.75`，确认白线光晕是否随 `end` 提前而消失。
2. **Phase 2 先做方案 B**：用现有 FLUX.2 Klein/Qwen-Image 参考图生成“去圆环真人底图”，再 SDXL img2img `0.55~0.65`；不新增模型资产，只增加工作流编排和进度/失败提示。
3. 若仍需要“真人照片直接提姿势”，再评估 **Depth Anything V2 Small**；DWPose 放到最后，除非多人遮挡鲁棒性有明确验收数据。

### 4.2 Stage 1 实机横评与人工审图复核（2026-12-05）

Stage 1 已与 `MODERN_NSFW_DIT_RESEARCH_PLAN.md` 合并，在**同一台** Vast RTX 4090 24 GB 实例上完成；实例已销毁，账户无活动实例。完整数据与同屏对照图见 [`bench-results/modern-nsfw-dit-20261204/summary.json`](../bench-results/modern-nsfw-dit-20261204/summary.json) 与 [`contact-sheet.png`](../bench-results/modern-nsfw-dit-20261204/contact-sheet.png)。

| 路线 | 首段 | 二段 | 人工审图复核结论 |
| --- | --- | --- | --- |
| Phase 1 `lineart` | 人偶草图 → BigLust + ProMax `lineart` | — | 真人材质恢复，但白线光晕与白色竖带在 `end 0.55/0.75` 均存在；不通过 |
| 方案 B 官方原版 | 官方 FLUX.2 Klein 9B，无自定义 TE/LoRA | BigLust img2img `0.55` | 无硬拒答/强制穿衣，但**俯视对称双人姿势坍缩为普通侧面抱姿**，姿势保真度不通过 |
| 方案 B C-F9D / C-F9B | Distilled/Base 9B + Huihui TE + 0x7 | BigLust img2img `0.55` | 写实肤质与光影最佳，但**同样把原图俯视对称姿势改成了侧面抱姿**；适合自由生图/宽松语义参考，**不适合精准控姿势** |
| 方案 B C-Q21T | Qwen 2.1 Base + Omni + Turbo8（8 步） | BigLust img2img `0.55` | 紧贴轮廓，但下方倒立人偶头残留成带十字线假头且旁生第二女头（双头畸形）并留白边；不可用 |
| **Phase 2A `depth`（胜出）** | **深度图 → BigLust + ProMax `depth`（`control_mode=1`）** | **—** | **唯一同时做到“姿势 1:1 精准还原 + 彻底消除白边光晕与关节圆环 + 单段 10.8 s 出图”的路线**；零新增大模型权重、零 gated/许可冲突；仅双脚踝处偏暗呈短袜状，可通过 Prompt（如 `bare feet`）或轻微重绘改善 |

**最终拍板决策（2026-12-05，替代旧版方案 B 立项）**：
- **精准控姿势主线**：放弃两段式 FLUX 9B / Qwen 2.1 方案 B，**立即推进 Phase 2A——在现有 SDXL ControlNet Union ProMax 上开放 `depth` 模式（`control_mode=1`）**，先打通直传深度图（适配 DesignDoll / Blender / PoseMyArt 等 3D 摆姿软件导出），后续再按需在 Phase 2B 评估轻量 Depth Anything V2 Small ONNX（~50 MB）自动估深。
- **现代 DiT（FLUX 9B Uncensored）定位**：与“精准控姿势”解耦，留作未来“自由构图 / 宽松语义参考”需求单独评估，不背负 `0x7` 许可冲突包袱。

---

### 4.3 Phase 2A：`depth` 模式实施规划（直传深度图全栈打通）

> **本期范围**：复用 Phase 1 已有 ProMax 权重（`xinsir/controlnet-union-sdxl-1.0`），全栈开放 `depth` 模式。**本期不引入 ONNX 自动估深依赖、不修改 `lineart`/`scribble`/`canny` 现有行为、不租用云端 GPU**（云端 `control_mode=1` 已在 Stage 1 RTX 4090 完成真实出图验证）。

#### 4.3.1 两条关键技术红线
1. **深度图灰度与极性约定（前端严禁二值化）**：
   - ProMax `depth`（`control_mode=1`）遵循 MiDaS 标准：**白近黑远，连续 0–255 灰阶**。
   - `web/logic/control.js` 严禁复用带阈值截断的 `lineArtPixels()`；需新增 `depthPixels(source, width, height, { invert })`，保留完整连续灰阶。默认 `invert = false`、`autoInvert = false`（不做白底自动反色），仅当用户手动勾选反相时输出 `255 - gray`（适配黑近白远 Z-buffer 导出图）。
2. **云端 Worker 严禁二次反转**：
   - `worker/inference/reference_codec.py` 的 `decode_control_image()` 保持只对 `mode in ("lineart", "scribble") and invert is True` 执行 `ImageOps.invert`；
   - `mode == "depth"` 在前端已产出最终的“白近黑远”像素，云端与本地均**按原像素直传**，无论 `control.invert` 为 `true` 或 `false` 都不再二次反转。

#### 4.3.2 本机 `sd-server`（`master-1173-95bb623`）前置核验
- 动手改代码前，先用仓库托管引擎 `.aigc-studio-data/runtime/local-gpu/engine-vulkan/sd-server.exe`（`95bb623`）+ `bench-results/modern-nsfw-dit-20261204/inputs/two-dolls-depth.webp` 做 1 次 smoke test，核实 `img_gen` 对 `control_type: "depth"` 的真实识别与生效情况（检查日志无 unknown control_type 警告或静默回退）；若需其他别名或本机暂不支持，按实测结果明确处理，绝不静默降级。

#### 4.3.3 逐文件改动清单
- **契约与资产**：
  - `shared/contract.js`（`LIMITS.control`）：`modes` 追加 `'depth'`，`localTypes.depth = 'depth'`（以 4.3.2 实测为准），`modesIndex.depth = 1`；
  - `worker/contract.json`：同步更新 `control.modes`、`control.localTypes`、`control.modesIndex`；
  - `models/biglust-v16/spec.json`、`models/lustify-endgame-dmd2/spec.json`、`models/realvisxl-lightning/spec.json`、`models/wai-nsfw-illustrious/spec.json`：`controlNetModes` 追加 `"depth"`，执行 `node tools/build-assets.mjs` 重新生成 `shared/models*.generated.js`；
  - `shared/recipes.js`：补齐 `depth` 模式校验与配方复现。
- **云端 Worker**：
  - `worker/inference/reference_codec.py`：`parse_control_spec()` 放行 `depth`；`decode_control_image()` 确认 `depth` 不触发 `ImageOps.invert`；
  - `worker/daemon.py` / `worker/jobs/`：确认 `modesIndex["depth"] == 1` 与 `meta.json` 记录正常。
- **本机 GPU 与校验**：
  - `server/local-gpu/bridge.js`：确认 `controlType` 从 `LIMITS.control.localTypes[mode]` 透传 `depth`；
  - `server/jobs/validator.js`：确认 `depth` 通过契约校验。
- **前端 Studio UI**：
  - `web/logic/control.js`：`CONTROL_MODES` 追加 `'depth'`，新增 `depthPixels()` 并在 `renderControlImage()` 中分支处理；
  - `web/studio/rail/ControlSection.jsx`：`MODE_KEYS` 新增 `depth`，切到 `depth` 时默认 `invert = false`、保留手动反相开关（提示“默认白近黑远；黑近白远可反相”）；
  - `web/studio/workshop/WorkshopParams.jsx`、`web/dict/zh.js`、`web/dict/en.js`：补齐 `深度图` / `Depth` 标签与提示。

#### 4.3.4 Phase 2A 验收清单
1. **Python 单测**：在 `test/worker/test_controlnet_polarity.py` 新增 `depth` 校验与不反转断言（`invert=False` 与 `invert=True` 均逐像素保持原图、`modesIndex["depth"] == 1`），运行 `python -m unittest discover -s test/worker -q` 全通过。
2. **Node / 前端测试**：补充 `depthPixels` 单测（连续灰阶未被二值化、`invert=true` 精确 `255 - gray`、`autoInvert=false`）；跑通 `check-variants`、`check-runtime-plans`、`local-gpu-runtime`、`local-gpu-variants` 及前端构建检查。
3. **本机真机验收（零云端费用）**：用本机已有 SDXL 模型 + `two-dolls-depth.webp` 走 Host 真实链路提交 1 次 `mode="depth"` 出图，核验 `meta.json` 与成品图，收口更新本文档与 `CHANGELOG.md`。

#### 4.3.5 Phase 2A 实施与验收结果（2026-12-05 已完成）

**结论：`depth` 全栈打通，本机真实链路出图验收通过；零云端费用、零新增模型权重、零 ONNX 依赖。**

**① 本机引擎前置核验（4.3.2，`95bb623`）**

- 引擎二进制内包含 `this ControlNet is a union model and needs a control type (openpose, depth, scribble, canny, normal, segment…)` 与 `control type '%s' is not supported by this ControlNet Union` 两段诊断文案，启动日志报 `controlnet union: num_control_types = 8, num_fusion_layers = 1`、`ControlNet weights: 2398.31 MiB`、`863/863 tensors`。
- 直接对 `img_gen` 提交 `control_type: "depth"`（RealVisXL Q4_K，768×1024，6 步 / CFG 1.5，`control_strength=0.65`）：出图 72.9 s，无任何 `unknown control_type` / `ignored` / 回退警告；引擎生成的 `generation_info` 明确写出 `controlnet::apply(positive, control_model, control_pixels, strength = control_strength, type = "depth")`。同 seed 无控制基线 60.8 s，两图 MAE 46.194、`>30` 像素占 73.78%，证明控制字段真实生效而非静默忽略。产物与日志：`bench-results/depth-local-20261205/{depth-s065,baseline}.png`、`smoke.json`、`sd-server.log`。
- 复核：未发现需要别名（`depthmap` 等）或本机不支持的情况，`localTypes.depth = 'depth'` 直接可用。

**② 全栈改动落地（4.3.3）**

- 契约：`shared/contract.js` 的 `LIMITS.control.modes` / `localTypes` / `modesIndex` 追加 `depth`（索引 `1`）；`worker/contract.json` 由 `node tools/gen-contract-json.mjs` 同步重生成（含 mock `test/mock-daemon.py`）。
- 模型：四个 SDXL 预设 `controlNetModes` 追加 `depth`，`node tools/build-assets.mjs` 重生成 `models*.generated.js`。
- 配方：`shared/recipes.js` 新增 `CONTROL_MODE_RECIPES`（四模式的极性 / 自动反色 / 推荐底座）与 `validateControlModes()`、`controlModeRecipeOf()`，把「深度必须白近黑远、不得自动反相」写成可执行自检。
- 云端：`worker/inference/reference_codec.py` 的 `parse_control_spec()` 放行 `depth`；`decode_control_image()` 仅在 `mode in ("lineart","scribble") and invert is True` 时反转，`depth` 无论 `invert` 真假都原像素直传。
- 本机：`server/local-gpu/bridge.js` 通过 `localTypes[mode]` 透传 `control_type=depth`；`server/jobs/validator.js` 的 `normalizeControl()` 直接接受 `depth`（契约驱动，无需硬编码）。
- 前端：`web/logic/control.js` 的 `CONTROL_MODES` 追加 `depth`，新增 `depthPixels()`（BT.601 灰度、连续 0–255、`invert` 时精确 `255-gray`、不改源像素）与 `controlAutoInvertAllowed()`；`renderControlImage()` 对 `depth` 走独立分支，绝不经过 `lineArtPixels()` 的阈值压噪。
- UI：`web/studio/rail/ControlSection.jsx` 新增「深度图」模式，切到 `depth` 时 `invert=false`、保留手动反相开关（文案改为「反相（近黑远白）」）；`web/studio/workshop/WorkshopParams.jsx` + `Workshop.jsx` + `useStudioForm.js` + `useStudio.js` 新增「作为姿势深度控图」：把工坊已算好的 `0=近 / 1=远` 深度场经 `pixelsFromDepth()` 转成「白近黑远」连续灰阶 PNG，直接写入结构控制槽并回到创作台；当前预设不支持时自动切到第一个声明 `depth` 的 SDXL 预设。中英文字典同步补齐。

**③ 回归与测试**

| 套件 | 结果 |
| :--- | :--- |
| Worker（`python -m unittest discover -s test/worker -q`） | **825/825 通过**；`test_controlnet_polarity.py` 9/9（新增 `depth` 契约索引、`parse_control_spec` 放行、`invert=False/True` 均逐像素不变） |
| 契约 / 资产 | `tools/build-assets.mjs --check`、`gen-contract-json.mjs --check` 一致；`check-contract.mjs` **15/15** |
| Node 全量（`node test/run-all.mjs`） | **116/116 步全部通过**（含 `check-variants` 21/21、`check-runtime-plans` 20/20、`local-gpu-runtime` 全部通过、`local-gpu-variants`、`check-client-workshop` 56/56、`agent-batch` 23/23、`jobs-upgrade` 17/17） |
| 前端 / 官网构建 | `npm run build`（Vite + 官网 Astro）通过；仅有既有的 chunk 体积与 `import.meta` CJS 警告 |
| `depthPixels` 新增单测 | 连续灰阶未二值化、`invert=true` 精确 `255-gray`、源像素不被改写、`depth/canny` 禁止自动反色 —— 4/4 通过（并入 `check-client-depth-fx.mjs` 19/19） |
| 桥 / Host 校验新增断言 | `control_type=depth` 原样透传、`invert` 仅元数据不改字节、未挂权重 / 非 SDXL 明确拒绝；`normalizeControl` 放行 `depth`、拒绝未知模式与非法 `invert` |

**④ 本机真实链路出图验收（4.3.4-3，零云端费用）**

- 独立测试数据目录 + 独立 Host（端口 59359，不触碰用户正在运行的应用）→ `POST /api/generate`（`provider=local-gpu`、`presetId=realvisxl-lightning`、`variantId=local-q8`、768×1024、5 步 / CFG 1.5、`control={mode:"depth", strength:0.65, end:0.75, invert:false}`）→ Host 自动按需挂载 `--control-net` 的 ProMax 并重启 `sd-server` → 采样完成。
- 结果：任务 `j_ea011e9a` 状态 `done`，墙钟 262.5 s（含 Q8 权重加载与 ProMax 挂载），产物 `outputs/20261205-172934-j_ea011e9a/01.png`（768×1024，1.49 MB）。`meta.json` 的 `provider=local-gpu`、`variantId=local-q8`、`params.control` 与顶层 `control` 均完整记录 `{mode:"depth", strength:0.65, end:0.75, invert:false}`，可复现。
- 画质：双人交叠姿势 1:1 还原（站立者支撑仰卧者的体位、四肢归属与前后关系都正确），真人肤质 / 头发 / 衣物自然，**无白线光晕、无关节圆环、无白底残留**，与 4.2 节 Stage 1 云端 4090 的 `depth` 结论一致。仅双脚踝处略暗呈短袜状，可用 Prompt（`bare feet`）或轻微重绘改善。

**⑤ 已知边界**

- 本机 UMA 核显（AMD Radeon 880M）上 Q8 SDXL + ProMax 的单张 depth 出图约 4 分钟；这是本机硬件表现，不代表独显 CUDA。
- 工坊交接目前把整张深度场按 `control.maxEdge`（1536）以内直接导出；超出部分沿用既有控制图长边限制，不做额外裁剪。
- 自动估深（Depth Anything V2 Small ONNX）仍属 Phase 2B，本轮未引入；当前 `depth` 面向 3D 摆姿软件导出的深度图。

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
