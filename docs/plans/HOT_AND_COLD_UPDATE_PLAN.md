# 热更新 + 冷更新混合架构设计方案

> **定位**：在现有 M2.8 `electron-updater`（NSIS + `.blockmap` 差分冷更新）基础上，引入独立的轻量热更新通道，形成「**业务变更走独立热更通道、壳层/原生变更走 GitHub 冷更通道**」的双轨更新体系。本文作为 coding agent 分阶段执行的唯一权威设计规格；现有冷更新基线见 [`M2_8_RELEASE_AND_UPDATER_SPEC.md`](./M2_8_RELEASE_AND_UPDATER_SPEC.md)。
> **基线**：`0.24.1` 立项；`v0.25.0`（2026-12-17）发出首个 `SHELL_ABI = 1` 冷更基线；`hot-v0.25.1`（2026-12-17，`444d4a9`）验证独立热更通道；本轮（2026-12-18）落地热更新后台静默预下载与退出后自动应用（`update.autoHotUpdate`），并将 `SHELL_ABI` 递增至 **`2`**。Electron 44 / electron-builder 26；`asar: false`；`ServerHost` 独立子进程架构（`ELECTRON_RUN_AS_NODE=1`）；Windows NSIS + Portable；GitHub Releases + Cloudflare Pages（`https://aigc-studio-8rj.pages.dev`）+ 自定义 HTTPS 镜像源。
> **规划日期**：2026-12-15（2026-12-18 更新：`autoHotUpdate` 默认开启 + `SHELL_ABI = 2`）。
> **实施状态**：核心代码、Ed25519 验签工具链、离线单测、`.github/workflows/hot-release.yml` 与 3 项 GitHub Secrets（`HOT_UPDATE_SIGNING_PRIVATE_KEY`、`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`）均已就绪，`v0.25.0`（冷基线）与 `hot-v0.25.1`（热更 Tag）已推送。当前工作区已完成「热更新后台静默预下载 + 退出后自动应用」（`update.autoHotUpdate`）及 `SHELL_ABI = 2` 递增，**待提交并走下一轮冷更 `v*` 发版 + 干净 Windows 环境双轨 E2E 验收**。
> **一句话结论**：采用**清单与冷包彻底隔离的独立热更通道**——热更清单 `hot-manifest.json` 托管在现有 Cloudflare Pages（`https://aigc-studio-8rj.pages.dev/updates/hot-manifest.json`），热更包 `aigc-studio-bundle-<version>.tar.gz` 托管在 GitHub 独立 Tag（`hot-v<version>`，且显式 `--latest=false` 不污染 `releases/latest`）。客户端用内置 Ed25519 公钥验签后落盘至 `<userData>/bundles/`，通过目录联接（Junction）复用壳层 `node_modules`，自 `SHELL_ABI = 2` 起**默认后台静默预下载热更包并在下次退出后自动生效**（顶栏同步露出「应用 vX.Y.Z」快捷胶囊）；涉及 Electron 壳层、原生依赖或内置引擎的变更则通过 `shellAbi` 强门禁走原有冷更新。

---

## 0. 范围与边界

### 0.1 目标收益

1. **发版与生效提速**：纯前端 UI、本地服务路由、模型配置、Python Worker 脚本的修复与迭代无需走完整的 Windows Electron / NSIS 打包与安装向导；客户端下载几 MB 业务包后，仅优雅重启 `ServerHost` 并重载主窗口即可在 1~2 秒内生效。
2. **覆盖便携版与未签名形态**：现有 `electron/updater/policy.mjs` 中 `portable`、`mac-unsigned` 无法覆盖安装目录，只能只读提示。热更新完全运行在可写的 `userData` 目录，**便携版与未签名 macOS 无需覆盖安装目录即可获得业务热更能力**。
3. **保留冷更新兜底**：不废弃 `electron-updater`；任何需要升级 Electron、`electron/*` 主进程、`node_modules` 或 `extraResources`（`local-gpu`）的版本，自动路由至现有 NSIS 差分冷更新。

### 0.2 明确不做

- **不做冷安装包静默下载、不做运行期静默热切**：冷安装包（`electron-updater` NSIS）延续 M2.8 原则，下载与安装均需用户确认。业务热更新自 `SHELL_ABI = 2` 起默认开启后台静默预下载与「下次退出后自动应用」（可通过 `update.autoHotUpdate = false` 关闭），但**绝不在运行期间强杀 `ServerHost` 或突然重载窗口**；无论是手动点击立即应用还是退出时激活，都必须通过现有 `canInstallNow` / `isSessionActive` 防烧额度护栏。
- **不做前端与后端拆分热更**：`dist/web/` 与 `server/`、`shared/`、`worker/`、`models/`、`mcp/` 必须作为同一份原子业务包一起切换，杜绝前后端 API / 协议版本错配。
- **不做原地覆盖 `resources/app/`**：安装目录视为只读基线，永不原地覆写，避免 Windows 权限/文件锁问题并保证随时可回退至基线。
- **不引入外部运行时依赖**：解压、哈希、Ed25519 验签全部基于 Node 内置 `node:crypto`、`node:zlib`（或现有轻量依赖）实现，不增加原生编译模块。

### 0.3 完成定义（DoD）

