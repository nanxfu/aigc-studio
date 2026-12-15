# AIGC Studio MCP Server

把工作室能力以标准 **MCP（Model Context Protocol）** 暴露给外部 Agent（Claude Desktop / Cursor / DSH 等）。

MCP 进程只做「协议适配」：通过 `runtime.json` 发现本地服务的端口与 Token，调用已鉴权的
`http://127.0.0.1:<port>/api/*`。它**不**持有队列 / 会话 / GPU 状态，因此外部 Agent 与桌面
工作台共享同一份会话、任务与产物目录。

## 前置条件

- Node ≥ 20；
- AIGC Studio 已启动（应用启动成功后会写入 `<dataDir>/runtime.json`，退出时删除）；
- 本地服务与 MCP 使用同一个数据目录（安装版默认 `%APPDATA%\aigc-studio`）。

## 配置

```bash
# 打印可粘贴的 Claude Desktop / Cursor 配置
node mcp/server.mjs --print-config
```

输出示例：

```json
{
  "mcpServers": {
    "aigc-studio": {
      "command": "node",
      "args": ["C:\\Program Files\\AIGC Studio\\resources\\app\\mcp\\server.mjs"],
      "env": { "AIGC_STUDIO_DATA_DIR": "C:\\Users\\<you>\\AppData\\Roaming\\aigc-studio" }
    }
  }
}
```

把 `mcpServers` 段合并进客户端配置（Claude Desktop：`claude_desktop_config.json`；Cursor：
`~/.cursor/mcp.json`），重启客户端即可看到 14 个 `imagen_*` 工具、4 个领域 Prompts 与 3 个只读 Resources。

自定义发现文件位置：

```bash
node mcp/server.mjs --runtime D:\somewhere\runtime.json
# 或设置环境变量 AIGC_STUDIO_RUNTIME
```

## 工具

| 工具 | 本地 API | 说明 |
| :--- | :--- | :--- |
| `imagen_generate` | `POST /api/generate` + `GET /api/job` | 文生图；同步 `waitSeconds` 默认 60、上限 300，异步 MCP Task 可分段续期至 1800 秒 |
| `imagen_upscale` | `POST /api/generate`（`tool=upscale`） | 源图必须在工作区 `outputs/` 内 |
| `imagen_batch` | `POST /api/jobs/batch` + `GET /api/job` | 批量入队、单条失败隔离、共享总等待预算 |
| `imagen_recipes` | 本地 `shared/recipes.js` | 纯函数，不请求服务 |
| `imagen_session` | `GET /api/state`、`POST /api/session/start|stop` | `action: start \| stop \| status` |
| `imagen_history` | `GET /api/history` | 最近产物路径与提示词 |
| `imagen_cancel` | `POST /api/job/cancel` | 排队/运行中语义与 UI 一致 |
| `imagen_workshop` | `POST /api/workshop/op` / `POST /api/workshop/vectorize` | 工坊抠图 / PBR / 深度 / 重打光 / 本机 SVG 矢量化 |
| `imagen_loras` | 本地目录 + `GET /api/local-gpu/loras` / `/api/lora-recipes` | 只读检索内置风格 LoRA、本地 LoRA 与配方 |
| `imagen_poses` | `GET /api/poses/catalog` | 只读检索 5 视角姿势库 |
| `imagen_mesh3d` | `POST /api/generate`（`tool=mesh3d` / `mesh3d-paint`）+ `/api/mesh3d/optimize` | 透明底单物体图转 3D `.glb`、已有白模重烘焙 PBR（`action="paint"`）及可选减面 |
| `imagen_pipeline` | `POST /api/generate` + `/api/workshop/op` + `/api/workshop/vectorize` | 支持 `paths` 或 `generate` 起步，串联 `presetId` / 自定义 `steps`（含 `upscale`）并直接落盘交付 |
| `imagen_job_status` | `GET /api/job` | 只读查询任务实时状态、采样进度、产物路径与错误码 |
| `imagen_video` | `POST /api/generate`（`tool=video`）/ `POST /api/video/concat` | Shot Studio 文/图生视频（首尾帧）与多镜头无损拼接 |

