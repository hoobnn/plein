import type { Engine } from '@plein/canvas-core'
import type { Catalog } from '@plein/protocol'
import { findNode, nodeElement, placeElement } from './nodes'
import { focusGenerator } from './presets'
import { scriptDocument } from '@plein/doc'
import { useCanvas } from '../stores/canvas'
import { SCRIPT_START, takeStartNode } from './startQueue'

/** 画布和节点目录都就绪后调用：在视口中央放下节点、选中并聚焦生成器 */
export function placeStartNode(engine: Engine, catalog: Catalog, canvasId: string) {
  const type = takeStartNode(canvasId)
  if (!type) return
  return addStartNode(engine, catalog, type)
}

export function placeScript(engine: Engine, at: { x: number; y: number }) {
  const id = placeElement(engine, scriptDocument(), at)
  useCanvas.getState().openScript(id)
  return id
}

export function addStartNode(engine: Engine, catalog: Catalog | null, type: string) {
  const c = engine.camera.viewRect
  if (type === SCRIPT_START) {
    const id = placeElement(engine, scriptDocument(), { x: c.x + c.w / 2, y: c.y + c.h / 2 })
    engine.selection.clear()
    useCanvas.getState().setMode('story')
    return id
  }
  const node = findNode(catalog, type)
  if (!node) return
  // 生成器默认在节点下方，节点放在视口中线偏上
  const id = placeElement(engine, nodeElement(node), { x: c.x + c.w / 2, y: c.y + c.h * 0.36 })
  focusGenerator(engine, id)
}
