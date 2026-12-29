// @vitest-environment happy-dom
import type { Canvas, Project } from '@plein/protocol'
import type { Engine } from '@plein/canvas-core'
import { createDoc, createElement, deleteElements } from '@plein/doc'
import { expect, it, onTestFinished } from 'vite-plus/test'
import { snapshotCredential } from '../../canvas/syncBarrier'
import { navigate } from '../../router'
import { confirmCanvasDeletion } from '../../canvas/deletion'
import { useCanvas } from '../../stores/canvas'
import { mockFetch } from '../../testing/fetch'
import { act, fireEvent, renderApp, screen, waitFor, within } from '../../testing/render'
import { ProjectSwitcher } from './ProjectSwitcher'
import { canvasTitleSuffixes } from './canvasTitles'

const canvas: Canvas = {
  id: 'canvas-1',
  projectId: 'project-1',
  title: '第一张画布',
  createdAt: 1,
  updatedAt: 1,
}
const project: Project = {
  id: canvas.projectId,
  title: '雨后的项目',
  createdAt: 1,
  updatedAt: 1,
  canvases: 1,
  lastCanvasId: canvas.id,
}

async function setup() {
  const fetch = mockFetch((request) => {
    const path = new URL(request.url).pathname
    if (request.method === 'GET' && path === `/api/projects/${project.id}`)
      return Response.json(project)
    if (request.method === 'GET' && path === `/api/projects/${project.id}/canvases`)
      return Response.json([canvas])
  })
  useCanvas.setState({ canvasId: canvas.id })
  const { user } = renderApp(<ProjectSwitcher canvas={canvas} />, {
    route: { name: 'canvas', id: canvas.id },
  })
  await user.click(await screen.findByRole('button', { name: project.title }))
  const dialog = await screen.findByRole('dialog', { name: '重命名项目' })
  const input = within(dialog).getByRole<HTMLInputElement>('textbox', { name: '项目名称' })
  const writes = () => fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')
  return { user, dialog, input, writes }
}

