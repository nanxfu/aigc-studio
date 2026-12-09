/**
 * 姿势库客户端缓存与精选轮播排序。
 *
 * `PoseSection` 内联卡片轮播与 `PosePickerModal` 完整姿势库共享同一份按 SFW
 * 划分的内存缓存与在途请求，避免重复拉取并在回显已选姿势时随时找回同组视角。
 */

import { apiUrl, resourceFetch, routePath } from '../../api.js'

const assetUrlCache = new Map()
const assetInflight = new Map()
const MAX_ASSET_CACHE = 240

export function poseAssetUrl(id, kind = 'thumb') {
  return apiUrl(
    `${routePath('posesAsset')}?id=${encodeURIComponent(id)}&kind=${encodeURIComponent(kind)}`,
  )
}

export function getCachedPoseAssetUrl(id, kind = 'thumb') {
  if (!id) return ''
  return assetUrlCache.get(`${id}::${kind}`) || ''
}

export async function loadPoseAssetObjectUrl(id, kind = 'thumb') {
  if (!id) return ''
  const key = `${id}::${kind}`
  const cached = assetUrlCache.get(key)
  if (cached) return cached
  const inflight = assetInflight.get(key)
  if (inflight) return inflight

  const promise = resourceFetch(poseAssetUrl(id, kind))
    .then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const blob = await response.blob()
      const objectUrl = URL.createObjectURL(blob)
      if (assetUrlCache.size >= MAX_ASSET_CACHE) {
        const oldestKey = assetUrlCache.keys().next().value
        if (oldestKey) {
          const oldestUrl = assetUrlCache.get(oldestKey)
          assetUrlCache.delete(oldestKey)
          if (oldestUrl) URL.revokeObjectURL(oldestUrl)
        }
      }
      assetUrlCache.set(key, objectUrl)
      return objectUrl
    })
    .finally(() => {
      assetInflight.delete(key)
    })

  assetInflight.set(key, promise)
  return promise
}

/**
 * 在目录中按分类交错抽样出一组代表性姿势，用于左栏卡片轮播。
 * 若用户当前选中的姿势不在精选集内，会将其置入首位以保持状态连贯。
 */
export function pickFeaturedPoses(groups, { limit = 18, activeGroup = null } = {}) {
  const list = Array.isArray(groups) ? groups : []
  if (list.length === 0) return activeGroup ? [activeGroup] : []

  const buckets = new Map()
  for (const group of list) {
    const cat = group.category || '其他'
    if (!buckets.has(cat)) buckets.set(cat, [])
    buckets.get(cat).push(group)
  }

  const featured = []
  const seen = new Set()
  const queues = [...buckets.values()]
  let round = 0
  while (featured.length < limit) {
    let addedInRound = false
    for (const bucket of queues) {
      if (featured.length >= limit) break
      if (round < bucket.length) {
        const item = bucket[round]
        if (!seen.has(item.key)) {
          seen.add(item.key)
          featured.push(item)
        }
        addedInRound = true
      }
    }
    if (!addedInRound) break
    round += 1
  }

  if (activeGroup && activeGroup.key && !seen.has(activeGroup.key)) {
    return [activeGroup, ...featured.slice(0, Math.max(0, limit - 1))]
  }
  return featured
}
