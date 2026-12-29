import { type CanvasElement, type DocChange, type Edge, elementPorts, type Rect } from '@plein/doc'
import { Graphics } from 'pixi.js'
import type { Camera } from './camera'
import { eachHandle, findPort, PORT_RADIUS, type PortRef, portColor, portUncovered } from './ports'
import type { Scene, SceneUpdate } from './scene'
import type { Selection } from './selection'
import { theme } from './theme'

const MIN_PORT_ZOOM = 0.25
/** 静态层向视口四周各多画这么多倍视口，平移一段距离内不用重画 */
const OVERSCAN = 1

interface FlowLine {
  x1: number
  y1: number
  x2: number
  y2: number
}

/** 拖拽中的连线预览：从一个端口拉到光标 */
export interface EdgePreview {
  from: PortRef
  x: number
  y: number
  /** 光标吸附到的可连端口 */
  target: PortRef | null
  /** 拾起的旧边只在预览时隐藏，确认前仍保留在文档中。 */
  picked?: string | null
}

/**
 * 连线与端口图层。
 * - edges：画在节点下方，只含视口附近的连线，平移出这一范围才重画
 * - moving：拖动预览中位置逐帧变化的连线，单独一层，其余连线不用跟着重画
 * - ports：画在节点上方，含拖拽预览；只画视口内元素的端口
 * 位置取自场景（含拖拽预览），变化只标脏，统一在 ticker 里重画。
 */
export class EdgeLayer {
  readonly edges = new Graphics()
  readonly moving = new Graphics()
  /** 下游正在生成的连线上流动的虚线：单独一层，每帧只重画这几条 */
  readonly flow = new Graphics()
  readonly ports = new Graphics()
  private dirty = true
  /** 只有端口层要重画（悬停变化）：连线不动 */
  private portsDirty = true
  /** 只有拖动中的连线要重画 */
  private movingDirty = false
  /** 拖动预览牵动的元素（含后代）；没有拖动时为空 */
  private movingIds: ReadonlySet<string> = new Set()
  /** 连着 movingIds 的连线，静态层重画时收集 */
  private movingEdges: Edge[] = []
  /** 正在流动的连线（世界坐标端点），对应的图层重画时收集 */
  private running: FlowLine[] = []
  private movingRunning: FlowLine[] = []
  /** 静态层画到的世界范围；没有略过任何连线时为 null，怎么平移都不用重画 */
  private drawnRect: Rect | null = null
  /** 有连线的元素上次影响画法的内容，用来判断文档变化是否牵涉连线 */
  private endpoints = new Map<string, ReturnType<typeof endpointState>>()
  private preview: EdgePreview | null = null
  private hover: PortRef | null = null
  /** 光标所在（或贴近）的元素：它的端口显示出来 */
  private hoverEl: string | null = null
  /** 隐藏连线：只画连着选中 / 悬停元素的线，画布密时看得清卡片 */
  private hidden = false
  private readonly motionPreference = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')
  private readonly motionChanged = () => this.markDirty()

  constructor(
    private scene: Scene,
    private camera: Camera,
    private selection: Selection,
  ) {
    this.edges.zIndex = -1
    this.moving.zIndex = -1
    this.flow.zIndex = -1
    this.ports.zIndex = 1
    this.motionPreference?.addEventListener('change', this.motionChanged)
  }

  markDirty() {
    this.dirty = true
  }

  /** 文档变化：改参数、写进度这类不影响连线的修改不重画连线 */
  docChanged(change: DocChange, update: SceneUpdate) {
    // 端口层只画选中和悬停的几个元素，遮挡关系也可能变化，直接重画
    this.portsDirty = true
    if (this.dirty) return
    if (update.structure || change.edges.size > 0) return this.markDirty()
    for (const id of update.geometry) {
      if (this.endpoints.has(id) || this.scene.children(id).length > 0) return this.markDirty()
    }
    for (const id of update.changed) {
      const before = this.endpoints.get(id)
      if (!before) continue
      const now = endpointState(this.scene.get(id))
      if (
        now.running !== before.running ||
        now.ports !== before.ports ||
        now.asset !== before.asset
      )
        return this.markDirty()
    }
  }

