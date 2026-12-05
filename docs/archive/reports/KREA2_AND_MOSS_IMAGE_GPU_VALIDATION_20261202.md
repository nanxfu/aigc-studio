# MOSS-Image / Krea 2 首轮 GPU 实测

日期：2026-12-02 至 12-03（北京时间）。授权来源：用户允许租 GPU，并指定 Kaggle → Salad 的优先级。
本轮只创建、操作和删除自己的短期 Kernel / 容器，未使用 Colab。

状态：本轮结束。**MOSS 的固定文件、四张真实出图、热缓存和 Host 图片/元数据链路通过**；
Krea 被 HF 许可授权阻挡，未执行出图。所有本轮容器与 Kernel 已删除并复查。
MOSS 保持 `registered / autoRecommend:false`，避免把隔离实验节点等同已发布镜像验收。

2026-12-03 后续更新：用户已取得 Krea-2-Turbo 权限，现有 Token 对固定提交
`model_index.json` 的访问复查为 HTTP 200。本文保留首轮 gated 失败事实；Krea 出图与
两款模型的统一九维题集、模型卡海报现已补齐，见
[九维测试与海报记录](KREA2_AND_MOSS_IMAGE_9DIM_20261203.md)。本文海报样例没有充当九维全套。

## Kaggle 优先探针

账号鉴权成功，探测时剩余 29.52 / 30 GPU 小时。提交私有短硬件探针后得到：

- 2×Tesla T4，每卡总显存 15,636,037,632 bytes（约 14.56 GiB）；逐卡记录，不相加。
- Python 3.13.16，torch 2.11.0+cu130，CUDA 13.0。
- `/kaggle/working` 可用磁盘 20,940,562,432 bytes（约 19.50 GiB），RAM 总量约 31.35 GiB。
- Kernel `mogudd/imagen-kmhwmx67uaz2` 正常完成；收尾删除并复查为 missing。

MOSS 固定清单 27,219,772,520 bytes 超过该输出卷可用量，但输出卷不等同 HF 缓存卷；
历史 Kaggle 记录显示 `/tmp` 与 HF 缓存可能位于更大的根盘，本次未重新测该卷，因此不能
将 20.9GB 解释为 Kaggle 整台容器的磁盘上限。转 Salad 的主要原因是现有单卡 CPU offload
方案未为 9B 编码器提供跨 T4 分片，编码器 BF16 权重本身已超过单卡容量；未把两卡显存相加。
这条结论只针对本轮容器和当前固定方案，不排除未来独立的量化 / 分片方案。

原始记录：`bench-results/krea-moss-gpu/2026-12-02T14-23-14-180Z-kaggle/`。

## Krea 仓库访问预检

现有 HF Token 访问 MOSS 固定提交的 `model_index.json` 为 HTTP 200；访问
`krea/Krea-2-Turbo@98e0fe118d17c9e3547fbb2e25acdbae2cadf7c7` 为 HTTP 403，
`x-error-code: GatedRepo`，原因是账号不在授权名单。没有在租用 GPU 上重复尝试下载。

