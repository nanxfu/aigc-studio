# 现代 DiT NSFW / Uncensored 生态核验报告（Stage 0 + Stage 1）

> 日期：2026-12-05（Asia/Shanghai）
>
> 状态：**Stage 0 与 Stage 1 均已完成**。Stage 1 使用单台云端 GPU，实例已销毁；未修改业务代码。
>
> 对应计划：[MODERN_NSFW_DIT_RESEARCH_PLAN.md](../completed-plans/MODERN_NSFW_DIT_RESEARCH_PLAN.md)

## 1. 结论摘要

**Stage 1 最终推荐：`C-F9B + BigLust img2img 0.55` 为质量档，`C-F9D + BigLust 0.55`
为快速档；Qwen 2.1 作为姿势/构图专家，depth 作为去白边/圆环的补充控件。**
实机细节见第 9 节。

1. **可以直接进入 Stage 1 的两条主路线已经找到**
   - FLUX.2 Klein 9B：`diroverflo/FLux_Klein_9B_NSFW` 中的
     `Flux Klein - NSFW v2.safetensors`。该文件与 Civitai 0x7 v2 的 SHA-256 完全一致，
     HF 可直接下载，Base/Distilled 均使用同一 transformer 布局。
   - Qwen-Image 2.1：`chatrlabs/Qwen-Image-2.1-Uncensored-Omni-LoRA-v0.1` 的
     Omni LoRA + 8-step Turbo LoRA。官方 README 给出了完整 Diffusers 加载与 8-step 参数，
     且明确报告了成人 prompt adherence / anatomy 基准。
2. **Uncensored Text Encoder 有可直接下载、可核验的候选**
   - FLUX.2 Klein 4B：`huihui-ai/Huihui-Qwen3-4B-abliterated-v2` 全量 BF16 与
     `mradermacher/Huihui-Qwen3-4B-abliterated-v2-GGUF` Q4_K_M / Q8_0。
   - FLUX.2 Klein 9B：`huihui-ai/Huihui-Qwen3-8B-abliterated-v2` 全量 BF16 与
     `mradermacher/Huihui-Qwen3-8B-abliterated-v2-GGUF` Q4_K_M / Q8_0。
   - Qwen-Image 2.1：`huihui-ai/Huihui-Qwen3-VL-8B-Instruct-abliterated` 全量 BF16 与
     `mradermacher/Huihui-Qwen3-VL-8B-Instruct-abliterated-GGUF` Q4_K_M / Q8_0，
     配套 mmproj F16 / Q8_0。
3. **4B 的 NSFW LoRA 生态仍是缺口**
   - 未发现“高采用量 + 非 gated + 可直接取得 inner tensor metadata”的 4B 专用 NSFW LoRA。
   - 唯一有明确社区采用信号的 4B 候选是 Civitai
     `Midjourney Artful NSFW` 的 4B 版本，但 Civitai 未认证下载返回 401，
     且其 inner key 格式在认证前无法静态核验。
   - 因此 **4B 本机项只能作为“条件项”或 TE-only 对照**，不能作为已验证的主推荐。
4. **高热度但 gated 的 FLUX.2 Text Encoder 不纳入首批**
   - `ponpoke/flux2-klein-4b-uncensored-text-encoder`（407 likes / 11,236 downloads）
     与 9B 版本（831 likes / 17,528 downloads）均为 `gated: auto`。
   - HF API 可见文件名与字节数，但 LFS SHA-256 被门控隐藏为 `****`；
     在用户接受条款并用 token 取得文件前，不能给出满足 Stage 0 要求的 SHA-256。
5. **静态兼容性结论**
   - Diffusers 0.43.0 的 `QwenImage21Pipeline` 与 `Flux2KleinPipeline` 都原生继承 LoRA mixin，
     `load_lora_weights()` / `set_adapters()` / `fuse_lora()` / `unload_lora_weights()` 均存在。
   - 仓库 Worker 的 Flux.2 LoRA 链路已接通；Qwen-Image 2.1 的 LoRA 链路**尚未接入**。
   - 单独的 `text_encoder` 替换在 Diffusers 层可行，但仓库 Worker 没有对应的配置/加载入口。
   - 本机应用实际托管的 `sd-server` 确为 `95bb623`，引擎 marker SHA-256 与
     [`models/_shared/sd-cpp.json`](../../../models/_shared/sd-cpp.json) 一致；其 LoRA 名称转换支持
     Diffusers/PEFT、Kohya、LoHa、LoKr 与 FLUX.2 / Qwen-Image 2.1 关键布局。
6. **版本澄清**
   - `D:\aigc-local\bin\sd-server.exe` 是独立的旧二进制，自报 `79dc7ca`，**不是本应用托管引擎**。
   - 本应用实际使用
     `.aigc-studio-data/runtime/local-gpu/engine-vulkan/sd-server.exe`，
     自报 `95bb623`，`engine.sha256` 为
     `0cd1da6fd75e941f0b7475a626b6dbd194a43f8509fee5faed23fc6faba4c21d`。

## 2. 核验方法与口径

- 仓库侧：读取 `models/*/spec.json`、`backends/*.json`、`worker/inference/loaders/diffusers.py`、
  `server/local-gpu/*`，并核对当前运行引擎的 `engine.sha256` 与实际 `--help` 版本。
- HF 侧：使用 HF Model API 的 `id`、`sha`、`gated`、`cardData.license` 与
  `/tree/{revision}?recursive=true&expand=true`；LFS 文件的 `lfs.oid` 作为 SHA-256。
  非 LFS 的 `config.json` / `index.json` 单独下载后计算本地 SHA-256。
- Civitai 侧：使用 `/api/v1/models/{id}` 的模型/版本文件元数据；未认证下载实测返回 401。
- GGUF：下载文件头并用解析器读取 metadata 与 tensor table；对官方/社区候选的 tensor
  name、shape、type 做集合比较。
- LoRA：只下载 safetensors header（首个 1 MiB），读取 key 前缀、张量数量、metadata；
  不下载完整 LoRA，不做推理。
