import { connect, createElement, updateElement } from '@plein/doc'
import { node, openDoc } from '@plein/doc/testing'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { pointerEvent, prepareEngine } from './testing'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function setup() {
  const doc = openDoc()
  const source = createElement(doc, node({ x: 100, y: 100 }))
  const target = createElement(doc, node({ x: 600, y: 100 }))
  connect(doc, [source, 'out'], [target, 'in'])
  doc.flush()
  const fixture = prepareEngine(doc)
  cleanups.push(() => doc.destroy(), fixture.cleanup)
  return { ...fixture, doc, target }
}

it.each(['running', 'queued'])(
  '后台不逐帧重画 %s 连线，仍维护资源并在返回时呈现新状态',
  async (status) => {
    const { engine, app, tick, doc, target, scheduler } = setup()
    await engine.init()
    doc.mutable(target)!.set('run', { id: 'test', status })
    doc.flush()
    const render = vi.spyOn(app, 'render')
    tick(1016)
    tick(1032)
    expect(render).toHaveBeenCalledTimes(2)
    engine.background = true
    render.mockClear()
    for (let i = 0; i < 60; i++) tick(1048 + 16 * i)
    expect(render).not.toHaveBeenCalled()
    scheduler.repeat.mock.calls[0]![0]()
    tick(31000)
    expect(render).toHaveBeenCalledTimes(1)
    doc.mutable(target)!.delete('run')
    updateElement(doc, target, { x: 10000 })
    doc.flush()
    expect(engine.scene.rect(target)?.x).toBe(10000)
    tick(31016)
    expect(render).toHaveBeenCalledTimes(1)
    engine.background = false
    tick(31032)
    expect(engine.visibleIds.has(target)).toBe(false)
    expect(render).toHaveBeenCalledTimes(2)
    tick(31048)
    expect(render).toHaveBeenCalledTimes(2)
  },
)

it('渲染器不可用时不调用未初始化的 Pixi 插件，移除构造期的监听', async () => {
  const motion = new EventTarget()
  vi.stubGlobal('matchMedia', () => motion)
  const remove = vi.spyOn(motion, 'removeEventListener')
  const { engine, app, host } = setup()
  const append = vi.spyOn(host, 'appendChild')
  vi.mocked(app.init).mockRejectedValueOnce(new Error('no renderer'))
  await expect(engine.init()).rejects.toThrow('no renderer')
  engine.destroy()
  expect(app.destroy).not.toHaveBeenCalled()
  expect(app.stage.destroyed).toBe(true)
  expect(append).not.toHaveBeenCalled()
  expect(remove).toHaveBeenCalledWith('change', expect.any(Function))
})

it('首帧网格初始化失败会撤销窗口和宿主事件、帧回调、维护任务和已挂载的画布', async () => {
  const { engine, app, host, scheduler, tick, grid } = setup()
  const append = vi.spyOn(host, 'appendChild')
  const add = vi.spyOn(window, 'addEventListener')
  const remove = vi.spyOn(window, 'removeEventListener')
  vi.mocked(grid.update).mockImplementationOnce(() => {
    throw new Error('grid unavailable')
  })
  await expect(engine.init()).rejects.toThrow('grid unavailable')
  expect(append).toHaveBeenCalledOnce()
  expect(app.destroy).toHaveBeenCalledExactlyOnceWith(
    { removeView: true, releaseGlobalResources: false },
    { children: true },
  )
  for (const [type, fn] of add.mock.calls) {
    expect(remove.mock.calls.some(([event, handler]) => event === type && handler === fn)).toBe(
      true,
    )
  }
  const render = vi.spyOn(app, 'render')
  tick(1100)
  expect(render).not.toHaveBeenCalled()
  host.dispatchEvent(pointerEvent('pointerdown', { clientX: 110, clientY: 110 }))
  expect(host.captured.size).toBe(0)
  expect(scheduler.cancel).toHaveBeenCalledOnce()
  engine.destroy()
  expect(app.destroy).toHaveBeenCalledOnce()
})

it('双击事件绑定失败时撤销先前注册的快捷键与文档订阅', async () => {
  const { engine, doc, target, host } = setup()
  const subscribe = host.addEventListener.bind(host)
  vi.spyOn(host, 'addEventListener').mockImplementation((type, handler, options) => {
    if (type === 'dblclick') throw new Error('host unavailable')
    subscribe(type, handler, options)
  })
  const remove = vi.spyOn(window, 'removeEventListener')
  await expect(engine.init()).rejects.toThrow('host unavailable')
  expect(remove).toHaveBeenCalledWith('paste', expect.any(Function))
  updateElement(doc, target, { x: 10000 })
  doc.flush()
  expect(engine.scene.rect(target)?.x).toBe(600)
})

it('初始化未完成时销毁，不再挂载或创建定时任务', async () => {
  const { engine, app, host, scheduler } = setup()
  const append = vi.spyOn(host, 'appendChild')
  const init = engine.init()
  engine.destroy()
  await init
  expect(app.destroy).toHaveBeenCalledOnce()
  expect(append).not.toHaveBeenCalled()
  expect(scheduler.repeat).not.toHaveBeenCalled()
})