1. 纯业务变更发布热更包后，已安装的 NSIS 版与 Portable 版均能在应用内检测到热更、验签下载、通过防烧额度护栏后在 2 秒内完成热重启生效，版本号更新且工作区/设置/凭证完整保留。
2. 递增 `shellAbi` 发布冷更新后，旧壳层客户端自动识别为冷更新（NSIS 走 `electron-updater` 差分安装，Portable 提示前往下载页），绝不尝试加载不兼容的热更包。
3. 注入启动崩溃的坏热更包时，主进程在超时/早退后自动回滚至上一可用版本（或内置基线），并将坏版本拉黑，应用正常拉起不卡死、不变砖。
4. 通过 NSIS 升级到更高版本的冷包后，旧 `<userData>/bundles/` 被自动忽略并清理，不会出现「新壳层跑旧热更」倒退现象。
5. 篡改镜像源中的 `hot-manifest.json` 或业务包压缩包时，Ed25519 验签在解压前直接拦截并上报 `signature` / `checksum` 错误码。

---

## 1. 分层架构与双版本契约

### 1.1 壳层（Cold）vs 业务层（Hot）边界

| 归属 | 仓库目录 / 资产 | 更新通道 | 变更频率 |
| :--- | :--- | :--- | :--- |
| **冷更新层（Shell）** | `electron/**`、`build/**`、`electron-builder.yml`、Node 运行时 `dependencies` / `optionalDependencies` / `devDependencies.electron`、`extraResources`（`local-gpu` / `sd-server`）、Electron 二进制 | `electron-updater`（冷更新） | 低 |
| **热更新层（Bundle）** | `dist/web/**`（含通过 `devDependencies` 由 Vite 静态编入浏览器产物的纯前端库）、`server/**`、`shared/**`、`models/**`、`worker/**`、`mcp/**`、`package.json`（版本号/纯前端构建依赖） | Hot Bundle Manager（热更新） | 高 |

> **关键约束**：业务包内不打包 `node_modules/`，也不包含 `electron/` 和 `local-gpu/` 引擎。业务包运行时严格依赖壳层提供的 Node 运行时（`ELECTRON_RUN_AS_NODE=1`）与壳层 `node_modules/`。**凡只在 `web/**` 导入、由 Vite 完整打入 `dist/web/**` 的浏览器库，应放在 `devDependencies`（而非 `dependencies`）**，避免被静态门禁误判为 Node 运行时冷变更而阻断 `hot-v*` 热更新。

### 1.2 `SHELL_ABI` 门禁契约

在 `electron/updater/shell-abi.mjs`（以及打包产物元信息）中维护单调递增整数 `SHELL_ABI`（初始值 `1`，当前 **`2`**），并在 CI 中由校验脚本自动守护：

| `SHELL_ABI` | 对应版本 / 节点 | 变更说明 |
| :--- | :--- | :--- |
| `1` | `v0.25.0`（2026-12-17） | 首个冷/热双轨壳层基线，引入 `electron/updater/**` 与环境变量注入 |
| `2` | 待发冷更 `v*`（2026-12-18 合入工作区） | `electron/updater.mjs` 支持热更后台静默预下载、退避与退出自动应用，`electron/diagnostics-export.mjs` 透出 `autoHotUpdate` |

**必须递增 `SHELL_ABI`（即必须发冷更新）的场景**：
1. `electron/**` 下任意文件发生行为或 IPC 契约变更（尤其是 `preload.cjs`、`native-bridge.mjs`、`server-host.mjs`、`main.mjs` 环境变量契约）；
2. `package.json` 中 Node 运行时 `dependencies` / `optionalDependencies` 发生新增、删除或版本变更（影响 `electron-builder.yml` 随包分发的 `node_modules`；纯前端 Vite 包放入 `devDependencies` 不触发此项）；
3. `devDependencies.electron` 版本升级；
4. `electron-builder.yml` 的 `extraResources`（如 `local-gpu` 引擎）或 `files` 白名单变更。

> **CI 自动防呆**：新增 `tools/check-shell-abi.mjs`，在热更 workflow 中比对上一个冷更 Tag 与当前 `HEAD` 的 `git diff`；若触及上述冷更路径而 `SHELL_ABI` 未递增（或试图走纯热更发布），CI 直接报错阻断，强制改走完整冷更新。

### 1.3 版本号与优先级规则

引入两个显式运行时版本：
- `shellVersion`：壳层内置版本，即 `app.getVersion()`（例如 `0.25.0`）；
- `bundleVersion`：当前实际运行的业务包版本（未激活热更时等于 `shellVersion`；激活热更后例如 `0.25.1` 或 `0.25.0-hot.1`，建议统一遵循标准 SemVer 补丁号如 `0.25.1`，避免预发布号干扰 `isNewerVersion` 比较）。

**启动生效优先级**：
```text
if (activeBundle && activeBundle.shellAbi === CURRENT_SHELL_ABI && isNewerVersion(activeBundle.version, shellVersion)) {
  使用 activeBundle（热更目录）
} else {
  使用内置 resources/app（壳层基线），并异步清理过期的 bundles/
}
```
这条规则天然保证：**用户一旦通过 NSIS 装了更新的冷包（`shellVersion >= activeBundle.version`），旧热更立即失效并被回收**。