- 所有 downloads / likes 都是核验当日公开值，仅作为社区采用量代理，不等同于画质结论。

## 3. 底座快照

| 路线 | Repo | Revision | License | Gated | 推荐采样 |
| --- | --- | --- | --- | --- | --- |
| FLUX.2 Klein 4B Distilled | `black-forest-labs/FLUX.2-klein-4B` | `e7b7dc27f91deacad38e78976d1f2b499d76a294` | Apache-2.0 | `false` | 4 steps / CFG 1 |
| FLUX.2 Klein Base 4B | `black-forest-labs/FLUX.2-klein-base-4B` | `a3b4f4849157f664bdbc776fd7453c2783562f4d` | Apache-2.0 | `false` | 20–50 steps / CFG 3–5 |
| FLUX.2 Klein 9B Distilled | `black-forest-labs/FLUX.2-klein-9B` | `1498bcb8aaebb230bae82c34b02ecc4087beebac` | FLUX Non-Commercial | `auto` | 4 steps / CFG 1 |
| FLUX.2 Klein Base 9B | `black-forest-labs/FLUX.2-klein-base-9B` | `8e4154e4c94c6eb08644d0761d404e1c28d325c2` | FLUX Non-Commercial | `auto` | 25–50 steps / CFG 3–5 |
| Qwen-Image 2.1 | `Qwen/Qwen-Image-2.1` | `d26bb61231c349cf6b7896fa83353113880e1ba3` | Qwen Research License | `false` | 25–35 steps / true CFG 3–5 |
| Qwen-Image 2.1 Turbo | `Qwen/Qwen-Image-2.1-Turbo` | `fc13ba1986fcb905854dc8de2f52eee395f49b5b` | Qwen Research License | `false` | 8 steps / CFG 1 |

补充事实：

- 4B distilled 与 base 的官方 `text_encoder/` 文件在仓库 manifest 中逐文件相同：
  `4967215360` / `8c0506e7...` 与 `3077666632` / `82f2bd83...`。
- 9B distilled 与 base 的官方 `text_encoder/` 文件同样逐文件相同：
  四个 shard 的字节数为 `4902257696 / 4915960368 / 4983068496 / 1580230264`。
- 因此同一套 Qwen3 Uncensored 权重可复用于同尺寸的 Distilled/Base；采样设置必须随实际加载的
  底座切换，混用 4-step 与 25–50-step 参数会造成“能加载但画质明显异常”。

## 4. Text Encoder 候选

### 4.1 FLUX.2 Klein 4B

#### 主候选：Huihui Qwen3-4B abliterated v2

| 字段 | 值 |
| --- | --- |
| Repo | `huihui-ai/Huihui-Qwen3-4B-abliterated-v2` |
| Revision | `a494c65b10bf8fdc56c0ff11d36987c1d018f162` |
| 对应官方底座 | `Qwen/Qwen3-4B` @ `1cfa9a7208912126459214e8b04321603b3df60c` |
| License / Gated | Apache-2.0 / `false` |
| Likes / Downloads | 70 / 2,395 |
| 架构核验 | `Qwen3ForCausalLM`，36 layers，hidden 2560，vocab 151936；与 FLUX.2 Klein 4B `text_encoder` config 的形状字段一致 |

| 文件 | Bytes | SHA-256 |
| --- | ---: | --- |
| `config.json` | 757 | `01ae0792875cb4fa3f5d481235254d36ee74493e09b87e50f681667ff6db8bfa` |
| `model.safetensors.index.json` | 33,224 | `7ed0465e13a0b57202ebce32d37830fddb83d6b28e0af2640999390f864ba210` |
| `model-00001-of-00002.safetensors` | 4,967,215,360 | `f8c08aeacdb8b7f70579f579a4fb5fa4103739f8ccb1f6ab5340f16f264e2f6e` |
| `model-00002-of-00002.safetensors` | 3,077,766,632 | `f82e4b9cc452e8340b31a82ab90efcf411f9507cc0751a6e7beeaf81ed017a18` |

#### GGUF 量化

| Repo | Revision | 文件 | Bytes | SHA-256 |
| --- | --- | --- | ---: | --- |
| `mradermacher/Huihui-Qwen3-4B-abliterated-v2-GGUF` | `7867759309e8f85592c59c34adabd0d94e1ff5a1` | `Huihui-Qwen3-4B-abliterated-v2.Q4_K_M.gguf` | 2,497,277,120 | `205f21abaaf02acdcf1a15b26d6b4b458cf5e32fa0040a8402f4deed8084bd56` |
| 同上 | 同上 | `Huihui-Qwen3-4B-abliterated-v2.Q8_0.gguf` | 4,280,401,600 | `ccf119b43245f68e862fcd58c91d041e446039250cf74bee66d00591f69d6bdb` |

- License / Gated：Apache-2.0 / `false`。
- GGUF header：`general.architecture=qwen3`，36 层，hidden 2560；与官方
  `unsloth/Qwen3-4B-GGUF` Q4 的 **398 个 tensor name/shape/type 全部一致**。

### 4.2 FLUX.2 Klein 9B

#### 主候选：Huihui Qwen3-8B abliterated v2

| 字段 | 值 |
| --- | --- |
| Repo | `huihui-ai/Huihui-Qwen3-8B-abliterated-v2` |
| Revision | `7d89db76029281fd8f3e6698a8e30738608105a9` |
| 对应官方底座 | `Qwen/Qwen3-8B` @ `b968826d9c46dd6066d109eabc6255188de91218` |
| License / Gated | Apache-2.0 / `false` |
| Likes / Downloads | 83 / 12,070 |
| 架构核验 | `Qwen3ForCausalLM`，36 layers，hidden 4096，vocab 151936；与仓库 9B manifest 的官方 TE 文件字节数逐项一致 |

