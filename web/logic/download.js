/** 下载读数统一口径：未知总量保持未知，完成前不把四舍五入的读数显示成 100%。 */
export function downloadProgressOf(setup = {}) {
  const total = Math.max(0, Number(setup.totalBytes) || 0)
  const bytes = Math.max(0, Number(setup.downloadedBytes) || 0)
  const percent = total > 0 ? Math.min(setup.phase === 'ready' ? 100 : 99, Math.floor(bytes / total * 100)) : null
  return { total, bytes, percent }
}

export function formatTransferBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0)
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${Math.round(value)} B`
}
