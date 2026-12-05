# 模型与出图档位维护：阶段 1 交付记录

日期：2026-11-30。范围：维护数据、兼容投影、离线解析与回归。生产执行仍走原来的 `resolveVariant`；本阶段没有接管下载、启动、队列或产物元数据。

后续更新：阶段 2 已完成 Host 显式方案请求的执行绑定，详见 [Host 第二阶段记录](MODEL_RUNTIME_HOST2_REPORT.md)。本文继续描述阶段 1 交付时的边界；旧请求仍保留兼容执行路径。

验收补充：完整离线回归 90/90 步、Worker 686/686 项通过；RealVisXL Q4 在 AMD 880M / Vulkan 的三轮 1024² HTTP 出图/编辑、取消和清理通过。范围、计时、样张及未覆盖项见 [2026-11-30 验收记录](MODEL_RUNTIME_ACCEPTANCE_20261130.md)。该结果未启用自动推荐。

本轮状态：已完成并收口。阶段 2 的 Host 接入、准备/队列/历史绑定和精度入口收敛属于下一轮；以历史证据复用为起点，不要求全量重新出图。

提交范围包含已存在但未提交的本机 Q4/Q8 资产与兼容依赖（逐组件路径、Qwen 视觉编码器/单参考限制及云端全精度规则），以便三款维护数据在独立检出后可构建。其它界面、草稿、作品库与重打光工作保持独立。提交前另将 Git 暂存内容导出到隔离目录，模型生成检查、契约组 5/5、本机运行时/变体/队列等待/会话回归和应用构建通过，未依赖剩余界面修改。

## 覆盖的模型与方案

| 模型 | 档位/版本 | 执行组合 | 维护状态 |
| --- | --- | --- | --- |
| FLUX.2 Klein 4B | 极速/distilled；质量/base | 两个云端 Diffusers 方案、四个本机 Q4/Q8 方案，共 6 个 | registered；不自动推荐 |
| RealVisXL V5 Lightning | default/lightning | 本机 Q4/Q8，共 2 个 | registered；不自动推荐 |
| Qwen-Image 2.1 | default/turbo | 云端 BF16、本机 Q4/Q8，共 3 个 | registered；不自动推荐 |

其它五款模型继续使用原来的资产契约。RealVisXL 与 SDXL Lightning 保持独立身份。没有为 Klein 9B 新增 Base 档，也没有把精度差异当成新用户档位。

模型唯一编辑来源是相应的 `models/<id>.json`：新增 `runtimePlanSchemaVersion / editions / generationTiers / runtimePlans / runtimePolicy`。本机组件引用 `shared/local-gpu-assets.js` 的文件键，不复制 URL、大小或哈希。云端登记了通过 Hugging Face 元数据接口核对的固定提交和文件清单；大文件使用 LFS SHA-256，小配置使用明确标注算法的 Git blob SHA-1，不将两者混称。元数据登记不表示本机已下载并复核全部云端文件。

## 数据契约与维护方式

`shared/runtime-plan-schema.js` 是阶段 1 的可执行校验契约，由 `loadModels()` 调用。校验覆盖：

- 模型版本引用、单档/双档结构、恰有一个默认档、方案 ID 和正整数 revision。
- 固定来源 revision、文件字节数/哈希、组件角色和独立精度，以及引用的本机资产归属。
- 固定引擎版本、后端、加载器与加载选项；逐方案的采样范围、能力、尺寸与 GPU 拓扑。
- 按来源限定的旧标识和别名唯一性。Klein 本机 `full/auto` 映射蒸馏 Q4；RealVisXL/Qwen 本机 `full` 映射默认 Q4。
- 推荐政策、证据的设备/后端/操作/尺寸/参考数量/采样/适配器范围；没有合格证据的方案不能成为自动默认。

`runtimePolicy` 保存推荐顺序、是否允许新任务、是否自动推荐以及验证记录，不进入执行 digest。模型版本、解析后的文件、引擎归档、组件、加载配置、采样、资源和能力进入 SHA-256 digest。

`shared/runtime-plans.lock.json` 是追加式修订台账。已有 `model/plan@revision` 的 digest 改变时，普通构建和显式更新台账都会失败，必须增加 revision。首次增加方案或修订后运行：

```powershell
npm run models:build -- --update-plan-lock
npm run models:check
```

