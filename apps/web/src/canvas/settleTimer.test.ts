// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { SETTLE_MS, SettleTimer } from './occlusion'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('连续触发只在停下后执行一次，等待期间按键立即执行，取消后不再执行', () => {
  const run = vi.fn()
  const settle = new SettleTimer(run)
  settle.schedule()
  vi.advanceTimersByTime(SETTLE_MS - 1)
  settle.schedule()
  vi.advanceTimersByTime(SETTLE_MS - 1)
  expect(run).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(run).toHaveBeenCalledTimes(1)

  settle.schedule()
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
  expect(run).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(SETTLE_MS)
  expect(run).toHaveBeenCalledTimes(2)

  settle.schedule()
  settle.cancel()
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
  vi.advanceTimersByTime(SETTLE_MS)
  expect(run).toHaveBeenCalledTimes(2)
})
