import { generateNKeysBetween } from 'fractional-indexing'
import * as Y from 'yjs'
import { type ElementMap, type PleinDoc, SYSTEM_ORIGIN } from './doc'
import { createProductionMap } from './domain/production'
import { newId } from './ids'
import { sequenceSnapshot, snapshotTypedDeliveries } from './sequence-snapshot'
import { isVideoSegment } from './domain/video-segment'
import { creativeReviewKey, isCreativeReview } from './domain/review-types'
import { ensureResultsContainer, insertResultsFront, RESULTS_RECORDED_KEY } from './results'
import { write } from './commands/write'

import {
  type CanvasElement,
  CONTAINER_KINDS,
  type ElementPatch,
  type NewElement,
  type Rect,
} from './types'

import { clearReferenceBindings } from './commands/connections'

export * from './commands/params'
export * from './commands/results'
export {
  connect,
  elementPorts,
  portsCompatible,
  removeEdges,
  reorderInputs,
  replaceInput,
} from './commands/connections'

/**
 * 通用元素与边的命令式写入 API（序列实例的专属命令在 `commands/sequence.ts`）。
 * 每个命令是一个带 doc.origin（默认 LOCAL_ORIGIN）的事务，
 * 撤销按命令（及 captureTimeout 内的连续命令）为一步。
 */

const PATCH_KEYS = [
  'kind',
  'x',
  'y',
  'w',
  'h',
  'rotation',
  'locked',
  'name',
  'color',
  'assetId',
  'ports',
  'nodeType',
  'nodeVersion',
  'deliveries',
] as const satisfies ReadonlyArray<keyof ElementPatch>

const MIN_SIZE = 1

/** 只写真正变化的字段，减少同步量和无意义的撤销步骤 */
function applyPatch(m: ElementMap, patch: ElementPatch) {
  for (const key of PATCH_KEYS) {
    if (!(key in patch)) continue
    let v = patch[key]
    if ((key === 'w' || key === 'h') && typeof v === 'number') v = Math.max(MIN_SIZE, v)
    if (v === undefined) {
      if (m.has(key)) m.delete(key)
    } else if (m.get(key) !== v) {
      m.set(key, key === 'deliveries' ? snapshotTypedDeliveries(v) : v)
    }
  }
}

function topZ(doc: PleinDoc, parentId: string | null, count: number) {
  const siblings = doc.children(parentId)
  const max = siblings.at(-1)?.z ?? null
  return generateNKeysBetween(max, null, count)
}

function validParent(doc: PleinDoc, parentId: string | null | undefined): string | null {
  if (!parentId) return null
  const p = doc.get(parentId)
  return p && CONTAINER_KINDS.has(p.kind) ? parentId : null
}

// ── 元素 ──────────────────────────────────────────────

