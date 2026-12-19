import { generateNKeysBetween } from 'fractional-indexing'
import { type PleinDoc } from '../doc'
import { newId } from '../ids'
import { inputEdges } from '../inputs'
import { materializeSequenceV1, sequenceInstancesOf } from '../domain/sequence-instances'
import { write } from './write'

import {
  type CanvasElement,
  type Edge,
  type ElementKind,
  type Port,
  type PortAddress,
  type PortType,
  type Ports,
} from '../types'
import { setParams } from './params'
// ── 端口 ──────────────────────────────────────────────

/** 素材元素自带的输出端口：图片、视频、音频、Markdown 可以直接连到节点上 */
const IMPLICIT_OUTPUTS: Partial<Record<ElementKind, Port>> = {
  image: { id: 'image', label: '图片', type: 'image' },
  video: { id: 'video', label: '视频', type: 'video' },
  audio: { id: 'audio', label: '音频', type: 'audio' },
  markdown: { id: 'text', label: '文本', type: 'text' },
}

/** 元素的端口：节点用声明里的端口，素材元素用隐式输出端口 */
export function elementPorts(el: CanvasElement): Ports | undefined {
  if (el.ports) return el.ports
  const out = IMPLICIT_OUTPUTS[el.kind]
  if (out && (el.kind === 'markdown' || el.assetId)) return { inputs: [], outputs: [out] }
  return undefined
}

/**
 * 连线或来源元素消失时，同步清掉指向它的名称 / 旧编号绑定；正文仍保留，预览会标为断链。
 * match 用于只清被操作的那个输出口：同源其他输出口的绑定必须保留。
 */
export function clearReferenceBindings(
  doc: PleinDoc,
  sources: ReadonlySet<string>,
  targetId?: string,
  elements: Iterable<CanvasElement> = doc.elements(),
  match?: (source: string, key: string, value: unknown) => boolean,
) {
  const clears = (key: string, value: unknown) => {
    const source = referenceBindingSource(key, value)
    if (!source || !sources.has(source)) return false
    return !match || match(source, key, value)
  }
  for (const el of elements) {
    if (targetId && el.id !== targetId) continue
    const params = el.params
    if (!params) continue
    const patch: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(params)) {
      if (key === 'referenceBindings') continue
      if (clears(key, value)) patch[key] = undefined
    }
    const nested = params.referenceBindings
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const entries = Object.entries(nested as Record<string, unknown>)
      const kept = entries.filter(([key, value]) => !clears(key, value))
      if (kept.length !== entries.length) patch.referenceBindings = Object.fromEntries(kept)
    }
    if (Object.keys(patch).length) setParams(doc, el.id, patch)
  }
}

function referenceBindingSource(key: string, value: unknown): string | undefined {
  const named = key.startsWith('referenceNameBinding:')
  const legacy = key.startsWith('referenceBinding:')
  const numbered = /^(image|video|audio)[1-9]\d*(?::|$)/.test(key)
  if (!named && !legacy && !numbered) return undefined
  if (value && typeof value === 'object' && 'source' in value && typeof value.source === 'string')
    return value.source
  if (named) {
    const body = key.slice('referenceNameBinding:'.length)
    return body.slice(body.lastIndexOf(':') + 1) || undefined
  }
  if (key.startsWith('referenceBinding:'))
    return key.slice('referenceBinding:'.length).split(':')[1] || undefined
  return undefined
}

// ── 连线 ──────────────────────────────────────────────

/** 端口类型能否相连：类型相同，或任一端是 any（通配） */
export function portsCompatible(a: PortType, b: PortType) {
  return a === 'any' || b === 'any' || a === b
}

function findPort(el: CanvasElement | undefined, portId: string, side: 'inputs' | 'outputs') {
  return el ? elementPorts(el)?.[side].find((p) => p.id === portId) : undefined
}

/**
 * 连接输出端口到输入端口。单输入端口只接一条边，已有连线会被替换；
 * 可多连的端口（multiple）保留已有连线。自连、端口不存在、类型不兼容或重复连线时返回 null。
 * 协作合并进来的旧边不经过这里，读取侧仍要容忍类型不符的边。
 */
