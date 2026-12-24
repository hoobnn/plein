import {
  arrangeElements,
  type CanvasElement,
  inputEdges,
  isScriptDocument,
  type PleinDoc,
  type Rect,
} from '@plein/doc'
import { SEQUENCE_TYPE, STORYBOARD_TYPE } from '@plein/nodes'
import { type Cell, grid, line, mediaSize, shotFrame, type Size, stack } from './shotFrame'
import { boardReadingOrder } from './readingOrder'
import { expandedNodes, shotsOf } from './storyboard'

/**
 * 短片画布的默认布局，从左到右就是制作顺序：
 * 剧本与分镜在左上，主体在它们下面，镜头框排成网格，剪辑和配乐在最右。
 * 主体和镜头各排几列由整体宽高比决定，内容再多也接近一屏的形状。
 */

const SUBJECT_ORDER = ['plein/character', 'plein/scene', 'plein/prop', 'plein/style']
const SCREEN = 1.7
const GAP = { block: 160, x: 72, y: 72, unit: 32 }
/** 设定卡的内容只有缩略图和几行设定，默认的方形会留一大片空白 */
const CARD = { from: 320, h: 240 }

export interface StoryLayout extends Size {
  /** 位置相对布局左上角；镜头框里的元素相对所在的框。顶层元素和每个框内都按制作顺序排列 */
  rects: Map<string, Rect>
  /** 其中的顶层元素 */
  ids: Set<string>
  /** 整体移动布局时保持不动的元素 */
  anchor: string
}

/** 算出短片各部分的默认位置；没有分镜和镜头时返回空 */
export function storyLayout(
  doc: PleinDoc,
  tops: readonly CanvasElement[] = doc.children(null),
): StoryLayout | null {
  const pool = new Map(tops.map((el) => [el.id, el]))
  const rects = new Map<string, Rect>()
  const ids = new Set<string>()
  const take = (el: CanvasElement | undefined): el is CanvasElement =>
    !!el && pool.has(el.id) && !ids.has(el.id) && !!ids.add(el.id)
  const cell = (el: CanvasElement, size: Size = el): Cell => ({
    w: size.w,
    h: size.h,
    place: (x, y) => rects.set(el.id, { x: Math.round(x), y: Math.round(y), w: size.w, h: size.h }),
  })
  /** 直接连进这些元素、还没归类的顶层元素 */
  const feeding = (targets: readonly CanvasElement[], skip: (el: CanvasElement) => boolean) =>
    targets.flatMap((target) =>
      inputEdges(doc, target.id).flatMap((edge) => {
        const el = doc.get(edge.from[0])
        return el && el.kind !== 'frame' && !skip(el) && take(el) ? [el] : []
      }),
    )
  const isSubject = (el: CanvasElement) => SUBJECT_ORDER.includes(el.nodeType ?? '')
  // 分镜和主体的先后就是各页里的顺序，保持现有的排列
  const reading = (list: CanvasElement[]) =>
    boardReadingOrder(list.map((el) => ({ el, id: el.id, ...at(el) }))).map(({ el }) => el)
  const at = (el: CanvasElement) => {
    const { x, y } = doc.worldRect(el.id) ?? el
    return { x, y }
  }

  const boards = [...doc.elements()].filter((el) => el.nodeType === STORYBOARD_TYPE)
  const shotFrames = reading(boards).map((board) => {
    const order = new Map(shotsOf(board).map((shot, i) => [shot.id, i]))
    const frames = new Map<CanvasElement, number>()
    for (const [shot, nodes] of expandedNodes(doc, board.id))
      for (const node of nodes) {
        const frame = pool.get(node.parentId ?? '')
        if (frame) frames.set(frame, order.get(shot) ?? Infinity)
      }
    return [...frames]
      .sort((a, b) => a[1] - b[1])
      .flatMap(([frame]): Cell[] => {
        if (!take(frame)) return []
        const inner = shotFrame(doc, frame)
        for (const [id, rect] of inner?.rects ?? []) rects.set(id, rect)
        return [cell(frame, inner ?? frame)]
      })
  })
  const topBoards = boards.filter(take)
  if (!topBoards.length && !shotFrames.some((list) => list.length)) return null
  const scripts = reading(tops.filter((el) => isScriptDocument(el))).filter(take)
  const ideas = [
    // 从创意开始时记下的想法，写完剧本后没有连线
    ...tops.filter((el) => el.nodeType === 'plein/llm' && el.name === '想法').filter(take),
    ...feeding([...scripts, ...topBoards], isSubject),
  ]
  const story = line(
    [
      stack(
        ideas.map((el) => cell(el)),
        GAP.y,
      ),
      stack(
        scripts.map((el) => cell(el)),
        GAP.y,
      ),
      stack(
        topBoards.map((el) => cell(el)),
        GAP.y,
      ),
    ],
    96,
  )
  const cards = reading(tops.filter(isSubject))
    .sort((a, b) => SUBJECT_ORDER.indexOf(a.nodeType!) - SUBJECT_ORDER.indexOf(b.nodeType!))
    .filter(take)
  const subjects = cards.map((card) => {
    const refs = feeding([card], isSubject).map((el) => cell(el))
    const size = card.w === CARD.from && card.h === CARD.from ? { w: card.w, h: CARD.h } : card
    // 参考图多时竖着放满一列再换列，不把一行拉得很高
    const limit = Math.max(size.h, ...refs.map((ref) => ref.h))
    const columns: Cell[][] = []
    let height = Infinity
    for (const ref of refs) {
      if (height + GAP.unit + ref.h > limit) {
        columns.push([])
        height = -GAP.unit
      }
      columns.at(-1)!.push(ref)
      height += GAP.unit + ref.h
    }
    return line([...columns.map((list) => stack(list, GAP.unit)), cell(card, size)], GAP.unit)
  })
  const sequences = reading(tops.filter((el) => el.nodeType === SEQUENCE_TYPE)).filter(take)
  const film = stack(
    [...sequences, ...feeding(sequences, isSubject)].map((el) => cell(el, mediaSize(el))),
    GAP.y,
  )

  const build = (subjectCols: number, shotCols: number) =>
    line(
      [
        stack(
          [story, grid(subjects, subjectCols, GAP.x, GAP.y)].filter((block) => block.w),
          GAP.block,
        ),
        stack(
          shotFrames.filter((list) => list.length).map((list) => grid(list, shotCols, 60, 60)),
          GAP.block,
        ),
        film,
      ],
      GAP.block,
    )
  let best: { block: Cell; score: number } | undefined
  const most = Math.max(1, ...shotFrames.map((list) => list.length))
  for (let s = 1; s <= Math.min(6, Math.max(1, subjects.length)); s++)
    for (let c = 1; c <= Math.min(10, most); c++) {
      const block = build(s, c)
      // 放进一屏时缩得最少的排法
      const score = Math.max(block.w / SCREEN, block.h)
      if (!best || score < best.score * 0.99) best = { block, score }
    }
  best!.block.place(0, 0)
  return {
    rects,
    ids,
    w: best!.block.w,
    h: best!.block.h,
    anchor: (scripts[0] ?? [...ids].map((id) => pool.get(id)!)[0]!).id,
  }
}

/** 整理画布：短片内容按制作顺序排，其余内容按连线排在下面 */
export const arrangeCanvas = (doc: PleinDoc, ids?: Iterable<string>) =>
  arrangeElements(doc, ids, { compose: ids ? undefined : (tops) => storyLayout(doc, tops) })
