/**
 * Studio DOM anchors used for coordinate capture and fly-over animations.
 *
 * Components register their live nodes here instead of the composition layer
 * querying the document. The registry is deliberately module scoped: Studio is
 * a single mounted surface at a time, and callback refs clean entries up on
 * unmount so hidden or stale nodes never win.
 */

const nodes = new Map()
const referenceSlots = new Map()
let promptFocusHost = null
let promptFocusRequested = false
let promptFocusTimer = null

/** 挂起的聚焦请求只保留很短时间：舞台切换瞬间编辑器若正好重建，仍能接上，但不会在很久以后抢焦点。 */
const PROMPT_FOCUS_TTL_MS = 1200

function clearPromptFocusRequest() {
  promptFocusRequested = false
  if (promptFocusTimer) clearTimeout(promptFocusTimer)
  promptFocusTimer = null
}

function register(map, key, node) {
  const normalized = typeof key === 'string' ? key.trim() : ''
  if (!normalized) return
  if (node && typeof node.getBoundingClientRect === 'function') map.set(normalized, node)
  else map.delete(normalized)
}

function firstNode(map, keys) {
  for (const key of keys) {
    const node = map.get(key)
    if (node && node.isConnected !== false) return node
  }
  return null
}

function rectOfNode(node) {
  if (!node || typeof node.getBoundingClientRect !== 'function') return null
  const rect = node.getBoundingClientRect()
  if (!rect || rect.width <= 0 || rect.height <= 0) return null
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
}

/** Stable callback ref factory for a named Studio anchor. */
export function studioDomRef(key) {
  return function studioDomRefCallback(node) {
    register(nodes, key, node)
  }
}

/** Current registered node for a named anchor. */
export function getStudioDomNode(...keys) {
  return firstNode(nodes, keys)
}

/** Current bounding rect for the first live registered anchor. */
export function getStudioDomRect(...keys) {
  return rectOfNode(firstNode(nodes, keys))
}

/** Register the visible reference/frame cell for its path. */
export function registerReferenceSlot(path, node) {
  register(referenceSlots, path, node)
}

/** Look up the live reference/frame cell by path. */
export function getReferenceSlot(path) {
  const key = typeof path === 'string' ? path.trim() : ''
  if (!key) return null
  const node = referenceSlots.get(key)
  return node && node.isConnected !== false ? node : null
}

export const stagePrintRef = studioDomRef('stagePrint')
export const generateOriginRef = studioDomRef('generateOrigin')
export const toolSubmitRef = studioDomRef('toolSubmit')
export const chatSendRef = studioDomRef('chatSend')
export const queueTargetRef = studioDomRef('queueTarget')

/**
 * 舞台请求「把焦点交给左侧提示词编辑器」。
 *
 * 焦点归属只由提示词区自己决定：`PromptSection` 的 CodeMirror 实例挂载后调用
 * `claimPromptFocus()` 领取这次请求；如果编辑器还没挂载（例如切面板模式重建中），
 * 请求会一直挂起，直到它出现为止，因此不会落到错误的元素上。
 */
export function requestPromptFocus() {
  if (promptFocusHost && typeof promptFocusHost.focus === 'function') {
    promptFocusHost.focus()
    return
  }
  promptFocusRequested = true
  if (promptFocusTimer) clearTimeout(promptFocusTimer)
  promptFocusTimer = setTimeout(clearPromptFocusRequest, PROMPT_FOCUS_TTL_MS)
}

/** 编辑器注册自己（卸载时传 null），并在挂载时领取一次挂起的聚焦请求。 */
export function registerPromptFocusHost(node) {
  promptFocusHost = node && typeof node.focus === 'function' ? node : null
  if (promptFocusHost && promptFocusRequested) {
    clearPromptFocusRequest()
    promptFocusHost.focus()
  }
}
