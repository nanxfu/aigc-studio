/**
 * 浏览器侧的文件读取与 WebP 归一转码辅助。
 *
 * `FileReader` 只在事件回调（拖放 / 选择文件 / 粘贴）里用到，单独成模块便于
 * `ImageDropzone`（舞台导入）、参考图槽（左栏 / 助手输入坞）与工坊上传共用；
 * 测试里通过替换 `globalThis.FileReader` / `globalThis.Image` 驱动。
 *
 * WebP 在浏览器侧无损转为 PNG（超体积时降级为高质量 JPEG）：本机 GPU（sd.cpp / stb_image）
 * 与部分云端/旧版远端 Worker 不原生解码 WebP，在入口处统一转码可确保全链路零暗坑。
 */

const WEBP_DATA_URL_RE = /^data:image\/webp;base64,/i

/** 估算 base64 dataURL 解码后的字节数；非合法 dataURL 返回 0。 */
export function dataUrlBytesOf(dataUrl) {
  if (typeof dataUrl !== 'string') return 0
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return 0
  const payload = dataUrl.slice(comma + 1).replace(/\s+/g, '')
  if (!payload) return 0
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding)
}

/**
 * File → dataURL。
 *
 * @param {object} file 浏览器 File 对象
 * @returns {Promise<string>} 读取失败时 reject（调用方按导入失败提示）
 */
export function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    if (typeof FileReader !== 'function') {
      reject(new Error('FileReader unavailable'))
      return
    }
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(reader.error || new Error('read failed'))
    reader.readAsDataURL(file)
  })
}

/**
 * 把 WebP dataURL 转码为 PNG（若超出 `maxBytes` 则降级为 JPEG 0.92）。
 *
 * 非 WebP 原样返回（保留 PNG tEXt 生成元数据与 JPEG 原始字节）；
 * 无 DOM / Canvas 的纯 Node 测试环境原样返回，避免影响离线单测。
 *
 * @param {string} dataUrl 已归一的 dataURL
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<string>}
 */
export function transcodeWebpDataUrl(dataUrl, options = {}) {
  if (typeof dataUrl !== 'string' || !WEBP_DATA_URL_RE.test(dataUrl)) {
    return Promise.resolve(dataUrl)
  }
  const hasDom = typeof Image === 'function'
    && typeof document === 'object'
    && document !== null
    && typeof document.createElement === 'function'
  if (!hasDom) return Promise.resolve(dataUrl)

  const maxBytes = Number(options && options.maxBytes) || 0
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      try {
        const width = Number(img.naturalWidth || img.width) || 0
        const height = Number(img.naturalHeight || img.height) || 0
        if (!(width > 0 && height > 0)) {
          reject(new Error('invalid webp dimensions'))
          return
        }
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
        if (!ctx) {
          reject(new Error('canvas 2d context unavailable'))
          return
        }
        ctx.drawImage(img, 0, 0)
        const pngUrl = canvas.toDataURL('image/png')
        if (maxBytes > 0 && dataUrlBytesOf(pngUrl) > maxBytes) {
          const jpegUrl = canvas.toDataURL('image/jpeg', 0.92)
          if (typeof jpegUrl === 'string' && jpegUrl.startsWith('data:image/jpeg;base64,')
            && dataUrlBytesOf(jpegUrl) < dataUrlBytesOf(pngUrl)) {
            resolve(jpegUrl)
            return
          }
        }
        resolve(pngUrl)
      } catch (error) {
        reject(error)
      }
    }
    img.onerror = () => reject(new Error('webp decode failed'))
    img.src = dataUrl
  })
}
