# 自定义底模架构兼容度与改造清单（SD 1.5 / SD 3.5 / 云端 GGUF）

> 审查基线：v0.26.0（2026-12-20）
> 审查范围：`shared/custom-models.js`、`server/local-gpu/model-reader.js`、`worker/inference/loaders/`、`worker/transport/validator.py`、`worker/inference/video_wan22.py`
> 结论口径：**「可导入 / 可运行」必须同时满足契约放行 + 运行时 Loader 真正接通 + 有离线测试覆盖；只差契约的才允许直接放开，本轮不为未接通路径预留半成品开关。**

## 1. 现状矩阵

| 架构 / 格式 | 本机 `local-gpu` | 云端 Worker（Salad / Vast / Private / Colab / Kaggle） | 契约 / Loader 判定点 |
| :--- | :--- | :--- | :--- |
| **SDXL / Illustrious / Pony / NoobAI** · `.safetensors` | ✅ 本机 sd-cpp 直接加载 | ✅ `SdxlLoader` 远程 `singleFileUrl` 直拉 | `isCloudSingleFileSupported('sdxl','safetensors') === true`；`SdxlLoader.construct` 接 `from_single_file` |
| **SDXL** · `.gguf` | ✅ 本机 sd-cpp / 共享组件 | ❌ 契约仅限本机；Loader 也显式拒绝 | `isCloudSingleFileSupported('sdxl','gguf') === false`；`SdxlLoader` 对 `singleFileUrl` + `.gguf` 抛请求错误 |
| **SDXL** · `nativeInpaint` + 自定义单文件 | ❌ / 不支持 | ❌ 显式拒绝 | `SdxlLoader`：`singleFileUrl && nativeInpaint` → `request_error` |
| **FLUX.2** · `.safetensors` / `.gguf` 自定义单文件直链 | ✅ 本机（sd-cpp / 共享组件） | ❌ 契约仅限本机；Loader fail-closed | `isCloudSingleFileSupported('flux2', any) === false`；`Flux2Loader` 调用 `_reject_unsupported_single_file` |
| **Z-Image** · `.safetensors` / `.gguf` 自定义单文件直链 | ✅ 本机 | ❌ 同上 | `ZImageLoader` 调用 `_reject_unsupported_single_file` |
| **Chroma** · `.safetensors` / `.gguf` 自定义单文件直链 | ✅ 本机 | ❌ 同上 | `ChromaLoader` 调用 `_reject_unsupported_single_file` |
| **Qwen-Image** · `.safetensors` / `.gguf` 自定义单文件直链 | ✅ 本机 | ❌ 同上 | `QwenImage21Loader` 调用 `_reject_unsupported_single_file` |
| **Wan 2.2（视频）** · 自定义单文件 `.gguf` / `.safetensors` | ✅ 本机/云端 `custom_backbone_url` | ✅ Rapid-AllInOne 路线；双专家需分别给 `high_noise` / `low_noise` 覆盖 | `isCloudSingleFileSupported('wan22', any) === true`；`video_wan22.py` 消费 `custom_backbone_url`，缺双专家覆盖时报错 |
| **SD 1.5 / SD 2.x** | ❌ 未接入 | ❌ 未接入 | `classifyBaseModelFamily` 现在明确返回 `archetype: 'sd15', supported: false`；`inferArchetypeFromHeader` 同步 fail-closed |
| **SD 3 / SD 3.5** | ❌ 未接入 | ❌ 未接入 | `classifyBaseModelFamily` / `inferArchetypeFromHeader` 返回 `archetype: 'sd35', supported: false` |
| **FLUX.1 / AuraFlow / Kolors 等** | ❌ 未接入 | ❌ 未接入 | `classifyBaseModelFamily` 明确拒绝，不静默兜底 SDXL |

### 1.1 「只差契约放开」与「必须补 Loader + 测试」的拆分