---

## 2. 产物、Manifest 与 Ed25519 验签契约

### 2.1 发布资产清单

独立热更通道（Tag `hot-v<version>`）产出以下资产（命名延续无空格/无特殊字符规则）：

| 资产 | 托管位置 | 说明 |
| :--- | :--- | :--- |
| `aigc-studio-bundle-<version>.tar.gz` | GitHub Release（独立 Tag `hot-v<version>`，`--latest=false`） | 业务热更包，顶层包含 `package.json`、`dist/web/`、`server/`、`shared/`、`models/`、`worker/`、`mcp/` |
| `hot-manifest.json` | Cloudflare Pages（`https://aigc-studio-8rj.pages.dev/updates/hot-manifest.json`）+ 同 Tag Release 备份 | 热更清单与 Ed25519 签名；国内检查更新直连 Pages，自定义镜像模式下则拉取 `<mirrorUrl>/hot-manifest.json` |
| `SHA256SUMS.txt` | GitHub Release（独立 Tag `hot-v<version>`） | 便于人工核验热更包哈希 |

> 体积上限守卫：`hot-manifest.json` 上限 `64 KiB`（与 `LATEST_YML_MAX_BYTES` 一致）；业务包压缩体积默认上限 `64 MiB`（正常约 3~10 MiB），超限拒绝下载。

### 2.2 `hot-manifest.json` Schema

```json
{
  "schema": 1,
  "channel": "stable",
  "version": "0.25.1",
  "minShellAbi": 1,
  "maxShellAbi": 1,
  "releaseDate": "2026-12-20T10:00:00.000Z",
  "releaseName": "hot-v0.25.1",
  "releaseNotes": "- 修复 ...\n- 新增 ...",
  "bundle": {
    "tag": "hot-v0.25.1",
    "fileName": "aigc-studio-bundle-0.25.1.tar.gz",
    "size": 4829104,
    "sha512": "<86-char-base64>=="
  },
  "signature": {
    "alg": "ed25519",
    "keyId": "k1",
    "value": "<base64-ed25519-signature>"
  }
}
```

字段与地址拼接约束（**禁止在 manifest 中放任意绝对 URL，防止开放重定向/外域劫持**）：
- `bundle.fileName` 必须通过 `isSafeArtifactName()` 校验（只允许相对文件名，禁止 `..`、斜杠、空白、协议）。
- `bundle.tag` 必须匹配 `/^hot-v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/`。
- **实际下载地址拼装规则**：
  - 默认源（`source === 'github'`）：`https://github.com/nanxfu/aigc-studio/releases/download/${bundle.tag}/${bundle.fileName}`；
  - 自定义镜像（`source === 'custom'`）：`${mirrorUrl}/${bundle.fileName}`（其中清单地址亦为 `${mirrorUrl}/hot-manifest.json`）。
- `minShellAbi` / `maxShellAbi`：客户端仅在 `minShellAbi <= CURRENT_SHELL_ABI <= maxShellAbi` 时才认定该热更包兼容；否则跳过热更，交给冷更新通道处理。

### 2.3 Ed25519 验签规范

现有 `server/update-source.js` 已指出：`HTTPS + sha512` 无法防御自定义镜像站同时替换包体与 `sha512`。热更新直接落盘执行代码，因此**强制启用非对称验签**：

1. **密钥管理**：
   - 生成一对 Ed25519 密钥：私钥存入 GitHub Actions Secret（`HOT_UPDATE_SIGNING_PRIVATE_KEY`），绝不入库；
   - 公钥（带 `keyId`，支持未来轮换多公钥表）硬编码在 `electron/updater/signing-keys.mjs` 中随壳层分发。
2. **规范化待签载荷（Canonical Payload）**：
   - 固定采用换行定界纯文本格式（UTF-8，LF 结尾，无 JSON 序列化键序歧义），按顺序拼接 8 个安全敏感字段：
     ```text
     schema
     channel
     version
     minShellAbi
     maxShellAbi
     bundle.tag
     bundle.fileName
     bundle.size
     bundle.sha512
     ```
     （共 9 行，以 `\n` 连接，不含尾随换行；客户端与 `tools/build-hot-bundle.mjs` 共用同一纯函数 `buildCanonicalManifestPayload(manifest)`）。
3. **两步校验顺序**：
   - 第一步：下载 `hot-manifest.json` → 校验 schema 与字段合法性 → 用内置公钥验签 `signature.value`；验签失败直接报错 `signature`，**不发起压缩包下载**。
   - 第二步：流式下载 `aigc-studio-bundle-<version>.tar.gz` 到临时文件 → 校验字节大小与 `sha512`；不匹配立即删临时文件并报错 `checksum`。
4. **开发联调例外**：仅在 `AIGC_STUDIO_UPDATE_DEV=1` 且显式注入 `AIGC_STUDIO_HOT_PUBKEY`（测试公钥）时允许本地 `mock-update-feed.mjs` 签名验证，生产态绝不关闭验签。

---

## 3. 客户端落盘、ESM 依赖桥接与热切换流程

### 3.1 `<userData>/bundles/` 目录结构

