import { createElement, type PleinDoc, type Rect } from '@plein/doc'
import { box, node, openDoc } from '@plein/doc/testing'
import { afterEach, describe, expect, it } from 'vite-plus/test'
import type { Engine } from './engine'
import { contains } from './geometry'
import { initEngine, pointerEvent } from './testing'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

async function setup(build: (doc: PleinDoc) => void = () => {}) {
  const doc = openDoc()
  build(doc)
  doc.flush()
  const fixture = await initEngine(doc)
  cleanups.push(() => doc.destroy(), fixture.cleanup)
  return { doc, ...fixture }
}

const view = ({ camera }: Engine) => ({ x: camera.x, y: camera.y, zoom: camera.zoom })
const flying = (engine: Engine) => !!(engine as unknown as { flight: unknown }).flight
const inView = (engine: Engine, r: Rect) => contains(engine.camera.viewRect, r)

it('缩小组框后适应画布和小地图仍涵盖组框外的后代，定位指定元素不受影响', async () => {
  const { engine, doc, host } = await setup()
  const frame = createElement(doc, box({ kind: 'frame', w: 3000, h: 500 }))
  const nested = createElement(doc, box({ kind: 'frame', x: 100, parentId: frame }))
  const child = createElement(doc, box({ parentId: nested, x: 2600, y: 200 }))
  engine.zoomToFit()
  engine.selection.set([frame])
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
    const at = engine.camera.worldToScreen(type === 'pointerdown' ? 3000 : 300, 500)
    host.dispatchEvent(pointerEvent(type, { clientX: at.x, clientY: at.y }))
  }
  expect(doc.get(frame)!.w).toBeCloseTo(300)
  expect(doc.worldRect(child)!.x).toBe(2700)
  engine.zoomToFit([frame])
  expect(inView(engine, doc.worldRect(child)!)).toBe(false)
  engine.zoomToFit()
  expect(engine.contentBounds()).toEqual({ x: 0, y: 0, w: 2800, h: 500 })
  for (const id of [frame, nested, child]) expect(inView(engine, doc.worldRect(id)!)).toBe(true)
})

describe('平滑定位被其他镜头命令接管', () => {
  const actions: Array<[string, (engine: Engine, latest: string) => void]> = [
    ['fit', (engine, latest) => engine.zoomToFit([latest])],
    ['zoom', (engine) => engine.zoomTo(0.5)],
    [
      'center',
      (engine, latest) => {
        const r = engine.doc.worldRect(latest)!
        engine.camera.centerOn(r.x + r.w / 2, r.y + r.h / 2)
      },
    ],
  ]

  it.each(actions)('平滑定位中 %s 立即接管镜头，旧动画后续帧不再拉回', async (name, act) => {
    let ids = { home: '', far: '', latest: '' }
    const { engine, tick } = await setup((doc) => {
      ids = {
        home: createElement(doc, node({ x: 0, y: 0 })),
        far: createElement(doc, node({ x: 4000, y: -2500 })),
        latest: createElement(doc, node({ x: -3000, y: 2000 })),
      }
    })
    engine.zoomToFit([ids.home])
    engine.flyTo([ids.far])
    // 先走一帧，确认动画自身推动的镜头变化不会把自己取消
    tick(1100)
    expect(flying(engine)).toBe(true)
    const before = view(engine)
    act(engine, ids.latest)
    expect(flying(engine)).toBe(false)
    const expected = view(engine)
    expect(expected).not.toEqual(before)
    // 越过 560ms 动画时长的多帧，镜头保持接管后的位置
    for (const at of [1300, 1700, 2400]) {
      tick(at)
      expect(view(engine)).toEqual(expected)
    }
    if (name === 'zoom') expect(engine.camera.zoom).toBe(0.5)
    else expect(inView(engine, engine.doc.worldRect(ids.latest)!)).toBe(true)
    expect(inView(engine, engine.doc.worldRect(ids.far)!)).toBe(false)
  })
})

describe('新建元素尚未派发变更时立即定位', () => {
  const actions: Array<[string, (engine: Engine, id: string) => void]> = [
    ['zoomToFit', (engine, id) => engine.zoomToFit([id])],
    ['flyTo', (engine, id) => engine.flyTo([id])],
  ]

  it.each(actions)('新建节点后立即 %s 可定位尚未逐帧提交的元素', async (_name, act) => {
    const { doc, engine, tick } = await setup((doc) => {
      createElement(doc, node({ x: 0, y: 0 }))
    })
    engine.zoomToFit()
    const id = createElement(doc, node({ x: -3000, y: -2000 }))
    // 变更仍在等待逐帧派发，场景里还没有它
    expect(engine.scene.rect(id)).toBeUndefined()
    act(engine, id)
    tick(1000 + 600)
    expect(flying(engine)).toBe(false)
    expect(engine.scene.rect(id)).toEqual(doc.worldRect(id))
    expect(inView(engine, doc.worldRect(id)!)).toBe(true)
  })
})

it('连续平滑定位取最后目标，滚轮和中键在首帧之前立即接管', async () => {
  let ids: string[] = []
  const { engine, tick, host } = await setup((doc) => {
    ids = [0, 4000, -3000].map((x) => createElement(doc, node({ x, y: x / 2 })))
  })
  engine.flyTo([ids[1]!])
  engine.flyTo([ids[2]!])
  tick(1700)
  expect(inView(engine, engine.doc.worldRect(ids[2]!)!)).toBe(true)
  for (const type of ['wheel', 'pointerdown']) {
    engine.flyTo([ids[1]!])
    const event = new Event(type, { cancelable: true })
    for (const [key, value] of Object.entries({
      button: 1,
      pointerId: 1,
      clientX: 100,
      clientY: 100,
      deltaX: 0,
      deltaY: 160,
      deltaMode: 0,
    }))
      Object.defineProperty(event, key, { value })
    host.dispatchEvent(event)
    const manual = view(engine)
    tick(2500)
    expect(flying(engine)).toBe(false)
    expect(view(engine)).toEqual(manual)
    const cancel = new Event('pointercancel')
    Object.defineProperty(cancel, 'pointerId', { value: 1 })
    host.dispatchEvent(cancel)
  }
})

describe('相机平滑平移（glideBy）', () => {
  it('缩放不变地走到目标，途中报告剩余距离，到达后清零', async () => {
    const { engine, tick } = await setup()
    const start = view(engine)
    engine.glideBy(-120, 60)
    tick(1000 + 50)
    const mid = engine.glideRemaining
    expect(Math.abs(mid.x)).toBeGreaterThan(0)
    expect(Math.abs(mid.x)).toBeLessThan(120)
    tick(1000 + 400)
    expect(engine.glideRemaining).toEqual({ x: 0, y: 0 })
    expect(view(engine)).toEqual({ x: start.x - 120, y: start.y + 60, zoom: start.zoom })
  })
  it('用户滚轮或按下指针立即接管，不再继续走向旧目标', async () => {
    const { engine, tick, host } = await setup()
    engine.glideBy(300, 0)
    tick(1000 + 60)
    host.dispatchEvent(new Event('wheel'))
    const manual = view(engine)
    tick(1000 + 600)
    expect(view(engine)).toEqual(manual)
    expect(engine.glideRemaining).toEqual({ x: 0, y: 0 })
  })
})
