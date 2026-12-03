/**
 * 画廊列布局的纯逻辑。
 *
 * CSS 多列（column-count）是列优先填充：最新作品会先填满左列，第一行读起来不是时间顺序。
 * 这里按「行优先」把条目分到固定数量的桶里，每个桶渲染成一列，
 * 第一行从左到右才是最新到更旧；列内部仍按自然高度堆叠，不裁切图片。
 */

/** 列数断点：与 gallery.css 的响应式断点（900 / 1180 / 1400）保持一致。 */
const COLUMN_BREAKPOINTS = [
  [900, 2],
  [1180, 3],
  [1400, 4],
]

/** 视口宽度 → 画廊列数；未知宽度按桌面 5 列。 */
export function galleryColumnCount(width) {
  const value = Number(width)
  if (!Number.isFinite(value) || value <= 0) return 5
  for (const [maxWidth, columns] of COLUMN_BREAKPOINTS) {
    if (value <= maxWidth) return columns
  }
  return 5
}

/**
 * 行优先分桶：条目按「新 → 旧」顺序依次落到 0、1、2… 列，再回到 0 列。
 *
 * @param {Array} items 已按时间倒序排好的条目
 * @param {number} columns 列数
 * @returns {Array<Array>} 每列一组，长度固定等于列数
 */
export function galleryColumns(items, columns) {
  const list = Array.isArray(items) ? items : []
  const count = Math.max(1, Math.floor(Number(columns)) || 1)
  const buckets = Array.from({ length: count }, () => [])
  list.forEach((item, index) => {
    buckets[index % count].push(item)
  })
  return buckets
}

/**
 * 集合导出清单：给下游资产管线一份稳定、可读的 JSON，而不是只复制绝对路径。
 *
 * 只写相对路径与生成参数；不写本机绝对路径、密钥或 dataURL。
 *
 * @param {{collection?: object|null, entries?: Array, exportedAt?: string}} input
 */
export function galleryManifestOf(input = {}) {
  const collection = input.collection && typeof input.collection === 'object'
    ? { id: String(input.collection.id || ''), name: String(input.collection.name || '') }
    : null
  const entries = Array.isArray(input.entries) ? input.entries : []
  return {
    schema: 'aigc-studio.collection.v1',
    collection,
    exportedAt: typeof input.exportedAt === 'string' && input.exportedAt
      ? input.exportedAt
      : new Date().toISOString(),
    count: entries.length,
    items: entries.map((entry) => {
      const image = (entry && entry.image) || {}
      const item = (entry && entry.item) || {}
      const params = (item && item.params) || {}
      const width = Number(image.width ?? params.width)
      const height = Number(image.height ?? params.height)
      const seed = params.seed ?? image.seed
      return {
        path: String(image.path || image.file || ''),
        file: String(image.file || ''),
        mediaType: String(image.mediaType || params.mediaType || 'image'),
        width: Number.isFinite(width) ? width : null,
        height: Number.isFinite(height) ? height : null,
        prompt: String(item.prompt || params.prompt || ''),
        presetId: String(item.presetId || params.presetId || ''),
        seed: Number.isFinite(Number(seed)) ? Number(seed) : null,
        params: params && typeof params === 'object' ? params : null,
      }
    }),
  }
}
