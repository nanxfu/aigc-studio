/**
 * 「本机模型」页签的展示层纯函数：海报、体积口径与版本条。
 *
 * 只做读侧投影，不下发任何命令；所有数值都来自既有资产表与 `localGpu` 状态，
 * 这样同一份数据在模型选择卡和设置页里读起来一致。
 */

import { localGpuNeededBytesOf } from '../../../shared/local-gpu-ui.js'
import { formatText } from '../../logic/format.js'
import { posterOf } from '../modelPicker/modelPickerLogic.js'

const TASK_GLYPH = {
  vision: 'focus',
  cutout: 'frame',
  depth: 'cube',
  upscale: 'expand',
  'prompt-eval': 'sparkles',
}

/** 辅助 ONNX 模型的线稿图标：找不到时退回通用图像符号。 */
export function taskGlyphOf(task) {
  return TASK_GLYPH[task] || 'image'
}

/** 生图预设海报；无海报的目录条目返回空串，由调用方画占位字形。 */
export function shelfPosterOf(presetId) {
  return presetId ? posterOf({ id: presetId }) || '' : ''
}

export function formatModelBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n <= 0) return '0 MB'
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`
  return `${(n / 1024 ** 2).toFixed(1)} MB`
}

/** 紧凑体积：货架摘要一行要用，去掉尾随 0 但不丢精度感。 */
export function compactBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n <= 0) return '0'
  if (n >= 1024 ** 3) {
    const gb = n / 1024 ** 3
    return `${gb >= 10 ? gb.toFixed(1) : gb.toFixed(2).replace(/\.?0+$/, '')}`
  }
  return `${(n / 1024 ** 2).toFixed(0)}`
}

export function byteUnitOf(bytes) {
  return Math.max(0, Number(bytes) || 0) >= 1024 ** 3 ? 'GB' : 'MB'
}

/**
 * 已装版本 / 全部版本的体积构成。
 *
 * `needed` 是「还要再下多少」（共享文件已扣除），和 `readyBytes` 合起来才是完整占地；
 * 两者都按文件名去重，避免共享 VAE / 文本编码器被重复计入。
 */
export function shelfUsageOf(items, localGpu, isDownloaded) {
  const seen = new Map()
  let readyBytes = 0
  for (const item of items) {
    if (!isDownloaded(item)) continue
    readyBytes += Number(item.bytes) || 0
    for (const file of item.files || []) {
      if (file?.file) seen.set(file.file, Number(file.bytes) || 0)
    }
  }
  const installedBytes = [...seen.values()].reduce((sum, n) => sum + n, 0) || readyBytes
  const remainingBytes = items.reduce(
    (sum, item) => (isDownloaded(item) ? sum : sum + localGpuNeededBytesOf(item, localGpu)),
    0,
  )
  return { installedBytes, remainingBytes }
}

/** 一条版本轨：每档给出占位比例、状态与是否正在下载，供横向条带绘制。 */
export function versionRailOf(items, localGpu, isDownloaded, activeKey, setup) {
  const sizes = items.map((item) => Math.max(1, Number(item.bytes) || 0))
  const max = Math.max(...sizes, 1)
  return items.map((item, index) => {
    const downloading = activeKey === item.key && setup?.active === true
    return {
      key: item.key,
      state: isDownloaded(item) ? 'ready' : downloading ? 'downloading' : 'missing',
      weight: sizes[index] / max,
      pct: downloading ? progressPercentOf(setup) : null,
    }
  })
}

function progressPercentOf(setup) {
  const total = Number(setup?.setup?.totalBytes) || 0
  const done = Number(setup?.setup?.downloadedBytes) || 0
  if (!(total > 0)) return null
  return Math.min(99, Math.floor((done / total) * 100))
}

/** 顶部摘要里的三个读数：已装版本数、已占空间、待下体积。 */
export function shelfSummaryOf({ groups, models }) {
  const readyVersions = groups.reduce((sum, group) => sum + group.readyCount, 0)
  const totalVersions = groups.reduce((sum, group) => sum + group.items.length, 0)
  const readyModels = models.filter((item) => item.status === 'ready').length
  return { readyVersions, totalVersions, readyModels, totalModels: models.length }
}

export function shelfSubtitleOf(t, { groups, models, installedBytes, remainingBytes }) {
  const readyVersions = groups.reduce((sum, group) => sum + group.readyCount, 0)
  const inFlight =
    groups.some((group) => group.downloading) ||
    models.some((item) => item.status === 'downloading')
  if (inFlight) return t('settings.localModels.shelf.active')
  if (readyVersions > 0 || models.some((item) => item.status === 'ready')) {
    return formatText(t('settings.localModels.shelf.installedHint'), {
      size: `${compactBytes(installedBytes)} ${byteUnitOf(installedBytes)}`,
    })
  }
  if (remainingBytes > 0) {
    return formatText(t('settings.localModels.shelf.availableHint'), {
      size: `${compactBytes(remainingBytes)} ${byteUnitOf(remainingBytes)}`,
    })
  }
  return t('settings.localModels.shelf.emptyHint')
}

/**
 * 组内的已装版本摘要：同模式只写一次，跨模式用 `/` 分段。
 * 例：`极速 Q4_0 · Q8_0`、`极速 Q4_0 / 质量 Q8_0`。
 */
export function joinVersionLabels(t, items) {
  const modes = []
  for (const item of items) {
    const label = t(
      item.mode === 'quality' ? 'studio.qualityMode.quality' : 'studio.qualityMode.fast',
    )
    let bucket = modes.find((entry) => entry.label === label)
    if (!bucket) {
      bucket = { label, precisions: [] }
      modes.push(bucket)
    }
    if (item.precision) bucket.precisions.push(item.precision)
  }
  return modes
    .map((entry) => [entry.label, entry.precisions.join(' · ')].filter(Boolean).join(' '))
    .join(' / ')
}

/** 组头右侧的短状态：进行中 > 全就绪 > 部分就绪 > 未下载。 */
export function groupStateOf(group, t) {
  if (group.downloading) {
    return {
      tone: 'active',
      text: formatText(t('settings.localModels.shelf.downloadingPct'), {
        pct: group.downloadPct ?? 0,
      }),
    }
  }
  if (group.readyCount > 0 && group.readyCount === group.items.length) {
    return { tone: 'ready', text: t('settings.localModels.shelf.allReady') }
  }
  if (group.readyCount > 0) {
    return { tone: 'partial', text: `${group.readyCount}/${group.items.length}` }
  }
  return { tone: 'idle', text: t('settings.localModels.shelf.notFetched') }
}

/**
 * 版本显示标签：`极速 · Q8_0`；同组里若只有一种模式就不再重复写模式名。
 */
export function versionLabelOf(t, item, modeCount) {
  const precision = item.precision || ''
  if (modeCount <= 1 && precision) return precision
  const mode = t(item.mode === 'quality' ? 'studio.qualityMode.quality' : 'studio.qualityMode.fast')
  return precision ? `${mode} · ${precision}` : mode
}

/** VRAM 建议值：是否超出本机预算。 */
export function vramHintOf(item, hardware) {
  const needMb = Number(item.minVramMb) || 0
  if (!needMb) return { text: '', tight: false }
  const budgetGb = Number(hardware?.evaluation?.profile?.vramGb) || 0
  return {
    needGb: needMb / 1024,
    tight: budgetGb > 0 && budgetGb * 1024 < needMb,
  }
}
