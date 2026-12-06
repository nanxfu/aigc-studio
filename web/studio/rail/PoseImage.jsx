/**
 * 带鉴权与内存缓存的姿势素体图片组件。
 *
 * 通过 `resourceFetch` 读取本地代理的姿势缩略图/高清图（自动携带 Bearer Token），
 * 避免浏览器直连态下 `<img>` 裸请求触发 401 裂图，并在加载完成后平滑淡入。
 */

import React from 'react'

import { getCachedPoseAssetUrl, loadPoseAssetObjectUrl } from './poseCatalog.js'

export function PoseImage({ id, kind = 'thumb', fallbackKind = '', alt = '', className = '' }) {
  const [src, setSrc] = React.useState(
    () =>
      getCachedPoseAssetUrl(id, kind) ||
      (fallbackKind ? getCachedPoseAssetUrl(id, fallbackKind) : ''),
  )
  const [loaded, setLoaded] = React.useState(() =>
    Boolean(
      getCachedPoseAssetUrl(id, kind) ||
        (fallbackKind ? getCachedPoseAssetUrl(id, fallbackKind) : ''),
    ),
  )

  React.useEffect(() => {
    if (!id) {
      setSrc('')
      setLoaded(false)
      return undefined
    }
    const cached = getCachedPoseAssetUrl(id, kind)
    if (cached) {
      setSrc(cached)
      setLoaded(true)
      return undefined
    }
    const cachedFallback = fallbackKind ? getCachedPoseAssetUrl(id, fallbackKind) : ''
    let alive = true
    if (cachedFallback) {
      setSrc(cachedFallback)
      setLoaded(true)
    } else {
      setSrc('')
      setLoaded(false)
    }
    loadPoseAssetObjectUrl(id, kind)
      .then((url) => {
        if (alive) {
          setSrc(url)
          setLoaded(true)
        }
      })
      .catch(async () => {
        if (!alive || !fallbackKind || fallbackKind === kind || cachedFallback) return
        try {
          const fallbackUrl = await loadPoseAssetObjectUrl(id, fallbackKind)
          if (alive) setSrc(fallbackUrl)
        } catch {
          // 保持静音占位，不展示浏览器原生裂图图标
        }
      })
    return () => {
      alive = false
    }
  }, [id, kind, fallbackKind])

  if (!src) return null

  return (
    <img
      className={`${className ? `${className} ` : ''}ofs-pose-img${loaded ? ' is-loaded' : ''}`}
      src={src}
      alt={alt}
      draggable={false}
      onLoad={() => setLoaded(true)}
    />
  )
}
