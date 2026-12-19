import { sha256 } from '../hash'
import {
  createElement,
  setParam,
  setResults,
  updateElement,
  type NodeResult,
  type PleinDoc,
} from '@plein/doc'
import { type ExternalTarget as Target, type RemoteMedia } from '@plein/protocol'
import type { AssetStore } from '../assets/store'
import { externalAudioPorts } from './elements'

export class SelectionChanged extends Error {}
type StoredAsset = Awaited<ReturnType<AssetStore['ingest']>>
export type MediaIdentity = Pick<RemoteMedia, 'nodeId' | 'assetId'>
export const mediaKey = (media: MediaIdentity) => JSON.stringify([media.nodeId, media.assetId])

function mediaElementId(canvas: string, ref: Target, media: MediaIdentity) {
  return (
    'el_external_' +
    sha256(JSON.stringify([canvas, ref.provider, ref.target, media.nodeId, media.assetId]))
  )
}

export function mediaLocation(
  doc: PleinDoc,
  canvas: string,
  ref: Target,
  target: string,
  media: RemoteMedia,
  sourceId?: string,
) {
  const id = mediaElementId(canvas, { ...ref, target }, media)
  const existing = doc.get(id) ?? doc.get(mediaElementId(canvas, ref, media))
  const source = sourceId ? doc.get(sourceId) : undefined
  const port = !existing && source && source.kind === 'node' ? source.ports?.outputs[0] : undefined
  const carrier = port?.type === media.kind ? source : undefined
  const audioCard =
    !existing &&
    media.kind === 'audio' &&
    media.audioNode &&
    source &&
    (source.kind === 'audio' ||
      (source.kind === 'markdown' &&
        !Array.from(doc.edges()).some(
          (edge) => edge.from[0] === source.id || edge.to[0] === source.id,
        )))
      ? source
      : undefined
  const result = (carrier ?? audioCard)?.results?.find((result) => result.id === id)
  const assetId =
    existing?.kind === media.kind
      ? existing.assetId
      : result?.value.type === media.kind
        ? result.value.assetId
        : undefined
  return { id, existing, carrier, audioCard, source, port, assetId }
}

export function placeMedia(
  doc: PleinDoc,
  canvas: string,
  ref: Target,
  target: string,
  media: RemoteMedia,
  asset: StoredAsset,
  sourceId?: string,
) {
  const { id, existing, carrier, audioCard, source, port, assetId } = mediaLocation(
    doc,
    canvas,
    ref,
    target,
    media,
    sourceId,
  )
  if (existing || assetId) {
    if (assetId !== asset.id) throw new SelectionChanged('已导入的元素使用了不同素材，请核对原件。')
    return { elementId: (existing ?? carrier ?? audioCard)!.id, assetId: asset.id, created: false }
  }
  const targetCard = carrier ?? (audioCard && !audioCard.assetId ? audioCard : undefined)
  if (targetCard) {
    if (targetCard.locked) throw new SelectionChanged('Plein 来源节点已锁定。')
    const result: NodeResult = {
      id,
      port: port?.id ?? 'audio',
      runId: id,
      at: Date.now(),
      value: { type: media.kind, assetId: asset.id, mime: asset.mime },
    }
    doc.ydoc.transact(() => {
      if (targetCard === audioCard) {
        if (targetCard.kind === 'markdown') doc.mutable(targetCard.id)!.set('kind', 'audio')
        updateElement(doc, targetCard.id, { assetId: asset.id, ports: externalAudioPorts })
        setParam(doc, targetCard.id, 'preserveMediaSize', true)
      }
      setResults(doc, targetCard.id, [...(targetCard.results ?? []), result])
    }, doc.origin)
    return { elementId: targetCard.id, assetId: asset.id, created: true }
  }
  const parentId = source?.parentId ?? null
  const x = doc.children(parentId).reduce((max, el) => Math.max(max, el.x + el.w + 32), 0)
  createElement(doc, {
    id,
    kind: media.kind,
    x,
    y: source?.y ?? 0,
    w: 320,
    h:
      asset.width && asset.height
        ? Math.max(1, Math.round((320 * asset.height) / asset.width))
        : media.kind === 'audio'
          ? 80
          : 180,
    assetId: asset.id,
    name: media.title,
    parentId,
  })
  return { elementId: id, assetId: asset.id, created: true }
}
