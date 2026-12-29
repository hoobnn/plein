import { currentResult } from '@plein/doc'
import type { InputSentReference, InputUnsentReference, PreparedInput } from '@plein/protocol'
import type { NodeInfo, Upstream } from '../../canvas/nodes'

export interface ReferenceLink {
  port: NodeInfo['inputs'][number]
  u: Upstream
}

export type LinkedReference = InputSentReference & { link?: ReferenceLink }

/** 同素材可以有多个元素、多个输出口。已知的身份都要匹配，旧记录缺字段时也不能猜第一条。 */
export function referenceLink(
  links: ReferenceLink[],
  item: {
    source?: string
    sourcePort?: string
    port?: string
    type?: InputSentReference['kind']
    assetId?: string
  },
): ReferenceLink | undefined {
  if (!item.source && !item.assetId) return
  let match: ReferenceLink | undefined
  for (const link of links) {
    const { port, u } = link
    if (item.port && item.port !== port.id) continue
    if (item.source && item.source !== u.source.id) continue
    if (item.sourcePort && item.sourcePort !== u.sourcePort) continue
    if (item.type && item.type !== (u.value?.type ?? port.type)) continue
    if (item.assetId && (!u.value || !('assetId' in u.value) || item.assetId !== u.value.assetId))
      continue
    if (match) return
    match = link
  }
  return match
}

/** 未送入清单只能管理明确来自连线的项，不能用绑定的素材 ID 操作另一个同素材元素。 */
export function unsentReferences(
  prepared: PreparedInput | null | undefined,
  links: ReferenceLink[],
  sent: LinkedReference[],
): Array<InputUnsentReference & { link?: ReferenceLink }> {
  const shown = new Set(sent.flatMap((item) => (item.link ? [item.link.u.edgeId] : [])))
  const items = (prepared?.unsent ?? []).map((item) => {
    const link =
      item.origins.includes('edge') && !item.origins.includes('preset')
        ? referenceLink(links, {
            source: item.elementId,
            assetId: item.assetId,
            // 服务端的缺图连线没有资产 ID。同一视频节点的视频口不应认领尾帧的操作。
            type: item.reason === 'no_image' ? 'image' : undefined,
          })
        : undefined
    if (!link || shown.has(link.u.edgeId)) return { ...item, link: undefined }
    shown.add(link.u.edgeId)
    return { ...item, link }
  })
  // 准备失败时服务端可能只列出图片。遗漏的媒体连线仍可在这里管理，不占用送入编号。
  if (prepared?.status === 'unprepared') {
    for (const link of links) {
      const { u, port } = link
      if (shown.has(u.edgeId)) continue
      if (!['image', 'video', 'audio'].includes(u.value?.type ?? port.type)) continue
      const message = u.value
        ? '输入准备失败，暂未送入'
        : u.source.adopted === null && u.source.results?.length
          ? '有候选待采用，请先采用结果'
          : currentResult(u.source) && u.outputLabel
            ? `当前候选缺少「${u.outputLabel}」输出`
            : '上游还没有结果'
      items.push({
        elementId: u.source.id,
        name: u.source.name ?? port.label,
        ...(u.value && 'assetId' in u.value ? { assetId: u.value.assetId } : {}),
        reason: 'not_sent',
        message,
        origins: ['edge'],
        link,
      })
    }
  }
  return items
}
