/**
 * 传输速率估算器：3.5 秒滑动窗口 + 轻度 EMA。
 *
 * 下载器（尤其是 `parallelFetch` 的并发分片）上报的是累计字节数，分片重试或
 * 切换镜像时会出现短暂的平台期。这里以单调时钟为轴，用窗口内的字节增量除以
 * 「窗口起点到现在」的时间得到原始速率，再用 EMA 压掉单次突发的尖峰：
 *
 *  - 窗口内没有新字节时，分母随时间增长，读数自然衰减到 0；
 *  - 启动后不足 `minSpanMs` 时返回 `null`，调用方显示「测速中」而不是假峰值；
 *  - `reset()` 在切换模型 / 取消 / 出错 / 完成时清空全部历史。
 *
 * 6 路并发分片每秒会回调上百次 `record()`。采样按 `coalesceMs` 分桶：桶内只更新
 * 累计字节，**桶起始时间保持不变**，到达下一个桶才 push 新样本；EMA 只在 `read()`
 * 且跨过 `coalesceMs` 时推进，避免高频写入把平滑退化成无平滑。
 */

const DEFAULT_WINDOW_MS = 3500
const DEFAULT_MIN_SPAN_MS = 500
const DEFAULT_EMA_ALPHA = 0.35
const DEFAULT_COALESCE_MS = 100

export function createTransferRateMeter({
  windowMs = DEFAULT_WINDOW_MS,
  minSpanMs = DEFAULT_MIN_SPAN_MS,
  emaAlpha = DEFAULT_EMA_ALPHA,
  coalesceMs = DEFAULT_COALESCE_MS,
  now = () => performance.now(),
} = {}) {
  const window = Math.max(1000, Number(windowMs) || DEFAULT_WINDOW_MS)
  const minSpan = Math.max(100, Number(minSpanMs) || DEFAULT_MIN_SPAN_MS)
  const alpha = Math.min(1, Math.max(0.05, Number(emaAlpha) || DEFAULT_EMA_ALPHA))
  const coalesce = Math.max(0, Number(coalesceMs) || DEFAULT_COALESCE_MS)
  let samples = []
  let originAt = null
  let smoothed = null
  let lastReadAt = null

  function reset() {
    samples = []
    originAt = null
    smoothed = null
    lastReadAt = null
  }

  function prune(at) {
    const cutoff = at - window
    let drop = 0
    // 保留裁剪边界上的最后一个样本作为基线，窗口内的增量才不会被截断。
    while (drop + 1 < samples.length && samples[drop + 1].at <= cutoff) drop += 1
    if (drop > 0) samples.splice(0, drop)
  }

  /** 热路径：只写入窗口。每个桶保留起始时间与起始字节，桶内只推进最新字节。 */
  function record(bytes) {
    const at = now()
    const value = Math.max(0, Number(bytes) || 0)
    const last = samples[samples.length - 1]
    if (last && value < last.bytes) reset()
    const tail = samples[samples.length - 1]
    if (tail && at - tail.at < coalesce) {
      tail.bytes = value
    } else {
      samples.push({ at, startBytes: value, bytes: value })
    }
    if (originAt === null) originAt = at
    prune(at)
  }

  /** 读取平滑后的 B/s；可选传入当前字节数先记入窗口。采样跨度过短时返回 null。 */
  function read(bytes) {
    if (bytes !== undefined) record(bytes)
    const at = now()
    prune(at)
    if (originAt === null) return null
    if (at - originAt < minSpan) {
      smoothed = null
      return null
    }
    const first = samples[0]
    const latest = samples[samples.length - 1]
    if (!first || !latest) return null
    const span = Math.max(minSpan, at - first.at)
    const raw = Math.max(0, ((latest.bytes - first.startBytes) * 1000) / span)
    if (smoothed === null || lastReadAt === null || at - lastReadAt >= coalesce) {
      smoothed = smoothed === null ? raw : smoothed + (raw - smoothed) * alpha
      lastReadAt = at
    }
    return Math.max(0, Math.round(smoothed))
  }

  /** 兼容稀疏调用点：记录 + 读取。热路径请直接用 `record()`。 */
  function sample(bytes) {
    return read(bytes)
  }

  return { record, read, sample, reset }
}
