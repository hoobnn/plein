import { connect, createElement, type PleinDoc } from '@plein/doc'
import { node, openDoc } from '@plein/doc/testing'
import type { Graphics } from 'pixi.js'
import { expect, it, vi } from 'vite-plus/test'
import { Camera } from './camera'
import { EdgeLayer } from './edges'
import { Scene } from './scene'
import { Selection } from './selection'

function setup(xs: number[]) {
  const doc: PleinDoc = openDoc()
  const ids = xs.map((x) => createElement(doc, node({ x, y: 0, w: 100, h: 100 })))
  const link = (from: number, to: number) => {
    const out = doc.get(ids[from]!)!.ports!.outputs[0]!.id
    const input = doc.get(ids[to]!)!.ports!.inputs[0]!.id
    connect(doc, [ids[from]!, out], [ids[to]!, input])
  }
  for (let i = 1; i < ids.length; i++) link(i - 1, i)
  doc.flush()
  const scene = new Scene(doc)
  const camera = new Camera()
  camera.setViewport(1000, 800)
  const layer = new EdgeLayer(scene, camera, new Selection())
  doc.subscribe((change) => layer.docChanged(change, scene.apply(change)))
  layer.update()
  const redraws = {
    still: vi.spyOn(layer.edges, 'clear'),
    moving: vi.spyOn(layer.moving, 'clear'),
  }
  /** 返回这一次更新里两层各重画了几次 */
  const update = () => {
    redraws.still.mockClear()
    redraws.moving.mockClear()
    layer.update()
    return [redraws.still.mock.calls.length, redraws.moving.mock.calls.length]
  }
  return { doc, ids, scene, camera, layer, update }
}

const drawn = (g: Graphics) => g.context.instructions.length

it('新线和改连预览移动只重画端口层，原连线只在拾起、放回时重画', () => {
  const { doc, layer, ids, update } = setup([0, 200, 50_000, 50_200])
  const from = layer.port(ids[0]!, 'out', 'out')!
  const picked = [...doc.edges()][0]!.id
  const all = drawn(layer.edges)
  const scan = vi.spyOn(doc, 'edges')
  const preview = { from, x: 180, y: 300, target: null, picked: null }
  for (let x = 150; x < 160; x++) {
    layer.setPreview({ ...preview, x })
    expect(update()).toEqual([0, 0])
    expect(drawn(layer.ports)).toBeGreaterThan(0)
  }
  expect(scan).not.toHaveBeenCalled()
  layer.setPreview({ ...preview, picked })
  expect(update()[0]).toBe(1)
  expect(drawn(layer.edges)).toBeLessThan(all)
  layer.setPreview({ ...preview, picked, x: 220 })
  expect(update()[0]).toBe(0)
  layer.setPreview(null)
  expect(update()[0]).toBe(1)
  expect(drawn(layer.edges)).toBe(all)
})

it('改参数和进度不重画连线，运行状态、位置和连线变化才重画', () => {
  const { doc, ids, update } = setup([0, 200, 400])
  doc.mutable(ids[1]!)!.set('name', '改名')
  doc.flush()
  expect(update()).toEqual([0, 0])

  doc.mutable(ids[1]!)!.set('run', { status: 'running', progress: 0.1 })
  doc.flush()
  expect(update()[0]).toBe(1)
  doc.mutable(ids[1]!)!.set('run', { status: 'running', progress: 0.2 })
  doc.flush()
  expect(update()[0]).toBe(0)

  doc.mutable(ids[1]!)!.set('x', 250)
  doc.flush()
  expect(update()[0]).toBe(1)
  doc.edgeMap.delete([...doc.edges()][0]!.id)
  doc.flush()
  expect(update()[0]).toBe(1)
})

it('拖动时只重画连着被拖元素的线，松手后并回静态层', () => {
  const { ids, scene, layer, update } = setup([0, 200, 400, 600])
  const drag = (x: number) => {
    scene.setTransient(new Map([[ids[0]!, { x }]]))
    layer.transientChanged()
  }
  const all = drawn(layer.edges)
  drag(10)
  expect(update()).toEqual([1, 1])
  expect(drawn(layer.moving)).toBeGreaterThan(0)
  expect(drawn(layer.edges)).toBeLessThan(all)
  drag(20)
  expect(update()).toEqual([0, 1])

  scene.clearTransient()
  layer.transientChanged()
  expect(update()).toEqual([1, 1])
  expect(layer.moving.visible).toBe(false)
  expect(drawn(layer.edges)).toBe(all)
})

it('远离视口的连线不画，视口移出已画范围后补画', () => {
  const { camera, layer, update } = setup([0, 200, 50_000, 50_200])
  // 第三条线整条都在远处
  const near = drawn(layer.edges)
  camera.panBy(-300, 0)
  layer.cameraMoved()
  expect(update()[0]).toBe(0)
  camera.panBy(-49_700, 0)
  layer.cameraMoved()
  expect(update()[0]).toBe(1)
  expect(drawn(layer.edges)).toBe(near)
})
