# 混合提示词归因与生效度评估 V2 规划方案（端侧无审查 VLM × 白盒因果差分 `Δε`）

> 关联文档：[`PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md`](./PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md) · [`LOCAL_GPU_VULKAN_PLAN.md`](./LOCAL_GPU_VULKAN_PLAN.md)
> 适用范围：宿主 `server/prompt-engine/`、`server/local-models.js`、`server/local-gpu/runtime.js`（`sd-server`）、Diffusers Worker `worker/attribution/`、前端 `AttributionOverlay` 与 `<PromptEditor />`
> 创建日期：2026-12-08
> 状态：M5.1 / M5.2 / M5.4 与白盒宿主接线（`causal-scorer.js` → `app.js`）均已落地并通过离线测试；M5.3 补丁与 CI 编排已核查修正，待在真实工具链与真机 GPU 上编译/端到端验证

---

## 实施结果（2026-12-08 收口）

规划原文保留在下方作为设计依据。实施过程中有 5 处与原文不同，均有实测或上游源码依据：

| # | 原文假设 | 实际做法 | 依据 |
| :-- | :--- | :--- | :--- |
| 1 | 默认档走 2B（1.56 GB），4B 仅可选 | **默认档改为 4B 高精**，2B 降为弱机轻量档 | 见 §0.1 实测 |
| 2 | `sample()` 循环里抓 `ggml_tensor* x` | 实现 `SamplingObserver` 观察者 | 该 tag 上 `sample()` 是 DGL 算子，循环变量是 `sd::Tensor<float>` |
| 3 | 新增 `POST /v1/attribution/delta` 路由 | 注册 DGL 内建算子 `attribution::causal_delta` | 上游已有通用 `/sdcpp/v1/dgl/script` 端点，重开路由等于重复实现鉴权/互斥/作业管理 |
| 4 | 防偏置只做「反事实追问」 | 反事实复核 + 开放清单包含性 + 坐标像素落地检查，三重交叉 | 单纯换问法问不出真相，见 §0.1 |
| 5 | 单图复盘 < 5 秒 | **未达成**：本机 4B 热态 ~14 s（含复核 ~40 s） | 弱 GPU 上解码带宽受限，见 §0.2 |

### 0.1 实测：2B 的判别力不足，默认档因此改为 4B

同一张真实样张（`R237.png`，青绿湖面 + 山坡森林 + 阴天，左岸有一座小桥），混入 3 条真命题与
4 条假命题（画面里不存在的木船 / 雪顶山峰 / 三个人）：

| 档位 | 假命题判定 | 说明 |
| :--- | :--- | :--- |
| 2B Q4_K_M | 「木船」= hit (0.95)、「雪顶山峰」= hit (0.95) | 单条隔离提问同样虚构；换成「若不存在请说 miss」仍然虚构 |
| 4B Q3_K_S | 三条假命题全部判对，真实小桥判为 partial（「被树和雾部分遮挡」） | 置信度 0.98，证据文本准确 |

进一步实验确认：**开放式列举**（不给提示词锚点，让模型列出实见物体）在 2B 上就已经稳定正确，
两次温度 0 调用返回完全一致（`lake/mountain/tree/cloud/bridge/sky/water/reflection`），
正确排除了木船、保留了真实存在的桥。但反向不可用 —— 列举会把「雪」并入「mountain」，
用它去**肯定**命中会造成假阳性，因此只作为**单向否决**信号。

最终采用的防偏置流水线（`vlm-eval.js`）：

1. 主核查一次批量前向，要求先写证据再给状态；
2. 对每条 `hit` 且含具体名词/计数/动作的从句，做**开放清单包含性**检查：
   从句里所有内容名词都不在实见清单里 → 降级 `partial`（只单向否决）；
3. 同时做**反事实复核**：让模型给出该对象的坐标，再由宿主用像素统计验收 ——
   坐标落在局部方差低于阈值的平涂区域、或模型给不出坐标 → 降级 `partial`。
   这一步不问「有没有」（问不出来），只用「在哪」这个更难编造的问题做交叉验证。

降级目标是 `partial` 而非 `miss`：两种信号都可能误杀，保留证据原文让用户自己判断。

### 0.2 实测：延迟未达到 5 秒目标

本机 AMD Radeon 880M（Vulkan，UMA），6 条从句：

