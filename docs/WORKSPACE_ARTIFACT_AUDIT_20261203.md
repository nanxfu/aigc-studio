# 工作区未提交产物排查（2026-12-03）

本轮检查发现，未提交内容主要是多轮功能实施的源码、测试和少量正式素材。部分文档、生成文件和 GPU 验收分支已经提交，但原工作区的实现或模型原始定义尚未提交，形成了较大的 Git 工作区差异。检查期间还持续出现新的并发编辑，因此使用独立工作树冻结稳定内容并验证，保留正在变化的工作。

## 已归档的稳定内容

以下 8 个提交在本地 `master`，共涉及 55 个文件；本轮没有推送默认分支或发布新 Release。

| 提交 | 内容 | 判断依据 |
| :--- | :--- | :--- |
| `ecd0081` | Colab 申请 503 后按原请求核对、区分未分配/未知状态、清理失败指引 | Colab 16/16；保留未知申请的清理责任，不创建第二台实例 |
| `b795d27` | Lustify 原始模型定义补齐 FP16/Q8/Q4 与 Endgame 原版档 | 修复原始 JSON 和先前已提交生成文件不一致；模型资产检查通过 |
| `bdc44bc` | BigLust 雨夜人像海报、男性海报副本与来源记录 | 正式 WebP 素材和构建脚本来源对应；构建通过 |
| `7b98710` | TRELLIS.2 Worker、固定资产、Host 能力门禁、工坊 UI、瘦身构建/验收脚本 | Worker 744/744，Host 3D 17/17，协议/模型检查通过；真实浏览器提交/GLB/预览/2D 切换通过 |
| `66a2ab5` | 本机模型管理按模型归组、版本详情、目录摘要、清理和下载状态 | 本机模型管理 5/5、现有本机 GPU 20/20；修正测试写死旧目录数量的问题 |
| `8ffbdd0` | Salad 计费提示与官方计费文档链接检查 | 对齐当前 UI/官方链接，渲染回归通过 |
| `b217836` | Chroma Q6 基准配置、超时日志与容器查询重试 | 源码/JSON 检查；这是测试工具调整，不新增 GPU 性能承诺 |
| `c38ab91` | 全仓整改规划与路线图入口 | 作为待执行规划归档；文档明确每项问题仍需复现和核对最新源码 |

TRELLIS.2 的已验收镜像仍为 `trellis2-slim-sha-0d830ac` / 固定 digest，见 [瘦身验收](WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md)。`7b98710` 已把实现整合到本地默认分支，未重新构建或替换已验收镜像；正式 `worker-3d-v*` 标签仍待发布。

## 验证结果与边界

- 稳定快照的 `npm run models:check`、`contract:check`、Worker 镜像基线检查和客户端生产构建通过。
- Python Worker **744/744** 通过；其中包含 TRELLIS.2 的固定资产、原生能力检查、装配/导出/清理和镜像体积工具用例。
- JavaScript 完整离线组首次为 **97/102 文件通过**。其中 4 个失败在原 `eb84c7c` 基线复现：`check-client-tools.mjs` 的旧草稿舞台结构断言、`reference.mjs` / `import-client.mjs` 的参考图动作断言、`local-gpu-runtime.mjs` 的 TAE 资产映射断言。
- 第 5 个失败为 Electron 图片冒烟在完整组中未等到图片解码；原基线单跑 **5/5**，稳定快照单独复测也 **5/5**。记录为未稳定复现的冒烟时序问题，不将首次完整组报告改写成全绿。
- 真实 Chromium 的 TRELLIS.2 UI 提交 → Host → GLB → 材质预览/320px 缩略图 → 2D/3D 切换通过，无页面运行异常；使用协议模拟 GPU Worker，不新增租卡或真实模型生成费用。此前镜像实际 GPU 五样本证据仍见专项报告。

验证日志保存在本机 `.tmp/workspace-audit-stable-*.log`、`.tmp/workspace-baseline-*.log` 与 `.tmp/workspace-audit-trellis-browser-final.log`，按仓库约定忽略。验证中发生的独立工作树依赖路径和部分补丁提取问题均已修正，不当作产品缺陷或通过证据。

## 保留在工作区的并发工作

下列工作在本轮检查期间持续发生变化，尚未作为本轮稳定快照验收；不能仅因“文件很多”就一起提交：

| 方向 | 主要文件 | 待收口内容 |
| :--- | :--- | :--- |
| 本机模型自动准备后生成 | `server/local-gpu/setup.js`、`server/app.js`、`server/jobs/queue.js`、`web/logic/runConditions.js`、`test/model-preparation.mjs` | 下载与生成生命周期、取消/重试、错误契约和新测试需一起验收 |
| 助手模型选择与中断恢复 | `server/agent/*`、`server/routes/agent.js`、`shared/chat-history.js`、`web/studio/chat/*`、`web/studio/hooks/useChatThread.js` | 工具协议、对话持久化、模型选择和 UI 行为仍在联调 |
| 草稿去重、长期保存与产物绑定 | `web/logic/form.js`、`web/studio/sessionSnapshot.js`、`web/studio/hooks/useStudioForm.js`、`web/studio/useStudio.js`、草稿专项测试 | 原去重修改正在扩展为重启恢复/完成任务绑定，需按最终实现验证 |
| 本机采样/模型卡与参数显示 | `shared/variants.js`、`shared/local-gpu-assets.js`、`web/studio/modelPicker/*`、`web/studio/rail/ParamsSection.jsx` | 采样配置、精度显示和生成请求保持一致 |
| 作品库合集与导出 | `server/library.js`、`server/libraryExport.js`、`server/routes/library.js`、`web/studio/Gallery.jsx`、`CollectionBar.jsx` 与合集测试 | 检查期间新增的工作，保留给对应实施流程 |

同一文件可能同时含已提交部分和后续并发改动，例如 `queue.js` 的 TRELLIS.2 门禁已提交，模型自动准备部分仍是工作区改动。`CHANGELOG.md`、`SPEC.md` 和双语文案中的后续功能说明同样保留，不提前宣称验收完成。工作区状态会随并发任务继续变化，本表不是固定文件数量承诺。

## 临时文件与正式素材

名为 `{` 的零字节文件已删除，它不包含工作成果。`.tmp/` 的探针/测试日志/临时工作树、`bench-results/` 的 GPU GLB/PNG/截图，以及 `dist/`、`test/.build/`、`node_modules/` 均已被 Git 忽略，不进入提交。正式模型海报及其来源说明属于产品素材，已随对应提交归档。
