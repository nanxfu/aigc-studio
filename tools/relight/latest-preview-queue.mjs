/** Research scheduler: trailing debounce, bounded wait, one render and one latest request. */
export function createLatestPreviewQueue({ render, publish, onError = () => {}, debounceMs = 250, minIntervalMs = 1000, maxWaitMs = 600, clock = { now: () => performance.now(), setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay), clearTimeout: id => globalThis.clearTimeout(id) } }) {
  let revision = 0, pending = null, timer = null, running = false, alive = true
  let firstRequestedAt = null, lastStartedAt = -Infinity, forced = false
  const clearTimer = () => { if (timer !== null) clock.clearTimeout(timer); timer = null }
  const schedule = () => {
    if (!alive || running || !pending) return
    clearTimer()
    const now = clock.now()
    const debounceAt = pending.requestedAt + debounceMs
    const waitAt = firstRequestedAt + maxWaitMs
    const due = Math.max(lastStartedAt + minIntervalMs, forced ? now : Math.min(debounceAt, waitAt))
    timer = clock.setTimeout(async () => {
      timer = null
      if (!alive || !pending) return
      const request = pending
      pending = null; firstRequestedAt = null; forced = false
      running = true; lastStartedAt = clock.now()
      try {
        const result = await render(request.value, request.context)
        if (alive && revision === request.revision) publish(result, request)
      } catch (error) {
        if (alive && revision === request.revision) onError(error)
      } finally {
        running = false
        schedule()
      }
    }, Math.max(0, due - now))
  }
  const cancel = () => { revision++; pending = null; firstRequestedAt = null; forced = false; clearTimer() }
  return {
    request(value, context = '') {
      if (!alive) return
      const now = clock.now()
      if (!pending) firstRequestedAt = now
      pending = { value, context, revision: ++revision, requestedAt: now }
      schedule()
    },
    flush() { if (pending) { forced = true; schedule() } },
    cancel,
    dispose() { alive = false; cancel() },
  }
}