| 档位 | 冷启动 | 单次批量核查（热态） | 叠加防偏置复核 |
| :--- | ---: | ---: | ---: |
| 4B Q3_K_S（默认） | 3.8 s | 14.5 s | 39.6 s |
| 2B Q4_K_M | 3.0 s | 11.8 s | 20.8 s |

瓶颈是弱 GPU 上的解码带宽（4B Q3_K_S 的 token 生成速率约 40–50 tok/s），
压缩 `evidence` 长度只带来约 15% 改善。**这是本机硬件的物理上限，不是实现缺陷**：
在独显或用 CPU 全核推理时会显著不同。选型上明确优先判别力而非延迟——
复盘是低频按需动作，报错一次比慢 10 秒的代价大得多。

---

## 0. 背景与实测问题复盘

在 M3 首版落地中，成图后提示词生效度复盘采用 **“FG-CLIP 2 全局余弦（主判官）+ Diffusers DAAM/ConceptAttention（根因交叉）”**。针对本机 `sd.cpp` 实测样张（`20261208-082406-j_300af9da/01.png`，`1360×760`，16 段提示词）的诊断暴露了 4 个结构性瓶颈：

1. **双塔全局余弦在细粒度验真上存在天花板**：即使将 `FGCLIP_CALIBRATION` 从 OpenAI CLIP 的 `{ center: 0.27, scale: 0.06 }` 校准为 SigLIP 2 分布的 `{ center: 0.065, scale: 0.035 }`，双塔对同域人像反例与 Danbooru 标签依然缺乏组合推理能力（例如同图测试 `2boys` 0.0760，反例 `2girls` 0.0816、`solo male` 0.0845、`full body tattoo` 0.0795、`punching` 0.0678 均越过 0.45 阈值；`eye contact` 0.0564 与 `looking away` 0.0532 几乎不可分）。
2. **提示词被硬截断**：`server/prompt-engine/post-eval.js` 中 `splitPromptClauses(text, 8)` 写死了最多 8 段，导致长提示词后半段核心动作/细节词完全未参与检测。
3. **宽图预处理丢失边缘信息**：`fgclipImageTensor` 对宽图执行短边 512 缩放 + 中心裁剪，直接裁掉 `1360×760` 左右共 44% 的画面。
4. **本机 `sd.cpp` 缺少白盒信号，且现有白盒仅测相关性**：本机 `sd-server`（GGUF）尚未导出白盒数据；Diffusers 侧现有 `daam_hook.py` 仅聚合原始 `softmax(QK^T)` 并以单像素 `peak / max_peak` 归一化，无法区分“模型没用力”与“模型用力了但画崩/串色”。

---

## 1. 核心架构决策

本方案确立三条硬原则，取代 M3 旧版 FG-CLIP 2 链路：

1. **去 FG-CLIP 2 兜底，端侧 VLM 成为唯一黑盒主判官**
   - 提示词生效度复盘属于按需触发的低频动作（2–5 秒完全可接受，无实时要求）。
   - 1.5–2.5 GB 级端侧 VLM（GGUF）在实体、材质、计数、交互动作、朝向以及 2D 空间框（BBox）定位上对双塔编码器形成全面覆盖。
   - **不再保留 FG-CLIP 2 作为未下载 VLM 时的残血兜底**，避免维护两套校准体系并向用户输出低准确率误报；未下载 VLM 时直接展示轻量下载引导。
2. **VLM 基模可插拔（`llama.cpp` 标准接口），优先支持无审查（Abliterated）开源权重**
   - 宿主统一通过 `llama-server`（ggml 生态，支持 Vulkan 核显 / CPU）暴露的 OpenAI 兼容 `/v1/chat/completions` 视觉接口调用，与具体基模解耦。
   - 体积预算 **1.5–2.5 GB**，在 `shared/local-models.js` 提供标准档与高精档两套预设，并支持 NSFW 题材无审查分析。
3. **白盒深挖聚焦“因果贡献 `Δε`”，并与黑盒组成 2×2 交叉诊断矩阵**
   - 白盒不强求判断“画没画崩”，专攻它最擅长的**因果贡献度、时空分层与空间归因**；
   - 通过 **“黑盒 VLM 筛疑点 → 白盒仅对 2–5 条疑点从句跑单步 `Δε`”** 的剪枝流水线，兼顾速度与极致解释力，并正式将 `sd.cpp`（`sd-server`）补丁纳入排期。

