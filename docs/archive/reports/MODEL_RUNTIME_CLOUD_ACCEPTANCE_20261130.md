# 固定执行方案云端验收

日期：2026-11-30。按软件已配置凭证实跑 Kaggle 与 Colab；本轮跳过本机，不以本机资源缺口阻止云端验证。保留既有 63 张效果样张，仅补固定提交准备与新 Host 链路。

## 已通过的组合

| 方案 | 实际来源/设备 | 准备至 ready | 文生图 | 原生单参考 | 热机再出图 |
| --- | --- | ---: | ---: | ---: | ---: |
| Klein 4B distilled-cloud@1，极速 | Kaggle / 2×Tesla T4 | 224.664 s | 19.763 s | 33.181 s | 15.536 s |
| Qwen 2.1 turbo-cloud@1 | Colab / NVIDIA L4 | 286.785 s | 133.582 s | 64.186 s | 54.886 s |

均为 1024²。Klein 4 步 / CFG 1；Qwen 8 步 / CFG 1。时间为本次端到端请求观察，包含传输、编码与远端差异，不覆盖旧性能基线，也不将参考图场景和纯文生图混作统一稳态耗时。

执行链路为真实 `SessionManager` / Provider 上传当前源码包 → 固定 Diffusers 0.43.0 → 按维护表固定仓库提交下载 → 全部文件大小/哈希验证 → 本地加载 → Host `JobQueue.submitPrepared()` → 远端 HTTP 出图 → 产物/元数据落盘。参考图直接使用首张产物路径，热机再出图复用同一会话。

三个阶段的 plan 身份一致：

- Klein：`43d5cffeae48e278e71a8a47f05bb63958eb8ae2fbbdb3e832e0c4e18bad46cd`。
- Qwen：`cff31b082efd2d73a5bc881406a8377aec6d0f5fd278e12b93cae482208a5acd`。

六张 PNG 均验证 1024²、非空产物和元数据 digest。人工查看两款参考结果均输出雪景中的鹤；Klein 的鸟类外观有明显偏差，不能据一次参考调用宣称精确身份保持。此轮桥接结论与既有多参考、文字、透明效果证据分别保存，不扩大能力宣称。

## 环境与资源

- 两边 Diffusers 0.43.0，transformers 5.24.1、accelerate 1.16.0、PEFT 0.22.0、HF Hub 1.33.0。
- Kaggle torch 2.11.0+cu130；每卡分别报告空闲显存，不相加。结束时两卡空闲约 6830/4286 MiB；torch 报告的单设备 allocator 峰值 7928 MiB，不能解释成两卡总峰值。
- 10 秒周期采样观察到 Klein 两卡最大占用约 8081/10625 MiB，Qwen 单卡约 20270 MiB；这些是采样最大值，不作为真实峰值或最低配置保证。逐样本保存在报告中。
- Colab torch 2.14.1+cu130；期间记录 torch allocator 峰值 19519 MiB。另从运行中进程读取 VmHWM 36,539,028 KiB（约 34.85 GiB），这是单进程已观察高水位，不直接等同未来最低 RAM。周期采样的空闲 RAM、显存也不保证捕获瞬时最大值。
- Colab 此轮 CU 余额由约 192.11497 变为 191.83078，差约 0.28418 CU；收尾确认本轮 assignment 已释放，剩余 assignments=0，小时消耗速率=0。

Colab 启动期曾遇隧道握手失败，随后恢复；没有重新创建实例。Kaggle 极速会话已停止，另行查询确认 COMPLETE 后删除本轮 Kernel，并再次确认 missing；质量会话的调度另行记录。

## Base 质量档验收结果

