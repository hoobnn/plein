import {
  aspectKey,
  fieldsOf,
  mentionElements as mentionElementsIn,
  mentionTargetsIn,
  nodeElementOf,
  type NodeFactory,
  type UpstreamLike,
} from '@plein/capabilities'
import type { Engine } from '@plein/canvas-core'
import {
  type CanvasElement,
  connect,
  compareZ,
  inputEdges,
  compareInputOrder,
  createElement,
  currentResult,
  type Edge,
  elementPorts,
  type NewElement,
  type Rect,
  parseAspect,
  type Port,
  type PortType,
  type PleinDoc,
  portsCompatible,
  type ResultValue,
  aspectSize,
  updateElement,
  videoAssetOf,
  findFreeSpot,
  setParam,
} from '@plein/doc'
import { ContinuesFrom, type MentionTarget } from '@plein/nodes'
import type { Catalog } from '@plein/protocol'
import { CompositionSourceRef } from '@plein/plugin-sdk'
import { modelProblem, selectedModel } from './modelParams'

export type NodeInfo = Catalog['nodes'][number]

export { aspectKey, aspectLabel, fieldsOf, type FieldSchema } from '@plein/capabilities'

/** 按类型取已安装的节点声明（同类型多版本时取最新） */
export function findNode(catalog: Catalog | null, type: string | undefined): NodeInfo | undefined {
  if (!catalog || !type) return undefined
  let best: NodeInfo | undefined
  for (const n of catalog.nodes) {
    if (n.type === type && (!best || n.version > best.version)) best = n
  }
  return best
}

/** 就地计算的节点（如文本）：参数即结果，不需要“生成” */
export const isPure = (node: NodeInfo) => node.execution === 'inline'

/** 主提示词字段：卡片和生成器里最显眼的那个输入框 */
export function promptKey(node: NodeInfo): string | undefined {
  const fields = fieldsOf(node)
  for (const key of ['prompt', 'text']) {
    if (fields.some(([k, f]) => k === key && f.widget === 'textarea')) return key
  }
  return fields.find(([, f]) => f.widget === 'textarea')?.[0]
}

/**
 * 改画幅时卡片跟着变形：保持长边和中心不动。
 * 用户手动缩放过的大小按其长边换算，不会突然变回默认大小。
 * 已经有视频结果时卡片跟视频走（见 videoAspect.ts），新画幅等生成后再体现。
 */
export function applyAspect(engine: Engine, id: string, value: unknown) {
  const ratio = parseAspect(value)
  const el = engine.doc.get(id)
  if (!ratio || !el || videoAssetOf(el)) return
  const { w, h } = aspectSize(ratio, Math.max(el.w, el.h))
  if (Math.abs(w - el.w) < 1 && Math.abs(h - el.h) < 1) return
  updateElement(engine.doc, id, {
    w,
    h,
    x: Math.round(el.x + (el.w - w) / 2),
    y: Math.round(el.y + (el.h - h) / 2),
  })
}

/** 由节点声明和最终参数生成元素，放置前就确定与画幅一致的尺寸。 */
export function nodeElement(node: NodeInfo, params = node.defaults): Omit<NewElement, 'x' | 'y'> {
  return nodeElementOf(node, params, aspectKey(node) ?? null)
}

type PortFrom = { elementId: string; port: Port; side: 'in' | 'out' }

