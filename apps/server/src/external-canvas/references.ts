import { randomUUID } from 'node:crypto'
import {
  connect,
  elementPorts,
  inputEdges,
  removeEdges,
  reorderInputs,
  sequenceInstancesOf,
  setParam,
  type CanvasElement,
  type Edge,
  type PleinDoc,
  type SequenceInstance,
} from '@plein/doc'
import { sequenceNode } from '@plein/nodes'
import type { ExternalContent, ExternalReference } from '@plein/protocol'
import { sha256 } from '../hash'
import type { RemoteItem } from './provider'

/** Stored only in the link's JSON baseline. A manual wire, including one to
 * another linked node, is never owned merely because its endpoints match. */
interface ReferenceSnapshot {
  revision: string
  hasReferences: boolean
  edges: Pick<Edge, 'id' | 'from' | 'to'>[]
  clips?: string[]
  description?: string
}
type Baseline = ExternalContent & { referenceSnapshot?: ReferenceSnapshot }

export function referenceSnapshot(baseline?: Baseline) {
  return baseline?.referenceSnapshot
}

function referenceRevision(item: RemoteItem) {
  return sha256(
    JSON.stringify([
      item.referenceRevision,
      item.referencesIncomplete,
      (item.references ?? []).map((ref) => [
        ref.sourceId,
        ref.usage,
        ref.targetPort,
        ref.mediaType,
      ]),
    ]),
  )
}

/** Older native links stored source IDs in their immutable summary only.
 * On explicit adoption, recover ownership conservatively from that exact
 * snapshot. Never infer an old binding from the new remote graph. */
export function restoreNativeReferences(
  doc: PleinDoc,
  target: CanvasElement,
  previous: Baseline,
  item: RemoteItem,
  localByRemote: Map<string, string>,
) {
  if (previous.referenceSnapshot || previous.text !== target.params?.externalSummary) return
  const sources = new Set<string>()
  let hasReferences = false
  for (const line of previous.text.split('\n').reverse()) {
    if (!/^(?:主素材|辅助素材|音色|轨道 \d+) · /.test(line)) break
    hasReferences = true
    const source = localByRemote.get(line.split(' · ').at(-1)!)
    if (source) sources.add(source)
  }
  const edges = inputEdges(doc, target.id).filter((edge) => sources.has(edge.from[0]))
  const ids = new Set(edges.map((edge) => edge.id))
  const clips = sequenceInstancesOf(target).filter((clip) => clip.edgeId && ids.has(clip.edgeId))
  previous.referenceSnapshot = {
    revision: item.fields.text === previous.text ? referenceRevision(item) : '',
    hasReferences,
    edges,
    ...(clips.length ? { clips: clips.map((clip) => clip.clipInstanceId) } : {}),
  }
}

