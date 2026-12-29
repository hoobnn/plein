import { ApiError } from '../api/http'

function pause(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const done = () => {
      signal.removeEventListener('abort', abort)
      resolve()
    }
    const timer = setTimeout(done, 400)
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

// 只重试服务端明确没有创建副本或检查点的 sync_pending。网络结果未知时不重复写入。
export async function submitAfterSync<T>(options: {
  signal: AbortSignal
  connected(): boolean
  current(): boolean
  onWaiting(): void
  submit(): Promise<T>
}) {
  const { signal } = options
  for (;;) {
    if (signal.aborted) throw signal.reason
    if (!options.current()) throw new Error('画布已切换，请在目标画布重新操作')
    if (!options.connected()) {
      options.onWaiting()
      await pause(signal)
      continue
    }
    try {
      return await options.submit()
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'sync_pending') throw error
      options.onWaiting()
      await pause(signal)
    }
  }
}
