# Colab provider 授权与生命周期审计、colab-mcp 选型

调研日期：2026-11-30。范围：现有 Node.js Colab provider、Google OAuth、会话编排与设置中的授权状态；对照 `googlecolab/colab-mcp` 公开源码。下文发现描述修复前的调查结果；实施状态见本节。

## 修补实施状态（2026-11-30）

用户排查入口见 [Colab 登录、关机与恢复](../../COLAB_TROUBLESHOOTING.md)，接口与持久化语义同步于 [SPEC](../../SPEC.md)。

保留 Node OAuth provider，已实施以下修补：

- 换码改为无写盘副作用；当前 attempt 校验、refresh token/Colab scope 检查通过后统一提交。取消或旧账号请求不能覆盖新凭据，无邮箱时同样提交；使用唯一临时文件与进程内写队列。
- 每次登录生成独立 PKCE S256；粘贴 URL 核对 localhost origin/端口/state；未知回调不终止正常登录；自动/手动回调共用一次消费标记。
- 按凭据版本合并刷新，接收轮换 refresh token；确定 invalid_grant 才标记失效，网络错误保留登录。控制面 401 先静默刷新重试一次，授权摘要随凭据提交同步更新，设置页不再让历史 done 压过失效事实。
- 保存凭据时使用 Electron 已提供的 `AIGC_STUDIO_CREDENTIAL_KEY` 主密钥进行 AES-256-GCM 加密；兼容读取旧明文，无密钥脚本不能覆盖已有密文。未提供主密钥的环境仍采用 0600 文件回退，与项目既有凭据策略一致。脚本使用加密凭据时需要由桌面受保护环境运行或显式提供该密钥。
- 新增每个 assignment 独立的持久记录，分配响应一到即登记；启动失败、释放失败、多次重试不互相覆盖。主动关机失败保留现场并显示未确认，切换来源先确认旧实例释放；启动清理遗留实例时保留可恢复的活跃实例。
- 申请前保存随机 nbh；POST 响应丢失时保留请求记录，后续只以同一 nbh 做 GET 核对，不重新 POST，也不通过清空整个账号实例列表处理。若核对仍不能确认，阻止继续分配并保留记录。该协议边界仍需真实 Colab 验收；完全无法确认时需要检查 Colab 网页中的实例状态。
- 记录绑定账号指纹，旧账号实例尚未释放时阻止切换到另一个账号；恢复和释放也核对账号。旧版没有账号指纹的记录保持兼容。
- 修复 WS 首次握手失败后无法重连、null socket 和缺 Kernel ID，心跳合并并发调用；Kernel 执行异常会失败，不再随 idle 报成功；迟到启动不覆盖已关机状态。

新增 `test/colab-reliability.mjs`（15 组失败路径检查），并补充 OAuth、设置页状态回归。未用真实账号申请 GPU；PKCE 的 Google 端兼容、长时间运行和断网恢复需真实环境验收。本轮没有新增完整“退出/撤销 Google 授权”产品入口，也没有更换 Google CLI 公共 client ID；这两项属于后续账号管理与发布配置工作。

验证记录：应用根目录与 site 的 `npm run build` 均通过；Host 全组 54/54 通过；最后修改后重跑 Colab 专项 15/15、OAuth 6/6、登录界面 12/12，以及会话纯逻辑 42 项、竞态 44 项、补清理 65 项、恢复 88 项均通过。Client 全组 33/35 步通过，失败的 `check-client-tools` 与 `image-tool-render` 均因工作区已有“修图图鉴”按钮使旧按钮列表/数量断言不符；未改动这些并行工作的文件。

## 决策建议

保留现有无头 Colab provider，优先补齐授权事务与资源清理。**不建议把 `colab-mcp` 作为当前 provider 的整体替代品。**

现有主流程具备可用基础：最小 OAuth scopes、系统浏览器与 localhost 回调、自动刷新 access token、GPU 分配与释放、Jupyter 上传及执行、Kernel WS 保活、proxy token 刷新、会话恢复，以及退出时的同步补清理记录。但它尚未覆盖关键失败分支，特别是“界面已关机而 VM 未释放”和“取消登录后凭据仍被覆盖”。

