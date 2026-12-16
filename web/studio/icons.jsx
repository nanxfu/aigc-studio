/**
 * 工作台图标：一套 24×24、1.6px 圆角描边的单色线稿。
 */

const SHAPES = {
  more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
  // 胶片与时装：风格预设用
  film: (
    <>
      <rect x="3" y="5.5" width="18" height="13" rx="1.8" />
      <path d="M7.5 5.5v13M16.5 5.5v13" />
      <path d="M3.6 8.6h3.9M3.6 12h3.9M3.6 15.4h3.9M16.5 8.6h3.9M16.5 12h3.9M16.5 15.4h3.9" />
    </>
  ),
  palette: (
    <>
      <path d="M12 3.6a8.4 8.4 0 0 0 0 16.8h1.1a2 2 0 0 0 1.5-3.3 2 2 0 0 1 1.5-3.3h1.5a3.8 3.8 0 0 0 3.8-3.8c0-3.6-4.2-6.4-9.4-6.4z" />
      <circle cx="8.4" cy="9.2" r="1.05" />
      <circle cx="12" cy="7.4" r="1.05" />
      <circle cx="15.6" cy="9.2" r="1.05" />
    </>
  ),
  skyline: (
    <>
      <path d="M3.5 20.2V11.4l3.8-1.9v10.7" />
      <path d="M7.3 20.2V6.6l4.6-1.9v15.5" />
      <path d="M11.9 20.2V13l3.8-1.9v9.1" />
      <path d="M15.7 20.2V9.6l4.8 2.2v8.4" />
      <path d="M2.6 20.2h18.8" />
    </>
  ),
  mountains: (
    <>
      <path d="M3.2 17.6 8.6 9.8l3.1 4.1 2.2-2.8 5.9 6.5z" />
      <path d="M3.2 20.2h17.6" />
      <path d="M6.4 12.9l1.7 1.1 1.3-1.6" />
    </>
  ),
  cube: (
    <>
      <path d="M12 3.4 19.6 7.6v8.8L12 20.6 4.4 16.4V7.6z" />
      <path d="M4.4 7.6 12 11.8l7.6-4.2M12 11.8v8.8" />
    </>
  ),

  // 提示词动作
  expandText: (
    <>
      <path d="M4 6.6h9.4M4 11h6.2M4 15.4h9.4" />
      <path d="M17.8 17.4V8.2" />
      <path d="M15.1 10.8l2.7-2.7 2.7 2.7" />
    </>
  ),
  focus: (
    <>
      <path d="M4 8.6V6.2a2.2 2.2 0 0 1 2.2-2.2h2.4M15.4 4h2.4A2.2 2.2 0 0 1 20 6.2v2.4M20 15.4v2.4a2.2 2.2 0 0 1-2.2 2.2h-2.4M8.6 20H6.2A2.2 2.2 0 0 1 4 17.8v-2.4" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="3.5" />
      <path d="M12 3.2v2.1M12 18.7v2.1M3.2 12h2.1M18.7 12h2.1M5.7 5.7l1.5 1.5M16.8 16.8l1.5 1.5M18.3 5.7l-1.5 1.5M7.2 16.8l-1.5 1.5" />
    </>
  ),

  // 通用
  dice: (
    <>
      <rect x="4" y="4" width="16" height="16" rx="3" />
      <circle cx="8" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="16" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="8" cy="16" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="16" cy="16" r="0.9" fill="currentColor" stroke="none" />
    </>
  ),
  star: (
    <path d="M12 4.4l2.35 4.76 5.25.77-3.8 3.7.9 5.24L12 16.39l-4.7 2.48.9-5.24-3.8-3.7 5.25-.77z" />
  ),
  starFilled: (
    <path
      d="M12 4.4l2.35 4.76 5.25.77-3.8 3.7.9 5.24L12 16.39l-4.7 2.48.9-5.24-3.8-3.7 5.25-.77z"
      fill="currentColor"
      stroke="none"
    />
  ),
  bookmark: (
    <path d="M6.4 4.8a1.4 1.4 0 0 1 1.4-1.4h8.4a1.4 1.4 0 0 1 1.4 1.4v15.4l-5.6-3.7-5.6 3.7z" />
  ),
  bookmarkFilled: (
    <path
      d="M6.4 4.8a1.4 1.4 0 0 1 1.4-1.4h8.4a1.4 1.4 0 0 1 1.4 1.4v15.4l-5.6-3.7-5.6 3.7z"
      fill="currentColor"
      stroke="none"
    />
  ),
  alert: (
    <>
      <path d="M12 4.6 20.2 19H3.8z" />
      <path d="M12 9.8v4.1M12 16.7v.1" />
    </>
  ),
  chevronDown: <path d="M6.4 9.6 12 15.2l5.6-5.6" />,
  arrowUp: (
    <>
      <path d="M12 19.4V4.9" />
      <path d="M5.9 11 12 4.9 18.1 11" />
    </>
  ),
  copy: (
    <>
      <rect x="8.4" y="8.4" width="11.2" height="11.2" rx="2" />
      <path d="M15.6 5.2H6.6a1.4 1.4 0 0 0-1.4 1.4v9" />
    </>
  ),
  reroll: (
    <>
      <path d="M19.4 12a7.4 7.4 0 1 1-2.2-5.2" />
      <path d="M19.8 4.6v4.8h-4.8" />
    </>
  ),
  undo: (
    <>
      <path d="M4.6 12a7.4 7.4 0 1 0 2.2-5.2" />
      <path d="M4.2 4.6v4.8h4.8" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 8.4h8.4M17.2 8.4h2.8M4 15.6h2.8M11.6 15.6h8.4" />
      <circle cx="14.8" cy="8.4" r="1.9" />
      <circle cx="9.2" cy="15.6" r="1.9" />
    </>
  ),
  image: (
    <>
      <rect x="3.4" y="5" width="17.2" height="14" rx="2" />
      <path d="M3.4 15.3 8 11l3.4 2.9 3-2.4 5.2 4.6" />
      <circle cx="8.6" cy="9.4" r="1.25" />
    </>
  ),
  folder: (
    <path d="M3.4 7.4a2 2 0 0 1 2-2h3.5l1.8 2.2h7.9a2 2 0 0 1 2 2v7.9a2 2 0 0 1-2 2H5.4a2 2 0 0 1-2-2z" />
  ),
  // 外部目录打开：与工作区切换的纯文件夹区分，右上角带外跳箭头。
  folderOpen: (
    <>
      <path d="M12.6 7.6H5.4a2 2 0 0 0-2 2v7.9a2 2 0 0 0 2 2h13.2a2 2 0 0 0 2-2v-4.3" />
      <path d="M3.4 9.6V7.4a2 2 0 0 1 2-2h3.5l1.8 2.2h2" />
      <path d="M15.2 4.6h4.4V9M19.6 4.6l-6.2 6.2" />
    </>
  ),
  close: <path d="M6.2 6.2 17.8 17.8M17.8 6.2 6.2 17.8" />,

  // 窗口按钮：与系统原生按钮同语义，但线条更细，跟这套线稿一致。
  minimize: <path d="M5 12h14" />,
  maximize: <rect x="5.4" y="5.4" width="13.2" height="13.2" rx="1.5" />,
  restore: (
    <>
      <rect x="8.4" y="4.6" width="11" height="11" rx="1.4" />
      <path d="M16.2 16.2v2.3a1.5 1.5 0 0 1-1.5 1.5H5.7a1.5 1.5 0 0 1-1.5-1.5v-9a1.5 1.5 0 0 1 1.5-1.5h2.7" />
    </>
  ),
  trash: (
    <>
      <path d="M4.6 7.2h14.8" />
      <path d="M9.4 7.2V5.4a1.2 1.2 0 0 1 1.2-1.2h2.8a1.2 1.2 0 0 1 1.2 1.2v1.8" />
      <path d="M6.6 7.2l.8 11.1a1.8 1.8 0 0 0 1.8 1.7h5.6a1.8 1.8 0 0 0 1.8-1.7l.8-11.1" />
      <path d="M10.2 11.2v5.2M13.8 11.2v5.2" />
    </>
  ),
  dot: <circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none" />,

  // 导航与面板
  sparkles: (
    <>
      <path d="M11.4 4.2 12.9 8l3.8 1.5-3.8 1.5-1.5 3.8-1.5-3.8L6.1 9.5 9.9 8z" />
      <path d="M17.6 14.4l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />
      <path d="M5.4 15.6l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z" />
    </>
  ),
  flask: (
    <>
      <path d="M9.4 3.8h5.2" />
      <path d="M10.4 3.8v5.1l-5 8.5a2 2 0 0 0 1.7 3h9.8a2 2 0 0 0 1.7-3l-5-8.5V3.8" />
      <path d="M7.6 14.4h8.8" />
    </>
  ),
  message: (
    <>
      <path d="M4.4 7.2a2.8 2.8 0 0 1 2.8-2.8h9.6a2.8 2.8 0 0 1 2.8 2.8v6.2a2.8 2.8 0 0 1-2.8 2.8H9.6l-3.7 3v-3h-.7a.8.8 0 0 1-.8-.8z" />
      <path d="M8.4 9.6h7.2M8.4 12.8h4.4" />
    </>
  ),
  images: (
    <>
      <rect x="6.4" y="5.2" width="13.4" height="11.4" rx="2.2" />
      <path d="M3.6 8.6v8.6a2.2 2.2 0 0 0 2.2 2.2h9" />
      <path d="M6.4 13.4 9.8 10l2.6 2.4 2.1-1.7 3.7 3.3" />
      <circle cx="15.2" cy="8.6" r="1.1" />
    </>
  ),
  expand: (
    <>
      <path d="M4.4 9V5.6a1.2 1.2 0 0 1 1.2-1.2H9M15 4.4h3.4a1.2 1.2 0 0 1 1.2 1.2V9M19.6 15v3.4a1.2 1.2 0 0 1-1.2 1.2H15M9 19.6H5.6a1.2 1.2 0 0 1-1.2-1.2V15" />
    </>
  ),
  // 扩图画框：外层取景角 + 内层内容框，表达「原图放进更大的画布」。
  frame: (
    <>
      <path d="M4 9V5.8a1.8 1.8 0 0 1 1.8-1.8H9M15 4h3.2A1.8 1.8 0 0 1 20 5.8V9M20 15v3.2a1.8 1.8 0 0 1-1.8 1.8H15M9 20H5.8A1.8 1.8 0 0 1 4 18.2V15" />
      <rect x="9.2" y="9.2" width="5.6" height="5.6" rx="0.8" />
    </>
  ),
  // 归因检视：取景角内一个准星，表达「在画面上定位是哪个词画的」。
  scan: (
    <>
      <path d="M4.2 9.2V6a1.8 1.8 0 0 1 1.8-1.8h3.2M14.8 4.2H18A1.8 1.8 0 0 1 19.8 6v3.2M19.8 14.8V18a1.8 1.8 0 0 1-1.8 1.8h-3.2M9.2 19.8H6A1.8 1.8 0 0 1 4.2 18v-3.2" />
      <circle cx="12" cy="12" r="2.4" />
      <path d="M12 7.6v2M12 14.4v2M7.6 12h2M14.4 12h2" />
    </>
  ),
  // 矢量化：一条曲线带锚点手柄，区别于通用的星芒。
  vector: (
    <>
      <path d="M5.6 17.4c2.6-6.2 8-9.2 12.8-9.2" />
      <rect x="3.6" y="15.4" width="4" height="4" rx="1" />
      <rect x="16.4" y="6.2" width="4" height="4" rx="1" />
      <path d="M9.8 14.2h4.4" />
    </>
  ),
  dots: (
    <>
      <circle cx="6.2" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="17.8" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </>
  ),
  plus: <path d="M12 5.4v13.2M5.4 12h13.2" />,
  minus: <path d="M5.4 12h13.2" />,
  help: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M9.6 9a2.4 2.4 0 0 1 4.8 0c0 1.8-2.4 2-2.4 3.8" />
      <circle cx="12" cy="16.2" r="0.8" fill="currentColor" stroke="none" />
    </>
  ),
  search: (
    <>
      <circle cx="10.9" cy="10.9" r="6.1" />
      <path d="M15.4 15.4 20 20" />
    </>
  ),
  refresh: (
    <>
      <path d="M19.4 12a7.4 7.4 0 1 1-2.2-5.2" />
      <path d="M19.8 4.6v4.8h-4.8" />
    </>
  ),
  check: <path d="M5.4 12.6 9.6 16.8 18.6 7.8" />,
  chevronRight: <path d="M9.6 6.4 15.2 12l-5.6 5.6" />,
  chevronLeft: <path d="m14.4 6.4-5.6 5.6 5.6 5.6" />,
  play: <path d="m8 5 11 7-11 7z" />,
  pause: <path d="M8 5v14M16 5v14" />,
  globe: (
    <><circle cx="12" cy="12" r="8.2" /><path d="M3.8 12h16.4M12 3.8c-4.6 4.4-4.6 12 0 16.4M12 3.8c4.6 4.4 4.6 12 0 16.4" /></>
  ),
  monitor: (
    <><rect x="3.5" y="4.5" width="17" height="12" rx="1.8" /><path d="M12 16.5v4M8 20.5h8" /></>
  ),
  chat: (
    <path d="M5.5 4.5h13a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H10l-5.5 3v-3h-1v-11a2 2 0 0 1 2-2zM7.5 9h9M7.5 13h6" />
  ),
  pointer: <path d="m5 3 14 10-6.5 1-3 6z" />,
  cloud: (
    <path d="M7.4 18.2a3.8 3.8 0 0 1-.5-7.6 5.2 5.2 0 0 1 10-1.2 4.3 4.3 0 0 1 .9 8.4" />
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="7.8" />
      <path d="M12 7.6V12l3 1.8" />
    </>
  ),
  download: (
    <>
      <path d="M12 4.6v10.2" />
      <path d="M8 11 12 15l4-4" />
      <path d="M5.4 18.4h13.2" />
    </>
  ),
  // 本机模型库：分层货架（已装 / 待装两层）。
  archive: (
    <>
      <rect x="3.6" y="5.2" width="16.8" height="4.4" rx="1.3" />
      <rect x="3.6" y="11.4" width="16.8" height="4.4" rx="1.3" />
      <path d="M6.3 18.7h11.4" />
    </>
  ),
  // 创作助手交互图标：与整站 1.6px 线稿同源。
  stop: <rect x="6.5" y="6.5" width="11" height="11" rx="2.2" fill="currentColor" stroke="none" />,
  arrowDown: (
    <>
      <path d="M12 4.9v14.5" />
      <path d="M5.9 13 12 19.1 18.1 13" />
    </>
  ),
  edit: (
    <>
      <path d="M15.8 5.2a2.1 2.1 0 0 1 3 3L9.4 17.6 5.2 18.8l1.2-4.2z" />
      <path d="M13.6 7.4l3 3" />
    </>
  ),
  brush: (
    <>
      <path d="M18.4 4.6a2.1 2.1 0 0 1 1 3.1l-6.8 7.6a3 3 0 0 1-2.1 1l-.9.1a2.4 2.4 0 0 0-2.1 2.2c0 .6-.4 1-.9 1-1.5 0-2.4-.9-2.4-2.2 0-1.9 1.3-3.2 3.2-3.4l.9-.1a1.2 1.2 0 0 0 .8-.4l6.4-7.9a2.1 2.1 0 0 1 2.9-1z" />
    </>
  ),
  eraser: (
    <>
      <path d="m4.4 13.2 8.8-8.8a1.8 1.8 0 0 1 2.6 0l3.8 3.8a1.8 1.8 0 0 1 0 2.6L11 19.4H8.2l-3.8-3.6a1.8 1.8 0 0 1 0-2.6Z" />
      <path d="m9 8.6 6.4 6.4M11 19.4h9" />
    </>
  ),
  // 去背动作：与整站 1.6px 线稿同源的一对刀片 + 支点。
  scissors: (
    <>
      <circle cx="6.6" cy="17.4" r="2.4" />
      <circle cx="17.4" cy="17.4" r="2.4" />
      <path d="M8.4 15.6 18.6 4.6" />
      <path d="M15.6 15.6 5.4 4.6" />
    </>
  ),
  compare: (
    <>
      <rect x="4" y="5.2" width="16" height="13.6" rx="2" />
      <path d="M12 3.8v16.4" />
    </>
  ),
  lock: (
    <>
      <rect x="5.4" y="10.6" width="13.2" height="9" rx="2" />
      <path d="M8.4 10.6V8a3.6 3.6 0 0 1 7.2 0v2.6" />
    </>
  ),
  newChat: (
    <>
      <path d="M12 4.6H7.2a2.8 2.8 0 0 0-2.8 2.8v6.2a2.8 2.8 0 0 0 2.8 2.8h.7v3l3.7-3h5.2a2.8 2.8 0 0 0 2.8-2.8V12" />
      <path d="M17.6 4.4v5.2M15 7h5.2" />
    </>
  ),
  paperclip: (
    <path d="M18.6 10.8l-7.2 7.2a4.2 4.2 0 0 1-6-6l7.8-7.8a2.8 2.8 0 0 1 4 4l-7.6 7.6a1.4 1.4 0 0 1-2-2l6.8-6.8" />
  ),
  grid: (
    <>
      <rect x="4.4" y="4.4" width="6.2" height="6.2" rx="1.4" />
      <rect x="13.4" y="4.4" width="6.2" height="6.2" rx="1.4" />
      <rect x="4.4" y="13.4" width="6.2" height="6.2" rx="1.4" />
      <rect x="13.4" y="13.4" width="6.2" height="6.2" rx="1.4" />
    </>
  ),
  feedback: (
    <>
      <path d="M4.6 6.8A2.4 2.4 0 0 1 7 4.4h10a2.4 2.4 0 0 1 2.4 2.4v7.6A2.4 2.4 0 0 1 17 16.8h-5.8L7.2 20v-3.2H7a2.4 2.4 0 0 1-2.4-2.4z" />
      <path d="M12 8.2v3.4" />
      <circle cx="12" cy="14" r="0.8" fill="currentColor" stroke="none" />
    </>
  ),
  plug: (
    <>
      <path d="M9.5 4.2v3.6M14.5 4.2v3.6" />
      <path d="M7.2 7.8h9.6v3.4a4.8 4.8 0 0 1-9.6 0z" />
      <path d="M12 16v3.8" />
    </>
  ),
}

export function Icon(props) {
  const name = props.name
  const size = props.size || 16
  const shape = SHAPES[name] || null
  if (!shape) return null
  return (
    <svg
      className={props.className ? `ofs-icon ${props.className}` : 'ofs-icon'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {shape}
    </svg>
  )
}
