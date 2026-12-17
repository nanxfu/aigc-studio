# 贡献指南 (CONTRIBUTING)

欢迎向 **AIGC Studio** 提交 Issue、文档改进或 Pull Request。开始前建议先浏览 [`docs/README.md`](docs/README.md) 与 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)，快速了解模块边界与单一真相源约定。

## 开发环境准备

- **Node.js**：`>= 24.0.0`（CI 与发布使用 Node 26）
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

提交 PR 前建议直接跑与 CI 同口径的一键门禁（`npm run check`，约 3–5 分钟）：

```bash
npm run check
```

只想快速迭代时可用 `npm run check:fast`（Biome + 依赖单一来源 + 同步检查 + 契约测试）。分项命令：

```bash
npm run lint:deps       # Python 依赖在 requirements 与 workflow 安装行间一致
npm run models:check
npm run contract:check
npm run test:contract
npm run test:client
npm run test:host
npm run test:worker
npm run build:web
```

### 本地钩子（把 CI 红灯前移）

仓库自带 `lefthook.yml`，`npm install` 后会自动安装（也可手动 `npm run hooks:install`）：

- **pre-commit**：只对暂存文件跑 Biome / Ruff，秒级；
- **pre-push**：跑 `npm run check`（完整并行离线门禁）与 `node tools/prepush-release-tag.mjs`（仅在推送 `v*` / `hot-v*` 发版 Tag 时拦截校验版本号、更新说明与 `SHELL_ABI` 冷更边界），push 前就能发现与 CI 同样的红灯。

钩子安装失败不会阻断 `npm ci`（CI 环境会跳过）；完整门禁始终由 GitHub Actions 兜底。

### Python 依赖与工具版本（单一来源）

CI 的 Python 包版本只允许在两处维护，改动后用脚本校验，禁止在 workflow 里手写版本：

| 作用 | 文件 | 使用方 |
| --- | --- | --- |
| Worker 单测依赖 | `test/requirements-test.txt` | `ci.yml`、`release.yml` |
| 静态检查工具 | `test/requirements-lint.txt` | `ci.yml` |

```bash
python tools/check-test-deps.py   # 三处不一致即非零退出（CI 与本机同一条命令）
```

本机跑 Python 静态检查前，先用锁定版本装工具（CI 同样读这份文件）：

```bash
python -m pip install -r test/requirements-test.txt -r test/requirements-lint.txt
npm run lint:py && npm run typecheck:py
```

Node 版本以 `.nvmrc` 为单一来源，CI / Release 都通过 `node-version-file` 读取。

### 测试依赖的写法约定

写 `test/worker` 用例时，凡是在函数体里 `import torch / numpy / PIL / trimesh`，
`skipUnless` 必须把这些包**全部**列进去——只装了一部分的环境里，缺包是 `ERROR` 而不是 `SKIP`。
这也是历史上「本地全绿、CI 全红」的主要来源之一。

如修改了官网 `site/`，请在 `site/` 目录下执行 `npm run build`。

## 双轨发版约定（冷更新 `v*` / 热更新 `hot-v*`）

日常 commit 和 push 分支无需额外发版操作；只有打 Tag 正式发版时区分两条通道（完整设计见 [`docs/plans/HOT_AND_COLD_UPDATE_PLAN.md`](docs/plans/HOT_AND_COLD_UPDATE_PLAN.md) 与 [`docs/plans/M2_8_RELEASE_AND_UPDATER_SPEC.md`](docs/plans/M2_8_RELEASE_AND_UPDATER_SPEC.md)）：

1. **共同前置**：对齐 `package.json` 的 `version` 与 `shared/contract.js` 的 `APP_VERSION`（改动契约后运行 `npm run contract:gen`），并将非空更新说明提交至 `docs/releases/vX.Y.Z.md`（**冷更 `vX.Y.Z` 与热更 `hot-vX.Y.Z` 共用同一份 `vX.Y.Z.md`**）。
2. **冷更新（`vX.Y.Z` → `.github/workflows/release.yml`）**：只要相对上一个 `v*` Tag 修改了 `electron/**`、`build/**`、`licenses/**`、`electron-builder.yml`、`tools/prepare-local-gpu-engine.mjs` 或 `package.json` 的依赖/`main`/`engines`/`overrides`/`devDependencies.electron`，就必须走冷更新。涉及不兼容壳层接口/依赖变更时，需递增 `electron/updater/shell-abi.mjs` 中的 `SHELL_ABI`，并本地运行 `node tools/check-shell-abi.mjs --cold-check`（`release.yml` 当前未在 CI 内跑 `--cold-check`）。产物作为 GitHub Draft Release 发布。
3. **热更新（`hot-vX.Y.Z` → `.github/workflows/hot-release.yml`）**：仅限纯业务层变更（`dist/web`、`server/`、`shared/`、`models/`、`worker/`、`mcp/` 及 `package.json` 元数据）。推送前须通过 `node tools/check-shell-abi.mjs`（`pre-push` 与 CI 双重阻断）。正式 `hot-v*` 推送需配置 GitHub Secret `HOT_UPDATE_SIGNING_PRIVATE_KEY`（对应 `electron/updater/signing-keys.mjs`）；若同时配置 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`，CI 会自动将 `hot-manifest.json` 部署到 Cloudflare Pages 项目 `aigc-studio`。

## 提交规范与 PR 建议

- Commit 信息推荐使用 Conventional Commits：`feat(scope): ...`、`fix(scope): ...`、`docs(scope): ...`、`refactor(scope): ...`、`chore(scope): ...`。
- 单个 PR 尽量聚焦一个主题（一个缺陷修复、一项功能收口或一组文档更新），在 PR 描述中注明你跑过的验证命令与结果；涉及界面改动请附带浅/深色截图。
- 如发现问题但暂不打算提代码，请优先使用对应 Issue 模板，并在 Bug 报告中附上应用内「查看运行日志 → 复制诊断信息」的脱敏快照。