```text
<userData>/bundles/
├── state.json                  # 原子写入的状态指针（active / previous / pending / blacklisted）
├── staging/                    # 下载与解压临时目录，完成后原子 rename
│   └── 0.25.1-<rand>/
├── v0.25.0-hot.1/              # 上一可用版本（保留最近 1 个用于即时回滚）
└── v0.25.1/                    # 当前激活版本
    ├── package.json
    ├── dist/web/
    ├── server/
    ├── shared/
    ├── models/
    ├── worker/
    ├── mcp/
    └── node_modules -> <appPath>/node_modules   # Windows Directory Junction / POSIX symlink
```

`state.json` 示例：
```json
{
  "schema": 1,
  "shellAbi": 1,
  "active": "0.25.1",
  "previous": null,
  "pending": {
    "version": "0.25.1",
    "attempts": 0,
    "startedAt": "2026-12-20T10:05:00.000Z"
  },
  "blacklisted": []
}
```
> 所有写盘操作均采用 `writeFile(tmp) → fsync → rename(tmp, state.json)` 原子替换，避免断电或强杀导致指针损坏。

### 3.2 ESM `node_modules` 依赖桥接（Windows 关键设计）

项目根目录 `package.json` 声明了 `"type": "module"`。Node.js 原生 ESM 模块解析**不读取 `NODE_PATH`**，只沿文件系统目录树向上查找 `node_modules`。

当 `server/standalone.js` 从 `<userData>/bundles/v0.25.1/server/standalone.js` 启动时，向上查找不会经过安装目录 `<appPath>/node_modules`。

**确定性解法**：
- 在解压完成、进入激活前，于 `<bundleDir>/node_modules` 创建指向 `<appPath>/node_modules` 的符号链接：
  - Windows：`fs.symlinkSync(shellNodeModules, bundleNodeModules, 'junction')`（Directory Junction **不需要管理员权限或开发者模式**，在普通用户权限下稳定可用，ESM 与 CJS 均原生识别）；
  - macOS / Linux：`fs.symlinkSync(shellNodeModules, bundleNodeModules, 'dir')`。
- **路径自洽核查**：
  - `server/standalone.js` 中 `APP_ROOT` 基于 `import.meta.url` 推导，`server/poses.js` 等模块同理；因为 `server/`、`shared/`、`models/`、`worker/`、`mcp/`、`dist/web/` 全套同处于 `<bundleDir>/`，所有相对路径全部自然指向新热更包；
  - 随壳分发的本地推理引擎继续通过 `electron/main.mjs` 的 `AIGC_STUDIO_BUNDLED_SD_DIR` 指向 `join(process.resourcesPath, 'local-gpu')`，不受热更目录影响；
  - 需核查 `server/workshop-vision.js`、`server/agent/inspect.js`、`server/prompt-engine/wildcards.js` 中直接引用 `node_modules` 的路径，确认均通过标准包解析或相对 `<bundleDir>/node_modules` 解析（Junction 下透明兼容）。

### 3.3 主进程路径解析改造（`electron/main.mjs`）

在 `startApp()` 早期初始化 `BundleManager`（位于 `electron/updater/bundle-manager.mjs`）：
1. 读取 `<userData>/bundles/state.json`，结合 `shellVersion` 与 `CURRENT_SHELL_ABI` 决定本次启动的 `activeBundleDir`（无有效热更或处于冷包升级后时返回 `null`）。
2. `resolveServerEntry()` 优先级：
   `AIGC_STUDIO_SERVER_ENTRY`（排障覆盖） > `activeBundleDir/server/standalone.js` > 内置 `app.getAppPath()/server/standalone.js`。
3. `resolveWebDist()` 优先级：
   `AIGC_STUDIO_WEB_DIST`（排障覆盖） > `activeBundleDir/dist/web` > 内置 `app.getAppPath()/dist/web`。
4. 启动子进程时通过环境变量透传：
   - `AIGC_STUDIO_SHELL_VERSION=<app.getVersion()>`
   - `AIGC_STUDIO_BUNDLE_VERSION=<activeBundle?.version ?? app.getVersion()>`
   - `AIGC_STUDIO_SHELL_ABI=<CURRENT_SHELL_ABI>`

### 3.4 不退壳热重启流程（Apply Hot Update）

用户点击「立即更新」（热更形态）且通过 `canInstallNow` 护栏后，主进程执行 `applyHotUpdate(version)`：

```text
1. 置 state.pending = { version, attempts: 0, startedAt } 并原子落盘；
2. 暂停 statePollTimer，置 serverRestarting = true（复用现有 window-all-closed 抑制标志）；
3. 优雅停止旧 ServerHost（disposeServerHost，走完 10s 宽限期，确保无残留句柄与端口）；
4. 切换 BundleManager 内存激活指针至新 bundleDir；
5. 调用 bootServer() 拉起新 ServerHost（生成新随机 Token 与端口，等待 ready 行）；
6. 更新 currentBootstrap，刷新 installLocalAuthHeaderInjection；
7. 重建或重载 mainWindow（recreateMainWindow 或加载新 origin + 新 bootstrap，确保 preload 拿到新 Token 与新前端资源）；
8. 恢复 statePollTimer 与托盘语言同步，广播更新状态为 up-to-date；
9. 新服务稳定运行满 30 秒（复用 RESTART_COUNTER_RESET_MS 思路）后，提交 state.active = version、清空 state.pending、保留最多 1 个 previous 供回滚，并清理更老目录。
```