| 类别 | 具体项 | 判定 |
| :--- | :--- | :--- |
| **只差契约放开（本轮仍不放开的情况）** | 无 | 当前被拦截的候选（`SDXL .gguf`、`flux2 / z-image / chroma / qwen singleFileUrl`、`SD 1.5 / SD 3.5`）在云端 Loader 均存在真实实现缺口，放开契约会落入「导入成功但运行时报 400」的半成品状态，因此保持 fail-closed。 |
| **需要补 Loader + 测试：云端 `SDXL .gguf` 单文件** | `SdxlLoader` 需接入 `StableDiffusionXLPipeline.from_single_file(gguf, quantization_config=GGUFQuantizationConfig(...))`（或确认 diffusers 0.43 的 UNet GGUF 路径），并在 `worker/requirements` 确认 `gguf` 依赖随量化能力安装；同时放开 `isCloudSingleFileSupported('sdxl','gguf')` 并补 `test/worker/test_loaders.py` 的 GGUF 单文件用例、`server/jobs/dispatcher.js` 透传与签名测试。 | ❌ 需要补 Loader / 依赖 / 测试，本轮不放 |
| **需要补 Loader + 测试：FLUX.2 / Z-Image / Chroma / Qwen 云端单文件直链** | 这些 Loader 当前只接受 `source` 仓库 + 可选 `quantization.scheme=gguf` 的 `components.transformer`（仓库内 GGUF），并未实现任意远端 `.safetensors` / `.gguf` 作为整底座。需要先确认上游 diffusers 是否支持对应 `from_single_file`（含 VAE / text encoder / tokenizer 辅助组件来自哪个 repo），再补 Loader、`validator.py` 字段、契约与离线测试。 | ❌ 需要补 Loader + 测试，本轮不放 |
| **需要补 Loader + 测试：SD 1.5 / SD 2.x** | 需要新增 `sd15` 家族：单 CLIP-L 文本端、512 基线 UNet、SD 1.5 VAE、采样边界（512 尺寸 / 20~30 步 / CFG 7 左右）、`models/_shared` 共享组件与 `sd-cpp` 映射、`CUSTOM_MODEL_ARCHETYPES` 新条目以及与 SDXL LoRA 的家族隔离（`familiesCompatible('sd15','sdxl') === false`）。 | ❌ 需要新 Loader 家族，本轮不放 |
| **需要补 Loader + 测试：SD 3 / SD 3.5** | 需要 MMDiT / T5-XXL + CLIP-L/G 双文本端 / 16 通道 VAE 的独立管线（架构与 SDXL UNet 不同，不能复用 `SdxlLoader`），并处理 T5 量化与显存策略。 | ❌ 需要新 Loader 家族，本轮不放 |
| **已接通、仅需维持保护** | `wan22` 云端自定义单文件底模与 `sdxl` `.safetensors` 云端单文件已由 Loader 与白名单校验覆盖；保持现有 fail-closed 校验（域名白名单、扩展名、`.ckpt`/`.pt` 拒绝）。 | ✅ 保持 |

## 2. 本轮代码改动（已在代码/测试完备且安全的范围收口）

1. **显式识别并 fail-closed 拦截 SD 1.5 / 2.x / 3.x**
   - `shared/custom-models.js`：`classifyBaseModelFamily` 与 `inferArchetypeFromBaseModel` 新增 `sd15` / `sd35` 原型与可读拒绝原因，不再落入泛化的「未知架构」或静默兜底 SDXL。
   - `server/local-gpu/model-reader.js`：`inferArchetypeFromHeader` 新增 SD 1.5 / 2.x / SD 3.x 识别（文件名、`modelspec.architecture`、`ss_base_model_version`、张量键前缀）；同时修正此前 `model.diffusion_model` 宽泛匹配会把 SD 1.5 UNet 误判为 SDXL 的问题，缺少 SDXL 双文本编码器 / `label_emb` / `add_embedding` 标记时按 SD 1.x fail-closed。
   - 测试：`test/custom-models.mjs` 覆盖 `classifyBaseModelFamily('SD 1.5')`、`classifyBaseModelFamily('SD 3.5')`、`inferArchetypeFromBaseModel` 与 `inspectLocalModelFile` 对本地 SD 1.5 `.safetensors` 的 `unsupported_architecture` 拒绝。
2. **未放开项（刻意保留 fail-closed）**
   - 未改动 `isCloudSingleFileSupported` 白名单，未移除 `SdxlLoader` 的 `.gguf` 拒绝，未移除各 Loader 的 `_reject_unsupported_single_file`；避免只放契约而运行时缺 Loader 的半成品。
   - 现有 `wan22` / `sdxl .safetensors` 云端路径保持不变。

## 3. 后续改造清单（建议按序推进）

| 优先级 | 事项 | 涉及文件 | 完成判据 |
| :--- | :--- | :--- | :--- |
| P1 | 云端 `SDXL .gguf` 单文件：确认 diffusers `from_single_file` GGUF 支持并接入 `GGUFQuantizationConfig` + 预挂载缓存 | `worker/inference/loaders/diffusers.py`、`worker/requirements`、`shared/custom-models.js`、`test/worker/test_loaders.py` | 契约返回 true；Worker 单测覆盖 `.gguf` 直链下载与量化安装；真机 4090 验证出图 |
| P2 | 云端 `FLUX.2 / Z-Image / Chroma / Qwen` 自定义单文件：先评估上游 `from_single_file` 与辅助组件来源，再补 Loader 与 `validator.py` 字段 | `worker/inference/loaders/diffusers.py`、`worker/transport/validator.py`、`shared/custom-models.js` | 每个架构至少 1 条离线 Loader 测试 + 1 条端到端真机/云卡记录 |
| P3 | 新增 `sd15` 架构原型（512 基线 / CLIP-L / SD1.5 VAE）并隔离 LoRA 家族 | `shared/custom-models.js`、`shared/game-styles.js`、`models/_shared`、`worker/inference/loaders/` | 契约、预设投影、共享组件、`sd-server` 映射与单测齐备；`familiesCompatible('sd15','sdxl') === false` |
| P4 | 新增 `sd35` 架构原型（MMDiT / T5-XXL + CLIP-L/G / 16ch VAE） | 同上 + 显存/量化策略 | 独立 Loader 家族与测试齐备后再开放导入 |
| P5 | 如果未来希望「先注册、后报错」：给自定义卡增加明确的 `runtimeStatus: 'unsupported'` 展示态 | `shared/custom-models.js`、`ModelCardPicker` | 不影响现有 fail-closed 导入约定，且 UI 明示不可运行原因 |
