# 高分辨率生图、画幅/档位解耦与显存优化调研及实施规划

> 日期：2026-12-04
> 状态：官方资料复核完成；尺寸能力契约、画幅/档位解耦、高分 VAE/权重显存保护、两阶段 Hires Fix 与分块精修已落地；2K 原生直出上限仍待真机证据
> 关联文档：[`ROADMAP.md`](../ROADMAP.md)、[`SPEC.md`](../SPEC.md)、[`MODEL_TIERS_AND_RUNTIME_PLANS.md`](MODEL_TIERS_AND_RUNTIME_PLANS.md)、[`LOCAL_GPU_VULKAN_PLAN.md`](LOCAL_GPU_VULKAN_PLAN.md)

---

## 1. 背景与现状诊断

当前工作台生图尺寸存在四处结构性瓶颈：

1. **画幅预设写死在 ~1MP 档位**：`web/studio/presets.js` 的 `RATIO_SPECS` 固定为 `1:1 (1024×1024)`、`16:9 (1280×720)`、`9:16 (720×1280)`、`4:3 (1152×864)`、`3:4 (864×1152)`。点击比例按钮直接覆盖宽高，缺少独立的「清晰度/尺寸档位」控制，且缺少常用的 `3:2`、`2:3`、`21:9` 画幅。
2. **改造前全局契约硬上限为 1536px**：当前全局绝对边界已扩到 `256 ~ 3072`、总像素 `4,227,072`；逐模型原生 `sizeRange` 与生成阶段 `executionSizeRange` 再取交集，避免 UI 开放运行方案不支持的范围。
3. **模型原生边界与执行方案边界需要分层**：15 款模型现已记录原生 `sizeRange`；FLUX.3、Krea、MOSS 等固定运行方案则生成更窄的 `executionSizeRange`，并同步到 UI、Host、本机 bridge 与 Worker。
4. **高分显存保护已接入基线**：
   - 远端 Diffusers 对实际目标管线执行 `>1.2MP` 时幂等启用 VAE tiling + slicing；多图保持逐张 batch=1，并在图片间释放 CUDA 分配器缓存；
   - 本地 `sd-server` 首次收到 `>1.2MP` 请求时串行重启并追加一次 `--clip-on-cpu`，同时强制本次请求开启 VAE tiling；该模式在本机服务生命周期内保持，避免低/高分反复重载；
   - 已引入 **两阶段高清修复（Hires Fix / Tiled Hires Fix）**：先在约 1K 稳定构图，再以 Lanczos 桥接、低强度 Img2Img 和 1024px/128px overlap 的羽化分块补充语义纹理；现有 Real-ESRGAN 2× 仍作为零重绘的极速路径独立保留。

---

## 2. 全仓现有模型原生分辨率硬上限盘点

### 2.0 本轮官方资料复核与口径

本轮先查阅上游模型卡、厂商文档与 Diffusers 文档，再检查仓库当前契约；“分辨率”不再混用单边像素、MP、训练推荐档和平台 API 限制：

