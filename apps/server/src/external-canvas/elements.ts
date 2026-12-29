import { nodeElementOf } from '@plein/capabilities'
import {
  AUDIO_SIZE,
  setParam,
  setParams,
  setText,
  updateElement,
  type CanvasElement,
  type NewElement,
  type PleinDoc,
} from '@plein/doc'
import {
  characterNode,
  imageNode,
  musicNode,
  sceneNode,
  sequenceNode,
  speechNode,
  subjectNode,
  videoNode,
} from '@plein/nodes'
import { describeNode } from '@plein/plugin-sdk'
import type { RemoteItem, RemoteNative, SyncFields } from './provider'
import { referenceSnapshot } from './references'

const native = [
  { kind: 'role', field: 'description', node: characterNode },
  { kind: 'scene', field: 'description', node: sceneNode },
  { kind: 'image', field: 'prompt', node: imageNode },
  { kind: 'video', field: 'prompt', node: videoNode },
  { kind: 'audio', audioMode: 'tts', field: 'text', node: speechNode },
  { kind: 'audio', audioMode: 'music', field: 'prompt', node: musicNode },
].map(({ node, ...rule }) => ({ ...rule, desc: describeNode(node, 'plein/core') }))
const subjectDesc = describeNode(subjectNode, 'plein/core')
const sequenceDesc = describeNode(sequenceNode, 'plein/core')

export const externalAudioPorts = {
  inputs: [],
  outputs: [{ id: 'audio', label: '音频', type: 'audio' as const }],
}

function legacyDescription(summary: string) {
  const lines = summary.split('\n')
  if (lines[0] !== '即梦主体素材摘要') return
  while (/^(?:主素材|音色|辅助素材) · /.test(lines.at(-1)!)) lines.pop()
  return lines.slice(1).join('\n')
}

export function localCard(el: CanvasElement, baseline?: SyncFields) {
  if (el.kind === 'markdown') return { kind: 'text', text: el.text ?? '' }
  if (el.kind === 'audio') return { kind: 'audio', text: el.text ?? '' }
  if (el.kind !== 'node') return
  const def = native.find((n) => n.desc.type === el.nodeType)
  const field =
    el.nodeType === 'plein/text'
      ? 'text'
      : el.nodeType === subjectDesc.type
        ? 'description'
        : el.nodeType === sequenceDesc.type
          ? 'externalSummary'
          : def?.field
  if (!field) return
  const text = el.params?.[field]
  if (text !== undefined && typeof text !== 'string') return
  // The editable field is only one part of the remote subject summary.
  // Older links predate the stored description. Match the corresponding
  // whole lines in their immutable summary until their next pull.
  const summary = el.params?.externalSummary
  if (baseline && el.nodeType === subjectDesc.type && typeof summary === 'string') {
    const original = referenceSnapshot(baseline)?.description ?? legacyDescription(summary)
    const description = text ?? ''
    if (description === original) return { kind: 'text', field, text: summary }
    // Compare edited descriptions in the same representation as the remote.
    // Keep the accepted bindings, so convergent edits are not conflicts.
    if (original !== undefined) {
      const prefix = (value: string) => (value ? '即梦主体素材摘要\n' + value : '即梦主体素材摘要')
      const before = prefix(original)
      if (summary === before || summary.startsWith(before + '\n'))
        return { kind: 'text', field, text: prefix(description) + summary.slice(before.length) }
    }
  }
  return { kind: def?.kind ?? 'text', field, text: text ?? '' }
}

export function importCard(
  kind: string,
  fields: SyncFields,
  audioMode?: RemoteItem['audioMode'],
  remoteNative?: RemoteNative,
): Omit<NewElement, 'x' | 'y'> {
  if (remoteNative?.type === 'subject') {
    const params = subjectNode.params.parse({
      ...subjectDesc.defaults,
      ...remoteNative.params,
      externalSummary: remoteNative.params.externalSummary ?? fields.text,
    })
    return { ...nodeElementOf(subjectDesc, params), name: fields.title }
  }
  if (remoteNative?.type === 'sequence') {
    const params = sequenceNode.params.parse({
      ...sequenceDesc.defaults,
      ...remoteNative.params,
      // Remote source IDs are not local clip instances. The reference pass
      // attaches the local edges and materializes every occurrence.
      instanceVersion: 2,
      clips: [],
      externalSummary: remoteNative.params.externalSummary || fields.text,
    })
    return { ...nodeElementOf(sequenceDesc, params), name: fields.title }
  }
  const rule = native.find((n) => n.kind === kind && n.audioMode === audioMode)
  if (!rule && kind === 'audio')
    return {
      kind: 'audio',
      name: fields.title,
      text: fields.text,
      ...AUDIO_SIZE,
      ports: externalAudioPorts,
      params: { preserveMediaSize: true },
    }
  if (!rule) return { kind: 'markdown', name: fields.title, text: fields.text, w: 384, h: 180 }
  return {
    ...nodeElementOf(rule.desc, { ...rule.desc.defaults, [rule.field]: fields.text }),
    name: fields.title,
  }
}

export function writeCardText(doc: PleinDoc, el: CanvasElement, text: string) {
  const card = localCard(el)
  if (!card) throw new Error('Plein 节点类型已变化，请重新核对')
  if (card.field) setParam(doc, el.id, card.field, text)
  else setText(doc, el.id, text)
}

/** 用适配器最新的原生结构刷新已导入节点，保留元素 ID、位置和外部绑定。 */
export function writeNativeCard(
  doc: PleinDoc,
  el: CanvasElement,
  fields: SyncFields,
  next?: ReturnType<typeof importCard>,
) {
  if (next?.kind !== 'node') return writeCardText(doc, el, fields.text)
  if (next.nodeType === el.nodeType) {
    const keys =
      next.nodeType === sequenceDesc.type
        ? ['externalSummary', 'externalTracks']
        : ['externalSummary', 'description', 'subjectType']
    const patch = Object.fromEntries(
      keys
        .filter((key) => JSON.stringify(el.params?.[key]) !== JSON.stringify(next.params?.[key]))
        .map((key) => [key, next.params?.[key]]),
    )
    if (Object.keys(patch).length) setParams(doc, el.id, patch)
    return
  }
  updateElement(doc, el.id, {
    kind: 'node',
    name: fields.title,
    nodeType: next.nodeType,
    nodeVersion: next.nodeVersion,
    ports: next.ports,
  })
  setParams(doc, el.id, next.params ?? {})
}
