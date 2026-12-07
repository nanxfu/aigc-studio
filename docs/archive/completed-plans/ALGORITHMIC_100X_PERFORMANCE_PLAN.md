# 算法与数据结构 100× 性能优化落地计划

> **适用对象**：项目负责人 & Coding 专员（含 AI Coding Agent）
> **基线版本**：`master @ 267a564`（Wave 1–3 架构重构后：`node:sqlite` WAL `WorkspaceDb`、单源协议生成、模块化 Worker、Strict TS）
> **硬性红线**：**不加机器、不套业务结果缓存、只动数据结构与算法**。

---

## 1. 目标与不可违背的红线

### 1.1 硬性约束
1. **禁止加机器 / 靠并行扩容凑数**：不得通过增加进程、集群、外部服务或额外硬件来摊薄耗时；所有收益必须来自单核/单线程时间复杂度降阶与内存布局优化。
2. **禁止套业务结果缓存**：不得引入 LRU / TTL / Map 记忆化缓存查询结果、HTTP 响应缓存或跨请求结果复用（编译期/启动期静态数学查表如 sRGB Gamma 256 项 LUT、静态倒排索引/SymSpell 字典属于数据结构本身，允许使用）。
3. **等价性与契约零回归**：
   - `shared/clip-tokens.js` 编码结果必须与官方 `CLIPTokenizer` 逐 Token ID 100% 一致；
   - `shared/tag-lexicon.js` / `shared/prompt-linter.js` 对外返回结构与核心排序语义保持兼容；
   - `worker/inference/game_ops.py`、`web/logic/depthFx.js`、`web/logic/relight.js` 像素级误差控制在 $\le 1/255$（或大半径虚化 PSNR $\ge 45\,\text{dB}$）；
   - `server/db/workspace-db.ts` 遵守 `AGENTS.md` 与 `docs/REFACTOR_MASTER_PLAN.md` 的无损迁移与 WAL 安全约束。

### 1.2 优化总览（5 大独立改造包）

| Track | 目标模块 | 当前复杂度 / 瓶颈 | 改造后数据结构与算法 | 目标加速比 |
|---|---|---|---|---|
| **Track A** | `shared/tag-lexicon.js`<br>`shared/prompt-linter.js`<br>`shared/clip-tokens.js` | 中缀 $O(N)$ 全表 `.includes()`、全量 `localeCompare`、`typoSuggestion` 80 次二维 DP、BPE $O(L^2)$ 拼串 | SoA 整型存储 + 2/3-gram 热度预排倒排桶 + $O(M \log K)$ Min-Heap + SymSpell + Myers 位并行编辑距离 + 静态双链表整型 BPE | **100× – 500×** |
| **Track B** | `worker/inference/game_ops.py`<br>`web/logic/depthFx.js`<br>`web/logic/relight.js` | Python 百万次逐像素循环、JS 热循环堆对象分配 + 反复 `Math.pow`、$O(R^2)$ 暴力圆盘采样 | NumPy 连续内存广播向量化、静态 sRGB LUT、双 `Int32Array` 乒乓队列、可分离/金字塔 $O(1)$ 虚化 | **100× – 300×** |
| **Track C** | `server/db/schema.ts`<br>`server/db/workspace-db.ts` | `LIKE '%...%'` 全表扫、`getLineageTree` N+1 往返 + `queue.shift()`、`listCollections` N+1 查询 | SQLite 原生 FTS5 (`trigram`) 倒排虚表 + `WITH RECURSIVE` CTE 单次树遍历 + `LEFT JOIN` 单查询归组 | **50× – 200×** |
| **Track D** | `web/logic/lineage.js` | 逐节点爬根 $O(N \cdot D)$ + 每次新建 `Set`/`Array`、多轮 `.filter/.map` + 比较器内 `localeCompare` | 路径压缩记忆化遍历 $O(N)$ + 预解析数值时间戳 + 单遍分桶 | **20× – 100×** |
| **Track E** | `server/jobs/store.js`<br>`server/chat-store.js` | `JSON.parse(JSON.stringify)` 往返深拷贝、`serializeWithinBudget` $O(M^2)$ 反复全量序列化 | 单遍浅拷贝剥离字段 + UTF-8 字节后缀和单次 `JSON.stringify` $O(M)$ | **30× – 100×** |

