/**
 * 统一资源卸载队列（LIFO 顺序，单条失败不影响其余，带总退出预算）。
 */

import { createLogger } from '../log.js'

const defaultLog = createLogger({ scope: 'runtime' })

export type Disposer = () => void | Promise<void>

export class DisposableRegistry {
  readonly timeoutMs: number
  private readonly log: { warn: (...args: any[]) => void }
  private readonly items: Array<{ disposer: Disposer; label: string }> = []
  private disposed = false

  constructor(options: { timeoutMs?: number; log?: { warn: (...args: any[]) => void } } = {}) {
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.log = (options.log ?? defaultLog) as { warn: (...args: any[]) => void }
  }

  add(disposer: Disposer, label = ''): Disposer {
    if (typeof disposer !== 'function') return disposer
    if (this.disposed) {
      void this.runOne(disposer, label)
      return disposer
    }
    this.items.push({ disposer, label })
    return disposer
  }

  get size(): number {
    return this.items.length
  }

  private async runOne(disposer: Disposer, label: string): Promise<void> {
    try {
      await disposer()
    } catch (error) {
      this.log.warn(
        `dispose_failed label=${label || 'unknown'} detail=${String((error as Error)?.message ?? error).slice(0, 300)}`,
      )
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const pending = this.items.splice(0).reverse()
    if (pending.length === 0) return
    const runAll = Promise.allSettled(pending.map((item) => this.runOne(item.disposer, item.label)))
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<'timeout'>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout('timeout'), this.timeoutMs)
      timer.unref?.()
    })
    const result = await Promise.race([runAll, timeout])
    if (timer) clearTimeout(timer)
    if (result === 'timeout') {
      this.log.warn(`dispose_timeout pending=${pending.length} budgetMs=${this.timeoutMs}`)
    }
  }
}