桌面端内置 **设置 → MCP 接入** 中心：自动检测 Node.js ≥ 20 与入口脚本、一键非破坏性合并写入 Cursor / Claude Code / Claude Desktop / Windsurf / Antigravity 配置，并实时显示外部 MCP 调用与任务动态。

默认返回文本（工作区相对路径 + 本机绝对路径 + 可读摘要）。`imagen_generate` / `imagen_batch` / `imagen_upscale` / `imagen_workshop` / `imagen_mesh3d`
支持可选参数 `includeImage: true`，追加图片内容块；默认关闭，避免几 MB 的 base64 卡住客户端。
`imagen_generate` / `imagen_batch` / `imagen_upscale` / `imagen_workshop` / `imagen_mesh3d` / `imagen_video` / `imagen_pipeline` 还支持 MCP 专属可选参数 `exportTo`（可传外部代码库相对路径或绝对路径），由 MCP 进程直接将最终 PNG / SVG / GLB / MP4 落盘到外部工程目录，不经过服务端工作区沙箱。
异步长任务支持 MCP Tasks（`tools/call` 携带 `task` 参数）：客户端通过 `tasks/get` / `tasks/result` 轮询进度与结果，`tasks/cancel` 会联动调用 `POST /api/job/cancel` 中止底层 GPU 任务。

## Prompts 与 Resources

- **Prompts**（`prompts/list`、`prompts/get`）：直接暴露工作台内置的 4 份领域工作流 Skill（`game-assets` / `character-sheet` / `ecommerce-graphic` / `short-video`），支持可选参数 `goal` 追加创作目标。
- **Resources**（`resources/list`、`resources/read`，只读）：
  - `aigc://workspace/history`：当前工作区最近 20 条作品记录（`GET /api/history`）；
  - `aigc://session/state`：当前算力来源、GPU 会话与队列状态快照（`GET /api/state`，不含任何密钥）；
  - `aigc://models/catalog`：当前可见图像、视频与 3D 模型预设目录（在线优先读取宿主动向目录，离线自动降级内置目录）。

## 安全边界

- 只连回环地址：`runtime.json.origin` 不是 `127.0.0.1` / `localhost` / `::1` 直接拒绝；
- Token 只放 `Authorization: Bearer` 请求头，不写日志、不进错误文本、不进 MCP 返回值；
- 工具参数由本地服务再次校验（路径逃逸、体积、模型能力），MCP 不做「信任转发」；
- stdio 通道不能有噪声：所有日志写 stderr，`console.log` 一律禁用；
- `runtime.json` 权限 0600，正常退出时删除；崩溃残留由 `pid` 存活检查识别为 stale。

## 常见错误

| 现象 | 原因与处理 |
| :--- | :--- |
| `runtime_missing` | 应用未启动，或 MCP 的 `AIGC_STUDIO_DATA_DIR` 与应用的 dataDir 不一致 |
| `runtime_stale` | `runtime.json` 里的 pid 已退出（应用崩溃残留）；重启应用即可覆盖 |
| `runtime_invalid` | 文件损坏 / schema 不匹配 / origin 不是回环；删除文件后重启应用 |
| `unauthorized` | 应用重启换了 Token，而 MCP 进程仍持旧值；重启 MCP 进程 |
| `unreachable` | 本地服务端口不可达（应用正在退出 / 防火墙拦截本机回环） |
| `timeout` | 生成超过 `waitSeconds`；用返回的 jobId 稍后查 `imagen_history` |

## 手动验证

```bash
# 1) 启动应用（或 npm run dev:server）
# 2) 用 SDK 自带的 inspector 或任意 MCP 客户端连接
node mcp/server.mjs

# 3) 最小 JSON-RPC 冒烟（每行一条消息）
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
```
