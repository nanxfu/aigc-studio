# Delight 迭代验收 · 2026-11-28

本轮完成用户确认的六项改进，并一并收口此前的灵感预览、种子骰子与按住看原图。体验延续「黑白灰数字印相室」：通过可直接检查的作品、连续的操作位置和准确的完成反馈，让创作过程更有把握。

## 创作探索与对比

- 灵感示例在悬停或键盘聚焦时展示完整提示词，点击原样带入，并显示文字与对勾确认；画面与视频空态共用 [InspirationPicker.jsx](../../../web/studio/stage/InspirationPicker.jsx)。
- 图片和视频参数共用 [SeedField.jsx](../../../web/studio/rail/SeedField.jsx)：立即抽取并固定契约范围内的种子，图标单次旋转 320ms；减少动态效果时取消旋转，恢复随机仍清空种子。
- 舞台与工坊共用 [CompareSlider.jsx](../../../web/studio/stage/CompareSlider.jsx) 的「按住看原图」；空格、指针取消、失焦或页面隐藏均可可靠恢复原有分隔线位置。

## 已完成范围

| 页面 / 场景 | 可体验的行为 | 主要实现 |
| --- | --- | --- |
| 工坊 · 序列帧 | 缩略图时间线、拖动播放头、播放 / 暂停、上 / 下一帧；完整图集与逐帧预览往返保留选中的帧。方向键、空格和 Home / End 可操作；隐藏页面停止播放调度。 | [SpritePlayer.jsx](../../../web/studio/workshop/SpritePlayer.jsx)、[WorkshopStage.jsx](../../../web/studio/workshop/WorkshopStage.jsx) |
| 工坊 · PBR | 使用同一版本、同尺寸的反照率 / 法线 / 粗糙度 / 金属度四图合成预览；拖动或键盘移动光源、原色对照、复位光源。加载失败可返回通道继续查看。 | [MaterialPreview.jsx](../../../web/studio/workshop/MaterialPreview.jsx) |
| 作品库 · 批量选择 | 工具条下显示已选缩略图，点击取消；筛选保留选择，删除同步移除。等待系统剪贴板写入成功后确认路径数量，失败可重试。 | [Gallery.jsx](../../../web/studio/Gallery.jsx)、[GalleryToolbar.jsx](../../../web/studio/gallery/GalleryToolbar.jsx) |
| 助手 → 参数面板 | 接收摘要展示实际模型、画幅和张数，提示词 / 画幅 / 张数字段原位标记；跨来源保留当前模型并说明。编辑、切作品或切工作区清除旧摘要。助手复制按钮也等待真实写入结果。 | [useChatThread.js](../../../web/studio/hooks/useChatThread.js)、[Rail.jsx](../../../web/studio/Rail.jsx)、[ChatCards.jsx](../../../web/studio/chat/ChatCards.jsx) |
| 设置 · 本机模型 | 下载就绪后说明对应能力并提供使用入口；抠图进入极速路径，深度进入端侧路径，超分回到创作页提示选择作品。从已打开的工坊跳转也保留当前作品；遵循未保存设置的保护流程。 | [SettingsLocalModelsSection.jsx](../../../web/studio/settings/SettingsLocalModelsSection.jsx)、[SettingsDrawer.jsx](../../../web/studio/SettingsDrawer.jsx)、[Workshop.jsx](../../../web/studio/workshop/Workshop.jsx) |
| 后台任务完成 | 用真实结果缩略图与数量提示本次会话完成的作品，保留当前视图。点某张缩略图回看对应结果，点数量打开队列；关闭提醒保留队列记录，新完成结果再次提示。 | [CompletedWorksNotice.jsx](../../../web/studio/CompletedWorksNotice.jsx) |

设计规则已写入 [DESIGN.md](../../DESIGN.md) 的「创作探索的反馈」「工坊逐帧与材质查看」和「挑选、交接与完成反馈」；完成状态与规格摘要分别同步至 [ROADMAP.md](../../ROADMAP.md) 和 [SPEC.md](../../SPEC.md)。

## 验证结果

- `npm run build` 通过；保留项目现有的大包体积及测试 CJS `import.meta` 提示。
- 最终 `npm run test:client` 全部通过，**33/33 步**；新增 [check-client-delight.mjs](../../../test/check-client-delight.mjs) 的五项状态回归与助手真实表单交接断言通过。
- 提交前将 Git 暂存版本导出到独立目录，排除并行 3D 功能后再次构建与执行客户端回归：构建通过，客户端 **33/33 步**，其中工坊渲染 **50/50** 通过；本提交可独立构建与验证。
- 真实 Edge / Chromium：1440×900、1024×720、390×844；覆盖浅 / 深色、中 / 英文、触屏及减少动态效果。校验播放前后实际像素、暂停位置、键盘与光源拖动产生的材质像素变化。
- 恢复路径通过：剪贴板拒绝后重试、在途换选不误报成功、无 WebGL 的 CPU 材质预览、贴图加载失败后的通道恢复、设置未保存时继续编辑 / 放弃后跳转。
- 连续操作通过：图集往返保留帧、换作品重置帧、页面隐藏后恢复播放；工坊内进入本机工具保留所选作品，重复进入同工具重新应用对应本机路径。
- 后台结果通过：完成时保持作品库页面、数量准确、第二张缩略图打开第二张结果；桌面与 390px 触屏均验证。
- 图集与逐帧模式的往返已捕获普通 / 减少动态效果的连续帧，并经独立动效复核，无阻塞问题。
- 灵感、种子与原图对比另覆盖六组桌面 / 窄屏 / 手机 / 中英 / 浅深色 / 减少动态效果场景；种子即时生效、对比恢复位置及视频共用路径均通过。种子骰子的普通 / 减少动态效果连续帧已独立复核。

浏览器检查脚本、日志和截图保存在本地忽略目录 `tools/.preview/`；动效报告在 `.impeccable/review/delight-round2/motion/`。

## 验证边界

PBR 是当前四张材质贴图驱动的平面光照检查，复用 WebGL 渲染及 240px CPU 降级；未重建三维几何。模型就绪与后台任务流转使用预览接口状态验证，本轮没有下载模型或提交远端 GPU 推理。交付为本地 Git 提交，未发布或部署。