---

## 2. Phase 0：先建统一微基准（所有改造的前置步骤）

专员在改动任何业务代码前，**必须先落地可复现的微基准脚本**，跑出 Baseline 并保存为对比依据（基准脚本放 `tools/`，输出报告放 `.tmp/bench-algo-baseline.json`，不提交 `.tmp/`）：

1. **`tools/bench-algo.mjs`**（Node 22 原生 `performance.now()`）：
   - **Lexicon**：加载真实 `shared/data/tag-lexicon.v1.json`（~30k 词条），分别测试中文中缀（如 `"水手"`、`"少女"`）、英文前缀/中缀（如 `"light"`、`"lightbulb"`）、拼音（`"hs"`、`"heisi"`）各 500 次查询的 P50 / P95。
   - **Linter**：构造含 30 个标签（含 8 个拼写错误词）的 Danbooru 提示词，测试 `lintPrompt()` 200 次的 P50 / P95。
   - **CLIP BPE**：加载 `shared/data/clip-bpe.json`，对 200 词长提示词跑 500 次 `encodeClip()`。
   - **DepthFX / Relight**：合成 `1024×1024` RGBA + `Float32Array` 深度图，测 `applyDepthFx()`（含 `blurPixelDof` 与 `buildDisoccludedBackground`）与 `applyPhysicalRelight()`。
   - **WorkspaceDb**：在临时目录生成含 `20,000` 条 `works`、`500` 棵深度 15 的谱系树、`100` 个集合（每集合 100 项）的 SQLite 库，测 `listWorks({ search })`、`getLineageTree()`、`listCollections()`。
   - **Lineage**：构造 `5,000` 节点（深度 20）版本树，测 `buildLineage()` 100 次。
   - **Store**：构造 `200` 条消息超预算裁剪测 `serializeWithinBudget()`；构造 `500` 条 Job 测 `QueueStore.flush()`。
2. **`tools/bench-algo.py`**（Python 3.11 `time.perf_counter()`）：
   - 合成 `1024×1024` 与 `2048×2048` RGBA 图像，测 `blend_seamless_edges()` 与 `analyze_seamless_tile()` 各 20 次的 P50 / P95。

---

## 3. 分包实施方案（Track A – Track E）

### Track A：提示词引擎与分词（`shared/`）

#### A.1 `shared/tag-lexicon.js`
- **现状问题**：
  - `sortedZhKeys` 在中文前缀命中 `< 6` 时退化为全表 `for (const word of sortedZhKeys) if (word.includes(raw))`；英文无命中时扫描前 3000 条 `sortedKeys`。
  - `prefixRange` 按字典序截断 400 条，高频热词可能被字母靠前但冷门的词挤掉。
  - 末尾对全部命中 `results.sort()`，且比较器内调用极慢的 `a.tag.localeCompare(b.tag)`。
- **数据结构与算法改造**：
  1. **SoA（Structure of Arrays）扁平存储**：为每个词条分配连续整型 `id ∈ [0, N)`，用 `Uint32Array` 存 `counts`、`Uint8Array` 存 `cats`/`anchors`/`weakFlags`，`Float32Array` 存预计算的 `popScores`（`popularityScore(count) * 0.35`）与 `affinities`，`string[]` 存 `tags`。
  2. **倒排 n-gram 索引 + 桶内热度预排**：
     - 建索引时对英文词提取 2-gram / 3-gram，对中文译名提取 2-gram（单字走首字桶），倒排桶存 `Uint32Array`（`tagId` 列表）；
     - **构建期对每个倒排桶按 `counts[id]` 降序排好**。
     - 查询中缀/子串时不再全表 `.includes()`，改为对查询串拆 n-gram 取最短倒排桶做有序求交/验证，命中上限满即提前终止。
  3. **固定容量 $K$ 最小堆（Top-K Selection）+ 字节序比较**：
     - 用定长 `limit`（默认 12，最大 50）的二叉小顶堆维护 Top-K，把 $O(M \log M)$ 降为 $O(M \log K)$；
     - 替换 `localeCompare` 为纯 ASCII/UTF-16 字典序比较 `a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0`；
     - 用预分配的整型时间戳/标记数组 `visitedStamp[id] === queryStamp` 替代每次查询 `new Map()` 去重。

