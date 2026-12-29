import { arrangeCanvas } from '@plein/capabilities'
import { Engine } from '@plein/canvas-core'
import { createElement, deleteElements, updateElement } from '@plein/doc'
import { box, openDoc } from '@plein/doc/testing'
import { characterNode } from '@plein/nodes'
import { describeNode } from '@plein/plugin-sdk'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import * as Y from 'yjs'
import { removeSubjects, updateSubject } from '../features/studio/actions'
import { useCanvas } from '../stores/canvas'
import { nodeElement } from './nodes'
import { undoNotice } from './undoNotice'

const docs: ReturnType<typeof openDoc>[] = []
const initial = useCanvas.getState()
afterEach(() => {
  useCanvas.getState().notify(null)
  useCanvas.setState(initial, true)
  for (const doc of docs.splice(0)) doc.destroy()
})

function setup() {
  const doc = openDoc()
  docs.push(doc)
  // 只接入真实引擎的命令与文档，不初始化 GPU。
  const engine: Engine = Object.assign(Object.create(Engine.prototype), {
    opts: { doc, arrange: arrangeCanvas },
    arrangeListeners: new Set(),
  })
  useCanvas.setState({ engine, canvasId: 'test' })
  return { doc, engine }
}

it.each(['不变', '移动', '删除', '只移动一个'])('协作者%s时还原只撤销整理本身', (change) => {
  const { doc, engine } = setup()
  const peer = openDoc()
  docs.push(peer)
  const a = createElement(doc, box({ x: 0, y: 500 }))
  const b = createElement(doc, box({ x: 500, y: 0 }))
  const c = createElement(doc, box({ x: 3000, y: 3000, name: 'old' }))
  doc.undo.clear()
  updateElement(doc, c, { name: 'edited' })
  const result = engine.arrange([a, b])!
  expect(result.count).toBe(2)
  expect(doc.undo.undoStack).toHaveLength(2)
  Y.applyUpdate(peer.ydoc, Y.encodeStateAsUpdate(doc.ydoc))
  if (change === '删除') deleteElements(peer, [a, b])
  if (change === '移动' || change === '只移动一个') updateElement(peer, a, { x: 800, y: 700 })
  if (change === '移动') updateElement(peer, b, { x: 1100, y: 1300 })
  Y.applyUpdate(doc.ydoc, Y.encodeStateAsUpdate(peer.ydoc))
  doc.flush()
  const canRestore = change === '不变' || change === '只移动一个'
  expect(result.revert()).toBe(canRestore)
  expect(result.stale()).toBe(true)
  expect(result.revert()).toBe(false)
  expect(doc.get(c)?.name).toBe('edited')
  expect(doc.undo.undoStack).toHaveLength(1)
  expect(doc.undo.canRedo()).toBe(canRestore)
  if (change === '删除') {
    expect(doc.has(a)).toBe(false)
    expect(doc.has(b)).toBe(false)
  } else {
    expect(doc.get(a)).toMatchObject(change === '不变' ? { x: 0, y: 500 } : { x: 800, y: 700 })
    expect(doc.get(b)).toMatchObject(change === '移动' ? { x: 1100, y: 1300 } : { x: 500, y: 0 })
  }
  engine.undo()
  expect(doc.get(c)?.name).toBe('old')
})

it.each(['立即撤销', '修改另一主体', '已撤销', '修改后撤销', '切换画布', '只读'])(
  '删除主体的提示只作用于原操作：%s',
  (change) => {
    const { doc, engine } = setup()
    const node = nodeElement({ ...describeNode(characterNode, 'plein/core'), executable: true })
    const a = createElement(doc, { ...node, name: 'A', x: 0, y: 0 })
    const c = createElement(doc, { ...node, name: 'C', x: 400, y: 0 })
    doc.undo.clear()
    removeSubjects(engine, [
      {
        id: a,
        key: a,
        name: 'A',
        kind: 'character',
        description: '',
        shots: 0,
        images: [],
        running: false,
      },
    ])
    const { notice, noticeAction } = useCanvas.getState()
    expect(notice).toBe('已删除「A」')
    expect(noticeAction?.label).toBe('撤销')
    expect(doc.has(a)).toBe(false)
    if (change === '切换画布') useCanvas.setState({ canvasId: 'other' })
    if (change === '只读') doc.readOnly = true
    if (change === '修改另一主体' || change === '修改后撤销')
      updateSubject(engine, c, { description: 'edited' })
    if (change === '已撤销' || change === '修改后撤销') engine.undo()
    expect(noticeAction?.stale?.()).toBe(change !== '立即撤销')
    const steps = doc.undo.undoStack.length
    useCanvas.getState().notify(null)
    noticeAction!.run()
    expect(doc.has(a)).toBe(change === '立即撤销' || change === '已撤销')
    expect(doc.get(c)?.params?.description).toBe(change === '修改另一主体' ? 'edited' : '')
    expect(doc.undo.undoStack).toHaveLength(change === '立即撤销' ? 0 : steps)
  },
)

it('空操作不借用上一条撤销记录，协作覆盖后不调用撤销成功回调', () => {
  const { doc, engine } = setup()
  const a = createElement(doc, box({ name: 'A' }))
  const c = createElement(doc, box({ name: 'C' }))
  doc.undo.clear()
  updateElement(doc, c, { name: 'edited' })
  expect(undoNotice(engine, () => updateElement(doc, a, { name: 'A' }))).toBeUndefined()
  const restored = vi.fn()
  const notice = undoNotice(engine, () => updateElement(doc, a, { name: 'renamed' }), restored)
  const peer = openDoc()
  docs.push(peer)
  Y.applyUpdate(peer.ydoc, Y.encodeStateAsUpdate(doc.ydoc))
  updateElement(peer, a, { name: 'remote' })
  Y.applyUpdate(doc.ydoc, Y.encodeStateAsUpdate(peer.ydoc))
  notice!.run()
  expect(restored).not.toHaveBeenCalled()
  expect(useCanvas.getState().notice).toContain('无法单独撤销')
  expect(doc.get(a)?.name).toBe('remote')
  expect(doc.get(c)?.name).toBe('edited')
})