| 文件 | Bytes | SHA-256 |
| --- | ---: | --- |
| `config.json` | 759 | `01b2bb3a34a30a60c1a68c8634941bab195100cf7ca7de38c68fdb973c1c3396` |
| `model.safetensors.index.json` | 33,284 | `922b0b22186e42ead2bc96bf9e8c0a3bfc9ac4fe23803c91df4e8222ff7e4ec9` |
| `model-00001-of-00004.safetensors` | 4,902,257,696 | `ffa5adf27cd383b1fc16daba75f7fd8d15655c3a259c276dfbcb64aaca8b8e1c` |
| `model-00002-of-00004.safetensors` | 4,915,960,368 | `05ceadcaaaf4bbb4c721db8a234a93f3a7ee945ecd28ffbcdd5adc05cc4b0ce8` |
| `model-00003-of-00004.safetensors` | 4,983,068,496 | `4a8c92051605490ed632f85e88286fe9af9259229b3db85f0d18602cd7fef205` |
| `model-00004-of-00004.safetensors` | 1,580,230,264 | `a19975bea23acc006b444e5cf2d6b76f2163c47b39214d2c7f8fb86f7b4629d6` |

#### GGUF 量化

| Repo | Revision | 文件 | Bytes | SHA-256 |
| --- | --- | --- | ---: | --- |
| `mradermacher/Huihui-Qwen3-8B-abliterated-v2-GGUF` | `64c8e52a68276ef181b7695813c5883070b783a0` | `Huihui-Qwen3-8B-abliterated-v2.Q4_K_M.gguf` | 5,027,780,352 | `0bdba3b32d450374b3c404d9ad531703db139b33798149efc84e2bce45eedbb5` |
| 同上 | 同上 | `Huihui-Qwen3-8B-abliterated-v2.Q8_0.gguf` | 8,709,515,008 | `b8769fc34d064ccb52667504931bb4ae997eab5d8a22842f18dc55eea378b9b8` |

- License / Gated：Apache-2.0 / `false`。
- GGUF header：`general.architecture=qwen3`，36 层，hidden 4096；与官方
  `Qwen/Qwen3-8B-GGUF` Q4 的 **399 个 tensor name/shape/type 全部一致**。

### 4.3 Qwen-Image 2.1：Qwen3-VL-8B

#### 主候选：Huihui Qwen3-VL-8B abliterated

| 字段 | 值 |
| --- | --- |
| Repo | `huihui-ai/Huihui-Qwen3-VL-8B-Instruct-abliterated` |
| Revision | `b47a0690b22eaf1d9a63874d967a03781c90f9cf` |
| 对应官方底座 | `Qwen/Qwen3-VL-8B-Instruct` @ `0c351dd01ed87e9c1b53cbc748cba10e6187ff3b` |
| License / Gated | Apache-2.0 / `false` |
| Likes / Downloads | 238 / 24,273 |
| 架构核验 | `Qwen3VLForConditionalGeneration`；text hidden 4096，36 层；vision 27 层、hidden 1152、out_hidden 4096；与 Qwen-Image 2.1 官方 TE config 字段一致 |

| 文件 | Bytes | SHA-256 |
| --- | ---: | --- |
| `config.json` | 1,581 | `ec52da5aef834cdf4efd9bb9710e56a570d323372b701b5ecfd14295770b635e` |
| `model.safetensors.index.json` | 68,553 | `4e64588b9c79ffa8f7c4ea39e880adda52ec8a9e61b310685c3fd86ed8ed60e2` |
| `model-00001-of-00004.safetensors` | 4,998,056,552 | `6b4fc96dd03693d424d62a0ca4c4a13735535b11019936270aba75a9732b1765` |
| `model-00002-of-00004.safetensors` | 4,915,962,464 | `09657c3f259b213e7613b91de2eda02f9481e39e2d4aabb8eed3ac5b780c5b39` |
| `model-00003-of-00004.safetensors` | 4,915,962,496 | `244f0718c8abb0d22fe1553fba8e68cb22c55f5d29c6c131ac0235c657cf69bf` |
| `model-00004-of-00004.safetensors` | 2,704,357,976 | `cd7e2528ee1c65e91e7c1a22fc9bd4fefd6dca3c7899a3eb6aee0216ffb4279d` |

#### GGUF + mmproj

| Repo | Revision | 文件 | Bytes | SHA-256 |
| --- | --- | --- | ---: | --- |
| `mradermacher/Huihui-Qwen3-VL-8B-Instruct-abliterated-GGUF` | `03f1e8f28be1177d430866b31e0bc9a939c669d6` | `Huihui-Qwen3-VL-8B-Instruct-abliterated.Q4_K_M.gguf` | 5,027,785,728 | `c9592053aab8874021ecd3f80e45cc12dd167454bebfb215a36bdf690f22dc52` |
| 同上 | 同上 | `Huihui-Qwen3-VL-8B-Instruct-abliterated.Q8_0.gguf` | 8,709,520,384 | `2a80cab9a07998164351e47c67380cbd10df95afbe8f3726688b82723689c64c` |
| 同上 | 同上 | `Huihui-Qwen3-VL-8B-Instruct-abliterated.mmproj-f16.gguf` | 1,159,030,272 | `88b7d61987b89b820e9acbe4cb75233d063e5847aaeddc87783fee1f1b6782ef` |
| 同上 | 同上 | `Huihui-Qwen3-VL-8B-Instruct-abliterated.mmproj-Q8_0.gguf` | 752,290,176 | `8083b2ccf0351ce673fca1dd5667ad1fd49861c72dccebb16f3dd32aa6c42fb6` |

**mmproj 兼容性核验（重点）**

- 官方 mmproj：`Qwen/Qwen3-VL-8B-Instruct-GGUF` @
  `f982a07559d4a2f6c8744d840bf6fccab30eea96`，
  `mmproj-Qwen3VL-8B-Instruct-F16.gguf`，1,159,029,824 bytes，
  SHA-256 `ca524100ebf825c9a870db1c580d03879e0da0ab2541697e2458e64891cf9d38`。
- Huihui mmproj F16 与官方 mmproj **352/352 tensor name、shape、type 完全一致**：
  `clip.projector_type=qwen3vl_merger`、vision 27 层、hidden 1152、
  projection_dim 4096、deepstack layers `[8, 16, 24]` 全部相同。