  /** 拖动预览的几何变了：同一批元素继续移动时只重画连着它们的线 */
  transientChanged() {
    const ids = this.scene.transientSubtree()
    const same = ids.size === this.movingIds.size && [...ids].every((id) => this.movingIds.has(id))
    this.movingIds = ids
    this.portsDirty = true
    if (same) this.movingDirty = true
    else this.markDirty()
  }

  /** 连线在世界坐标里不变，视口移出已画范围才重画；正在拉线时端口要按新视口重画 */
  cameraMoved() {
    if (this.preview) this.portsDirty = true
    const d = this.drawnRect
    if (d && !contains(d, this.camera.viewRect)) this.markDirty()
  }

  setPreview(p: EdgePreview | null) {
    // 预览画在端口层。只有拾起或放回一条已有连线才影响静态层。
    if ((this.preview?.picked ?? null) !== (p?.picked ?? null)) this.markDirty()
    this.preview = p
    this.portsDirty = true
  }

  setHover(p: PortRef | null) {
    if (p?.elementId === this.hover?.elementId && p?.side === this.hover?.side) return
    this.hover = p
    this.portsDirty = true
  }

  setHidden(hidden: boolean) {
    this.hidden = hidden
    this.markDirty()
  }

  setHoverElement(id: string | null) {
    if (id === this.hoverEl) return
    this.hoverEl = id
    // 悬停节点时强调关联路径，连线和端口一起更新。
    this.markDirty()
  }

  /**
   * 端口是否显示（也决定能否点中）：只在悬停、选中或正在连线时显示，
   * 平时卡片保持干净，连线直接接在卡片边缘。
   */
  portsVisible(el: CanvasElement) {
    if (this.camera.zoom < MIN_PORT_ZOOM || !elementPorts(el)) return false
    return this.preview !== null || this.selection.has(el.id) || this.hoverEl === el.id
  }

  /** 世界坐标下的端口 */
  port(elementId: string, portId: string, side: 'in' | 'out') {
    const el = this.scene.get(elementId)
    const r = this.scene.rect(elementId)
    return el && r ? findPort(el, r, portId, side) : null
  }

  /** 需要时重画；返回这一帧是否改了图形（引擎据此决定要不要渲染） */
  update(): boolean {
    let changed = false
    if (this.dirty) {
      this.dirty = false
      this.movingDirty = true
      this.portsDirty = true
      this.drawEdges()
      changed = true
    }
    if (this.movingDirty) {
      this.movingDirty = false
      this.drawMoving()
      changed = true
    }
    if (this.portsDirty) {
      this.portsDirty = false
      this.drawPorts()
      changed = true
    }
    return this.drawFlow() || changed
  }

  private drawEdges() {
    const g = this.edges.clear()
    this.running = []
    this.movingEdges = []
    this.connected.clear()
    this.endpoints.clear()
    const v = this.camera.viewRect
    const area = {
      x: v.x - v.w * OVERSCAN,
      y: v.y - v.h * OVERSCAN,
      w: v.w * (1 + OVERSCAN * 2),
      h: v.h * (1 + OVERSCAN * 2),
    }
    let skipped = false
    for (const e of this.scene.doc.edges()) {
      for (const id of [e.from[0], e.to[0]])
        if (!this.endpoints.has(id)) this.endpoints.set(id, endpointState(this.scene.get(id)))
      if (e.id === this.preview?.picked) continue
      const from = this.port(e.from[0], e.from[1], 'out')
      const to = this.port(e.to[0], e.to[1], 'in')
      if (!from || !to) continue
      this.connected.add(`${e.from[0]}:out`)
      this.connected.add(`${e.to[0]}:in`)
      if (this.movingIds.has(e.from[0]) || this.movingIds.has(e.to[0])) {
        this.movingEdges.push(e)
        continue
      }
      if (!near(from.x, from.y, to.x, to.y, area)) {
        skipped = true
        continue
      }
      this.drawEdge(g, e, from, to, this.running)
    }
    this.drawnRect = skipped ? area : null
  }

  private drawMoving() {
    if (this.movingEdges.length === 0 && !this.moving.visible) return
    const g = this.moving.clear()
    g.visible = this.movingEdges.length > 0
    this.movingRunning = []
    for (const e of this.movingEdges) {
      const from = this.port(e.from[0], e.from[1], 'out')
      const to = this.port(e.to[0], e.to[1], 'in')
      if (from && to) this.drawEdge(g, e, from, to, this.movingRunning)
    }
  }