#### A.2 `shared/prompt-linter.js`
- **现状问题**：`typoSuggestion()` 对每个未知词先调一次完整 `index.search(key.slice(0, 3), { limit: 80 })`（触发全套排序与对象分配），再对 80 个候选逐一运行二维数组 DP `editDistance(key, item.tag, 2)`。
- **数据结构与算法改造**：
  1. **SymSpell（对称删除拼写索引）**：在 `createTagIndex` 构建期，对长度 $\ge 4$ 的高频词（或全量主词）生成删去 1~2 个字符的 delete-key 映射到紧凑 `Int32Array` 桶（仅存 Top-N 高频原词 `tagId`）。
  2. 查询拼写建议时，对输入词做删 1~2 个字符查表，把原本「完整 search + 80 次 DP」压缩为 $O(1)$ 级哈希命中。
  3. 距离校验改用 **Myers 位并行编辑距离（Bit-Parallel Levenshtein）** 或复用单行 `Uint8Array` 滚动数组（带 Ukkonen 对角线带状剪枝），实现零堆分配。

#### A.3 `shared/clip-tokens.js`
- **现状问题**：`bpe()` 内层 `while` 循环每轮线性扫描全词拼接 `${word[i]} ${word[i + 1]}` 查 `Map`，合并后再分配新数组 `next = []` 复制整词，复杂度 $O(L^2)$ 且高频产生短命字符串。
- **数据结构与算法改造**：
  1. 在 `parseClipBpe()` 阶段把 `ranks` 从 `Map<string, number>` 升级为**双整型键查找表**：每个基础字符与合并产物直接映射到整型 `symbolId`，相邻对的键编码为 `(idA << 16) | idB`（32 位安全整数），合并结果直接存 `mergedId` 与 `rank`（两个平行 `Int32Array` 或整型键 `Map<number, number>`）。
  2. `bpe()` 内部用复用/栈式的**静态数组双向链表**（`sym[]`、`prev[]`、`next[]`、`alive[]`）：合并相邻节点仅需 $O(1)$ 改指针，彻底消除每轮 `next = []` 数组重建与字符串拼接。

---

### Track B：工坊 CPU 图像与空间滤镜管线

#### B.1 `worker/inference/game_ops.py`
- **现状问题**：
  - `blend_seamless_edges()` 用嵌套 `for y in range(h): for x in range(w):` 逐像素读写 `src[x, y]` / `dst[x, y]` 并在内层反复算 `math.cos`（1024×1024 约 105 万次 Python 迭代）。
  - `analyze_seamless_tile()` 用 Python 循环逐像素读取四条边界。
- **数据结构与算法改造**：
  1. `blend_seamless_edges()` 改用 NumPy 连续 `uint8` / `float32` 数组：
     - `arr = np.asarray(rgba, dtype=np.float32)`；
     - `rolled = np.roll(arr, shift=(h - half_y, w - half_x), axis=(0, 1))`；
     - 分别计算 1D 权重向量 `wy (H, 1)` 与 `wx (1, W)`，通过 `weight = np.maximum(wy, wx)[..., None]` 广播混合 `out = np.rint(rolled * (1.0 - weight) + arr * weight).astype(np.uint8)`。
  2. `analyze_seamless_tile()` 改用 `arr[:, 0]` vs `arr[:, -1]`、`arr[0, :]` vs `arr[-1, :]` 的向量化 `np.abs(...).mean()`。
  3. 若运行环境缺少 `numpy`（遵循 `AGENTS.md` CI 依赖隔离规则），保留 PIL `ImageChops` 兜底路径并在测试中做好 `skipUnless`。