/** 按当前文档的绘制顺序准备分组查询。同一批放置共用，不能跨文档修改复用。 */
export function frameLookup(engine: Engine) {
  // 创建事务和同帧移动尚未通知场景时，索引中的层级与坐标可能仍是旧值。
  const { doc } = engine
  const children = new Map<string | null, CanvasElement[]>()
  for (const el of doc.elements()) {
    if (el.kind !== 'frame') continue
    const parent = doc.effectiveParent(el)
    const list = children.get(parent) ?? []
    list.push(el)
    children.set(parent, list)
  }
  const frames: Array<{ id: string; rect: Rect }> = []
  const visit = (parent: string | null) => {
    // 后绘制的兄弟及其后代优先，子级在父级之上。
    const group = children.get(parent)
    if (!group) return
    for (const el of group.sort(compareZ).reverse()) {
      visit(el.id)
      frames.push({ id: el.id, rect: doc.worldRect(el.id)! })
    }
  }
  visit(null)
  return (rect: Rect) =>
    frames.find(
      ({ rect: r }) =>
        rect.x >= r.x &&
        rect.y >= r.y &&
        rect.x + rect.w <= r.x + r.w &&
        rect.y + rect.h <= r.y + r.h,
    )
}

/** 按最终世界坐标找能完整容纳元素的最上层 Frame。 */
export function containingFrame(engine: Engine, rect: Rect): string | null {
  return frameLookup(engine)(rect)?.id ?? null
}

/** 连接点上的全部端口：每侧只有一个连接点，拉线时按类型挑其中能接上的 */
export function handlePorts(engine: Engine, from: PortFrom): Port[] {
  const el = engine.doc.get(from.elementId)
  const ports = el ? elementPorts(el) : undefined
  return (from.side === 'in' ? ports?.inputs : ports?.outputs) ?? [from.port]
}

/** 能接上某个连接点的节点：从输出拉出时找有对应输入的节点，反之亦然 */
export function compatibleNodes(
  nodes: NodeInfo[],
  from: { types: PortType[]; side: 'in' | 'out' },
) {
  return nodes.filter((n) =>
    (from.side === 'out' ? n.inputs : n.outputs).some((p) =>
      from.types.some((t) => portsCompatible(p.type, t)),
    ),
  )
}

/**
 * 在世界坐标 at 新建元素。from 给出时自动连线：
 * 从输出端口拉出 → 新节点放在右侧，连到它第一个兼容的输入；从输入端口拉出则反过来。
 * at 落在 Frame 里时建在 Frame 内。
 */
export function placeElement(
  engine: Engine,
  input: Omit<NewElement, 'x' | 'y'>,
  at: { x: number; y: number },
  from?: PortFrom,
): string {
  let x = at.x - input.w / 2
  if (from?.side === 'out') x = at.x
  if (from?.side === 'in') x = at.x - input.w
  const spot =
    input.kind === 'frame'
      ? { x, y: at.y - input.h / 2 }
      : findFreeSpot(
          engine.doc,
          { x, y: at.y - input.h / 2, w: input.w, h: input.h },
          { direction: from?.side === 'in' ? 'down' : 'right' },
        )
  // 避让后以实际落点判定所属 Frame，不能把已挪到框外的节点仍写成框内局部坐标。
  const frame = containingFrame(engine, { ...spot, w: input.w, h: input.h })
  const origin = (frame && engine.doc.worldRect(frame)) || { x: 0, y: 0 }
  // 新建（连同自动连线）单独算一步撤销
  engine.doc.undo.stopCapturing()
  const id = createElement(engine.doc, {
    ...input,
    parentId: frame,
    x: Math.round(spot.x - origin.x),
    y: Math.round(spot.y - origin.y),
  } as NewElement)
  if (from) {
    const el = engine.doc.get(id)
    const ports = el ? elementPorts(el) : undefined
    // 新节点的第一个能接上的端口，配上连接点里与它类型兼容的那个
    const mine = handlePorts(engine, from)
    const theirs = (from.side === 'out' ? ports?.inputs : ports?.outputs) ?? []
    const pairs =
      from.side === 'out'
        ? mine.map((f) => ({ f, p: theirs.find((p) => portsCompatible(p.type, f.type)) }))
        : theirs.map((p) => ({ p, f: mine.find((f) => portsCompatible(p.type, f.type)) }))
    for (const { f, p } of pairs) {
      if (!f || !p) continue
      if (from.side === 'out') connect(engine.doc, [from.elementId, f.id], [id, p.id])
      else connect(engine.doc, [id, p.id], [from.elementId, f.id])
      if (
        from.side === 'out' &&
        input.nodeType === 'plein/video' &&
        (input.params?.mode ?? 'text') === 'text'
      ) {
        if (p.type === 'image') setParam(engine.doc, id, 'mode', 'image')
        if (p.type === 'video' || p.type === 'audio') setParam(engine.doc, id, 'mode', 'reference')
      }
      break
    }
  }
  engine.doc.undo.stopCapturing()
  // 立即同步到场景，选中和生成器才能拿到新元素的位置
  engine.doc.flush()
  engine.selection.set([id])
  engine.setTool('select')
  const view = engine.camera.viewRect
  if (
    spot.x + input.w < view.x ||
    spot.x > view.x + view.w ||
    spot.y + input.h < view.y ||
    spot.y > view.y + view.h
  )
    engine.camera.centerOn(spot.x + input.w / 2, spot.y + input.h / 2)
  return id
}