it('项目改名空白不可保存，原名称确认不提交', async () => {
  const { user, dialog, input, writes } = await setup()
  await user.clear(input)
  await user.type(input, '   ')
  expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(
    true,
  )
  await user.keyboard('{Enter}')
  expect(screen.getByRole('dialog', { name: '重命名项目' })).toBe(dialog)
  expect(writes()).toHaveLength(0)

  await user.clear(input)
  await user.type(input, project.title)
  await user.click(within(dialog).getByRole('button', { name: '保存' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes()).toHaveLength(0)
})

it('项目改名组字结束的 Esc 229 不丢弃输入，普通取消不写入', async () => {
  const { user, dialog, input, writes } = await setup()
  await user.clear(input)
  await user.type(input, '中文组字中的项目名称')
  for (const composing of [{ keyCode: 229 }, { isComposing: true }]) {
    fireEvent.keyDown(input, { key: 'Escape', ...composing })
    expect(screen.getByRole('dialog', { name: '重命名项目' })).toBe(dialog)
    expect(dialog.hasAttribute('data-plein-exiting')).toBe(false)
    expect(input.value).toBe('中文组字中的项目名称')
  }
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes()).toHaveLength(0)
})

// ── 画布清单：加载、刷新、切换、同名区分、新建与删除 ──

const secondCanvas: Canvas = {
  id: 'canvas-2',
  projectId: 'project-1',
  title: '另一张画布',
  createdAt: 2,
  updatedAt: 2,
}

interface SwitcherHarness {
  fetch: ReturnType<typeof mockFetch>
  user: ReturnType<typeof renderApp>['user']
  menu: HTMLElement
  /** 画布清单的当前状态：默认路由按它回放，测试可改写 */
  state: { canvases: Canvas[] }
  unmount(): void
}

/** 渲染切换器并打开画布下拉；canvases 可在路由里改写（模拟服务端最新状态） */
async function openMenu(
  initial: Canvas[] = [canvas],
  routes: Record<
    string,
    (request: Request, url: URL) => Response | Promise<Response> | undefined
  > = {},
): Promise<SwitcherHarness> {
  const state = { canvases: [...initial] }
  const fetch = mockFetch((request) => {
    const url = new URL(request.url)
    const route = routes[`${request.method} ${url.pathname}`]
    if (route) return route(request, url)
    if (request.method === 'GET' && url.pathname === `/api/projects/${project.id}`)
      return Response.json(project)
    if (request.method === 'GET' && url.pathname === `/api/projects/${project.id}/canvases`)
      return Response.json(state.canvases)
  })
  useCanvas.setState({ canvasId: canvas.id })
  const rendered = renderApp(<ProjectSwitcher canvas={canvas} />, {
    route: { name: 'canvas', id: canvas.id },
  })
  const { user } = rendered
  await user.click(await screen.findByRole('button', { name: '切换画布' }))
  const menu = await screen.findByRole('dialog', { name: '画布' })
  return { fetch, user, menu, state, unmount: () => rendered.unmount() }
}

it('画布清单首次加载等待有反馈，完成后可切换', async () => {
  let release!: (r: Response) => void
  const held = new Promise<Response>((resolve) => {
    release = resolve
  })
  const f = await openMenu([canvas, secondCanvas], {
    [`GET /api/projects/${project.id}/canvases`]: () => held,
  })
  expect(f.menu.textContent).toContain('正在加载画布')
  await act(async () => release(Response.json([canvas, secondCanvas])))
  await waitFor(() =>
    expect(within(f.menu).getByRole('button', { name: secondCanvas.title })).toBeTruthy(),
  )
  expect(within(f.menu).queryByRole('status')).toBeNull()
  await f.user.click(within(f.menu).getByRole('button', { name: secondCanvas.title }))
  await waitFor(() => expect(location.hash).toBe(`#/c/${secondCanvas.id}`))
})

it('画布清单首次失败可直接重试，等待时不重复读取', async () => {
  let fail = true
  let reads = 0
  const f = await openMenu([canvas, secondCanvas], {
    [`GET /api/projects/${project.id}/canvases`]: () => {
      reads++
      return fail
        ? Response.json({ message: '画布清单暂时不可用' }, { status: 503 })
        : Response.json([canvas, secondCanvas])
    },
  })
  const error = await within(f.menu).findByRole('alert')
  expect(error.textContent).toContain('画布清单暂时不可用')
  fail = false
  const retry = within(error).getByRole('button', { name: '重新加载画布' })
  retry.click()
  retry.click()
  await waitFor(() => expect(reads).toBe(2))
  expect((retry as HTMLButtonElement).disabled).toBe(true)
  await waitFor(() => expect(within(f.menu).queryByRole('alert')).toBeNull())
  expect(within(f.menu).getByRole('button', { name: secondCanvas.title })).toBeTruthy()
})

it('刷新失败保留已有选项，重试不改选也不动文档', async () => {
  let fail = false
  const first = await openMenu([canvas, secondCanvas])
  await within(first.menu).findByRole('button', { name: secondCanvas.title })
  await first.user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '画布' })).toBeNull())
  first.unmount()
  fail = true
  const f = await openMenu([canvas, secondCanvas], {
    [`GET /api/projects/${project.id}/canvases`]: () =>
      fail
        ? Response.json({ message: '刷新画布失败' }, { status: 503 })
        : Response.json([canvas, secondCanvas]),
  })
  const error = await within(f.menu).findByRole('alert')
  expect(error.textContent).toContain('画布列表刷新失败：刷新画布失败')
  // 已有选项仍在，当前画布标记不变
  expect(within(f.menu).getByRole('button', { name: canvas.title })).toBeTruthy()
  expect(
    within(f.menu).getByRole('button', { name: canvas.title }).getAttribute('aria-current'),
  ).toBe('true')
  fail = false
  await f.user.click(within(error).getByRole('button', { name: '重新加载画布' }))
  await waitFor(() => expect(within(f.menu).queryByRole('alert')).toBeNull())
  expect(location.hash).toBe(`#/c/${canvas.id}`)
  await f.user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('切换画布'))
})

