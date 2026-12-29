import type { Engine } from '@plein/canvas-core'
import { orderedGroupShots, shotGroupOf } from '@plein/doc'
import { clipOverlay } from './occlusion'

/** 序号角标离图片左上角的距离（世界坐标） */
const INSET = 8

/**
 * 分镜组的序号角标：组里每张图左上角一个编号，跟着相机缩放（和节点标题一样在世界坐标里）。
 * 只给视口里的图片建 DOM，低细节时全部隐藏。
 */
export class ShotBadges {
  private badges = new Map<string, { node: HTMLSpanElement; w: number; h: number }>()
  /** 视口和几何预览不改变编号；文档内容刷新后再按需推导。 */
  private orders = new Map<string, Map<string, number>>()
  private parentByShot = new Map<string, string>()
  private off: Array<() => void> = []

  constructor(
    private engine: Engine,
    private root: HTMLElement,
  ) {
    this.off.push(
      engine.doc.subscribe(({ elements }) => {
        // 只标记旧、新组失效，DOM 留到视图帧一起更新。
        for (const id of elements) {
          this.invalidate(id)
          const previous = this.parentByShot.get(id)
          if (previous) this.invalidate(previous)
          const parent = engine.scene.parent(id)
          if (parent) this.invalidate(parent)
        }
      }),
      engine.onViewChange(() => this.sync()),
    )
    this.sync()
  }

  private invalidate(parent: string) {
    const order = this.orders.get(parent)
    if (!order) return
    for (const id of order.keys()) this.parentByShot.delete(id)
    this.orders.delete(parent)
  }

  sync() {
    const { engine } = this
    const want = new Map<string, number>()
    const visibleGroups = new Set<string>()
    if (engine.highDetail) {
      for (const id of engine.visibleIds) {
        const parent = engine.scene.parent(id)
        if (!parent) continue
        visibleGroups.add(parent)
        let order = this.orders.get(parent)
        if (!order) {
          const group = shotGroupOf(engine.doc.get(parent))
          order = new Map()
          if (group) {
            const children = engine.scene
              .children(parent)
              .map((child) => engine.scene.get(child))
              .filter((el) => !!el)
            for (const [i, el] of orderedGroupShots(group, children).entries()) {
              order.set(el.id, i + 1)
              this.parentByShot.set(el.id, parent)
            }
          }
          this.orders.set(parent, order)
        }
        const n = order.get(id)
        if (n) want.set(id, n)
      }
    }
    for (const parent of this.orders.keys()) if (!visibleGroups.has(parent)) this.invalidate(parent)
    for (const [id, { node }] of this.badges) {
      if (want.has(id)) continue
      node.remove()
      this.badges.delete(id)
    }
    for (const [id, n] of want) {
      const rect = engine.scene.rect(id)
      if (!rect) continue
      let badge = this.badges.get(id)
      if (!badge) {
        const node = document.createElement('span')
        node.className = 'plein-shot-badge'
        node.dataset.shotBadge = id
        this.root.appendChild(node)
        badge = { node, w: 0, h: 0 }
        this.badges.set(id, badge)
      }
      const { node } = badge
      const text = String(n)
      if (node.textContent !== text) {
        node.textContent = text
        badge.w = 0
      }
      // 角标尺寸只随编号变，量一次就够，平移时不再读布局
      if (!badge.w) {
        badge.w = node.offsetWidth
        badge.h = node.offsetHeight
      }
      node.style.transform = `translate(${rect.x + INSET}px, ${rect.y + INSET}px)`
      clipOverlay(node, engine.scene, id, {
        x: rect.x + INSET,
        y: rect.y + INSET,
        w: badge.w,
        h: badge.h,
      })
    }
  }

  destroy() {
    for (const off of this.off) off()
    for (const { node } of this.badges.values()) node.remove()
    this.badges.clear()
    this.orders.clear()
    this.parentByShot.clear()
  }
}