/** 连到某个输入端口的一个上游 */
export interface Upstream {
  edgeId: string
  source: CanvasElement
  /** 这条连线读的上游输出口（如视频节点的 video / lastFrame）。 */
  sourcePort: string
  /** 连线读取的上游输出标签，用于说明当前候选缺少哪个输出。 */
  outputLabel?: string
  /** 上游当前能提供的值；为空表示没有生效结果（未生成或待采用） */
  value?: ResultValue
  /** 沿资产卡的首张参考图向上追溯时遇到循环，保留原边以便断开。 */
  cycle?: boolean
}

/** 节点各输入端口的上游，按文档中的稳定顺序排列。 */
export function upstreams(
  engine: Engine,
  id: string,
  catalog: Catalog | null,
): Map<string, Upstream[]> {
  const { doc } = engine
  const out = new Map<string, Upstream[]>()
  // 资产卡只读取第一张参考图。按需建一次索引，不递归展开后面的分支。
  let firstRefs: Map<string, Edge> | undefined
  const firstReference = (card: string) => {
    if (!firstRefs) {
      firstRefs = new Map()
      for (const edge of doc.edges()) {
        if (edge.to[1] !== 'references' || !doc.has(edge.from[0])) continue
        const first = firstRefs.get(edge.to[0])
        if (!first || compareInputOrder(edge, first) < 0) firstRefs.set(edge.to[0], edge)
      }
    }
    return firstRefs.get(card)
  }

  type Resolution = Pick<Upstream, 'value' | 'cycle'>
  const resolved = new Map<string, Resolution>()
  const resolve = (source: CanvasElement, port: string, path: Set<string>): Resolution => {
    while (source.kind === 'node') {
      const value = currentResult(source, port)?.value
      if (value) return { value }
      const info = findNode(catalog, source.nodeType)
      if (!info || !isPure(info)) return {}
      if (info.outputs.find((p) => p.id === port)?.type === 'text')
        return {
          value: { type: 'text', text: String(source.params?.[promptKey(info) ?? 'text'] ?? '') },
        }

      const cached = resolved.get(source.id)
      if (cached) return cached
      if (path.has(source.id)) return { cycle: true }
      path.add(source.id)
      const edge = firstReference(source.id)
      if (!edge) return {}
      const next = doc.get(edge.from[0])
      if (!next) return {}
      source = next
      port = edge.from[1]
    }
    if (source.kind === 'markdown') return { value: { type: 'text', text: source.text ?? '' } }
    if (
      (source.kind === 'image' || source.kind === 'video' || source.kind === 'audio') &&
      source.assetId
    ) {
      const composition = CompositionSourceRef.safeParse(source.params?.compositionSource)
      return {
        value: {
          type: source.kind,
          assetId: source.assetId,
          ...(composition.success ? { compositionSource: composition.data } : {}),
        },
      }
    }
    return {}
  }
  for (const e of inputEdges(doc, id)) {
    const source = doc.get(e.from[0])
    if (!source) continue
    const path = new Set<string>()
    const result = resolve(source, e.from[1], path)
    for (const card of path) resolved.set(card, result)
    const list = out.get(e.to[1]) ?? []
    list.push({
      edgeId: e.id,
      source,
      sourcePort: e.from[1],
      ...result,
      outputLabel: source.ports?.outputs.find((p) => p.id === e.from[1])?.label ?? e.from[1],
    })
    out.set(e.to[1], list)
  }
  return out
}

