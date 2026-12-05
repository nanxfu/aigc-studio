# 模型维护历史实测复用清单

核对日期：2026-11-30。结论：维护结构迁移不使历史实测失效，不要求逐模型全量重跑。先关联旧报告及其实际环境，补齐执行身份能从已有记录恢复的字段；只对变更和证据缺口做补测。

2026-12-03 增补 MOSS / Krea 九维证据；2026-12-05 增补 SDXL 2K Hires Fix 双卡证据。下方 2026-11-24 的七款 / 63 张与 2026-11-30 的账号状态均保留为对应日期的历史记录。

此前验收记录中“其它 10 个方案只有维护登记与离线证据”的说法不完整：它只描述本次执行范围，遗漏了已经存在的云端 HTTP、效果样张和 CLI 实测。这里修正该口径。历史证据不能伪填成当时不存在的新 plan digest，但不应因此丢弃其结论。

## 已核对的原始资产

### 2026-11-24 九维度样张

`bench-results/9dim/run-kaggle.json`：36 张完成、失败列表为空，环境标为双 T4。`run-colab.json`：27 张完成、失败列表为空，环境标为 L4。7 款模型共 63 份 JSON 和 63 张 PNG 全部存在。

| 模型 | 来源/设备 | 样张数 | 单例记录的 seconds 范围 | 复用范围 |
| --- | --- | ---: | ---: | --- |
| SDXL Lightning | Kaggle / Tesla T4 | 9 | 6.03–11.16 s | 默认云端文生图与九类提示词的历史效果 |
| SANA-Sprint 1.6B | Kaggle / Tesla T4 | 9 | 7.47–8.26 s | 同上 |
| FLUX.2 Klein 4B | Kaggle / Tesla T4 | 9 | 11.31–12.46 s | 蒸馏默认云端文生图；不推广到 Base/Q4/Q8 |
| Anima Turbo v1.1 | Kaggle / Tesla T4 | 9 | 18.76–19.95 s | 默认云端文生图与九类提示词的历史效果 |
| Z-Image Turbo | Colab / NVIDIA L4 | 9 | 30.28–55.70 s | 同上 |
| Qwen-Image 2.1 | Colab / NVIDIA L4 | 9 | 41.89–115.08 s | Turbo 默认云端文生图/排版样张；不推广到本机量化 |
| FLUX.2 Klein 9B | Colab / NVIDIA L4 | 9 | 38.55–127.16 s | 默认云端文生图；不推广到 4B/Base |

每张 JSON 保留提示词、seed、尺寸、steps、CFG、provider、设备、seconds、loadSeconds、PNG 字节数和时间。耗时含各场景差异，不是统一性能 SLA；不同字段的加载与推理计时不能自行合并或相减。表中上限也不代表全是稳态耗时。

代表记录：`bench-results/9dim/flux2-klein-4b/01-typography-poster.json`（1024² / 4 steps / CFG 1）；`bench-results/9dim/qwen-image-2.1/01-typography-poster.json`（1024² / 8 steps / CFG 1）。这些记录缺少固定权重 revision/完整依赖版本，迁移关联时应检查当时的源码、日志或缓存清单；不能直接将当前 revision 写回旧报告。

### 2026-12-03 MOSS-Image / Krea 2 九维与 Host 链路

报告：`bench-results/krea-moss-9dim/2026-12-02T18-26-40-911Z/report.json`，原图与参数：
`bench-results/9dim/{moss-image,krea-2}/`，共 18 张 PNG / JSON。
两款沿用统一九维提示词与种子 `202601–202609`，同一 RTX A6000 48GB、1024²、BF16 + CPU offload；
Krea 为 8 步 / CFG 0，MOSS 为 30 步 / CFG 3。

