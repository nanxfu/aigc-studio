# 姿势库（Pose Library）产品与架构设计

## 1. 背景与产品定位

AIGC Studio 底层已打通 SDXL ControlNet Union ProMax（支持 `lineart / scribble / canny / depth`），但直接向普通创作者暴露完整 ControlNet 面板会引入过高的心智负担：用户需要理解控制模式、深度图极性反相、`strength` 与 `end` 采样步数，并自行寻找外部深度图素材。

本方案将前台交互收敛为**「姿势库（Pose Library）」**：
- **前台只表达意图**：用户从中文分类的姿势库里挑选动作与视角，并用三档「姿势贴合度（宽松 / 标准 / 严格）」控制约束力度。
- **后台复用深度图链路**：前端预览展示人眼易读的**素体白模缩略图**，提交生成时后台静默拉取同一姿势 ID 对应的 **900×1200 高清深度图（Depth Map）**，沿现有 `control: { mode: 'depth', image, strength, end, invert: false }` 契约执行，后端与 Worker 零改动。
- **保留逃生口**：选姿弹窗底部保留「上传自定义深度图」轻入口，兼容外部 3D 摆姿软件导出场景。

## 2. 上游数据源与版权边界

姿势索引与素材来自开源整理项目 [`anhao/ai-pose-gallery-zh`](https://github.com/anhao/ai-pose-gallery-zh)（1,439 条 / 288 组 × 5 视角）。

- **版权与非商用合规**：上游仓库的 MIT 协议仅覆盖代码与脚本，原始姿势素体与深度图著作权归原作者 **ギア（@giaaibusi）** 所有，禁止打包倒卖与商业用途。
- **不打包进安装包**：AIGC Studio 安装包不包含任何图库图片或全量图集，由 Host 在用户打开姿势库时按需拉取并缓存在本机应用数据目录（`<appData>/cache/poses/`），同时在选姿弹窗注明原作者来源与非商用提示。

## 3. SFW 安全分级口径

`pose-zh.json` 含 4 大体系，其中 `上半身单人` 下同时混合了可爱系与性感/强调事业线类别：

| 体系 | 全量条数 | 默认 SFW 收录 |
| :--- | ---: | :--- |
| `全身单人・标准系` | 365 | 全部收录（9 个动作分类） |
| `上半身单人` | 400 | 仅收录 `分类 === '可爱系'`（125 条） |
| `全身单人・性感系` | 399 | 默认隐藏 |
| `双人缠绵` | 275 | 默认隐藏 |

默认开启 SFW 过滤后共展示 **490 条（98 组 × 5 视角）**；用户在选姿弹窗中显式切换「显示全部姿势（含 18+）」后可查看全部 288 组。

## 4. Host 代理与本地缓存设计

- **索引路由 `GET /api/poses/catalog`**（`server/poses.js` + `server/routes/poses.js`）
  - 优先从 `https://ai-pose-gallery.anhao.app/data/pose-zh.json` 拉取，失败自动回退至 `https://raw.githubusercontent.com/anhao/ai-pose-gallery-zh/main/data/pose-zh.json`。
  - 本地磁盘缓存 7 天（`pose-zh.json`，约 375 KB）；若缓存已过期但当前离线，自动降级返回过期缓存保证可用性。
  - 按 `体系::姿势编号` 聚合成姿势组，并固定 5 视角顺序：`正面 → 斜侧 → 侧面 → 俯视 → 仰视`。
- **素材路由 `GET /api/poses/asset?id=<id>&kind=thumb|depth`**
  - 严格校验 `id` 白名单（`^[A-Za-z0-9_-]{3,80}$`），杜绝路径穿越。
  - `thumb` 对应 `thumbs/<id>.jpg`（300×400，~15 KB）；`depth` 对应 `img/depth/<id>.webp`（900×1200，~15 KB）。
  - 命中本地 `<cacheDir>/<kind>/<id>.*` 直接返回，未命中时双源拉取并原子落盘，同时下发 `Cache-Control: public, max-age=86400`。

## 5. 前端交互与深度图预处理

### 5.1 左栏「姿势」卡片（`web/studio/rail/PoseSection.jsx`）
- 仅在当前模型支持 ControlNet（`supportsControlNetOf(preset)`）时展示。
- **未选态**：紧凑按钮「选择姿势」+ 本机 GPU 首次使用时的「准备姿势引擎（约 2.5 GB）」提示（隐藏 ControlNet Union 术语）。
- **已选态**：展示素体白模缩略图、姿势名称、**5 视角快捷切换胶囊**（无需重开弹窗即可切换正面/斜侧/侧面/俯视/仰视）、三档贴合度与「更换 / 移除」。

### 5.2 三档贴合度映射（`web/logic/control.js`）

| 档位 | 标准 SDXL 模型（`strength` / `end`） | 蒸馏模型（按 `controlDefaults` 等比缩放） |
| :--- | :--- | :--- |
| `loose`（宽松） | `0.55` / `0.70` | 约 `0.40` / `0.62` |
| `balanced`（标准，默认） | `0.75` / `0.85` | `0.55` / `0.75` |
| `strict`（严格） | `0.95` / `0.95` | 约 `0.70` / `0.84` |

### 5.3 3:4 深度图画幅适配（边缘延展补边）
实测上游 `img/depth/*.webp` 为 **900×1200（3:4）**，遵循 MiDaS「白近黑远」约定，且四角背景灰度位于 **59–75**（并非纯黑 `0`）。当用户目标画幅（如 16:9 或 1:1）与 3:4 偏差超过 8% 时：
- 在 `renderControlImage(..., { mode: 'depth', targetWidth, targetHeight })` 中执行等比居中缩放；
- 留边区域使用**原图最外圈像素延伸（edge-clamp）**填充，避免人物拉伸变形，同时避免纯黑留边在 3:4 边界制造假深度断崖。

## 6. 后续演进：跨模型自动路由

当前姿势库在 SDXL 家族（`supportsControlNet: true`）下走深度图 ControlNet。由于 `ai-pose-gallery-zh` 的每条姿势 ID 同时具备素体白模与深度图，后续可平滑扩展到原生多图参考模型（如 `qwen-image-2.1` 等 `supportsReference: true` 模型）：前端 UI 保持同一套「姿势库」，底层按模型能力自动切换为「发送素体白模到 `referenceImages` + 自动附带姿势引导词」。