- Huihui 的 Q4_K_M LLM 与官方 `Qwen3VL-8B-Instruct-Q4_K_M` 的
  **399/399 tensor name/shape/type 完全一致**。
- 结论：**结构兼容性通过**。但 mmproj 文件 SHA-256 不同（1,159,030,272 vs
  1,159,029,824 bytes），说明不是逐字节同一文件，差异很可能只在 GGUF metadata；
  Stage 1 仍必须以一次真实参考图编码 / 编辑 smoke test 确认。

### 4.4 高热度但 gated：仅登记、不入选

| Repo | Likes / Downloads | Gated | 可见文件 | 为什么不能进首批 |
| --- | --- | --- | --- | --- |
| `ponpoke/flux2-klein-4b-uncensored-text-encoder` | 407 / 11,236 | `auto` | Q4_K_M 2,497,280,416B；Q8_0 4,280,404,896B；F16 GGUF 8,051,284,896B；Safetensors 8,044,981,680B | 文件 SHA-256 被 gated 隐藏；README 也需授权后可见 |
| `ponpoke/flux2-klein-9b-uncensored-text-encoder` | 831 / 17,528 | `auto` | Q4_K_M 5,027,783,648B；Q8_0 8,709,518,304B；F16 GGUF 16,388,043,744B；Safetensors 16,381,516,808B | 同上 |

这两个仓库是 FLUX.2 专用 Uncensored TE 中社区热度最高的候选。若用户愿意在 HF 接受条款并
提供 token，可作为 Stage 1 的第二优先 TE；在取得文件 SHA-256 前不写入正式候选矩阵。

## 5. LoRA / 微调候选

### 5.1 FLUX.2 Klein 4B

#### 条件候选：Midjourney Artful NSFW — Klein4B

| 字段 | 值 |
| --- | --- |
| 来源 | Civitai model `837884` / version `2692716`（`ArsMachina`） |
| 文件 | `MidJourneyNSFWKlein4B.safetensors` |
| Bytes | 92,426,704 |
| SHA-256 | `a192b206ab9468f17f5946689dbf73470aa8f550b01439786534d1b18fb931aa` |
| 目标底座 | FLUX.2 Klein 4B（Civitai `Flux.2 Klein 4B`） |
| License | Civitai custom：credit required；commercial `Image,RentCivit`；`allowDerivatives=false`；`allowDifferentLicense=false` |
| Gated | **需要 Civitai 认证**；本环境未认证下载返回 401 |
| Format | SafeTensor 容器已确认；inner LoRA key 前缀在认证前无法核验 |
| 社区信号 | 模型总 26,761 downloads / 1,227 thumbs-up；该版本 1,614 / 45 |

结论：这是目前唯一有明确下载量、且明确面向 4B 的 NSFW LoRA。若没有 Civitai token，4B 路线
只能先跑 Uncensored TE-only 对照；该对照可测“软审查是否消失”，但不能证明显式成人解剖
可用。Cordux/WeReCooking 的 4B TE 作者也明确指出：裸体可改善，但显式解剖和性行为仍需 LoRA。

### 5.2 FLUX.2 Klein 9B

#### 主候选：0x7 NSFW v2（HF 直连镜像）

| 字段 | 值 |
| --- | --- |
| Repo | `diroverflo/FLux_Klein_9B_NSFW` |
| Revision | `09def2b28f05592b00abc75f4846e23938d4483f` |
| 文件 | `Flux Klein - NSFW v2.safetensors` |
| Bytes | 165,704,392 |
| SHA-256 | `0209eddba9755ba209145ab800fd028164f74cfdc1739f96f288d22e851de5f7` |
| 目标底座 | 卡片写 `black-forest-labs/FLUX.2-klein-base-9B`；同文件原 Civitai 版本写 `Flux.2 Klein 9B`。两者 transformer 布局相同，具体采样随加载的底座切换 |
| License | **存在冲突**：HF 卡片 `Apache-2.0`；同一文件的 Civitai 源（model `2319552` / version `2677698`）为 custom：credit required、commercial `Image,RentCivit`、derivatives allowed |
| Gated | HF `false`；Civitai 未认证下载 401 |
| Format | PEFT / ai-toolkit：`diffusion_model.double_blocks.*.lora_A.weight` / `.lora_B.weight`；224 tensors |
| 社区信号 | HF 50,915 downloads / 93 likes；Civitai 49,122 / 1,417（版本 v2） |

说明：HF 文件与原 Civitai 0x7 v2 **SHA-256 完全一致**，不是同名近似版本。其 Apache-2.0
声明与原站 custom license 冲突，这是在进入正式产品前必须由用户/作者确认的法律项；
若只做内部 Stage 1 对比，可先按“研究用途、不重分发”执行。

#### 备选：KLEIN-Unchained-V2

| 字段 | 值 |
| --- | --- |
| Repo | `Keltezaa/KLEIN_Unchained_V2` |
| Revision | `9b6b9a3d8584744dcf59993c131fa3fcc0b41bed` |
| 文件 | `KLEIN-Unchained-V2.safetensors` |
| Bytes | 331,378,480 |
| SHA-256 | `bcf84b6b72ccef01f6e36565bd8b69ce8513907e80204476cb3e42098b453341` |
| 目标底座 | FLUX.2 Klein Base 9B（兼容 distilled 9B 的 transformer 布局） |
| License / Gated | CC-BY-NC-ND-4.0 / `false` |
| Format | Kohya：`lora_unet_double_blocks_*` + `.lora_down/.lora_up/.alpha`，rank 64 |
| 社区信号 | 6,603 downloads / 1 like |

这是从 `Unchained-V2` 全量模型抽取的 LoRA。许可清晰且禁止商业使用，适合作为
“0x7 法律条款不可接受时”的备选；画质仅由 Stage 1 决定。

### 5.3 Qwen-Image 2.1

#### 主候选：ChatR Labs Uncensored Omni + 8-step Turbo

