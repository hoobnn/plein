import { storyLayout } from '@plein/capabilities'
import type { Engine } from '@plein/canvas-core'
import { orderLayers, SYSTEM_ORIGIN, updateElements } from '@plein/doc'
import { useCanvas } from '../../stores/canvas'
import { useGuide } from './guide'

/**
 * 画布的默认布局：在各页创作时新增的内容自动归位，画布始终按制作顺序排好。
 * 用户在画布上自己挪过或加过内容后就不再自动调整，直到他选择「整理画布」。
 */

type Stamp = Record<string, [number, number]>
const key = (canvasId: string) => `plein:layout:v1:${canvasId}`

const read = (canvasId: string): Stamp | 'manual' | null => {
  try {
    return JSON.parse(localStorage.getItem(key(canvasId)) ?? 'null') as Stamp | 'manual' | null
  } catch {
    return 'manual'
  }
}
const save = (canvasId: string, value: Stamp | 'manual') => {
  try {
    localStorage.setItem(key(canvasId), JSON.stringify(value))
  } catch {
    // 存不下就不再自动归位
  }
}

const stampOf = (engine: Engine, ids: Iterable<string>): Stamp =>
  Object.fromEntries(
    [...ids].flatMap((id) => {
      const el = engine.doc.get(id)
      return el ? [[id, [el.x, el.y]]] : []
    }),
  )

function tidy(engine: Engine, canvasId: string) {
  const { doc } = engine
  const stamp = read(canvasId)
  if (doc.readOnly || stamp === 'manual') return
  const layout = storyLayout(doc)
  if (!layout) return
  const tops = doc.children(null)
  const moved = Object.entries(stamp ?? {}).some(([id, [x, y]]) => {
    const el = doc.get(id)
    return el && !el.parentId && (el.x !== x || el.y !== y)
  })
  // 没有记录的画布只在刚开始创作时接管，已有镜头的保持用户看到的样子
  if (moved || tops.some((el) => el.locked) || (!stamp && tops.some((el) => el.kind === 'frame')))
    return save(canvasId, 'manual')
  const { mode } = useCanvas.getState()
  if (mode === 'flow' && !useGuide.getState().active) {
    // 在画布上自己放的内容不挪走
    if (stamp && [...layout.ids].some((id) => !stamp[id])) save(canvasId, 'manual')
    return
  }
  const anchor = doc.get(layout.anchor)!
  const at = layout.rects.get(layout.anchor)!
  const [dx, dy] = [anchor.x - at.x, anchor.y - at.y]
  const blocked = tops.some(
    (el) =>
      !layout.ids.has(el.id) &&
      el.x < dx + layout.w &&
      el.x + el.w > dx &&
      el.y < dy + layout.h &&
      el.y + el.h > dy,
  )
  if (blocked) return save(canvasId, 'manual')
  const patches = [...layout.rects].flatMap(([id, rect]) => {
    const el = doc.get(id)!
    const top = layout.ids.has(id)
    const next = {
      ...rect,
      x: rect.x + (top ? dx : 0),
      y: rect.y + (top ? dy : 0),
    }
    return next.x === el.x && next.y === el.y && next.w === el.w && next.h === el.h
      ? []
      : [{ id, ...next }]
  })
  // 跟随内容自动归位，不占用撤销步骤。图层列表从上往下也按制作顺序排
  doc.ydoc.transact(() => {
    if (patches.length) updateElements(doc, patches)
    orderLayers(doc, layout.rects.keys())
  }, SYSTEM_ORIGIN)
  doc.flush()
  save(canvasId, stampOf(engine, layout.ids))
}

export function watchLayout(engine: Engine) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const canvas = () => {
    const state = useCanvas.getState()
    return state.engine === engine && state.sync === 'connected' ? state.canvasId : null
  }
  const schedule = () => {
    timer ??= setTimeout(() => {
      timer = undefined
      const id = canvas()
      if (id) tidy(engine, id)
    }, 250)
  }
  schedule()
  const offDoc = engine.doc.subscribe(schedule)
  const offStore = useCanvas.subscribe((state, before) => {
    if (state.sync !== before.sync || state.mode !== before.mode) schedule()
  })
  // 用户整理过的画布重新由默认布局接管
  const offArrange = engine.onArrange((result) => {
    const id = canvas()
    const layout = result.scope === 'canvas' && id ? storyLayout(engine.doc) : null
    if (layout) save(id!, stampOf(engine, layout.ids))
  })
  return () => {
    clearTimeout(timer)
    offDoc()
    offStore()
    offArrange()
  }
}