  private drawEdge(g: Graphics, e: Edge, from: PortRef, to: PortRef, flowing: FlowLine[]) {
    // 线宽按缩放反算，屏幕上保持恒定粗细
    const px = 1 / this.camera.zoom
    // 按数据类型着色；连着选中元素的线加重
    const on =
      this.selection.has(e.from[0]) ||
      this.selection.has(e.to[0]) ||
      this.hoverEl === e.from[0] ||
      this.hoverEl === e.to[0]
    const running = isRunning(this.scene.get(e.to[0]))
    if (this.hidden && !on && !running) return
    const color = portColor(from.port.type)
    const reference = to.port.id === 'references'
    if (reference) dashedBezier(g, from.x, from.y, to.x, to.y, 5 * px, 5 * px, 0)
    else bezier(g, from.x, from.y, to.x, to.y)
    if (running) {
      // 下游正在生成：淡底线 + 流动的虚线（虚线在 flow 层逐帧画）
      g.stroke({ color, alpha: 0.18, width: 2 * px })
      if (this.motionPreference?.matches) {
        dashedBezier(g, from.x, from.y, to.x, to.y, 8 * px, 6 * px, 0)
        g.stroke({ color: theme.accent, alpha: 0.95, width: 2 * px })
      } else {
        flowing.push({ x1: from.x, y1: from.y, x2: to.x, y2: to.y })
      }
      return
    }
    g.stroke({
      color,
      alpha: on ? 0.95 : this.selection.size ? 0.16 : 0.4,
      width: (on ? 2 : reference ? 1.25 : 1.5) * px,
    })
    // 方向沿曲线切线，回接或交叉时仍能看出从素材流向下游。
    if (on) {
      const a = bezierPoint(from.x, from.y, to.x, to.y, 0.55)
      const b = bezierPoint(from.x, from.y, to.x, to.y, 0.56)
      const angle = Math.atan2(b.y - a.y, b.x - a.x)
      const size = 6 * px
      g.moveTo(b.x - Math.cos(angle - 0.5) * size, b.y - Math.sin(angle - 0.5) * size)
        .lineTo(b.x, b.y)
        .lineTo(b.x - Math.cos(angle + 0.5) * size, b.y - Math.sin(angle + 0.5) * size)
        .stroke({ color, alpha: 0.95, width: 2 * px })
    }
  }

  /** 端口上已连线的一侧（画“+”还是实心点） */
  private connected = new Set<string>()

  private drawPorts() {
    const px = 1 / this.camera.zoom
    const p = this.ports.clear()
    if (this.preview) {
      const { from, target } = this.preview
      const end = target ?? this.preview
      if (from.side === 'out') bezier(p, from.x, from.y, end.x, end.y)
      else bezier(p, end.x, end.y, from.x, from.y)
      p.stroke({ color: portColor(from.port.type), alpha: target ? 0.95 : 0.6, width: 2 * px })
    }
    // 缩得很小时端口点太密，不画
    if (this.camera.zoom < MIN_PORT_ZOOM) return
    const active = this.preview?.target ?? this.hover
    // 平时只有选中和悬停的元素露出端口；拉线时视口内都露出
    const candidates = this.preview
      ? this.scene.query(this.camera.viewRect)
      : [...this.selection.values(), ...(this.hoverEl ? [this.hoverEl] : [])]
    for (const id of new Set(candidates)) {
      const el = this.scene.get(id)
      const r = this.scene.rect(id)
      if (!el || !r || !this.portsVisible(el)) continue
      eachHandle(el, r, (side, ports, at) => {
        if (!portUncovered(this.scene, { elementId: id, ...at })) return
        const on = active?.elementId === el.id && active.side === side
        // 一侧的端口类型都一样时按类型着色，混着的用中性色
        const types = new Set(ports.map((p) => p.type))
        const color = types.size === 1 ? portColor(ports[0]!.type) : portColor('any')
        // 屏幕上保持约 9px 的圆，缩小后也点得中
        const rad = Math.max(PORT_RADIUS, 9 * px) * (on ? 1.25 : 1)
        p.circle(at.x, at.y, rad)
          .fill({ color: theme.knob })
          .stroke({ color, width: 1.5 * px })
        // 没连线的一侧画“+”：从这里拉出可以新建并连上节点
        if (!this.connected.has(`${el.id}:${side}`)) {
          const a = rad * 0.45
          p.moveTo(at.x - a, at.y)
            .lineTo(at.x + a, at.y)
            .moveTo(at.x, at.y - a)
            .lineTo(at.x, at.y + a)
            .stroke({ color, width: 1.5 * px })
        } else {
          p.circle(at.x, at.y, rad * 0.4).fill({ color })
        }
      })
    }
  }

