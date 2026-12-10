/** 下载读数统一口径：未知总量保持未知，完成前不把四舍五入的读数显示成 100%。 */
export function downloadProgressOf(setup = {}) {
  const total = Math.max(0, Number(setup.totalBytes) || 0)
  const bytes = Math.max(0, Number(setup.downloadedBytes) || 0)
  const percent = total > 0 ? Math.min(setup.phase === 'ready' ? 100 : 99, Math.floor(bytes / total * 100)) : null
  return { total, bytes, percent }
}

export function formatTransferBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0)
  if (value < 1024) return `${Math.round(value)} B`
  // 单位按「四舍五入后不进位到 1024」选择：1048575 B 不能显示成 1024.0 KB。
  const units = [
    { div: 1024 ** 4, digits: 2, label: 'TB' },
    { div: 1024 ** 3, digits: 2, label: 'GB' },
    { div: 1024 ** 2, digits: 1, label: 'MB' },
    { div: 1024, digits: 1, label: 'KB' },
  ]
  let index = units.findIndex((unit) => value >= unit.div)
  let scaled = Number((value / units[index].div).toFixed(units[index].digits))
  while (scaled >= 1024 && index > 0) {
    index -= 1
    scaled = Number((value / units[index].div).toFixed(units[index].digits))
  }
  return `${scaled.toFixed(units[index].digits)} ${units[index].label}`
}