export function connect(doc: PleinDoc, from: PortAddress, to: PortAddress): Edge | null {
  if (from[0] === to[0]) return null
  const source = findPort(doc.get(from[0]), from[1], 'outputs')
  if (!source) return null
  const target = findPort(doc.get(to[0]), to[1], 'inputs')
  if (!target || !portsCompatible(source.type, target.type)) return null
  return write(doc, () => {
    for (const [id, e] of doc.edgeMap) {
      if (e.to[0] !== to[0] || e.to[1] !== to[1]) continue
      if (e.from[0] === from[0] && e.from[1] === from[1]) return null
      if (!target.multiple) doc.edgeMap.delete(id)
    }
    const previous = inputEdges(doc, to[0], to[1])
      .filter((e) => e.order)
      .at(-1)?.order
    const edge: Edge = {
      id: newId('edge'),
      from: [...from],
      to: [...to],
      order: generateNKeysBetween(previous ?? null, null, 1)[0]!,
    }
    doc.edgeMap.set(edge.id, edge)
    const targetElement = doc.get(to[0])
    if (
      targetElement?.nodeType === 'plein/sequence' &&
      (targetElement.nodeVersion ?? 1) >= 2 &&
      to[1] === 'clips'
    ) {
      const params = targetElement.params ?? {}
      if (params.instanceVersion !== 2) {
        setParams(
          doc,
          to[0],
          materializeSequenceV1(to[0], params, [...doc.edges()], (id) => doc.has(id)),
        )
      } else if (!sequenceInstancesOf(targetElement).some((c) => c.edgeId === edge.id)) {
        setParams(doc, to[0], {
          clips: [
            ...(Array.isArray(params.clips) ? params.clips : []),
            {
              clipInstanceId: newId('clip'),
              source: from[0],
              port: from[1],
              edgeId: edge.id,
              in: 0,
              sound: 'legacy',
            },
          ],
        })
      }
    }
    return edge
  })
}

/** 一次显式排序只影响同一输入端口，缺项/重复/多项均拒绝。 */
export function reorderInputs(doc: PleinDoc, to: PortAddress, ids: readonly string[]): boolean {
  const edges = inputEdges(doc, to[0], to[1])
  if (edges.length !== ids.length || new Set(ids).size !== ids.length) return false
  const byId = new Map(edges.map((e) => [e.id, e]))
  if (ids.some((id) => !byId.has(id))) return false
  if (edges.every((e, i) => e.id === ids[i])) return false
  return write(doc, () => {
    const keys = generateNKeysBetween(null, null, ids.length)
    ids.forEach((id, i) => doc.edgeMap.set(id, { ...byId.get(id)!, order: keys[i]! }))
    return true
  })
}

/** 替换槽位保留边 ID 与顺序；不修改旧素材元素或删除文件。 */
export function replaceInput(doc: PleinDoc, edgeId: string, from: PortAddress): boolean {
  const edge = doc.getEdge(edgeId)
  if (!edge || edge.to[0] === from[0]) return false
  const source = findPort(doc.get(from[0]), from[1], 'outputs')
  const target = findPort(doc.get(edge.to[0]), edge.to[1], 'inputs')
  if (!source || !target || !portsCompatible(source.type, target.type)) return false
  if (
    inputEdges(doc, edge.to[0], edge.to[1]).some(
      (e) => e.from[0] === from[0] && e.from[1] === from[1],
    )
  )
    return false
  return write(doc, () => {
    doc.edgeMap.set(edgeId, { ...edge, from: [...from] })
    return true
  })
}

export function removeEdges(doc: PleinDoc, ids: Iterable<string>) {
  write(doc, () => {
    const detached = new Map<string, Edge[]>()
    for (const id of ids) {
      const edge = doc.edgeMap.get(id)
      if (edge) {
        const target = doc.get(edge.to[0])
        const removed = detached.get(edge.to[0]) ?? []
        removed.push(edge)
        detached.set(edge.to[0], removed)
        if (target?.nodeType === 'plein/sequence' && target.params?.instanceVersion === 2)
          setParams(doc, target.id, {
            clips: (Array.isArray(target.params.clips) ? target.params.clips : []).filter(
              (c) => !c || typeof c !== 'object' || c.segment || c.edgeId !== id,
            ),
          })
      }
      doc.edgeMap.delete(id)
    }
    for (const [targetId, removed] of detached) {
      const sources = new Set(removed.map((edge) => edge.from[0]))
      // 只清被断开的那个输出口的绑定：同一来源的另一个输出口（如视频的尾帧）仍然有效。
      const remaining = inputEdges(doc, targetId)
      const match = (source: string, _key: string, value: unknown) => {
        const ports = new Set(
          removed.filter((edge) => edge.from[0] === source).map((edge) => edge.from[1]),
        )
        const remainingPorts = new Set(
          remaining.filter((edge) => edge.from[0] === source).map((edge) => edge.from[1]),
        )
        const port = bindingPortOf(value)
        if (port) return ports.has(port) && !remainingPorts.has(port)
        const type = bindingTypeOf(value)
        // 没有身份信息的旧绑定：整个来源都断开了才清。
        if (!type) return remainingPorts.size === 0
        const src = doc.get(source)
        const kind = (portId: string) => findPort(src, portId, 'outputs')?.type
        const removedKinds = new Set([...ports].map(kind))
        const remainingKinds = new Set([...remainingPorts].map(kind))
        return removedKinds.has(type) && !remainingKinds.has(type)
      }
      clearReferenceBindings(doc, sources, targetId, doc.elements(), match)
    }
  })
}

function bindingPortOf(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const port = (value as { sourcePort?: unknown }).sourcePort
  return typeof port === 'string' ? port : undefined
}

function bindingTypeOf(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const type = (value as { type?: unknown }).type
  return type === 'image' || type === 'video' || type === 'audio' ? type : undefined
}