> **关于「退出时更新」与后台静默预下载（`SHELL_ABI = 2`）**：
> - `update.autoHotUpdate` 默认 `true`：当 `check()` 验签、ABI 与黑名单校验通过后，若本地包未就绪，仍先返回 `available`（不阻塞检查调用），并在 `AUTO_DOWNLOAD_DELAY_MS`（`1.5s`）后调度后台预下载；
> - 后台任务触发前重新 `syncSettings()`；若 `getServerState()` 表明 `isQueueBusy || hasActiveJobs`，则延后 `AUTO_DOWNLOAD_BUSY_RETRY_MS`（`60s`）重试；
> - 后台下载失败不标红 UI，而是回落 `available` 并按版本指数退避（基数 `5 min`、倍数 `3`、上限 `6 h`）；用户手动点击下载会绕过退避，并将并发中的后台下载提升为前台错误回报语义；
> - 下载完成（或 `check()` 发现 `bundleManager.isBundleReady(version)` 为 `true`）且未被用户手动取消当前版本时，自动置 `installOnQuit = true`；退出时由 `electron/main.mjs` 的 `finishQuitFlow()` 实时核验 `/api/state` 与 `isSessionActive()` 后调用 `scheduleActivateOnNextLaunch(version)`，下次打开自动冷启动新包并走 30 秒健康期与回滚护栏；
> - 用户调用 `setInstallOnQuit(false)` 时通过 `declinedQuitHotVersion` 记住该版本，同一版本后续 `check()` 不会重新开启 `installOnQuit`（发现更高版本、切换更新源或热更应用成功后清除）。

---

## 4. 崩溃自愈、冷包覆盖与防烧额度护栏

### 4.1 自动回滚状态机

任何处于 `state.pending` 阶段的热更包，只要发生以下任一异常即触发自动回滚：
1. **热切时启动失败**：`bootServer()` 在 `DEFAULT_STARTUP_TIMEOUT_MS`（60s）内未收到合法 `ready` 行或子进程直接退出；
2. **稳定窗口内崩溃**：新 `ServerHost` 在 `pending` 未提交前（启动后 30 秒内）连续异常退出达到阈值（例如 2 次）；
3. **重启后启动失败**：下次冷启动时发现 `state.pending.attempts >= 2`（说明上次启动连 `ready` 或稳定期都没熬过去）。

**回滚动作**：
- 将 `pending.version` 加入 `state.blacklisted`（后续检查更新不再提示或自动下载该坏版本，除非有更新版本）；
- 将激活指针回退至 `state.previous`（若存在且有效）或 `null`（内置 `resources/app` 基线）；
- 清空 `state.pending`，重新 `bootServer()` 并恢复窗口；
- 写入脱敏日志并在通知/更新状态中向用户提示已自动回退，避免无声异常。

### 4.2 冷更新覆盖与磁盘回收

- 每次启动时检查：`if (active && !isNewerVersion(active, shellVersion))` → 立即停用热更，删除 `bundles/` 下所有 `<= shellVersion` 的版本目录。
- 磁盘配额控制：正常情况下最多保留 `active` + `previous` 共 2 个热更目录，历史更旧目录与残留 `staging/` 目录在启动 15 秒后异步清理。
- Windows 文件锁容错：删除旧目录遇到 `EBUSY` / `EPERM` 时不阻塞启动，记录日志留待下次启动重试清理。

### 4.3 防烧额度护栏复用

热更新与冷更新共享同一套 `canInstallNow({ state, serverState, now })` 逻辑：
- 只要 `/api/state` 表明存在活跃云端会话（Kaggle / Colab / Vast.ai / SaladCloud / 智星云）或排队/执行中的任务，**同样阻止立即热重启**（因为重启 `ServerHost` 会中断本地桥接、SSE 进度与云端会话托管）；
- 允许用户勾选「退出时应用更新」或等待任务结束后点击「立即生效」。

---

## 5. 状态契约、IPC、UI 与可观测性

### 5.1 `shared/update-state.js` 增量扩展（向后兼容）

保持 `UPDATE_SCHEMA = 1` 向后兼容，新增以下可选字段（全部在 `normalizeUpdateState` 中归一，旧 UI/测试不破）：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `updateKind` | `'hot' \| 'cold' \| null` | 当前检测到的可用更新属于热更还是冷更；无更新时为 `null` |
| `bundleVersion` | `string \| null` | 当前运行中的业务包版本号 |
| `shellVersion` | `string \| null` | 当前壳层版本号（`app.getVersion()`） |
| `shellAbi` | `number \| null` | 当前壳层 ABI 版本 |
| `canHotUpdate` | `boolean` | 当前运行形态是否支持热更新 |
| `rollbackNotice` | `{ from: string, to: string, reason: string } \| null` | 若刚发生过热更自动回滚，向 UI 暴露一次可读提示 |

新增状态或复用状态：
- 复用现有 `idle | checking | available | downloading | downloaded | up-to-date | error`，另可按需增加 `applying`（仅在热重启 1~2 秒窗口内展示「正在应用更新…」并禁用重复点击）。