---

## 2. 核心设计：白盒因果 × 黑盒验真 2×2 诊断矩阵

将每条可核查从句 $c_i$ 同时投影到 **白盒因果贡献 $S_{\text{causal}}(c_i)$** 与 **黑盒 VLM 验真状态** 两个正交维度：

| 白盒因果贡献（模型用力没？） | 黑盒 VLM 验真（画面画对没？） | 根因类型（`cause`） | 给用户的精准解释与一键修复建议 |
| :---: | :---: | :--- | :--- |
| **高** | **高（`hit`）** | `verified_hit` | 正常生效，展示空间热力图 / BBox |
| **低** | **低（`miss` / `partial`）** | `position_decay` / `weak_tag` / `underweighted` | **真·被模型无视**：结合 CLIP 75-Token 分块与 L3 词表亲和度细分，给出“移至句首 / 替换强词 / 提权 +0.15” |
| **高** | **低（`miss` / `distorted`）** | `attention_competition` / `generation_collapse` | **用力了但画崩 / 串色**：明确提醒**不要盲目提权**；热力图 IoU 重叠高→拆分描写；动作/人数崩→建议换姿势参考（Pose Library）或局部重绘 |
| **低** | **高（`hit`）** | `prior_implied` | **靠先验/上下文顺带画出**：提示该从句冗余，可精简以释放 token 预算 |

> **优雅降级**：对云端 API 或尚未产出潜变量快照的旧图，系统自动以 `mode: 'vlm_only'` 运行（展示黑盒状态、视觉依据与 2D BBox，不做强行白盒归因）；具备 Diffusers 或 `sd.cpp` 白盒数据时自动升级为 `mode: 'hybrid_causal'`。

### 协议兼容性（保持 `<PromptEditor />` 零耦合）
复盘结果继续回流至 `shared/prompt-protocol.js` 定义的通道 1 `PromptAnnotation`：
- 仅在 `post-eval.js` 扩展 `clauses[]` 的结构化诊断字段（`visualStatus`、`evidence`、`bbox`、`causalScore`、`cause`）；
- 通道 1 标注仍输出 `kind: 'clause_miss'`（`source: 'post_vqa' | 'post_attn'`），前端编辑器无需为新算法写特化分支。

---

## 3. 黑盒层设计：端侧无审查 VLM 验真引擎

### 3.1 模型档位选型（`shared/local-models.js`）

全部采用非思考（Instruct）版视觉模型以保证低延迟与稳定 JSON 输出：

