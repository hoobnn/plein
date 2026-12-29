import { bringToFront, createElement, deleteElements, moveElements, setParent } from '@plein/doc'
import { box, openDoc, syncPeer } from '@plein/doc/testing'
import { describe, expect, it } from 'vite-plus/test'
import { mapRect, resizeBox, snapMove } from './geometry'
import { Scene } from './scene'

function setup() {
  const doc = openDoc()
  const scene = new Scene(doc)
  const sync = () => {
    let update = null as ReturnType<Scene['apply']> | null
    const off = doc.subscribe((c) => {
      update = scene.apply(c)
    })
    doc.flush()
    off()
    return update
  }
  return { doc, scene, sync }
}

describe('Scene', () => {
  it('并发归组与删除后，撤销恢复父级时重算存活子项的命中和父子关系', () => {
    const { doc, scene, sync } = setup()
    const frame = createElement(doc, box({ kind: 'frame', x: 700, y: 400, w: 400, h: 300 }))
    const child = createElement(doc, box({ x: 740, y: 460 }))
    sync()
    const peer = openDoc()
    syncPeer(doc.ydoc, peer.ydoc)
    doc.undo.clear()
    deleteElements(doc, [frame])
    setParent(peer, [child], frame)
    syncPeer(peer.ydoc, doc.ydoc)
    sync()
    expect(scene.parent(child)).toBeNull()
    expect(scene.hitTest(50, 70)).toBe(child)
    doc.undo.undo()
    sync()
    expect(scene.children(frame)).toEqual([child])
    expect(scene.rect(child)).toEqual(new Scene(doc).rect(child))
    expect(scene.hitTest(750, 470)).toBe(child)
    expect(scene.hitTest(50, 70)).toBeNull()
    peer.destroy()
    peer.ydoc.destroy()
    doc.destroy()
    doc.ydoc.destroy()
  })

  it('父链成环和解环后，未直接更改的后代与重建场景一致', () => {
    const { doc, scene, sync } = setup()
    const a = createElement(doc, box({ kind: 'frame', x: 100 }))
    const b = createElement(doc, box({ kind: 'frame', parentId: a, x: 100 }))
    const c = createElement(doc, box({ parentId: b, x: 10 }))
    sync()
    for (const parent of [b, null]) {
      doc.mutable(a)!.set('parentId', parent)
      sync()
      const rebuilt = new Scene(doc)
      for (const id of [a, b, c]) {
        expect(scene.parent(id)).toBe(rebuilt.parent(id))
        expect(scene.rect(id)).toEqual(rebuilt.rect(id))
      }
    }
  })

  it('内容和 z 序更新保留自身与后代的几何对象，仍通知内容重画', () => {
    const { doc, scene, sync } = setup()
    const frame = createElement(doc, box({ kind: 'frame', w: 500, h: 500 }))
    const child = createElement(doc, box({ parentId: frame, x: 10, y: 20 }))
    sync()
    const beforeFrame = scene.rect(frame)
    const beforeChild = scene.rect(child)
    doc.mutable(frame)!.set('name', '新场景')
    const update = sync()
    expect(update?.changed.has(frame)).toBe(true)
    expect(scene.rect(frame)).toBe(beforeFrame)
    expect(scene.rect(child)).toBe(beforeChild)
    bringToFront(doc, [child])
    sync()
    expect(scene.rect(child)).toBe(beforeChild)
    expect(scene.hitTest(20, 30)).toBe(child)
  })

  it('同一批父子几何变化只按最终局部位置计算，预览清除仍正确', () => {
    const { doc, scene, sync } = setup()
    const frame = createElement(doc, box({ kind: 'frame', w: 500, h: 500 }))
    const child = createElement(doc, box({ parentId: frame, x: 10, y: 20 }))
    sync()
    scene.setTransient(new Map([[frame, { x: 200 }]]))
    doc.mutable(frame)!.set('x', 100)
    doc.mutable(child)!.set('x', 30)
    sync()
    expect(scene.rect(child)?.x).toBe(230)
    scene.clearTransient()
    expect(scene.rect(child)?.x).toBe(130)
    setParent(doc, [child], null)
    sync()
    expect(scene.parent(child)).toBeNull()
    expect(scene.query(scene.rect(child)!)).toContain(child)
  })

  it('子元素世界坐标随父元素移动，R-tree 同步更新', () => {
    const { doc, scene, sync } = setup()
    const frame = createElement(doc, box({ kind: 'frame', w: 500, h: 500 }))
    const child = createElement(doc, box({ x: 50, y: 50 }))
    setParent(doc, [child], frame)
    sync()
    expect(scene.parent(child)).toBe(frame)

    moveElements(doc, [frame], 1000, 0)
    sync()
    expect(scene.rect(child)).toMatchObject({ x: 1050, y: 50 })
    expect(scene.query({ x: 1040, y: 40, w: 20, h: 20 })).toContain(child)
    expect(scene.query({ x: 40, y: 40, w: 20, h: 20 })).toEqual([])
  })

  it('命中测试取最上层，z 序变化后重排', () => {
    const { doc, scene, sync } = setup()
    const a = createElement(doc, box())
    const b = createElement(doc, box({ x: 50 }))
    sync()
    expect(scene.hitTest(75, 50)).toBe(b)
    bringToFront(doc, [a])
    const u = sync()
    expect(u?.structure).toBe(true)
    expect(scene.hitTest(75, 50)).toBe(a)
    expect(scene.children(null)).toEqual([b, a])
  })

  it('父元素被删时子元素一并移除', () => {
    const { doc, scene, sync } = setup()
    const frame = createElement(doc, box({ kind: 'frame', w: 500, h: 500 }))
    const child = createElement(doc, box({ parentId: frame }))
    sync()
    deleteElements(doc, [frame])
    const u = sync()
    expect([...(u?.removed ?? [])].sort()).toEqual([child, frame].sort())
    expect(scene.size).toBe(0)
  })

  it('预览几何覆盖文档几何，并级联到子元素', () => {
    const { doc, scene, sync } = setup()
    const frame = createElement(doc, box({ kind: 'frame', w: 500, h: 500 }))
    const child = createElement(doc, box({ parentId: frame, x: 10, y: 10 }))
    sync()
    scene.setTransient(new Map([[frame, { x: 200 }]]))
    expect(scene.rect(child)).toMatchObject({ x: 210, y: 10 })
    expect(doc.get(frame)!.x).toBe(0)
    scene.clearTransient()
    expect(scene.rect(child)).toMatchObject({ x: 10 })
  })
})

