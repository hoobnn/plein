// @vitest-environment happy-dom
import { createDoc, createElement, type PleinDoc } from '@plein/doc'
import { beforeEach, expect, it, vi } from 'vite-plus/test'
import * as Y from 'yjs'
import { App } from './App'
import { interruptedDraft } from './canvas/interruptedDrafts'
import { hasUnconfirmedLocalEdits } from './canvas/syncBarrier'
import { useLibrary } from './features/library/store'
import { useCanvas } from './stores/canvas'
import { useSession } from './stores/session'
import { mockFetch } from './testing/fetch'
import {
  act,
  fireEvent,
  renderApp,
  resetStoreAfterEach,
  screen,
  waitFor,
  within,
} from './testing/render'
import { downloadBlob } from './ui/download'
import { ErrorBoundary } from './ui/ErrorBoundary'

// 保留真实 CanvasView 和文档同步逻辑。只在渲染边界截取文档，不初始化 GPU。
const fixture = vi.hoisted(() => ({
  docs: [] as PleinDoc[],
  channels: [] as Array<{
    doc: Y.Doc
    sync(value: boolean): void
    disconnect(): void
    deleted(): void
  }>,
  tooltipRequests: 0,
}))
vi.mock('@plein/canvas-core', async (original) => ({
  ...(await original<typeof import('@plein/canvas-core')>()),
  Engine: class {
    constructor({ doc }: { doc: PleinDoc }) {
      fixture.docs.push(doc)
    }
    init() {
      return new Promise<void>(() => {})
    }
  },
}))
vi.mock('y-websocket', () => ({
  WebsocketProvider: class {
    awareness = { getStates: () => new Map(), setLocalStateField() {}, on() {}, off() {} }
    synced = false
    events = new Map<string, (value: unknown) => void>()
    constructor(
      _url: string,
      _id: string,
      readonly doc: Y.Doc,
    ) {
      fixture.channels.push(this)
    }
    on(name: string, callback: (value: unknown) => void) {
      this.events.set(name, callback)
    }
    sync(value: boolean) {
      this.synced = value
      this.events.get('sync')!(value)
    }
    disconnect() {
      this.synced = false
      this.events.get('status')!({ status: 'disconnected' })
    }
    deleted() {
      this.events.get('connection-close')!({ code: 4404 })
    }
    destroy() {
      this.events.clear()
    }
  },
}))
vi.mock('./features/library/Library', () => {
  throw new Error('模拟资源加载失败')
})
vi.mock('./ui/TooltipBubble', () => {
  fixture.tooltipRequests++
  throw new Error('模拟悬停提示下载失败')
})
vi.mock('./pages/Login', () => ({ Login: () => <div>等待重新登录</div> }))
vi.mock('./ui/download', () => ({ downloadBlob: vi.fn() }))
resetStoreAfterEach(useLibrary)
beforeEach(() => {
  vi.mocked(downloadBlob).mockClear()
  fixture.docs.length = 0
  fixture.channels.length = 0
  vi.stubGlobal('indexedDB', undefined)
})
const ready = {
  status: 'ready' as const,
  info: {
    principal: { id: 'local', role: 'owner' as const },
    authRequired: true,
    needsSetup: false,
  },
}

