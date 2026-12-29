import { createElement, createElements, groupElements, ungroupElements } from '@plein/doc'
import { box, node, openDoc } from '@plein/doc/testing'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { initEngine, pointerEvent } from './testing'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

it('多选吸附只逐个查看候选的父链，不与每个移动元素配对', async () => {
  const doc = openDoc()
  const ids = createElements(
    doc,
    Array.from({ length: 400 }, (_, i) => box({ x: (i % 20) * 120, y: Math.floor(i / 20) * 100 })),
  )
  doc.flush()
  const { engine, host, cleanup } = await initEngine(doc)
  cleanups.push(() => doc.destroy(), cleanup)
  engine.zoomToFit()
  engine.selection.set(ids.filter((_, i) => i % 20 < 10))
  const pair = vi.spyOn(engine.scene, 'isAncestor')
  const parent = vi.spyOn(engine.scene, 'parent')
  const { x, y } = engine.camera.worldToScreen(50, 40)
  host.dispatchEvent(pointerEvent('pointerdown', { clientX: x, clientY: y }))
  host.dispatchEvent(pointerEvent('pointermove', { clientX: x + 8, clientY: y + 8 }))
  expect(engine.scene.hasTransient()).toBe(true)
  expect(pair.mock.calls.length + parent.mock.calls.length).toBeLessThan(ids.length * 4)
  host.dispatchEvent(pointerEvent('pointercancel'))
})

it('拖动组框时，吸附和归组都忽略随动的嵌套组', async () => {
  const doc = openDoc()
  const frame = createElement(doc, box({ kind: 'frame', x: 100, y: 100, w: 300, h: 300 }))
  const nested = createElement(
    doc,
    box({ kind: 'frame', parentId: frame, x: 5, y: 4, w: 280, h: 280 }),
  )
  doc.flush()
  const { engine, host, cleanup } = await initEngine(doc)
  cleanups.push(() => doc.destroy(), cleanup)
  engine.selection.set([frame])
  host.dispatchEvent(pointerEvent('pointerdown', { clientX: 103, clientY: 180 }))
  host.dispatchEvent(pointerEvent('pointermove', { clientX: 107, clientY: 185 }))
  host.dispatchEvent(pointerEvent('pointerup', { clientX: 107, clientY: 185 }))
  expect(doc.get(frame)).toMatchObject({ parentId: null, x: 104, y: 105 })
  expect(doc.get(nested)).toMatchObject({ parentId: frame, x: 5, y: 4 })
})

it.each(['move', 'ungroup', 'lock'] as const)(
  '拖动子节点时外部 %s 父分组，预览取消并保持最新世界坐标',
  async (change) => {
    const { doc, engine, host, first } = await setup()
    const frame = groupElements(doc, [first])!
    doc.flush()
    const before = doc.worldRect(first)!
    const at = engine.camera.worldToScreen(before.x + before.w / 2, before.y + before.h / 2)
    host.dispatchEvent(pointerEvent('pointerdown', { clientX: at.x, clientY: at.y }))
    host.dispatchEvent(pointerEvent('pointermove', { clientX: at.x + 80, clientY: at.y - 40 }))
    expect(engine.scene.rect(first)).not.toEqual(before)
    doc.ydoc.transact(() => {
      if (change === 'ungroup') ungroupElements(doc, frame)
      else
        doc.mutable(frame)!.set(change === 'move' ? 'x' : 'locked', change === 'move' ? 777 : true)
    }, 'external-parent-change')
    const latest = doc.worldRect(first)
    doc.flush()
    const undoDepth = doc.undo.undoStack.length
    expect(engine.scene.rect(first)).toEqual(latest)
    host.dispatchEvent(pointerEvent('pointermove', { clientX: at.x + 120, clientY: at.y - 80 }))
    host.dispatchEvent(pointerEvent('pointerup', { clientX: at.x + 120, clientY: at.y - 80 }))
    expect(doc.worldRect(first)).toEqual(latest)
    expect(engine.scene.rect(first)).toEqual(latest)
    expect(doc.undo.undoStack).toHaveLength(undoDepth)
  },
)

async function setup() {
  const doc = openDoc()
  const first = createElement(doc, node({ x: 400, y: 200 }))
  const other = createElement(doc, node({ x: 700, y: 200 }))
  doc.flush()
  doc.undo.clear()
  const { engine, host, cleanup } = await initEngine(doc)
  cleanups.push(() => doc.destroy(), cleanup)
  engine.zoomToFit([first, other])
  engine.selection.set([first])
  return { doc, engine, host, first }
}

describe('拖动松手前的外部修改校验', () => {
  it.each([
    ['x', 777],
    ['locked', true],
  ] as const)('同一事件中外部修改 %s 后松手，不等待下一帧也不能写回旧预览', async (key, value) => {
    const { doc, engine, host, first } = await setup()
    const before = doc.worldRect(first)!
    const at = engine.camera.worldToScreen(before.x + before.w / 2, before.y + before.h / 2)
    host.dispatchEvent(pointerEvent('pointerdown', { clientX: at.x, clientY: at.y }))
    for (const step of [1, 2, 3, 4])
      host.dispatchEvent(
        pointerEvent('pointermove', { clientX: at.x + 17.5 * step, clientY: at.y - 15 * step }),
      )
    // 预览已移动，文档仍在原位
    expect(engine.scene.rect(first)).not.toEqual(before)
    expect(doc.worldRect(first)).toEqual(before)
    const undoDepth = doc.undo.undoStack.length
    // 外部写入与松手在同一个任务里，期间没有帧去派发变更
    doc.ydoc.transact(() => doc.mutable(first)!.set(key, value), 'external-race')
    host.dispatchEvent(pointerEvent('pointerup', { clientX: 900, clientY: 400 }))
    expect(doc.worldRect(first)).toEqual(key === 'x' ? { ...before, x: 777 } : before)
    expect(doc.get(first)!.locked).toBe(key === 'locked')
    expect(doc.undo.undoStack).toHaveLength(undoDepth)
    expect(engine.scene.rect(first)).toEqual(doc.worldRect(first))
  })
})
