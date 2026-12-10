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
 * 接力条所处阶段，决定界面给哪一种自解释：
 *  - `empty`：还没有分镜，提示这条带子能做什么；
 *  - `single`：只有 1 段，显示「+ 第 2 段」虚线槽位并提示满 2 段解锁连播 / 拼接；
 *  - `multi`：≥2 段，连播与拼接可用。
 */
export function shotStripPhaseOf(list) {
  const count = Array.isArray(list) ? list.length : 0
  if (count === 0) return 'empty'
  return count >= 2 ? 'multi' : 'single'
}

/** 下一段的段号：已排 n 段时下一段是 n+1。 */
export function nextShotNumber(list) {
  return (Array.isArray(list) ? list.length : 0) + 1
}

/**
 * 接力条末尾的「草稿中」虚拟卡片：用锁定的尾帧做缩略图。
 * 段号非法或缺缩略图时返回 null，界面按「没有草稿」处理。
 */
export function draftShotOf({ index, url = '', status = 'draft' } = {}) {
  const number = Math.round(Number(index))
  if (!Number.isFinite(number) || number < 1 || typeof url !== 'string' || !url) return null
  return { index: number, url, status: status === 'generating' ? 'generating' : 'draft' }
}

/**
 * 续写上下文：只有「接力条已有一段以上、且当前首帧正是草稿卡锁定的那张尾帧」时才成立。
 *
 * 用草稿卡（只在抽尾帧续写时写入）而不是「首帧槽非空」判断，避免把普通「转视频」
 * 误标成「续写第 N 段」；切回原视频预览后草稿卡仍保留，续写上下文也就不会断片。
 * 返回 null 即无续写上下文，按「图生视频草稿」处理。
 */
export function continuationOf({ references, draft } = {}) {
  const first = Array.isArray(references) ? references[0] : null
  if (!first || !first.path) return null
  if (!draft || !draft.framePath) return null
  const number = Math.round(Number(draft.number))
  if (!Number.isFinite(number) || number < 2) return null
  if (first.path !== draft.framePath) return null
  return { number, fromShot: number - 1 }
}

/**
 * 任务结束时解挂接力条草稿卡：只有 `jobId` 严格匹配才改它。
 *
 * 完成 / 失败 / 取消都退回 `draft` 态并保留首帧缩略图，交给舞台决定是收编成正式分镜
 * （完成且产物派生自该尾帧）还是继续可编辑（失败 / 取消）。不匹配时返回原对象引用。
 */
export function releaseStripDraftOf(draft, jobId, { pin = false } = {}) {
  const id = typeof jobId === 'string' ? jobId.trim() : ''
  if (!draft || !id || draft.jobId !== id) return draft
  return { ...draft, status: 'draft', jobId: undefined, ...(pin ? { pinned: true } : {}) }
}

/**
 * 判断视频条目是否由指定参考帧（如续写草稿锁定的尾帧）派生。
 * 避免编辑续写草稿期间点看作品栏里其他无关旧视频时，把旧视频误收进接力条并清掉草稿。
 */
export function isDerivedFromFrame(entry, framePath) {
  const target = typeof framePath === 'string' ? framePath.trim() : ''
  if (!target || !entry || typeof entry !== 'object') return false
  const item = entry.item && typeof entry.item === 'object' ? entry.item : null
  if (!item) return false
  if (typeof item.sourceImage === 'string' && item.sourceImage.trim() === target) return true
  const params = item.params && typeof item.params === 'object' ? item.params : null
  const refs = Array.isArray(params?.references) ? params.references : []
  for (const ref of refs) {
    const refPath = typeof ref === 'string' ? ref.trim() : (typeof ref?.path === 'string' ? ref.path.trim() : '')
    if (refPath === target) return true
  }
  return false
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
