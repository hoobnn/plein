import { FlowGraph } from '@plein/flow'
import { SEQUENCE_TYPE, sequenceNode } from '@plein/nodes'
import { isSequenceInstance, type Edge, type PleinDoc, type ResultValue } from '@plein/doc'
import type { PortValue } from '@plein/plugin-sdk'
import { mentionEdges } from './mentions'
import type { PluginHost } from '../plugins/host'

/** 调度和实际取值共用。未使用的连线仍由输入面板单独列入「未送入」。 */
export function executionEdgeAllowed(doc: PleinDoc, edge: Edge) {
  const target = doc.get(edge.to[0])
  if (
    target?.nodeType === 'plein/video' &&
    (target.params?.mode ?? 'text') === 'text' &&
    edge.to[1] === 'images'
  )
    return false
  if (
    target?.nodeType !== SEQUENCE_TYPE ||
    (target.nodeVersion ?? 1) < 2 ||
    target.params?.instanceVersion !== 2
  )
    return true
  if (!['clips', 'dialogue', 'sfx'].includes(edge.to[1])) return true
  const parsed = sequenceNode.params.safeParse(target.params)
  if (!parsed.success || !parsed.data.clips.every(isSequenceInstance)) return false
  const rows = parsed.data.clips
  if (rows.some((row) => row.segment && row.sound === 'legacy')) return false
  if (edge.to[1] === 'clips')
    return rows.some(
      (row) =>
        !row.segment &&
        row.source === edge.from[0] &&
        row.port === edge.from[1] &&
        (!row.edgeId || row.edgeId === edge.id),
    )
  if (rows.some((row) => row.sound === 'legacy')) return true
  return rows.some((row) =>
    edge.to[1] === 'dialogue'
      ? row.sound !== 'native' && [row.dialogue, ...(row.more ?? [])].includes(edge.from[0])
      : row.sfx === edge.from[0],
  )
}

/** 可以进入调度图的连线 */
export function executionEdges(doc: PleinDoc) {
  return [...doc.edges()].filter((edge) => executionEdgeAllowed(doc, edge))
}

/** 完整依赖图用于分析修改范围，传入 host 时按实际媒体需求调度。 */
export function runGraph(doc: PleinDoc, host?: PluginHost) {
  return new FlowGraph([...executionEdges(doc), ...mentionEdges(doc, host)])
}

/** 端口值转成可发布的结果值 */
export function toPortValue(v: ResultValue): PortValue {
  if (v.type === 'text' || v.type === 'json') return v
  const out: PortValue = { type: v.type, assetId: v.assetId, kind: v.type, mime: v.mime }
  if (v.caption) out.caption = v.caption
  if (v.compositionSource) out.compositionSource = v.compositionSource
  return out
}

/** 端口值转回结果值 */
export function toResultValue(v: PortValue): ResultValue {
  if (v.type === 'text') return { type: 'text', text: v.text }
  if (v.type === 'json') return { type: 'json', value: v.value }
  const out: ResultValue = { type: v.type, assetId: v.assetId, mime: v.mime }
  if (v.caption) out.caption = v.caption
  if (v.compositionSource) out.compositionSource = v.compositionSource
  return out
}
