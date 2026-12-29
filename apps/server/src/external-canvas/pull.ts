import { randomUUID } from 'node:crypto'
import { createElements, updateElement, type NewElement } from '@plein/doc'
import type { ExternalContent, ExternalRow, ExternalTarget } from '@plein/protocol'
import { sha256 } from '../hash'
import type { DB } from '../storage/db'
import type { Rooms } from '../sync/rooms'
import { importCard, localCard, writeNativeCard } from './elements'
import { adoptGeneratedFields, linkStore, nextLinkBaseline } from './store'
import { connectReferences, referenceSnapshot, restoreNativeReferences } from './references'
import { sequenceNode } from '@plein/nodes'
import type { RemoteGroup, RemoteItem } from './provider'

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
  const baselines = new Map(
    linked.flatMap((link) =>
      link.remoteId ? [[link.remoteId, { ...link.baseline }] as const] : [],
    ),
  )
  const localByRemote = new Map<string, string>()
  for (const link of linked) if (link.remoteId) localByRemote.set(link.remoteId, link.localId)
  const saved = rooms.withDoc(canvasId, (doc) => {
    const changes = rows.map((row) => {
      if (!row.remote || !row.remoteId) throw new Error('远端节点已移除，请刷新后核对')
      const localId = row.localId ?? randomUUID()
      const current = doc.get(localId)
      if (current && (!localCard(current) || current.locked))
        throw new Error('Plein 节点已锁定或类型发生变化')
      const item = remoteItems.get(row.remoteId)
      const previous = current ? baselines.get(row.remoteId) : undefined
      const changedText = row.local?.text !== row.remote.text
      // The summary is the native structure's sync field. A title or position
      // edit alone must not trigger any structural reconciliation.
      const adoptNative =
        !!item?.native && (!current || (changedText && row.remote.text === item.fields.text))
      if (current && adoptNative) {
        if (previous) restoreNativeReferences(doc, current, previous, item, localByRemote)
        if (
          item.referencesIncomplete ||
          (!item.references && referenceSnapshot(previous)?.hasReferences)
        )
          throw new Error('平台只返回了部分引用，无法替换本地结构。请刷新后核对。')
        if (current.nodeType === 'plein/sequence') sequenceNode.params.parse(current.params)
      }
      const writeText = item?.native ? adoptNative : changedText
      // Validate native structure before reserving IDs or writing the title.
      // Yjs transactions group updates but cannot roll back a thrown error.
      const native = adoptNative
        ? importCard(row.kind, row.remote, item.audioMode, item.native)
        : undefined
      const baseline = nextLinkBaseline({ ...(row.baseline ?? row.remote) }, previous)
      baselines.set(row.remoteId, baseline)
      localByRemote.set(row.remoteId, localId)
      return {
        localId,
        remoteId: row.remoteId,
        fields: adoptGeneratedFields(row.remote, previous),
        adoptNative,
        native,
        writeText,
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
      const cards = changes.flatMap(
        ({ localId, remoteId, fields, kind, current, writeText, native }) => {
          if (current) {
            updateElement(doc, localId, { name: fields.title, ...fields.position })
            if (writeText) writeNativeCard(doc, current, fields, native)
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
              ...(native ?? importCard(kind, fields, item?.audioMode)),
              id: localId,
              parentId: position ? parent?.id : undefined,
              x: position ? position.x - (parent?.offsetX ?? 0) : right + (index % 4) * 448,
              y: position ? position.y - (parent?.offsetY ?? 0) : Math.floor(index / 4) * 400,
              ...(layout?.width && { w: layout.width }),
              ...(layout?.height && { h: layout.height }),
              zIndex: layout?.zIndex ?? 0,
            },
          ]
        },
      )
      if (cards.length) {
        cards.sort((a, b) => a.zIndex - b.zIndex)
        createElements(doc, cards)
      }
      const adopted = new Set(
        changes.filter((change) => change.adoptNative).map((change) => change.remoteId),
      )
      if (fresh.size || adopted.size)
        connectReferences(doc, items, localByRemote, fresh, adopted, baselines)
    }, doc.origin)
    return changes
  })
  if (!rooms.get(canvasId).persistNow()) throw new Error('Plein 画布尚未写入数据库，请刷新后核对')
  db.transaction((tx) => {
    const store = linkStore(tx, canvasId)
    const selected = new Set(saved.map((change) => change.remoteId))
    for (const { isNew, localId, remoteId } of saved) {
      const baseline = baselines.get(remoteId)!
      if (!isNew || referenceSnapshot(baseline)) store.updateBaseline(ref, localId, baseline)
    }
    // A newly imported source may complete previously accepted references.
    // Keep that target's field baseline unchanged.
    for (const link of linked) {
      if (!link.remoteId || selected.has(link.remoteId)) continue
      const baseline = baselines.get(link.remoteId)!
      if (referenceSnapshot(baseline) !== referenceSnapshot(link.baseline))
        store.updateBaseline(ref, link.localId, baseline)
    }
  })
  return saved.map(({ localId, remoteId }, i) => ({ rowId: rows[i]!.rowId, localId, remoteId }))
}