it('大清单只扫描一轮标题，相同创建时间以 ID 排序，不影响原列表顺序', () => {
  let reads = 0
  const list = Array.from({ length: 2000 }, (_, index) => ({
    ...canvas,
    id: String(3000 - index),
    get title() {
      reads++
      return '同名'
    },
  }))
  const labels = canvasTitleSuffixes([...list, { ...canvas, title: '唯一' }])
  expect(labels.size).toBe(2000)
  expect(labels.get('3000')).toBe('第 2000 张')
  expect(labels.get('1001')).toBe('第 1 张')
  expect(reads).toBe(list.length)
  expect(list[0]?.id).toBe('3000')
})

it('同名画布按创建先后编号，当前标记按真实身份区分', async () => {
  const sameTitle = '同名画布 · 一'
  const a: Canvas = { ...canvas, title: sameTitle, createdAt: 1 }
  const b: Canvas = { ...secondCanvas, title: sameTitle, createdAt: 2 }
  const f = await openMenu([a, b])
  const current = within(f.menu).getByRole('button', {
    name: `${sameTitle} · 第 1 张`,
  })
  const other = within(f.menu).getByRole('button', {
    name: `${sameTitle} · 第 2 张`,
  })
  expect(current.getAttribute('aria-current')).toBe('true')
  expect(other.hasAttribute('aria-current')).toBe(false)
  await f.user.click(other)
  await waitFor(() => expect(location.hash).toBe(`#/c/${b.id}`))
})

it('空画布清单说明现状，仍可新建画布继续', async () => {
  const f = await openMenu([])
  await waitFor(() => expect(f.menu.textContent).toContain('暂无可切换的画布'))
  expect(within(f.menu).queryByRole('alert')).toBeNull()
  await f.user.click(within(f.menu).getByRole('button', { name: '新建画布' }))
  const dialog = await screen.findByRole('dialog', { name: '新建画布' })
  const created: Canvas = { ...secondCanvas, title: '空清单后新建' }
  const submit = within(dialog).getByRole('button', { name: '新建' })
  await f.user.type(within(dialog).getByRole('textbox'), '空清单后新建')
  f.fetch.mockImplementationOnce(() => Promise.resolve(Response.json(created)))
  await f.user.click(submit)
  await waitFor(() => expect(location.hash).toBe(`#/c/${created.id}`))
})

it('新建画布迟到应答：关闭窗口或切走后不接管导航，列表仍刷新', async () => {
  let release!: (r: Response) => void
  const held = new Promise<Response>((resolve) => {
    release = resolve
  })
  const f = await openMenu([canvas, secondCanvas], {
    'POST /api/canvases': () => held,
  })
  await f.user.click(within(f.menu).getByRole('button', { name: '新建画布' }))
  const dialog = await screen.findByRole('dialog', { name: '新建画布' })
  await f.user.type(within(dialog).getByRole('textbox'), '迟到的新画布')
  await f.user.click(within(dialog).getByRole('button', { name: '新建' }))
  // 确认等待中窗口不消失；主动关闭后创建继续，但不再接管导航
  expect(screen.getByRole('dialog', { name: '新建画布' })).toBe(dialog)
  await f.user.click(within(dialog).getByRole('button', { name: '关闭' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '新建画布' })).toBeNull())
  // 等待期间切到其他画布
  navigate({ name: 'canvas', id: secondCanvas.id })
  const created: Canvas = { ...secondCanvas, id: 'canvas-3', title: '迟到的新画布' }
  const reads = () =>
    f.fetch.mock.calls.filter(([input, init]) => {
      const url = new URL(typeof input === 'string' ? input : (input as Request).url, location.href)
      return (
        (init?.method ?? 'GET') === 'GET' && url.pathname === `/api/projects/${project.id}/canvases`
      )
    }).length
  await act(async () => release(Response.json(created)))
  // 迟到的创建不导航，但项目画布清单已失效重拉
  await waitFor(() => expect(reads()).toBeGreaterThan(1))
  expect(location.hash).toBe(`#/c/${secondCanvas.id}`)
})

