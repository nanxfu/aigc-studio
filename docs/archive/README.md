# 历史文档归档目录 (Archive)

本目录收纳历史版本演进、阶段性重构底稿与已废弃的产品设计规格。此处的文档**仅供追溯与技术复盘参考**，不作为当前代码实现与系统行为的现行标准。

---

## 目录索引

### 1. `2026-11-refactor/` (2026-11-10 阶段性重构底稿)
- **背景**：2026 年 11 月针对 `SessionManager`、`useStudio`、契约单一事实源及日志收敛实施的大规模重构。
- **包含文档**：
  - `findings-host.md` / `findings-client.md` / `findings-remote-test.md` / `findings-metrics.md`：重构前的各项问题诊断底稿与度量数据。
  - `REFACTOR_PROPOSAL.md`：A/B 阶段重构方案及完成记录。
  - `GPU_LIVE_VERIFICATION.md`：真机 GPU（2×T4）出图链路验证日志。
- **现行对应**：重构成果已全量合并入主干代码，最新架构与接口标准请以主干 `docs/ARCHITECTURE.md` 与 `docs/SPEC.md` 为准。

### 2. `legacy-specs/` (早期废弃设计规格)
- **`STUDIO_SPEC.md`**：0.2.x 早期关于极窄图标条、双侧栏、胶卷坞与焦点舞台的初始构想（已被单轨工作台取代）。
- **`UI_COPYWRITING.md`**：0.2.x 阶段旧版中英文案转换字典表（文案规范已统一收纳进 `docs/SPEC.md` 及前端代码 `web/dict/`）。
- **`STUDIO_V2_SPEC.md`**：前端工作台改版阶段的交互指导书（其有效规范已合并至 `docs/SPEC.md`）。

### 3. `LEGACY_PLUGIN_ROADMAP.md`
- **背景**：原 DSH 插件 `dsh-our-imagen` 从 0.2.0 到阶段十七的演进记录与真机验收档案。
- **现行对应**：独立桌面客户端 `aigc-studio` 的迭代计划与待办请以主干 `docs/ROADMAP.md` 为准。

### 4. `completed-plans/`（已完成阶段规划与历史设计稿）
- 收纳已交付验收的专项规划与历史重构/迁移规格（含代码审计 Phase 0–2 整改计划、性能埋点与设置页看板规划、独立客户端迁移规划等），现行约定以主干 `docs/ARCHITECTURE.md` 与 `docs/SPEC.md` 为准。

### 5. `reports/`（按日期留存的实机验收、审计与事故复盘）
- 收纳各阶段真实 GPU 实测报告、九维画质对比、外部审计复核与线上事故复盘（如 Salad 切换大模型事故记录），作为性能与显存基线的历史证据库。

### 6. `research/`（前置技术调研备忘）
- 收纳视频加速、模型量化、空间深度与动态打光等前置调研与选型论证记录。