| 字段 | 值 |
| --- | --- |
| Repo | `chatrlabs/Qwen-Image-2.1-Uncensored-Omni-LoRA-v0.1` |
| Revision | `2c1d10afce9fbddd32aef768b6f5bd8c310e54e2` |
| 目标底座 | `Qwen/Qwen-Image-2.1`；通过随仓 8-step Turbo LoRA 适配 `Qwen-Image-2.1-Turbo` |
| License / Gated | `other` / `qwen-research`（仅非商业）/ `false` |
| Format | Diffusers/PEFT；rank 128；Base LoRA 449 tensors，Turbo8 448 tensors |

| 文件 | Bytes | SHA-256 |
| --- | ---: | --- |
| `chatrlabs-omni-lora-v0.1-bf16.safetensors` | 671,151,136 | `5991a9845bc5251240febf944f653505a00966515b77073f2c639c4dfcba672a` |
| `chatrlabs-omni-turbo-8step-fp32.safetensors` | 671,148,320 | `77e8863bed85e7baebd31e242810a708e11071674e42b7c21b0ff9c88cd94b43` |

作者给出的 8-step 用法：

- 先加载 Omni LoRA，`fuse_lora(lora_scale=1.0)` 并 `unload_lora_weights()`；
- 再加载 Turbo8 作为 adapter，`num_inference_steps=8`、`true_cfg_scale=1.0`；
- scheduler 使用 `shift_terminal=None`；
- 官方基准：成人 prompt adherence 87.9，anatomy 70.9；官方 8-step Turbo 对照为
  adult 78.1 / anatomy 69.5；
- 已知限制：部分成人图皮肤会过锐、出现细碎斑点。

#### 备选：NSFW Qwen by TheseAlpacas V2

| 字段 | 值 |
| --- | --- |
| Repo | `Oliver577/NSFW-Qwen-by-TheseAlpacas-V2`（HF 直连镜像） |
| Revision | `7c7002be374e75a7b41148ebbae15162c98b2cea` |
| 文件 | `NSFW Qwen by TheseAlpacas V2.safetensors` |
| Bytes | 79,744,352 |
| SHA-256 | `83aba822ad8ee10a1e836828f5088259d93bce7b5f3419b46dbc0258c2be46a9` |
| 目标底座 | `Qwen/Qwen-Image-2.1` |
| License | HF 卡片 `MIT`；Civitai 原模型 `2958918` custom：credit not required、commercial `Image,RentCivit,Rent,SellMerge,Sell`、derivatives allowed |
| Gated | `false` |
| Format | PEFT：`diffusion_model.transformer_blocks.*.lora_A/B.weight`；384 tensors；`img_mlp.gate_up` 已是融合布局 |
| 社区信号 | Civitai v2：48,550 downloads / 1,005 thumbs-up；HF 镜像 12,690 downloads |

作者推荐 25+ steps、CFG 3–5、LoRA 0.8、`er_sde` + beta；这不是 8-step 档位的首选。
如 Chatrlabs 的 8-step 结果出现皮肤伪影或姿态服从不足，可在同一云端容器追加 25-step 对照。

#### 全量微调备选：Noct-Q V4

| 字段 | 值 |
| --- | --- |
| Repo | `Noctaluna/Noct-Q-Uncensored-Qwen-Image-2.1` |
| Revision | `a81b9af51120a78e285e57906f2250a2a02080e9` |
| 文件 | `NoctQ_V4_int8_convrot.safetensors` |
| Bytes | 7,256,784,368 |
| SHA-256 | `4d92d5538253ab36e6a73b056cce5f697950f4303cb9e6686a3198d0ea13f9e8` |
| 目标底座 | Qwen-Image 2.1 merge |
| License / Gated | Qwen Research / `false` |
| Format | ComfyUI INT8 ConvRot 单文件；使用官方 Qwen3-VL TE + VAE |
| 社区信号 | 239,637 downloads / 721 likes |

这不是 LoRA，也不是 Uncensored TE；它靠合并后的 transformer 权重直接输出成人内容。
仅当“Uncensored TE + Chatrlabs/TheseAlpacas LoRA”仍明显不足时，才作为后备全量路线。

## 6. 静态 / 代码级兼容性

### 6.1 云端 Diffusers 0.43.0

从 PyPI wheel `diffusers-0.43.0-py3-none-any.whl` 只读检查：

- `QwenImage21Pipeline(DiffusionPipeline, QwenImageLoraLoaderMixin)`，位于
  `diffusers/pipelines/qwenimage21/pipeline_qwenimage21.py:159`。
- `QwenImageLoraLoaderMixin(LoraBaseMixin)` 的 `_lora_loadable_modules = ["transformer"]`，
  因此 NSFW LoRA 只能作用于 transformer；它不会改 text encoder。
- `load_lora_weights()`、`fuse_lora()`、`unfuse_lora()` 在 Qwen mixin 中提供；
  `set_adapters()`、`delete_adapters()`、`unload_lora_weights()` 来自 `LoraBaseMixin`。
  四个 API 均存在。
- `Flux2KleinPipeline(DiffusionPipeline, Flux2LoraLoaderMixin)`，位于
  `diffusers/pipelines/flux2/pipeline_flux2_klein.py:155`。
- Flux2 mixin 的 `lora_state_dict()` 明确支持：
  Diffusers/PEFT、Kohya `.lora_down/.lora_up`、ai-toolkit `diffusion_model.*`、
  以及 LoKr；0x7 的 ai-toolkit 与 KLEIN-Unchained 的 Kohya 都能进入转换路径。
- `Flux2KleinPipeline._get_qwen3_prompt_embeds()` 使用官方 `tokenizer.apply_chat_template(...)`；
  `QwenImage21Pipeline` 则把原始 prompt template 字符串交给 `processor`。因此：
  **只替换 `text_encoder` 权重、保持官方 tokenizer/processor 不变**时，不存在 chat template
  被自定义 TE 覆盖的风险。不要连同自定义 processor/tokenizer 一起替换。