export function createElements(doc: PleinDoc, inputs: NewElement[]): string[] {
  return write(doc, () => {
    if (inputs.length === 0) return []
    // 同一父元素下按输入顺序叠在最上面
    const parents = inputs.map((input) => validParent(doc, input.parentId))
    const zByParent = new Map<
      string | null,
      { count: number; max: string | null; keys: string[]; next: number }
    >()
    for (const parent of parents) {
      const group = zByParent.get(parent)
      if (group) group.count++
      else zByParent.set(parent, { count: 1, max: null, keys: [], next: 0 })
    }
    if (doc.size > 0) {
      for (const el of doc.elements()) {
        const group = zByParent.get(doc.effectiveParent(el))
        if (group && (group.max === null || el.z > group.max)) group.max = el.z
      }
    }
    for (const group of zByParent.values()) {
      group.keys = generateNKeysBetween(group.max, null, group.count)
    }
    return inputs.map((input, i) => {
      const id = input.id ?? newId('el')
      const parentId = parents[i]!
      const group = zByParent.get(parentId)!
      // 先挂进文档再写字段：未挂载的 Y 类型不能读取
      const m = new Y.Map<unknown>()
      doc.elementMaps.set(id, m)
      m.set('kind', input.kind)
      m.set('rotation', input.rotation ?? 0)
      m.set('z', group.keys[group.next++]!)
      m.set('parentId', parentId)
      m.set('locked', input.locked ?? false)
      applyPatch(m, {
        x: input.x,
        y: input.y,
        w: input.w,
        h: input.h,
        name: input.name,
        color: input.color,
        assetId: input.assetId,
        ports: input.ports,
        nodeType: input.nodeType,
        nodeVersion: input.nodeVersion,
        deliveries: input.deliveries,
      })
      if (isVideoSegment(input.videoSegment))
        m.set('videoSegment', sequenceSnapshot(input.videoSegment))
      if (input.text !== undefined || input.kind === 'markdown') {
        m.set('text', new Y.Text(input.text ?? ''))
      }
      if (input.params !== undefined || input.kind === 'node') {
        m.set(
          'params',
          new Y.Map(
            Object.entries(
              input.nodeType === 'plein/sequence'
                ? sequenceSnapshot(input.params ?? {})
                : (input.params ?? {}),
            ).map(([key, value]) => [
              key,
              // 动态合成的结构化编辑按条目存进嵌套 Y.Map，局部改动不会重写整份参数
              key === 'overrides' && value && typeof value === 'object' && !Array.isArray(value)
                ? new Y.Map(Object.entries(value))
                : value,
            ]),
          ),
        )
      }
      // 结果容器随节点一起建：两个客户端各自给同一个节点加候选时，
      // 容器已经存在，两边写进同一个 Y.Array，不会各造一份互相覆盖。
      if (input.kind === 'node') {
        const container = ensureResultsContainer(m)
        if (input.results?.length) {
          insertResultsFront(container, input.results)
          m.set(RESULTS_RECORDED_KEY, true)
        }
      } else if (input.results?.length) {
        const container = ensureResultsContainer(m)
        insertResultsFront(container, input.results)
        m.set(RESULTS_RECORDED_KEY, true)
      }
      if (input.adopted !== undefined) m.set('adopted', input.adopted)
      if (input.reviews?.length)
        m.set(
          'reviews',
          new Y.Map(
            input.reviews.filter(isCreativeReview).map((r) => [creativeReviewKey(r.target), r]),
          ),
        )
      if (input.nodeType === 'plein/storyboard' || input.production)
        m.set('production', createProductionMap(input.production))
      return id
    })
  })
}

export function createElement(doc: PleinDoc, input: NewElement): string {
  return createElements(doc, [input])[0]!
}

export function updateElement(doc: PleinDoc, id: string, patch: ElementPatch) {
  updateElements(doc, [{ id, ...patch }])
}

/** 批量更新，例如拖拽或缩放松手后一次写入所有元素的几何 */
export function updateElements(doc: PleinDoc, patches: Array<{ id: string } & ElementPatch>) {
  write(doc, () => {
    for (const { id, ...patch } of patches) {
      const m = doc.mutable(id)
      if (m) applyPatch(m, patch)
    }
  })
}

/** 素材元素按内容自适应尺寸。系统写入，不进撤销栈；尺寸没变时不写 */
export function fitElementSize(doc: PleinDoc, id: string, w: number, h: number) {
  const el = doc.get(id)
  if (doc.readOnly || !el || (Math.abs(el.w - w) < 1 && Math.abs(el.h - h) < 1)) return
  doc.ydoc.transact(() => {
    const m = doc.mutable(id)
    if (m) applyPatch(m, { w, h })
  }, SYSTEM_ORIGIN)
}

/** 只保留“祖先不在集合里”的元素：父元素一动，子元素随之移动 */
export function topLevel(doc: PleinDoc, ids: Iterable<string>): string[] {
  const set = new Set(ids)
  return [...set].filter((id) => doc.has(id) && !doc.ancestors(id).some((a) => set.has(a.id)))
}

export function moveElements(doc: PleinDoc, ids: Iterable<string>, dx: number, dy: number) {
  if (dx === 0 && dy === 0) return
  const patches = topLevel(doc, ids)
    .map((id) => doc.get(id)!)
    .filter((el) => !el.locked)
    .map((el) => ({ id: el.id, x: el.x + dx, y: el.y + dy }))
  updateElements(doc, patches)
}

