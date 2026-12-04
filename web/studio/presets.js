/**
 * 工作台画面比例数据。
 *
 * 0.10.0 起删除静态「风格预设」：风格由提示词内容与模型本身表达，
 * 不再有风格词表、风格负向层与暗箱后缀拼接。
 *
 * id 清单与顺序来自 `shared/contract.js` 的 `RATIO_IDS`（唯一来源），
 * 本文件只保留默认「id → 像素」数据；真实档位换算由
 * `shared/generation-size.js` 按当前模型能力执行，不在本文件重复。
 *
 * 宽高先交给契约全局边界钳制；具体档位与模型能力在
 * `shared/generation-size.js` 中统一换算。
 */

import { RATIO_IDS } from '../../shared/contract.js'

import { clampSize } from '../logic/clamp.js'

/** 画面比例 → 像素（按比例算出的近似值，使用前再钳到契约边界）。 */
const RATIO_SPECS = {
  '1:1': { width: 1024, height: 1024 },
  '16:9': { width: 1280, height: 720 },
  '9:16': { width: 720, height: 1280 },
  '4:3': { width: 1152, height: 864 },
  '3:4': { width: 864, height: 1152 },
  '3:2': { width: 1248, height: 832 },
  '2:3': { width: 832, height: 1248 },
  '21:9': { width: 1536, height: 656 },
}

export const DEFAULT_RATIOS = RATIO_IDS
  .map((id) => (RATIO_SPECS[id] ? { id, ...RATIO_SPECS[id] } : null))
  .filter(Boolean)

export function ratioToSize(ratio) {
  return { width: clampSize(ratio.width), height: clampSize(ratio.height) }
}