| 档位 | 推荐权重（Hugging Face） | 语言权重 + 视觉投影（`mmproj`） | 总下载体积 | 定位 |
| :--- | :--- | :--- | :---: | :--- |
| **标准档（默认）** | [`prithivMLmods/Qwen3-VL-2B-Instruct-abliterated-v1-GGUF`](https://huggingface.co/prithivMLmods/Qwen3-VL-2B-Instruct-abliterated-v1-GGUF) + [`Qwen/Qwen3-VL-2B-Instruct-GGUF`](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF) (`mmproj-Q8_0`) | `Q4_K_M` (1.11 GB) + `mmproj` (~0.45 GB) | **~1.56 GB** | 严格控制在 1.5–2 GB 预算内，去拒答、原生动态分辨率、支持 2D BBox |
| **高精档（可选）** | [`mradermacher/Qwen3-VL-4B-Instruct-abliterated-GGUF`](https://huggingface.co/mradermacher/Qwen3-VL-4B-Instruct-abliterated-GGUF)（或 [Huihui 版](https://huggingface.co/noctrex/Huihui-Qwen3-VL-4B-Instruct-abliterated-GGUF)） | `Q3_K_S` (1.89 GB) + `mmproj-Q8_0` (0.60 GB) | **~2.49 GB** | 复杂多人交互、细粒度动作与解剖畸变判定更稳 |
| **旗舰 / 视频复盘预留档** | [`openbmb/MiniCPM-V-4_5`](https://huggingface.co/openbmb/MiniCPM-V-4_5)（[GGUF](https://huggingface.co/openbmb/MiniCPM-V-4_5-gguf) / [无审查版](https://huggingface.co/huihui-ai/Huihui-MiniCPM-V-4_5-abliterated)） | 8B (`Qwen3-8B + SigLIP2-400M`) `Q4_K_M` + `mmproj` | **~5.5–6.0 GB** | 30B 以下高分视觉底座（OpenCompass 77.2），3D-Resampler 支持高帧率视频压缩，适合大显存桌面端与未来视频成片复盘 |

> **为什么 1.5–2.5 GB 档优先 Qwen3-VL 而非 MiniCPM-V 4**：[`openbmb/MiniCPM-V-4-gguf`](https://huggingface.co/openbmb/MiniCPM-V-4-gguf)（4B，`Q4_K_S` 2.09 GB + `mmproj` 约 2.5–2.7 GB）在图文理解上也很强，但在**开放词汇 2D BBox Grounding** 与**社区无审查（abliterated）GGUF 生态**上目前不如 Qwen3-VL-2B/4B 完善；而 MiniCPM-V 系列最惊艳的 `4.5`（8B）体量超出 2 GB 轻量化预算，更适合留作后续桌面高配/视频复盘档。
> **基模演进机制**：由于推理层走 `llama-server` 标准多模态接口，后续社区出现更强的 2B–4B 无审查 VLM 时，仅需更新 `shared/local-models.js` 中的模型条目即可无痛替换。

### 3.1.1 复用创作助手视觉模型（BYOK 可选通道）
- **产品价值**：若用户已在创作助手（`server/routes/agent.js`）配置了支持视觉输入的远程/自建 LLM（例如自部署无审查 vLLM 或 SFW 场景下的商业强 VLM），允许直接在设置中勾选「提示词生效度优先复用创作助手视觉模型」，无需额外下载 1.6 GB 本地权重即可直接使用，且在复杂构图与细粒度动作上可享受更大参数模型的精度红利。
- **路由优先级（`server/prompt-engine/vlm-scorer.js`）**：
  1. 当用户开启「复用创作助手」且当前助手配置了支持 vision 的模型时，直接构造与 `vlm-eval.js` 相同的批量 JSON 核查请求发往助手通道；
  2. 若助手返回内容审核拒答（refusal）或未配置视觉模型，自动回落至本机无审查 `llama-server`（若已下载），否则返回轻量引导。

### 3.2 进程与显存治理（与 `sd-server` 互斥共存）
- 新增轻量托管模块 `server/prompt-engine/vlm-runtime.js`，复用本机 `llama-server`（Vulkan / CPU）：
  - **按需拉起**：仅在用户点击「检查提示词生效度」时启动；
  - **空闲自动回收**：默认空闲 120 秒自动退出释放显存/UMA 内存；
  - **与生图互斥**：生图任务开始前（`shouldYield()`）若 `llama-server` 占用 GPU，自动提前卸载，确保绝不与 `sd-server` / Diffusers 抢显存。

### 3.3 提示词切分与单次批量核查协议（`server/prompt-engine/vlm-eval.js`）
1. **解除 8 段截断**：将 `splitPromptClauses` 上限放宽至 **24 段**，并做轻量分类：
   - `meta`（纯画质/相机元词，如 `raw nsfw photo`、`masterpiece`、`shot on 35mm`）：默认不作为硬性漏画报错项（可标注为风格参考）；
   - `verifiable`（主体、数量、外观、动作、场景、光影、构图）：全量送入 VLM 核查。
2. **单次前向批量核查（Structured JSON）**：
   - 将整张原图（不裁切）与编号从句列表一次性送入 VLM，约束输出严格 JSON：
     ```json
     {
       "items": [
         {
           "id": 1,
           "status": "hit | partial | miss | distorted",
           "confidence": 0.92,
           "evidence": "仅出现 1 名男性，未见第二人",
           "bbox": [120, 80, 640, 950]
         }
       ]
     }
     ```
   - 坐标沿用 Qwen3-VL 原生 `[0, 1000]` 归一化 `[x1, y1, x2, y2]`，前端 `AttributionOverlay` 直接按画布比例绘制，作为无白盒图的空间定位框。
3. **防“老好人偏置”二次校准（可选开关）**：
   - 小尺寸 VLM 在面对敏感/复杂动作词时偶发倾向答 `hit`；可在系统提示词中强制要求“先写客观视觉证据再给 status”，并在高争议计数/动作词上做反事实追问（PN-VQA 思路）。

---

## 4. 白盒层深挖：Value 加权注意力 + 单步因果差分 `Δε`

### 4.1 数学定义：CFG 归一化单步因果贡献（跨架构统一口径）
固定去噪中间步的潜变量 $x_t$（取构图步 $t_{\text{early}} \approx 25\%$ 与细节步 $t_{\text{mid}} \approx 55\%$），对目标从句 $c_i$ 构造删词提示词 $P \setminus c_i$，仅执行 **1 步条件前向**：

$$S_{\text{causal}}(c_i, t) = \frac{\|\varepsilon_\theta(x_t, P) - \varepsilon_\theta(x_t, P \setminus c_i)\|_2}{\|\varepsilon_\theta(x_t, P) - \varepsilon_\theta(x_t, \varnothing)\|_2}$$

$$\Delta_i(h, w) = \text{downsample}_{64 \times 64}\!\left(\|\varepsilon_\theta(x_t, P) - \varepsilon_\theta(x_t, P \setminus c_i)\|_{\text{channel}, 2}\right)$$

- **自带物理标尺**：分母为整条提示词的 CFG 条件引导总向量，无需人工拍脑袋定 sigmoid 中心值；
- **VLM 剪枝加速**：复盘时只对黑盒 VLM 判为 `miss` / `partial` / `distorted` 的 **2–5 条疑点从句**执行单步前向，总耗时压在 1 秒量级；
- **CLIP 文本编码细节**：对 SDXL（CLIP-L/G）直接重编 $P \setminus c_i$（避免因果注意力下 `<eos>` 残留前文语义）；对 T5/MMDiT 亦可直接重编文本条件。

### 4.2 Diffusers Worker 升级（`worker/attribution/`）
1. **`daam_hook.py` 升级**：
   - 将原始 `softmax(QK^T)` 聚合升级为 **Value-Norm 加权（`||A_j · V_j||_2`）**，过滤 attention sink 与虚词噪声；
   - 按 `early`（0–30%）与 `mid_late`（30–75%）双时间桶统计；
   - 在 sidecar 中新增空间信噪比 `snr = top5%_mean / median` 与 `energyShare`，取代易受单点极值干扰的 `peak / max_peak`。
2. **轻量潜变量快照**：
   - 生图时可选落盘 `<stem>.latents.npz`（fp16 压缩，2 步约 150–300 KB，随作品删除同步清理）；
   - 新增 Worker RPC 动作 `attribution_delta` 供宿主按需触发单步 `Δε` 计算。

### 4.3 `sd.cpp`（`sd-server`）最小补丁排期与接口规格

由于本机通过常驻进程 `sd-server`（`server/local-gpu/runtime.js`）托管 `stable-diffusion.cpp`，模型权重已常驻显存，采用 **“Latent 快照 + 单步 `Δε` 端点”** 补丁方案，完全不侵入各架构的 FlashAttention / SageAttention 内核：

1. **补丁 1：采样期潜变量快照导出（约 40 行 C++）**
   - 在生成请求参数中新增可选字段 `probe_latent_dir` / `probe_steps: [0.25, 0.55]`；
   - 在 `sample()` 迭代循环命中目标步时，将当前 `ggml_tensor* x` 以 fp16 + 极简二进制头（`magic, step, sigma, C, H, W`）落盘至同目录 `<stem>.latents.bin`，零额外计算开销。
2. **补丁 2：`sd-server` 单步因果差分端点（约 120 行 C++）**
   - 新增内部 HTTP 端点 `POST /v1/attribution/delta`：
     - **请求体**：`{ latent_path, prompt, negative_prompt, ablated_prompts: string[], cfg_scale }`
     - **执行逻辑**：直接复用 `sd-server` 已加载的 text encoder + denoiser，读取 `<stem>.latents.bin` 中的 1–2 个 $x_t$，先算一次 $\varepsilon(x_t, P)$ 与 $\varepsilon(x_t, \varnothing)$，再对每条 `ablated_prompts[i]` 跑 1 步前向，计算标量 `causal_score` 与双线性下采样后的 `64×64 uint8` 差分图；
     - **响应体**：`{ ok: true, method: "sdcpp_delta_v1", grid: 64, results: [{ index, causal_score, early_score, mid_score, map_b64 }] }`。
3. **补丁维护策略**：
   - 作为独立 patch 维护在仓库 `patches/sd-cpp/` 下（通过 CI 自动化构建 `sd-server` 二进制），由于只挂接 `sample()` 出口与 HTTP 路由，上游 `leejet/stable-diffusion.cpp` 新增架构（SDXL / FLUX / Chroma / Wan / Qwen-Image / Z-Image）天然自动受益，rebase 成本极低。

---

## 5. 分阶段实施排期与验收标准

### M5.1 — 端侧无审查 VLM 替换 FG-CLIP 2（优先落地，立即解决准确率）
- **改动范围**（已落地）：
  - `shared/local-models.js`：下线 `fg-clip2-*` 三个条目，新增 5 个条目 ——
    `vlm-engine-llama-vulkan`（llama.cpp b7042 运行时）、`vlm-eval-4b-abliterated` +
    `vlm-eval-4b-mmproj`（高精档，默认）、`vlm-eval-2b-abliterated` + `vlm-eval-2b-mmproj`（轻量档）；
    新增 `vlmTierEntries()` / `vlmTierBytes()` 供设置页与引导一次性取三件套；
    所有字节数与 SHA-256 均取自 HF API 的 `lfs.oid` 与 `size`（2026-12-08 核对，下载后实测一致）。
  - `server/prompt-engine/vlm-runtime.js`（新增）：`llama-server` 按需托管、健康探测、
    空闲回收、让路卸载、`/v1/chat/completions` 视觉调用、发行包解压。
  - `server/prompt-engine/vlm-eval.js`（新增）：24 段切分、元词分类、负向约束识别、
    严格 JSON 解析（对象/裸数组/围栏三种形态）、BBox 归一化、三重防偏置复核。
  - `server/prompt-engine/vlm-scorer.js`（新增）：档位解析、引擎解压缓存、让路判定。
  - `server/prompt-engine/clauses.js`（新增）：从句切分拆成独立模块，解开
    `post-eval` ↔ `vlm-eval` 的循环依赖。
  - `server/prompt-engine/post-eval.js`：解除 8 段截断、删除 `fgclip.js` 依赖、
    改为 2×2 矩阵 + `vlm_only` / `whitebox_only` / `hybrid_causal` 三档降级。
  - `server/prompt-engine/fgclip.js`：**删除**（规划要求「不再保留兜底」）。
- **验收标准**：
  - 真实样张判别力：4B 档对 3 条假命题全部判对（2B 档全部虚构）—— 见 §0.1；
  - 单图核查端到端耗时：**未达 < 5 秒**，本机 4B 热态 14.5 s —— 见 §0.2；
  - 空闲 120 s 自动卸载、生图开始前让路，均有自动化测试覆盖；
  - `npm run check:fast` / `test:host`（除 3 项既有失败）/ `test:worker` / `test:client` 通过。

### M5.2 — Diffusers 白盒因果差分 `Δε` 与 2×2 交叉诊断
- **改动范围**（已落地）：
  - `worker/attribution/__init__.py`：拆出 `downsample_to_grid_float`（不归一化）与
    `quantize_normalized`；sidecar 新增 `snr` / `energyShare` / `earlyPeak` / `midPeak`；
    `peak` 的相对归一化口径保持不变（回归测试锁定 `[0.25, 0.5, 1.0]`）。
  - `worker/attribution/daam_hook.py`：Value-Norm 加权聚合、early / mid_late 双时间桶、空间 SNR。
  - `worker/attribution/causal_delta.py`（新增）：npz 潜变量快照读写、路径消毒、TTL 清理、
    `compute_causal_delta`（CFG 归一化，分母 ≤1e-6 标记 `degenerate`）。
  - `worker/daemon.py` + `worker/transport/http_server.py` + `validator.py`：
    `probeLatents` 任务字段、采样期快照落盘、`attribution_delta` 动作。
  - `server/prompt-engine/post-eval.js`：完整 2×2 矩阵，白盒疑点剪枝。
- **两个有意的实现偏差**：
  - 时间桶按**记录窗口相对位置**划分，而非轨迹绝对位置：`should_record_step` 只记录 30%–70%，
    若按绝对 `frac < 0.30` 分桶，`early` 桶会永远为空。已改为把记录窗口映射到 [0,1] 再分桶。
  - `job_id` 写进任务字典而不是新增 `run_tasks` 关键字参数：后者会破坏
    `test_inference.py` 里 7 个使用显式签名的测试替身。
- **验收标准**：worker 测试 956 项通过（含新增 40 项）；`lint:py` / `typecheck:py` 通过；
  真实 UNet 前向未验证（本机无 GPU 环境），由 CI/真机补。

### M5.3 — 本机 `sd.cpp`（`sd-server`）白盒因果补丁落地
- **改动范围**（已落地，待真机编译验证）：
  - `patches/sd-cpp/`：两个 `git apply` 可用的补丁 + `build.ps1` + README。
    补丁对 pristine 上游树应用通过（已实测）；**未经过真实编译**（本机无 C++ 工具链）。
  - `.github/workflows/sdcpp-attribution-engine.yml`：Windows 上应用补丁 + 构建 + 上传产物。
  - 与原文的两处结构性差异见开头的实施结果表（观察者替代循环改写、DGL 算子替代新路由）。
- **验收标准**：补丁 `git apply --check` 通过（已验证）；真实编译与「Vulkan 跑
  `lustify-endgame-dmd2` 出图 → 探针 → 差分 → 热力图回显」需要在有工具链的机器上完成。

### M5.5 — 白盒因果差分宿主接线收口（2026-12-09 落地）
- **改动范围（已落地并通过离线测试）**：
  - `server/prompt-engine/causal-scorer.js`（新增）：实现 `createCausalScorer(...)`，读取同目录 `meta.json` 识别图片来源（Diffusers Worker 还是本机 `sd-server`），针对 VLM 疑点剪枝后的从句构造删词提示词 `ablated_prompts`（上限 8 条，映射回原从句下标）：
    - Diffusers Worker 通道：调用 `POST /attribution_delta`，透传 `jobId`、`taskIndex`、`prompt`、`negativePrompt`、`ablatedPrompts`、`cfgScale` 与 Bearer Token；
    - 本机 `sd-server` 通道：探测 `*.latents.bin` 探针文件（最多取首尾 2 步聚合 `earlyScore`/`midScore`），经 `POST /sdcpp/v1/dgl/script` 调用 `attribution::causal_delta` 并量化 64×64 浮点差分图为 `map_b64`；
    - 显存安全与降级：复用与 `vlm-scorer.js` 相同的 `shouldYield` 判定（生图队列运行中直接跳过）；`LatentsUnavailable`（404）、快照缺失、未打补丁 `sd-server`（404/400）、Worker 离线或分母退化均优雅返回 `null` 回落 `vlm_only`，绝不阻断复盘。
  - `server/providers/local-gpu.js`：导出只读 `getActiveLocalGpuEndpoint()` 供宿主获取当前存活 `sd-server` 地址。
  - `server/app.js`：实例化 `causalScorer` 并注入 `registerAllRoutes`，打通 `routes/attribution.js` → `evaluatePostGeneration` 的 `hybrid_causal` 完整链路。
  - `test/tags-host.mjs`：新增 3 组离线用例覆盖 Worker `attribution_delta` 2×2 诊断升级、四类异常/让路优雅回落 `vlm_only`、本机 `sd-server` DGL 请求构造与双步响应解析（40/40 通过）。
  - `.github/workflows/sdcpp-attribution-engine.yml`：修复两处 CI 编排缺陷——补丁校验步骤改为逐个 `git apply --check` + `git apply`（因 `0002` 依赖 `0001` 对 `registration.cpp` 的上下文），以及哈希汇总步骤改用 `$files | ForEach-Object ... | Tee-Object` 修复 PowerShell 管道语法错误。
- **剩余真机验证项**：
  1. **Diffusers Worker 真机 GPU 验证**：在真实 GPU Worker 上开启 `probeLatents` 生图后，触发 `POST /api/outputs/evaluate` 验证 `attribution_delta` 实测前向与 `hybrid_causal` 2×2 诊断回显；
  2. **`sd.cpp` CI / 真机工具链编译验证**：在 GitHub Actions `windows-2022` 或本机 MSVC/Vulkan 工具链上实际编译补丁后的 `sd-server`（首次编译需重点核对上游 `CMakeLists.txt` 是否自动收录新增 `.cpp` 以及 `0001` 补丁中 `char name[64]` 在长路径下的缓冲区长度）；
  3. **本机 `sd-server` 端到端闭环验证**：使用编译产物跑出图 → `latent_probe` 落盘 `*.latents.bin` → `/sdcpp/v1/dgl/script` 执行 `attribution::causal_delta` → 核对实际 JSON 返回结构与前端热力图回显。

### M5.4 — 前端交互收口（零冗余展示）
- **改动范围**（已落地）：
  - `web/studio/stage/AttributionOverlay.jsx`：新增 BBox 渲染模式（无白盒热力图时用 VLM 坐标），
    按视觉状态着色，画布分辨率跟随显示尺寸；整幅图 BBox 视为「无定位」不透传。
  - `web/studio/editor/attributionStore.ts`：新增 `clauses` / `mode` / `sourcePrompt` / `activeClauseIndex` 与统一 `setActiveCaretPos(pos)`（白盒 `tokens[]` 与 VLM `clauses[]` 独立匹配，避免纯 VLM 无联动或混合模式下标串位）。
  - `web/studio/Stage.jsx`：透传 `clauses`，按独立 `activeClauseIndex` 高亮对应 BBox，新增 `evalSeqRef` 防切图竞态；
    无热力图但有 BBox 时同样进入检视态；VLM 缺失时给出专门的下载引导。
  - `web/studio/settings/SemanticTagsCard.jsx`：复盘包按档位组织（默认只装高精档三件套），
    并明确标注「默认 4B，2B 会确认不存在的物体」。
  - `web/studio/onboarding/Onboarding.jsx`：预取默认档三件套。
  - `web/dict/*.js`：清理 FG-CLIP 文案，新增 VLM 引导与 3 个错误码文案。

### M5.6 — 归因取消链路、本机预算收敛与空闲性能治理（2026-12-11 落地）
- **改动范围（已落地并通过离线测试）**：
  - **前端状态锁与显式取消**（`web/studio/Stage.jsx`、`web/query/useStageQueries.ts`、`web/api/core.ts`、`web/dict/{zh,en}.js`）：修复 `useEffect` 依赖 `evaluatingAttribution` 导致点击后立刻解锁的问题，改为仅在 `currentImageRelPath` 变化或卸载时中止并清理；进行中保持 `disabled`、`aria-busy` 与旋转状态，新增显式取消按钮并向请求透传 `AbortSignal`。
  - **宿主断线检测与 `AbortSignal` 透传**（`server/routes/attribution.js`、`server/prompt-engine/post-eval.js`、`server/prompt-engine/causal-scorer.js`）：使用 `req 'aborted'` + `res 'close'`（配合 `!res.writableEnded`）监听客户端断开，避免 `req 'close'` 在请求体读完时误触发；`causal-scorer.js` 在每个探针步前后检查 `signal?.aborted` 与 `shouldYield()`。
  - **本机 `sd-server` 计算预算收敛**（`server/prompt-engine/causal-scorer.js`）：`local-gpu` 路径默认收敛为单探针步（最新探针）× 最多 4 段删词（第 5 段起保留 `unknown`，Worker 路径维持 8 段），大幅压缩核显 / `--params-backend disk` 场景的单次归因耗时与最坏残留。
  - **补丁独占锁修正**（`patches/sd-cpp/0002-attribution-delta-endpoint.patch`）：在 `run_causal_delta` 中通过局部作用域逐次析构 `PredictionExecution`，避免 `Model::ExecutionScope` 非重入独占锁冲突。
  - **测试覆盖**：新增 `web/__tests__/stage-attribution.test.tsx` 与 `test/attribution-host.mjs`（`test:client` 40 文件 / 229 用例、`test:host` 82/82、`check:fast` 10/10 全通过）。
- **已知边界**：HTTP 断开后宿主会立刻停止等待并阻断后续探针步，但已进入 C++ `run_causal_delta` 的当前单步仍需跑完（DGL 算子内部暂无协作取消点）；后续如需提前打断单步，可在 `0002-attribution-delta-endpoint.patch` 的 `run_causal_delta` 循环内轮询取消标志并重编 `sd-server`。