### 5.2 运行形态策略调整（`electron/updater/policy.mjs`）

在 `resolveInstallForm()` 返回值中拆分两项能力（保持原有 `canAutoUpdate` 语义不变或作为综合能力）：

| 运行形态 (`form`) | 冷更新 (`canColdUpdate`) | 热更新 (`canHotUpdate`) | 说明 |
| :--- | :---: | :---: | :--- |
| `nsis` | 是 | 是 | 优先热更；`shellAbi` 不兼容时自动走冷更 |
| `portable` | 否（只读跳转） | **是** | 业务更新在 `userData` 内热更；壳层大版本提示前往下载页 |
| `mac-unsigned` | 否（只读跳转） | **是** | 同上，绕开未签名 Squirrel 限制 |
| `unpacked` | 否 | 否 | 解压调试态保持只读 |
| `dev` | 仅 `DEV_UPDATE_ENV=1` | 仅 `DEV_UPDATE_ENV=1` | 本地联调用 `mock-update-feed.mjs` |

### 5.3 主进程编排与 IPC（`electron/updater.mjs` / `electron/updater/ipc.mjs`）

- **不新增或破坏 `UPDATER_CHANNELS`**：`aigc:updater-state`、`check`、`download`、`install`、`installOnQuit`、`openRelease`、`event` 七个通道全部沿用，前端 `window.aigcStudio.updater` 零破坏改动。
- **默认热更清单常量**：`DEFAULT_HOT_MANIFEST_URL = 'https://aigc-studio-8rj.pages.dev/updates/hot-manifest.json'`（支持环境变量 `AIGC_STUDIO_HOT_MANIFEST_URL` 仅在开发联调时覆盖；自定义镜像开启时走 `${mirrorUrl}/hot-manifest.json`）。
- **双轨调度逻辑（`electron/updater.mjs`）**：
  1. `check()`：
     - 先请求热更清单（`DEFAULT_HOT_MANIFEST_URL` 或 `${mirrorUrl}/hot-manifest.json`，带 `Cache-Control: no-cache` 请求头与 8 秒超时）；
     - 若清单合法、Ed25519 验签通过、`minShellAbi <= CURRENT_SHELL_ABI <= maxShellAbi`、`isNewerVersion(manifest.version, activeVersion)` 且不在 `blacklisted`：
       - 若本地目录已就绪（`bundleManager.isBundleReady(version)`）→ 直接进入 `downloaded`（`updateKind: 'hot'`），且在 `autoCheck && autoHotUpdate && declinedQuitHotVersion !== version` 时置 `installOnQuit: true`；
       - 否则先进入 `available`（`updateKind: 'hot'`）并立即返回，同时在 `autoCheck && autoHotUpdate` 时延迟 `1.5s` 触发 `download({ background: true })`（队列/任务繁忙延后 `60s`、失败静默回落 `available` 并按版本指数退避 `5 min` → `6 h`）；
     - 若热更清单不可用（404/离线）、或热更版本更高但 `shellAbi` 不兼容、或当前已是最新热更 → 再检查冷更新：若 `canColdUpdate` 则调用 `autoUpdater.checkForUpdates()` 进入冷更新流程（`updateKind: 'cold'`）；否则回落只读提示（`updateKind: 'cold'`，引导打开下载页）。
  2. `download({ background = false })`：按 `state.updateKind` 分发给 `HotUpdater.download()`（按 §2.2 规则拼出 GitHub Release 独立 Tag 或镜像下载 URL，并按 1% / 500ms 节流推 `download-progress`）或 `autoUpdater.downloadUpdate()`。热更完成后在 `shouldAutoEnableQuit(version)` 成立时自动置 `installOnQuit: true`；后台模式只适用于热更，失败不置 `error`。
  3. `install()`：统一过 `canInstallNow` 护栏，再按 `updateKind` 调用 `applyHotUpdate()` 或原有的 `shutdown() → quitAndInstall()`。
- **配置项（`server/app-config` `update` 段，经 `/api/app-settings` 读写）**：
  - 新增 `autoHotUpdate: boolean`（默认 `true`，老配置缺省自动视为 `true`），仅作用于热更新的后台预下载与退出后自动应用；冷安装包不受影响。

### 5.4 UI 与可观测性

- **前端 UI（`web/logic/update.js`、`web/studio/hooks/useUpdate.js`、`UpdateEntry.jsx`、`SettingsUpdateSection.jsx`）**：
  - 当 `updateKind === 'hot'` 时，安装按钮文案从「重启并安装」细化为「快速应用更新（约 2 秒）」，状态区分 `hotReadyOnQuit`（「热更新已就绪，将在下次退出后自动应用」）与 `hotReady`（「热更新已就绪，可立即应用」），退出勾选项使用「退出后自动应用（下次打开生效）」；
  - 热更就绪且当前可应用时，顶栏展示克制的「应用 v{version}」快捷胶囊（`.ofs-update-ready-pill`），点击直接调用 `update.install()`，若被会话/任务护栏拦截则自动展开弹层说明原因与出口；
  - 设置页「自动检查」下新增「自动准备热更新」开关（`settings.update.autoHot.*`，`updateCheck` 关闭时禁用）；关闭且当前热更已设退出应用时同步调用 `update.setInstallOnQuit(false)`；
  - 当 `updateKind === 'cold'` 时，保持现有「重启并安装更新」（NSIS）或「前往下载页」（Portable）。
