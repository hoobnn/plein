// @vitest-environment happy-dom
import { expect, it, vi } from 'vite-plus/test'
import { renderApp, screen, waitFor } from '../testing/render'
import { Modal } from './Modal'
import { useMissingMotionHost } from './motion'

function content() {
  return <p>内容</p>
}

it('打开处漏了 Motion 宿主时浮层降级为可见，并在开发期报错', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    renderApp(
      <Modal label="缺宿主" onClose={() => {}}>
        {content()}
      </Modal>,
      { deferredMotion: true, dialogs: false },
    )
    const dialog = await screen.findByRole('dialog', { name: '缺宿主' })
    expect(dialog.hasAttribute('data-motion-host-missing')).toBe(true)
    await waitFor(() => expect(Number(getComputedStyle(dialog).opacity)).toBe(1))
    expect(error).toHaveBeenCalledWith(expect.stringContaining('缺少 Motion 宿主'))
  } finally {
    error.mockRestore()
  }
})

it('打开处有宿主时不报缺失，仍走正常进场', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    renderApp(
      <Modal label="有宿主" onClose={() => {}}>
        {content()}
      </Modal>,
      { dialogs: false },
    )
    const dialog = await screen.findByRole('dialog', { name: '有宿主' })
    expect(dialog.hasAttribute('data-motion-host-missing')).toBe(false)
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining('缺少 Motion 宿主'))
  } finally {
    error.mockRestore()
  }
})

it.each([
  ['e2e', true],
  ['production', false],
] as const)('非开发构建 %s 的缺宿主告警', (mode, expected) => {
  vi.stubEnv('DEV', false)
  vi.stubEnv('MODE', mode)
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const variants = {}
  function Overlay() {
    const missing = useMissingMotionHost(variants)
    return missing ? <div>浮层已降级</div> : null
  }
  try {
    renderApp(<Overlay />, { deferredMotion: true, dialogs: false })
    expect(screen.getByText('浮层已降级')).toBeDefined()
    const warnings = error.mock.calls.filter(([message]) =>
      String(message).includes('缺少 Motion 宿主'),
    )
    expect(warnings).toHaveLength(expected ? 1 : 0)
  } finally {
    error.mockRestore()
    vi.unstubAllEnvs()
  }
})