`colab-mcp` 的定位是本地 MCP 客户端与浏览器 Colab notebook 之间的桥接。它把 Google 登录交给 Colab 网页，能减少应用自行保存 Google refresh token 的需要，但引入浏览器页面连接依赖；公开仓库未实现我们所需的 GPU 分配、CCU、释放确认、退出补清理与后台 Worker 生命周期。采用它需要新建一种浏览器参与的产品流程及适配层。

## 证据与验证范围

- 本地源码：`server/colab/{client,oauth,provider}.js`、`server/session.js`、`server/session/{restorer,persistence,pending-cleanup}.js`、`server/app.js`、`server/standalone.js`、授权设置与前端登录 hook。
- 上游仓库：[googlecolab/colab-mcp](https://github.com/googlecolab/colab-mcp)，本次获取 HEAD 为 [`b9ab3899e0f1fa493390b1fd6d54aa2e464ecdf1`](https://github.com/googlecolab/colab-mcp/tree/b9ab3899e0f1fa493390b1fd6d54aa2e464ecdf1)，提交日期 2026-04-01；`pyproject.toml` 版本 1.0.1。
- 已执行现有离线检查：`colab-oauth` 6/6、`session-pending-cleanup` 65/65、`session-restore` 88/88、`session-race` 44/44，全部通过。这些结果不能证明下述 Colab 特有失败路径安全；后三组主要覆盖 Kaggle/通用编排。
- 另以临时 `.mjs` 脚本、假凭据、隔离临时目录及模拟 `fetch` 复现 8 项观察；执行前通过 `node --check`。未读取真实 OAuth 文件、未登录 Google、未申请/释放真实 GPU、未消耗 CCU。
- 未运行 `colab-mcp` 的真实浏览器接入，也未验证 Google 网页动态提供的完整工具集。有关其生命周期能力的判断限定于该提交公开源码与 README；不能把网页可能提供的工具视为稳定保证。

## 已有设计中可以保留的部分

1. OAuth 默认只请求 `openid / userinfo.profile / userinfo.email / colaboratory`，没有默认扩展到 `cloud-platform / drive.file`。
2. 自动浏览器登录使用随机 state，回调监听 `127.0.0.1`；浏览器无法打开时保留手动入口；登录有取消、超时与 generation 检查。
3. 对外授权摘要只含 `authorized / email`；OAuth 错误经过脱敏处理。磁盘文件使用临时文件加 rename，POSIX 下设置 0600。
4. Colab provider 管理 `assign / unassign / assignments / ccu-info`，上传 bootstrap、创建 Kernel、启动 Worker，从 Contents 读取 endpoint；数据面继续使用现有隧道与 Worker 协议。
5. 正常长会话有 WS 心跳、TFE ping、proxy token 刷新；正常退出已有同步 pending-cleanup 机制；恢复按记录中的 provider 分派。

这些机制适合当前桌面应用，修复失败路径的改动边界比更换整套交互模型清楚。

## 发现与修复优先级

### P1：主动关机未处理释放失败，可能报告成功并丢失追踪

位置：`server/colab/provider.js:286`、`server/session.js:1304`、`server/session.js:711`。

`ColabProvider.teardown()` 在非 404/410 的释放失败时返回 `{ ok: false }`。`SessionManager.stop()` 未检查结果，仍清空 handle/secret、把状态设为 absent、显示“已关机”、删除 session 记录，且没有生成 pending-cleanup。随后退出时，provider 虽可能还留有 lastHandle，但 manager 已无 handle/endpoint，`shutdownRemote()` 会提前返回 false；依赖后续退出偶然写补清理也无法覆盖直接崩溃或重试等路径。

`abandonActiveSession()` 切换来源时同样忽略返回结果，清空记录后继续启动新来源，存在类似风险。

**隔离复现：**模拟 provider 返回 `{ ok: false, detail: 'simulated network failure' }`，`stop()` 仍返回 absent，handle 为 null，session 与 pending-cleanup 均不存在。

**建议：**所有释放路径共用可持久化的清理事务。在执行远端释放前登记责任；仅在释放成功或确认 404/410 后删除记录。失败时保留 assignment，显示“已断开，实例释放待确认”，支持重试及浏览器管理入口。切换来源可以继续，但旧实例必须仍可追踪；多实例清理应避免单个文件被新责任覆盖。

### P1：启动早期 assignment 没有及时登记，清理失败后可变成孤儿实例

位置：`server/colab/provider.js:139`、`:163`、`:195`、`:313`；`server/session.js:1044`。

assign 返回后，handle 只存在于 `provision()` 的局部变量。直到上传、Kernel 创建、WS 连接与启动代码执行全部完成，才设置 provider.lastHandle/sessions；manager.handle 更晚才得到它。

因此，在上传/初始化期间崩溃或退出时，常规 pending-cleanup 无法取得 assignment。即使普通异常进入 catch，若 `teardown()` 也失败，其 `{ ok: false }` 会被忽略，provider 没有留下 lastHandle 或清理记录。

**隔离复现：**模拟 assign 成功后暂停上传，`buildPendingCleanupRecord()` 为 null；再模拟上传失败与 unassign 失败，抛出 push_failed 后仍无可补清理的 assignment。

**建议：**assign 返回后立即登记并持久化 assignment 的清理责任，再开始上传。对于 assign 请求已经被服务端受理、但客户端超时/取消而收不到响应的窗口，应持久化请求身份并设计核对机制；不能通过释放账号下所有 assignments 代替所有权判断。

### P1：OAuth 凭据写入早于事务确认，取消与失败仍可覆盖旧账号

位置：`server/colab/client.js:217`、`:237`；`server/colab/oauth.js:173`。

`exchangeCode()` 在返回给登录状态机之前已经写入凭据。`exchangeAndSave()` 返回后才判断 generation、是否含 refresh_token、以及用户信息。这样 generation 校验只能保护界面，不能阻止磁盘副作用。

**隔离复现 A：**换码请求在途时 cancel，之后返回新 token；界面保持 cancelled，磁盘却已经换成被取消账号的凭据。

**隔离复现 B：**已有可用 refresh token 时重新授权，响应缺少 refresh_token；界面报登录失败，原凭据已被不完整的新记录覆盖。

另外，状态机只有在取得 email 且 email 变化时才调用注入的 `persistCredentials()`；正常无 email 的情况依赖 exchange 的隐藏写入副作用，现有 fake exchange 的测试未完整表达生产提交顺序。

**建议：**把换码改成无落盘副作用的请求；统一校验当前 attempt、refresh token、必要 scope 和账号身份后，执行一次受同步保护的提交。提交与取消、重新登录、后台 token 刷新应遵守同一套版本/互斥规则，防止旧请求覆盖新账号。随后更新授权摘要与相关探测缓存。

### P1：手动回调没有校验 state；整个 Colab 授权没有 PKCE

位置：`server/colab/oauth.js:240`、`:346`；`server/colab/client.js:167`、`:217`；`test/colab-oauth.mjs`。

自动回调会核对 state，但 `submitCode()` 只提取 code，丢弃粘贴 URL 中的 state、origin 与回调端口。现有回归甚至使用 `state=ignored` 并期待成功。原始授权码入口本身也无法验证 state。

授权链接没有 `code_challenge`，换码没有 `code_verifier`。installed-app client secret 是客户端公开配置，不能提供 PKCE 对授权码拦截的绑定保护；不应把公开 secret 当作服务端保密凭据。

**隔离复现：**粘贴 `http://localhost:1/?code=fake-code&state=wrong` 仍进入换码并返回 done；生成授权链接没有 code_challenge。

**建议：**在当前 OAuth 客户端支持范围内验证并加入 PKCE S256，每次 attempt 使用独立 verifier。粘贴完整回调时严格检查回调地址和 state；决定裸 code 是否仍保留及其约束。网络回调在 state 校验通过之前不要关闭监听器或取消 attempt timer，避免无关请求终止合法授权。manual 与 browser 回调应共用一次消费锁，阻止并发兑换。

### P2：并发刷新没有合并，原子写临时文件还会互相冲突

位置：`server/colab/client.js:129`、`:245`。

每个调用独立读取过期凭据、发刷新请求、写 `${path}.tmp-${process.pid}`。同进程的两次写使用同一路径，rename 可能发生 ENOENT；同时没有处理响应中轮换后的 refresh_token，也没有阻止旧账号的刷新请求覆盖新登录凭据。

**隔离复现：**两个并发 accessToken 请求都调用 token endpoint；一次成功、另一次 rename 报 ENOENT。模拟刷新响应包含新 refresh_token，落盘仍保留旧值。Google 未必在每次刷新时轮换 token，轮换问题为兼容性缺口。

**建议：**按凭据身份合并刷新请求，写入使用唯一临时文件并序列化；提交时检查账号/凭据版本；接受新的 refresh_token，未返回时保留旧值。`invalid_grant` 等确定失效应落为需重新授权，网络超时或 5xx 则保留凭据并允许重试。

### P2：恢复时首次 WS 连接失败，心跳无法再尝试连接

位置：`server/colab/provider.js:124`、`:369`；`server/colab/client.js:548`、`:573`。

`attach()` 忽略 socket.connect 失败，仍登记 session，注释期望后续心跳重连。但 KernelSocket 初始 `closed=false`，首次握手失败时尚未进入 `#attach()`，没有把 closed 改成 true。`#beat()` 只在 socket.closed 为 true 时连接，于是一直 execute“未连接”的 socket。kernelId 缺失时 socket 为 null，直接访问 `.closed` 还会抛 TypeError。

**隔离复现：**登记未连接但 closed=false 的 KernelSocket 后调用 keepAlive，返回“Kernel WS 未连接”，没有发起重连；null socket 分支返回 TypeError。

**建议：**以实际 ws.readyState/连接状态判断是否需要连接，处理 null，并将失败状态显式建模。缺失 kernelId 时先核对已有 Kernel，决定重建保活通道或终止恢复。重连失败应有退避与可见状态；仅 assignment 仍存在不能表示保活通道正常。

### P2：授权有效性、账号管理与凭据保护仍不完整

位置：`server/colab/client.js:123`、`:285`；`server/colab/oauth.js:118`；`server/app.js:556`；`web/studio/settings/SettingsForm.jsx:67`。

- `readAuthSummary()` 只检查本地有无 refresh token/尚未过期的 access token，不验证 refresh token 是否已被撤销、必要 scope 是否完整。`refreshAuth()` 名字容易让人误以为在线检查；GET login 返回缓存摘要。
- 在线 probe 会捕获鉴权失败，但不会同步使 login.authSummary 失效；设置页还会把历史 login.state=done 视为已有凭据，可能出现“已授权”和使用失败并存。`invalid_grant` 的错误分类也应按结构化错误码处理。
- 只有登录/重新授权/取消等待，没有应用内退出账号、撤销授权或明确的账号切换流程。切换账号后旧 assignment 的所有权和清理也没有绑定 Google sub，可能用新账号凭据处理旧账号资源。
- 实际 standalone 装配会把文件放到 appData/credentials；client 默认路径才是用户目录。两条路径都保存明文 token，Colab 未接入已有 app-config 的 AES-GCM/系统保护主密钥；Windows 上 chmod 0600 不构成有效的 ACL 加固。
- 直接复用 Google CLI 的公开 OAuth client。该 client 的 redirect/scope 政策变更不由本项目控制；项目旧调研已经记录远端 redirect 失效。公开分发前应确认自有 OAuth client 的配置、scope 可用性与验证要求。

以上是源码审查结果；未做真实账号撤销或权限变更实验。

**建议：**区分“本地凭据存在 / 最近在线验证成功 / 需重新授权 / 网络暂不可用”；在线失败与设置状态共用事实来源。提供退出与重新选择账号，先处理旧账号资源；按 OAuth sub 绑定 assignment。Colab 凭据接入现有受保护存储，保留明确的开发脚本适配入口。

## colab-mcp 实际提供什么

上游固定提交的关键文件：

- [README](https://github.com/googlecolab/colab-mcp/blob/b9ab3899e0f1fa493390b1fd6d54aa2e464ecdf1/README.md)：本地客户端要求、tools/list_changed 支持、uvx 启动方式。
- [session.py](https://github.com/googlecolab/colab-mcp/blob/b9ab3899e0f1fa493390b1fd6d54aa2e464ecdf1/src/colab_mcp/session.py)：注入 `open_colab_browser_connection`、打开 Colab notebook、等待前端连接、通过 FastMCPProxy 转发网页提供的工具。
- [websocket_server.py](https://github.com/googlecolab/colab-mcp/blob/b9ab3899e0f1fa493390b1fd6d54aa2e464ecdf1/src/colab_mcp/websocket_server.py)：localhost 随机端口 WS、随机连接 token、Colab origin 白名单、单客户端连接。
- [pyproject.toml](https://github.com/googlecolab/colab-mcp/blob/b9ab3899e0f1fa493390b1fd6d54aa2e464ecdf1/pyproject.toml)：Python >=3.13、FastMCP 2.14.5 等依赖。推荐 uvx 运行，可由 uv 解决环境，但桌面打包仍需处理运行时、下载与离线条件。

连接流程：本地 MCP 客户端启动 Python server → 调用打开浏览器工具 → 浏览器进入 `https://colab.research.google.com/notebooks/empty.ipynb#mcpProxyToken=...&mcpProxyPort=...` → Colab 网页连接本地 WS → 代理网页工具，并在连接状态变化时通知 tools/list_changed。

这里的 mcpProxyToken 是本地桥接连接凭据，不是 Google OAuth access/refresh token。网页登录和 notebook 运行时交互由 Colab 网页承担。公开源码未实现我们现有 `/tun/m/*` OAuth 控制面客户端。

| 维度 | 现有 provider | colab-mcp 公开实现 | 对本项目的影响 |
| --- | --- | --- | --- |
| Google 登录 | 应用维护 installed-app OAuth 与 token | Google 网页维护登录，本地桥接验证连接 token | 若彻底转网页路线，可减少应用持有 Google token |
| GPU 申请/CCU/释放 | provider 自己实现 | 没有对应控制面实现，工具来自网页动态代理 | 不能据仓库保证 lifecycle 等价，需要实测网页工具 |
| 日常使用 | 授权后可无头启动 Worker | 依赖浏览器前端与本地 WS 连接 | 网页关闭、刷新、断线要成为显式产品状态 |
| 长会话/恢复 | 应用管理 WS、proxy token 与记录 | 桥接层维护前端连接；未见 VM 恢复/补清理记录 | 现有恢复和费用控制责任仍需重新设计 |
| 数据面 | Worker HTTP、隧道、二进制产物、SSE | MCP notebook 工具代理 | 图片任务、取消与产物下载需要单独适配；不是移除隧道的现成方案 |
| 应用集成 | 纯 Node/Electron | Python/uv 与 MCP client、动态工具更新 | 当前 `mcp/server.mjs` 是对外 MCP 服务端；接入它还要新增客户端管理 |
| 远端部署 | 授权与连接策略可自行适配 | README 明确客户端应在用户本机运行 | 不能直接假设适合远端 Host 或托管服务 |
| 依赖维护 | 维护 Google 控制面协议 | 依赖官方 bridge、Colab 网页行为和 FastMCP | 降低一部分自维护协议成本，同时引入另一组兼容性依赖 |

上游 README 还说明目前不接收外部 PR，问题与需求通过 Discussions 反馈。它由 Google Colab 组织发布这一点有价值，但不能替代上述能力与失败模式验证。

## 建议实施顺序与完成标准

1. **先收口费用责任：**覆盖 stop、切换来源、初始化失败、进程退出与恢复失败的 assignment 清理记录；注入 unassign 超时/401/5xx，验证不会误报已释放，重启可重试，且只释放本应用拥有的实例。
2. **再收口授权事务：**换码不写盘，提交有版本保护，PKCE/state、回调一次消费、取消与失败不覆盖旧凭据；刷新合并与登录互斥；确定失效同步到 UI。
3. **补恢复与账号管理：**首次 WS 失败后能恢复、null socket 安全处理、账号绑定、退出/切换账号、受保护凭据存储。增加 Colab 特有测试，避免以 Kaggle 通用回归代替。
4. **按需求做独立 browser bridge PoC：**只有当目标是 Agent 可见、用户参与的 notebook 编辑/执行体验时，再引入 colab-mcp 为可选通道。固定上游 commit，实测工具列表、GPU 选择、启动 Worker、产物传输、页面关闭/刷新、进程重启、取消任务与释放确认。达到与现有 provider 相同的费用控制和任务契约后，再讨论迁移范围。

当前调查足以支持“先修现有 provider，colab-mcp 暂不整体替换”的选型判断。真实 Google 账号、浏览器桥接和长时间运行结果需要后续专项验收。
