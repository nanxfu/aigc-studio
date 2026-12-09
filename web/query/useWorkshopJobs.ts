/**
 * 工坊的「长任务」入口：批量算子、流水线、视觉感知。
 *
 * 这三个不是普通的一次性写请求：
 *  - 批量算子 / 流水线要对每个作品回报进度、并允许中途 `abort()`；
 *  - 视觉感知要带 `AbortSignal` 且在 2.5s 后由调用方主动放弃。
 * `useMutation` 没有进度与取消的位置，所以这里只做**薄封装**：把资源函数与
 * 参数归一留在 Query 层，`web/studio/` 里的组件不再直接引用 `web/api/workshop`。
 */

import {
  perceiveWorkshopVision,
  runWorkshopBatchOps,
  runWorkshopPipeline,
  saveWorkshopPerceptionTag,
  vectorizeWorkshopImage,
} from '../api/workshop.ts'
import { exportLibraryZip } from '../api/library.ts'

interface BatchOptions {
  paths: string[]
  signal?: AbortSignal
  onProgress?: (progress: any) => void
}

/** 批量算子（一次选多个作品，逐个跑 GPU 算子）。 */
export function runBatchWorkshopOps(options: BatchOptions & { op: any }) {
  return runWorkshopBatchOps(options)
}

/** 流水线（前一阶段产物作为后一阶段输入）。 */
export function runWorkshopPreset(options: BatchOptions & { presetId: string }) {
  return runWorkshopPipeline(options)
}

/** 多个作品打包成 ZIP（二进制下载）。 */
export function exportWorkshopZip(paths: string[], name?: string) {
  return exportLibraryZip(paths, name)
}

/** 本机 WASM 矢量化：返回 SVG 文本，不占 GPU 队列。 */
export function vectorizeToSvg(body: Record<string, unknown>) {
  return vectorizeWorkshopImage(body)
}

/** L2 视觉感知：调用方自带超时 AbortController。 */
export function perceiveWorkshopPixels(
  pixels: { width: number; height: number; data: string },
  options: { signal?: AbortSignal } = {},
) {
  return perceiveWorkshopVision(pixels, options)
}

/** 回写作品的感知标签（供下次打开工坊直接命中）。 */
export function persistWorkshopPerceptionTag(body: {
  path: string
  tag: Record<string, unknown>
}) {
  return saveWorkshopPerceptionTag(body)
}
