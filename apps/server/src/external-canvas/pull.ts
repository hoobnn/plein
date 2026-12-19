import { randomUUID } from 'node:crypto'
import {
  connect,
  createElements,
  elementPorts,
  inputEdges,
  removeEdges,
  setParam,
  updateElement,
  type NewElement,
  type PleinDoc,
} from '@plein/doc'
import type { ExternalContent, ExternalRow, ExternalTarget } from '@plein/protocol'
import { sha256 } from '../hash'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { importCard, localCard, writeNativeCard } from './elements'
import { linkStore } from './store'
import type { RemoteGroup, RemoteItem } from './provider'

function connectReferences(
  doc: PleinDoc,
  items: RemoteItem[],
  localByRemote: Map<string, string>,
  imported: Set<string>,
) {
  for (const item of items) {
    if (!item.references?.length || (!['image', 'video'].includes(item.kind) && !item.native))
      continue
    const targetId = localByRemote.get(item.id)
    const target = targetId && doc.get(targetId)
    if (!target || target.locked || !target.ports) continue
    const freshTarget = imported.has(item.id)
    // Frame slots use the order in the images port. Only wire them when every slot
    // is resolved together and the target has no existing image connections.
    const usesFrames = item.references.some(
      (ref) => ref.usage === 'firstFrame' || ref.usage === 'lastFrame',
    )
    const refs = usesFrames
      ? [...item.references].sort(
          (a, b) => Number(a.usage === 'lastFrame') - Number(b.usage === 'lastFrame'),
        )
      : item.references
    const links = refs.flatMap((ref) => {
      if (
        !ref.sourceId ||
        (!ref.targetPort && !['firstFrame', 'lastFrame', 'reference'].includes(ref.usage))
      )
        return []
      const originId = localByRemote.get(ref.sourceId)
      const origin = originId && doc.get(originId)
      if (!origin || origin.id === target.id) return []
      const originPort = elementPorts(origin)?.outputs[0]
      const targetPort =
        originPort &&
        target.ports?.inputs.find((port) =>
          ref.targetPort ? port.id === ref.targetPort : port.type === originPort.type,
        )
      if (
        !originPort ||
        (ref.mediaType && ref.mediaType !== originPort.type) ||
        !targetPort ||
        (!ref.targetPort && !targetPort.multiple) ||
        (usesFrames && originPort.type !== 'image')
      )
        return []
      return [{ origin, originPort, targetPort, ref }]
    })
    if (item.native) {
      const remoteByLocal = new Map(
        [...localByRemote.entries()].map(([remoteId, localId]) => [localId, remoteId]),
      )
      const desired = new Set(
        refs.flatMap((ref) => {
          if (!ref.sourceId || !ref.targetPort) return []
          const localId = localByRemote.get(ref.sourceId)
          return localId ? [`${localId}|${ref.targetPort}`] : []
        }),
      )
      const stale = inputEdges(doc, target.id).filter((edge) => {
        const remoteId = remoteByLocal.get(edge.from[0])
        return remoteId !== undefined && !desired.has(`${edge.from[0]}|${edge.to[1]}`)
      })
      if (stale.length)
        removeEdges(
          doc,
          stale.map((edge) => edge.id),
        )
    }
    if (usesFrames) {
      const usages = links.map(({ ref }) => ref.usage).join('/')
      const mode =
        usages === 'firstFrame/lastFrame'
          ? 'frames'
          : usages === 'firstFrame'
            ? 'image'
            : usages === 'lastFrame'
              ? 'lastFrame'
              : undefined
      if (
        !mode ||
        item.kind !== 'video' ||
        links.length !== refs.length ||
        new Set(links.map(({ origin }) => origin.id)).size !== links.length ||
        inputEdges(doc, target.id, 'images').length ||
        (!freshTarget &&
          (target.params?.mode !== 'text' || !links.some(({ ref }) => imported.has(ref.sourceId!))))
      )
        continue
      setParam(doc, target.id, 'mode', mode)
    }
    let connectedMedia = false
    for (const { origin, originPort, targetPort, ref } of links) {
      if (usesFrames || freshTarget || item.native || imported.has(ref.sourceId!)) {
        const edge = connect(doc, [origin.id, originPort.id], [target.id, targetPort.id])
        if (edge && originPort.type !== 'text') connectedMedia = true
      }
    }
    if (connectedMedia && !usesFrames && item.kind === 'video' && target.params?.mode === 'text')
      setParam(doc, target.id, 'mode', 'reference')
  }
}