/** 节点上记的续镜来路；没有或格式不对时为 null */
export function continuesFromOf(el: CanvasElement | undefined): ContinuesFrom | null {
  if (!el?.params?.continuesFrom) return null
  const parsed = ContinuesFrom.safeParse(el.params.continuesFrom)
  return parsed.success ? parsed.data : null
}

/** 与服务端 continuationInputs 一致：接续帧放在首位且只计一次，不能把它伪装成画布连线。 */
function validationInputs(
  node: NodeInfo,
  el: CanvasElement,
  ups: Map<string, Upstream[]>,
  doc?: PleinDoc,
): Map<string, UpstreamLike[]> {
  if (node.capability !== 'video.generate' || el.params?.mode === 'text') return ups
  const from = continuesFromOf(el)
  const port = node.inputs.find((p) => p.type === 'image')?.id
  if (!from || !port) return ups
  const images = ups.get(port) ?? []
  const live = images.find((u) => u.source.id === from.elementId && u.sourcePort === 'lastFrame')
  const parent = live?.source ?? doc?.get(from.elementId)
  const tail = from.last && parent ? currentResult(parent, 'lastFrame')?.value : undefined
  const tailId = tail?.type === 'image' ? tail.assetId : undefined
  const frame =
    live && tailId
      ? tailId
      : (from.frameAssetId ?? (videoAssetOf(parent) === from.assetId ? tailId : undefined))
  if (!frame) return ups
  const inputs = new Map<string, UpstreamLike[]>(ups)
  inputs.set(port, [
    { value: { type: 'image' } },
    ...images.filter(({ value }) => value?.type !== 'image' || value.assetId !== frame),
  ])
  return inputs
}

/**
 * 运行前校验，返回第一条不满足的原因（null 表示可以运行）。
 * 与服务端执行器的检查一致，提前在界面上说明，而不是跑了再报错。
 */
