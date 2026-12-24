import { AUTO_SIZE_KINDS, type Rect } from '@plein/doc'
import { Graphics } from 'pixi.js'
import type { Camera } from './camera'
import { type Guide, HANDLES, type Handle, handlePosition, union } from './geometry'
import type { Scene } from './scene'
import type { Selection } from './selection'
import { theme } from './theme'

const CORNERS: readonly Handle[] = ['nw', 'ne', 'se', 'sw']

/** 手柄边长（屏幕像素） */
export const HANDLE_PX = 8

/**
 * 选择叠加层：选中描边、包围盒与缩放手柄、框选矩形、吸附参考线。
 * 线宽和手柄大小按缩放反算，屏幕上保持恒定。
 */
export class SelectionOverlay {
  readonly graphics = new Graphics()
  private marquee: Rect | null = null
  private guides: Guide[] = []
  /** 松手后会收进去的分组 */
  private dropFrames: readonly string[] = []
  private dirty = true

  constructor(
    private scene: Scene,
    private selection: Selection,
    private camera: Camera,
  ) {
    this.graphics.zIndex = 2
  }

  markDirty() {
    this.dirty = true
  }

  setMarquee(r: Rect | null) {
    this.marquee = r
    this.dirty = true
  }

  setGuides(g: Guide[]) {
    if (g.length === 0 && this.guides.length === 0) return
    this.guides = g
    this.dirty = true
  }

  setDropFrames(ids: readonly string[]) {
    if (ids.join() === this.dropFrames.join()) return
    this.dropFrames = ids
    this.dirty = true
  }

  /** 选中元素的世界包围盒 */
  selectionBox(): Rect | null {
    return union(
      this.selection
        .values()
        .map((id) => this.scene.rect(id))
        .filter((r): r is Rect => !!r),
    )
  }

  /** 需要时重画；返回是否改了图形 */
  update(): boolean {
    if (!this.dirty) return false
    this.dirty = false
    const px = 1 / this.camera.zoom
    const g = this.graphics.clear()

    const ids = this.selection.values()
    for (const id of ids) {
      const r = this.scene.rect(id)
      // 贴合卡片圆角
      if (r) g.roundRect(r.x, r.y, r.w, r.h, this.scene.get(id)?.kind === 'frame' ? 20 : 16)
    }
    if (ids.length > 0) g.stroke({ color: theme.accent, width: 1.5 * px })

    const box = this.selectionBox()
    if (box && this.showHandles()) {
      if (ids.length > 1)
        g.rect(box.x, box.y, box.w, box.h).stroke({ color: theme.accent, alpha: 0.6, width: px })
      const s = HANDLE_PX * px
      for (const h of this.handles()) {
        const p = handlePosition(box, h)
        g.rect(p.x - s / 2, p.y - s / 2, s, s)
      }
      g.fill({ color: theme.knob }).stroke({ color: theme.accent, width: 1.5 * px })
    }

    for (const id of this.dropFrames) {
      const r = this.scene.rect(id)
      if (r)
        g.roundRect(r.x, r.y, r.w, r.h, 20)
          .fill({ color: theme.accent, alpha: 0.06 })
          .stroke({ color: theme.accent, width: 2 * px })
    }

    if (this.marquee) {
      const m = this.marquee
      g.rect(m.x, m.y, m.w, m.h)
        .fill({ color: theme.accent, alpha: 0.08 })
        .stroke({ color: theme.accent, alpha: 0.8, width: px })
    }

    for (const guide of this.guides) {
      if (guide.axis === 'x') g.moveTo(guide.at, guide.from).lineTo(guide.at, guide.to)
      else g.moveTo(guide.from, guide.at).lineTo(guide.to, guide.at)
    }
    if (this.guides.length > 0) g.stroke({ color: theme.guide, width: px })
    return true
  }

  /** 单选节点只留四角手柄：边中点留给端口 */
  handles(): readonly Handle[] {
    const ids = this.selection.values()
    if (ids.length === 1 && this.scene.get(ids[0]!)?.kind === 'node') return CORNERS
    return HANDLES
  }

  /** 选中项全部锁定，或含有尺寸自适应的素材元素时不显示手柄 */
  showHandles() {
    if (this.scene.doc.readOnly) return false
    const els = this.selection.values().map((id) => this.scene.get(id))
    return (
      els.some((el) => el?.locked === false) &&
      !els.some((el) => el && !el.locked && AUTO_SIZE_KINDS.has(el.kind))
    )
  }

  destroy() {
    this.graphics.destroy()
  }
}