function unloadBlocked() {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

async function setup(deleteCanvas?: () => Promise<Response>) {
  let confirm!: (response: Response) => void
  const saved = new Promise<Response>((resolve) => {
    confirm = resolve
  })
  const canvas = { id: 'a', projectId: 'p', title: '第一张', createdAt: 1, updatedAt: 1 }
  const second = { ...canvas, id: 'b', title: '第二张' }
  mockFetch((request) => {
    switch (new URL(request.url).pathname) {
      case '/api/catalog':
        return Response.json({ providers: [] })
      case '/api/canvases/a':
        if (request.method === 'DELETE') return deleteCanvas?.()
        return Response.json(canvas)
      case '/api/canvases/b':
        return Response.json(second)
      case '/api/projects/p':
        return Response.json({
          id: 'p',
          title: '项目',
          lastCanvasId: 'a',
          canvases: 1,
          createdAt: 1,
          updatedAt: 1,
        })
      case '/api/projects/p/canvases':
        return Response.json([canvas, second])
      case '/api/canvases/a/sync':
        return saved
      case '/api/canvases/a/agent/sessions':
      case '/api/canvases/b/agent/sessions':
      case '/api/projects':
      case '/api/templates':
      case '/api/library':
        return Response.json([])
    }
  })
  useSession.setState(ready)
  const view = renderApp(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>,
    { dialogs: false, route: { name: 'canvas', id: 'a' } },
  )
  await waitFor(() => expect(fixture.channels).toHaveLength(1), { timeout: 15000 })
  const channel = fixture.channels[0]!
  const base = createDoc()
  await act(async () => {
    Y.applyUpdate(channel.doc, Y.encodeStateAsUpdate(base.ydoc), channel)
    channel.sync(true)
  })
  expect(hasUnconfirmedLocalEdits()).toBe(false)
  const local = fixture.docs[0]!
  await act(async () => channel.disconnect())
  const id = await act(async () =>
    createElement(local, {
      kind: 'node',
      nodeType: 'plein/image',
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      params: { prompt: '离线修改' },
    }),
  )
  expect(base.get(id)).toBeUndefined()
  base.destroy()
  base.ydoc.destroy()
  expect(useCanvas.getState().localCache).toBe(false)
  expect(hasUnconfirmedLocalEdits()).toBe(true)
  expect(unloadBlocked()).toBe(true)
  return {
    ...view,
    id,
    channel,
    confirm: () => confirm(Response.json({ included: true, persisted: true })),
  }
}

it.each(['重新登录', '连接失败'])(
  '%s 页面保留内存改动，恢复后等到持久化确认才解除保护',
  async (reason) => {
    const f = await setup()
    await act(async () => {
      if (reason === '连接失败') useSession.setState({ status: 'offline' })
      else useSession.setState({ info: { ...ready.info, principal: null } })
    })
    await screen.findByText(reason === '连接失败' ? /无法连接 Plein/ : '等待重新登录')
    expect(f.channel.doc.isDestroyed).toBe(true)
    expect(unloadBlocked()).toBe(true)
    await act(async () => useSession.setState(ready))
    await waitFor(() => expect(fixture.docs).toHaveLength(2))
    expect(fixture.docs[1]!.get(f.id)).toMatchObject({ params: { prompt: '离线修改' } })
    await act(async () => fixture.channels[1]!.sync(true))
    expect(hasUnconfirmedLocalEdits()).toBe(true)
    expect(unloadBlocked()).toBe(true)
    await act(async () => f.confirm())
    await waitFor(() => expect(unloadBlocked()).toBe(false))
  },
  20000,
)

it.each(['当前画布', '画布已不存在'])(
  '无本机缓存时恢复备份（%s），原账号可另存旧稿，确认丢弃后才解除离开保护',
  async (page) => {
    const f = await setup()
    localStorage.setItem('plein.welcome', '1')
    await act(async () => useSession.setState({ info: { ...ready.info, principal: null } }))
    await screen.findByText('等待重新登录')
    expect(f.channel.doc.isDestroyed).toBe(true)
    expect(screen.queryByText(/查看旧稿/)).toBeNull()
    await act(async () =>
      useSession.setState({ ...ready, info: { ...ready.info, syncEpoch: crypto.randomUUID() } }),
    )
    await waitFor(() => expect(fixture.channels).toHaveLength(2))
    const restored = fixture.channels[1]!
    if (page === '画布已不存在') {
      await act(async () => {
        restored.deleted()
        await import('./pages/Home')
      })
      await screen.findByRole('heading', { name: '我的项目' })
      expect(location.hash).toBe('#/')
    } else {
      const base = createDoc()
      await act(async () => {
        Y.applyUpdate(restored.doc, Y.encodeStateAsUpdate(base.ydoc), restored)
        restored.sync(true)
      })
      base.destroy()
      base.ydoc.destroy()
      expect(fixture.docs[1]!.get(f.id)).toBeUndefined()
    }
    const before = Y.encodeStateAsUpdate(restored.doc)
    expect(unloadBlocked()).toBe(true)
    await f.user.click(await screen.findByRole('button', { name: /查看旧稿/ }))
    expect(screen.queryByRole('button', { name: '丢弃旧稿' })).toBeNull()
    await f.user.click(screen.getByRole('button', { name: '下载旧稿' }))
    expect(downloadBlob).toHaveBeenCalledTimes(1)
    const [blob, name] = vi.mocked(downloadBlob).mock.calls[0]!
    expect(name).toContain('画布-a.json')
    expect(JSON.parse(await blob.text()).elements[f.id].params.prompt).toEqual('离线修改')
    expect(unloadBlocked()).toBe(true)
    const discard = screen.getByRole('button', { name: '丢弃旧稿' })
    await f.user.click(discard)
    await f.user.click(await screen.findByRole('button', { name: '取消' }))
    expect(unloadBlocked()).toBe(true)
    await f.user.click(discard)
    const dialog = await screen.findByRole('dialog', { name: '丢弃这份画布旧稿？' })
    await f.user.click(within(dialog).getByRole('button', { name: '丢弃旧稿' }))
    await waitFor(() => expect(unloadBlocked()).toBe(false))
    expect(screen.queryByText(/仅保存在此页/)).toBeNull()
    if (page === '当前画布') expect(Y.encodeStateAsUpdate(restored.doc)).toEqual(before)
  },
  20000,
)

it('可选气泡与资产库加载失败时，保留编辑器、当前文档和离开保护', async () => {
  const f = await setup()
  const switcher = await screen.findByRole('button', { name: '切换画布' })
  const title = switcher.getAttribute('title')
  expect(title).toBeTruthy()
  fireEvent.pointerOver(switcher, { pointerType: 'mouse' })
  await waitFor(() => expect(fixture.tooltipRequests).toBe(1))
  await waitFor(() => expect(switcher.getAttribute('title')).toBe(title))
  await act(async () => useLibrary.getState().show('character'))
  await screen.findByText('资产库加载失败')
  expect(screen.getByRole('button', { name: '重试' })).toBeTruthy()
  await f.user.click(screen.getByRole('button', { name: '关闭' }))
  expect(screen.queryByText('资产库加载失败')).toBeNull()
  expect(f.channel.doc.isDestroyed).toBe(false)
  expect(fixture.docs[0]!.get(f.id)).toMatchObject({ params: { prompt: '离线修改' } })
  expect(unloadBlocked()).toBe(true)
  await act(async () => {
    f.channel.sync(true)
    f.confirm()
  })
  await waitFor(() => expect(unloadBlocked()).toBe(false))
}, 20000)

it('删除的同步通知先于 HTTP 回执时，同一窗口的切换器仍能打开第二张画布', async () => {
  let finish!: (response: Response) => void
  const f = await setup(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  await f.user.click(await screen.findByRole('button', { name: '切换画布' }))
  await f.user.click(await screen.findByRole('button', { name: '删除当前画布' }))
  await f.user.click(await screen.findByRole('button', { name: '删除' }))
  await waitFor(() => expect(finish).toBeTypeOf('function'))
  await act(async () => f.channel.deleted())
  await waitFor(() => expect(location.hash).toBe('#/c/b'))
  await act(async () => finish(new Response(null, { status: 204 })))
  expect(location.hash).toBe('#/c/b')
  expect(unloadBlocked()).toBe(false)
}, 20000)

it('暂存的内存改动只允许同一账号、画布和数据版本接回一次', () => {
  const previous = new Y.Doc()
  const next = new Y.Doc()
  previous.getMap('meta').set('title', '本地值')
  const own = interruptedDraft('one', 'canvas', 'first')
  own.keep(previous)
  expect(interruptedDraft('two', 'canvas', 'first').restore(next)).toBe(false)
  expect(interruptedDraft('one', 'other', 'first').restore(next)).toBe(false)
  expect(interruptedDraft('one', 'canvas', 'next').restore(next)).toBe(false)
  expect(next.getMap('meta').size).toBe(0)
  expect(own.restore(next)).toBe(true)
  expect(next.getMap('meta').get('title')).toBe('本地值')
  expect(own.restore(next)).toBe(false)
  previous.destroy()
  next.destroy()
})