describe('几何', () => {
  it('角手柄缩放与等比', () => {
    const b = { x: 0, y: 0, w: 200, h: 100 }
    expect(resizeBox(b, 'se', 100, 0)).toEqual({ x: 0, y: 0, w: 300, h: 100 })
    expect(resizeBox(b, 'se', 100, 0, true)).toEqual({ x: 0, y: 0, w: 300, h: 150 })
    expect(resizeBox(b, 'nw', 50, 50)).toEqual({ x: 50, y: 50, w: 150, h: 50 })
    // 拖过对边时夹在最小尺寸
    expect(resizeBox(b, 'e', -500, 0).w).toBe(8)
  })

  it('边手柄等比：按该边比例，另一方向居中', () => {
    const b = { x: 0, y: 0, w: 200, h: 100 }
    expect(resizeBox(b, 'e', 100, 0, true)).toEqual({ x: 0, y: -25, w: 300, h: 150 })
    expect(resizeBox(b, 's', 0, 50, true)).toEqual({ x: -50, y: 0, w: 300, h: 150 })
  })

  it('多选缩放按包围盒线性映射', () => {
    const from = { x: 0, y: 0, w: 100, h: 100 }
    const to = { x: 0, y: 0, w: 200, h: 200 }
    expect(mapRect({ x: 50, y: 50, w: 50, h: 50 }, from, to)).toEqual({
      x: 100,
      y: 100,
      w: 100,
      h: 100,
    })
  })

  it('吸附到最近的边或中线并给出参考线', () => {
    const moving = { x: 103, y: 500, w: 50, h: 50 }
    const target = { x: 0, y: 0, w: 100, h: 100 }
    const r = snapMove(moving, [target], 6)
    expect(r.dx).toBe(-3)
    expect(r.dy).toBe(0)
    expect(r.guides).toEqual([{ axis: 'x', at: 100, from: 0, to: 550 }])
  })

  it('纵向吸附取最近的线，超出阈值不吸', () => {
    const near = { x: 0, y: 0, w: 100, h: 100 }
    const nearer = { x: 0, y: 206, w: 100, h: 100 }
    const moving = { x: 500, y: 104, w: 50, h: 100 }
    const r = snapMove(moving, [near, nearer], 6)
    expect(r).toMatchObject({ dx: 0, dy: 2 })
    expect(r.guides).toEqual([{ axis: 'y', at: 206, from: 0, to: 550 }])
    expect(snapMove({ ...moving, y: 107 }, [near], 6)).toEqual({ dx: 0, dy: 0, guides: [] })
  })
})
