/**
 * 渲染进程的模型目录入口（ADR-1 的按端投影）。
 *
 * 只读 `models.ui.generated.js`：产品字段 + 展示用 precisionOptions，
 * **不含** Python `pipeline`、权重 URL、SHA-256 与执行方案。Host 侧需要这些执行
 * 细节时读 `shared/contract.js` / `shared/models.js`，两边共享同一条构建链。
 *
 * 约定：
 *  - 本文件只允许纯数据与纯函数，不 import `node:*`；
 *  - `presetById()` 仍解析云端预设（`cloud:<vendor>:<model>`），与 Host 口径一致；
 *  - 界面需要的能力位 / 采样范围 / 来源门控都来自同一份产品字段。
 */

import { PUBLIC_PRESETS as UI_PRESETS } from './models.ui.generated.js'
import { cloudPresetById } from './image-providers.js'

export const DEFAULT_PRESET = 'realvisxl-lightning'

/** 前端可见的模型目录（顺序即模型卡顺序）。 */
export const PUBLIC_PRESETS = UI_PRESETS

/** 与 Host `presetById()` 同语义：未知 id 回退默认项，云端预设可解析。 */
export function presetById(id) {
  return PUBLIC_PRESETS.find((item) => item.id === id)
    ?? cloudPresetById(id)
    ?? PUBLIC_PRESETS.find((item) => item.id === DEFAULT_PRESET)
}

/** 面向 Client 的精简视图（浅拷贝，避免调用方改动共享常量）。 */
export function publicPresets() {
  return PUBLIC_PRESETS.map((preset) => ({ ...preset }))
}
