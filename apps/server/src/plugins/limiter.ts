/** 每个 Provider 一个：并发和每分钟配额同时可用时，才把队首交给平台。 */
export class Limiter {
  private active = 0
  private queue: Array<() => Promise<void>> = []
  private starts: number[] = []
  private timer?: ReturnType<typeof setTimeout>
  private scheduled = false

  constructor(
    private concurrency = 4,
    private perMinute = Number.POSITIVE_INFINITY,
  ) {}

  /** 热重载保留在途计数和最近一分钟的启动记录。 */
  configure(concurrency = 4, perMinute = Number.POSITIVE_INFINITY) {
    if (concurrency === this.concurrency && perMinute === this.perMinute) return
    this.concurrency = concurrency
    this.perMinute = perMinute
    this.schedule()
  }

  get full() {
    return this.active + this.queue.length >= this.concurrency
  }

  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted()
      const abort = () => {
        this.queue = this.queue.filter((item) => item !== start)
        reject(signal?.reason)
        this.schedule()
      }
      const start = async () => {
        signal?.removeEventListener('abort', abort)
        if (signal?.aborted) return reject(signal.reason)
        this.active++
        this.starts.push(Date.now())
        try {
          resolve(await fn())
        } catch (error) {
          reject(error)
        } finally {
          this.active--
          this.schedule()
        }
      }
      this.queue.push(start)
      signal?.addEventListener('abort', abort, { once: true })
      this.schedule()
    })
  }

  /** 推迟到微任务再分配两个配额，避免入队后立即取消的请求启动或计数。 */
  private schedule() {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      clearTimeout(this.timer)
      const now = Date.now()
      this.starts = this.starts.filter((t) => now - t < 60_000)
      while (this.queue.length && this.active < this.concurrency) {
        if (this.starts.length >= this.perMinute) {
          const first = this.starts[0]
          if (first !== undefined)
            this.timer = setTimeout(() => this.schedule(), 60_000 - (now - first))
          return
        }
        void this.queue.shift()!()
      }
    })
  }
}

export function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
