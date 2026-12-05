# 本机 RealVisXL 生成预览验收（2026-12-02）

本轮修复用户反馈的“本机 RealVisXL 生成时没有中间图，两张结果在最后一起出现”。此前只接通 Python Diffusers Worker 的 JPEG 预览，本机 stable-diffusion.cpp 既未请求原生预览，也未在桥中转发；共享校验还仅接受 JPEG，原生 PNG 无法显示。

## 修复

- `server/local-gpu/bridge.js` 给原生生成请求增加 `preview: 'proj'`、`preview_interval: 1`。投影预览直接读取潜空间，不加载额外预览模型，也不逐步运行完整 VAE。
- 从原生 `/sdcpp/v1/jobs/:id` 读取 `preview.b64_json / step / total_steps`，检查图片头和边界后，转为 Host 的 `preview`。同任务迟到的旧步数不会覆盖新预览；最终解码期间保留最后一张，终态清理。
- `shared/generation-preview.js` 接受本机 PNG 和 Worker JPEG，仅允许内联数据。JPEG 上限保持 48,000 字符，PNG 上限 384,000 字符，两者宽高均不超过 256。
- 最终结果依旧使用原有结果通道，预览不算作额外图片，不进入作品库或队列持久化。

## 实机验证

借用桌面已加载的本机 Vulkan sd-server，不停止、切换或接管桌面的模型与进程。新协议桥和最新 Standalone Host 使用独立数据目录与工作区，页面通过正常 `/api/state` 轮询展示真实推理结果，没有替换 API 响应。

1. RealVisXL V5 Lightning Q8，512×512、5 步：原生 API 在任务完成前收到 5 张不同的 64×64 PNG。第一张约 9.4 秒，最终结果约 25.6 秒。报告：`bench-results/generation-preview/local-native/report.json`。
2. 测试期间桌面用户切到了 RealVisXL V5.0 Base Q8，后续完整验收跟随已加载的质量档，未切回旧模型。512×512、20 步、连续两张：Host 收到 38 张不同中间图，浏览器实际加载了 38 张。第一张可见截图约 10.2 秒，整批完成约 110.3 秒，最终产物恰好两张。报告：`bench-results/generation-preview/2026-12-02T12-56-51.531Z/report.json`；截图为同目录 `browser-preview-*.png`。

首次 UI 验收误停在新用户引导，修正隔离 Host 的 onboarding 设置后重跑；该次没有提交推理。另一次因桌面忙碌而拒绝测试，也未提交任务。完整验收结束后隔离 Host、桥和浏览器均已停止，桌面引擎仍由原桌面持有。本轮没有调用商业 API 或租赁云端 GPU。

## 回归与生效

本机 runtime 离线回归通过，新增覆盖原生请求参数、运行中 PNG 预览、最后解码保留、旧步数、过大图片和终态清理。客户端预览 5/5、任务链路 54/54 通过；Web 构建通过。

后端代码在 Host 启动时加载。当前桌面必须完整退出并重新打开；仅刷新前端无法更新已运行的本机桥。已安装发行版还需包含本次源码改动的应用构建。