function deletionScope(doc: PleinDoc, ids: Iterable<string>) {
  const doomed = new Set<string>()
  for (const id of ids) {
    if (doc.elementMaps.has(id)) doomed.add(id)
  }
  if (doomed.size === 0) return { doomed, elements: [] }
  const elements = [...doc.elements()]
  const children = new Map<string, string[]>()
  for (const el of elements) {
    const parent = doc.effectiveParent(el)
    if (parent === null) continue
    const siblings = children.get(parent)
    if (siblings) siblings.push(el.id)
    else children.set(parent, [el.id])
  }
  for (const id of doomed) {
    for (const child of children.get(id) ?? []) doomed.add(child)
  }
  return { doomed, elements }
}

/** 审批和执行共用的删除范围，按有效父子关系展开并去重。 */
export function deletionTargets(doc: PleinDoc, ids: Iterable<string>) {
  return deletionScope(doc, ids).doomed
}

/** 删除元素及其所有后代，并在同一事务里删掉相关的边 */
export function deleteElements(doc: PleinDoc, ids: Iterable<string>) {
  return write(doc, () => {
    const { doomed, elements } = deletionScope(doc, ids)
    if (!doomed.size) return 0
    for (const [edgeId, e] of doc.edgeMap) {
      if (doomed.has(e.from[0]) || doomed.has(e.to[0])) doc.edgeMap.delete(edgeId)
    }
    clearReferenceBindings(doc, doomed, undefined, elements)
    for (const id of doomed) doc.elementMaps.delete(id)
    return doomed.size
  })
}

/**
 * 修改父元素，保持世界坐标不变。父元素必须是容器类型；
 * 会造成成环的元素被跳过。返回实际改动的 id。
 */
export function setParent(doc: PleinDoc, ids: Iterable<string>, parentId: string | null): string[] {
  const target = parentId === null ? null : doc.get(parentId)
  if (parentId !== null && (!target || !CONTAINER_KINDS.has(target.kind))) return []
  const origin = parentId === null ? { x: 0, y: 0 } : doc.worldRect(parentId)!
  const blocked = new Set(
    parentId === null ? [] : [parentId, ...doc.ancestors(parentId).map((a) => a.id)],
  )

  return write(doc, () => {
    const moved = topLevel(doc, ids).filter((id) => !blocked.has(id))
    const zs = topZ(doc, parentId, moved.length)
    for (const id of moved) {
      const el = doc.get(id)!
      const world = doc.worldRect(id)!
      const m = doc.mutable(id)!
      m.set('parentId', parentId)
      m.set('x', world.x - origin.x)
      m.set('y', world.y - origin.y)
      if (doc.effectiveParent(el) !== parentId) m.set('z', zs.shift()!)
    }
    return moved
  })
}

/** 同级内置顶，保持选中元素之间的相对顺序 */
export function bringToFront(doc: PleinDoc, ids: Iterable<string>) {
  reorder(doc, ids, 'front')
}

export function sendToBack(doc: PleinDoc, ids: Iterable<string>) {
  reorder(doc, ids, 'back')
}

/** 让这些元素在图层列表里从上往下按给定顺序排列：只在同级之间互换层级，不越过其他元素 */
export function orderLayers(doc: PleinDoc, ids: Iterable<string>) {
  const groups = new Map<string | null, CanvasElement[]>()
  for (const id of ids) {
    const el = doc.get(id)
    if (el) groups.set(el.parentId, [...(groups.get(el.parentId) ?? []), el])
  }
  write(doc, () => {
    for (const group of groups.values()) {
      const layers = group
        .map((el) => el.z)
        .sort()
        .reverse()
      group.forEach((el, i) => {
        if (el.z !== layers[i]) doc.mutable(el.id)?.set('z', layers[i]!)
      })
    }
  })
}