  /** 流动虚线：只要有下游在生成就逐帧推进；视口外的不画 */
  private drawFlow(): boolean {
    const f = this.flow
    const px = 1 / this.camera.zoom
    const offset = (performance.now() / 40) * px
    const v = this.camera.viewRect
    let drawn = 0
    if (this.running.length > 0 || this.movingRunning.length > 0) f.clear()
    for (const lines of [this.running, this.movingRunning]) {
      for (const { x1, y1, x2, y2 } of lines) {
        if (!near(x1, y1, x2, y2, v)) continue
        dashedBezier(f, x1, y1, x2, y2, 8 * px, 6 * px, offset)
        drawn++
      }
    }
    // 没有可见的流动线：清掉一次后不再触发渲染
    if (drawn === 0) {
      if (!f.visible) return false
      f.clear().visible = false
      return true
    }
    f.visible = true
    f.stroke({ color: theme.accent, alpha: 0.95, width: 2 * px })
    return true
  }

  destroy() {
    this.motionPreference?.removeEventListener('change', this.motionChanged)
    this.edges.destroy()
    this.moving.destroy()
    this.flow.destroy()
    this.ports.destroy()
  }
}

const isRunning = (el: CanvasElement | undefined) =>
  el?.run?.status === 'running' || el?.run?.status === 'queued'

/** 决定端口和线型的内容；素材元素的隐含端口取决于有没有 assetId */
const endpointState = (el: CanvasElement | undefined) => ({
  running: isRunning(el),
  ports: el?.ports,
  asset: Boolean(el?.assetId),
})

const contains = (outer: Rect, r: Rect) =>
  r.x >= outer.x &&
  r.y >= outer.y &&
  r.x + r.w <= outer.x + outer.w &&
  r.y + r.h <= outer.y + outer.h

/** 连线（含贝塞尔控制点伸出的部分）是否可能落在 r 里 */
function near(x1: number, y1: number, x2: number, y2: number, r: Rect) {
  const c = Math.max(40, Math.abs(x2 - x1) * 0.5)
  return (
    Math.max(x1, x2) + c >= r.x &&
    Math.min(x1, x2) - c <= r.x + r.w &&
    Math.max(y1, y2) >= r.y &&
    Math.min(y1, y2) <= r.y + r.h
  )
}

/** 水平出入的三次贝塞尔：输出向右伸出，输入从左进入 */
function bezier(g: Graphics, x1: number, y1: number, x2: number, y2: number) {
  const c = Math.max(40, Math.abs(x2 - x1) * 0.5)
  g.moveTo(x1, y1).bezierCurveTo(x1 + c, y1, x2 - c, y2, x2, y2)
}

/** 三次贝塞尔上的点 */
function bezierPoint(x1: number, y1: number, x2: number, y2: number, t: number) {
  const c = Math.max(40, Math.abs(x2 - x1) * 0.5)
  const u = 1 - t
  const a = u * u * u
  const b = 3 * u * u * t
  const d = 3 * u * t * t
  const e = t * t * t
  return {
    x: a * x1 + b * (x1 + c) + d * (x2 - c) + e * x2,
    y: a * y1 + b * y1 + d * y2 + e * y2,
  }
}

/** 沿贝塞尔的虚线，offset 随时间增长即向下游流动 */
function dashedBezier(
  g: Graphics,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  dash: number,
  gap: number,
  offset: number,
) {
  // 分段足够细，每段不超过半个虚线长
  const rough = Math.hypot(x2 - x1, y2 - y1) * 1.4 + 80
  const steps = Math.min(400, Math.max(16, Math.ceil(rough / (dash / 2))))
  const pts = Array.from({ length: steps + 1 }, (_, i) => bezierPoint(x1, y1, x2, y2, i / steps))
  const period = dash + gap
  let dist = -(offset % period)
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!
    const b = pts[i]!
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    // 线段起点落在“实”的那一段就画
    const phase = ((dist % period) + period) % period
    if (phase < dash) g.moveTo(a.x, a.y).lineTo(b.x, b.y)
    dist += len
  }
}