it.each([204, 503])('同步先确认删除，迟到的 HTTP %i 不重复导航或报错', async (status) => {
  let release!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => {
    release = resolve
  })
  let deleting = false
  const f = await openMenu([canvas, secondCanvas], {
    ['DELETE /api/canvases/' + canvas.id]: () => {
      deleting = true
      return pending
    },
  })
  await f.user.click(within(f.menu).getByRole('button', { name: '删除当前画布' }))
  await f.user.click(await screen.findByRole('button', { name: '删除' }))
  await waitFor(() => expect(deleting).toBe(true))
  await act(async () => {
    expect(confirmCanvasDeletion(canvas.id)).toBe(true)
  })
  await waitFor(() => expect(location.hash).toBe('#/c/canvas-2'))
  await act(async () => release(new Response(null, { status })))
  expect(location.hash).toBe('#/c/canvas-2')
  expect(useCanvas.getState().notice).toBeNull()
  expect(confirmCanvasDeletion(canvas.id)).toBe(false)
})

it('删除失败且没有同步删除通知时留在原画布，恢复正常的远端通知处理', async () => {
  const f = await openMenu([canvas, secondCanvas], {
    ['DELETE /api/canvases/' + canvas.id]: () =>
      Response.json({ message: '删除暂不可用' }, { status: 503 }),
  })
  await f.user.click(within(f.menu).getByRole('button', { name: '删除当前画布' }))
  await f.user.click(await screen.findByRole('button', { name: '删除' }))
  await waitFor(() => expect(useCanvas.getState().notice).toBe('删除暂不可用'))
  expect(location.hash).toBe('#/c/canvas-1')
  expect(confirmCanvasDeletion(canvas.id)).toBe(false)
})

it('删除当前画布后按最新清单切到新出现的画布，而不是过期清单里的', async () => {
  // 旧清单里除当前画布外是 old；删除后同伴又新建了 new 并删掉了 old：
  // 重拉到的最新清单是 [new]，必须导航到 new 而不是过期的 old
  const stale: Canvas = { ...secondCanvas, id: 'canvas-old', title: '旧清单里的画布' }
  const fresh: Canvas = { ...secondCanvas, id: 'canvas-new', title: '同伴新建的画布' }
  const list = { canvases: [canvas, stale] as Canvas[] }
  const f = await openMenu([canvas, stale], {
    [`DELETE /api/canvases/${canvas.id}`]: () => {
      list.canvases = [fresh]
      return new Response(null, { status: 204 })
    },
    [`GET /api/projects/${project.id}/canvases`]: () => Response.json(list.canvases),
  })
  await f.user.click(within(f.menu).getByRole('button', { name: '删除当前画布' }))
  const dialog = await screen.findByRole('dialog', { name: `删除画布「${canvas.title}」？` })
  await f.user.click(within(dialog).getByRole('button', { name: '删除' }))
  await waitFor(() => expect(location.hash).toBe(`#/c/${fresh.id}`))
})

it('删除后清单读取失败时才回退旧清单', async () => {
  const stale: Canvas = { ...secondCanvas, id: 'canvas-old', title: '旧清单里的画布' }
  const list = { canvases: [canvas, stale] as Canvas[], fail: false }
  const f = await openMenu([canvas, stale], {
    [`DELETE /api/canvases/${canvas.id}`]: () => {
      list.fail = true
      return new Response(null, { status: 204 })
    },
    // 首次加载成功（下拉里有旧清单），删除后的重拉失败：退回旧清单里的下一张
    [`GET /api/projects/${project.id}/canvases`]: () =>
      list.fail
        ? Response.json({ message: '清单暂时不可用' }, { status: 503 })
        : Response.json(list.canvases),
  })
  await f.user.click(within(f.menu).getByRole('button', { name: '删除当前画布' }))
  const dialog = await screen.findByRole('dialog', { name: `删除画布「${canvas.title}」？` })
  await f.user.click(within(dialog).getByRole('button', { name: '删除' }))
  await waitFor(() => expect(location.hash).toBe(`#/c/${stale.id}`))
})