function reorder(doc: PleinDoc, ids: Iterable<string>, where: 'front' | 'back') {
  const byParent = new Map<string | null, CanvasElement[]>()
  for (const id of new Set(ids)) {
    const el = doc.get(id)
    if (!el) continue
    const p = doc.effectiveParent(el)
    const list = byParent.get(p)
    if (list) list.push(el)
    else byParent.set(p, [el])
  }
  write(doc, () => {
    for (const [parentId, els] of byParent) {
      const picked = new Set(els.map((e) => e.id))
      const others = doc.children(parentId).filter((e) => !picked.has(e.id))
      els.sort((a, b) => (a.z < b.z ? -1 : a.z > b.z ? 1 : 0))
      const zs =
        where === 'front'
          ? generateNKeysBetween(others.at(-1)?.z ?? null, null, els.length)
          : generateNKeysBetween(null, others[0]?.z ?? null, els.length)
      els.forEach((el, i) => {
        doc.mutable(el.id)!.set('z', zs[i]!)
      })
    }
  })
}

/**
 * 把元素调成给定宽高比：长边和中心不动。已经一致（差 1px 以内）时不写。
 * 跟随媒体自身的比例，属于系统写入，不进撤销栈。
 */
export function fitAspect(doc: PleinDoc, id: string, ratio: number): boolean {
  const el = doc.get(id)
  if (!el || doc.readOnly || !(ratio > 0) || !Number.isFinite(ratio)) return false
  const long = Math.max(el.w, el.h)
  const w = Math.round(ratio >= 1 ? long : long * ratio)
  const h = Math.round(ratio >= 1 ? long / ratio : long)
  if (Math.abs(w - el.w) <= 1 && Math.abs(h - el.h) <= 1) return false
  doc.ydoc.transact(() => {
    const m = doc.mutable(id)
    if (!m) return
    m.set('x', Math.round(el.x + (el.w - w) / 2))
    m.set('y', Math.round(el.y + (el.h - h) / 2))
    m.set('w', w)
    m.set('h', h)
  }, SYSTEM_ORIGIN)
  return true
}

// ── 打组 ──────────────────────────────────────────────

/**
 * 用一个 Frame 包住元素（⌘G）：Frame 建在这些元素的公共父元素里，留出边距。
 * 返回 Frame id；没有可打组的元素时返回 null。
 */
export function groupElements(
  doc: PleinDoc,
  ids: Iterable<string>,
  opts: { padding?: number; name?: string } = {},
): string | null {
  const tops = topLevel(doc, ids)
  if (tops.length === 0) return null
  const pad = opts.padding ?? 32
  const rects = tops.map((id) => doc.worldRect(id)).filter((r): r is Rect => !!r)
  const x0 = Math.min(...rects.map((r) => r.x)) - pad
  const y0 = Math.min(...rects.map((r) => r.y)) - pad
  const x1 = Math.max(...rects.map((r) => r.x + r.w)) + pad
  const y1 = Math.max(...rects.map((r) => r.y + r.h)) + pad
  const parents = new Set(tops.map((id) => doc.effectiveParent(doc.get(id)!)))
  const parentId = parents.size === 1 ? [...parents][0]! : null
  const origin = parentId ? doc.worldRect(parentId)! : { x: 0, y: 0 }
  return write(doc, () => {
    const frame = createElement(doc, {
      kind: 'frame',
      name: opts.name ?? '分组',
      parentId,
      x: Math.round(x0 - origin.x),
      y: Math.round(y0 - origin.y),
      w: Math.round(x1 - x0),
      h: Math.round(y1 - y0),
    })
    setParent(doc, tops, frame)
    return frame
  })
}

/**
 * 解组：子元素移到 Frame 的父元素里（世界坐标不变），再删掉 Frame。返回原子元素 id。
 * 连到 Frame 本身的连线随之删除，子元素之间的连线保留。
 */
export function ungroupElements(doc: PleinDoc, frameId: string): string[] {
  const frame = doc.get(frameId)
  if (frame?.kind !== 'frame') return []
  const parentId = doc.effectiveParent(frame)
  return write(doc, () => {
    const kids = doc.children(frameId).map((el) => el.id)
    setParent(doc, kids, parentId)
    deleteElements(doc, [frameId])
    return kids
  })
}