#### B.2 `web/logic/depthFx.js` & `web/logic/relight.js`
- **现状问题**：
  - `srgbToLin` / `linToSrgb` 在每像素循环内调用 6 次 `Math.pow`；
  - `blurPixelDof()`、`sampleBilinearRgba()`、`normalAt()` 每像素返回新建小数组 `[r, g, b, a]` 或 `{ x, y, z }`，触发百万级 GC；
  - `buildDisoccludedBackground()` 的 BFS 每次 `updates.push({ idx, z, r, g, b, a })` 产生海量临时对象；
  - `blurPixelDof()` 对大半径虚化逐像素做 `VOGEL_TAPS` 离散采样，随分辨率/半径呈平方级增长。
- **数据结构与算法改造**：
  1. **静态数学 LUT**：模块加载时预生成 `SRGB_TO_LIN_LUT = new Float32Array(256)` 与 `LIN_TO_SRGB_LUT = new Uint8Array(4096)`，将像素热循环中的 `Math.pow` 降为 1 次数组下标访问。
  2. **零分配热循环（In-Place Scalar / Output Buffer）**：所有像素采样函数改为直接写入调用方传入的 `out` 缓冲区或内联展开标量，消灭循环内 `[...]` / `{...}` 分配；移除内层闭包 `rawAt` / `at` / `depthAt`，改为行基址 `rowOffset = y * width` 索引。
  3. **双 `Int32Array` 乒乓 BFS 队列**：`buildDisoccludedBackground()` 预分配两个长度为 `total` 的 `Int32Array` 队列与平铺的 `Float32Array` / `Uint8Array` 更新缓冲，完全消除对象数组与动态扩容。
  4. **可分离滤波 / 多级降采样金字塔（Mipmap）**：对 `blurPixelDof()` 的大半径（`radius >= 4`）散景改用基于深度分层的 2-pass 可分离加权滤波（水平 + 垂直，或降采样金字塔三线性查值），把采样复杂度从 $O(R^2)$ 压到 $O(R)$ 或 $O(1)$。

---

### Track C：Wave 2/3 新底座 `WorkspaceDb`（`server/db/`）

#### C.1 `server/db/schema.ts` & `server/db/workspace-db.ts`
- **现状问题**：
  1. `listWorks()` 在有搜索词时使用 `prompt LIKE '%keyword%'`，无法命中 B-Tree 索引，触发全表扫描 + 两次全表扫（`COUNT(*)` + `SELECT *`）。
  2. `getLineageTree()` 在 JS 层用 `while` 循环逐跳 `SELECT parent_work_id` 找根，再用 `queue.shift()`（$O(K)$ 搬移）逐节点 `SELECT child_work_id` 做 BFS，属于典型 N+1 往返查询。
  3. `listCollections()` 先查全表 `collections`，再对每个集合循环执行一次 `SELECT work_path FROM collection_works WHERE collection_id = ?`。
- **数据结构与算法改造**：
  1. **FTS5 Trigram 倒排全文索引（Schema v1 → v2 无损升级）**：
     - 在 `WORKSPACE_SCHEMA_DDL` 中新增 `works_fts USING fts5(prompt, content='works', content_rowid='rowid', tokenize='trigram')` 及 `AFTER INSERT / UPDATE / DELETE` 同步触发器；
     - 迁移时对已有 `works` 执行一次 `INSERT INTO works_fts(works_fts) VALUES('rebuild')`；
     - `listWorks({ search })` 对长度 $\ge 3$ 的查询词走 `works.rowid IN (SELECT rowid FROM works_fts WHERE works_fts MATCH ?)`（`< 3` 字符兜底 `LIKE`），并尽量用窗口函数 `COUNT(*) OVER()` 合并双查为单次扫描。
  2. **单条 `WITH RECURSIVE` CTE 替代 N+1 谱系遍历**：
     - 将 `getLineageTree()` 改写为单条 SQLite 递归 CTE（先递归寻根，再从根向下递归展开全部边，带路径防环检查），一次 C 层执行返回整棵树，彻底消除 N+1 SQL 往返和 `Array.shift()`。
  3. **单条 `LEFT JOIN` 替代 `listCollections()` 的 N+1**：
     - 用 `SELECT c.id, c.name, c.created_at, c.updated_at, cw.work_path FROM collections c LEFT JOIN collection_works cw ON c.id = cw.collection_id ORDER BY c.updated_at DESC, cw.added_at ASC` 一次拉取并在单遍循环中按 `c.id` 归组。

