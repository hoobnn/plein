import {
  type CanvasElement,
  connect,
  createElement,
  type Edge,
  elementPorts,
  inputEdges,
  type NewElement,
  nodeSize,
  parseAspect,
  type PleinDoc,
  removeEdges,
} from '@plein/doc'
import { CAST_NODE_TYPES, type CastKind } from '@plein/nodes'
import { REFERENCE_IMAGES } from './cast'
import type { NodeFactory } from './nodes'

/**
 * 主体（人物、场景、道具……）的图片：对用户就是「这个主体的几张图」，
 * 画布上仍是连进设定卡 references 的图片元素和生成节点。
 */

const REFERENCES = 'references'
const GAP = 40
const UPLOAD_W = 180

const kindOf = (nodeType: string | undefined) =>
  (Object.keys(CAST_NODE_TYPES) as CastKind[]).find((kind) => CAST_NODE_TYPES[kind] === nodeType)

/** 卡片左边、下边依次找空位，都占着就放到同组元素的最下方，不压住已有内容 */
function freeSpot(doc: PleinDoc, card: CanvasElement, w: number, h: number) {
  const siblings = [...doc.elements()].filter(
    (el) => el.parentId === card.parentId && el.kind !== 'frame',
  )
  const free = (x: number, y: number) =>
    siblings.every((el) => x + w <= el.x || el.x + el.w <= x || y + h <= el.y || el.y + el.h <= y)
  const spots = [
    { x: card.x - GAP - w, y: card.y },
    { x: card.x, y: card.y + card.h + GAP },
    { x: card.x, y: Math.max(...siblings.map((el) => el.y + el.h)) + GAP },
  ]
  const spot = spots.find(({ x, y }) => free(x, y)) ?? spots[2]!
  return { x: Math.round(spot.x), y: Math.round(spot.y) }
}

/** 连进设定卡的生成图片节点；没有时返回空 */
export function subjectImageNode(doc: PleinDoc, cardId: string): CanvasElement | undefined {
  for (const edge of inputEdges(doc, cardId, REFERENCES)) {
    const source = doc.get(edge.from[0])
    if (source?.nodeType === 'plein/image') return source
  }
  return undefined
}

/** 主体图的提示词：固定的设定图要求 + 当前设定 + 全片画风 */
export function subjectImagePrompt(card: CanvasElement, style = '') {
  const spec = REFERENCE_IMAGES[kindOf(card.nodeType) ?? 'prop']
  const name = card.name?.trim() || '主体'
  const description = String(card.params?.description ?? '').trim()
  return [name + spec.prompt, description, style.trim() && `画风：${style.trim()}`]
    .filter(Boolean)
    .join('\n\n')
}

/** 给已有的设定卡配一个出图节点，写好提示词并连成首选图；不运行。 */
export function addSubjectImage(
  doc: PleinDoc,
  make: NodeFactory,
  cardId: string,
  style = '',
  styleImages?: string[],
): string | undefined {
  const card = doc.get(cardId)
  const image = make('plein/image')
  if (!card || !image) return undefined
  const spec = REFERENCE_IMAGES[kindOf(card.nodeType) ?? 'prop']
  const size = nodeSize('image', parseAspect(spec.aspect))
  const name = card.name?.trim() || '主体'
  let id: string | undefined
  doc.ydoc.transact(() => {
    id = createElement(doc, {
      ...image,
      ...size,
      parentId: card.parentId,
      name: `${name} · ${spec.suffix}`,
      ...freeSpot(doc, card, size.w, size.h),
      params: {
        ...image.params,
        prompt: subjectImagePrompt(card, style),
        ...(styleImages?.length ? { planImages: { style: styleImages } } : {}),
        count: 1,
        aspectRatio: spec.aspect,
      },
    } as NewElement)
    connect(doc, [id, 'images'], [cardId, REFERENCES])
    setPrimaryReference(doc, cardId, id)
  }, doc.origin)
  doc.flush()
  return id
}

/** 把一张上传的图片放在设定卡旁并连成首选图。 */
export function attachSubjectImage(
  doc: PleinDoc,
  cardId: string,
  asset: { id: string; name?: string; width?: number; height?: number },
): string | undefined {
  const card = doc.get(cardId)
  if (!card) return undefined
  const ratio = asset.width && asset.height ? asset.height / asset.width : 1
  let id: string | undefined
  doc.ydoc.transact(() => {
    id = createElement(doc, {
      kind: 'image',
      assetId: asset.id,
      name: asset.name,
      parentId: card.parentId,
      ...freeSpot(doc, card, UPLOAD_W, Math.round(UPLOAD_W * ratio)),
      w: UPLOAD_W,
      h: Math.round(UPLOAD_W * ratio),
    } as NewElement)
    const created = doc.get(id)
    const port = created && elementPorts(created)?.outputs.find((p) => p.type === 'image')
    if (port) connect(doc, [id, port.id], [cardId, REFERENCES])
    setPrimaryReference(doc, cardId, id)
  }, doc.origin)
  doc.flush()
  return id
}

/** 参考图顺序决定首选图：把来自 sourceId 的连线挪到第一位，其余次序不变。 */
export function setPrimaryReference(doc: PleinDoc, cardId: string, sourceId: string) {
  const edges = inputEdges(doc, cardId, REFERENCES)
  const at = edges.findIndex((edge) => edge.from[0] === sourceId)
  if (at <= 0) return
  const next: Edge[] = [edges[at]!, ...edges.filter((_, i) => i !== at)]
  doc.ydoc.transact(() => {
    removeEdges(
      doc,
      edges.map((edge) => edge.id),
    )
    for (const edge of next) connect(doc, edge.from, edge.to)
  }, doc.origin)
  doc.flush()
}

/** 只断开这张图，不删除图片本身。 */
export function detachReference(doc: PleinDoc, cardId: string, sourceId: string) {
  removeEdges(
    doc,
    inputEdges(doc, cardId, REFERENCES)
      .filter((edge) => edge.from[0] === sourceId)
      .map((edge) => edge.id),
  )
  doc.flush()
}
