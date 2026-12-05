/**
 * 品牌图标：与 build/icon.png（Windows/macOS 安装包、窗口图标、系统托盘）同一份「暗房 A」母版。
 *
 * 几何与配色与 tools/build-icons.py、web/public/favicon.svg 同源：
 * 墨黑渐变圆角磁贴 + 10% 白色倒角框 + 两页斜切相纸构成的「A」+ #E6613E 安全灯点。
 * 图标自带磁贴底色，挂载容器不要再叠一层背景（见 styles/shell.css 的 .ofs-brand-mark）。
 */

import React from 'react'

export function StudioIcon(props) {
  const size = (props && props.size) || 20
  // useId 产出形如 `:r0:`，冒号在 url(#…) 里不可靠，先净化成安全标识。
  const uid = React.useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const tileId = `ofs-brand-tile-${uid}`
  const paperId = `ofs-brand-paper-${uid}`
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1024 1024"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={tileId} x1="32" y1="32" x2="992" y2="992" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#19191D" />
          <stop offset="100%" stopColor="#101013" />
        </linearGradient>
        <linearGradient id={paperId} x1="260" y1="220" x2="760" y2="780" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#DFDFDA" />
        </linearGradient>
      </defs>
      <rect x="32" y="32" width="960" height="960" rx="204" fill={`url(#${tileId})`} />
      <rect
        x="35"
        y="35"
        width="954"
        height="954"
        rx="201"
        stroke="rgba(255,255,255,0.1)"
        strokeWidth="6"
      />
      <path
        d="M236 772 L462 232 L572 232 L434 562 L584 562 L542 662 L392 662 L346 772 Z"
        fill={`url(#${paperId})`}
      />
      <path d="M582 326 L776 772 L662 772 L528 456 Z" fill={`url(#${paperId})`} />
      <circle cx="728" cy="296" r="54" fill="#E6613E" />
    </svg>
  )
}