台账只保留历史摘要；完整历史方案的归档与执行恢复属于阶段 4，不能仅凭摘要恢复旧权重加载配置。

旧 `variants` 已从 Klein 可编辑顶层移出，构建器从 `runtimePlans[].compatibility.variant` 与该方案的采样字段投影；其它本机精度仍复用原文件表的兼容投影。`compatibility.variant` 内的 pipeline/标签是迁移适配描述，阶段 2 接管执行后应收敛这部分字段，不将其作为新增方案的独立维护入口。三款模型顶层 pipeline 暂留，保证旧默认和旧客户端行为一致。

## 纯解析的边界

`shared/runtime-plans.js` 的 `resolveRuntimePlan(model, request, environment)` 不访问网络、不探测硬件、不启动会话。输入必须固定 `providerId`；其余环境事实包括实际后端、引擎版本、各卡可用显存、RAM、可用磁盘和已缓存资产哈希。

- 只给档位：只在该来源和档位中筛选，要求自动推荐验收及其适用范围成立。
- 只给旧 variant：按兼容表映射，公开结果标 `compatibilityOnly: true`；可用于新旧输出对照，不代表推荐。
- 两个字段冲突：返回 `tier_variant_conflict`。都未给：保留旧 `full` 映射。
- 能力、许可、引擎或资源硬限制不满足：返回方案级原因，不换模型、换来源或降档。
- 环境或能力未知：返回 `unknown` 与 `inspect-environment` 动作；没有证据的耗时/费用为 null，不发出生成动作。
- 已满足约束：按维护优先级、缓存增量和稳定 ID 确定性选择。下载按资产哈希去重，嵌入式编码器不重复计费/计量。

公开结果与内部方案分别返回。公开结果不包含 pipeline、组件文件地址和内部维护表；现有 `PUBLIC_PRESETS` 连新增档位字段也暂不输出，以保持客户端快照一致。

## 兼容证据与验证

迁移前捕获当前工作区的真实生成数据，逐项对照后保存规范化 SHA-256 快照于 `test/fixtures/runtime-plan-legacy-snapshots.json`。8 款模型的公开数据和剔除新增维护字段后的 Host 数据均一致。此快照包含开始本迭代时已有的未提交修改，不以较早 Git HEAD 代替当前基线。

离线验证：

- `npm run test:contract`：5/5 步，包括新增维护方案检查 18/18、原精度检查 17/17。
- `node test/local-gpu-variants.mjs`：共享下载、桥接精度、就绪和质量档路径通过。
- `node test/check-client-quality-tiers.mjs`：来源往返、LoRA 冲突、参数记忆和准备 Q8 路径通过。
- `npm run models:check`：资产生成物与修订台账一致。
- `npm run build:web`：应用构建通过；仍有现有的大包体积提示。客户端测试打包仍有既有 CJS `import.meta` 提示。

## 未验证项与阶段 2 前置工作

11 个方案在新目录仍保持 `registered`、`autoRecommend: false`，但项目已有的 CLI、HTTP 和效果记录继续有效。核对到 7 款模型 63 张九维度样张、Klein 云端原生参考图报告，以及 Qwen 旧 CLI 编辑/透明输出与多参考失败证据；见 [历史实测复用清单](MODEL_RUNTIME_HISTORICAL_EVIDENCE.md)。缺少新 digest 不要求整套重测，应先恢复执行身份/适用范围并关联历史，之后只补变更和新链路缺口。测试中合成的 recommended fixture 仅验证选择规则，不写入模型目录。

未知项显式保留：RAM、完整运行磁盘/临时空间需求、云端每卡显存、透明输出与适配器的方案级验证。云端 Klein 双卡拓扑是旧加载描述的兼容基线，不代表宣称单卡不能运行；本机显存门槛来自现有估算，不当作实测。Qwen 本机最多 1 张原生参考，云端当前协议最多 2 张；两个上限是执行链路支持声明，仍需各设备能力验收。

阶段 2 应先补齐目标设备上的产品 HTTP 与核心能力验收、资源需求和同一方案的下载/启动/执行绑定，再启用该范围内的自动默认并隐藏普通界面的精度选择。还需固定队列与历史方案、处理新增下载/费用反馈；这些工作不由本次离线通过替代。
