// @vitest-environment happy-dom
import { expect, it, vi } from 'vite-plus/test'
import { useCatalog } from '../../stores/catalog'
import { mockFetch } from '../../testing/fetch'
import { act, renderApp, resetStoreAfterEach, screen } from '../../testing/render'
import { Welcome } from './Welcome'
import { WelcomeReopenHost } from './WelcomeReopenHost'
import { reopenWelcome, useWelcomeReopen } from './reopen'

resetStoreAfterEach(useCatalog)
resetStoreAfterEach(useWelcomeReopen)
const failure = () => Response.json({ message: '目录暂不可用' }, { status: 503 })
const success = () => Response.json({ providers: [] })

it('首次引导连续两次收到相同错误，退避后继续读取并打开', async () => {
  vi.useFakeTimers()
  let reads = 0
  mockFetch(() => (++reads <= 2 ? failure() : success()))
  renderApp(<Welcome />)
  await act(async () => {
    await import('./WelcomeDialog')
    await vi.advanceTimersByTimeAsync(1000)
  })
  expect(reads).toBe(2)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000)
  })
  expect(reads).toBe(3)
  expect(await screen.findByRole('dialog', { name: '欢迎使用 Plein' })).toBeTruthy()
})

it('自动重试有上限，关闭错误提示不会永久跳过首次引导', async () => {
  vi.useFakeTimers()
  const fetch = mockFetch(failure)
  const { user } = renderApp(<Welcome />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30000)
  })
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(screen.getByRole('alert').textContent).toContain('目录暂不可用')
  await user.click(screen.getByRole('button', { name: '关闭' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(localStorage.getItem('plein.welcome')).toBeNull()
})

it.each(['重试', '重新打开'])('手动打开失败，%s 可再次读取并展示引导', async (action) => {
  let reads = 0
  mockFetch(() => (++reads === 1 ? failure() : success()))
  const { user } = renderApp(<WelcomeReopenHost />)
  act(() => reopenWelcome())
  expect((await screen.findByRole('alert')).textContent).toContain('目录暂不可用')
  if (action === '重试') await user.click(screen.getByRole('button', { name: '重试' }))
  else act(() => reopenWelcome())
  expect(await screen.findByRole('dialog', { name: '欢迎使用 Plein' })).toBeTruthy()
  expect(reads).toBe(2)
})