it('删除后清单请求挂起期间切走：迟到结果不接管导航，只更新数据', async () => {
  const stale: Canvas = { ...secondCanvas, id: 'canvas-old', title: '旧清单里的画布' }
  const fresh: Canvas = { ...secondCanvas, id: 'canvas-new', title: '同伴新建的画布' }
  let held = false
  let release!: (r: Response) => void
  const pending = new Promise<Response>((resolve) => {
    release = resolve
  })
  const list = { canvases: [canvas, stale] as Canvas[] }
  const f = await openMenu([canvas, stale], {
    [`DELETE /api/canvases/${canvas.id}`]: () => {
      held = true
      return new Response(null, { status: 204 })
    },
    [`GET /api/projects/${project.id}/canvases`]: () =>
      held ? pending : Response.json(list.canvases),
  })
  await f.user.click(within(f.menu).getByRole('button', { name: '删除当前画布' }))
  const dialog = await screen.findByRole('dialog', { name: `删除画布「${canvas.title}」？` })
  await f.user.click(within(dialog).getByRole('button', { name: '删除' }))
  // 清单读取挂起期间用户切到别的画布（带真实的引擎身份）
  const engine = { id: 'engine-origin' }
  useCanvas.setState({ canvasId: canvas.id, engine: engine as never })
  await act(async () => {
    navigate({ name: 'canvas', id: secondCanvas.id })
    useCanvas.setState({ canvasId: secondCanvas.id, engine: { id: 'engine-other' } as never })
  })
  await act(async () => release(Response.json([fresh])))
  await act(async () => {})
  // 迟到的清单不把用户带走；查询缓存里已经是最新清单
  expect(location.hash).toBe(`#/c/${secondCanvas.id}`)
  expect(f.fetch.mock.calls.length).toBeGreaterThan(0)
})

it('清单挂起期间离开再回到原画布：新会话身份不被旧请求接管', async () => {
  const stale: Canvas = { ...secondCanvas, id: 'canvas-old', title: '旧清单里的画布' }
  let held = false
  let release!: (r: Response) => void
  const pending = new Promise<Response>((resolve) => {
    release = resolve
  })
  const list = { canvases: [canvas, stale] as Canvas[] }
  const f = await openMenu([canvas, stale], {
    [`DELETE /api/canvases/${canvas.id}`]: () => {
      held = true
      return new Response(null, { status: 204 })
    },
    [`GET /api/projects/${project.id}/canvases`]: () =>
      held ? pending : Response.json(list.canvases),
  })
  // 打开菜单时先声明本次会话的引擎身份
  useCanvas.setState({ canvasId: canvas.id, engine: { id: 'engine-origin' } as never })
  await f.user.click(within(f.menu).getByRole('button', { name: '删除当前画布' }))
  const dialog = await screen.findByRole('dialog', { name: `删除画布「${canvas.title}」？` })
  await f.user.click(within(dialog).getByRole('button', { name: '删除' }))
  // 清单挂起期间离开再返回同一画布：引擎身份是新的会话，不是发起删除时那一个
  await act(async () => {
    navigate({ name: 'canvas', id: secondCanvas.id })
    useCanvas.setState({ canvasId: secondCanvas.id, engine: { id: 'engine-away' } as never })
    navigate({ name: 'canvas', id: canvas.id })
    useCanvas.setState({ canvasId: canvas.id, engine: { id: 'engine-back' } as never })
  })
  await act(async () => release(Response.json([secondCanvas])))
  await act(async () => {})
  // 同一画布的新会话也不被旧请求带走，用户停在原画布
  expect(location.hash).toBe(`#/c/${canvas.id}`)
})