export function validate(
  node: NodeInfo,
  el: CanvasElement,
  ups: Map<string, Upstream[]>,
  catalog: Catalog | null,
  doc?: PleinDoc,
): string | null {
  if (isPure(node)) return null
  if (!node.executable) return '这个节点还没有执行器'
  if (node.capability && catalog) {
    const ok = catalog.providers.some(
      (p) =>
        p.enabled &&
        p.configured &&
        p.models.some((m) => !m.agentOnly && m.capabilities.includes(node.capability!)),
    )
    if (!ok) return '没有启用支持这个能力的平台，请先在设置里配置'
    const key = fieldsOf(node).find(([, f]) => f.widget === 'model')?.[0]
    if (key && !el.params?.[key]) return '选择模型'
    if (key && !selectedModel(catalog, node, el.params))
      return '所选模型未接入或平台已停用，请重新选择模型'
  }
  // 参数按 schema 检查：协作者或旧版本写进文档的值可能越界
  for (const [key, f] of fieldsOf(node)) {
    const v = el.params?.[key]
    if (v === undefined || v === null || v === '') continue
    const label = f.title ?? key
    if (f.type === 'number' || f.type === 'integer') {
      const n = Number(v)
      if (!Number.isFinite(n)) return `参数「${label}」应为数字`
      if (f.type === 'integer' && !Number.isInteger(n)) return `参数「${label}」应为整数`
      if ((f.minimum !== undefined && n < f.minimum) || (f.maximum !== undefined && n > f.maximum))
        return `参数「${label}」应在 ${f.minimum ?? '−∞'}–${f.maximum ?? '∞'} 之间`
    } else if (f.enum && !f.enum.includes(v)) {
      return `参数「${label}」的值「${String(v)}」不在可选范围内`
    }
  }
  // 所选模型的约束（分辨率、画幅、时长、张数、参考图数量）
  const inputs = validationInputs(node, el, ups, doc)
  if (catalog) {
    const params = { ...node.defaults, ...el.params }
    const problem = modelProblem(node, params, selectedModel(catalog, node, params)?.info, inputs)
    if (problem) return problem
  }
  for (const port of node.inputs) {
    const list = ups.get(port.id) ?? []
    if (port.required && !inputs.get(port.id)?.length) return `需要连入${port.label}`
    const pending = list.find((u) => !u.value)
    if (pending) {
      if (pending.source.adopted === null && pending.source.results?.length)
        return `上游节点「${pending.source.name ?? '节点'}」有候选待采用，请先查看并采用结果`
      if (currentResult(pending.source) && pending.outputLabel)
        return `上游节点「${pending.source.name ?? '节点'}」当前候选没有可确认的「${pending.outputLabel}」输出，请检查所选候选`
      return `上游「${pending.source.name ?? '节点'}」还没有结果`
    }
  }
  const key = promptKey(node)
  const params = { ...node.defaults, ...el.params }
  const videoPromptOptional =
    node.capability === 'video.generate' &&
    selectedModel(catalog, node, params)?.info.limits?.optionalVideoPrompt &&
    (['image', 'frames'].includes(String(params.mode)) || params.mode === 'reference') &&
    ['images', 'videos', 'audios'].some((port) => (inputs.get(port)?.length ?? 0) > 0)
  if (key && node.capability !== 'image.process' && !videoPromptOptional) {
    const own = String(el.params?.[key] ?? '').trim()
    const textPort = node.inputs.find((p) => p.type === 'text')
    const upstreamText = textPort
      ? (ups.get(textPort.id) ?? []).some((u) => u.value?.type === 'text' && u.value.text.trim())
      : false
    if (!own && !upstreamText) {
      const label = fieldsOf(node).find(([k]) => k === key)?.[1].title ?? '提示词'
      return textPort ? `填写${label}，或连入上游文本` : `填写${label}`
    }
  }
  return null
}

/**
 * 可被 @ 引用的元素：资产卡（角色、场景、道具、风格）和有名字的图片，与服务端解析规则一致。
 * 重名要保留成多条——名字指不明时由用户写 `@林夏#2` 消歧，这里合并掉就再也提示不了了。
 */
export function mentionTargets(engine: Engine): MentionTarget[] {
  return mentionTargetsIn(engine.doc)
}

/** 按名字取可引用元素；重名的全部返回，调用方要自己判断指不指得准 */
export const mentionElements = (engine: Engine) => mentionElementsIn(engine.doc)

/** 按 catalog 建卡片骨架，给 @plein/capabilities 里的纯文档操作用 */
export const nodeFactory =
  (catalog: Catalog | null): NodeFactory =>
  (type) => {
    const info = findNode(catalog, type)
    return info && nodeElement(info)
  }

/** 资产卡或图片的缩略图：资产卡取它连入的第一张参考图 */
export function targetImages(
  engine: Engine,
  el: CanvasElement,
  /** 批量取图时由调用方传入，免得每张卡都遍历全部连线 */
  edges: Iterable<Edge> = engine.doc.edges(),
): string[] {
  if (el.kind === 'image' && el.assetId) return [el.assetId]
  return [...edges]
    .filter((e) => e.to[0] === el.id && e.to[1] === 'references')
    .flatMap((e) => {
      const src = engine.doc.get(e.from[0])
      if (src?.kind === 'image' && src.assetId) return [src.assetId]
      const r = src?.kind === 'node' ? currentResult(src, e.from[1])?.value : undefined
      return r?.type === 'image' ? [r.assetId] : []
    })
}