/** Revisions are checked before entering here. No asynchronous work between validation and the Yjs transaction. */
export function pullRows(
  db: DB,
  rooms: Rooms,
  canvasId: string,
  ref: ExternalTarget,
  rows: (ExternalRow & { baseline?: ExternalContent })[],
  items: RemoteItem[] = [],
  groups: RemoteGroup[] = [],
) {
  const remoteItems = new Map(items.map((item) => [item.id, item]))
  const linked = linkStore(db, canvasId).list(ref)
  const saved = rooms.withDoc(canvasId, (doc) => {
    const changes = rows.map((row) => {
      if (!row.remote || !row.remoteId) throw new Error('远端节点已移除，请刷新后核对')
      const localId = row.localId ?? randomUUID()
      const current = doc.get(localId)
      if (current && (!localCard(current) || current.locked))
        throw new Error('Plein 节点已锁定或类型发生变化')
      return {
        localId,
        remoteId: row.remoteId,
        fields: row.remote,
        baseline: row.baseline ?? row.remote,
        kind: row.kind,
        current,
        isNew: !row.localId,
      }
    })
    // Reserve identities first. A crash before Yjs persistence leaves a recoverable missing-local link.
    db.transaction((tx) => {
      const store = linkStore(tx, canvasId)
      for (const change of changes)
        if (change.isNew)
          store.save({
            ...ref,
            canvasId,
            localId: change.localId,
            remoteId: change.remoteId,
            operationId: randomUUID(),
            baseline: change.fields,
          })
    })
    doc.ydoc.transact(() => {
      let right = Array.from(doc.elements()).reduce(
        (max, el) => (el.parentId ? max : Math.max(max, el.x + el.w + 32)),
        0,
      )
      const fresh = new Set(
        changes.filter((change) => !change.current).map((change) => change.remoteId),
      )
      const grouped = new Set(groups.flatMap((group) => group.members))
      for (const change of changes) {
        const item = remoteItems.get(change.remoteId)
        const layout = item?.layout
        if (!change.current && layout && !grouped.has(change.remoteId) && !item?.groupId)
          right = Math.max(right, layout.x + (layout.width ?? 384) + 32)
      }
      const parents = new Map<string, { id: string; offsetX: number; offsetY: number }>()
      const frames: NewElement[] = []
      for (const group of groups) {
        if (!group.members.some((id) => fresh.has(id))) continue
        const id =
          'el_external_group_' + sha256(JSON.stringify([ref.provider, ref.target, group.id]))
        const frame = doc.get(id)
        if (frame && (frame.kind !== 'frame' || frame.locked)) continue
        const children = group.members.flatMap((member) => {
          const layout = remoteItems.get(member)?.layout
          return layout ? [layout] : []
        })
        const offsetX = group.layout ? 0 : Math.min(0, ...children.map((child) => child.x)) - 32
        const offsetY = group.layout ? 0 : Math.min(0, ...children.map((child) => child.y)) - 32
        for (const member of group.members) parents.set(member, { id, offsetX, offsetY })
        if (!frame) {
          const layout = group.layout
          const w =
            layout?.width ??
            Math.max(320, ...children.map((child) => child.x + (child.width ?? 384))) - offsetX + 32
          const h =
            layout?.height ??
            Math.max(180, ...children.map((child) => child.y + (child.height ?? 180))) -
              offsetY +
              32
          frames.push({
            id,
            kind: 'frame',
            name: group.title,
            x: layout?.x ?? right,
            y: layout?.y ?? 0,
            w,
            h,
          })
          right = Math.max(right, (layout?.x ?? right) + w + 32)
        }
      }
      if (frames.length) createElements(doc, frames)
      let fallback = 0
      const cards = changes.flatMap(({ localId, remoteId, fields, kind, current }) => {
        if (current) {
          updateElement(doc, localId, { name: fields.title, ...fields.position })
          writeNativeCard(doc, current, fields, remoteItems.get(remoteId)?.native)
          return []
        }
        const item = remoteItems.get(remoteId)
        const parent = parents.get(remoteId)
        const layout = item?.layout
        const position =
          fields.position ?? (layout && (parent || !grouped.has(remoteId)) ? layout : undefined)
        const index = position ? 0 : fallback++
        return [
          {
            ...importCard(kind, fields, item?.audioMode, item?.native),
            id: localId,
            parentId: position ? parent?.id : undefined,
            x: position ? position.x - (parent?.offsetX ?? 0) : right + (index % 4) * 448,
            y: position ? position.y - (parent?.offsetY ?? 0) : Math.floor(index / 4) * 400,
            ...(layout?.width && { w: layout.width }),
            ...(layout?.height && { h: layout.height }),
            zIndex: layout?.zIndex ?? 0,
          },
        ]
      })
      if (cards.length) {
        cards.sort((a, b) => a.zIndex - b.zIndex)
        createElements(doc, cards)
      }
      const localByRemote = new Map<string, string>()
      for (const link of linked) if (link.remoteId) localByRemote.set(link.remoteId, link.localId)
      for (const change of changes) localByRemote.set(change.remoteId, change.localId)
      if (cards.length || changes.some((change) => remoteItems.get(change.remoteId)?.native))
        connectReferences(doc, items, localByRemote, fresh)
    }, doc.origin)
    return changes
  })
  if (!rooms.get(canvasId).persistNow()) throw new Error('Plein 画布尚未写入数据库，请刷新后核对')
  const store = linkStore(db, canvasId)
  for (const { isNew, localId, baseline } of saved)
    if (!isNew) store.updateBaseline(ref, localId, baseline)
  return saved.map(({ localId, remoteId }, i) => ({ rowId: rows[i]!.rowId, localId, remoteId }))
}
