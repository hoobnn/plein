import type { PleinDoc } from '../doc'
import type { CanvasElement, NodeResult } from '../types'
import { isRejectedResult } from './review-types'

/**
 * 同组关联：按候选关联键（outputGroup）取同次运行的指定端口结果；
 * 旧数据没有关联键时只有跨端口唯一配对才兼容，不猜第一条。
 */
export function relatedResult(
  all: readonly NodeResult[],
  chosen: NodeResult,
  port: string,
): NodeResult | undefined {
  const related = all.filter((r) => r.runId === chosen.runId)
  const list = related.filter((r) => r.port === port)
  if (chosen.outputGroup !== undefined) {
    const group = related.filter((r) => r.outputGroup === chosen.outputGroup)
    const outputs = group.filter((r) => r.port === port)
    return group.filter((r) => r.port === chosen.port).length === 1 && outputs.length === 1
      ? outputs[0]
      : undefined
  }
  return related.filter((r) => r.port === chosen.port).length === 1 &&
    list.length === 1 &&
    list[0]!.outputGroup === undefined
    ? list[0]
    : undefined
}

/**
 * 当前生效的结果：显式 null 表示尚未采用；未指定时使用最新的，可按输出端口筛选。
 * 按端口取时跟随采用候选的关联组；旧结果只有跨端口唯一配对时才兼容按运行关联。
 * 候选没有对应输出时就是没有，不拿同次其他候选或更早的结果凑数。
 */
export function currentResult(el: CanvasElement, port?: string): NodeResult | undefined {
  if (el.adopted === null) return undefined
  const all = el.results ?? []
  // 没有显式采用时按最新候选兼容，但跳过人工判为不通过的候选。
  const chosen =
    all.find((r) => r.id === el.adopted) ?? all.find((r) => !isRejectedResult(el, r.id))
  // 协作合并后显式采用与判废可能同时存在；副输出也要按自己的审片结论过滤。
  if (!chosen || isRejectedResult(el, chosen.id)) return undefined
  if (port === undefined || chosen.port === port) return chosen
  const related = relatedResult(all, chosen, port)
  return related && !isRejectedResult(el, related.id) ? related : undefined
}

/**
 * 删除这些结果后，节点各输出端口的当前结果是否会改变。
 * 删除显式采用项，或拆除旧数据里按运行推断的唯一配对时返回 true。
 */
export function removalChangesCurrent(el: CanvasElement, resultIds: ReadonlySet<string>): boolean {
  const all = el.results ?? []
  const removed = new Set(all.filter((r) => resultIds.has(r.id)).map((r) => r.id))
  if (removed.size === 0) return false
  const after: CanvasElement = {
    ...el,
    results: all.filter((r) => !removed.has(r.id)),
    adopted: typeof el.adopted === 'string' && removed.has(el.adopted) ? null : el.adopted,
  }
  for (const port of new Set(all.map((r) => r.port))) {
    if (currentResult(el, port)?.id !== currentResult(after, port)?.id) return true
  }
  return false
}

/** 节点展示与播放入口使用主输出；采用副输出时仍取同一候选的主输出。无端口声明时兼容旧结果。 */
export function primaryResult(el: CanvasElement): NodeResult | undefined {
  return currentResult(el, el.ports?.outputs[0]?.id)
}

/** 元素当前展示的媒体：素材元素取自身资产，节点取主输出的图片 / 视频 / 音频结果。 */
export function elementMedia(
  el: CanvasElement,
): { assetId: string; kind: 'image' | 'video' | 'audio' } | null {
  if (el.kind === 'node') {
    const v = primaryResult(el)?.value
    return v && (v.type === 'image' || v.type === 'video' || v.type === 'audio')
      ? { assetId: v.assetId, kind: v.type }
      : null
  }
  if ((el.kind === 'image' || el.kind === 'video' || el.kind === 'audio') && el.assetId)
    return { assetId: el.assetId, kind: el.kind }
  return null
}

/** 元素展示的视频：视频元素本身，或当前结果是视频的节点；其他情况为 undefined */
export function videoAssetOf(el: CanvasElement | undefined): string | undefined {
  const m = el && elementMedia(el)
  return m?.kind === 'video' ? m.assetId : undefined
}

/** 生成历史里的一项：哪个节点的哪个媒体结果 */
export interface HistoryEntry {
  elementId: string
  result: NodeResult & { value: Extract<NodeResult['value'], { assetId: string }> }
  /** 是否是该输出端口当前生效的结果 */
  adopted: boolean
}

/** 各输出端口当前生效的结果；同一候选的主输出和副输出可同时生效。 */
export function adoptedResultIds(el: CanvasElement): Set<string> {
  const ids = new Set<string>()
  for (const port of new Set(el.results?.map((r) => r.port))) {
    const result = currentResult(el, port)
    if (result) ids.add(result.id)
  }
  return ids
}

/** 全画布节点的图片 / 视频 / 音频结果，按生成时间新到旧（同一时间按节点内顺序） */
export function resultHistory(doc: PleinDoc): HistoryEntry[] {
  const out: HistoryEntry[] = []
  for (const el of doc.elements()) {
    if (el.kind !== 'node' || !el.results?.length) continue
    const current = adoptedResultIds(el)
    for (const r of el.results) {
      if (r.value.type === 'text' || r.value.type === 'json') continue
      out.push({
        elementId: el.id,
        result: r as HistoryEntry['result'],
        adopted: current.has(r.id),
      })
    }
  }
  return out.sort((a, b) => b.result.at - a.result.at)
}
