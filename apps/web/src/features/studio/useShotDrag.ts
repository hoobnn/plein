import type { Engine } from '@plein/canvas-core'
import { type DragEvent, useState } from 'react'
import type { StudioBoard, StudioShot } from './model'
import { moveShots, orderAt } from './shots'

/** 拖一组镜头时，跟着指针的是「N 镜」而不是其中一镜 */
function dragCount(event: DragEvent, count: number) {
  const tag = document.createElement('div')
  tag.className = 'studio-drag-count'
  tag.textContent = `${count} 个镜头`
  document.body.append(tag)
  event.dataTransfer.setDragImage(tag, -8, -8)
  setTimeout(() => tag.remove())
}

/** 拖动镜头换顺序：线画在哪条缝，松手就落在哪条缝。列表竖着排，铺开时横着排。 */
export function useShotDrag(engine: Engine, picked: readonly string[], axis: 'x' | 'y') {
  const [dragging, setDragging] = useState<StudioShot[]>([])
  /** 松手后落在哪条缝：某一镜的前边或后边 */
  const [over, setOver] = useState<{ key: string; after: boolean } | null>(null)
  /** 指针在前半边放到它前面，后半边放到它后面；放下后位置不变时返回 null */
  const dropAt = (event: DragEvent, board: StudioBoard, at: number) => {
    if (dragging[0]?.boardId !== board.id) return null
    const box = event.currentTarget.getBoundingClientRect()
    const after =
      axis === 'x'
        ? event.clientX > box.left + box.width / 2
        : event.clientY > box.top + box.height / 2
    const gap = after ? at + 1 : at
    const ids = new Set(dragging.map((shot) => shot.shot.id))
    return orderAt(
      board.shots.map((shot) => shot.shot),
      ids,
      gap,
    )
      ? { gap, after }
      : null
  }
  return (board: StudioBoard, shot: StudioShot, at: number) => ({
    'data-drop': over?.key === shot.key ? (over.after ? 'after' : 'before') : undefined,
    'data-dragging': dragging.some((item) => item.key === shot.key) || undefined,
    draggable: !engine.doc.readOnly,
    onDragStart: (event: DragEvent) => {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', shot.title)
      // 抓住选中的一镜就是拖整组
      const group = picked.includes(shot.key)
        ? board.shots.filter((item) => picked.includes(item.key))
        : [shot]
      if (group.length > 1) dragCount(event, group.length)
      setDragging(group)
    },
    onDragEnd: () => {
      setDragging([])
      setOver(null)
    },
    onDragOver: (event: DragEvent) => {
      if (dragging[0]?.boardId !== board.id) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      const drop = dropAt(event, board, at)
      // 和离开上一格的更新可能同一轮发生，按最新状态比较
      setOver((now) =>
        now?.key === (drop ? shot.key : undefined) && now?.after === drop?.after
          ? now
          : drop && { key: shot.key, after: drop.after },
      )
    },
    onDragLeave: (event: DragEvent) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null)
    },
    onDrop: (event: DragEvent) => {
      event.preventDefault()
      const drop = dropAt(event, board, at)
      if (drop) moveShots(engine, dragging, drop.gap)
      setDragging([])
      setOver(null)
    },
  })
}