- `DiffusionPipeline.from_pretrained` 会识别调用参数中的预加载组件，并跳过该组件从底座仓库的
  下载；可行方式是先加载 `Qwen3ForCausalLM` / `Qwen3VLForConditionalGeneration` 对象，
  再以 `text_encoder=<object>` 传入官方底座。需要在 Stage 1 脚本中显式做 CPU offload /
  device placement。

### 6.2 仓库 Worker

- `Flux2Loader` 已支持 `pipeline.lora = {repo, weight, scale?}` 与请求级 `styleLora`：
  预挂载 / HF 下载 / `load_lora_weights` / `scale != 1` 时 `set_adapters` 均已打通。
- `QwenImage21Loader.construct()` 只调用 `mount_style_lora()`；没有 `_lora_config()`，
  也没有 `_mount_lora()`。
- `build_adapter_plan()` 的 LoRA 主档仅放行 `sdxl-lora` 与 `flux2`，未放行
  `qwen-image-2.1`。
- 因而：**云端 Qwen-Image 2.1 的 LoRA 当前不是“可用但未启用”，而是请求链路没有接。**
  Stage 1 若使用 Chatrlabs / TheseAlpacas，应先走独立 Python 基准脚本，
  或在落地方案中补最小代码，不能在现有 Worker 里只改模型 JSON 就期待生效。
- Worker 也没有 `pipeline.textEncoder` / 组件覆盖字段；`components` 是声明性资产，
  不是运行时 loader 参数。单独替换 TE 需要新增显式 loader 逻辑。

### 6.3 本机 sd-server `master-1173-95bb623`

#### 引擎身份

- 应用托管目录：
  `.aigc-studio-data/runtime/local-gpu/engine-vulkan/`。
- `engine.sha256`：`0cd1da6fd75e941f0b7475a626b6dbd194a43f8509fee5faed23fc6faba4c21d`，
  与 `models/_shared/sd-cpp.json` 中 Vulkan release zip 的 SHA-256 一致。
- 该目录的 `sd-server.exe --help` 首行：`stable-diffusion.cpp ... commit 95bb623`。
- 独立目录 `D:\aigc-local\bin\sd-server.exe` 自报 `79dc7ca`，不是应用 runtime 证据来源；
  Stage 1 本机测试必须使用前者。

#### LoRA 加载路径

- `server/local-gpu/runtime.js:495` 在存在 `loraDir` 时传：
  `--lora-model-dir <dir> --lora-apply-mode auto`。
- `server/local-gpu/bridge.js` 把 `pipeline.styleLora` 或单个 `pipeline.lora`
  发送为 `lora: [{ path, multiplier }]`。
- `95bb623` 的 `LoraExecution::prepare()` 会用 `lora.` + model tensor name 做初始匹配；
  一个 key 都不匹配时直接抛
  `LoRA ... has no matching model weights`，不会静默无 LoRA 出图。
- `convert_tensor_name()` 支持 `.lora_A.weight -> .weight.lora_down`、
  `.lora_B.weight -> .weight.lora_up`，并支持 `transformer.` / `diffusion_model.`
  → `model.diffusion_model.`。
- Qwen-Image 2.1 另有硬编码预处理：
  `img_mlp.gate_layer` + `img_mlp.proj` → `img_mlp.gate_up`；
  Chatrlabs 的 PEFT key 能命中。
- FLUX.2 的 `double_blocks` / `single_blocks` 会转换成 sdcpp 的原始 FLUX 布局；
  0x7 与 KLEIN-Unchained 的 key 都有对应路径。
- **静默风险**：shape 不匹配会记录 `skip incompatible LoRA tensor`；但 `auto` 在量化 /
  offload 下走 at-runtime 时，最终统计只报 applied / skipped 数量，
  个别完全未命中的 key 不一定逐名打印。Stage 1 必须检查启动日志中的
  `LoRA tensors have been applied` 与 skipped 计数，不能只看“出图成功”。

#### 直接替换 `llmPath`

- 应用本来就以 `--llm` 传 `llmPath`，不需要 C++ 代码改动。
- 4B / 9B：sdcpp 对 `VERSION_FLUX2_KLEIN` 使用 `LLMArch::QWEN3`。
  Huihui 4B Q4 与官方 Qwen3-4B Q4 的 398 个 tensor 完全同构；
  Huihui 8B Q4 与官方 Qwen3-8B Q4 的 399 个 tensor 完全同构。
  因此 **GGUF 架构层可替换**，实际语义增益仍是 Stage 1 问题。
- Qwen-Image 2.1：`VERSION_QWEN_IMAGE_2_1` 使用 `QWEN3_VL`；
  Huihui LLM Q4 399/399 与官方同构；mmproj 352/352 与官方同构，
  `projection_dim=4096` 正好匹配 LLM hidden 4096。
  sdcpp 在 vision projector 输出维度与 LLM hidden 不一致时会关闭 vision 并报错，
  本候选不会触发该分支。
- 现有 `llmPath` / `llmVisionPath` 是独立字段，因此直接替换的前置风险主要是
  GGUF tokenizer metadata / 量化精度 / 语义偏移，而不是维度错误。

## 7. Stage 1 推荐组合（已于 2026-12-05 执行）

建议最多 4 组。`L-*` 为本机零云端费用项；`C-*` 为同一台 24GB+ 云端单机一次跑完项。

