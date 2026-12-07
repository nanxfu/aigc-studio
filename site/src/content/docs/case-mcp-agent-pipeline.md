---
title: 实战 5：MCP 自动化资产管线与创作助手多步流水线
shortTitle: 实战：MCP 与多步流水线
description: 用 10 个内置 MCP 工具让 Claude Desktop / Cursor 一句话完成生图、批量抠图与本机转 SVG 落盘，或在桌面端用多步流水线确认卡串联出图与工坊加工。
track: scenario
category: 开发者与自动化
order: 105
readTime: 5 分钟
audience: 开发者 / AI 工作流用户
costHint: ¥0（本地 MCP + Kaggle / 本机算子）
features:
  - 10 个标准 MCP 工具
  - imagen_workshop 批量工坊
  - 领域 Skill 按需加载
  - 多步流水线确认卡
updatedAt: "2026-12-08"
---

本文演示两条自动化资产生产路径：在桌面端通过创作助手串联出图与工坊加工，以及在 Cursor / Claude Desktop 中通过内置 MCP Server 直接将素材写入项目目录。

![主工作台左侧参数栏与助手布局](/assets/docs/studio-workbench.webp)

## 流程 A：在桌面端用创作助手跑多步流水线

当任务同时包含出图与后处理时，无需在工作台和工坊之间手工来回切换，直接用创作助手按序串联：

1. **点击场景快启**：在创作助手空态页点击 4 枚人群场景快启芯片之一（例如「像素游戏道具包」或「固定画风角色多动作」）。
2. **加载指南并核对资产**：助手自动调用 `agent_load_skill` 按需加载对应领域的工作流指南，并先执行只读工具 `imagen_loras` 与 `imagen_poses`，核对本地 LoRA 配方与 5 视角姿势。
3. **审阅多步流水线确认卡**：核对完成后，界面弹出**多步流水线确认卡（`ui_propose_pipeline`）**，清晰列出主出图与后处理步骤。
4. **勾选步骤并启动**：在卡片上勾选或取消可选后处理步骤（如抠图、转 SVG），点击「启动流水线」，系统即按顺序自动执行完毕。

## 流程 B：通过 MCP 让 Cursor / Claude Desktop 直接交付项目素材

AIGC Studio 内置 MCP Server（入口为 `node mcp/server.mjs`）现已暴露 **10 个标准工具**，与桌面端创作助手共享 `shared/tool-specs.js` 单源 Schema，两侧工具定义与参数约束保持一致。

### 10 个内置工具概览

- **基础工具（7 个）**：生图、批量生成、放大、配方、会话、历史、取消。
- **只读查询（2 个）**：`imagen_loras`（读取本地 LoRA 配方）、`imagen_poses`（读取 5 视角姿势）。
- **工坊加工（1 个）**：`imagen_workshop`，支持单图与 `paths` 批量执行以下 5 类算子：
  - `cutout`：抠图
  - `pbr`：PBR 贴图
  - `depth`：深度图
  - `relight`：重打光
  - `vectorize`：本机零显存转可编辑 SVG（单张模式支持 `saveTo`，直接将 `.svg` 写入项目相对路径）

### 指令示例：在 Cursor 中一键生成并落盘 SVG

在已配置 `node mcp/server.mjs` 的 Cursor 或 Claude Desktop 中，直接发送自然语言指令：

```text
请先用 flat-ui-icon 配方生成 1 张扁平盾牌图标，再调用 imagen_workshop(op="vectorize", saveTo="src/assets/shield.svg") 零显存转成可编辑 SVG，直接写入当前项目的 src/assets/shield.svg。
```

实际执行链路：

1. MCP 客户端调用生图工具，套用 `flat-ui-icon` 配方生成扁平盾牌图标。
2. 客户端拿到输出图片路径后，自动调用 `imagen_workshop(op="vectorize", saveTo="src/assets/shield.svg")`。
3. 本机算子零显存完成矢量化，并将可编辑的 `.svg` 直接写入前端源码目录，跳过手动导出与拷贝。

## 路径选择参考

| 使用场景 | 推荐方式 | 关键特征 |
| --- | --- | --- |
| 桌面端按场景出图并按需裁剪后处理 | 创作助手多步流水线 | 快启芯片 + 领域 Skill + 确认卡可视化勾选 |
| 开发时顺手生成图标、批量抠图或直写仓库 | Cursor / Claude Desktop + MCP | `paths` 批量加工、`saveTo` 直达项目相对路径 |
