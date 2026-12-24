import { createElement } from '@plein/doc'
import { openDoc } from '@plein/doc/testing'
import { expect, it } from 'vite-plus/test'
import { taskName } from './taskName'

const rect = { x: 0, y: 0, w: 100, h: 80 }

it('镜头的生成节点按镜号和用途命名，脱离分镜或普通节点用自己的名字', () => {
  const doc = openDoc()
  const shots = ['shot-a', 'shot-b'].map((id, index) => ({
    id,
    no: index + 1,
    description: '',
    dialogue: [],
  }))
  const board = createElement(doc, {
    ...rect,
    kind: 'node',
    nodeType: 'plein/storyboard',
    params: { shots },
  })
  const node = (source: object) =>
    createElement(doc, {
      ...rect,
      kind: 'node',
      nodeType: 'plein/video',
      name: '生成视频',
      params: { source },
    })
  const source = { storyboard: board, shot: shots[1]!.id, role: 'video' }
  expect(taskName(doc, null, node(source))).toBe('镜头 2 视频')
  expect(taskName(doc, null, node({ ...source, detached: true }))).toBe('生成视频')
  expect(taskName(doc, null, node({ ...source, shot: '已删除' }))).toBe('生成视频')
  expect(taskName(doc, null, '不存在')).toBe('节点')
  doc.destroy()
})