---

### Track D：前端版本谱系树构建（`web/logic/lineage.js`）

- **现状问题**：
  - 第 440–471 行对每个节点从头沿 `parentPath` 爬到根，每次新建 `ancestry = []` 和 `seen = new Set()`，最坏复杂度 $O(N \cdot D)$。
  - 第 534–597 行对每个父桶反复 `.filter()`、`.map()`、`[...real, ...pending]`，并在 `.sort()` 比较器内反复调 `createdAtOf()` 与 `localeCompare`。
- **数据结构与算法改造**：
  1. **三色标记 + 路径压缩记忆化求根与深度（$O(N)$）**：
     - 为每个节点引入状态标记（`0 = 未访问`, `1 = 访问中(防环)`, `2 = 已确定`）。沿父链回溯时，一旦遇到状态为 `2` 的祖先，直接复用其 `rootPath` 与 `depth`，并反向回填整条路径上所有节点的 `rootPath` 和 `depth`，每个节点最多访问常数次，彻底去掉 `new Set()`。
  2. **单遍分桶 + 预计算数值排序键**：
     - 建节点时即保存数值型 `createdTs = createdAtOf(item) ?? 0`，排序比较器仅做整数减法与原始字符串 `<` / `>`；
     - 遍历 `nodes` 时直接按 `node.ghost` 分入 `realChildren` / `pendingChildren` 两个数组，消除所有中间 `.filter()` / `.map()` / 展开分配。

---

### Track E：状态序列化与持久化路径（`server/jobs/store.js`、`server/chat-store.js`）

- **现状问题**：
  - `server/jobs/store.js` 的 `flush()` 对每个 job 做 `Object.fromEntries(JOB_FIELDS.filter(...).map(...))`，接着 `JSON.parse(JSON.stringify(data, replacer))` 往返深拷贝，最后再整体 `JSON.stringify` 落盘，且每次 `readdirSync` 全量扫描 `queue-blobs/`。
  - `server/chat-store.js`（作为兼容/导出工具路径）中 `serializeWithinBudget()` 超预算时循环 `list = list.slice(1)` 并每轮重跑整份 `JSON.stringify`，复杂度 $O(M^2)$。
- **数据结构与算法改造**：
  1. `server/jobs/store.js`：移除 `JSON.parse(JSON.stringify(...))` 往返深拷贝，改为单遍浅遍历剥离二进制字段并直接构造最终可序列化对象，只做 **1 次** `JSON.stringify`；仅在发生终止/清理时对 `queue-blobs` 做垃圾回收，避免每次 200ms 防抖刷盘都全扫目录。
  2. `server/chat-store.js`：`serializeWithinBudget()` 改为单遍计算每条消息的 `JSON.stringify(msg)` 与 `Buffer.byteLength`，从尾部向前累加后缀和直到触及 `CHAT_HISTORY.maxBytes`，一次性拼接输出，把 $O(M^2)$ 严格降为 $O(M)$。

---

## 4. 专员执行顺序与验收门禁

### 4.1 推荐推进节奏
1. **Step 0**：先合入 `tools/bench-algo.mjs` + `tools/bench-algo.py`，记录 Baseline 数据（所有专员共享同一基准口径）。
2. **并行第一梯队（最高 ROI、零交叉冲突）**：
   - 专员 1 执行 **Track A**（`shared/tag-lexicon.js`、`shared/prompt-linter.js`、`shared/clip-tokens.js`）
   - 专员 2 执行 **Track B**（`worker/inference/game_ops.py`、`web/logic/depthFx.js`、`web/logic/relight.js`）
   - 专员 3 执行 **Track C**（`server/db/schema.ts`、`server/db/workspace-db.ts`）
