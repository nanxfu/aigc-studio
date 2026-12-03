/** 原生桥路径校验：只接受本机绝对路径，明确拒绝 UNC / 设备命名空间与相对路径。 */
export function isSafeLocalAbsolutePath(value, platform = process.platform) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (!text || text.length > 4096) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) return false
  // `\\server\share`、`//server/share`、`\\?\UNC\...` 都会进入远程/设备解析。
  if (/^(?:\\\\|\/\/)/.test(text)) return false
  if (platform === 'win32') return /^[A-Za-z]:(?:\\|\/)/.test(text)
  return text.startsWith('/')
}