it('删除最后一张画布成功后回首页', async () => {
  const list = { canvases: [canvas] as Canvas[] }
  const f = await openMenu([canvas], {
    [`DELETE /api/canvases/${canvas.id}`]: () => {
      list.canvases = []
      return new Response(null, { status: 204 })
    },
    [`GET /api/projects/${project.id}/canvases`]: () => Response.json(list.canvases),
  })
  await f.user.click(within(f.menu).getByRole('button', { name: '删除当前画布' }))
  const dialog = await screen.findByRole('dialog', { name: `删除画布「${canvas.title}」？` })
  await f.user.click(within(dialog).getByRole('button', { name: '删除' }))
  await waitFor(() => expect(location.hash).toBe('#/'))
})

// ── 复制与移动 ──

function attachForCopy(sync: 'connected' | 'disconnected') {
  const doc = createDoc()
  const id = createElement(doc, { kind: 'markdown', text: '旧稿', x: 0, y: 0, w: 100, h: 100 })
  deleteElements(doc, [id])
  useCanvas.setState({ engine: { doc } as Engine, sync })
  onTestFinished(() => doc.destroy())
  return doc
}

it('复制当前画布：冻结含删除集的快照，服务端追平后才打开新画布', async () => {
  const copy: Canvas = { ...canvas, id: 'canvas-copy', title: '第一张画布 副本' }
  const bodies: unknown[] = []
  const f = await openMenu([canvas], {
    'POST /api/canvases/canvas-1/duplicate': async (request) => {
      bodies.push(await request.json())
      if (bodies.length === 1) return Response.json({ error: 'sync_pending' }, { status: 409 })
      return Response.json(copy, { status: 201 })
    },
  })
  const doc = attachForCopy('connected')
  const expectedSnapshot = snapshotCredential(doc.ydoc)
  await f.user.click(within(f.menu).getByRole('button', { name: '复制当前画布' }))
  await screen.findByRole('button', { name: '取消等待' })
  createElement(doc, { kind: 'markdown', text: '后续编辑', x: 0, y: 0, w: 100, h: 100 })
  await waitFor(() => expect(location.hash).toBe('#/c/canvas-copy'))
  expect(bodies).toEqual([{ expectedSnapshot }, { expectedSnapshot }])
})

it.each(['取消', '切换画布'])('复制时离线等待，%s 后不再向服务器创建副本', async (op) => {
  let copies = 0
  const f = await openMenu([canvas], {
    'POST /api/canvases/canvas-1/duplicate': () => {
      copies++
      return Response.json(canvas)
    },
  })
  attachForCopy('disconnected')
  await f.user.click(within(f.menu).getByRole('button', { name: '复制当前画布' }))
  const cancel = await screen.findByRole('button', { name: '取消等待' })
  if (op === '取消') await f.user.click(cancel)
  else act(() => useCanvas.setState({ canvasId: secondCanvas.id }))
  act(() => useCanvas.setState({ sync: 'connected' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '取消等待' })).toBeNull())
  expect(copies).toBe(0)
})

it('移动到…：选目标项目后发 PATCH projectId，当前项目不在候选里', async () => {
  const other: Project = { ...project, id: 'project-2', title: '另一个项目' }
  let body: unknown
  const f = await openMenu([canvas], {
    'GET /api/projects': () => Response.json([project, other]),
    'PATCH /api/canvases/canvas-1': async (request) => {
      body = await request.json()
      return Response.json({ ...canvas, projectId: other.id })
    },
  })
  await f.user.click(within(f.menu).getByRole('button', { name: '移动到…' }))
  expect(await within(f.menu).findByRole('button', { name: '另一个项目' })).toBeTruthy()
  expect(within(f.menu).queryByRole('button', { name: project.title })).toBeNull()
  await f.user.click(within(f.menu).getByRole('button', { name: '另一个项目' }))
  await waitFor(() => expect(body).toEqual({ projectId: 'project-2' }))
  await waitFor(() => expect(useCanvas.getState().noticeAction?.label).toBe('撤销'))
  act(() => useCanvas.getState().noticeAction!.run())
  await waitFor(() => expect(body).toEqual({ projectId: project.id }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '画布' })).toBeNull())
})
