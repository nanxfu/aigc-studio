# 模型与出图档位维护验收（2026-11-30）

结论：阶段 1 完整离线回归通过；RealVisXL Q4 在 AMD Radeon 880M / Vulkan 上的指定 Host HTTP 链路通过。其它 10 个方案未在本次重新执行；已有云端和 CLI 数据继续有效，具体见 [历史实测复用清单](MODEL_RUNTIME_HISTORICAL_EVIDENCE.md)。维持所有方案 `autoRecommend: false`。

本次不改变全局应用配置，不接管生产解析，不启动云端 GPU。完整原始结果位于工作区 `bench-results/model-runtime-acceptance/2026-11-30T04-16-22-178Z/`：`report.json`、逐轮日志、9 张图片、`image-inspection.json`、`cancel-report.json`、`offline.log`、`worker.log` 和验收脚本副本。该目录按仓库规则被 Git 忽略，本记录保留可审阅的验收摘要。

## 环境与执行身份

| 项目 | 实际值 |
| --- | --- |
| 设备 | AMD Radeon(TM) 880M Graphics |
| 驱动 | 32.0.31019.2002 |
| 系统 RAM | 28,457 MiB；开始时可用约 10,221 MiB |
| 本次关联方案 | `realvisxl-lightning/lightning-local-q4@1` |
| 方案 digest | `a191cffaf03cc5c8e1143c3ed67967fdfadac9d1a77e0ec06b094cd7e2614cbc` |
| 引擎 | stable-diffusion.cpp commit `52491bd`，Vulkan |
| 引擎归档 SHA-256 | `976ed26dfc06c16b720fdf272d6445cdd7fe42056f2b1f53e4359e25d5a1d1f1` |
| 执行配置 | `paramsBackend=disk`、`vaeTiling=true`、8 threads |
| 输出 | 1024×1024、4 steps、CFG 1 |

主权重与 VAE 全文件 SHA-256 均与现有资产表一致。引擎归档哈希与 CLI commit 也一致。全局应用当前配置仍指向 `79dc7ca`，本次通过 `.tmp/local-gpu-live` 和临时 Host 配置使用新引擎，未改用户的全局配置。

方案 digest 记录为本次证据关联身份；生产输出尚未由新解析器绑定方案。本次实际参数驻留、分块、线程和驱动记录在证据里，不能把局部通过扩大成所有运行配置或后端通过。

## 三轮真实 Host 验收

每轮新建隔离数据目录/工作区和原生进程，通过真实 `server/standalone.js` HTTP 接口完成：保存本机来源、启动、文生图、图生图、局部重绘、查询历史、断开和确认进程退出。

| 项目 | 第 1 轮 | 第 2 轮 | 第 3 轮 | 中位数 |
| --- | ---: | ---: | ---: | ---: |
| 会话 ready | 1.59 s | 0.81 s | 1.30 s | 1.30 s |
| 文生图 | 47.05 s | 49.52 s | 37.20 s | 47.05 s |
| 图生图 | 49.47 s | 61.95 s | 42.96 s | 49.47 s |
| 局部重绘 | 61.97 s | 61.96 s | 49.61 s | 61.96 s |

计时包括 Host 提交/轮询/落盘开销。会话 ready 不等于模型已完成首次加载；首次加载成本可能计入第一张任务。这里的“冷”仅指新进程，权重已经下载、操作系统文件缓存未清除，不代表首次下载或整机冷启动。

9 张产物均经 Pillow 完整解码，尺寸正确，为非空白 RGB PNG。图生图历史标记 `inpaint=false`；局部重绘 `inpaint=true`、强度 0.9；每轮断开后对应原生进程均退出。

视觉检查：文生图包含雨窗、灯与座位；图生图改变窗边布局及光线；局部重绘生成橙色扶手椅、外围构图保留。样张整体柔和、偏暗，这不是跨精度/跨模型质量优胜的证据。

前两轮三种操作分别得到相同像素；第三轮在相同记录参数下有变化。已保留逐图 pixel SHA-256，原因尚未建立，不能据此承诺逐像素复现。

## 取消与清理

另开一轮真实 Host：运行 3 张批次时，排入第二个任务并立即取消，再在首个任务开始 3 秒后请求合作式停止。

- 排队取消返回 `dequeued`，状态立即为 `cancelled`。
- 运行中取消返回 `cooperative`；当前一张完成并落盘，后续两张未生成。
- 从请求取消到收尾约 40.05 秒，最终为 `cancelled`，再次取消返回 `already-finished`。
- 取消后会话保持 ready；断开后未发现残留 `sd-server.exe`。

这符合当前合作式取消语义，不能解释为立即中断采样。

验收操作已经沉淀为 `test/local-gpu-host.mjs` 的可选 `AIGC_LOCAL_GPU_CANCEL_CHECK=1` 路径。本次实际取消证据由独立的 `cancel-live.mjs` 执行，其副本和日志保存在原始结果目录。

## 离线验收

- `npm test`：90/90 步通过，涵盖 contract、client、host 组及 Electron 图片冒烟。
- `npm run test:worker`：686/686 项通过。
- 本次新增取消验收脚本与永久脚本均通过 `node --check`。

## 验收边界与后续

Klein、Qwen 和 Q8 权重没有本机缓存，本次未下载或执行；未创建付费实例。这不表示缺少历史实测：已找回 7 款模型 63 张九维度样张、Klein 参考图 HTTP 报告和 Qwen CUDA CLI 能力/失败记录。迁移应优先复用，按执行身份与范围补关联，仅补测变更和缺口，不将其余 10 个方案统一视为“从未验证”。

本次没有测得 UMA/每卡峰值显存、系统峰值内存、临时磁盘高水位，也未验收下载中断续传、扩图、适配器或透明输出。资源表未知值继续保留，未将本机 4 GB 的 CIM AdapterRAM 当作 UMA 实际可用显存。

RealVisXL Q4 可以记为“此设备和配置下的旧生产 HTTP 链路通过”。由于新方案尚未接管准备/队列/元数据、完整推荐范围与资源验收也未完成，模型目录仍保持 registered，不升级为自动默认。阶段 2 可据此推进固定方案的 Host 接入，再补齐资源与核心能力范围后开放局部推荐。
