import { afterEach, expect, it, vi } from 'vite-plus/test'
import { Limiter } from './limiter'

afterEach(() => vi.useRealTimers())

it('取消等待每分钟配额的队首，下一项在窗口结束时自行启动一次', async () => {
  vi.useFakeTimers()
  const limiter = new Limiter(1, 1)
  const ctrl = new AbortController()
  const start = vi.fn(async () => 'C')
  await limiter.run(async () => 'A')
  const b = limiter.run(async () => 'B', ctrl.signal)
  const c = limiter.run(start)
  await vi.advanceTimersByTimeAsync(1)
  ctrl.abort()
  await expect(b).rejects.toMatchObject({ name: 'AbortError' })
  await vi.advanceTimersByTimeAsync(59_998)
  expect(start).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(start).toHaveBeenCalledTimes(1)
  expect(await c).toBe('C')
  expect(limiter.full).toBe(false)
})

it('入队前、入队后立即取消均不执行也不消耗配额', async () => {
  const limiter = new Limiter(1, 1)
  const ctrl = new AbortController()
  const start = vi.fn(async () => 'ignored')
  const immediate = limiter.run(start, ctrl.signal)
  ctrl.abort()
  await expect(immediate).rejects.toMatchObject({ name: 'AbortError' })
  await expect(limiter.run(start, ctrl.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(start).not.toHaveBeenCalled()
  expect(await limiter.run(async () => 'ready')).toBe('ready')
})

it('前一项完成到下一项启动之间取消，后续调用照常执行', async () => {
  const limiter = new Limiter(1)
  const ctrl = new AbortController()
  const first = limiter.run(async () => 'first')
  const start = vi.fn(async () => 'canceled')
  const canceled = limiter.run(start, ctrl.signal)
  const last = limiter.run(async () => 'last')
  await first
  ctrl.abort()
  await expect(canceled).rejects.toMatchObject({ name: 'AbortError' })
  expect(await last).toBe('last')
  expect(start).not.toHaveBeenCalled()
})

it('重新配置保留在途数和窗口记录，提高并发或每分钟配额时立即检查队列', async () => {
  vi.useFakeTimers()
  const limiter = new Limiter(2)
  let finish!: () => void
  const block = new Promise<void>((resolve) => {
    finish = resolve
  })
  const first = limiter.run(() => block)
  await vi.advanceTimersByTimeAsync(1)
  limiter.configure(1, 2)
  const start = vi.fn(async () => undefined)
  const next = limiter.run(start)
  await vi.advanceTimersByTimeAsync(1)
  expect(start).not.toHaveBeenCalled()
  limiter.configure(2, 2)
  await vi.advanceTimersByTimeAsync(1)
  expect(start).toHaveBeenCalledTimes(1)
  const last = limiter.run(start)
  finish()
  await vi.advanceTimersByTimeAsync(1)
  expect(start).toHaveBeenCalledTimes(1)
  limiter.configure(2, 3)
  await vi.advanceTimersByTimeAsync(1)
  expect(start).toHaveBeenCalledTimes(2)
  await Promise.all([first, next, last])
  expect(vi.getTimerCount()).toBe(0)
})
