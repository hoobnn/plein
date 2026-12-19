import type { Engine } from '@plein/canvas-core'
import { elementPorts, type PleinDoc } from '@plein/doc'
import { STORYBOARD_TYPE } from '@plein/nodes'
import type { Catalog } from '@plein/protocol'
import { findNode, nodeElement, placeElement } from '../../canvas/nodes'
import { focusGenerator } from '../../canvas/presets'

export function connectedBoard(doc: PleinDoc, id: string) {
  for (const { from, to } of doc.edges()) {
    if (
      from[0] === id &&
      from[1] === 'text' &&
      to[1] === 'script' &&
      doc.get(to[0])?.nodeType === STORYBOARD_TYPE
    )
      return to[0]
  }
}

/** 再次点击时定位已有分镜，绝不改写已有镜头或提交生成任务。 */
export function focusScriptBoard(engine: Engine, catalog: Catalog | null, id: string) {
  const { doc } = engine
  const source = doc.get(id)
  const r = doc.worldRect(id)
  const port = source && elementPorts(source)?.outputs.find((p) => p.id === 'text')
  if (!r || source?.kind !== 'markdown' || !port) return
  let board = connectedBoard(doc, id)
  if (!board) {
    const node = findNode(catalog, STORYBOARD_TYPE)
    if (!node || !source.text?.trim() || doc.readOnly || source.locked) return
    board = placeElement(
      engine,
      nodeElement(node),
      { x: r.x + r.w + 96, y: r.y + r.h / 2 },
      { elementId: id, side: 'out', port },
    )
  }
  const rect = doc.worldRect(board)
  if (rect) engine.camera.centerOn(rect.x + rect.w / 2, rect.y + rect.h / 2)
  focusGenerator(engine, board)
  return board
}