| 证据 | 上游公开口径 | 本计划采用方式 |
| :--- | :--- | :--- |
| [Qwen-Image-2.1 模型卡](https://huggingface.co/Qwen/Qwen-Image-2.1) | 原生 2K；示例画幅含 `2752×1536` | 按官方各画幅输出尺寸记录，不能把长边 2752 解释为 `2752²` 或统一长边上限 |
| [MOSS-Image 用户指南](https://github.com/OpenMOSS/MOSS-Image/blob/main/USERGUIDE.md) | 推荐 1M、1.5M、2M 像素；可外推约 0.25M 至 4M | 将 4MP 记为外推范围，不表述为所有画幅均保证稳定 |
| [FLUX.2 官方页面](https://bfl.ai/models/flux-2) / [API 价格与限制](https://bfl.ai/pricing?category=flux.2) | 输出上限 4MP | 上限是面积约束；本地权重运行仍需单独实测显存与稳定性 |
| [Z-Image API 参考](https://docs.modelstudio.console.aliyun.com/en/model-studio/z-image-api-reference) | API 接受 `512×512` 至 `2048×2048` | 这是托管 API 的请求边界，不能直接推导成本地 Diffusers 的显存预算 |
| [Krea 2 官方推理仓库](https://github.com/krea-ai/krea-2) | 开源推理描述为约 1K 至 2K | 作为待真机验证的候选范围；当前仓库后端资产上限优先于此宣传范围 |
| [Sana 模型 Zoo](https://nvlabs.github.io/Sana/docs/model_zoo/) | Sana-Sprint-1.6B 权重是 `1024px` 版本 | 只开放 1K 原生档；更大输出走超分/二阶段方案验证 |
| [Diffusers SDXL 文档](https://huggingface.co/docs/diffusers/main/api/pipelines/stable_diffusion/stable_diffusion_xl) | 多数 SDXL checkpoint 最适合 `1024×1024` | 不把“可接受更大输入”误作“高分仍保持训练分布画质” |
| [OpenAI Images API](https://platform.openai.com/docs/api-reference/images/create) | GPT Image 标准枚举含 `1536×1024` / `1024×1536`；DALL·E 3 保留 `1792×1024` / `1024×1792` | 云端预设按最大标准输出声明 `sizeRange`，调用前再按比例映射回固定枚举 |
| [Diffusers 显存优化文档](https://huggingface.co/docs/diffusers/main/optimization/memory) | VAE slicing 按 batch 切分，tiling 将空间解码分块；tiling 可能产生 tile 差异 | 动态策略只对实际有对应 hook 的 pipeline 启用，并用输出接缝/耗时回归验收 |

官方边界、模型训练/推荐分辨率、仓库特定 loader 支持和某张 GPU 的实测结果属于四类不同证据。表中“安全上限”因此是产品门控建议，不承诺任意硬件、任意画幅或所有推理后端均达到相同质量与显存表现。当前全局绝对边界已为 `256~3072`、`4,227,072` 像素，但每个模型仍通过 `sizeRange` 收窄，Host、本机 bridge 与 Worker 也会再次校验；全局边界只负责语义合法性和资源上限。契约与 Worker 已预留 `8 / 16 / 32` 步长，但具体模型采用哪一种仍须按实际 loader 与真机桶对齐证据逐个核验。

结合各模型架构训练桶、官方技术文档及本项目已有实测，全仓 15 款开源模型 + 商业云端 API 的分辨率边界如下：

### 2.1 开源模型（`models/*/spec.json`）

| 模型 ID | 架构 / 家族 | 对齐步长 | 原生甜点（最稳） | 原生安全上限（推荐开放） | 架构硬上限 / 备注 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`flux3-klein`** | FLUX.3 5.6B DiT | `16` | 1K (`1024²`) ~ 1.5K (`1440²`) | **2K (`2048²` / ~4MP)** | 架构最高支持 4K (16MP)，参考编辑限 4MP；自部署建议 2K 封顶以控耗时 |
| **`flux2-klein-4b`** / **`9b`** | FLUX.2 DiT | `16` | 1K ~ 1.5K (~2MP) | **2K (`2048²` / ~4MP)** | BFL 官方硬上限 4MP (`2048×2048`)，官方推荐甜点 `≤ 2MP`（如 `1408²` / `1920×1088`） |
| **`qwen-image-2.1`** | Qwen 7B DiT | `16` | 1K ~ 1.5K (`1328²` / `1664×928`) | **2K (`2048²` / ~4MP)** | 原生 2K 桶训练，长宽比最高覆盖 `~2528` / `2752×1536` |
| **`z-image-turbo`** | S3-DiT 6B | `16` | 1K ~ 1.5K | **2K (`2048²` / ~4MP)** | 原生支持 2048×2048（24GB 卡常见配置，ModelScope 托管亦开放 `maxEdge: 2048`） |
| **`moss-image`** | MOSS DiT | `16` | 1K ~ 1.5K (1~2MP) | **2K (`2048²` / ~4MP)** | 官方文档明确支持外推至 4MP (`2048²` / `1536×2736`，16 对齐) |
| **`krea-2`** | Krea 2 DiT | `16` | 1K ~ 1.5K | **2K (`2048²` / ~4MP)** | 原生支持 2K；当前 `diffusers.json` 暂锁 `max: 1280`，需 2K 真机验收后放开 |
| **`anima-turbo-v1.1`** | Anima DiT | `16` | 1K (`1024²`) | **1.5K (`1536×1024` / ~1.6MP)** | 原生多桶训练至 1536px；直接拉 2048 易出现重复构图，2K 应走 Hires Fix |
| **`chroma1-hd`** | FLUX.1-schnell 派生 8.9B | `16` | 1K (`1024²`) | **1.25K~1.5K (`1280~1408`, ~1.6MP)** | 混合分辨率微调锚点在 1024~1152；超过 1.6MP 构图稳定性下降 |
| **`sana-sprint-1.6b`** | Linear DiT + 32× DC-AE | `32` *(通路已预留，现资产仍为 8，待真机桶对齐)* | 1K (`1024²`) | **1K (`1024²`)** *(原生 Sprint)* | Sprint 蒸馏权重针对 1024px 极速优化；超 1K 需走 2× 超分或 Hires Fix |
| **`sdxl-lightning`** / **`realvisxl-lightning`** / **`biglust-v16`** / **`lustify-endgame-dmd2`** / **`wai-nsfw-illustrious`** | SDXL UNet | `8` | 1K (~1MP: `1024²` / `1280×720` / `1152×864`) | **1K (~1.05MP，单边 `≤ 1344`)** | 典型 1MP 桶架构；直出 `1536²` / `2048²` 会严重触发**多头/双主体崩坏**，2K/4K 必须走 **Hires Fix 或 2× 超分** |

### 2.2 商业云端 API（`shared/image-providers.js`）

| 服务商 | 模型 | 平台硬上限 / 实际支持尺寸 | 备注 |
| :--- | :--- | :--- | :--- |
| **ModelScope** | `Z-Image-Turbo` / `Qwen-Image-Edit-2511` | `maxEdge: 2048` | 云端预设与全局绝对边界取交集，`2048` 已可进入执行层 |
| **ModelScope** | `Qwen-Image-2.1` / `2.1-Turbo` | `maxEdge: 1664` | 云端预设与全局绝对边界取交集，`1664` 已可进入执行层 |
| **ModelScope** | `FLUX.2-klein-4B` / `9B` | `maxEdge: 1024`（扩图 1536） | 平台托管配额硬上限 1024px，需保持门控 |
| **SiliconFlow** | `Qwen-Image` | 枚举档：`1328×1328`、`1664×928`、`1472×1140` 等 | `sizeVariants` 作为唯一枚举；UI 仅展示可映射画幅，队列先落真实像素再调用 |
| **SiliconFlow** | `FLUX.1` / `Kolors` | Kolors 为固定枚举；FLUX.1 暂按 `1024` 保守范围 | 已有枚举已结构化为 `sizeVariants`，FLUX 上游面积仍待专项校准 |
| **OpenAI** | `gpt-image-1` / `dall-e-3` | 固定枚举：`1024×1024`、`1536×1024` (GPT) / `1792×1024` (DALL·E 3) | UI 逐个展示真实枚举；队列在保存任务参数前规范化，`requested*` 字段保留用户原始画幅与档位供历史回填 |
| **fal.ai** | `FLUX.1` / `FLUX 1.1 Pro` | 当前请求适配器使用 `1024` 级枚举别名 | `sizeVariants` 已把像素语义与 `falImageSizeOf()` 对齐；后续若改用原生像素对象，再按官方上限放宽 |
| **Custom** | OpenAI 兼容聚合端点 | 视上游模型而定，建议开放至 `2048` | 解除 1536 硬截断 |

---

## 3. 画幅比例与尺寸档位解耦设计

将原本耦合的「画幅按钮 = 固定 1MP 像素」拆分为两个正交维度：**画幅比例（Aspect Ratio） × 清晰度档位（Resolution Tier）**。

### 3.1 扩展画幅比例集合（`RATIO_IDS`）

在现有 5 个比例基础上，补齐摄影与影视高频画幅，共 8 个（或按常用两行排列）：
- 保留：`1:1`、`16:9`、`9:16`、`4:3`、`3:4`
- 新增：`3:2`（全画幅摄影/海报）、`2:3`（竖版海报/封面）、`21:9`（电影宽银幕/横幅）

### 3.2 尺寸档位（按总像素面积 Megapixel 锚定 + 按模型 `sizeStep` 对齐）

现代 DiT 模型训练桶按 **总像素面积（MP）** 划分，而非按单边像素写死。设当前模型对齐步长为 $s \in \{8, 16, 32\}$，目标像素面积为 $A$，比例为 $r = w / h$，则：

$$
w = \text{round}\left(\frac{\sqrt{A \cdot r}}{s}\right) \cdot s, \qquad h = \text{round}\left(\frac{\sqrt{A / r}}{s}\right) \cdot s
$$

再按模型自身的 `maxEdge` / `maxPixels`（以及全局绝对边界 `3072px` / `4,227,072` 像素）等比钳制。按此公式，三档清晰度的典型像素对照（以 `step=16` 为例）：

| 档位 | 目标面积 | `1:1` | `16:9` | `4:3` | `3:2` | `21:9` | 适用模型与场景 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **标准 `1K`**（默认） | `~1.05 MP` | `1024×1024` | `1344×768` *(或 `1280×720`)* | `1152×864` | `1248×832` | `1536×640` | 全模型通用，草图抽卡、SDXL 最稳构图 |
| **高清 `1.5K`** | `~2.0 MP` | `1408×1408` | `1920×1088` | `1632×1216` | `1728×1152` | `2048×896` | **FLUX.2/3、Qwen、Z-Image、MOSS、Krea 的画质/速度最佳甜点** |
| **超清 `2K`** | `~3.8~4.19 MP` | `2048×2048` | `2048×1152` *(长边封顶 2048)* | `2048×1536` | `2048×1360` | `2048×896` | 精细排版、大场景、高显存卡或云端 2K 原生直出 |

> **关键设计原则**：
> 1. **切模型自动兜底不报错**：若用户停在 `2K` 切回 SDXL / ModelScope Klein（`maxEdge: 1024`），前端自动回落到该模型允许的最高安全档位并给出轻量提示（或提示启用 Hires Fix / 2× 超分），不静默出崩图；
> 2. **保留自定义宽高抽屉**：展开后可自由填像素，按当前模型的 `sizeStep`（8/16/32）和 `sizeRange` 实时校验；
> 3. **全局契约绝对边界**：`shared/contract.js` 中 `LIMITS.width.max` / `LIMITS.height.max` 为 `3072`，`LIMITS.size.maxPixels` 为 `4,227,072`；它们只定义系统能安全传递的绝对范围，逐模型 `sizeRange` 与推荐面积继续决定实际可选档位。

---

## 4. 现代高分辨率生图与显存优化技术调研

按显存占用与高分画质退化的第一性原理，将 2025–2026 年业界成熟方案分为 **三层防线**：

### 4.1 第一层：零画质损失的显存峰值削峰（立即可做）

| 技术方案 | 适用引擎 | 解决什么问题 | 本项目现状与改造点 |
| :--- | :--- | :--- | :--- |
| **动态分辨率触发 VAE Tiling + Slicing** | Diffusers (`worker/`) | 2K 像素空间 VAE 解码瞬间暴涨 4~8GB 显存 | 已接入：`W*H > 1.2MP` 时幂等启用 `enable_tiling()` + `enable_slicing()`；当前单图路径的空间峰值主要依赖 tiling，slicing 为未来 batch 路径预留 |
| **高分按需卸载文本编码器（`--clip-on-cpu`）** | `stable-diffusion.cpp` (`server/local-gpu/`) | CLIP/T5/Qwen-VL 编码器常驻占用 2~6GB 显存，挤压高分 DiT 激活值空间 | 已接入：首次 `>1.2MP` 时串行重启 `sd-server` 并追加一次兼容参数；固定二进制中它等价于 `--backend te=cpu` |
| **Group Offload + Layerwise Casting（FP8 存储 / BF16 计算）** | Diffusers (`worker/`) | 大模型权重 + 高分激活值双压爆 12G~16G 显存 | 现状已支持 `enable_group_offload`（block 级）；补充 `enable_layerwise_casting(storage_dtype=float8_e4m3fn, compute_dtype=bfloat16)`，与 group offload 叠加可压低 40%~50% 权重显存且跳过敏感归一化层保画质 |
| **高分强约束 Batch=1 与及时回收** | Host + Worker | 多张并行（`count > 1`）在 1.5K/2K 下显存线性倍增极易 OOM | 已接入：Host 每张独立提交，Worker `run_tasks()` 串行 batch=1，并在高分图片之间调用 `free_cuda_cache()` |

### 4.2 第二层：高分辨率防构图崩坏的采样调度保障

- **Flow-Matching Dynamic Shifting（动态时间步偏移）**：现代 Rectified Flow 模型（FLUX.2/3、Qwen-Image、Z-Image、MOSS）在分辨率从 `1024²` 拉到 `2048²` 时，潜空间 token 数翻 4 倍，若沿用固定低分 noise schedule 会出现构图发虚或网格伪影。必须核查各模型 loader 的 `FlowMatchEulerDiscreteScheduler` 是否保留上游 `use_dynamic_shifting=True`（按实际 `image_seq_len` 动态计算 `mu`），严禁被静态 `mu` 或 SD 调度器覆盖。

### 4.3 第三层：突破“模型原生上限 + 小显存上限”的两阶段架构（Hires Fix / Tiled Diffusion）

单靠压显存无法解决两件事：① SDXL/Anima/Chroma 的原生构图上限（强行直出 2K 必现双头/重复）；② DiT 直出 2K 的 $O(N^2)$ 耗时暴涨（8G~12G 本地卡甚至会卡死）。

业界公认最优解是 **两阶段高清修复（Hires Fix）+ 分块扩散（Tiled Diffusion）**：

1. **阶段 1（全局构图）**：在模型最稳的 `1K (~1MP)` 跑完文生图，锁定全局结构、人物比例与光影。
2. **阶段 2（高清精修）**：
   - **放大桥接**：先经现有 `realesrgan-x2plus`（或潜空间双三次/Lanczos 放大）升至目标 1.5K / 2K；
   - **低强度重绘（`strength = 0.30 ~ 0.45`）**：
     - **高显存卡 / 原生 2K 模型**：直接跑 2K Img2Img 少步精修（配合 Dynamic VAE Tiling），耗时远低于纯 2K 文生图；
     - **小显存卡 / 超大尺寸（2K~4K）**：启用 **Tiled Diffusion（分块重叠去噪，如 `1024×1024` 瓦片 + `128px` 重叠高斯融合，类 Ultimate SD Upscale / MultiDiffusion）**，让整个第二阶段的显存峰值**恒定在 1K 级别**，实现 **8GB 显存稳出 2K/4K 真高频细节**。

> **与现有纯超分（Real-ESRGAN 2×）的定位区分**：
> - **极速放大（现有 Upscale）**：1~2 秒出图、零语义漂移、只锐化边缘，适合对原图像素忠实度要求极高的快速导出；
> - **高清精修（Hires Fix / Tiled Hires）**：真正由扩散模型重绘高频纹理（毛发、布料、建筑细节），彻底解决 1024 放大发塑料感的问题。

---

## 5. 分阶段实施路线图（Roadmap）

整体拆为 **4 个可独立交付与验收的 Phase**，先解契约与显存止血，再上交互解耦，最后补齐两阶段高清修复：

### Phase 1：模型边界与显存策略先行，再按能力放开契约
- **契约与边界（`shared/contract.js` / `models/*/spec.json` / `shared/image-providers.js`）**：
  - 先为模型/提供商建立可选 `maxEdge`、`maxPixels`、`sizeStep` 与推荐面积元数据，并贯穿 UI、Host、Worker/本机桥接校验；缺少元数据时继续使用当前保守边界；
  - 基于每个后端的可验证能力逐项放开尺寸；只有所有接收端都能校验 `maxPixels` 后，才提高契约宽高硬上限。不同模型可分别采用 `2048` 长边、`4MP` 面积或固定档位，不能拿单一 `2048²` 作为统一能力；
  - 已按实际 loader 约束把 FLUX.2 4B/9B、Qwen-Image 2.1、Z-Image Turbo、Chroma1-HD 修正为 16px；SDXL 家族保持 8px。步长继续贯穿前端、Host、本机 bridge 与 Worker。
- **显存保护（`worker/` & `server/local-gpu/`）**：
  - 先确认生图管线目前是否调用 `worker/inference/quant_accel.py` 的策略：该模块现有计划类型/方法以视频命名，不能只在未接入的通用策略函数增加分辨率门控；应在实际生图执行入口传入请求面积并做能力检测；
  - VAE slicing 主要降低 batch 解码峰值，单张生成时不应假定它能降低空间尺寸带来的峰值；高分空间解码优先评估 tiling。仅对暴露受支持接口的 pipeline 启用，记录降级原因并检查 tile 边缘质量；
  - 已用固定版本 `sd-server --help` 确认 `--clip-on-cpu` 仍作为兼容别名存在；新式语义为 `--backend te=cpu`。参数只能重启生效，因此高分首次请求走已有 stop/start 串行链，不做运行中热改；
  - Host/Worker 已确认每张独立调用且 batch=1；缓存清理只发生在高分图片之间，用于降低分配器累积，不把它当作单张激活张量 OOM 的解决方案。
- **验收标准**：契约生成与校验全绿；模型能力边界在 Host、Worker 与 UI 一致；用具名 GPU、推理后端和模型版本记录显存峰值/耗时/图像检查。`2048×2048` 仅对官方或后端面积上限允许 4MP 的模型尝试，不把单次“不 OOM”视为普遍保证。

**当前进度**：15 款模型的原生能力、执行方案交集、公开投影、三端尺寸归一化、高分 VAE tiling/slicing、本机高分 TE CPU 卸载和逐张缓存回收已完成；2K 档位仍由 `recommendedMaxPixels` 默认关闭。剩余工作是真机压测、逐步提高带证据的 runtime plan 上限，以及 ModelScope/fal 厂商级面积校准。

### Phase 2：前端画幅比例与尺寸档位解耦（UI / UX）
- **比例扩展**：`RATIO_IDS` 扩展支持 `3:2`、`2:3`、`21:9`（含 `FrameSection.jsx` 图标与样式、`ratioIdOf` 公约数/容差反推）。
- **清晰度档位器**：左栏 `FrameSection.jsx` 新增「清晰度档位」分段控件（`1K` / `1.5K` / `2K`），与画幅比例正交联动，按面积公式 + 当前模型 `sizeStep` 实时换算像素。
- **模型能力门控与自动回落**：
  - 切换模型时若当前档位超出新模型 `sizeRange`，自动回落至该模型最高安全档位并给出清晰提示；
  - 对 SDXL 等 1MP 模型，在 `1.5K` / `2K` 档位标注「原生超限，建议使用高清修复或 2× 放大」，避免用户误踩构图崩坏坑。
- **自定义宽高抽屉**：按当前模型的 `min / max / step` 动态驱动输入框校验，不再写死 8 步长与 1536 上限。
- **验收标准**：客户端单测 + 真实浏览器覆盖 8 种比例 × 3 种档位切换、跨模型自动回落、自定义尺寸步长对齐。

**当前进度**：8 种比例、1K / 1.5K / 2K 分段档位、模型安全回落、自定义尺寸、可访问的禁用原因与超推荐面积提示已经接入；固定枚举云端模型只展示实际支持画幅，不虚构档位/自定义尺寸。未验收的 2K 按钮保持禁用。

### Phase 3：Diffusers 进阶显存压缩（Layerwise Casting + Group Offload 联动）
- 在 `worker/inference/quant_accel.py` 与 `loaders/diffusers.py` 中接入 `enable_layerwise_casting(storage_dtype=float8_e4m3fn, compute_dtype=bfloat16)`，与现有 `enable_group_offload` 形成组合档位（适配 12GB~16GB 卡运行 2K DiT 模型）；
- 完成 `krea-2` 与 `moss-image` 的 2K 真机画质与显存压测，核实后分别将当前 runtime plan 上限从 `1280` / `1536` 放宽，再同步原生规格与 `executionSizeRange`；
- 记录各模型在 1K / 1.5K / 2K 下的实测显存与耗时基准，回填到 `models/*/backends/*.json` 显存预算表（与 ADR-3 显存预检联动）。

**当前进度**：
- 修正低显存 group offload 的 Diffusers 0.43 参数错误：`block_level` 现在显式传 `num_blocks_per_group=1`，不再静默回退到 model CPU offload；
- `quant_accel` 新增高分权重保护：仅当请求 `> 1.2MP`、Ampere+、总显存 `≤ 20GB` 且模型未使用 GGUF/TorchAO 时，尝试 `float8_e4m3fn` 存储 + 当前 BF16/FP16 计算；可通过 `AIGC_WORKER_LAYERWISE_CASTING=auto|on|off` 控制；
- layerwise casting 与现有 group offload 叠加，失败只记录降级，不阻断出图；T4（sm_75）和 fp32 管线不会被自动开启；
- `executionReport` 现在可记录实际 `offloadStrategy`、`groupBlocksPerGroup` 与 `layerwiseCasting`，便于真机验收区分“计划开启”和“实际生效”；
- Krea / MOSS 的 runtime plan 上限仍保持 `1280` / `1536`。本机没有可审计的 12–20GB GPU 1.5K/2K 数据，因此本轮不伪造 benchmark，也不提前放宽生产门控。

### Phase 4：两阶段高清修复（Hires Fix）与分块扩散（Tiled Hires Fix）
- **后端协议与管线**：在生成请求中新增可选 `hiresFix: { enabled, scale: 1.5 | 2, strength: 0.35, tiled: 'auto' | true | false }`（或复用任务组两阶段流水线）：
  - 阶段 1 按 1K 跑文生图定构图；
  - 阶段 2 自动放大后走低强度 Img2Img 精修；显存不足或目标 `> 2MP` 时自动启用 **Tiled Diffusion（1024 瓦片 + 128px 重叠高斯融合）**，将显存峰值锁死在 1K 水平；
- **前端交互边界（语义收口）**：
  - **左栏出图**：对 SDXL 等原生 1K 模型，在清晰度档位提供 `2K · 精修`，由 Hires Fix 作为底层两阶段出图能力一键产出 2048²；
  - **舞台动作坞**：**只保留唯一的一键「高清放大」（Real-ESRGAN 2×）**，全仓术语统一为「高清放大」，不再并排暴露「高清精修」/「极速 2× 放大」两个易混淆入口（肢体/局部修补由「局部重绘」承担）。
- **验收标准**：8GB/12GB 本地或 T4 云端卡上，SDXL 与 FLUX 均可通过 Hires Fix 稳定产出 `2048×2048` 高细节成片，无接缝、无双头、不 OOM。

**当前进度**：
- `POST /api/generate` 已接受 job 级 `hiresFix: { enabled, scale, strength, tiled }`；`tasks[].width/height` 固定表示最终成片尺寸，阶段一尺寸由 Worker 结合模型步长与执行范围独立推导；
- 支持 `scale=1.5|2`、`strength=0.20..0.50`（默认 `0.35`）、`tiled=auto|on|off`；`auto` 在目标超过约 2MP 时分块；
- 纯文生图路径执行“稳定尺寸构图 → Lanczos → 低强度 Img2Img 精修”；现有作品可提交单张 `reference` 走“源图 → 最终尺寸 → 精修”，不重复第一阶段；
- 分块固定为 1024px、128px overlap，使用余弦羽化逐块融合，逐块 batch=1 并在块间释放 CUDA allocator cache；不提供失败后偷偷降级为整图 2K 的风险路径；
- Host 保留最终 `width/height`，并将规范化后的 `hiresFix` 写入任务、远端载荷、PNG/meta 与 history；重新生成 / 失败重试会恢复同一精修计划；
- 前端在已验收的 1K 模型（`sdxl-lightning` 及 SDXL 家族预设，对应 `hiresFixMaxPixels=4,194,304`）上开放左栏 `1.5K · 精修` 与 `2K · 精修` 档位；**舞台动作坞收敛回唯一的一键「高清放大」（Real-ESRGAN 2×），移除舞台坞独立的「高清精修」入口并将文案恢复为「高清放大」**，避免与「高清放大」/「局部重绘」产生心智重叠；商业 API 与 local-gpu 仍明确禁用 Hires Fix；
- 当前不宣称 FLUX Hires Fix 已通过：Diffusers 0.43 没有可直接复用的 FLUX.2 Klein Img2Img pipeline，不能把无 `strength` 语义的原生参考接口伪装成精修。该项继续保留为上游适配后的验收要求；
- SDXL 的 2048² 分块精修已在 T4 16GB 与 RTX 3090 24GB 上完成画质、接缝、耗时和显存验收；FLUX 的 2048² Hires Fix 仍待上游 Img2Img 适配，未把协议接通当作产品通过；
- **清晰度档位与提示收口（2026-12-17）**：修正 `shared/generation-size.js` 中 Hires Fix 尺寸取整溢出（`4:3` / `3:4` / `3:2` / `2:3` / `21:9` 现经 `normalizeGenerationSize(..., { hiresFix: true })` 按步长与像素/长边上限钳制，8 种画幅均稳定开放 `2K · 精修`）；`FrameSection.jsx` 不可用提示改为明确点名具体未开放档位（`{tiers}`），精修激活提示仅在当前选中高分精修尺寸时显示且移除“不支持会自动停用”误导措辞；`useStudioForm.js` 在「灵感墙做同款」与「意图确认卡带入」时同步更新/清空 `hiresFix`。

### 5.1 真机验收记录（2026-12-05）

| 环境 | 用例 | 耗时 | CUDA allocator 峰值 | 结论 |
| :--- | :--- | ---: | ---: | :--- |
| Tesla T4 14,912 MiB | SDXL `1024²` 基线 | 6.93s | 10,232 MiB | 通过 |
| Tesla T4 14,912 MiB | SDXL `2048²` · 2× 精修 / 9 tiles | 66.06s（墙钟约 105.9s） | 10,232 MiB | 通过；无可见接缝 |
| RTX 3090 24,124 MiB | SDXL `1024²` 基线 | 9.57s | 5,479 MiB | 通过 |
| RTX 3090 24,124 MiB | SDXL `2048²` · 2× 精修 / 9 tiles | 43.25s | 5,639 MiB | 通过；无可见接缝 |

- T4 证据目录：[`bench-results/highres-gpu/20261204-t4-r3/`](../bench-results/highres-gpu/20261204-t4-r3/)；2K 图在四组 tile 边界附近的梯度比分别为 `0.8272 / 0.7069 / 0.8790 / 0.9963`，未出现高于周围纹理的硬边界。
- RTX 3090 证据目录：[`bench-results/highres-gpu/vast-20261205/cloud-64129533/`](../bench-results/highres-gpu/vast-20261205/cloud-64129533/)；同一指标为 `0.9966 / 0.9265 / 1.0065 / 0.9250`。1K 基线本身即为双鹤构图，2K 精修保留该构图，没有在 tile 阶段新增主体。
- 因此当前只解锁 `sdxl-lightning` 的 `hiresFixMaxPixels=4,194,304`。原生 2K 仍锁定，其他模型的原生 2K 也没有因为 SDXL 精修通过而解锁。
- 同一 24G 批次在 FLUX.2 固定快照完整校验后，止于 `Loading pipeline components 80%`。GPU 仅约 `586 MiB`，进程无 Python traceback，随后客户端收到 `ECONNRESET`；这是 32GB 宿主在 CPU offload 完整构图管线时被内核终止，不是 CUDA OOM。该批次未把 FLUX/Qwen/Krea/MOSS 标为通过。
- Colab L4 与 T4 在多次重试中持续返回 `503`，没有留下实例。Krea HF 访问已验证可读，但没有取得 2K 推理数据。
- 下一轮全模型单实例矩阵应将宿主 RAM 提高到至少 64GB，并在首个 Worker 失联时立即终止后续用例。32GB 宿主只可用于已证明能在该容量内完成的单模型实验，不能作为 FLUX/Qwen/Krea/MOSS 的通过环境。

---

## 6. 后续迭代规划（2K 解锁与进阶内存/显存优化压测）

当前已完成 Phase 1–4 主体代码、`sdxl-lightning` 2K 分块精修双卡（T4 / 3090）真机验收、归一化加权分块融合（零十字角残留）、单调全局进度、卸载内存彻底回收（`malloc_trim`）及 RAM 软告警。预检不阻止健康容器启动，只在加载前对可用内存偏低的主机写 WARN，避免把 `/proc/meminfo` 与 cgroup 口径差异误当成硬失败。后续按以下三步推进，**先压测拿真实收益数据，再决定是否引入云端量化档**：

### 迭代 1：2K 真机压测与逐模型解锁
- **目标模型**：`flux2-klein-4b/9b`、`qwen-image-2.1`、`z-image-turbo`、`krea-2`、`moss-image`（保持当前未量化 BF16/FP16 基线）。
- **执行方式**：租用 24GB 显存且宿主可用 RAM ≥ 64GB 的实例（或结合迭代 2 的磁盘卸载在 32GB 机器上复测），实测 `1.5K` / `2K` 峰值显存、宿主 RAM、耗时与画质。
- **解锁动作**：验收通过后，将对应模型的 `recommendedMaxPixels` 提升至 `4,194,304`（同步放宽 `krea-2` / `flux3-klein` / `moss-image` 的 `runtimePlans` 尺寸上限）并回填显存预算；其他 SDXL 家族模型（`realvisxl-lightning`、`biglust-v16` 等）按需复用 `hiresFixMaxPixels=4,194,304` 开放 `2K · 精修`。

### 迭代 2：进阶内存（RAM）与显存（VRAM）优化收益实测
以下 4 项现代方案按实测收益逐项评估接入，核心目标是**在 16–32GB RAM + 16–24GB VRAM 主流云卡上低门槛跑通 2K**：
1. **Diffusers 磁盘级分组卸载（`enable_group_offload(..., offload_to_disk_path=...)`）**：将非活跃层落到 NVMe SSD，实测能否在 16–32GB RAM 宿主稳定加载 16–30GB 未量化大模型，彻底消除 64GB RAM 门槛。
2. **Group Offload 异步 CUDA 流（`use_stream=True`）**：与当前同步 `block_level` 做 A/B 对比，验证边算边预取对 PCIe 传输拖慢的削减幅度。
3. **文本编码器独立卸载 + 24GB 卡按需免全局 CPU Offload**：验证编码后立刻释放 8GB TE、仅让 DiT 常驻 24GB 显存对 RAM 峰值和首图/热图耗时的改善。
4. **2K 注意力加速（`SageAttention` / `FlashAttention-2`）**：复用 `quant_accel.py` 已预留的注意力后端入口，在容器镜像补装后实测 1.5K/2K 扩散速度提升与画质一致性。

以上四项留到下一轮集中实测，当前不进入云端生产资产。FLUX/Qwen/Krea/MOSS 的本轮 2K 压测也未完成：必须先在至少 64GB RAM 的 24GB GPU 宿主上完成单实例串行矩阵，记录每模型实际显存、宿主 RAM、耗时、PNG 与边界画质，才能逐项提升 `recommendedMaxPixels` 或放宽运行方案范围。云端模型暂不新增量化执行档；若后续实测表明未量化基线在目标机器上的内存或耗时不可接受，再依据数据立专项。

### 迭代 3：基于压测结论的长期演进
- **云端预量化权重（按需）**：若迭代 1–2 压测后，未量化 BF16 在 32GB RAM / 16GB VRAM 下的耗时或内存成本仍偏高，再按数据决策是否给云端主力模型补齐 FP8 / GGUF 量化执行档。
- **FLUX Hires Fix**：待上游 Diffusers 补齐 FLUX.2 Klein 带 `strength` 语义的 Img2Img 管线后，接入并验收 FLUX 2K 分块精修。
- **本机 GPU 精细化**：24GB+ 本地大显存卡可按显存余量跳过 `>1.2MP` 强制 `--clip-on-cpu`。