需要该 Token 对应账号先在 [Krea 模型页](https://huggingface.co/krea/Krea-2-Turbo) 获得访问权，
之后可复跑相同固定权重。没有绕过 gated 许可、换用未固定的镜像权重或把此问题记为推理失败。

## Salad A6000：固定文件与加载通过，出图失败

第一台：RTX A6000 48GB，medium $0.397/h。请求 48GB RAM / 100GiB 盘，启动器将本轮
Worker 源码 ZIP 与校验摘要作为环境变量注入隔离容器，使用
`pytorch/pytorch:2.9.1-cuda12.8-cudnn9-runtime`。没有发布新镜像或开放 Salad 产品方案。
底层硬件由 Salad 提供，执行使用现有 `private-worker` 方案的固定内容。

固定方案 digest：`d7b66827ed0a61a506b46d229255d8668d76371a593eb4d318f28f42aa58d523`。

真实结果：

- 27.2GB 权重完整下载，18 个文件的字节数和 Git blob SHA-1 / LFS SHA-256 全部校验通过。
- BF16 DiT / Qwen3.5-9B、FP32 VAE 和 CPU offload 加载通过。
- 下载约 210.1s，逐文件校验约 61.0s；Worker 记录整个模型准备 276.4s。
- 第一次把 tokenizer 输出传到 GPU 时返回 `CUDA driver error: unknown error`。
  尚未进入 DiT 采样，无样张，不能判定模型质量或显存门槛。
- 容器已删除并复查不存在；按观察到的 running 时长和公开 GPU 费率估算 $0.0336。
  此估算不代替平台账单。

原始记录：`bench-results/krea-moss-gpu/2026-12-02T14-28-22-848Z-salad/`。

一次 RTX 6000 Ada 48GB 调度尝试因本地探针在恢复监视时过早访问尚未就绪的 Gateway，
得到网关 HTTP 403 后被回收。属于检查脚本缺陷，不是模型或 GPU 失败。容器已删除并确认不存在；
报告中的 $0.0009 估算包含恢复计时误差，不作为真实计费结论。
目录：`bench-results/krea-moss-gpu/2026-12-02T14-52-03-147Z-salad/`。

## 3090 重试

RTX 3090 24GB，medium $0.163/h；先安装固定依赖，再做 BF16 CUDA 矩阵计算自检，
自检通过后才下载 MOSS。请求 32GB RAM / 100GiB 盘。使用已有固定 digest Worker 镜像，
但覆盖启动入口并注入当前源码包与固定依赖，不能把本轮结果归为原镜像的产品验收。

原始目录：`bench-results/krea-moss-gpu/2026-12-02T14-57-35-775Z-salad/`。

结果：固定依赖安装、BF16 CUDA 矩阵运算自检通过；HF Xet 传输在约 2169.1s 后报
`File reconstruction error: CAS Client Error ... error decoding response body`。
未完成固定快照、未加载模型、未进入采样，不能判断 3090 显存是否足够。容器已删除并
复查不存在；按观察到的运行时长估算 GPU 费用约 $0.1200。Host 与取消检查没有执行。

最后一轮改为普通 HF HTTP 下载（`HF_HUB_DISABLE_XET=1`），保留 CUDA 自检和同一模型
固定文件身份，使用 48GB A6000 再试。目录：
`bench-results/krea-moss-gpu/2026-12-02T15-55-57-400Z-salad/`。

## CUDA 错误定位与修复

普通 HTTP 在约四分钟下载完成，但先后三次 A6000 仍在首次 GPU 分配处返回
`CUDA driver error: unknown error`。不能继续解释为随机坏节点。
使用无下载的微型 MOSS，对比同一个后台线程下的整数张量传输、BF16 矩阵计算以及
常驻 GPU / CPU offload 两种微型管线；独立探针均通过，而 Worker 仍失败。
随后加入组件加载前后的同步 CUDA 探针，发现失败发生在**加载任何组件之前**，
排除了大模型权重、Qwen 编码器、VAE 和 offload hook 本身。

差异是 `worker/daemon.py` 原来在 import 时无条件默认
`PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True`。同一 A6000 / torch 2.9.1+cu128
实测开关对照：

- 开启可扩展段：最小整数张量传 GPU 即报 CUDA unknown error，后续为 allocator 内部断言。
- 关闭可扩展段：微型管线对照和完整 MOSS 出图通过。

本轮修复：Salad 容器规格显式关闭该开关；Worker 启动前按 WSL 内核标记选择普通分配器，
原生 Linux 继续保留可扩展段缓解 VAE 显存碎片，部署者显式设置的任一 PyTorch 分配器
环境变量优先。不对失败的 CUDA 上下文做危险的“在线切换并重试”。
新增离线测试覆盖原生 Linux、WSL 和两个环境变量别名的优先级。

相关失败记录：`2026-12-02T16-10-02-450Z-salad/`、
`2026-12-02T16-31-46-739Z-salad/`。两台均已删除；GPU 费率估算分别约 $0.0400 / $0.0377。

## 成功组合与样张

成功报告：`bench-results/krea-moss-gpu/2026-12-02T16-47-42-985Z-salad/`。
实际 RTX A6000 48GB / NVIDIA 596.71，Python 3.11.14、torch 2.9.1+cu128、
Diffusers 0.43.0、Transformers 5.23.0、Accelerate 1.15.0、PEFT 0.21.3、HF Hub 1.33.0。
使用普通 HTTP 下载、普通 CUDA 分配器、BF16 DiT / 编码器、FP32 VAE、CPU offload、
30 步、CFG 3、shift 5、负向分支跳第 22 层。四张均为 1024²。

| 检查 | 请求端到端 | Worker 推理 | 加载 |
| --- | ---: | ---: | ---: |
| 中英海报首图 | 390.52s | 73.81s | 309.6s（含下载及校验） |
| 热重复海报 | 83.281s | 72.33s | 0s |
| JSON 布局 | 78.65s | 74.10s | 0s |
| 真实 Host 队列 | 81.4s | 74.02s | 0s |

18 个文件逐一校验通过；图像下载验证 SHA-256、PNG 尺寸，Host 落盘 `meta.json` 的
plan digest 与提交一致：`d7b66827ed0a61a506b46d229255d8668d76371a593eb4d318f28f42aa58d523`。
Host 使用现有 `private-worker` 方案；底层物理 GPU 由 Salad 租用，未伪造为已验收 Salad 镜像。

观察到 torch 单设备 allocator 峰值 16,092 MiB（约 15.71 GiB），这不是最低显存承诺，
不能据此开放 16GB GPU。RAM / 盘显示可能是宿主资源，未据此登记便携的最低需求。
未测试 24GB 卡的完整推理、其他尺寸或完整步数/CFG 区间。

人工样张检查：

- `moss-bilingual-poster.png`：“未来设计 / FUTURE DESIGN / 上海·2026”内容正确、清晰。
- `moss-warm-repeat.png`：“山海之间 / BETWEEN MOUNTAINS AND SEA”正确，但底部出现额外
  小号装饰文字；保留为质量局限，不宣称文字输出完全可靠。
- `moss-layout-json.png`：按官方 `label / caption / text / bbox` 格式提交；标题、英文副标题、
  蓝色球体和底部“上海 2026”位于要求的相对区域，没有测量逐像素框精度。
- `moss-host.png`：真实 SessionManager / JobQueue → Worker HTTP → SHA 校验 → 图片 / 元数据落盘。

取消检查提交双张任务后立即取消，终态 `cancelled`、0 产物；远端日志未出现该任务采样，
因此只证明入队或执行前取消收尾，**不证明采样中取消或保留当前张行为**。
本轮未覆盖长达 4096 token 的提示词、负向词效果、SLG 开关对照或本机 GGUF。

## 费用、清理与目录政策

成功节点按观察到的 running 时长和公开 GPU 费率估算约 $0.0743；其他已运行诊断节点
合计约 $0.27，全轮约 **$0.34**，不代替平台账单。Ada 未进入推理的错误计时不纳入可靠费用。
Kaggle 余额由探针前约 29.52h 变为约 29.51h，差约 0.01h，可能受统计粒度影响。

逐一确认本轮 `aigc-km-*` 组已删除，Kaggle 硬件 Kernel 为 missing。
最终账号查询发现其他并发任务的 `aigc-studio-*` 容器，本轮未操作它们。

MOSS `sft-cloud@1` 保持 `registered`、不自动推荐，把正向记录放入 `historicalEvidence`
并明确身份缺口：实验启动包和 allocator 环境没有完全纳入已发布固定方案身份；
资源门槛及设备/尺寸/参数覆盖仍不足。下一步应在发布镜像及固定加载环境上补齐验收后
再提升 `product`，无需重复调查模型文件本身。
Krea 继续等待现有账号获准访问，随后执行其独立出图与画质盲测。

## 修复后的离线收尾

- Worker 全套 731 项通过，包含 3 项 allocator 选择测试与 10 项 MOSS / Krea loader 测试。
- 模型构建 / 一致性、契约组 5/5、Salad Provider 11/11、Host 固定方案 11/11、源码包 16/16 通过。
- 工作台 `npm run build` 与 `site` 目录 `npm run build` 通过。
- `git diff --check` 无空白错误；并发修改按当前工作区共同校验，未覆盖其他任务的资源或代码。