| 模型 | 固定权重提交 | 固定执行方案 | 九张推理中位数 | 可复用证据 |
| --- | --- | --- | ---: | --- |
| MOSS-Image SFT | `f972bd4b4b9e3852133cc5da954d87bc32cd8fb9` | `sft-cloud@1` | 66.86s | 18 文件下载/校验、九维文生图、切模型后加载、热管线复用、Host PNG/meta 摘要 |
| Krea 2 Turbo | `98e0fe118d17c9e3547fbb2e25acdbae2cadf7c7` | `turbo-cloud@1` | 50.99s | HF 授权恢复、14 文件下载/校验、九维文生图、热管线复用、Host PNG/meta 摘要 |

元数据记录真实 plan digest、参数、依赖版本、图片 SHA 与设备。维护政策已关联正向
`historicalEvidence`，身份匹配为 `partial`：实验使用源码启动包及显式 native allocator，
不等于已发布 Worker 镜像验收。保持 `registered / autoRecommend:false`，不将单样本观察、
allocator 峰值推成质量排名、最低显存或其他尺寸/设备保证。采样中取消、本机与 Krea 2K 尚未覆盖。
详见 [完整九维报告](KREA2_AND_MOSS_IMAGE_9DIM_20261203.md) 与 [首轮 GPU 诊断](KREA2_AND_MOSS_IMAGE_GPU_VALIDATION_20261202.md)。

### 2026-12-05 SDXL 2K Hires Fix 双卡验收

- T4 16GB：`bench-results/highres-gpu/20261204-t4-r3/report.json`。SDXL Lightning 1024² 基线与 2048² 分块精修（9 个 1024 瓦片、128px 重叠、strength 0.35）均成功；推理分别为 6.93s / 66.06s，CUDA allocator 峰值均为 10,232 MiB。2K 图四组 tile 邻域梯度比为 0.8272 / 0.7069 / 0.8790 / 0.9963，无可见硬接缝。
- RTX 3090 24GB：`bench-results/highres-gpu/vast-20261205/cloud-64129533/`。同参数推理分别为 9.57s / 43.25s，allocator 峰值为 5,479 / 5,639 MiB；梯度比为 0.9966 / 0.9265 / 1.0065 / 0.9250。1K 基线本身即为双鹤构图，2K 精修未新增主体。
- 复用范围只包括 `sdxl-lightning` 的 Hires Fix 2K 档，对应 `hiresFixMaxPixels=4,194,304`；不能据此开放原生 2K 或其他模型的 2K。FLUX/Qwen/Krea/MOSS 的同批 2K 未取得通过证据，仍保持原门控。

### Klein 4B 原生参考图与扩图

`bench-results/gpu-live/2026-11-21T12-40-47/report.json` 及 7 张 PNG 均存在：

- 双 Tesla T4，Diffusers 0.43.0、torch 2.11.0+cu130、transformers 5.24.0；报告保留其它依赖版本。
- 1024² 单参考两次、双参考一次，以及单参考输出 1280×720。
- 单参考约 23.72/25.48 s，双参考约 50.92 s；画幅保持通过。
- 同 seed 单参考两次 `determinismMae=0`，参考图相对纯文生图影响 `MAE=7.71`，单/双参考差异 `MAE=1.99`。
- 报告记录 `max_allocated_mb=7928`、参考前后无增长；这是报告的 torch 指标，不改写成所有卡总显存或每卡硬门槛。

`bench-results/gpu-live/2026-11-21T12-24-34/report.json` 保留 Klein + `fal/flux-2-klein-4B-outpaint-lora` 的 1536×864 扩图、组件加载与输出尺寸记录。该组合有额外 LoRA，应作为独立配置证据，不能当作裸模型质量档验证。

### Qwen 与 Flux 9B 的量化 CLI 门禁

`bench-results/vast-20261126/p02-summary-v2.json`、`README.md` 和输出图保留 RTX 4090 / sd.cpp `master-1127-79dc7ca` 的实测：