function resolveLinks(
  doc: PleinDoc,
  target: CanvasElement,
  refs: ExternalReference[],
  localByRemote: Map<string, string>,
  usesFrames: boolean,
) {
  return refs.flatMap((ref) => {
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
}

function sameOrder(a: string[], b: string[]) {
  return a.length === b.length && a.every((id, i) => id === b[i])
}

/** Place the accepted items in their own slots, preserving local additions.
 * A deferred source must never undo a manual reorder of the earlier batch. */
function inSlots<T>(current: T[], desired: T[], managed: (item: T) => boolean) {
  let next = 0
  return [
    ...current.flatMap((item) =>
      !managed(item) ? [item] : next < desired.length ? [desired[next++]!] : [],
    ),
    ...desired.slice(next),
  ]
}

function orderEdges(
  doc: PleinDoc,
  target: string,
  desired: Edge[],
  created: Set<string>,
  backfill: boolean,
) {
  const ports = new Map<string, Set<string>>()
  for (const edge of desired) {
    const ids = ports.get(edge.to[1]) ?? new Set()
    ids.add(edge.id)
    ports.set(edge.to[1], ids)
  }
  for (const [port, ids] of ports) {
    const current = inputEdges(doc, target, port).map((edge) => edge.id)
    const before = current.filter((id) => ids.has(id) && !created.has(id))
    if (
      backfill &&
      !sameOrder(
        before,
        [...ids].filter((id) => !created.has(id)),
      )
    )
      continue
    reorderInputs(
      doc,
      [target, port],
      inSlots(current, [...ids], (id) => ids.has(id)),
    )
  }
}

/** Edges represent sources. Repeated uses of a source are separate, editable
 * clip instances. Keep the existing settings of each surviving occurrence. */
function orderClips(
  doc: PleinDoc,
  target: string,
  desired: Edge[],
  created: Set<string>,
  previous: ReferenceSnapshot | undefined,
  backfill: boolean,
) {
  const element = doc.get(target)!
  const current = sequenceInstancesOf(element)
  const previousIds = new Set(previous?.clips)
  const managed = (clip: SequenceInstance) =>
    !clip.segment &&
    !!clip.edgeId &&
    (created.has(clip.edgeId) || previousIds.has(clip.clipInstanceId))
  const byEdge = new Map<string, SequenceInstance[]>()
  for (const clip of [...current].reverse()) {
    if (!managed(clip)) continue
    const instances = byEdge.get(clip.edgeId!) ?? []
    instances.push(clip)
    byEdge.set(clip.edgeId!, instances)
  }
  const clips: SequenceInstance[] = []
  for (const edge of desired) {
    if (edge.to[1] !== 'clips') continue
    const existing = byEdge.get(edge.id)?.pop()
    // Backfill only newly connected sources, never a deleted local occurrence.
    if (!existing && backfill && !created.has(edge.id)) continue
    clips.push(
      existing ?? {
        clipInstanceId: 'clip-' + randomUUID(),
        source: edge.from[0],
        port: edge.from[1],
        edgeId: edge.id,
        in: 0,
        sound: 'legacy',
      },
    )
  }
  const id = (clip: SequenceInstance) => clip.clipInstanceId
  const before = current.filter((clip) => managed(clip) && !created.has(clip.edgeId!))
  if (
    backfill &&
    !sameOrder(before.map(id), clips.filter((c) => !created.has(c.edgeId!)).map(id))
  ) {
    clips.splice(0, clips.length, ...before, ...clips.filter((c) => created.has(c.edgeId!)))
  }
  const next = inSlots(current, clips, managed)
  if (!sameOrder(current.map(id), next.map(id))) {
    sequenceNode.params.parse({ ...element.params, instanceVersion: 2, clips: next })
    setParam(doc, target, 'clips', next)
  }
  return clips.map(id)
}

export function connectReferences(
  doc: PleinDoc,
  items: RemoteItem[],
  localByRemote: Map<string, string>,
  imported: Set<string>,
  adopted: Set<string>,
  baselines: Map<string, Baseline>,
) {
  for (const item of items) {
    if (!item.native && (!item.references?.length || !['image', 'video'].includes(item.kind)))
      continue
    const baseline = baselines.get(item.id)
    if (!baseline) continue
    const refs = item.references ?? []
    const fresh = imported.has(item.id)
    const selected = fresh || (!!item.native && adopted.has(item.id))
    const backfill = !selected && refs.some((ref) => ref.sourceId && imported.has(ref.sourceId))
    if (!selected && !backfill) continue
    const previous = fresh ? undefined : baseline.referenceSnapshot
    const revision = referenceRevision(item)
    if (backfill && (item.referencesIncomplete || previous?.revision !== revision)) continue
    const targetId = localByRemote.get(item.id)
    const target = targetId && doc.get(targetId)
    if (!target || target.locked || !target.ports) continue
    const snapshot: ReferenceSnapshot = {
      revision,
      hasReferences: !!refs.length,
      edges: [],
      ...(item.native?.type === 'subject' ? { description: item.native.params.description } : {}),
    }
    if (backfill) snapshot.description = previous?.description
    if (selected && revision === previous?.revision) {
      baseline.referenceSnapshot = { ...previous, description: snapshot.description }
      continue
    }
    const usesFrames = refs.some((ref) => ref.usage === 'firstFrame' || ref.usage === 'lastFrame')
    const ordered = usesFrames
      ? [...refs].sort((a, b) => Number(a.usage === 'lastFrame') - Number(b.usage === 'lastFrame'))
      : refs
    const links = resolveLinks(doc, target, ordered, localByRemote, usesFrames)
    const key = (source: string, port: string) => JSON.stringify([source, port])
    const wanted = new Set(links.map(({ origin, targetPort }) => key(origin.id, targetPort.id)))
    const managed = new Map<string, Edge>()
    const stale: string[] = []
    // A local duplicate may still depend on the same source edge after its
    // originally imported occurrence is removed.
    const ownedClips = new Set(previous?.clips)
    const retained = new Set(
      sequenceInstancesOf(target).flatMap((clip) =>
        clip.edgeId && !ownedClips.has(clip.clipInstanceId) ? [clip.edgeId] : [],
      ),
    )
    for (const saved of previous?.edges ?? []) {
      const edge = doc.getEdge(saved.id)
      if (
        !edge ||
        edge.from[0] !== saved.from[0] ||
        edge.from[1] !== saved.from[1] ||
        edge.to[0] !== target.id ||
        edge.to[1] !== saved.to[1]
      )
        continue
      const address = key(edge.from[0], edge.to[1])
      if (selected && !wanted.has(address)) {
        if (!retained.has(edge.id)) stale.push(saved.id)
      } else managed.set(address, edge)
    }
    if (stale.length) removeEdges(doc, stale)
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
        (!fresh && target.params?.mode !== 'text')
      ) {
        if (fresh) baseline.referenceSnapshot = snapshot
        continue
      }
      setParam(doc, target.id, 'mode', mode)
    }
    // A local clip may already use this source. An imported occurrence can
    // share its edge without taking ownership of the edge or the local clip.
    const localClips = new Map<string, Edge>()
    if (item.native?.type === 'sequence') {
      for (const edge of inputEdges(doc, target.id, 'clips')) {
        const address = key(edge.from[0], edge.to[1])
        if (!managed.has(address)) localClips.set(key(edge.from[0], edge.from[1]), edge)
      }
    }
    const desired: Edge[] = []
    const created = new Set<string>()
    let connectedMedia = false
    for (const { origin, originPort, targetPort, ref } of links) {
      const address = key(origin.id, targetPort.id)
      let edge = managed.get(address)
      if (!edge && targetPort.id === 'clips') edge = localClips.get(key(origin.id, originPort.id))
      if (!edge && (usesFrames || selected || imported.has(ref.sourceId!))) {
        if (!targetPort.multiple && inputEdges(doc, target.id, targetPort.id).length) continue
        const added = connect(doc, [origin.id, originPort.id], [target.id, targetPort.id])
        if (!added) continue
        managed.set(address, added)
        created.add(added.id)
        edge = added
        if (originPort.type !== 'text') connectedMedia = true
      }
      if (edge) desired.push(edge)
    }
    if (backfill && !created.size) continue
    if (connectedMedia && !usesFrames && item.kind === 'video' && target.params?.mode === 'text')
      setParam(doc, target.id, 'mode', 'reference')
    const owned = desired.filter((edge) => managed.has(key(edge.from[0], edge.to[1])))
    orderEdges(doc, target.id, owned, created, backfill)
    if (item.native?.type === 'sequence')
      snapshot.clips = orderClips(doc, target.id, desired, created, previous, backfill)
    snapshot.edges = [...managed.values()].map(({ id, from, to }) => ({ id, from, to }))
    baseline.referenceSnapshot = snapshot
  }
}
