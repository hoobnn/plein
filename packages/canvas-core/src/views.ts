import type { CanvasElement, Rect } from '@plein/doc'
import { Container } from 'pixi.js'
import type { ElementView, RenderContext, RendererRegistry } from './renderers'
import type { Scene, SceneUpdate } from './scene'

interface ViewNode {
  /** 按局部坐标定位，子元素挂在 kids 里随之移动 */
  root: Container
  kids: Container
  /** 元素自身的显示对象，首次进入视口时才创建 */
  body: ElementView | null
  /** 内容快照可因换主题失效，渲染器类型仍需保留到视图销毁。 */
  kind?: CanvasElement['kind']
  nodeType?: string
  inView: boolean
  /** 上次画 body 用的元素快照与尺寸：只是挪位置（拖动、平移父级）时不用重画 */
  drawn: { el: CanvasElement; key: string; w: number; h: number } | null
}

/** 元素除位置以外的内容：位置由容器承担，内容没变就不用重画 */
function contentKey({ x: _x, y: _y, z: _z, parentId: _p, ...rest }: CanvasElement) {
  return JSON.stringify(rest)
}

/** 视口外多渲染一圈（世界坐标会按缩放换算），平移时不闪 */
const CULL_MARGIN_PX = 200
/** 平移时余量还剩这么多就先不重新裁剪，免得每帧都有元素进出 */
const CULL_RESERVE_PX = 80
/** 停在同一批元素上允许的放大倍数，再大就要把视口外的元素收掉 */
const CULL_ZOOM_SLACK = 1.25
/** 低于这个缩放只画色块，不画文字等细节 */
const DETAIL_ZOOM = 0.3
export const OFFSCREEN_BODY_MS = 2000
export const OFFSCREEN_BODY_LIMIT = 256

/**
 * 元素显示树：容器嵌套与文档父子关系一致，同级按 z 排序。
 * 只有视口内的元素才创建并显示渲染内容。
 */