- **诊断包（`electron/diagnostics-export.mjs`）与 D1 遥测**：
  - 诊断快照增加 `shellVersion`、`bundleVersion`、`shellAbi`、`hotUpdateActive`、`blacklistedBundles`，并在配置摘要中透出 `update.autoHotUpdate`；
  - 遥测版本字段保留 `appVersion = bundleVersion`，并补充 `shellVersion`（或在字段不扩表时仅在诊断与日志区分，按届时 `site/functions/schema.sql` 约束决定）。

---

## 6. CI/CD 发布链路改造

### 6.1 新增构建与校验工具

| 脚本 | 职责 |
| :--- | :--- |
| `tools/build-hot-bundle.mjs` | 打包 `dist/web/`、`server/`、`shared/`、`models/`、`worker/`、`mcp/`、`package.json` 为 `release/aigc-studio-bundle-<version>.tar.gz`，计算 `size` 与 `sha512`，读取 `SHELL_ABI` 与 release notes，使用 `HOT_UPDATE_SIGNING_PRIVATE_KEY`（Ed25519）生成并签名 `release/hot-manifest.json` |
| `tools/check-shell-abi.mjs` | 校验冷更新层路径（`electron/**`、`package.json` 依赖、`electron-builder.yml` 等）相较于最近冷更 Tag 是否有改动；有改动时禁止纯热更发布，并要求确认 `SHELL_ABI` |
| `tools/verify-release.mjs` | 扩展现有校验：当 `release/hot-manifest.json` 存在时，用仓库内置公钥验证签名、校验 `bundle.url`、`size`、`sha512` 与磁盘文件一致，并将热更包纳入 `SHA256SUMS.txt` |
| `tools/mock-update-feed.mjs` | 扩展本地联调服务器：支持同时托管 `hot-manifest.json` + 临时签名测试热更包 + 坏包注入开关（用于本地验证自动回滚） |

### 6.2 Workflow 规划（已锁定：独立双通道）

两条 workflow 职责彻底分离，互不干扰：

1. **冷更新发版（`.github/workflows/release.yml`，Tag `v*`）**：
   - 保持现状不变：Windows runner 构建 NSIS + `.blockmap` + `latest.yml` + Portable + `SHA256SUMS.txt` 并创建正式 Release（作为 `releases/latest`）。
   - 仅在涉及 Electron 升级、`electron/**` 改动、`node_modules` 依赖变更、`local-gpu` 引擎变更或里程碑大版本时触发。
