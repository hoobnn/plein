import {
  aspectSize,
  type CanvasElement,
  inputEdges,
  parseAspect,
  type PleinDoc,
  type Rect,
  updateElements,
} from '@plein/doc'

const SHOT = { pad: 24, head: 44, gapX: 64, gapY: 40, audioMin: 240 }

export interface Size {
  w: number
  h: number
}
export interface Cell extends Size {
  place(x: number, y: number): void
}

/** 展开出来的节点记下的来源，这里只看用途和台词序号 */
const sourceOf = (el: CanvasElement) =>
  el.params?.source as { role: string; line?: number } | undefined

/** 按列数排成网格：列宽取最宽的一格，行高各行自己算 */
export function grid(cells: readonly Cell[], cols: number, gapX: number, gapY: number) {
  const width = Math.max(0, ...cells.map((cell) => cell.w))
  const spots: Array<[Cell, number, number]> = []
  let y = 0
  for (let i = 0; i < cells.length; i += cols) {
    const row = cells.slice(i, i + cols)
    row.forEach((cell, col) => spots.push([cell, col * (width + gapX), y]))
    y += Math.max(...row.map((cell) => cell.h)) + gapY
  }
  const used = Math.min(cols, cells.length)
  return {
    w: used ? used * width + (used - 1) * gapX : 0,
    h: Math.max(0, y - gapY),
    place: (ox: number, oy: number) => {
      for (const [cell, x, top] of spots) cell.place(ox + x, oy + top)
    },
  }
}

export const stack = (cells: readonly Cell[], gap: number): Cell => grid(cells, 1, 0, gap)
export const line = (cells: readonly Cell[], gap: number): Cell => {
  const shown = cells.filter((cell) => cell.w)
  return {
    w: shown.reduce((sum, cell) => sum + cell.w, 0) + Math.max(0, shown.length - 1) * gap,
    h: Math.max(0, ...shown.map((cell) => cell.h)),
    place: (x, y) => {
      for (const cell of shown) {
        cell.place(x, y)
        x += cell.w + gap
      }
    },
  }
}

/** 出图和视频节点的方向和画幅不一致时换成画幅的形状，其余保持原大小 */
export function mediaSize(el: CanvasElement): Size {
  const ratio = el.kind === 'node' ? parseAspect(el.params?.aspectRatio) : null
  if (!ratio || Math.abs(Math.log(el.w / el.h / ratio)) < 0.06) return { w: el.w, h: el.h }
  return aspectSize(ratio, Math.max(el.w, el.h))
}

/**
 * 镜头框内部：画面 → 视频放在上面一行，配音和音效在下面排成几列。
 * 框里有用户自己放的其他内容时返回空，保持原样。
 */
export function shotFrame(doc: PleinDoc, frame: CanvasElement) {
  const kids = doc.children(frame.id)
  if (!kids.length || kids.some((el) => el.locked)) return null
  const role = (name: string) => kids.filter((el) => sourceOf(el)?.role === name)
  const [images, videos] = [role('image'), role('video')]
  const sounds = [
    ...role('speech').sort((a, b) => (sourceOf(a)!.line ?? 0) - (sourceOf(b)!.line ?? 0)),
    ...role('sfx'),
  ]
  // 尾帧、参考素材这类直接连进视频的，排在画面和视频之间
  const feeding = new Set(videos.flatMap((el) => inputEdges(doc, el.id).map((e) => e.from[0])))
  const extras = kids.filter((el) => !sourceOf(el) && feeding.has(el.id))
  if (images.length + videos.length + sounds.length + extras.length !== kids.length) return null
  const rects = new Map<string, Rect>()
  const cell = (el: CanvasElement, size: Size): Cell => ({
    ...size,
    place: (x, y) => rects.set(el.id, { x: Math.round(x), y: Math.round(y), ...size }),
  })
  const media = (list: CanvasElement[]) =>
    stack(
      list.map((el) => cell(el, mediaSize(el))),
      SHOT.gapY,
    )
  const top = line([media(images), media(extras), media(videos)], SHOT.gapX)
  const inner = Math.max(top.w, SHOT.audioMin)
  const cols = Math.min(
    Math.max(1, sounds.length),
    Math.floor((inner + SHOT.pad) / (SHOT.audioMin + SHOT.pad)) || 1,
  )
  const width = Math.floor((inner - (cols - 1) * SHOT.pad) / cols)
  const bottom = grid(
    sounds.map((el) => cell(el, { w: Math.min(width, Math.max(el.w, 300)), h: el.h })),
    cols,
    SHOT.pad,
    SHOT.gapY,
  )
  top.place(SHOT.pad, SHOT.head)
  bottom.place(SHOT.pad, SHOT.head + top.h + (top.h ? SHOT.gapY : 0))
  return {
    rects,
    w: inner + SHOT.pad * 2,
    h: SHOT.head + top.h + (top.h && bottom.h ? SHOT.gapY : 0) + bottom.h + SHOT.pad,
  }
}

/** 按默认布局排好一个镜头框的内部，框随之收放 */
export function layoutShotFrame(doc: PleinDoc, frameId: string) {
  const frame = doc.get(frameId)
  const inner = frame && shotFrame(doc, frame)
  if (!inner) return
  updateElements(doc, [
    ...[...inner.rects].map(([id, rect]) => ({ id, ...rect })),
    { id: frameId, w: inner.w, h: inner.h },
  ])
}