export class ElementViews {
  readonly layer = new Container({ sortableChildren: true })
  private nodes = new Map<string, ViewNode>()
  private visible = new Set<string>()
  private highDetail = true
  private zoom = 1
  private offscreen = new Map<string, number>()
  private resident = 0
  /** 上次裁剪用的范围与缩放 */
  private culled: { rect: Rect; zoom: number } | null = null
  private cleanupTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private scene: Scene,
    private registry: RendererRegistry,
    private ctx: RenderContext,
  ) {}

  /** 应用场景变更：增删节点、更新内容与位置、必要时重挂载排序 */
  sync(update: SceneUpdate) {
    for (const id of update.removed) this.remove(id)
    for (const id of update.changed) {
      if (!this.nodes.has(id)) this.nodes.set(id, this.createNode())
    }
    if (update.structure) this.restructure()
    this.refresh(update.changed)
  }

  /** 重新定位；内容或尺寸变了才重画（几何或内容变化后） */
  refresh(ids: Iterable<string>, force = false) {
    for (const id of ids) {
      const node = this.nodes.get(id)
      const local = this.scene.localRect(id)
      const el = this.scene.get(id)
      if (!node || !local || !el) continue
      node.root.position.set(local.x, local.y)
      if (!node.body) continue
      if (node.kind !== el.kind || node.nodeType !== el.nodeType) {
        this.destroyBody(node)
        this.offscreen.delete(id)
        if (node.inView) this.mountBody(node, el, local)
        continue
      }
      if (!node.inView) {
        if (force) node.drawn = null
        continue
      }
      const d = node.drawn
      if (!force && d && d.w === local.w && d.h === local.h) {
        // 文档快照按元素缓存，没变时是同一个对象；变了也可能只是挪了位置（拖完松手、协作者拖动）
        if (d.el === el) continue
        const key = contentKey(el)
        if (key === d.key) {
          d.el = el
          continue
        }
        node.drawn = { el, key, w: local.w, h: local.h }
      } else node.drawn = { el, key: contentKey(el), w: local.w, h: local.h }
      node.body.update({ ...el, ...local })
    }
  }

  /** 缩放变化较大或停下时调用：只有少数元素（Frame 标题）关心 */
  setZoom(zoom: number) {
    this.zoom = zoom
    for (const id of this.visible) this.nodes.get(id)?.body?.setZoom?.(zoom)
  }

  /** 全部重画（换主题后） */
  refreshAll() {
    this.refresh([...this.nodes.keys()], true)
  }

  /** 只有相机动过时，上次裁剪的结果还够不够用 */
  covers(view: Rect, zoom: number): boolean {
    const c = this.culled
    if (!c || zoom >= DETAIL_ZOOM !== this.highDetail || zoom > c.zoom * CULL_ZOOM_SLACK)
      return false
    const m = CULL_RESERVE_PX / zoom
    return (
      view.x - m >= c.rect.x &&
      view.y - m >= c.rect.y &&
      view.x + view.w + m <= c.rect.x + c.rect.w &&
      view.y + view.h + m <= c.rect.y + c.rect.h
    )
  }

  /**
   * 视口裁剪：只对进出视口的元素做增量切换。
   * 返回可见集合或细节层级是否变化。
   */
  cull(view: Rect, zoom: number): boolean {
    const high = zoom >= DETAIL_ZOOM
    const detailChanged = high !== this.highDetail
    let changed = detailChanged
    this.highDetail = high
    const m = CULL_MARGIN_PX / zoom
    const rect = { x: view.x - m, y: view.y - m, w: view.w + m * 2, h: view.h + m * 2 }
    this.culled = { rect, zoom }
    const next = new Set(this.scene.query(rect))
    for (const id of this.visible) {
      if (!next.has(id)) {
        this.setInView(id, false)
        changed = true
      }
    }
    for (const id of next) {
      if (!this.visible.has(id)) {
        this.setInView(id, true)
        changed = true
      } else if (detailChanged) this.nodes.get(id)?.body?.setDetail?.(high)
    }
    this.visible = next
    this.pruneOffscreen()
    return changed
  }

  get visibleCount() {
    return this.visible.size
  }

  /** 视口内（含边距）的元素 */
  get visibleIds(): ReadonlySet<string> {
    return this.visible
  }

  get isHighDetail() {
    return this.highDetail
  }

  get stats() {
    const previews = { total: 0, ready: 0, pending: 0, failed: 0 }
    for (const id of this.visible) {
      const status = this.nodes.get(id)?.body?.previewStatus?.()
      if (!status?.requested) continue
      previews.total++
      if (status.ready) previews.ready++
      if (status.pending) previews.pending++
      if (status.failed) previews.failed++
    }
    return {
      residentBodies: this.resident,
      visibleBodies: this.resident - this.offscreen.size,
      offscreenBodies: this.offscreen.size,
      previews,
    }
  }

  destroy() {
    clearTimeout(this.cleanupTimer)
    for (const n of this.nodes.values()) this.destroyBody(n)
    this.layer.destroy({ children: true })
    this.nodes.clear()
    this.visible.clear()
    this.offscreen.clear()
  }

  private createNode(): ViewNode {
    const root = new Container()
    const kids = new Container({ sortableChildren: true })
    root.addChild(kids)
    root.visible = false
    return { root, kids, body: null, inView: false, drawn: null }
  }

  private setInView(id: string, inView: boolean) {
    const node = this.nodes.get(id)
    if (!node) return
    node.inView = inView
    if (inView) this.offscreen.delete(id)
    else if (node.body) this.offscreen.set(id, Date.now())
    if (inView && !node.body) {
      const el = this.scene.get(id)
      const local = this.scene.localRect(id)
      if (el && local) this.mountBody(node, el, local)
    } else if (inView && node.body) {
      node.body.setDetail?.(this.highDetail)
      node.body.setZoom?.(this.zoom)
      this.refresh([id])
    }
    if (node.body) node.body.display.visible = inView
    this.updateVisibility(node)
  }

  private mountBody(node: ViewNode, el: CanvasElement, local: Rect) {
    node.body = this.registry.create(
      { ...el, ...local },
      { ...this.ctx, initialDetail: this.highDetail },
    )
    node.kind = el.kind
    node.nodeType = el.nodeType
    this.resident++
    node.drawn = { el, key: contentKey(el), w: local.w, h: local.h }
    node.body.setDetail?.(this.highDetail)
    node.body.setZoom?.(this.zoom)
    node.root.addChildAt(node.body.display, 0)
  }

  private destroyBody(node: ViewNode) {
    if (!node.body) return
    node.body.display.removeFromParent()
    node.body.destroy()
    node.body = null
    node.drawn = null
    this.resident--
  }

  private pruneOffscreen() {
    clearTimeout(this.cleanupTimer)
    this.cleanupTimer = undefined
    const now = Date.now()
    for (const [id, leftAt] of this.offscreen) {
      if (this.offscreen.size > OFFSCREEN_BODY_LIMIT || now - leftAt >= OFFSCREEN_BODY_MS) {
        const node = this.nodes.get(id)
        if (node) this.destroyBody(node)
        this.offscreen.delete(id)
      } else {
        this.cleanupTimer = setTimeout(
          () => this.pruneOffscreen(),
          Math.max(1, leftAt + OFFSCREEN_BODY_MS - now),
        )
        break
      }
    }
  }

  /** 叶子元素出视口时整个容器隐藏；有子元素的容器保留，子元素各自裁剪 */
  private updateVisibility(node: ViewNode) {
    node.root.visible = node.inView || node.kids.children.length > 0
  }

  private restructure() {
    const visit = (parent: string | null, container: Container) => {
      this.scene.children(parent).forEach((id, i) => {
        const node = this.nodes.get(id)
        if (!node) return
        if (node.root.parent !== container) container.addChild(node.root)
        node.root.zIndex = i
        visit(id, node.kids)
      })
    }
    visit(null, this.layer)
    for (const node of this.nodes.values()) this.updateVisibility(node)
  }

  private remove(id: string) {
    const node = this.nodes.get(id)
    if (!node) return
    // 子容器若仍挂着别的元素，restructure 会把它们移走；这里先摘下再销毁
    for (const child of [...node.kids.children]) this.layer.addChild(child)
    this.destroyBody(node)
    node.root.destroy({ children: true })
    this.nodes.delete(id)
    this.visible.delete(id)
    this.offscreen.delete(id)
  }
}