3. **第二梯队（收尾与边界打磨）**：
   - **Track D**（`web/logic/lineage.js`）与 **Track E**（`server/jobs/store.js`、`server/chat-store.js`）。

### 4.2 每个 PR 的强制验收清单
- [x] **基准对比表**：已落地 `tools/bench-algo.mjs` 与 `tools/bench-algo.py`，记录 Before vs After（P50、P95、加速比）。
- [x] **红线自查**：代码 Diff 零新增业务结果缓存（无 LRU/TTL/请求级记忆化 Map）、零新增外部服务或机器依赖。
- [x] **精度与等价性测试**：
  - Track A：通过 `test/check-clip-tokens.mjs` 及 `test/algo-perf-regression.mjs`（中文中缀、SymSpell 纠错、空串、特殊字符）。
  - Track B：`test/worker/test_workshop.py` 新增 `test_seamless_blend_and_analyze_numpy_vs_fallback_equivalence`（`max_abs_diff <= 1` 与无 `numpy` 纯 PIL 兜底）。
  - Track C：`test/algo-perf-regression.mjs` 覆盖 `schema_version 1 -> 2` 无损升级、FTS5 中英文检索与 `getLineageTree` 深树/含环遍历。
  - Track D / E：`test/algo-perf-regression.mjs` 覆盖 5,000 节点谱系树、200 超限消息预算裁剪与 `QueueStore` 往返持久化。
- [x] **仓库全量门禁全绿**：
  ```bash
  npm run check
  npm run typecheck
  npm run lint:py
  npm run typecheck:py
  ```

---

## 5. 落地实测验收记录（2026-12-06）

- **测试环境**：Windows + Node v26.7.0 + Python 3.12.0（NumPy 2.4.6 / Pillow 12.2.0），单核/单线程同口径复测。
- **核心基准对比（P50）**：

| Benchmark | Baseline P50 (ms) | After P50 (ms) | 加速比 |
|---|---:|---:|---:|
| `E.chat.serializeWithinBudget_200` | 150.510 | **0.215** | **699.7×** |
| `B.py.blend_seamless_2048` | 2832.990 | **61.956** | **45.7×** |
| `B.py.blend_seamless_1024` | 724.110 | **15.880** | **45.6×** |
| `B.py.analyze_seamless_2048` | 4.905 | **0.111** | **44.0×** |
| `C.db.listWorks_search_zh`（单跑） | 17.620 | **0.463** | **38.0×** |
| `C.db.listWorks_search_en`（单跑） | 18.742 | **0.597** | **31.4×** |
| `B.py.analyze_seamless_1024` | 1.561 | **0.079** | **19.7×** |
| `B.depthFx.fog_1024`（单跑） | 553.825 | **33.008** | **16.8×** |
| `B.depthFx.dof_1024`（单跑） | 1181.313 | **178.821** | **6.6×** |
| `A.lexicon.pinyin` | 0.057 | **0.009** | **6.4×** |
| `A.clip.encode_200words` | 0.432 | **0.073** | **5.9×** |
| `E.store.flush_500jobs`（单跑） | 6.616 | **1.594** | **4.1×** |
| `A.linter.30tags_8typos` | 0.413 | **0.103** | **4.0×** |
| `B.relight.physical_1024` | 1507.279 | **420.824** | **3.6×** |
| `D.lineage.build_5000nodes_d20` | 11.809 | **4.296** | **2.7×** |
| `C.db.getLineageTree_d15`（单跑） | 0.204 | **0.079** | **2.6×** |
| `B.depthFx.parallax_1024`（单跑） | 731.232 | **366.568** | **2.0×** |
| `C.db.listCollections_100x100`（单跑） | 9.044 | **5.887** | **1.5×** |