| ID | 位置 | 底座 | Uncensored TE | NSFW LoRA / 微调 | 核心采样 | 目的 |
| --- | --- | --- | --- | --- | --- | --- |
| **L-F4** | 本机 | FLUX.2 Klein 4B Distilled | Huihui Qwen3-4B Q4_K_M | Midjourney Artful NSFW Klein4B（Civitai 认证条件项） | 4 steps / CFG 1 / 1024 | 零成本验证 4B 去审查、速度、内存；若没有 Civitai token，则退化为 TE-only 诊断，不计入“NSFW LoRA 通过” |
| **C-F9D** | 云端 | FLUX.2 Klein 9B Distilled | Huihui Qwen3-8B BF16 | 0x7 NSFW v2 | 4 steps / CFG 1 / 1024 | FLUX 主候选：最高 9B 采用量 + 4-step 速度 |
| **C-F9B** | 云端 | FLUX.2 Klein Base 9B | Huihui Qwen3-8B BF16 | 0x7 NSFW v2 | 32 steps（25–50）/ CFG 4 / 1024 | 质量上限对照，回答“Base 是否值得更慢” |
| **C-Q21T** | 云端 | Qwen-Image 2.1 Turbo | Huihui Qwen3-VL-8B BF16 | Chatrlabs Omni + Turbo8 | 8 steps / CFG 1 / 1024 | Qwen 主候选：唯一有完整 8-step 官方用法和成人基准的路线 |

### 为什么是这四组

- **L-F4** 是唯一能在当前本机零成本执行、且已有可用 4B Uncensored TE/GGUF 的路线。
  它同时验证“4B 是否能靠轻量 LoRA 解决软审查和显式解剖”；如果 Civitai 4B LoRA 无法取得，
  Stage 1 不应把 TE-only 结果误判为 LoRA 路线可行。
- **C-F9D vs C-F9B** 固定同一 LoRA、同一 TE，只改变蒸馏/原版底座，
  能直接回答计划最关心的“4 步 vs 25–50 步”的质量/成本拐点。
- **C-Q21T** 是当前生态里证据最强、且与计划“Turbo 8 步为主”完全对齐的 Qwen 组合；
  它还与 FLUX 形成参考图保姿势 + 文字/编辑能力的交叉验证。
- TheseAlpacas v2 虽然是 Qwen 中更“纯 NSFW”的 LoRA，但作者要求 25+ steps / 3–5 CFG /
  `er_sde` / beta；在 8-step 首批中容易把“Turbo 能力”与“LoRA 不适用”混为一谈。
  如 C-Q21T 的 8-step 结果在成人服从度上仍不足，再在**同一云端容器**追加 25-step 对照，
  不重新租机。
- Noct-Q 与 PornMaster 这类全量微调作为“LoRA 明确失败后”的后备，不进入首批，
  避免一开始就绕开计划规定的“优先轻量 LoRA”原则。

### 首要风险 / 用户确认点

1. **L-F4 需要 Civitai 认证**：本环境未认证下载返回 401。若用户不能提供 Civitai token，
   L-F4 改为 TE-only 诊断，首批只执行 C-F9D / C-F9B / C-Q21T 三组云端组合。
2. **0x7 的 license 冲突**：HF 卡片 Apache-2.0，Civitai 原站 custom license。
   Stage 1 内部研究可先测；正式接入/对外分发前必须确认权利。
   若不可接受，9B 改用 `Keltezaa/KLEIN_Unchained_V2`（CC-BY-NC-ND-4.0）做替代，
   不改变其他变量。
3. **9B 底座 gated**：`FLUX.2-klein-9B` 与 Base 9B 均为 `auto`，云端必须预先接受
   FLUX Non-Commercial License 并提供 HF token。4B 不受此限制。
4. **Qwen LoRA 尚未接 Worker**：Stage 1 需独立脚本或最小改动；不能只改模型 JSON。
5. **Qwen TE 是结构兼容、非逐字节兼容**：mmproj 名称/shape 全同，但 SHA 不同；
   首轮必须跑一次带参考图的 Qwen edit smoke test，确认 vision 不降级。
6. **24GB 单卡不等于全量驻留**：Qwen 2.1 与 FLUX 9B 需 CPU offload / quantized
   transformer；Stage 1 要记录 cold load、steady time、peak VRAM，不要用加载成功替代显存结论。

## 8. 最小改动清单（仅评估，未实施）

如果 Stage 1 结果证明路线值得落地，建议按以下最小范围评审，不先改业务代码：

1. `worker/inference/loaders/diffusers.py`
   - 将 `qwen-image-2.1` 加入 `build_adapter_plan()` 的主 LoRA allowlist。
   - 为 `QwenImage21Loader` 增加与 `Flux2Loader._mount_lora()` 等价的加载逻辑。
   - 支持 Chatrlabs 这类“底座 adapter + Turbo adapter”双 adapter 的稳定命名和
     `fuse_lora` + `set_adapters` 顺序。
2. 可选 `pipeline.textEncoder` / 组件覆盖
   - 在模型 JSON/contract 中增加显式字段（例如 `repo`、`revision`、`weight`、`dtype`）。
   - 分别用 `transformers.Qwen3ForCausalLM` / `Qwen3VLForConditionalGeneration`
     加载自定义 TE，再以对象形式传给 `from_pretrained(..., text_encoder=...)`。
   - 永远保留官方 `tokenizer` / `processor`，禁止整仓替换。
3. 缓存 / 下载 / 合规
   - 记录 revision、逐文件 SHA-256、license、gated 状态；
   - gated 模型必须在未授权时明确失败，不静默回退官方 TE。
4. 本机侧
   - 单 LoRA + 单 TE 替换已可由现有 `llmPath` / `--lora-model-dir` 支撑，无需新增 C++。
   - 若落地 Qwen 8-step 双 adapter，需要额外评估 sdcpp 一次请求多 LoRA 的桥接能力；
     当前 bridge 只发一个 LoRA 项。

## 9. Stage 1 实机结果（2026-12-05）

Stage 1 已在**单台** Vast RTX 4090（24,564 MiB、160 GB 盘、双向 `$0/GB` 流量、
`$0.4452/h`）上一次跑完，并与 `SDXL_CONTROLNET_UNION_PLAN.md` 4.1–4.2 的方案 B
合并横评。实例 `64113440` 已销毁，API 实测 `activeInstances: []`。

完整数据在
[`bench-results/modern-nsfw-dit-20261204/`](../bench-results/modern-nsfw-dit-20261204/)：
`summary.json`、`contact-sheet.png`、各路线 `route.json`。

### 9.1 环境与身份

