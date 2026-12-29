// @vitest-environment happy-dom
import { expect, it, vi } from 'vite-plus/test'
import * as Y from 'yjs'
import { interruptedDraft } from '../canvas/interruptedDrafts'
import { useSession } from '../stores/session'
import { act, renderApp, screen, within } from '../testing/render'
import { downloadBlob } from '../ui/download'
import { InterruptedDrafts } from './InterruptedDrafts'

vi.mock('../ui/download', () => ({ downloadBlob: vi.fn() }))

function session(id: string, syncEpoch: string) {
  useSession.setState({
    status: 'ready',
    info: { principal: { id, role: 'owner' }, syncEpoch, needsSetup: false, authRequired: true },
  })
}

it('仅列出当前账号的旧版本，下载失败可重试，换号和暂存新版均使之前的丢弃确认失效', async () => {
  const epoch = crypto.randomUUID()
  const first = interruptedDraft('one', 'a', '')
  const second = interruptedDraft('two', 'b', '')
  const active = interruptedDraft('one', 'c', epoch)
  const doc = new Y.Doc()
  doc.getMap('meta').set('title', '第一版')
  first.keep(doc)
  second.keep(doc)
  active.keep(doc)
  session('one', epoch)
  const { user, unmount } = renderApp(<InterruptedDrafts />)
  const button = (name: string) => screen.getByRole('button', { name })
  const confirm = async () => {
    const dialog = await screen.findByRole('dialog', { name: '丢弃这份画布旧稿？' })
    await user.click(within(dialog).getByRole('button', { name: '丢弃旧稿' }))
  }
  try {
    await user.click(screen.getByRole('button', { name: /1 份旧稿/ }))
    expect(screen.getByText('画布 a')).toBeTruthy()
    expect(screen.queryByText('画布 b')).toBeNull()
    expect(screen.queryByText('画布 c')).toBeNull()
    vi.mocked(downloadBlob).mockImplementationOnce(() => {
      throw new Error('无法下载')
    })
    await user.click(button('下载旧稿'))
    expect(screen.getByRole('alert').textContent).toContain('下载失败')
    expect(screen.queryByRole('button', { name: '丢弃旧稿' })).toBeNull()
    await user.click(button('下载旧稿'))
    expect(screen.queryByRole('alert')).toBeNull()
    await user.click(button('丢弃旧稿'))
    await act(async () => session('two', epoch))
    await confirm()
    expect(screen.getByText('画布 b')).toBeTruthy()
    expect(screen.queryByText('画布 a')).toBeNull()
    await act(async () => session('one', epoch))
    expect(screen.getByText('画布 a')).toBeTruthy()
    await user.click(button('下载旧稿'))
    await user.click(button('丢弃旧稿'))
    doc.getMap('meta').set('title', '第二版')
    await act(async () => first.keep(doc))
    await confirm()
    expect(screen.getByText('画布 a')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '丢弃旧稿' })).toBeNull()
    await user.click(button('下载旧稿'))
    const [blob] = vi.mocked(downloadBlob).mock.calls.at(-1)!
    expect(JSON.parse(await blob.text()).meta.title).toBe('第二版')
  } finally {
    unmount()
    for (const entry of [first, second, active]) entry.restore(doc)
    doc.destroy()
  }
})
