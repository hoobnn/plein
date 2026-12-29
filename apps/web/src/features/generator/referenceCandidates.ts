import type { Engine } from '@plein/canvas-core'
import {
  type CanvasElement,
  currentResult,
  elementMedia,
  elementPorts,
  type Port,
} from '@plein/doc'
import type { Catalog } from '@plein/protocol'
import { outlineFullTitle } from '../../canvas/outline'

/**
 * 画布参考的候选：别的节点上能接进本节点媒体口的输出。
 *
 * 排除三类：本节点自己、能接的端口已经占满（单入口）、
 * 同一个输出已经接过一次（避免重复引用）。
 */
export interface ReferenceCandidate {
  sourceId: string
  sourceName: string
  outputId: string
  /** 输出端口的类型，用来选图标 */
  outputType: string
  /** 接到本节点的端口标签 */
  portLabel: string
  portId: string
  portType: string
  /** 已有图片或视频时的素材，列表里显示缩略图 */
  media?: { assetId: string; kind: 'image' | 'video' }
}

function mediaFor(source: CanvasElement, output: Port): Pick<ReferenceCandidate, 'media'> {
  if (source.kind === 'node') {
    const value = currentResult(source, output.id)?.value
    return value &&
      (value.type === 'image' || value.type === 'video') &&
      (output.type === 'any' || output.type === value.type)
      ? { media: { assetId: value.assetId, kind: value.type } }
      : {}
  }
  const media = elementMedia(source)
  return media && media.kind === output.type && (media.kind === 'image' || media.kind === 'video')
    ? { media: { assetId: media.assetId, kind: media.kind } }
    : {}
}

/** 候选按名字与端口标签搜索 */
export function filterReferenceCandidates(
  candidates: ReferenceCandidate[],
  query: string,
): ReferenceCandidate[] {
  const q = query.trim().toLocaleLowerCase()
  if (!q) return candidates
  return candidates.filter((c) => `${c.sourceName} ${c.portLabel}`.toLocaleLowerCase().includes(q))
}

/** 列出能接进本节点的画布参考候选；已有素材的排在前面，还没生成的也能先连上 */
export function referenceCandidates(
  engine: Engine,
  el: { id: string },
  media: Array<{ id: string; type: string; label: string; multiple?: boolean }>,
  catalog: Catalog | null = null,
): ReferenceCandidate[] {
  if (!media.length) return []
  // 只扫一遍连线，按目标端口、来源元素、输出口查重。候选顺序仍由元素与端口顺序决定。
  const connected = new Map<string, Map<string, Set<string>>>()
  for (const { from, to } of engine.doc.edges()) {
    if (to[0] !== el.id) continue
    const sources = connected.get(to[1]) ?? new Map<string, Set<string>>()
    const outputs = sources.get(from[0]) ?? new Set<string>()
    sources.set(from[0], outputs.add(from[1]))
    connected.set(to[1], sources)
  }
  const availablePorts = media.filter((port) => port.multiple || !connected.has(port.id))
  if (!availablePorts.length) return []
  const found: ReferenceCandidate[] = [...engine.doc.elements()].flatMap((source) =>
    source.id === el.id
      ? []
      : (elementPorts(source)?.outputs ?? []).flatMap((output) =>
          availablePorts
            .filter(
              (port) =>
                (port.type === output.type || port.type === 'any' || output.type === 'any') &&
                !connected.get(port.id)?.get(source.id)?.has(output.id),
            )
            .map((port) => ({
              sourceId: source.id,
              sourceName: outlineFullTitle(engine.doc, source, catalog),
              outputId: output.id,
              outputType: output.type,
              portLabel: port.label,
              portId: port.id,
              portType: port.type,
              ...mediaFor(source, output),
            })),
        ),
  )
  return found.sort((a, b) => Number(!!b.media) - Number(!!a.media))
}
