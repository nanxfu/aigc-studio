# FLUX.3 Image Klein 首轮云端 GPU 实测记录

日期：2026-12-03（北京时间）。状态：**固定文件、3 张 1024² 真实出图、热缓存稳态、峰值显存与 Host 元数据链路全部通过**；所有实验容器均已删除并复查不存在。

按项目验收边界，`models/flux3-klein.json` 保持 `registered / autoRecommend: false`（隔离实验节点证据不等同已发布镜像验收）。

---

## 1. 测试环境与固定源

- **硬件**：Salad `RTX A6000 (48 GB)`（medium，\$0.397/h），4 CPU / 48 GiB RAM / 100 GiB 磁盘
- **镜像与依赖**：`pytorch/pytorch:2.9.1-cuda12.8-cudnn9-runtime`，Python 3.11.14，`torch==2.9.1+cu128`，`diffusers==0.43.0`，`transformers==5.23.0`，`accelerate==1.15.0`，`huggingface_hub==1.33.0`
- **下载与分配器配置**：`HF_HUB_DISABLE_XET=1`、`PYTORCH_CUDA_ALLOC_CONF=expandable_segments:False`
- **固定模型快照**：`black-forest-labs/flux-3-image-klein@3b767ff9b5261d71645e2ec49d87d298d955238d`（19 个文件，20,320,946,362 bytes，约 18.93 GiB）
- **推理配置**：BF16（`text_encoder`、`transformer`、`vae`）+ `ComponentsManager.enable_auto_cpu_offload(device="cuda")`，跳过 9B `prompt_upsampler`，1024×1024，16 步，无 CFG

---

## 2. 实测中定位并修复的关键问题

1. **跳过 9B `prompt_upsampler` 的组件加载**：
   - `modular_model_index.json` 默认挂载了 `black-forest-labs/flux-3-image-klein-pup`（Qwen3.5-9B）。在 `Flux3Loader.construct()` 中显式限定 `load_components(names=["text_encoder", "tokenizer", "transformer", "vae"], pretrained_model_name_or_path=source, ...)`，避免在隔离环境尝试拉取 9B 扩写器。
2. **`ModularPipeline.blocks` 返回深拷贝副本导致 `prompt_upsampler` 仍被调用**：
   - 首两轮实测在进入推理第一步时抛出 `AttributeError: 'NoneType' object has no attribute 'apply_chat_template'`。
   - 核查 `diffusers==0.43.0` 源码确认 `ModularPipeline.blocks` 属性返回 `deepcopy(self._blocks)`，对副本执行 `pop` 不影响管线实际执行的 `pipe._blocks`。
   - 修复为直接从 `pipe._blocks.sub_blocks` 移除 `"prompt_upsampler"`（见 [diffusers.py](../../../worker/inference/loaders/diffusers.py) 与 [test_flux3.py](../../../test/worker/test_flux3.py)），第三轮即一次性通过。

3. **实测后质感调优（已合入，待下轮验证）**：
   - 对比 `krea-2` 同题集人像样本发现，首轮 BF16 VAE 解码叠加含 `hyper-realistic` 的短提示词易导致皮肤微对比度过冲与局部发涩。
   - 已将 `Flux3Loader` 的 VAE 加载精度改为 `torch.float32`（`text_encoder` 与 `transformer` 维持 BF16），并更新 `models/flux3-klein.json` 的 `promptGuide` 引导自然长句描写、避开过锐标签词；后续实测将自动生效。

---

## 3. 第三轮成功数据与样张

原始报告：`bench-results/flux3-gpu/2026-12-03T04-56-24-689Z/report.json`（容器 `aigc-f3k-bea2e65537`，已删除 `confirmedAbsent: true`，估算 GPU 费用 \$0.0373）。

- **固定文件下载 + 19 文件逐一校验 + 模型加载**：**242.3s**
- **显存峰值（allocator）**：`max_allocated_mb = 21,721 MiB`（~21.2 GiB），`allocated_mb = 19,277 MiB`，`reserved_mb = 24,136 MiB`（48GB 卡上 `AutoOffloadStrategy` 保留大部分常驻组件，使热缓存推理极快）

| 维度 | 种子 | Worker 推理 | 请求端到端 | 文件大小 | 样张路径 |
| :--- | ---: | ---: | ---: | ---: | :--- |
| `01-typography-poster`（冷启动首图） | 202601 | **14.09s** | 268.48s（含 242.3s 下载校验加载） | 1,579.4 KB | `bench-results/9dim/flux3-klein/01-typography-poster.png` |
| `02-photoreal-portrait`（热缓存稳态） | 202602 | **8.70s** | 17.78s | 1,745.8 KB | `bench-results/9dim/flux3-klein/02-photoreal-portrait.png` |
| `03-spatial-binding`（热缓存稳态） | 202603 | **8.78s** | 18.46s | 1,500.1 KB | `bench-results/9dim/flux3-klein/03-spatial-binding.png` |

---

## 4. 费用与容器清理汇总

| 轮次 | 目录 | 结果 | 容器清理 | 估算费用（USD） |
| :--- | :--- | :--- | :--- | ---: |
| Round 1 | `bench-results/flux3-gpu/2026-12-03T04-23-47-400Z` | 加载通过，命中 `prompt_upsampler` 空引用 | 已删除确认 | \$0.0312 |
| Round 2 | `bench-results/flux3-gpu/2026-12-03T04-36-09-637Z` | 加载通过，定位 `blocks` 深拷贝属性 | 已删除确认 | \$0.0307 |
| Round 3 | `bench-results/flux3-gpu/2026-12-03T04-56-24-689Z` | **3/3 全部通过** | 已删除确认 | \$0.0373 |

---

## 5. 后续建议

1. 如需补齐完整九维对比与模型卡海报，可直接运行 `node --env-file=.env tools/probes/bench-flux3.mjs --dims 9`；
2. 实测验证 `supportsReference` 多图参考链路（`image=[PIL...]`），通过后再放开方案级参考生图能力；
3. 结合 `moss-image` 的本机 GGUF 路线，合并执行一次 `stable-diffusion.cpp` 引擎升级并补齐消费卡本机方案。