2. **独立纯热更发版（新增 `.github/workflows/hot-release.yml`，Tag `hot-v*` / `workflow_dispatch` dry-run）**：
   - 运行环境：`ubuntu-latest`（无需 Windows Electron 打包环境，总耗时约 2~3 分钟）；
   - 执行步骤：
     1. `node tools/check-shell-abi.mjs`：对比最近一个 `v*` 冷更 Tag 与当前 `HEAD` 的 `git diff`，若触及 `electron/**`、`electron-builder.yml` 或 `package.json` 依赖段，直接退出 1 阻断热更发布；
     2. 校验版本号（Tag 去 `hot-v` 后等于 `package.json.version`）与更新说明（`docs/releases/v<version>.md`）；
     3. 跑 `npm run test:contract`、`npm run test:client`、纯逻辑 host 单测（排除需窗口的 Electron 冒烟）；
     4. `npm run build:web`；
     5. `node tools/build-hot-bundle.mjs`：产出 `release/aigc-studio-bundle-<version>.tar.gz` 与使用 `HOT_UPDATE_SIGNING_PRIVATE_KEY` 签名的 `release/hot-manifest.json`；
     6. `node tools/verify-release.mjs --hot-only`：用内置公钥验签并核对压缩包大小、`sha512` 与 `SHA256SUMS.txt`；
     7. 创建 GitHub Release（Tag `hot-v<version>`，**必须显式传 `--latest=false`**，绝不覆盖 `releases/latest`），上传 `aigc-studio-bundle-<version>.tar.gz`、`hot-manifest.json`、`SHA256SUMS.txt`（实际 workflow 直接发布为非 Draft Release，确保随后上线的清单可直接下载资产）；
     8. 更新 Cloudflare Pages 清单：若已配置 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`，将验证通过的 `hot-manifest.json` 复制到 `site/public/updates/hot-manifest.json`（`site/public/_headers` 已配置 `Cache-Control: public, max-age=60, must-revalidate`），并执行 `wrangler pages deploy site/dist --project-name=aigc-studio`；未配置时跳过部署并在日志提示手动从 artifact 下载上传。

> **Cloudflare Pages 缓存与发布细节**：
> - `site/public/_headers` 为 `/updates/hot-manifest.json` 设置短缓存（`max-age=60`），防止新热更发布后客户端长时间读到旧清单；
> - 正式 `hot-v*` 推送必须提前配置 Secret `HOT_UPDATE_SIGNING_PRIVATE_KEY`（否则构建步骤直接失败退出 1）；发布顺序固定为「先公开上传 GitHub Release 资产 → 再部署 Pages 清单」，避免客户端 404；
> - 发版操作与 Coding Agent 守则同步收敛在根目录 `AGENTS.md`（Release checklist）与 `CONTRIBUTING.md`。

---

## 7. 分阶段实施路线与测试矩阵

| 阶段 | 范围 | 核心产出 | 验收方式 |
| :--- | :--- | :--- | :--- |
| **Phase 1：契约与打包签名** | 纯 Node 工具链，不改运行态 | `electron/updater/shell-abi.mjs`、`signing-keys.mjs`、`tools/build-hot-bundle.mjs`、`tools/check-shell-abi.mjs`、`verify-release.mjs` 扩展 | 单测覆盖 canonical 签名、篡改拦截、`shellAbi` 门禁；本地生成可验签热更包 |
| **Phase 2：BundleManager 与回滚** | 落盘、Junction、健康检查与回滚 | `electron/updater/bundle-manager.mjs`、`electron/main.mjs` 路径与热重启接线 | 纯 Node 单测 + `mock-update-feed.mjs` 本地联调：验证正常热切、启动超时回滚、崩溃拉黑、冷包覆盖清理 |
| **Phase 3：双轨编排与 UI** | 统一状态机、Portable 解锁、UI/诊断 | `shared/update-state.js`、`electron/updater/policy.mjs`、`electron/updater.mjs`、`web/logic/update.js`、`electron/diagnostics-export.mjs` | `test/update-policy.mjs`、`test/updater-main.mjs` 全绿；Portable 形态实测热更新与防烧额度护栏 |
| **Phase 4：CI 与真实环境 E2E** | 独立热更流水线与双轨真机验证 | `.github/workflows/hot-release.yml`、`site/public/_headers`、3 项 Secrets、`v0.25.0` 冷基线、`hot-v0.25.1` 热更推送 | 流水线与 Secrets 已就绪；干净 Windows 环境 3 组实测（同 ABI 热更、跨 ABI 冷更、坏包回滚）待补 |
| **Phase 5：无感预下载与 `SHELL_ABI=2`** | 热更静默预下载 + 退出自动应用 + UI 胶囊 | `update.autoHotUpdate`、`electron/updater.mjs` 退避/繁忙延后/取消记忆、`UpdateEntry` / `SettingsUpdateSection`、递增 `SHELL_ABI=2` | 离线单测与前端构建已全绿；待随下一冷包 `v*` 发布并完成真机往返验证 |

> **Coding Agent 执行守则**：
> - 严格按 Phase 1 → Phase 2 → Phase 3 → Phase 4 顺序推进，每个 Phase 结束必须跑通 `npm run test:contract`、`npm run test:client`、`npm run lint` 与对应新增单测，再进入下一阶段；
> - 禁止修改 `UPDATER_CHANNELS` 通道名或破坏现有 `test/update-policy.mjs`、`test/updater-main.mjs` 的既有断言；
> - Phase 1–3 不修改 `package.json.version`、不打真实 Tag、不向仓库提交任何真实私钥（仅在测试中使用临时生成的 Ed25519 密钥对）。

---

## 8. 风险清单与回退开关

| 风险 | 影响 | 缓解与兜底 |
| :--- | :--- | :--- |
| **Windows 文件锁导致热重启或清理失败** | 旧 `ServerHost` 子进程句柄未释放，影响端口/目录清理 | 新热更解在独立版本目录，**不覆盖正在运行的文件**；旧目录延迟/下次启动清理，失败不阻塞启动 |
| **冷更新层漏升 `SHELL_ABI`** | 新业务代码调用了旧壳层不存在的 IPC 或依赖，导致启动崩溃 | 双重防线：CI `check-shell-abi.mjs` 静态拦截 + 客户端 30 秒健康窗口崩溃自动回滚并拉黑 |
| **镜像源劫持或中间人攻击** | 恶意代码注入业务包 | 壳层硬编码 Ed25519 公钥强制验签 + SHA-512 完整性校验，仅允许 `https://` |
| **仅热更 Release 污染 `releases/latest`** | 旧客户端 `electron-updater` 拉不到 `latest.yml` | 严格采用 §6.2 方案 A/B，热更清单通道与 `latest.yml` 通道隔离，或每次发版同步产出完整资产 |
| **全自动预下载扩大坏包触达半径** | 若坏包未触发启动崩溃但有业务缺陷，可能在数小时内铺给大部分活跃用户 | 30 秒健康期自动回滚拉黑；发版前优先跑 `workflow_dispatch` dry-run 与真机验收；线上出事立即更新 Pages 清单阻止新用户下载，并发更高 `hot-v*` 补丁包覆盖已激活客户端；用户侧可关闭 `update.autoHotUpdate` 或设 `AIGC_STUDIO_DISABLE_HOT_UPDATE=1`；后续按需补充 `rollout` 灰度字段 |
| **线上突发未知故障需紧急停用** | 需要一键绕过热更逻辑 | 壳层预留应急环境变量 `AIGC_STUDIO_DISABLE_HOT_UPDATE=1`，设置后强制回退内置 `resources/app` 基线并仅走冷更新 |
