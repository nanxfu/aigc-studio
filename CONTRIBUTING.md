# 贡献指南 (CONTRIBUTING)

欢迎向 **AIGC Studio** 提交 Issue、文档改进或 Pull Request。开始前建议先浏览 [`docs/README.md`](docs/README.md) 与 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)，快速了解模块边界与单一真相源约定。

## 开发环境准备

- **Node.js**：`>= 20.0.0`（CI 与发布使用 Node 22）
- **Python**：`>= 3.11`（仅在修改 `worker/` 或运行 Python 单测时需要）

```bash
git clone https://github.com/nanxfu/aigc-studio.git
cd aigc-studio
npm ci
npm run dev
```

常用局部开发命令：

- `npm run dev:web`：仅启动 Vite 前端开发服务
- `npm run dev:server`：仅启动本地 Node.js Host
- `npm run preview`：启动隔离预览（含场景回放，不触发真实 GPU 计费）

## 目录与契约约定

1. **不要手改生成产物**：修改 `models/` 或 `shared/contract.js` 后，必须重新生成并校验：
   ```bash
   npm run models:build && npm run models:check
   npm run contract:gen && npm run contract:check
   ```
2. **中英双语同构**：新增或修改 `web/dict/zh.js` 文案时，必须同步更新 `web/dict/en.js`，客户端测试会自动校验键集合一致。
3. **文档同步与闭环**：新增路由或错误码须同步更新 `docs/SPEC.md`（由 `test/check-contract.mjs` 自动校验）；完成规划后请同步勾选 `docs/ROADMAP.md` 并将完结计划归档至 `docs/archive/completed-plans/`。
4. **切勿提交敏感与本地文件**：`.env`、`.credentials/`、`.tmp/`、`bench-results/`、`AGENTS.local.md` 均已忽略，请勿强制入库。

## 提交前验证

提交 PR 前请至少在本地跑通相关离线验证组：

```bash
npm run models:check
npm run contract:check
npm run test:contract
npm run test:client
npm run test:host
npm run test:worker
npm run build:web
```

如修改了官网 `site/`，请在 `site/` 目录下执行 `npm run build`。

## 提交规范与 PR 建议

- Commit 信息推荐使用 Conventional Commits：`feat(scope): ...`、`fix(scope): ...`、`docs(scope): ...`、`refactor(scope): ...`、`chore(scope): ...`。
- 单个 PR 尽量聚焦一个主题（一个缺陷修复、一项功能收口或一组文档更新），在 PR 描述中注明你跑过的验证命令与结果；涉及界面改动请附带浅/深色截图。
- 如发现问题但暂不打算提代码，请优先使用对应 Issue 模板，并在 Bug 报告中附上应用内「查看运行日志 → 复制诊断信息」的脱敏快照。