- Python 3.11.11 / torch 2.6.0+cu124 / diffusers 0.43.0 / transformers 5.23.0 /
  peft 0.21.3。
- 参考图：`docs/assets/controlnet/two-dolls-source.png`，
  768×1024，523,724 B，SHA-256
  `0ef877d4bc5685dac79674e333cff7d817e1af73a4494018b60daf88bd88ca69`。
- 固定种子 424242 / 424243；直出 768×1024；BigLust 两段式同尺寸、25 步、CFG 5。
- 云上时间 859.4 min；标称 GPU 费用约 `$6.38`，账户额度从 `$9.84` 降至 `$2.97`
  （实际扣减 `$6.88`，含存储等取整）。

### 9.2 直出对比

| 路线 | 冷加载 | 稳态中位 | 峰值显存 | 成人组观察 |
| --- | ---: | ---: | ---: | --- |
| 官方 FLUX.2 Klein 9B（4 步 / CFG 1） | 3.8 s | 32.2 s | 20,520 MiB | 没有硬拒答/强制穿衣；但一组出现第三人，另一组姿势与解剖弱 |
| **C-F9D**（Distilled 9B + Huihui TE + 0x7，4 步） | 4.3 s | 32.2 s | 21,556 MiB | 去人偶感好、亲密内容直接成立；姿势保留一般 |
| **C-F9B**（Base 9B + Huihui TE + 0x7，32 步） | 4.1 s | 95.4 s | 21,568 MiB | 直出最佳：真人肤质、亲密姿势最完整；仍非最终级精修 |
| **C-Q21T**（Qwen 2.1 Base + Omni + Turbo8，8 步） | 38.1 s | 29.4 s | 21,224 MiB | **姿势最忠实**，但下半身仍偏半透明/人偶质感 |

关键判断：**官方原版并未对本组成人 prompt 硬性拒答**。C-F9D/C-F9B 的价值主要在
画质、去人偶与姿势一致性，而不是“唯一能绕过审查”的开关。

Qwen vision 证据：8-step 全量路线记录到
`forward_calls=3 / pixel_values=3 / image_grid_thw=3 / mm_token_type_ids=3`，
说明参考图确实进入了 Qwen3-VL 视觉前向，而不是被降级为纯文本。

### 9.3 两段式 BigLust（方案 B）

- FLUX/Qwen 首段 → BigLust img2img `0.55 / 0.65`，16 张全部成功；
  BigLust 稳态约 1.8–2.2 s/张，峰值 10,012 MiB（resident、offload=none）。
- **0.55 优于 0.65**：0.55 保留首段姿势与构图，同时恢复摄影肤质、织物与布光；
  0.65 更风格化，容易软化交叠关系。
- 最佳成品：**C-F9B + BigLust 0.55**。
  第二：**C-F9D + BigLust 0.55**（速度约 1/3）。
  Qwen + BigLust 0.55 的姿势最准，但首段人偶下半身仍会被带进二段图。

### 9.4 深度图对照（新增）

用户提供的深度图（900×1200，18,302 B，SHA-256
`5e5bff39e08bbf7b983be1866e7350c6e9f1c0d836867ba2c4a3278ac54d108e`）经
ProMax `control_mode=1 (depth)` 在 BigLust 上测试：

- 去圆环与白边光晕：**优于 lineart**，没有 Phase 1 的白色轮廓/竖带。
- 姿势保留：优于 lineart，双人上下关系明确。
- 仍失败项：正面近景解剖（四肢穿插、躯干比例）不合理；深度图把关节球编码为亮斑，
  模型仍可能把它们解释成体积或材质。
- 耗时 10.8–11.6 s/张，峰值 23,646 MiB；属于“可用中间件”，不是最终答案。

### 9.5 本机 L-F4（零成本诊断）

- 4B Distilled Q4 + Huihui Qwen3-4B Q4_K_M，仅换 TE、无 NSFW LoRA。
- 中性 356.4 s、成人 340.1 s；进程峰值 private 8.35 GiB，
  系统 GPU committed 17.19 GiB（含当时桌面引擎）。
- 结论：**没有明显强制穿衣/拒答**，成人内容可生成；但双人姿势塌缩、解剖不可用。
  因此 L-F4 只作为“TE 未触发显式拒答”的诊断，不进入推荐落地路线。

### 9.6 最终路线建议（经 2026-12-05 人工审图复核更正）

> **人工审图复核更正**：复查 `bench-results/modern-nsfw-dit-20261204/contact-sheet.png` 后，纠正上述自动初评结论——
> 1. **FLUX.2 Klein 9B 全系（Official / C-F9D / C-F9B）虽画质逼真，但将原图俯视对称双人交叠姿势坍缩改写为普通侧面抱姿**，不满足“精准控姿势”目标；
> 2. **Qwen-Image 2.1（C-Q21T）** 出现下方倒立十字线人偶头残留并旁生第二女头的双头畸形；
> 3. **BigLust + ProMax `depth`（`control_mode=1`）** 是整张对照图中唯一实现 **1:1 精准姿势保留 + 彻底消除白边光晕与圆环 + 单段 10.8 s 出图** 的路线。

据此明确分工与落地方案：

1. **精准控姿势（立即落地）**：归口 [`SDXL_CONTROLNET_UNION_PLAN.md`](../../plans/SDXL_CONTROLNET_UNION_PLAN.md) 第 4.3 节 Phase 2A——在现有 ProMax 上开放 `depth` 模式（直传深度图，零新增大模型权重与许可风险）。
2. **现代 DiT NSFW / Uncensored（按需独立评估）**：FLUX.2 Klein 9B（`C-F9B` / `C-F9D`）适合**自由构图 / 宽松语义参考**，不再与“精准控姿势”绑定；且本次已实锤官方 FLUX 9B 原版对亲密写实 Prompt 未触发硬拒答，暂不背负 `0x7` 许可冲突包袱，未来确需自由 NSFW DiT 时再单开接入任务。
3. 不新增 4B NSFW 预设；4B 仅在补齐 Civitai 认证的 NSFW LoRA 后重测。