应用户要求重跑 Klein 4B `base-cloud@1 / quality` Kaggle 双 T4 验收。首次运行在 `2026-11-30T10-13-57-252Z-kaggle/`：Kernel `mogudd/imagen-b864e06a` 获得双 T4，固定快照下载、哈希校验和 Base BF16 模型加载均完成，plan digest 为 `a1480dbe52400a289521851784947faa5d064c01275cd3d0ad242f9c9f5d7cb3`。但验收入口的单任务轮询上限只有 10 分钟，任务仍为 running 时脚本提前失败并清理 Kernel；这属于验收等待设置不足，不能记作模型推理失败或成功。

随后给 `tools/accept-runtime-cloud.mjs` 增加可配置的 `--job-timeout-minutes` / `--run-timeout-minutes`。重跑观察到两次新 Kernel 在 cloudflared 隧道建立阶段失败（`10-28-40-721Z-kaggle`、`10-29-23-739Z-kaggle`），一次在 GPU 队列等待满 25 分钟仍为 `QUEUED`（`10-29-59-037Z-kaggle`）。每个 Kernel 均由本次脚本清理，并确认终止或不存在；排队/隧道失败的 Kaggle 剩余配额未下降。

因此 Base 档当前证据状态是：**固定权重校验与双 T4 模型加载通过，Kaggle Host 出图验收未完成**。它不是模型推理失败，也不能登记为产品链路通过。计划保持 `registered` 且 `autoRecommend:false`。下一次应优先完成 Base 文生图，再按预算补参考图与热机复跑；无需重跑已通过的 Klein 极速或 Qwen，也不应为了绕过双卡固定拓扑擅自改成单卡。

## 对已通过档位的影响

Base 未完成不撤销、不降级 Klein `distilled-cloud@1` 极速档或 Qwen `turbo-cloud@1` 的验收；这两个方案仍按本文件上方记录的设备、版本、尺寸与操作范围保持 `product` 证据。影响仅限 Klein `base-cloud@1 / quality`：在完成出图验收前不作为自动推荐候选，也不宣称该档位的生成质量或完整 Host 链路已通过。显式请求仍由固定方案链路处理，但实际执行受 Kaggle 排队与隧道可用性影响。

## 实跑发现与修复

固定方案原先只在加载时检查引擎版本，却未保证启动安装器安装同一版本。Host 现根据固定 preload 自动注入 `diffusers==<version>`；维护方案的依赖安装失败时直接失败，禁止去掉约束改装最新版。旧无方案请求保留原有安装兼容行为。新日志逐文件记录固定快照校验进度，避免大权重校验期间无法判断是否前进。

依赖失败回归、Host 全量 53/53 步、Client 全量 35/35 步、契约组 5/5、Worker 全量 698 项与应用构建通过。当前两款云端方案维护政策提升为 `product` 并关联精确 digest，历史 partial 证据仍保留。自动推荐尚需按设备资源/操作范围制定发布条件；云端固定提交链路已实证通过，不再列为“尚未执行”。

## 原始记录与复用入口

- `bench-results/runtime-cloud/2026-11-30T09-25-45-915Z-kaggle/`：Klein 极速报告、三张图、Worker 日志和 Host 产物。
- `bench-results/runtime-cloud/2026-11-30T09-26-02-360Z-colab/`：Qwen 报告、三张图、Worker 日志、进程资源采样和 Host 产物。

目录沿用 Git 忽略规则；凭证与会话 token 不写入提交。可复用入口：

```powershell
node tools/accept-runtime-cloud.mjs --provider kaggle --model flux2-klein-4b
node tools/accept-runtime-cloud.mjs --provider colab --model qwen-image-2.1 --gpu L4
node tools/accept-runtime-cloud.mjs --provider kaggle --model flux2-klein-4b --variant quality --job-timeout-minutes 45 --run-timeout-minutes 120
```

脚本读取软件数据目录的 Colab 凭证与既有 Kaggle 客户端凭证，并在 finally 释放自己创建的实例；不会操作其它已有会话。存在可用 HF Token 时从软件工作区设置读取，只注入远端，不打印。