| 场景 | 历史结论 | 继续采用的含义 |
| --- | --- | --- |
| Qwen t2i | 8.1 s，峰值 14,458 MiB；主标题可读，小字有幻觉 | 旧 CUDA CLI 文生图/文字效果证据 |
| Qwen edit | 10.1 s，峰值 16,090 MiB | 旧 CUDA CLI 单参考编辑证据 |
| Qwen RGBA | 7.4 s，峰值 13,934 MiB；约 53.3% 透明像素 | 旧 CLI alpha 能力证据，不证明当前 HTTP 已暴露该能力 |
| Qwen multi-ref | 11.6 s；技术调用成功但第二张参考未生效 | 负面证据继续有效；不能因摘要 pass=true 忽略人工复核 |
| Flux 9B t2i/multi-ref | 分别 5.3 / 11.3 s，有输出及效果观察 | 9B 旧 CUDA CLI 证据，不冒充 Klein 4B 或 Vulkan HTTP 验收 |

以上引擎 `79dc7ca` 与当前登记的 `52491bd` 不同，且 CLI 与产品 HTTP 是不同执行链路。因此补测重点是版本变更影响与服务桥接，不需要把旧 CLI 场景全部重新宣布为“从未验证”。

## 复用与补测的判定

1. 模型、权重/组件、加载配置、采样、引擎、硬件及操作范围可以核对一致：沿用报告与样张，为新维护表建立关联。仅重命名字段或搬移数据不触发效果全测。
2. 记录缺少新 digest：保留为历史证据，补关联和可信范围，不倒填执行身份。能从旧日志/缓存恢复的信息先恢复。
3. 引擎或组件变化：只复核受影响的加载、核心能力和资源行为；旧性能保留其设备/版本口径。
4. 新增 Base、Q8、后端、参考能力或透明/适配器入口：测试新增范围，不能由另一精度或引擎的数据推定。
5. 准备、队列、取消、历史元数据接入新 plan：补一组真实链路冒烟与故障分支；不以此要求 63 张效果样张全部重跑。

当前首批 11 个方案中，Klein distilled-cloud、Qwen turbo-cloud 已有明确的历史产品/云端效果证据；RealVisXL Q4 刚补了指定设备 HTTP 证据。其余方案分别复用可适用的组件、CLI或负面记录，再补实际缺口。`registered` 是目前新目录的发布状态，不能解释为项目从来没有做过真机测试。

后续关联已实施：Klein、Qwen 的上述记录进入维护政策 `historicalEvidence`，保留 partial/different-runtime、正负结果及缺口，不伪造历史 digest；RealVisXL Q4 的精确产品链路进入 `product` 证据并限定设备/加载配置。自动推荐仍关闭，见[环境与证据关联记录](MODEL_RUNTIME_ENVIRONMENT_REPORT.md)。

云端定向补验已完成：Klein 极速在双 T4、Qwen Turbo 在 L4 完成当前固定提交的准备、文生图、单参考和热机出图，维护政策已补充精确 digest 的 `product` 证据；旧样张与负面结论继续保留，见[云端验收](MODEL_RUNTIME_CLOUD_ACCEPTANCE_20261130.md)。

## 已配置来源的在线状态

2026-11-30 通过项目既有客户端查询，未创建实例：

- Kaggle：软件可用的 `~/.kaggle` 凭证在线认证通过；GPU 周配额 30 h，剩余约 29.95 h。接口返回重置时间为 2026-12-05 00:00 UTC，即北京时间 08:00。
- Colab：凭证位于项目 `.aigc-studio-data/credentials/colab-credentials.json`，与 `server/standalone.js` 按软件数据目录设置的机制一致；认证及余额接口通过。余额约 192.11 CU，当前活跃实例 0、消耗速率 0。

本次只使用既有认证刷新/只读探测；未打印 token、refresh token 或账号标识。直接导入 Colab client 时必须显式使用软件数据目录的凭证路径，否则会读其独立默认路径，误报“未授权”。
