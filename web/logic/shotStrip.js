/**
 * Shot Studio 底部镜头接力条（Shot Strip）纯逻辑（Phase 2）。
 *
 * 职责：
 *  - 从作品条目提取视频分镜元数据；
 *  - 维护有序分镜列表（追加去重、移除、调序、总时长计算）；
 *  - 基于作品库的 `sourceImage` 关联，自动发现与当前视频处于同一接力链上的视频片段。
 */

/** 判断作品条目是否为有效视频。 */
export function isVideoEntry(entry) {
  return Boolean(entry && entry.image && entry.image.mediaType === 'video' && entry.image.path && entry.image.url)
}

/** 提取分镜条所需的轻量结构。 */
export function shotOfEntry(entry) {
  if (!isVideoEntry(entry)) return null
  const image = entry.image
  const item = entry.item && typeof entry.item === 'object' ? entry.item : null
  const duration = Number(image.duration ?? item?.params?.duration ?? 0)
  return {
    path: String(image.path),
    url: String(image.url),
    width: Number(image.width) || 0,
    height: Number(image.height) || 0,
    duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 10) / 10 : null,
    prompt: String(image.prompt || item?.prompt || item?.params?.prompt || '').trim(),
    sourceImage: typeof item?.sourceImage === 'string' ? item.sourceImage : '',
    createdAt: typeof item?.createdAt === 'string' ? item.createdAt : '',
    entry,
  }
}

/** 追加分镜到接力条（按 path 去重，返回新数组）。 */
export function addShotToStrip(list, entry) {
  const shot = entry && entry.path && entry.url ? entry : shotOfEntry(entry)
  if (!shot) return Array.isArray(list) ? list : []
  const current = Array.isArray(list) ? list : []
  if (current.some((item) => item.path === shot.path)) return current
  return [...current, shot]
}

/** 移除指定路径的分镜。 */
export function removeShotFromStrip(list, path) {
  const current = Array.isArray(list) ? list : []
  return current.filter((item) => item && item.path !== path)
}

/** 不可变调序：把 `fromIndex` 移动到 `toIndex`。 */
export function reorderShots(list, fromIndex, toIndex) {
  const current = Array.isArray(list) ? [...list] : []
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= current.length ||
    toIndex >= current.length ||
    fromIndex === toIndex
  ) {
    return current
  }
  const [moved] = current.splice(fromIndex, 1)
  current.splice(toIndex, 0, moved)
  return current
}

/** 计算分镜条总时长（秒，无时长数据时返回 null）。 */
export function totalShotDuration(list) {
  const current = Array.isArray(list) ? list : []
  let sum = 0
  let known = 0
  for (const item of current) {
    const d = Number(item?.duration)
    if (Number.isFinite(d) && d > 0) {
      sum += d
      known += 1
    }
  }
  return known > 0 ? Math.round(sum * 10) / 10 : null
}

/**
 * 从作品库中收集同一版本的视频分镜建议（按创建时间升序），
 * 排除已拼接导出的 `concat` 汇总产物，只收集单段镜头。
 */
export function collectRecentVideoShots(gallery, limit = 8) {
  const list = Array.isArray(gallery) ? gallery : []
  const videos = []
  for (const entry of list) {
    if (!isVideoEntry(entry)) continue
    if (entry.item?.tool === 'concat') continue
    const shot = shotOfEntry(entry)
    if (shot) videos.push(shot)
    if (videos.length >= limit) break
  }
  return videos.reverse()
}
