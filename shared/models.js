/**
 * 模型预设目录（Host / MCP / 工具侧的唯一读取入口）。
 *
 * 数据来自 `models/<id>/{spec,backends/*}.json` 的编译产物；这里的 PROJests 含完整
 * `pipeline` 与执行方案，只给 Host 消费。渲染进程走 `shared/models.ui.generated.js`，
 * 避免把 Python 加载配方与权重 URL 打进前端包。
 */

import { PRESETS, PUBLIC_PRESETS } from './models.generated.js'
import { cloudPresetById } from './image-providers.js'

export { PRESETS }
export { PUBLIC_PRESETS }

export const DEFAULT_PRESET = 'realvisxl-lightning'

/**
 * 按 id 取预设；未知 id 回退到默认项。
 *
 * M3.5 起额外接受云端预设 id（`cloud:<vendor>:<model>`）：它不在 models/ 里，
 * 但同样要能被 JobQueue / 参数区 / 模型卡解析，避免为商业 API 再维护第二条目录。
 */
export function presetById(id) {
  return PRESETS.find((item) => item.id === id)
    ?? cloudPresetById(id)
    ?? PRESETS.find((item) => item.id === DEFAULT_PRESET)
}

/** 面向 Client 的精简视图（去掉下发远端用的 pipeline 细节，避免双份真相）。 */
export function publicPresets() {
  return PUBLIC_PRESETS.map((preset) => ({ ...preset }))
}
